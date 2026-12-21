require('dotenv').config();

const fs = require('fs');
const path = require('path');
const express = require('express');
const session = require('express-session');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const db = require('./lib/db');
const { PAGE_COPY, PAGE_GROUPS, segments, parsePolicy, aboutBlocks, parseGlossary, groupGlossary } = require('./lib/page-copy');
const { MOCK_POOLS } = require('./lib/seed');
const { REVIEWED, FAQ_TOPICS, CATEGORY_FAQS, PRODUCT_FAQS, GENERAL_FAQS, categoryHeading } = require('./lib/faq-copy');
const { fingerprint, withoutGlossaryPrompt, CATEGORY_COPY, PRODUCT_COPY, PRODUCT_RENAMES, FAQ_EDITS, FAQ_TEXT_FIXES } = require('./lib/copy-polish');
const orders = require('./lib/orders');
const zoho = require('./lib/zoho');
const images = require('./lib/images');
const correspondence = require('./lib/correspondence');
const agent = require('./lib/agent');

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const publicUrl = process.env.PUBLIC_URL || '';

app.set('trust proxy', 1);
app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

function publicOrigin(req) {
  const host = String((req && req.get('host')) || '').trim();
  const name = host.replace(/:\d+$/, '').toLowerCase();
  if (name === 'petitebotanicals.co.nz' || name === 'www.petitebotanicals.co.nz') return 'https://' + name;
  const forwarded = String((req && req.get('x-forwarded-proto')) || '').split(',')[0].trim();
  const proto = forwarded || (req && req.protocol) || 'http';
  return proto + '://' + (host || 'localhost');
}

app.use((req, res, next) => {
  const host = String(req.get('host') || '');
  const name = host.replace(/:\d+$/, '').toLowerCase();
  const production = name === 'petitebotanicals.co.nz' || name === 'www.petitebotanicals.co.nz';
  if (production) res.set('Strict-Transport-Security', 'max-age=15552000');
  if (!production || (req.method !== 'GET' && req.method !== 'HEAD')) return next();
  const forwarded = String(req.get('x-forwarded-proto') || '').split(',')[0].trim().toLowerCase();
  if (forwarded !== 'http') return next();
  res.redirect(301, 'https://' + name + req.originalUrl);
});

// Registered before the form parser so the raw body is still available for the signature.
app.post('/stripe/webhook', express.raw({ type: 'application/json', limit: '1mb' }), async (req, res) => {
  const webhookSecret = stripeValue('STRIPE_WEBHOOK_SECRET');
  if (!webhookSecret || !stripeReady()) {
    return res.status(503).type('text').send('Stripe webhook is not configured.');
  }
  let event;
  try {
    const stripe = require('stripe')(stripeSecret());
    event = stripe.webhooks.constructEvent(req.body, req.headers['stripe-signature'], webhookSecret);
  } catch (err) {
    return res.status(400).type('text').send('Webhook signature was not valid.');
  }
  if (event.type === 'checkout.session.completed') {
    try {
      await finishPaidOrder(event.data.object, shopOrigin());
    } catch (err) {
      console.error('Stripe webhook could not record the paid order.');
      return res.status(500).type('text').send('Order was not recorded.');
    }
  }
  res.json({ received: true });
});

app.use(express.urlencoded({ extended: false, limit: '1mb' }));
const stillRoomVersion = String(Math.round(fs.statSync(path.join(__dirname, 'public/css/still-room.css')).mtimeMs));

app.use(express.static(path.join(__dirname, 'public'), {
  etag: true,
  maxAge: 7 * 24 * 60 * 60 * 1000,
  setHeaders(res, filePath) {
    if (filePath.endsWith('.css') || filePath.endsWith('.js')) {
      res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
    }
  },
}));
app.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('X-LiteSpeed-Cache-Control', 'no-cache');
  next();
});

function sendOriginalMedia(res, buffer, mime) {
  res.removeHeader('Pragma');
  res.set('Cache-Control', 'public, max-age=31536000, immutable');
  res.set('X-LiteSpeed-Cache-Control', 'public, max-age=31536000');
  res.set('X-Content-Type-Options', 'nosniff');
  res.type(mime || 'application/octet-stream').send(buffer);
}

function sendIcon(res, file) {
  res.removeHeader('Pragma');
  res.set('Cache-Control', 'public, max-age=604800');
  res.set('X-LiteSpeed-Cache-Control', 'public, max-age=604800');
  res.sendFile(file);
}

app.get('/favicon.ico', (req, res) => {
  sendIcon(res, path.join(__dirname, 'public', 'images', 'brand', 'favicon.ico'));
});

app.get('/apple-touch-icon.png', (req, res) => {
  sendIcon(res, path.join(__dirname, 'public', 'images', 'brand', 'apple-touch-icon.png'));
});

app.get('/media/:id', async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id) || id < 1) return res.status(404).end();
  const width = images.allowedWidth(req.query.w);
  if (width) {
    const cached = images.readCache([String(width), 'media', String(id)]);
    if (cached) return images.sendWebp(res, cached, true);
  } else {
    const cached = images.readCache(['original', String(id)]);
    const mime = images.readCache(['mime', String(id)]);
    if (cached && mime) return sendOriginalMedia(res, cached, mime.toString());
  }
  const row = db.get('SELECT mime, data FROM media WHERE id = ?', [id]);
  if (!row || row.data == null) return res.status(404).end();
  const bytes = Buffer.from(row.data);
  const mime = row.mime || 'application/octet-stream';
  images.writeCache(['original', String(id)], bytes);
  images.writeCache(['mime', String(id)], Buffer.from(mime));
  if (!width) return sendOriginalMedia(res, bytes, mime);
  try {
    const output = await images.cachedResize(
      [String(width), 'media', String(id)],
      async () => bytes
    );
    images.sendWebp(res, output, true);
  } catch (err) {
    console.error('Could not resize media image ' + id);
    res.status(500).end();
  }
});

app.get('/img/:width/*', async (req, res) => {
  const width = images.allowedWidth(req.params.width);
  const file = width ? images.publicImagePath(req.params[0]) : '';
  if (!file) return res.status(404).end();
  let stat;
  try {
    stat = fs.statSync(file);
  } catch (err) {
    return res.status(404).end();
  }
  if (!stat.isFile()) return res.status(404).end();
  try {
    const output = await images.cachedResize(
      [String(width), file, String(stat.mtimeMs), String(stat.size)],
      () => fs.promises.readFile(file)
    );
    images.sendWebp(res, output, false);
  } catch (err) {
    console.error('Could not resize ' + file);
    res.status(500).end();
  }
});

const sessionStore = new session.MemoryStore();
app.use(
  session({
    store: sessionStore,
    secret: process.env.SESSION_SECRET || 'still-room-dev-secret',
    resave: false,
    saveUninitialized: false,
    cookie: { httpOnly: true, sameSite: 'lax', secure: 'auto', maxAge: 7 * 24 * 60 * 60 * 1000 },
  })
);

function nzd(cents) {
  const n = Number(cents) || 0;
  return '$' + (n / 100).toLocaleString('en-NZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function dollarsToCents(value) {
  const n = Number(String(value == null ? '' : value).replace(/[^0-9.]/g, ''));
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100);
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function uniqueSlug(name, ignoreId) {
  const base = slugify(name) || 'product';
  let candidate = base;
  let n = 1;
  while (n < 100) {
    const row = db.get('SELECT id FROM products WHERE slug = ?', [candidate]);
    if (!row || (ignoreId && Number(row.id) === Number(ignoreId))) return candidate;
    n += 1;
    candidate = base + '-' + n;
  }
  return base + '-' + Date.now().toString(36);
}

function categoryName(value) {
  return String(value || '').replace(/[\r\n\u0000]+/g, ' ').trim().slice(0, 80);
}

function categoryLine(value) {
  return String(value || '').replace(/[\r\n\u0000]+/g, ' ').trim().slice(0, 160);
}

function uniqueCategorySlug(name) {
  const base = slugify(name);
  if (!base) return '';
  let candidate = base;
  let n = 1;
  while (n < 100) {
    if (!db.get('SELECT id FROM categories WHERE slug = ?', [candidate])) return candidate;
    n += 1;
    candidate = (base + '-' + n).slice(0, 80);
  }
  return (base + '-' + Date.now().toString(36)).slice(0, 80);
}

function putSetting(name, value) {
  const existing = db.get('SELECT name FROM settings WHERE name = ?', [name]);
  if (existing) db.run('UPDATE settings SET value = ? WHERE name = ?', [value, name]);
  else db.run('INSERT INTO settings (name, value) VALUES (?, ?)', [name, value]);
}

function saveHomeLine(slug, value) {
  const name = 'home_line_' + slug;
  const line = categoryLine(value);
  if (!line) {
    db.run('DELETE FROM settings WHERE name = ?', [name]);
    return;
  }
  putSetting(name, line);
}

function saveComingSoon(slug, on) {
  putSetting('coming_soon_' + slug, on ? '1' : '0');
}

function saveHidden(slug, on) {
  putSetting('hidden_' + slug, on ? '1' : '0');
}

function categoryStaysHidden(body, existing) {
  if (body.visibility === 'desk') return true;
  if (body.visibility === 'shop') return false;
  if (body.hidden) return true;
  return existing ? isHidden(existing) : true;
}

function categorySavedFlash(name, hidden, comingSoon) {
  if (hidden) return name + ' saved. It is off the website.';
  if (comingSoon) return name + ' is on the website as Coming Soon.';
  return name + ' is on the website.';
}

let settingsSnapshot = { revision: -1, value: null };
let categorySnapshot = { revision: -1, value: null };

function settingsMap() {
  if (settingsSnapshot.revision !== db.revision()) {
    const out = {};
    db.all('SELECT name, value FROM settings').forEach((row) => {
      out[row.name] = row.value;
    });
    settingsSnapshot = { revision: db.revision(), value: out };
  }
  return Object.assign({}, settingsSnapshot.value);
}

function categories() {
  if (categorySnapshot.revision !== db.revision()) {
    categorySnapshot = {
      revision: db.revision(),
      value: db.all('SELECT * FROM categories ORDER BY sort_order, id'),
    };
  }
  return categorySnapshot.value.map((row) => Object.assign({}, row));
}

function ensureCollectionLanguage() {
  const previous = {
    balms:
      'Intensive botanical moisture for dry, hard-working skin — hands, feet, elbows and knees. The story and target notes describe balms, and a soothing-balm description is drafted, but a finished formula, size and price are not in the range file yet. The card in this drawer is a starter to replace before selling.',
    'mist-sprays':
      'Magnesium body mists for an everyday comfort and recovery ritual — not a medical treatment. The range plan describes this product type. A finished formula is not recorded yet, so the card here is marked as a starter.',
    'room-mists':
      'Scent for the room, in the same quiet still-room spirit. The brand documents do not yet specify a finished room mist. This drawer is ready, with one starter card to replace when a formula exists.',
  };
  const next = {
    balms:
      'Intensive botanical moisture for dry, hard-working skin — hands, feet, elbows and knees. A finished formula is still being prepared, so this listing is a starter.',
    'mist-sprays':
      'Magnesium body mist for an everyday comfort ritual — not a medical treatment. A finished formula is still being prepared, so this listing is a starter.',
    'room-mists':
      'Scent for the room, in the same botanical range. A finished room mist is still being prepared. This listing is a starter until the formula is ready.',
  };
  let changed = false;
  Object.keys(previous).forEach((slug) => {
    const row = db.get('SELECT id, intro FROM categories WHERE slug = ?', [slug]);
    if (!row) return;
    const intro = String(row.intro || '');
    if (intro !== previous[slug] && !/still room|still-room/i.test(intro)) return;
    db.run('UPDATE categories SET intro = ? WHERE id = ?', [next[slug], row.id]);
    changed = true;
  });
  if (changed) db.save();
}

function ensureProductMockups() {
  const placeholders = new Set(['', '/images/brand/aurielle-label.png']);
  const rows = db.all(
    `SELECT p.id, p.name, p.image, c.slug AS category
     FROM products p JOIN categories c ON c.id = p.category_id
     ORDER BY c.sort_order, p.id`
  );
  const seen = {};
  let changed = false;
  rows.forEach((row) => {
    const current = String(row.image || '');
    if (current && !placeholders.has(current)) return;
    const category = /balm/i.test(row.name) ? 'balms' : row.category;
    const pool = MOCK_POOLS[category] || MOCK_POOLS['botanical-perfumes'];
    const index = seen[category] || 0;
    seen[category] = index + 1;
    db.run('UPDATE products SET image = ? WHERE id = ?', [pool[index % pool.length], row.id]);
    changed = true;
  });
  if (changed) db.save();
}

function stockOf(product) {
  if (!product || !Number(product.launched)) return 0;
  const n = Math.floor(Number(product.stock));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function readStock(value) {
  const n = Math.floor(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function cartLines(sessionCart) {
  const items = [];
  let subtotal = 0;
  const hidden = sessionCart && sessionCart.length ? hiddenCategoryIds() : new Set();
  for (const line of sessionCart || []) {
    const product = db.get('SELECT * FROM products WHERE id = ?', [line.id]);
    if (!product || !Number(product.launched) || hidden.has(Number(product.category_id))) continue;
    const qty = Math.min(99, Math.max(1, Math.floor(Number(line.qty) || 1)));
    const lineTotal = product.price_cents * qty;
    subtotal += lineTotal;
    items.push({ product, qty, lineTotal });
  }
  return { items, subtotal };
}

function tidySessionCart(session) {
  if (!session || !Array.isArray(session.cart)) return;
  const next = [];
  const hidden = session.cart.length ? hiddenCategoryIds() : new Set();
  session.cart.slice(0, 40).forEach((line) => {
    const id = Number(line && line.id);
    const qty = Math.min(99, Math.max(0, Math.floor(Number(line && line.qty) || 0)));
    if (!id || qty < 1) return;
    const row = db.get('SELECT id, launched, category_id FROM products WHERE id = ?', [id]);
    if (!row || !Number(row.launched) || hidden.has(Number(row.category_id))) return;
    next.push({ id, qty });
  });
  const prev = session.cart;
  const same = next.length === prev.length && next.every((line, index) => {
    return Number(prev[index].id) === line.id && Number(prev[index].qty) === line.qty;
  });
  if (!same) session.cart = next;
}

function sameSitePath(req, fallback) {
  const header = req.get('referer');
  if (!header) return fallback;
  try {
    const url = new URL(header);
    if (url.host !== req.get('host')) return fallback;
    if (!url.pathname.startsWith('/')) return fallback;
    return (url.pathname + url.search).slice(0, 200);
  } catch (err) {
    return fallback;
  }
}

function stockProblems(cart) {
  const problems = [];
  cart.items.forEach((item) => {
    const available = stockOf(item.product);
    if (item.qty <= available) return;
    problems.push(
      available < 1
        ? item.product.name + ' is out of stock.'
        : item.product.name + ' has only ' + available + ' left.'
    );
  });
  return problems;
}

function shopOrigin(req) {
  if (publicUrl) return String(publicUrl).replace(/\/$/, '');
  if (req) return publicOrigin(req);
  return 'https://petitebotanicals.co.nz';
}

function presentItems(order) {
  return orders.parseItems(order && order.items_json).map((line) => {
    if (line.name) return line;
    const product = db.get('SELECT name, size, price_cents FROM products WHERE id = ?', [Number(line.id)]);
    const qty = Math.max(1, Math.floor(Number(line.qty) || 1));
    const unit = product ? Number(product.price_cents) || 0 : 0;
    return {
      id: Number(line.id) || 0,
      name: product ? shopName(product.name) : 'Item',
      size: product ? product.size || '' : '',
      qty,
      unit_cents: unit,
      line_cents: unit * qty,
    };
  });
}

function orderMessages(orderId) {
  return db.all('SELECT * FROM order_messages WHERE order_id = ? ORDER BY id', [orderId]);
}

function recordMessage(orderId, letter, recipient, result) {
  db.run(
    `INSERT INTO order_messages
      (order_id, created_at, kind, direction, recipient, subject, body, status, detail)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      orderId,
      new Date().toISOString(),
      letter.kind,
      letter.kind === 'note' ? 'note' : 'out',
      recipient || '',
      letter.subject || '',
      letter.text,
      result.status,
      String(result.detail || '').slice(0, 240),
    ]
  );
  db.save();
}

async function sendLetter(order, letter, recipient, options) {
  options = options || {};
  const result = await correspondence.deliverLetter({
    to: recipient,
    letter,
    shop: !!options.shop,
    replyTo: options.replyTo || '',
    origin: options.origin || shopOrigin(),
  });
  recordMessage(order.id, letter, recipient, result);
  return result;
}

async function sendOnce(order, column, letter, recipient, options) {
  const nonce = orders.newToken().slice(0, 16);
  db.run(orders.claimSql(column), [nonce, order.id]);
  db.save();
  const claimed = db.get('SELECT ' + column + ' AS mark FROM orders WHERE id = ?', [order.id]);
  if (!claimed || claimed.mark !== nonce) return null;
  let result;
  try {
    result = await sendLetter(order, letter, recipient, options);
  } catch (err) {
    result = { status: 'failed', detail: 'The letter was not sent.' };
    recordMessage(order.id, letter, recipient, result);
  }
  db.run('UPDATE orders SET ' + column + ' = ? WHERE id = ?', [result.status, order.id]);
  db.save();
  return result;
}

function saveCheckoutOrder(req, cart) {
  const choice = readFulfilment(req.body);
  const customer = orders.customerFromBody(req.body);
  req.session.fulfilment = {
    method: choice.method,
    note: choice.note,
    name: customer.name,
    email: customer.email,
    phone: customer.phone,
  };
  const items = JSON.stringify(orders.snapshotItems(cart.items));
  const amount = cart.subtotal;
  const now = new Date().toISOString();
  let id = Number(req.session.draftOrderId) || 0;
  const existing = id ? db.get('SELECT id, status, receipt_token FROM orders WHERE id = ?', [id]) : null;
  if (existing && orders.OPEN_STATUSES.includes(existing.status)) {
    db.run(
      `UPDATE orders
       SET fulfilment = ?, note = ?, customer_name = ?, customer_email = ?, customer_phone = ?, items_json = ?, amount_cents = ?
       WHERE id = ?`,
      [choice.method, choice.note, customer.name, customer.email, customer.phone, items, amount, id]
    );
    if (!existing.receipt_token) {
      db.run('UPDATE orders SET receipt_token = ? WHERE id = ?', [orders.newToken(), id]);
    }
  } else {
    id = db.run(
      `INSERT INTO orders
        (created_at, fulfilment, note, status, customer_name, customer_email, customer_phone, items_json, amount_cents, receipt_token)
       VALUES (?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?)`,
      [now, choice.method, choice.note, customer.name, customer.email, customer.phone, items, amount, orders.newToken()]
    );
    req.session.draftOrderId = id;
  }
  db.save();
  return { id, method: choice.method, note: choice.note, customer };
}

function orderIdFromCheckoutSession(session) {
  if (!session || !session.id) return 0;
  const bySession = db.get('SELECT id FROM orders WHERE stripe_session_id = ?', [session.id]);
  if (bySession) return bySession.id;
  const fromMeta = Number(session.metadata && session.metadata.order_id) || 0;
  if (!fromMeta) return 0;
  const row = db.get('SELECT id, stripe_session_id FROM orders WHERE id = ?', [fromMeta]);
  if (!row) return 0;
  if (row.stripe_session_id && row.stripe_session_id !== session.id) return 0;
  return row.id;
}

function applyPaidCheckoutSession(session) {
  if (!session || session.payment_status !== 'paid') return 0;
  const orderId = orderIdFromCheckoutSession(session);
  if (!orderId) return 0;
  const order = db.get('SELECT * FROM orders WHERE id = ?', [orderId]);
  if (!order) return 0;
  const incoming = orders.customerFromSession(session);
  const merged = orders.mergeCustomer(order, incoming);
  const amount = incoming.amount_cents || Number(order.amount_cents) || 0;
  db.run(
    `UPDATE orders
     SET stripe_session_id = ?, customer_name = ?, customer_email = ?, customer_phone = ?, amount_cents = ?,
         paid_at = ?, stripe_payment_intent = ?, stripe_customer_id = ?, receipt_token = ?
     WHERE id = ?`,
    [
      session.id || order.stripe_session_id || '',
      merged.customer_name,
      merged.customer_email,
      merged.customer_phone,
      amount,
      order.paid_at || new Date().toISOString(),
      incoming.payment_intent || order.stripe_payment_intent || '',
      incoming.customer_id || order.stripe_customer_id || '',
      order.receipt_token || orders.newToken(),
      orderId,
    ]
  );
  db.save();
  takeStockForPaidOrder(orderId);
  const saved = db.get('SELECT status, stock_applied FROM orders WHERE id = ?', [orderId]);
  return saved && saved.status !== 'draft' && saved.status !== 'checkout' && Number(saved.stock_applied) ? orderId : 0;
}

function takeStockForPaidOrder(orderId) {
  if (!orderId) return;
  const order = db.get('SELECT * FROM orders WHERE id = ?', [orderId]);
  if (!order || order.stock_applied) return;
  orders.parseItems(order.items_json).forEach((line) => {
    const product = db.get('SELECT id, stock, launched FROM products WHERE id = ?', [Number(line.id)]);
    if (!product || !Number(product.launched)) return;
    const qty = Math.max(0, parseInt(line.qty, 10) || 0);
    const next = Math.max(0, readStock(product.stock) - qty);
    db.run('UPDATE products SET stock = ?, in_stock = ? WHERE id = ?', [next, next > 0 ? 1 : 0, product.id]);
  });
  db.run('UPDATE orders SET status = ?, stock_applied = 1 WHERE id = ?', [orders.nextPaidStatus(order.status), order.id]);
  db.save();
}

async function finishPaidOrder(session, origin) {
  const orderId = applyPaidCheckoutSession(session);
  if (!orderId) return null;
  try {
    await correspondPaid(orderId, origin);
  } catch (err) {
    console.error('Paid order ' + orderId + ' was recorded. The correspondence was not.');
  }
  try {
    await zoho.postPaidOrder(db, orderId);
  } catch (err) {
    console.error('Paid order ' + orderId + ' was recorded. Zoho was not updated.');
  }
  return db.get('SELECT * FROM orders WHERE id = ?', [orderId]);
}

async function correspondPaid(orderId, origin) {
  const order = db.get('SELECT * FROM orders WHERE id = ?', [orderId]);
  if (!order || !orders.FULFILLED_STATUSES.includes(order.status)) return;
  const items = presentItems(order);
  const site = origin || shopOrigin();
  await sendOnce(order, 'confirmation_status', orders.confirmationLetter(order, items, site), order.customer_email, {
    origin: site,
    replyTo: contactInbox(),
  });
  await sendOnce(order, 'notice_status', orders.shopNotice(order, items), contactInbox(), {
    shop: true,
    replyTo: order.customer_email,
    origin: site,
  });
}

function stripeValue(name) {
  let key = String(process.env[name] || '').trim();
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  return key;
}

function stripeFromText(text) {
  const raw = String(text || '').trim();
  if (raw.startsWith('sk_test_') || raw.startsWith('sk_live_')) return raw.split(/\s/)[0];
  const match = raw.match(/sk_(?:live|test)_[A-Za-z0-9]+/);
  return match ? match[0] : '';
}

function stripeSecret() {
  const names = ['STRIPE_SECRET_KEY', 'PETITEBOTANICALS_KEY', 'SK'];
  for (const name of names) {
    const key = stripeFromText(stripeValue(name));
    if (key) return key;
  }
  return '';
}

function stripeReady() {
  const key = stripeSecret();
  return key.startsWith('sk_test_') || key.startsWith('sk_live_');
}

function stripeLive() {
  return stripeSecret().startsWith('sk_live_');
}

const LOCAL_COLLECTION_ONLY = true;

const DELIVERY_COPY = {
  delivery_label: 'Delivery nationwide',
  shipping_prompt: 'Where to leave the parcel, a gate, or a dog in the yard.',
  lockbox_note: 'The padlock code is the last four digits of your mobile number. We text you when the order is in the lockbox.',
};

const STANDARDS_FIELDS = PAGE_GROUPS.standards;
const PICKUP_FIELDS = PAGE_GROUPS.pickup;

function deliveryCopy() {
  const settings = settingsMap();
  const copy = {};
  let changed = false;
  Object.keys(DELIVERY_COPY).forEach((name) => {
    const value = settings[name];
    if (value == null || String(value).trim() === '') {
      const existing = db.get('SELECT name FROM settings WHERE name = ?', [name]);
      if (existing) db.run('UPDATE settings SET value = ? WHERE name = ?', [DELIVERY_COPY[name], name]);
      else db.run('INSERT INTO settings (name, value) VALUES (?, ?)', [name, DELIVERY_COPY[name]]);
      copy[name] = DELIVERY_COPY[name];
      changed = true;
    } else {
      copy[name] = value;
    }
  });
  if (changed) db.save();
  return copy;
}

function ensurePageCopy() {
  let settings = settingsMap();
  let changed = false;
  Object.keys(PAGE_COPY).forEach((name) => {
    if (Object.prototype.hasOwnProperty.call(settings, name)) return;
    db.run('INSERT INTO settings (name, value) VALUES (?, ?)', [name, PAGE_COPY[name]]);
    changed = true;
  });
  if (changed) settings = settingsMap();
  const returns = settings.returns_body;
  const oldReturnLine =
    'Write to us at {{email}} with your name, the order details, and whether this is a fault or a change of mind.';
  if (returns && String(returns).includes(oldReturnLine)) {
    db.run('UPDATE settings SET value = ? WHERE name = ?', [
      String(returns).replace(oldReturnLine, 'Tell us your name, the order details, and whether this is a fault or a change of mind. Write to us at {{email}}.'),
      'returns_body',
    ]);
    changed = true;
  }
  const previousInbox = 'petitebotanicalsnz@gmail.com';
  Object.keys(settings).forEach((name) => {
    const value = String(settings[name] == null ? '' : settings[name]);
    if (name === 'contact_email') {
      const current = value.trim().toLowerCase();
      if (current && current !== previousInbox) return;
      db.run('UPDATE settings SET value = ? WHERE name = ?', [PAGE_COPY.contact_email, name]);
      changed = true;
      return;
    }
    if (!value.includes(previousInbox)) return;
    db.run('UPDATE settings SET value = ? WHERE name = ?', [value.split(previousInbox).join(PAGE_COPY.contact_email), name]);
    changed = true;
  });
  if (changed) {
    db.save();
    return settingsMap();
  }
  return settings;
}

function savePageFields(names, body) {
  names.forEach((name) => {
    const value = String(body[name] == null ? '' : body[name]).replace(/\u0000/g, '').trim();
    const existing = db.get('SELECT name FROM settings WHERE name = ?', [name]);
    if (existing) db.run('UPDATE settings SET value = ? WHERE name = ?', [value, name]);
    else db.run('INSERT INTO settings (name, value) VALUES (?, ?)', [name, value]);
  });
  db.save();
}

function cleanNote(value) {
  return String(value == null ? '' : value).replace(/\u0000/g, '').trim().slice(0, 500);
}

function patchSetting(name, pairs) {
  const row = db.get('SELECT value FROM settings WHERE name = ?', [name]);
  if (!row) return false;
  let next = String(row.value).replace(/\r\n/g, '\n');
  let changed = false;
  pairs.forEach((pair) => {
    const from = String(pair[0] || '').replace(/\r\n/g, '\n');
    if (!from || !next.includes(from)) return;
    next = next.split(from).join(pair[1]);
    changed = true;
  });
  if (!changed) return false;
  next = next.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (next === String(row.value)) return false;
  db.run('UPDATE settings SET value = ? WHERE name = ?', [next, name]);
  return true;
}

function canonicalCopy(value) {
  return String(value == null ? '' : value)
    .replace(/\u0000/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function replaceSettingIfKnown(name, previousValues, nextValue) {
  const row = db.get('SELECT value FROM settings WHERE name = ?', [name]);
  if (!row) return false;
  const current = canonicalCopy(row.value);
  const next = canonicalCopy(nextValue);
  if (current === next) return false;
  if (!previousValues.some((value) => canonicalCopy(value) === current)) return false;
  db.run('UPDATE settings SET value = ? WHERE name = ?', [next, name]);
  return true;
}

function ensureLocalCollection() {
  let changed = false;
  changed = patchSetting('pickup_body', [
    [
      "At checkout, choose 'Local Pickup'. Once your order is ready, we will email you a collection code and pickup instructions.",
      'At checkout, leave a name for the lockbox. Once your order is ready, we email or text you the combination code.',
    ],
    [
      'Please leave the name for the parcel at checkout, or add a collection time that suits you.',
      'Leave the name for the collection at checkout, or add a time that suits you.',
    ],
    ['Nationwide delivery is still available when your parcel needs to travel.', ''],
    [
      'At checkout, choose local pickup. Leave the name on the parcel, or a time that suits. Delivery nationwide is still there when a parcel needs to travel.',
      'Collect from the studio lockbox in Rangiora. At checkout, leave a name for the lockbox. We email or text the combination code when the order is ready.',
    ],
    [
      'Collect from the studio lockbox in Rangiora. At checkout, leave a name for the lockbox. We email or text the combination code when the order is ready.',
      'There is no national delivery just yet, so collecting your order saves the shipping charge.\n\nAt checkout, give us the mobile number you want us to text. The padlock code is the last four digits of that number.\n\nWhen your order is in the lockbox, we text you to say it is ready, and where to collect it.',
    ],
    ['Local Pickup — Rangiora', ''],
    [
      'Collect your order from our secure Local Pickup Box in Rangiora.',
      'There is no national delivery just yet, so collecting your order saves the shipping charge.',
    ],
    [
      'At checkout, leave a name for the lockbox. Once your order is ready, we email or text you the combination code.',
      'At checkout, give us the mobile number you want us to text. The padlock code is the last four digits of that number.\n\nWhen your order is in the lockbox, we text you to say it is ready, and where to collect it.',
    ],
    ['Leave the name for the collection at checkout, or add a time that suits you.', ''],
    [
      'There is no national delivery just yet, so collecting your order saves the shipping charge.\n\nAt checkout, give us the mobile number you want us to text. The padlock code is the last four digits of that number.\n\nWhen your order is in the lockbox, we text you to say it is ready, and where to collect it.',
      'Collect your order in Rangiora. Your order will be placed in a secure lockbox on the property, secured with a padlock.\n\nAt checkout, enter the mobile number you would like us to text. Your padlock code will be the last four digits of that number.\n\nOnce your order is ready, we’ll text you with the collection address and instructions.\n\nNational delivery is not available yet, so Click & Collect saves the shipping charge.',
    ],

    [
      "There is no national delivery just yet, so collecting your order saves the shipping charge.\n\nAt checkout, give us the mobile number you want us to text. The padlock code is the last four digits of that number.\n\nWhen your order is in the lockbox, we text you to say it is ready, and where to collect it.",
      PAGE_COPY.pickup_body,
    ],
    [
      "Collect your order in Rangiora. Your order will be placed in a secure lockbox on the property, secured with a padlock.\n\nAt checkout, enter the mobile number you would like us to text. Your padlock code will be the last four digits of that number.\n\nOnce your order is ready, we’ll text you with the collection address and instructions.\n\nNational delivery is not available yet, so Click & Collect saves the shipping charge.",
      PAGE_COPY.pickup_body,
    ],
    [
      "Collect your order in Rangiora. Your order will be placed in a secure lockbox on the property, secured with a padlock.\n\nAt checkout, enter the mobile number you would like us to text. Your padlock code will be the last four digits of that number.\n\nOnce your order is ready, we'll text you with the collection address and instructions.\n\nNational delivery is not available yet, so Click & Collect saves the shipping charge.",
      PAGE_COPY.pickup_body,
    ],
  ]) || changed;
  changed = replaceSettingIfKnown('pickup_body', [
    "There is no national delivery just yet, so collecting your order saves the shipping charge.\n\nAt checkout, give us the mobile number you want us to text. The padlock code is the last four digits of that number.\n\nWhen your order is in the lockbox, we text you to say it is ready, and where to collect it.",
    "Collect your order in Rangiora. Your order will be placed in a secure lockbox on the property, secured with a padlock.\n\nAt checkout, enter the mobile number you would like us to text. Your padlock code will be the last four digits of that number.\n\nOnce your order is ready, we’ll text you with the collection address and instructions.\n\nNational delivery is not available yet, so Click & Collect saves the shipping charge.",
    "Collect your order in Rangiora. Your order will be placed in a secure lockbox on the property, secured with a padlock.\n\nAt checkout, enter the mobile number you would like us to text. Your padlock code will be the last four digits of that number.\n\nOnce your order is ready, we'll text you with the collection address and instructions.\n\nNational delivery is not available yet, so Click & Collect saves the shipping charge."
  ], PAGE_COPY.pickup_body) || changed;
  changed = patchSetting('pickup_lead', [
    ['A lock box is available for local pickups.', 'A lockbox on the property, with a padlock.'],
    ['A lockbox on the property, with a padlock.', ''],
  ]) || changed;
  changed = patchSetting('pickup_aside', [
    ['Local collection, or delivery nationwide.', 'Studio collection in Rangiora.'],
    ['Studio collection in Rangiora.', 'Collection in Rangiora.'],
    ['Local collection option.', 'Collection in Rangiora.'],
    ['Collection in Rangiora.', ''],
  ]) || changed;
  changed = replaceSettingIfKnown('pickup_aside', [
    'Local collection, or delivery nationwide.',
    'Studio collection in Rangiora.',
    'Local collection option.',
    'Collection in Rangiora.',
  ], PAGE_COPY.pickup_aside) || changed;
  changed = patchSetting('lockbox_note', [
    ['A lock box is available for local pickups.', 'The padlock code is the last four digits of your mobile number. We text you when the order is in the lockbox.'],
  ]) || changed;
  changed = patchSetting('terms_body', [
    [
      'Delivery and local pickup options are described on our Delivery & Pickup page and again at checkout.',
      'Click and collect from the studio lockbox is described on the Click & Collect page and again at checkout.',
    ],
    [
      'Click and collect from the studio lockbox is described on the Click & Collect page and again at checkout.',
      'Collection from the lockbox is described on the Click & Collect page and again at checkout.',
    ],
    [
      'Delivery and local pickup are described on the [Delivery & Pick up](/pickup) page and again at checkout. Please give a delivery address we can reach, or the name and time that suit a local pickup. Risk in the goods passes to you when the parcel is delivered to the address you gave, or when you collect it.',
      'Click and collect from the studio lockbox is described on the [Click & Collect](/pickup) page and again at checkout. Leave the name for the lockbox, or a time that suits. Risk in the goods passes to you when you collect your order.',
    ],
    [
      'Click and collect from the studio lockbox is described on the [Click & Collect](/pickup) page and again at checkout. Leave the name for the lockbox, or a time that suits. Risk in the goods passes to you when you collect your order.',
      'Collection from the lockbox is described on the [Click & Collect](/pickup) page and again at checkout. Give us the mobile number you want us to text. The padlock code is the last four digits of that number. Risk in the goods passes to you when you collect your order.',
    ],
    [
      'Please provide a delivery address we can reach, or the name and pickup time that suit a local pickup.',
      'Leave the name for the lockbox, or a time that suits.',
    ],
    [
      'Leave the name for the lockbox, or a time that suits.',
      'Give us the mobile number you want us to text. The padlock code is the last four digits of that number.',
    ],
    [
      'Risk in the products passes to you when the parcel is delivered to the address you provided, or when you collect your order.',
      'Risk in the products passes to you when you collect your order.',
    ],
  ]) || changed;
  const terms = db.get('SELECT value FROM settings WHERE name = ?', ['terms_body']);
  if (terms) {
    const normalized = String(terms.value).replace(/\r\n/g, '\n');
    const next = normalized.replace(/^Delivery and pickup$/m, 'Collection');
    if (next !== normalized) {
      db.run('UPDATE settings SET value = ? WHERE name = ?', [next, 'terms_body']);
      changed = true;
    }
  }
  changed = patchSetting('privacy_body', [
    ['and delivery or pickup details', 'and collection details'],
    ['about delivery or pickup', 'about collection'],
    [
      'If you do not give us the details a courier or pickup requires, we may not be able to complete your order.',
      'If you do not give us a name for the lockbox, we may not be able to complete your order.',
    ],
    [
      'If you do not give us a name for the lockbox, we may not be able to complete your order.',
      'If you do not give us a mobile number for the lockbox, we may not be able to complete your order.',
    ],
    [
      'If you do not give us the details a courier or a pickup needs, we may not be able to complete the order.',
      'If you do not give us a name for the lockbox, we may not be able to complete the order.',
    ],
    [
      'If you do not give us a name for the lockbox, we may not be able to complete the order.',
      'If you do not give us a mobile number for the lockbox, we may not be able to complete the order.',
    ],
    [
      'Take, make, and deliver an order, or hold it for local pickup',
      'Take, make, and hold an order for studio collection',
    ],
    [
      'Take, make, and hold an order for studio collection',
      'Take, make, and hold an order for collection from the lockbox',
    ],
    [
      'Take, make and deliver an order, or hold it for local pickup',
      'Take, make and hold an order for studio collection',
    ],
    [
      'Take, make and hold an order for studio collection',
      'Take, make and hold an order for collection from the lockbox',
    ],
    ['A courier, when you choose delivery', ''],
  ]) || changed;
  changed = patchSetting('returns_body', [
    ['within 14 days of delivery or pickup', 'within 14 days of collection'],
    [' The original delivery charge is not refunded on a change of mind.', ''],
    ['The original delivery charge is not refunded on a change of mind.', ''],
    [
      'Delivery and pickup options are on the Delivery & Pick up page.',
      'Collection is on the Click & Collect page.',
    ],
    [
      'Delivery and pickup options are on the [Delivery & Pick up](/pickup) page.',
      'Collection is on the [Click & Collect](/pickup) page.',
    ],
  ]) || changed;
  const faqUpdates = [
    {
      id: 39,
      question: 'Where do you deliver, and do you offer local pick up?',
      nextQuestion: 'How do I collect my order?',
      answer:
        'Orders are collected from a lockbox on the property in Rangiora. At checkout, give us the mobile number you want us to text. The padlock code is the last four digits of that number.\n\nWe text you when the order is in the lockbox, and where to collect it.\n\nThe arrangements are on [Click & Collect](/pickup).',
    },
    {
      id: 41,
      question: 'When will my order be ready or dispatched?',
      nextQuestion: 'When will my order be ready?',
      answer:
        'Because everything is made in small batches, orders are usually placed in the lockbox within 1 to 2 business days. We text you when it is ready. The padlock code is the last four digits of the mobile number you gave at checkout.',
    },
    {
      id: 40,
      question: 'How does the Local Pickup lockbox work?',
      nextQuestion: 'How does the Local Pickup lockbox work?',
      answer:
        'The lockbox is on the property, with a padlock.\n\nAt checkout, give us the mobile number you want us to text. The padlock code is the last four digits of that number. We text you when the order is in the lockbox, and where to collect it.',
    },
    {
      id: 42,
      question: 'What happens if an item arrives damaged?',
      nextQuestion: 'What happens if an item is damaged?',
      answer:
        'If a product is damaged when you collect it, take a photo and contact us. We will arrange a replacement.',
    },
  ];
  faqUpdates.forEach((row) => {
    const current = db.get('SELECT id, question, answer FROM faqs WHERE id = ?', [row.id]);
    if (!current || current.question !== row.question || current.answer === row.answer) return;
    db.run('UPDATE faqs SET question = ?, answer = ? WHERE id = ?', [row.nextQuestion, row.answer, row.id]);
    changed = true;
  });
  faqUpdates.forEach((row) => {
    db.all('SELECT id, answer FROM faqs WHERE question = ?', [row.nextQuestion]).forEach((current) => {
      if (current.answer === row.answer) return;
      if (!/combination code|unique access code/i.test(current.answer)) return;
      db.run('UPDATE faqs SET answer = ? WHERE id = ?', [row.answer, current.id]);
      changed = true;
    });
  });
  if (changed) db.save();
}

function readFulfilment(body) {
  const method = LOCAL_COLLECTION_ONLY || (body && body.fulfilment === 'pickup') ? 'pickup' : 'delivery';
  let raw = '';
  if (body && body.note != null && body.shipping_note == null && body.pickup_note == null) {
    raw = body.note;
  } else if (method === 'pickup') {
    raw = body && body.pickup_note != null ? body.pickup_note : '';
  } else {
    raw = body && body.shipping_note != null ? body.shipping_note : '';
  }
  return { method, note: cleanNote(raw) };
}

function checkoutLocals(cart, opts) {
  opts = opts || {};
  const saved = opts.saved || { method: LOCAL_COLLECTION_ONLY ? 'pickup' : 'delivery', note: '' };
  const method = LOCAL_COLLECTION_ONLY || saved.method === 'pickup' ? 'pickup' : 'delivery';
  const note = saved.note || '';
  const customer = opts.customer || {
    name: saved.name || '',
    email: saved.email || '',
    phone: saved.phone || '',
  };
  return {
    title: 'Checkout',
    cart,
    stripeReady: Object.prototype.hasOwnProperty.call(opts, 'stripeReady') ? opts.stripeReady : stripeReady(),
    stripeLive: stripeLive(),
    stripeError: opts.stripeError || null,
    copy: deliveryCopy(),
    localCollection: LOCAL_COLLECTION_ONLY,
    fulfilment: method,
    shippingNote: method === 'delivery' ? note : '',
    pickupNote: method === 'pickup' ? note : '',
    customer,
    customerErrors: opts.customerErrors || {},
  };
}

// Product images are stored in the database so a restart keeps them.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 6 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (/^image\/(jpeg|png|webp|gif)$/.test(file.mimetype)) cb(null, true);
    else cb(new Error('Use a JPG, PNG, WEBP or GIF image.'));
  },
});

function storeUpload(file) {
  if (!file || !file.buffer || !file.buffer.length) return '';
  const id = db.run('INSERT INTO media (mime, data, created_at) VALUES (?, ?, ?)', [
    file.mimetype,
    new Uint8Array(file.buffer),
    new Date().toISOString(),
  ]);
  db.save();
  return id ? '/media/' + id : '';
}

const UPLOADS_DIR = path.join(__dirname, 'public', 'uploads');

function liveImage(src) {
  const value = String(src || '');
  if (!value.startsWith('/uploads/')) return value;
  return fs.existsSync(path.join(UPLOADS_DIR, path.basename(value))) ? value : '';
}

const MENU_SAMPLES = {
  'botanical-perfumes': '/images/mockups/perfume-dropper.jpg',
  balms: '/images/mockups/balm-green.jpg',
  'mist-sprays': '/images/mockups/magnesium-spray.jpg',
  'room-mists': '/images/mockups/room-mist.jpg',
};

function menuImageFor(cat, settings) {
  const saved = liveImage(settings && settings['menu_image_' + cat.slug]);
  return saved || MENU_SAMPLES[cat.slug] || '/images/brand/meadow.jpg';
}

function sizedMedia(src, width) {
  const value = String(src || '');
  if (value.startsWith('/media/') && !/[?&]w=/.test(value)) return value + '?w=' + width;
  return value;
}

const COMING_SOON_DEFAULTS = ['botanical-perfumes'];

function ensureComingSoon() {
  let changed = false;
  COMING_SOON_DEFAULTS.forEach((slug) => {
    const name = 'coming_soon_' + slug;
    if (db.get('SELECT name FROM settings WHERE name = ?', [name])) return;
    db.run('INSERT INTO settings (name, value) VALUES (?, ?)', [name, '1']);
    changed = true;
  });
  if (changed) db.save();
}

function isComingSoon(cat, settings) {
  if (!cat) return false;
  return String((settings || settingsMap())['coming_soon_' + cat.slug] || '') === '1';
}

function isHidden(cat, settings) {
  if (!cat) return false;
  return String((settings || settingsMap())['hidden_' + cat.slug] || '') === '1';
}

function publicCategories(settings) {
  const s = settings || settingsMap();
  return categories().filter((cat) => !isHidden(cat, s));
}

function hiddenCategoryIds(settings) {
  const s = settings || settingsMap();
  return new Set(categories().filter((cat) => isHidden(cat, s) || isComingSoon(cat, s)).map((cat) => Number(cat.id)));
}

function shopName(name) {
  return String(name || '').replace(/\s*\(starter\)\s*/gi, ' ').trim();
}

function onSale(rows, settings) {
  const hidden = hiddenCategoryIds(settings);
  return rows.filter((row) => !hidden.has(Number(row.category_id)));
}

function looseText(text) {
  return String(text || '').replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/\s+/g, ' ').trim();
}

function faqScopeRows(scope, question) {
  if (scope.general) {
    return db.all('SELECT * FROM faqs WHERE category_id = 0 AND product_id IS NULL AND question = ?', [question]);
  }
  if (scope.category) {
    const cat = db.get('SELECT id FROM categories WHERE slug = ?', [scope.category]);
    return cat ? db.all('SELECT * FROM faqs WHERE category_id = ? AND product_id IS NULL AND question = ?', [cat.id, question]) : [];
  }
  // Matched on the answer text, because a product question can be copied to several products.
  return db.all('SELECT * FROM faqs WHERE product_id IS NOT NULL AND question = ?', [question]);
}

function ensureCopyPolish() {
  let changed = false;
  const mists = db.get('SELECT id, name, about_title FROM categories WHERE slug = ?', ['mist-sprays']);
  if (mists && mists.name === 'Magnesium Body Mist') {
    db.run('UPDATE categories SET name = ? WHERE id = ?', ['Magnesium Body Mists', mists.id]);
    changed = true;
  }
  if (mists && mists.about_title === 'About our Magnesium Body Mist') {
    db.run('UPDATE categories SET about_title = ? WHERE id = ?', ['About our Magnesium Body Mists', mists.id]);
    changed = true;
  }
  Object.keys(CATEGORY_COPY).forEach((slug) => {
    const row = db.get('SELECT id, intro FROM categories WHERE slug = ?', [slug]);
    if (!row || String(row.intro || '').trim() === CATEGORY_COPY[slug].intro.trim()) return;
    if (!CATEGORY_COPY[slug].was.includes(fingerprint(row.intro))) return;
    db.run('UPDATE categories SET intro = ? WHERE id = ?', [CATEGORY_COPY[slug].intro, row.id]);
    changed = true;
  });
  Object.keys(PRODUCT_COPY).forEach((slug) => {
    const row = db.get('SELECT * FROM products WHERE slug = ?', [slug]);
    if (!row) return;
    Object.keys(PRODUCT_COPY[slug]).forEach((field) => {
      const spec = PRODUCT_COPY[slug][field];
      if (String(row[field] || '').trim() === spec.text.trim()) return;
      if (fingerprint(row[field]) !== spec.was) return;
      db.run('UPDATE products SET ' + field + ' = ? WHERE id = ?', [spec.text, row.id]);
      changed = true;
    });
  });
  const soothing = db.get('SELECT * FROM products WHERE slug = ?', ['soothing-balm-fragrance-free']);
  if (soothing) {
    ['ingredients', 'short_description', 'long_description', 'how_to_use', 'precautions', 'notes'].forEach((field) => {
      const next = withoutGlossaryPrompt(soothing[field]);
      if (next === String(soothing[field] || '')) return;
      db.run('UPDATE products SET ' + field + ' = ? WHERE id = ?', [next, soothing.id]);
      changed = true;
    });
  }
  PRODUCT_RENAMES.forEach((rename) => {
    const row = db.get('SELECT id, ' + rename.field + ' AS value FROM products WHERE slug = ?', [rename.slug]);
    if (!row || row.value !== rename.from) return;
    db.run('UPDATE products SET ' + rename.field + ' = ? WHERE id = ?', [rename.to, row.id]);
    changed = true;
  });
  FAQ_EDITS.forEach((edit) => {
    faqScopeRows(edit.scope, edit.question).forEach((faq) => {
      if (!looseText(faq.answer).includes(looseText(edit.has))) return;
      if (edit.remove) {
        db.run('DELETE FROM faqs WHERE id = ?', [faq.id]);
      } else {
        const answer = edit.answer || (edit.find ? String(faq.answer).split(edit.find).join(edit.replace) : faq.answer);
        db.run('UPDATE faqs SET question = ?, answer = ? WHERE id = ?', [edit.nextQuestion || faq.question, answer, faq.id]);
      }
      changed = true;
    });
  });
  db.all('SELECT id, question, answer FROM faqs').forEach((faq) => {
    let question = String(faq.question || '');
    let answer = String(faq.answer || '');
    FAQ_TEXT_FIXES.forEach(([from, to]) => {
      question = question.split(from).join(to);
      answer = answer.split(from).join(to);
    });
    if (question === faq.question && answer === faq.answer) return;
    db.run('UPDATE faqs SET question = ?, answer = ? WHERE id = ?', [question, answer, faq.id]);
    changed = true;
  });
  if (changed) db.save();
}

app.use((req, res, next) => {
  tidySessionCart(req.session);
  const lines = cartLines(req.session.cart);
  res.locals.cartCount = lines.items.reduce((sum, item) => sum + item.qty, 0);
  res.locals.cartSubtotal = lines.subtotal;
  res.locals.settings = settingsMap();
  res.locals.categories = publicCategories(res.locals.settings);
  res.locals.allCategories = categories();
  res.locals.menuImageFor = menuImageFor;
  res.locals.sizedMedia = sizedMedia;
  res.locals.liveImage = liveImage;
  res.locals.responsiveImage = (src, kind) => images.imageAttrs(liveImage(src), kind || 'card');
  res.locals.isHidden = (cat) => isHidden(cat, res.locals.settings);
  res.locals.isComingSoon = (cat) => isComingSoon(cat, res.locals.settings);
  res.locals.nzd = nzd;
  res.locals.path = req.path;
  res.locals.admin = !!req.session.admin;
  res.locals.flash = req.session.flash || null;
  delete req.session.flash;
  res.locals.year = new Date().getFullYear();
  res.locals.assetVersion = stillRoomVersion;
  res.locals.segments = segments;
  res.locals.contentBlocks = (raw) => parsePolicy(raw || '').blocks;
  res.locals.textBlocks = aboutBlocks;
  res.locals.shopName = shopName;
  res.locals.origin = publicOrigin(req);
  res.locals.description = 'Petite Botanicals. Small-batch botanical perfume oils, balms and mists made in Canterbury, New Zealand.';
  res.locals.canonical = res.locals.origin + (req.path === '/search' ? '/search' : req.path);
  res.locals.jsonLd = (data) => JSON.stringify(data).replace(/</g, '\\u003c');
  res.locals.schemaGraph = agent.businessGraph(res.locals.origin, res.locals.settings.contact_email);
  next();
});

function requireAdmin(req, res, next) {
  if (!req.session.admin) return res.redirect('/admin/login');
  next();
}

function productFields(body, file, existing) {
  return {
    name: String(body.name || '').trim(),
    category_id: Number(body.category_id),
    price_cents: dollarsToCents(body.price),
    size: String(body.size || '').trim(),
    short_description: String(body.short_description || '').trim(),
    long_description: String(body.long_description || '').trim(),
    notes: String(body.notes || '').trim(),
    ingredients: String(body.ingredients || '').trim(),
    how_to_use: String(body.how_to_use || '').trim(),
    precautions: String(body.precautions || '').trim(),
    image: file ? storeUpload(file) : existing ? existing.image : '',
    featured: body.featured ? 1 : 0,
    stock: readStock(body.stock),
    launched: existing && Number(existing.launched) ? 1 : 0,
    in_stock: existing && Number(existing.launched) && readStock(body.stock) > 0 ? 1 : 0,
    is_starter: body.is_starter ? 1 : 0,
    sku: zoho.cleanSku(body.sku),
  };
}

function zohoDesk() {
  const last = zoho.lastSync(db);
  return {
    zohoConfigured: zoho.configured(),
    zohoSync: last ? { at: orders.shopWhen(last.at), message: last.message } : null,
  };
}

const COLLECTION_VIDEOS = {
  'botanical-perfumes': '/videos/perfumes.mp4',
  balms: '/videos/balms.mp4',
  'mist-sprays': '/videos/sprays.mp4',
  'room-mists': '/videos/room-mist.mp4',
};

const HOME_COLLECTION_ORDER = ['balms', 'botanical-perfumes', 'room-mists', 'mist-sprays'];

const HOME_COLLECTION_LINES = {
  balms: 'Small-batch balms for hands, body and everyday skin care.',
  'botanical-perfumes': 'Hand-blended botanical perfume oils, made in Canterbury.',
  'room-mists': 'Botanical sprays for a gentle scent at home.',
  'mist-sprays': 'Magnesium mists for underarms and everyday body care.',
};

function featuredRows() {
  return db.all(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug
     FROM products p JOIN categories c ON c.id = p.category_id
     WHERE p.featured = 1 AND p.launched = 1 ORDER BY c.sort_order, p.id`
  );
}

function launchedCountMap() {
  const counts = {};
  db.all('SELECT category_id, COUNT(*) AS n FROM products WHERE launched = 1 GROUP BY category_id').forEach((row) => {
    counts[row.category_id] = Number(row.n) || 0;
  });
  return counts;
}

function shopRows() {
  return db.all(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug
     FROM products p JOIN categories c ON c.id = p.category_id
     WHERE p.launched = 1
     ORDER BY c.sort_order, p.id`
  );
}

function warmCatalog() {
  settingsMap();
  categories();
  featuredRows();
  launchedCountMap();
  shopRows();
  allTestimonials();
}

function publicCatalog(req) {
  const settings = settingsMap();
  return {
    origin: publicOrigin(req),
    email: settings.contact_email || agent.CONTACT_EMAIL,
    products: onSale(shopRows(), settings),
    categories: publicCategories(settings).map((cat) => ({ name: cat.name, slug: cat.slug })),
  };
}

function featuredForAgents(settings) {
  const featured = onSale(featuredRows(), settings);
  if (featured.length) return featured.slice(0, 12);
  return onSale(shopRows(), settings).slice(0, 8);
}

app.get('/', (req, res) => {
  const settings = settingsMap();
  const featured = onSale(featuredRows(), settings);
  const launchedCounts = launchedCountMap();
  const cats = publicCategories(settings).map((cat) => {
    const video = COLLECTION_VIDEOS[cat.slug] || '';
    const comingSoon = isComingSoon(cat, settings);
    const customLine = String(settings['home_line_' + cat.slug] || '').trim();
    return Object.assign({}, cat, {
      count: launchedCounts[cat.id] || 0,
      video,
      videoType: video.endsWith('.mov') ? 'video/quicktime' : 'video/mp4',
      line: comingSoon ? 'Coming soon.' : (customLine || HOME_COLLECTION_LINES[cat.slug] || ''),
      still: video ? '' : sizedMedia(liveImage(cat.hero_image) || menuImageFor(cat, settings), 960),
      comingSoon,
    });
  });
  cats.sort((a, b) => {
    const ai = HOME_COLLECTION_ORDER.indexOf(a.slug);
    const bi = HOME_COLLECTION_ORDER.indexOf(b.slug);
    return (ai < 0 ? HOME_COLLECTION_ORDER.length : ai) - (bi < 0 ? HOME_COLLECTION_ORDER.length : bi);
  });
  const testimonials = allTestimonials().filter((row) => Number(row.published));
  const hero = liveImage(settings.hero_image) || '/images/brand/meadow.jpg';
  const origin = publicOrigin(req);
  const agentProducts = featuredForAgents(settings);
  const agentFaqs = db.all(
    'SELECT question, answer FROM faqs WHERE category_id = 0 AND product_id IS NULL ORDER BY sort_order, id LIMIT 8'
  );
  res.locals.schemaGraph = agent.homepageGraph(origin, {
    email: settings.contact_email,
    products: agentProducts,
    faqs: agentFaqs,
  });
  res.set('Link', agent.linkHeader(origin));
  res.set('Vary', 'Accept');
  if (agent.wantsMarkdown(req.get('accept'))) {
    res.type('text/markdown').send(agent.homepageMarkdown(origin, { email: settings.contact_email, products: agentProducts }));
    return;
  }
  res.render('home', {
    title: 'Home',
    settings,
    featured,
    cats,
    testimonials,
    hero,
    preloadImage: hero === '/images/brand/meadow.jpg' ? '/images/brand/meadow.webp' : hero,
  });
});

app.get('/shop', (req, res) => {
  const settings = settingsMap();
  const products = onSale(shopRows(), settings);
  res.render('shop', { title: 'Shop', settings, products });
});

function searchSnippet(text, q) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const at = clean.toLowerCase().indexOf(String(q || '').toLowerCase());
  if (at < 0) return clean.slice(0, 180);
  const start = Math.max(0, at - 48);
  const slice = clean.slice(start, start + 180);
  return (start ? '…' : '') + slice + (start + 180 < clean.length ? '…' : '');
}

function productMatch(product, q) {
  const needle = q.toLowerCase();
  const fields = [
    ['the name', product.name],
    ['the description', product.short_description],
    ['the ingredients', product.ingredients],
    ['the notes', product.notes],
    ['how to use', product.how_to_use],
    ['the precautions', product.precautions],
    ['the description', product.long_description],
    ['the size', product.size],
    ['the collection', product.category_name],
  ];
  const hit = fields.find((pair) => String(pair[1] || '').toLowerCase().includes(needle));
  return hit ? hit[0] : '';
}

app.get('/search', (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 80);
  const like = '%' + q.replace(/[%_]/g, '') + '%';
  const products = q
    ? onSale(db.all(
        `SELECT p.*, c.name AS category_name, c.slug AS category_slug
         FROM products p JOIN categories c ON c.id = p.category_id
         WHERE p.launched = 1 AND (
            p.name LIKE ? OR p.short_description LIKE ? OR p.long_description LIKE ?
            OR p.notes LIKE ? OR p.ingredients LIKE ? OR p.how_to_use LIKE ?
            OR p.precautions LIKE ? OR p.size LIKE ? OR c.name LIKE ?)
         ORDER BY CASE WHEN p.name LIKE ? THEN 0 ELSE 1 END, p.name`,
        [like, like, like, like, like, like, like, like, like, like]
      )).map((product) => Object.assign(product, { match: productMatch(product, q) }))
    : [];
  const needle = q.toLowerCase();
  const terms = q
    ? parseGlossary(ensurePageCopy().glossary_entries)
        .map((entry) => {
          const term = entry.term.toLowerCase();
          const inci = entry.inci.toLowerCase();
          const body = entry.body.toLowerCase();
          let where = '';
          if (term.includes(needle)) where = 'heading';
          else if (inci.includes(needle)) where = 'inci';
          else if (body.includes(needle)) where = 'body';
          if (!where) return null;
          return Object.assign({}, entry, { where, snippet: searchSnippet(entry.body || entry.inci, q) });
        })
        .filter(Boolean)
        .sort((a, b) => {
          const rank = { heading: 0, inci: 1, body: 2 };
          return rank[a.where] - rank[b.where] || a.term.localeCompare(b.term);
        })
    : [];
  res.render('search', {
    title: q ? 'Search · ' + q : 'Search',
    q,
    products,
    terms,
    description: q
      ? 'Search Petite Botanicals for “' + q + '” across products, ingredients, and the glossary.'
      : 'Search Petite Botanicals products, ingredient names, and the glossary.',
  });
});

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send(agent.robotsTxt(publicOrigin(req)));
});

app.get('/llms.txt', (req, res) => {
  const catalog = publicCatalog(req);
  res.type('text/plain').send(agent.llmsTxt(catalog.origin, catalog.categories));
});

app.get('/index.md', (req, res) => {
  const settings = settingsMap();
  const origin = publicOrigin(req);
  res.set('Link', agent.linkHeader(origin));
  res.set('Vary', 'Accept');
  res.type('text/markdown').send(agent.homepageMarkdown(origin, { email: settings.contact_email, products: featuredForAgents(settings) }));
});

app.get('/sitemap.xml', (req, res) => {
  const origin = publicOrigin(req);
  const paths = ['/', '/shop', '/about', '/contact', '/standards', '/glossary', '/faq', '/pickup', '/returns', '/privacy', '/terms'];
  publicCategories().forEach((cat) => paths.push('/category/' + cat.slug));
  onSale(db.all('SELECT slug, category_id FROM products WHERE launched = 1 ORDER BY id')).forEach((product) => paths.push('/product/' + product.slug));
  res.type('application/xml').send(agent.sitemapXml(origin, paths));
});

function sendMcp(res, result) {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  if (result.status === 202) return res.status(202).end();
  res.status(result.status || 200).json(result.body);
}

app.options('/mcp', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.status(204).end();
});

app.get('/mcp', (req, res) => {
  const card = agent.serverCard(publicOrigin(req));
  res.set('Access-Control-Allow-Origin', '*');
  res.json({
    name: card.name,
    version: card.version,
    endpoint: card.endpoint,
    protocolVersion: card.protocolVersion,
    capabilities: card.capabilities,
    instructions: 'POST JSON-RPC 2.0. Methods: initialize, ping, tools/list, tools/call.',
  });
});

app.post('/mcp', express.raw({ type: () => true, limit: '64kb' }), (req, res) => {
  let body;
  try {
    const raw = Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '';
    body = JSON.parse(raw);
  } catch (err) {
    return sendMcp(res, { status: 400, body: { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null } });
  }
  if (!body || typeof body !== 'object') {
    return sendMcp(res, { status: 400, body: { jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null } });
  }
  sendMcp(res, agent.dispatchMcp(body, publicCatalog(req)));
});

app.get('/.well-known/mcp/server-card.json', (req, res) => {
  res.set('Access-Control-Allow-Origin', '*');
  res.json(agent.serverCard(publicOrigin(req)));
});

app.get('/category/:slug', (req, res) => {
  const category = db.get('SELECT * FROM categories WHERE slug = ?', [req.params.slug]);
  if (!category || isHidden(category)) return res.status(404).render('missing', { title: 'Not found', status: 404 });
  const products = db.all(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug
     FROM products p JOIN categories c ON c.id = p.category_id
     WHERE p.category_id = ? AND p.launched = 1 ORDER BY p.is_starter, p.id`,
    [category.id]
  );
  const faqs = db.all(
    'SELECT * FROM faqs WHERE category_id = ? AND product_id IS NULL ORDER BY sort_order, id',
    [category.id]
  );
  const comingSoon = isComingSoon(category);
  res.render('category', {
    title: category.name,
    category,
    comingSoon,
    products: comingSoon ? [] : products,
    faqs: comingSoon ? [] : faqs,
    aboutBlocks: comingSoon ? [] : aboutBlocks(category.intro),
    faqHeading: categoryHeading(category),
  });
});

app.get('/product/:slug', (req, res) => {
  const product = db.get(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug
     FROM products p JOIN categories c ON c.id = p.category_id
     WHERE p.slug = ?`,
    [req.params.slug]
  );
  if (!product || !Number(product.launched)) return res.status(404).render('missing', { title: 'Not found', status: 404 });
  const productCategory = db.get('SELECT * FROM categories WHERE id = ?', [product.category_id]);
  if (productCategory && isHidden(productCategory)) return res.status(404).render('missing', { title: 'Not found', status: 404 });
  if (productCategory && isComingSoon(productCategory)) return res.redirect('/category/' + product.category_slug);
  const related = db.all(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug
     FROM products p JOIN categories c ON c.id = p.category_id
     WHERE p.category_id = ? AND p.id != ? AND p.launched = 1 ORDER BY p.id LIMIT 3`,
    [product.category_id, product.id]
  );
  const description = [product.name, product.category_name, product.short_description, product.ingredients]
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  res.render('product', { title: shopName(product.name), product, related, faqs: faqsForProduct(product), description });
});

app.get('/faq', (req, res) => {
  const groups = FAQ_TOPICS.map((topic) => ({
    id: topic.id,
    title: topic.title,
    faqs: db.all(
      'SELECT * FROM faqs WHERE category_id = 0 AND topic = ? AND product_id IS NULL ORDER BY sort_order, id',
      [topic.id]
    ),
  }));
  const graph = agent.businessGraph(publicOrigin(req), settingsMap().contact_email);
  graph['@graph'].push(agent.faqGraph(publicOrigin(req), groups));
  res.locals.schemaGraph = graph;
  res.render('faq', { title: 'FAQs', groups });
});

app.get('/about', (req, res) => {
  const settings = ensurePageCopy();
  res.render('about', {
    title: settings.story_headline || 'Our Story',
    settings,
    blocks: parsePolicy(settings.story_body, settings.contact_email).blocks,
  });
});

app.get('/standards', (req, res) => {
  res.render('standards', { title: 'Our Standards', settings: ensurePageCopy() });
});

app.get('/pickup', (req, res) => {
  res.render('pickup', { title: 'Click & Collect', settings: ensurePageCopy() });
});

const CONTACT_TOPICS = ['An order', 'A product or fragrance', 'Click & Collect enquiry', 'A testimonial', 'Something else'];
const TESTIMONIAL_TOPIC = 'A testimonial';
const contactHits = new Map();

function contactInbox() {
  const settings = ensurePageCopy();
  const saved = String(settings.contact_email || '').trim();
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(saved)) return saved;
  return PAGE_COPY.contact_email;
}

function blankNote() {
  return { name: '', email: '', topic: '', message: '', permit: false, showTown: false, town: '' };
}

function readContact(body) {
  const name = String(body.name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const email = String(body.email || '').replace(/\s+/g, '').trim().slice(0, 120);
  const topic = CONTACT_TOPICS.includes(body.topic) ? body.topic : '';
  const message = String(body.message || '').trim().slice(0, 1500);
  const permit = body.permit === 'on' || body.permit === 'yes';
  const showTown = body.show_town === 'on' || body.show_town === 'yes';
  const town = String(body.town || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const testimonial = topic === TESTIMONIAL_TOPIC;
  const errors = {};
  if (name.length < 2) errors.name = 'Please add your name.';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) errors.email = 'Please add an email we can reply to.';
  if (!topic) errors.topic = 'Choose what the note is about.';
  if (message.length < 8) {
    errors.message = testimonial ? 'Write the words you’d like us to show.' : 'Write a short note so we know how to help.';
  } else if (testimonial && message.length > 600) {
    errors.message = 'Keep a homepage note to 600 characters.';
  }
  if (testimonial && !permit) errors.permit = 'Tick this if you’re happy for us to show your words and your name.';
  if (testimonial && showTown && town.length < 2) errors.town = 'Add the town you’d like us to show.';
  return { name, email, topic, message, permit, showTown, town, errors, trapped: Boolean(body.leave_unticked) };
}

function saveTestimonialDraft(note) {
  const max = db.get('SELECT COALESCE(MAX(sort_order), -1) AS m FROM testimonials');
  db.run(
    'INSERT INTO testimonials (quote, name, detail, rating, published, sort_order, created_at) VALUES (?, ?, ?, 0, 0, ?, ?)',
    [note.message.slice(0, 600), note.name, note.showTown ? note.town : '', Number(max.m) + 1, new Date().toISOString()]
  );
  db.save();
}

function contactMailto(note, inbox) {
  const lines = ['Name: ' + note.name, 'Email: ' + note.email, 'About: ' + note.topic];
  if (note.showTown && note.town) lines.push('Town: ' + note.town);
  lines.push('', note.message);
  const body = lines.join('\n');
  return (
    'mailto:' +
    inbox +
    '?subject=' +
    encodeURIComponent('Petite Botanicals — ' + note.topic) +
    '&body=' +
    encodeURIComponent(body)
  );
}

function tooManyNotes(ip) {
  const now = Date.now();
  const recent = (contactHits.get(ip) || []).filter((time) => now - time < 60 * 60 * 1000);
  contactHits.set(ip, recent);
  return recent.length >= 5;
}

function rememberNote(ip) {
  const now = Date.now();
  const recent = contactHits.get(ip) || [];
  recent.push(now);
  contactHits.set(ip, recent);
}

function renderContact(res, extras) {
  res.render(
    'contact',
    Object.assign(
      {
        title: 'Contact',
        description: 'Write to Petite Botanicals in Canterbury. Questions about an order, a scent, or local pickup.',
        inbox: contactInbox(),
        topics: CONTACT_TOPICS,
        sent: false,
        testimonialSent: false,
        copySent: false,
        sendFailed: false,
        limited: false,
        note: blankNote(),
        errors: {},
        mailto: '',
        mailDetail: '',
      },
      extras
    )
  );
}

function saveContactNote(note, inbox) {
  try {
    const id = db.run(
      'INSERT INTO contact_notes (created_at, name, email, topic, message, inbox) VALUES (?, ?, ?, ?, ?, ?)',
      [new Date().toISOString(), note.name, note.email, note.topic, note.message, inbox]
    );
    db.save();
    return id;
  } catch (err) {
    console.error('Could not save a contact note: ' + (err && err.message ? err.message : 'unknown'));
    return 0;
  }
}

function recordContactNote(id, result) {
  if (!id) return;
  try {
    db.run('UPDATE contact_notes SET status = ?, copy_status = ?, detail = ? WHERE id = ?', [
      result && result.ok ? 'sent' : 'failed',
      result && result.copy ? 'sent' : 'failed',
      String((result && result.detail) || '').slice(0, 600),
      id,
    ]);
    db.save();
  } catch (err) {
    console.error('Could not record contact note ' + id + ': ' + (err && err.message ? err.message : 'unknown'));
  }
}

function deskWhen(iso) {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return String(iso || '');
  return at.toLocaleString('en-NZ', {
    timeZone: 'Pacific/Auckland',
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function contactThanks(testimonial, copy) {
  const base = testimonial ? '/contact?sent=1&note=testimonial' : '/contact?sent=1';
  return copy ? base + '&copy=1' : base;
}

function wantsJson(req) {
  return String(req.get('Accept') || '').includes('application/json');
}

async function deliverContact(note, inbox, origin) {
  const lines = [
    note.name + ' wrote from the contact page.',
    'Reply to: ' + note.email,
    'About: ' + note.topic,
  ];
  if (note.showTown && note.town) lines.push('Town: ' + note.town);
  lines.push('', note.message);
  return correspondence.deliverEnquiry({
    note,
    inbox,
    origin,
    studioLetter: { subject: 'Petite Botanicals — ' + note.topic, text: lines.join('\n') },
  });
}

app.get('/contact', (req, res) => {
  renderContact(res, {
    sent: req.query.sent === '1',
    testimonialSent: req.query.note === 'testimonial',
    copySent: req.query.copy === '1',
  });
});

app.post('/contact', async (req, res) => {
  const note = readContact(req.body || {});
  const inbox = contactInbox();
  const json = wantsJson(req);
  if (note.trapped) {
    console.warn('Contact note not sent: the hidden box was ticked.');
    return renderContact(res, { note, sendFailed: true, mailto: contactMailto(note, inbox) });
  }
  if (Object.keys(note.errors).length) {
    console.warn('Contact note not sent: check ' + Object.keys(note.errors).join(', ') + '.');
    return renderContact(res, { note, errors: note.errors });
  }
  if (tooManyNotes(req.ip)) {
    console.warn('Contact note not sent: too many notes from one address.');
    return renderContact(res, { note, limited: true, mailto: contactMailto(note, inbox) });
  }
  rememberNote(req.ip);
  const testimonial = note.topic === TESTIMONIAL_TOPIC;
  if (testimonial) saveTestimonialDraft(note);
  const noteId = saveContactNote(note, inbox);
  let detail = '';
  try {
    const result = await deliverContact(note, inbox, publicOrigin(req));
    recordContactNote(noteId, result);
    if (result && result.ok) {
      const next = contactThanks(testimonial, result.copy);
      console.log('Contact note sent. ' + (result.detail || ''));
      if (json) return res.json({ ok: true, next, mail: result.detail || '' });
      return res.redirect(next);
    }
    detail = result && result.detail ? result.detail : '';
  } catch (err) {
    detail = 'The letter was not sent.';
    recordContactNote(noteId, { ok: false, copy: false, detail });
  }
  if (noteId) {
    const next = contactThanks(testimonial, false);
    if (json) return res.json({ ok: true, next, mail: detail });
    return res.redirect(next);
  }
  if (testimonial) {
    const next = contactThanks(true, false);
    if (json) return res.json({ ok: true, next });
    return res.redirect(next);
  }
  renderContact(res, { note, sendFailed: true, mailto: contactMailto(note, inbox), mailDetail: detail });
});

app.get('/glossary', (req, res) => {
  const settings = ensurePageCopy();
  const entries = parseGlossary(settings.glossary_entries);
  const description = ('Ingredient glossary for Petite Botanicals. ' + entries.map((entry) => entry.term).join(', ') + '.')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  res.render('glossary', {
    title: 'Glossary',
    settings,
    groups: groupGlossary(entries),
    entries,
    description,
  });
});

function policyPage(kind) {
  const settings = ensurePageCopy();
  const pages = {
    terms: {
      title: 'Terms of Use',
      eyebrow: 'Policies',
      updatedKey: 'terms_updated',
      introKey: 'terms_intro',
      bodyKey: 'terms_body',
    },
    privacy: {
      title: 'Privacy',
      eyebrow: 'Policies',
      updatedKey: 'privacy_updated',
      introKey: 'privacy_intro',
      bodyKey: 'privacy_body',
    },
    returns: {
      title: 'Returns Policy',
      eyebrow: 'Policies',
      updatedKey: 'returns_updated',
      introKey: 'returns_intro',
      bodyKey: 'returns_body',
    },
  };
  const spec = pages[kind];
  const email = settings.contact_email;
  const parsed = parsePolicy(settings[spec.bodyKey], email);
  return {
    title: spec.title,
    page: {
      title: spec.title,
      eyebrow: spec.eyebrow,
      updated: settings[spec.updatedKey] || '',
    },
    introParts: segments(settings[spec.introKey] || '', email),
    blocks: parsed.blocks,
    toc: parsed.toc,
  };
}

app.get('/terms', (req, res) => {
  res.render('policy', policyPage('terms'));
});

app.get('/privacy', (req, res) => {
  res.render('policy', policyPage('privacy'));
});

app.get('/returns', (req, res) => {
  res.render('policy', policyPage('returns'));
});

app.post('/cart/add', (req, res) => {
  const product = db.get('SELECT * FROM products WHERE id = ?', [Number(req.body.id)]);
  if (!product || !Number(product.launched) || hiddenCategoryIds().has(Number(product.category_id))) {
    req.session.flash = 'That piece is not on the shop.';
    return res.redirect(sameSitePath(req, '/shop'));
  }
  const available = stockOf(product);
  if (available < 1) {
    req.session.flash = 'That piece is out of stock.';
    return res.redirect(sameSitePath(req, '/shop'));
  }
  const requested = Math.min(99, Math.max(1, parseInt(req.body.qty, 10) || 1));
  const qty = Math.min(available, requested);
  const cart = req.session.cart || [];
  const existing = cart.find((line) => Number(line.id) === Number(product.id));
  const limited = 'Only ' + available + ' of ' + shopName(product.name) + ' is in stock. The basket has that amount.';
  if (existing) {
    const next = existing.qty + qty;
    existing.qty = Math.min(99, available, next);
    req.session.flash = next > available ? limited : shopName(product.name) + ' is in the basket.';
  } else {
    cart.push({ id: product.id, qty });
    req.session.flash = requested > available ? limited : shopName(product.name) + ' is in the basket.';
  }
  req.session.cart = cart;
  res.redirect('/cart');
});

app.post('/cart/update', (req, res) => {
  const id = Number(req.body.id);
  const product = db.get('SELECT * FROM products WHERE id = ?', [id]);
  const available = stockOf(product);
  let qty = Math.min(99, Math.max(0, parseInt(req.body.qty, 10) || 0));
  if (qty > available) {
    qty = available;
    req.session.flash = available < 1
      ? (product ? product.name : 'That piece') + ' is out of stock and was taken out of the basket.'
      : 'Only ' + available + ' of ' + product.name + ' is in stock.';
  }
  const cart = (req.session.cart || []).filter((line) => Number(line.id) !== id);
  if (qty > 0) cart.push({ id, qty });
  req.session.cart = cart;
  res.redirect('/cart');
});

app.post('/cart/remove', (req, res) => {
  const id = Number(req.body.id);
  req.session.cart = (req.session.cart || []).filter((line) => Number(line.id) !== id);
  res.redirect('/cart');
});

app.get('/cart', (req, res) => {
  const cart = cartLines(req.session.cart);
  res.render('cart', {
    title: 'Basket',
    cart,
    stockProblems: stockProblems(cart),
    stripeReady: stripeReady(),
    copy: deliveryCopy(),
  });
});

app.get('/checkout', (req, res) => {
  const cart = cartLines(req.session.cart);
  res.render('checkout', checkoutLocals(cart, { saved: req.session.fulfilment }));
});

app.post('/checkout/note', (req, res) => {
  const cart = cartLines(req.session.cart);
  if (!cart.items.length) return res.status(400).json({ ok: false });
  const saved = saveCheckoutOrder(req, cart);
  if (String(req.get('accept') || '').includes('application/json')) {
    return res.json({ ok: true, fulfilment: saved.method });
  }
  res.redirect('/checkout');
});

app.post('/checkout', async (req, res) => {
  const cart = cartLines(req.session.cart);
  if (!cart.items.length) return res.redirect('/cart');
  const problems = stockProblems(cart);
  if (problems.length) {
    req.session.flash = problems.join(' ');
    return res.redirect('/cart');
  }
  const saved = saveCheckoutOrder(req, cart);
  const customer = orders.readCustomer(req.body, saved.method);
  if (Object.keys(customer.errors).length) {
    return res.status(400).render('checkout', checkoutLocals(cart, {
      saved,
      customer,
      customerErrors: customer.errors,
      stripeReady: stripeReady(),
    }));
  }
  if (!stripeReady()) {
    return res.status(400).render('checkout', checkoutLocals(cart, {
      saved,
      customer,
      stripeReady: false,
    }));
  }
  try {
    const stripe = require('stripe')(stripeSecret());
    const origin = shopOrigin(req);
    const number = orders.orderNumber(saved.id);
    const sessionParams = {
      mode: 'payment',
      currency: 'nzd',
      customer_email: customer.email,
      customer_creation: 'always',
      line_items: cart.items.map((item) => ({
        quantity: item.qty,
        price_data: {
          currency: 'nzd',
          unit_amount: item.product.price_cents,
          product_data: {
            name: shopName(item.product.name) + (item.product.size ? ' · ' + item.product.size : ''),
          },
        },
      })),
      metadata: {
        fulfilment: saved.method,
        fulfilment_note: String(saved.note || '').slice(0, 500),
        order_id: String(saved.id || ''),
        customer_name: customer.name,
        customer_phone: customer.phone,
      },
      payment_intent_data: {
        receipt_email: customer.email,
        description: 'Petite Botanicals order ' + number,
        metadata: { order_id: String(saved.id || '') },
      },
      success_url: origin + '/checkout/success?session_id={CHECKOUT_SESSION_ID}',
      cancel_url: origin + '/checkout/cancel',
    };
    if (!LOCAL_COLLECTION_ONLY) {
      sessionParams.shipping_address_collection = { allowed_countries: ['NZ'] };
    }
    const session = await stripe.checkout.sessions.create(sessionParams);
    if (saved.id) {
      db.run('UPDATE orders SET status = ?, stripe_session_id = ? WHERE id = ?', ['checkout', session.id, saved.id]);
      db.save();
    }
    return res.redirect(303, session.url);
  } catch (err) {
    console.error('Checkout could not start.');
    return res.status(502).render('checkout', checkoutLocals(cart, {
      saved,
      customer,
      stripeReady: true,
      stripeError: 'Payment could not be started. Your basket is still here.',
    }));
  }
});

app.get('/checkout/recover/:token', (req, res) => {
  if (!orders.validToken(req.params.token)) return res.status(404).render('missing', { title: 'Not found', status: 404 });
  const order = db.get('SELECT * FROM orders WHERE receipt_token = ?', [req.params.token]);
  if (!order) return res.status(404).render('missing', { title: 'Not found', status: 404 });
  if (!orders.OPEN_STATUSES.includes(order.status)) return res.redirect('/order/' + order.receipt_token);
  const items = orders.parseItems(order.items_json).filter((line) => line.id && Number(line.qty) > 0);
  req.session.cart = items.map((line) => ({ id: Number(line.id), qty: Math.floor(Number(line.qty)) }));
  req.session.draftOrderId = order.id;
  req.session.fulfilment = {
    method: order.fulfilment,
    note: order.note || '',
    name: order.customer_name || '',
    email: order.customer_email || '',
    phone: order.customer_phone || '',
  };
  req.session.flash = 'Your basket is back. Check the details, then pay when you are ready.';
  res.redirect('/checkout');
});

app.get('/order/:token', (req, res) => {
  if (!orders.validToken(req.params.token)) return res.status(404).render('missing', { title: 'Not found', status: 404 });
  const order = db.get('SELECT * FROM orders WHERE receipt_token = ?', [req.params.token]);
  if (!order) return res.status(404).render('missing', { title: 'Not found', status: 404 });
  res.render('receipt', {
    title: 'Order ' + orders.orderNumber(order.id),
    order,
    items: presentItems(order),
    number: orders.orderNumber(order.id),
    when: orders.shopWhen(order.paid_at || order.created_at),
    padlock: orders.padlockFor(order),
    statusLabel: orders.statusLabel(order.status),
    open: orders.OPEN_STATUSES.includes(order.status),
  });
});

app.get('/checkout/success', async (req, res) => {
  let order = null;
  if (req.query.session_id && stripeReady()) {
    try {
      const stripe = require('stripe')(stripeSecret());
      const session = await stripe.checkout.sessions.retrieve(String(req.query.session_id));
      order = await finishPaidOrder(session, shopOrigin(req));
      if (order) {
        req.session.cart = [];
        delete req.session.draftOrderId;
        delete req.session.fulfilment;
      }
    } catch (err) {
      order = null;
    }
  }
  res.render('success', {
    title: 'Order received',
    paid: !!order,
    order,
    items: order ? presentItems(order) : [],
    number: order ? orders.orderNumber(order.id) : '',
    padlock: order ? orders.padlockFor(order) : '',
    confirmed: order ? order.confirmation_status : '',
  });
});

app.get('/checkout/cancel', (req, res) => {
  const cart = cartLines(req.session.cart);
  const saved = req.session.fulfilment || {};
  res.render('cancel', {
    title: 'Checkout cancelled',
    cart,
    kept: !!(saved.email || saved.name),
  });
});

app.get('/admin/login', (req, res) => {
  if (req.session.admin) return res.redirect('/admin');
  res.render('admin/login', { title: 'Shop desk', error: null });
});

app.post('/admin/login', (req, res) => {
  const username = String(req.body.username || '').trim();
  const password = String(req.body.password || '');
  const user = db.get('SELECT * FROM users WHERE username = ?', [username]);
  if (!user || !bcrypt.compareSync(password, user.password_hash)) {
    return res.status(401).render('admin/login', {
      title: 'Shop desk',
      error: 'Those desk details are not recognised.',
    });
  }
  req.session.admin = { id: user.id, username: user.username };
  res.redirect('/admin');
});

app.post('/admin/logout', (req, res) => {
  delete req.session.admin;
  res.redirect('/');
});

app.get('/admin', requireAdmin, (req, res) => {
  const counts = {
    products: db.get('SELECT COUNT(*) AS n FROM products').n,
    featured: db.get('SELECT COUNT(*) AS n FROM products WHERE featured = 1').n,
    starters: db.get('SELECT COUNT(*) AS n FROM products WHERE is_starter = 1').n,
    outOfStock: db.get('SELECT COUNT(*) AS n FROM products WHERE launched = 1 AND stock < 1').n,
    readyToLaunch: db.get('SELECT COUNT(*) AS n FROM products WHERE launched = 0 AND stock > 0').n,
    notes: db.get('SELECT COUNT(*) AS n FROM testimonials WHERE published = 1').n,
    orders: db.get("SELECT COUNT(*) AS n FROM orders WHERE status IN ('paid', 'making')").n,
    ready: db.get("SELECT COUNT(*) AS n FROM orders WHERE status = 'ready'").n,
    unfinished: db.get("SELECT COUNT(*) AS n FROM orders WHERE status IN ('draft', 'checkout') AND (customer_email != '' OR customer_phone != '')").n,
  };
  res.render('admin/dashboard', Object.assign({ title: 'Desk', counts }, zohoDesk()));
});

app.post('/admin/zoho/sync', requireAdmin, async (req, res) => {
  let message = 'Zoho sync did not run. Nothing on the shop was changed.';
  try {
    const result = await zoho.syncFromInventory(db);
    if (result && result.message) message = result.message;
  } catch (err) {
    console.error('Zoho product sync did not finish.');
  }
  req.session.flash = message;
  const referer = String(req.get('referer') || '');
  res.redirect(referer.includes('/admin/products') ? '/admin/products' : '/admin');
});

app.post('/admin/orders/:id/zoho', requireAdmin, async (req, res) => {
  const id = Number(req.params.id);
  let message = 'That order was not sent to Zoho. It is still paid on the shop.';
  try {
    const result = await zoho.postPaidOrder(db, id, { retry: true });
    if (result && result.message) message = result.message;
  } catch (err) {
    console.error('Order ' + id + ' was not sent to Zoho.');
  }
  req.session.flash = message;
  res.redirect('/admin/orders/' + id);
});

function orderView(order, origin) {
  const items = presentItems(order);
  const site = origin || shopOrigin();
  return {
    order,
    items,
    messages: orderMessages(order.id).map((message) => Object.assign({}, message, {
      when: orders.shopWhen(message.created_at),
      kindLabel: orders.kindLabel(message.kind),
      statusLabel: orders.messageStatusLabel(message.status),
      mailto: message.kind === 'note' ? '' : orders.mailto({
        to: message.recipient || order.customer_email,
        subject: message.subject,
        body: message.body,
      }),
    })),
    number: orders.orderNumber(order.id),
    when: orders.shopWhen(order.paid_at || order.created_at),
    padlock: orders.padlockFor(order),
    statusLabel: orders.statusLabel(order.status),
    textScript: orders.textScript(order),
    readyLetter: orders.readyLetter(order, items).text,
    recoveryLetter: orders.recoveryLetter(order, items, site).text,
    mailReady: correspondence.mailConfigured(),
    open: orders.OPEN_STATUSES.includes(order.status),
  };
}

function loadOrder(id) {
  if (!Number.isInteger(id) || id < 1) return null;
  return db.get('SELECT * FROM orders WHERE id = ?', [id]);
}

function ordersForDesk(view, query) {
  const needle = String(query || '').trim().toLowerCase();
  return db.all('SELECT * FROM orders ORDER BY id DESC').filter((order) => {
    const status = order.status;
    const visible = view === 'all'
      || (view === 'ready' && status === 'ready')
      || (view === 'collected' && status === 'collected')
      || (view === 'unfinished' && orders.OPEN_STATUSES.includes(status))
      || (view === 'open' && !['collected', 'cancelled'].includes(status));
    if (!visible) return false;
    if (!needle) return true;
    const items = presentItems(order).map((item) => item.name + ' ' + (item.size || '')).join(' ');
    const haystack = [
      orders.orderNumber(order.id),
      String(order.id),
      order.customer_name,
      order.customer_email,
      order.customer_phone,
      order.note,
      items,
    ].join(' ').toLowerCase();
    return haystack.includes(needle);
  }).map((order) => ({
    order,
    number: orders.orderNumber(order.id),
    when: orders.shopWhen(order.paid_at || order.created_at),
    statusLabel: orders.statusLabel(order.status),
    summary: presentItems(order).map((item) => orders.lineLabel(item) + ' × ' + item.qty).join(', '),
    amount: Number(order.amount_cents) || 0,
  }));
}

function customerDirectory() {
  const grouped = new Map();
  db.all('SELECT * FROM orders ORDER BY id DESC').forEach((order) => {
    const email = String(order.customer_email || '').trim().toLowerCase();
    const phone = orders.digits(order.customer_phone);
    if (!email && !phone && !order.customer_name) return;
    const key = email || (phone ? 'phone:' + phone : 'name:' + String(order.customer_name).toLowerCase());
    const current = grouped.get(key) || {
      key,
      name: '',
      email,
      phone: order.customer_phone || '',
      orders: 0,
      spent: 0,
      last: '',
      unfinished: 0,
    };
    if (!current.name && order.customer_name) current.name = order.customer_name;
    if (!current.phone && order.customer_phone) current.phone = order.customer_phone;
    current.orders += 1;
    if (orders.FULFILLED_STATUSES.includes(order.status)) current.spent += Number(order.amount_cents) || 0;
    if (orders.OPEN_STATUSES.includes(order.status)) current.unfinished += 1;
    if (!current.last) current.last = orders.shopWhen(order.paid_at || order.created_at);
    grouped.set(key, current);
  });
  return Array.from(grouped.values());
}

app.get('/admin/orders', requireAdmin, (req, res) => {
  const view = ['open', 'ready', 'unfinished', 'collected', 'all'].includes(req.query.view) ? req.query.view : 'open';
  res.render('admin/orders', {
    title: 'Orders',
    view,
    query: String(req.query.q || '').slice(0, 80),
    rows: ordersForDesk(view, req.query.q),
    mailReady: correspondence.mailConfigured(),
    stripeReady: stripeReady(),
  });
});

app.post('/admin/orders/recover-stripe', requireAdmin, async (req, res) => {
  if (!stripeReady()) {
    req.session.flash = 'Stripe is not connected, so there are no checkout sessions to read.';
    return res.redirect('/admin/orders');
  }
  const stripe = require('stripe')(stripeSecret());
  const pending = db.all(
    "SELECT * FROM orders WHERE stripe_session_id != '' AND stripe_session_id IS NOT NULL AND (customer_email = '' OR customer_name = '')"
  );
  let filled = 0;
  for (const order of pending) {
    try {
      const session = await stripe.checkout.sessions.retrieve(order.stripe_session_id);
      if (!session || session.payment_status !== 'paid') continue;
      const id = applyPaidCheckoutSession(session);
      if (id) {
        await correspondPaid(id, shopOrigin(req));
        try {
          await zoho.postPaidOrder(db, id);
        } catch (err) {
          console.error('Recovered order ' + id + ' was not sent to Zoho.');
        }
        filled += 1;
      }
    } catch (err) {
      console.error('Could not recover order ' + order.id + ' from Stripe.');
    }
  }
  req.session.flash = filled
    ? 'Recovered customer details for ' + filled + (filled === 1 ? ' order.' : ' orders.')
    : 'No paid Stripe checkouts were missing a name or email.';
  res.redirect('/admin/orders');
});

app.get('/admin/orders/:id', requireAdmin, (req, res) => {
  const order = loadOrder(Number(req.params.id));
  if (!order) return res.redirect('/admin/orders');
  res.render('admin/order', Object.assign({ title: 'Order ' + orders.orderNumber(order.id) }, orderView(order, shopOrigin(req)), zohoDesk()));
});

app.post('/admin/orders/:id/customer', requireAdmin, (req, res) => {
  const order = loadOrder(Number(req.params.id));
  if (!order) return res.redirect('/admin/orders');
  const customer = orders.customerFromBody(req.body);
  db.run('UPDATE orders SET customer_name = ?, customer_email = ?, customer_phone = ?, note = ? WHERE id = ?', [
    customer.name,
    customer.email,
    customer.phone,
    orders.cleanLine(req.body.note, 500),
    order.id,
  ]);
  db.save();
  req.session.flash = 'Customer details saved.';
  res.redirect('/admin/orders/' + order.id);
});

app.post('/admin/orders/:id/status', requireAdmin, (req, res) => {
  const order = loadOrder(Number(req.params.id));
  if (!order) return res.redirect('/admin/orders');
  const next = String(req.body.status || '');
  const allowed = ['paid', 'making', 'ready', 'collected', 'cancelled', 'checkout'];
  if (!allowed.includes(next)) return res.redirect('/admin/orders/' + order.id);
  if (next === 'paid' && !Number(order.stock_applied)) return res.redirect('/admin/orders/' + order.id);
  if (next === 'checkout' && Number(order.stock_applied)) return res.redirect('/admin/orders/' + order.id);
  db.run('UPDATE orders SET status = ? WHERE id = ?', [next, order.id]);
  db.save();
  const label = orders.statusLabel(next);
  recordMessage(order.id, {
    kind: 'note',
    subject: '',
    text: 'Status set to ' + label + '.',
  }, '', { status: 'recorded', detail: '' });
  req.session.flash = 'Order ' + orders.orderNumber(order.id) + ' is ' + label.toLowerCase() + '.';
  res.redirect('/admin/orders/' + order.id);
});

app.post('/admin/orders/:id/message', requireAdmin, async (req, res) => {
  const order = loadOrder(Number(req.params.id));
  if (!order) return res.redirect('/admin/orders');
  const text = String(req.body.body || '').replace(/\u0000/g, '').trim().slice(0, 2000);
  if (text.length < 2) {
    req.session.flash = 'Write a short note before saving it.';
    return res.redirect('/admin/orders/' + order.id + '#write');
  }
  const noteOnly = req.body.note === '1';
  const kind = req.body.kind === 'ready' ? 'ready' : req.body.kind === 'recovery' ? 'recovery' : 'message';
  if (noteOnly) {
    recordMessage(order.id, { kind: 'note', subject: 'Desk note', text }, '', { status: 'recorded', detail: '' });
    req.session.flash = 'Note saved on the order.';
    return res.redirect('/admin/orders/' + order.id);
  }
  if (!orders.OPEN_STATUSES.includes(order.status) && kind === 'recovery') {
    req.session.flash = 'This order is already paid, so a basket reminder was not sent.';
    return res.redirect('/admin/orders/' + order.id);
  }
  const subject = kind === 'ready'
    ? orders.readyLetter(order, presentItems(order)).subject
    : kind === 'recovery'
      ? orders.recoveryLetter(order, presentItems(order), shopOrigin(req)).subject
      : 'Petite Botanicals order ' + orders.orderNumber(order.id);
  const result = await sendLetter(order, { kind, subject, text }, order.customer_email, {
    replyTo: contactInbox(),
    origin: shopOrigin(req),
  });
  req.session.flash = result.status === 'sent'
    ? 'Sent to ' + order.customer_email + '.'
    : orders.validEmail(order.customer_email)
      ? 'Saved on the order. Open it in your email to send it.'
      : 'Saved on the order. Add an email before it can be sent.';
  res.redirect('/admin/orders/' + order.id);
});

app.post('/admin/orders/:id/confirm', requireAdmin, async (req, res) => {
  const order = loadOrder(Number(req.params.id));
  if (!order) return res.redirect('/admin/orders');
  if (!orders.FULFILLED_STATUSES.includes(order.status)) {
    req.session.flash = 'Send a confirmation after the order is paid.';
    return res.redirect('/admin/orders/' + order.id);
  }
  const items = presentItems(order);
  const letter = orders.confirmationLetter(order, items, shopOrigin(req));
  const result = await sendLetter(order, letter, order.customer_email, {
    replyTo: contactInbox(),
    origin: shopOrigin(req),
  });
  if (!order.confirmation_status) {
    db.run('UPDATE orders SET confirmation_status = ? WHERE id = ?', [result.status, order.id]);
    db.save();
  }
  req.session.flash = result.status === 'sent'
    ? 'Confirmation sent to ' + order.customer_email + '.'
    : orders.validEmail(order.customer_email)
      ? 'Confirmation saved. Open it in your email to send it.'
      : 'Confirmation saved. Add an email before it can be sent.';
  res.redirect('/admin/orders/' + order.id);
});

app.post('/admin/orders/:id/messages/:messageId/sent', requireAdmin, (req, res) => {
  const order = loadOrder(Number(req.params.id));
  const messageId = Number(req.params.messageId);
  if (!order) return res.redirect('/admin/orders');
  const message = db.get('SELECT id FROM order_messages WHERE id = ? AND order_id = ?', [messageId, order.id]);
  if (message) {
    db.run("UPDATE order_messages SET status = 'sent', detail = 'Sent from the studio email.' WHERE id = ?", [message.id]);
    db.save();
  }
  req.session.flash = 'Marked as sent.';
  res.redirect('/admin/orders/' + order.id);
});

app.get('/admin/customers', requireAdmin, (req, res) => {
  res.render('admin/customers', { title: 'Customers', customers: customerDirectory() });
});

app.get('/admin/notes', requireAdmin, (req, res) => {
  const notes = db.all('SELECT * FROM contact_notes ORDER BY id DESC LIMIT 200')
    .map((note) => Object.assign({}, note, { when: deskWhen(note.created_at) }));
  res.render('admin/notes', { title: 'Contact notes', notes });
});

app.get('/admin/products', requireAdmin, (req, res) => {
  const products = db.all(
    `SELECT p.*, c.name AS category_name, c.slug AS category_slug FROM products p
     JOIN categories c ON c.id = p.category_id
     ORDER BY c.sort_order, p.name`
  );
  res.render('admin/products', Object.assign({ title: 'Products', products }, zohoDesk()));
});

app.get('/admin/products/new', requireAdmin, (req, res) => {
  res.render('admin/product-form', {
    title: 'New product',
    product: {
      name: '',
      category_id: categories()[0] ? categories()[0].id : '',
      price_cents: 0,
      size: '',
      short_description: '',
      long_description: '',
      notes: '',
      ingredients: '',
      how_to_use: '',
      precautions: '',
      image: '',
      featured: 0,
      in_stock: 0,
      stock: 0,
      launched: 0,
      is_starter: 0,
      sku: '',
    },
    action: '/admin/products',
  });
});

app.post('/admin/products', requireAdmin, (req, res) => {
  upload.single('image')(req, res, (err) => {
    if (err) {
      req.session.flash = err.message;
      return res.redirect('/admin/products/new');
    }
    const fields = productFields(req.body, req.file, null);
    if (!fields.name || !fields.category_id) {
      req.session.flash = 'A product needs a name and a drawer.';
      return res.redirect('/admin/products/new');
    }
    const slug = uniqueSlug(fields.name);
    const id = db.run(
      `INSERT INTO products (
        slug, category_id, name, price_cents, size, short_description, long_description,
        notes, ingredients, how_to_use, precautions, image, featured, in_stock, stock, launched, is_starter, sku
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        slug,
        fields.category_id,
        fields.name,
        fields.price_cents,
        fields.size,
        fields.short_description,
        fields.long_description,
        fields.notes,
        fields.ingredients,
        fields.how_to_use,
        fields.precautions,
        fields.image,
        fields.featured,
        fields.in_stock,
        fields.stock,
        fields.launched,
        fields.is_starter,
        fields.sku,
      ]
    );
    db.save();
    req.session.flash = 'Product saved. Launch it when this stock should appear on the shop.';
    res.redirect('/admin/products/' + id + '/edit');
  });
});

app.get('/admin/products/:id/edit', requireAdmin, (req, res) => {
  const product = db.get('SELECT * FROM products WHERE id = ?', [Number(req.params.id)]);
  if (!product) return res.status(404).render('missing', { title: 'Not found', status: 404 });
  res.render('admin/product-form', {
    title: 'Edit ' + product.name,
    product,
    action: '/admin/products/' + product.id,
    faqs: db.all('SELECT * FROM faqs WHERE product_id = ? ORDER BY sort_order, id', [product.id]),
  });
});

app.post('/admin/products/:id', requireAdmin, (req, res) => {
  upload.single('image')(req, res, (err) => {
    const id = Number(req.params.id);
    const existing = db.get('SELECT * FROM products WHERE id = ?', [id]);
    if (!existing) return res.redirect('/admin/products');
    if (err) {
      req.session.flash = err.message;
      return res.redirect('/admin/products/' + id + '/edit');
    }
    const fields = productFields(req.body, req.file, existing);
    if (!fields.name || !fields.category_id) {
      req.session.flash = 'A product needs a name and a drawer.';
      return res.redirect('/admin/products/' + id + '/edit');
    }
    const slug = uniqueSlug(fields.name, id);
    db.run(
      `UPDATE products SET
        slug = ?, category_id = ?, name = ?, price_cents = ?, size = ?,
        short_description = ?, long_description = ?, notes = ?, ingredients = ?,
        how_to_use = ?, precautions = ?, image = ?, featured = ?, in_stock = ?, stock = ?, launched = ?, is_starter = ?, sku = ?
       WHERE id = ?`,
      [
        slug,
        fields.category_id,
        fields.name,
        fields.price_cents,
        fields.size,
        fields.short_description,
        fields.long_description,
        fields.notes,
        fields.ingredients,
        fields.how_to_use,
        fields.precautions,
        fields.image,
        fields.featured,
        fields.in_stock,
        fields.stock,
        fields.launched,
        fields.is_starter,
        fields.sku,
        id,
      ]
    );
    db.save();
    req.session.flash = 'Product updated.';
    res.redirect('/admin/products/' + id + '/edit');
  });
});

app.post('/admin/products/:id/launch', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const product = db.get('SELECT id, name, stock FROM products WHERE id = ?', [id]);
  if (!product) return res.redirect('/admin/products');
  const stock = readStock(product.stock);
  db.run('UPDATE products SET launched = 1, in_stock = ? WHERE id = ?', [stock > 0 ? 1 : 0, id]);
  db.save();
  req.session.flash = stock > 0
    ? product.name + ' is on the shop, In-Stock.'
    : product.name + ' is on the shop and shows OUT OF STOCK until stock on hand is above 0.';
  const referer = String(req.get('referer') || '');
  res.redirect(referer.includes('/edit') ? '/admin/products/' + id + '/edit' : '/admin/products');
});

app.post('/admin/products/:id/unlaunch', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const product = db.get('SELECT id, name, stock FROM products WHERE id = ?', [id]);
  if (!product) return res.redirect('/admin/products');
  db.run('UPDATE products SET launched = 0, in_stock = 0 WHERE id = ?', [id]);
  db.save();
  req.session.flash = product.name + ' is back in the desk. Stock on hand is unchanged, and it is off the shop until you launch it again.';
  const referer = String(req.get('referer') || '');
  res.redirect(referer.includes('/edit') ? '/admin/products/' + id + '/edit' : '/admin/products');
});

app.post('/admin/products/:id/delete', requireAdmin, (req, res) => {
  db.run('DELETE FROM products WHERE id = ?', [Number(req.params.id)]);
  db.save();
  req.session.flash = 'Product removed.';
  res.redirect('/admin/products');
});

function faqsFor(categoryId) {
  return db.all(
    'SELECT * FROM faqs WHERE category_id = ? AND product_id IS NULL ORDER BY sort_order, id',
    [categoryId]
  );
}

function faqsForProduct(product) {
  const shared = db.all(
    'SELECT * FROM faqs WHERE category_id = ? AND product_id IS NULL AND on_product = 1 ORDER BY sort_order, id',
    [product.category_id]
  );
  const specific = db.all('SELECT * FROM faqs WHERE product_id = ? ORDER BY sort_order, id', [product.id]);
  const replaced = new Set(specific.map((row) => String(row.question || '').trim().toLowerCase()));
  const merged = [];
  shared.forEach((row) => {
    if (!replaced.has(String(row.question || '').trim().toLowerCase())) merged.push(row);
  });
  return merged.concat(specific);
}

function faqSiblings(faq) {
  if (faq.product_id) {
    return db.all('SELECT id FROM faqs WHERE product_id = ? ORDER BY sort_order, id', [faq.product_id]);
  }
  if (!Number(faq.category_id)) {
    return db.all(
      'SELECT id FROM faqs WHERE category_id = 0 AND topic = ? AND product_id IS NULL ORDER BY sort_order, id',
      [faq.topic || '']
    );
  }
  return db.all(
    'SELECT id FROM faqs WHERE category_id = ? AND product_id IS NULL ORDER BY sort_order, id',
    [faq.category_id]
  );
}

function safeAdminPath(value, fallback) {
  const path = String(value || '').trim();
  if (/^\/admin\/[a-z0-9\-/#]+$/i.test(path)) return path;
  return fallback;
}

function faqReturn(faq, body) {
  const fallback = faq.product_id
    ? '/admin/products/' + faq.product_id + '/edit#questions'
    : '/admin/faqs#' + (faq.product_id ? 'product-' + faq.product_id : !Number(faq.category_id) ? faq.topic || 'products' : 'cat-' + faq.category_id);
  return safeAdminPath(body && body.return_to, fallback);
}

function readFaqFields(body) {
  return {
    question: String(body.question || '').trim(),
    answer: String(body.answer || '').trim(),
    on_product: body.on_product ? 1 : 0,
    reviewed_on: String(body.reviewed_on || '').trim(),
    evidence: String(body.evidence || '').trim(),
    topic: String(body.topic || '').trim(),
  };
}

function ensureFaqs() {
  const count = db.get('SELECT COUNT(*) AS n FROM faqs');
  if (count && count.n > 0) return;
  categories().forEach((category) => {
    const rows = CATEGORY_FAQS[category.slug] || [];
    rows.forEach((row, index) => {
      db.run(
        'INSERT INTO faqs (category_id, product_id, topic, question, answer, sort_order, on_product, reviewed_on, evidence) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?)',
        [category.id, row.question, row.answer, index, row.on_product ? 1 : 0, REVIEWED, row.evidence || '']
      );
    });
  });
  FAQ_TOPICS.forEach((topic) => {
    (GENERAL_FAQS[topic.id] || []).forEach((row, index) => {
      db.run(
        'INSERT INTO faqs (category_id, product_id, topic, question, answer, sort_order, on_product, reviewed_on, evidence) VALUES (0, NULL, ?, ?, ?, ?, 0, ?, ?)',
        [topic.id, row.question, row.answer, index, REVIEWED, row.evidence || '']
      );
    });
  });
  PRODUCT_FAQS.forEach((row) => {
    const product = db.get('SELECT id, category_id FROM products WHERE slug = ?', [row.slug]);
    if (!product) return;
    db.run(
      'INSERT INTO faqs (category_id, product_id, topic, question, answer, sort_order, on_product, reviewed_on, evidence) VALUES (?, ?, NULL, ?, ?, 0, 0, ?, ?)',
      [product.category_id, product.id, row.question, row.answer, REVIEWED, row.evidence || '']
    );
  });
  db.save();
}

app.get('/admin/categories', requireAdmin, (req, res) => {
  const counts = {};
  db.all('SELECT category_id, COUNT(*) AS n FROM products GROUP BY category_id').forEach((row) => {
    counts[row.category_id] = row.n;
  });
  const cats = categories().map((cat) => Object.assign({}, cat, {
    faqs: faqsFor(cat.id),
    productCount: counts[cat.id] || 0,
    homeLineDefault: HOME_COLLECTION_LINES[cat.slug] || '',
  }));
  res.render('admin/categories', { title: 'Categories', cats });
});

app.post('/admin/categories', requireAdmin, (req, res) => {
  upload.single('hero_image')(req, res, (err) => {
    if (err) {
      req.session.flash = err.message;
      return res.redirect('/admin/categories');
    }
    const name = categoryName(req.body.name);
    if (!name) {
      req.session.flash = 'A category needs a name.';
      return res.redirect('/admin/categories');
    }
    const slug = uniqueCategorySlug(name);
    if (!slug) {
      req.session.flash = 'Use letters or numbers in the category name.';
      return res.redirect('/admin/categories');
    }
    const intro = String(req.body.intro || '').trim();
    const about = String(req.body.about_title || '').trim() || (intro ? 'About our ' + name : '');
    const max = db.get('SELECT COALESCE(MAX(sort_order), 0) AS m FROM categories');
    const hero = req.file ? storeUpload(req.file) : '';
    db.run(
      'INSERT INTO categories (slug, name, intro, hero_image, sort_order, about_title) VALUES (?, ?, ?, ?, ?, ?)',
      [slug, name, intro, hero, Number(max && max.m) + 1, about]
    );
    const hidden = categoryStaysHidden(req.body);
    saveHidden(slug, hidden);
    saveComingSoon(slug, req.body.coming_soon);
    saveHomeLine(slug, req.body.home_line);
    db.save();
    req.session.flash = categorySavedFlash(name, hidden, req.body.coming_soon);
    res.redirect('/admin/categories');
  });
});

app.post('/admin/categories/:id/delete', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const existing = Number.isInteger(id) && id > 0 ? db.get('SELECT * FROM categories WHERE id = ?', [id]) : null;
  if (!existing) return res.redirect('/admin/categories');
  const count = db.get('SELECT COUNT(*) AS n FROM products WHERE category_id = ?', [id]);
  const products = count ? Number(count.n) : 0;
  if (products > 0) {
    req.session.flash = products + (products === 1 ? ' product is' : ' products are')
      + ' still in ' + existing.name + '. Move or delete '
      + (products === 1 ? 'it' : 'them') + ' before removing the category.';
    return res.redirect('/admin/categories');
  }
  db.run('DELETE FROM faqs WHERE category_id = ?', [id]);
  db.run('DELETE FROM categories WHERE id = ?', [id]);
  ['hidden_', 'coming_soon_', 'menu_image_', 'home_line_'].forEach((prefix) => {
    db.run('DELETE FROM settings WHERE name = ?', [prefix + existing.slug]);
  });
  db.save();
  req.session.flash = existing.name + ' removed.';
  res.redirect('/admin/categories');
});

app.post('/admin/categories/:id', requireAdmin, (req, res) => {
  upload.single('hero_image')(req, res, (err) => {
    const id = Number(req.params.id);
    const existing = db.get('SELECT * FROM categories WHERE id = ?', [id]);
    if (!existing) return res.redirect('/admin/categories');
    if (err) {
      req.session.flash = err.message;
      return res.redirect('/admin/categories');
    }
    const name = categoryName(req.body.name);
    if (!name) {
      req.session.flash = 'A category needs a name.';
      return res.redirect('/admin/categories');
    }
    const hero = req.file ? storeUpload(req.file) : existing.hero_image;
    db.run('UPDATE categories SET name = ?, about_title = ?, intro = ?, hero_image = ? WHERE id = ?', [
      name,
      String(req.body.about_title || '').trim(),
      String(req.body.intro || '').trim(),
      hero,
      id,
    ]);
    const hidden = categoryStaysHidden(req.body, existing);
    saveHidden(existing.slug, hidden);
    saveComingSoon(existing.slug, req.body.coming_soon);
    saveHomeLine(existing.slug, req.body.home_line);
    db.save();
    req.session.flash = categorySavedFlash(name, hidden, req.body.coming_soon);
    res.redirect('/admin/categories');
  });
});

app.post('/admin/categories/:id/faqs', requireAdmin, (req, res) => {
  const category = db.get('SELECT * FROM categories WHERE id = ?', [Number(req.params.id)]);
  if (!category) return res.redirect('/admin/categories');
  const fields = readFaqFields(req.body);
  const question = fields.question;
  const answer = fields.answer;
  if (!question || !answer) {
    req.session.flash = 'A question needs both a question and an answer.';
    return res.redirect(safeAdminPath(req.body.return_to, '/admin/faqs#cat-' + category.id));
  }
  const max = db.get(
    'SELECT COALESCE(MAX(sort_order), -1) AS m FROM faqs WHERE category_id = ? AND product_id IS NULL',
    [category.id]
  );
  db.run(
    'INSERT INTO faqs (category_id, product_id, topic, question, answer, sort_order, on_product, reviewed_on, evidence) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?)',
    [category.id, fields.question, fields.answer, Number(max.m) + 1, fields.on_product, fields.reviewed_on, fields.evidence]
  );
  db.save();
  req.session.flash = 'Question added to ' + category.name + '.';
  res.redirect(safeAdminPath(req.body.return_to, '/admin/faqs#cat-' + category.id));
});

app.post('/admin/faqs/:id', requireAdmin, (req, res) => {
  const faq = db.get('SELECT * FROM faqs WHERE id = ?', [Number(req.params.id)]);
  if (!faq) return res.redirect('/admin/categories');
  const fields = readFaqFields(req.body);
  if (!fields.question || !fields.answer) {
    req.session.flash = 'A question needs both a question and an answer.';
    return res.redirect(faqReturn(faq, req.body));
  }
  const topic = fields.topic || faq.topic || '';
  db.run(
    'UPDATE faqs SET question = ?, answer = ?, on_product = ?, reviewed_on = ?, evidence = ?, topic = ? WHERE id = ?',
    [fields.question, fields.answer, faq.product_id ? 0 : fields.on_product, fields.reviewed_on, fields.evidence, topic, faq.id]
  );
  db.save();
  req.session.flash = 'Question updated.';
  res.redirect(faqReturn(faq, req.body));
});

app.post('/admin/faqs/:id/delete', requireAdmin, (req, res) => {
  const faq = db.get('SELECT * FROM faqs WHERE id = ?', [Number(req.params.id)]);
  db.run('DELETE FROM faqs WHERE id = ?', [Number(req.params.id)]);
  db.save();
  req.session.flash = 'Question removed.';
  res.redirect(faq ? faqReturn(faq, req.body) : '/admin/faqs');
});

app.post('/admin/faqs/:id/move', requireAdmin, (req, res) => {
  const faq = db.get('SELECT * FROM faqs WHERE id = ?', [Number(req.params.id)]);
  if (!faq) return res.redirect('/admin/categories');
  const siblings = faqSiblings(faq);
  const index = siblings.findIndex((row) => Number(row.id) === Number(faq.id));
  const next = req.body.direction === 'up' ? index - 1 : index + 1;
  if (index >= 0 && next >= 0 && next < siblings.length) {
    const swapped = siblings.slice();
    const hold = swapped[index];
    swapped[index] = swapped[next];
    swapped[next] = hold;
    swapped.forEach((row, i) => db.run('UPDATE faqs SET sort_order = ? WHERE id = ?', [i, row.id]));
    db.save();
  }
  res.redirect(faqReturn(faq, req.body));
});

app.get('/admin/faqs', requireAdmin, (req, res) => {
  const groups = FAQ_TOPICS.map((topic) => ({
    id: topic.id,
    title: topic.title,
    faqs: db.all(
      'SELECT * FROM faqs WHERE category_id = 0 AND topic = ? AND product_id IS NULL ORDER BY sort_order, id',
      [topic.id]
    ),
  }));
  const cats = categories().map((cat) => Object.assign({}, cat, { faqs: faqsFor(cat.id) }));
  const products = db.all(
    `SELECT p.id, p.name, c.name AS category_name
     FROM products p JOIN categories c ON c.id = p.category_id
     ORDER BY c.sort_order, p.name`
  ).map((product) => Object.assign({}, product, {
    faqs: db.all('SELECT * FROM faqs WHERE product_id = ? ORDER BY sort_order, id', [product.id]),
  }));
  res.render('admin/faqs', { title: 'FAQs', groups, cats, products });
});

app.post('/admin/faqs', requireAdmin, (req, res) => {
  const fields = readFaqFields(req.body);
  const topic = FAQ_TOPICS.some((item) => item.id === fields.topic) ? fields.topic : 'products';
  if (!fields.question || !fields.answer) {
    req.session.flash = 'A question needs both a question and an answer.';
    return res.redirect(safeAdminPath(req.body.return_to, '/admin/faqs#' + topic));
  }
  const max = db.get(
    'SELECT COALESCE(MAX(sort_order), -1) AS m FROM faqs WHERE category_id = 0 AND topic = ? AND product_id IS NULL',
    [topic]
  );
  db.run(
    'INSERT INTO faqs (category_id, product_id, topic, question, answer, sort_order, on_product, reviewed_on, evidence) VALUES (0, NULL, ?, ?, ?, ?, 0, ?, ?)',
    [topic, fields.question, fields.answer, Number(max.m) + 1, fields.reviewed_on, fields.evidence]
  );
  db.save();
  req.session.flash = 'Question added.';
  res.redirect(safeAdminPath(req.body.return_to, '/admin/faqs#' + topic));
});

app.post('/admin/products/:id/faqs', requireAdmin, (req, res) => {
  const product = db.get('SELECT * FROM products WHERE id = ?', [Number(req.params.id)]);
  if (!product) return res.redirect('/admin/products');
  const fields = readFaqFields(req.body);
  if (!fields.question || !fields.answer) {
    req.session.flash = 'A question needs both a question and an answer.';
    return res.redirect(safeAdminPath(req.body.return_to, '/admin/faqs#product-' + product.id));
  }
  const max = db.get('SELECT COALESCE(MAX(sort_order), -1) AS m FROM faqs WHERE product_id = ?', [product.id]);
  db.run(
    'INSERT INTO faqs (category_id, product_id, topic, question, answer, sort_order, on_product, reviewed_on, evidence) VALUES (?, ?, NULL, ?, ?, ?, 0, ?, ?)',
    [product.category_id, product.id, fields.question, fields.answer, Number(max.m) + 1, fields.reviewed_on, fields.evidence]
  );
  db.save();
  req.session.flash = 'Question added for this product.';
  res.redirect(safeAdminPath(req.body.return_to, '/admin/faqs#product-' + product.id));
});

app.get('/admin/homepage', requireAdmin, (req, res) => {
  deliveryCopy();
  res.render('admin/homepage', { title: 'Homepage', settings: settingsMap() });
});

app.post('/admin/homepage', requireAdmin, (req, res) => {
  const fileFields = [{ name: 'hero_image', maxCount: 1 }].concat(
    categories().map((cat) => ({ name: 'menu_image_' + cat.slug, maxCount: 1 }))
  );
  upload.fields(fileFields)(req, res, (err) => {
    if (err) {
      req.session.flash = err.message;
      return res.redirect('/admin/homepage');
    }
    const current = settingsMap();
    const files = req.files || {};
    const heroFile = files.hero_image && files.hero_image[0];
    const next = {
      hero_kicker: String(req.body.hero_kicker || '').trim(),
      hero_headline: String(req.body.hero_headline || '').trim(),
      hero_subhead: String(req.body.hero_subhead || '').trim(),
      story_teaser: String(req.body.story_teaser || '').trim(),
      shop_intro: String(req.body.shop_intro || '').trim(),
      delivery_label: String(req.body.delivery_label || '').trim() || current.delivery_label || DELIVERY_COPY.delivery_label,
      shipping_prompt: String(req.body.shipping_prompt || '').trim() || current.shipping_prompt || DELIVERY_COPY.shipping_prompt,
      lockbox_note: String(req.body.lockbox_note || '').trim() || current.lockbox_note || DELIVERY_COPY.lockbox_note,
      hero_image: heroFile ? storeUpload(heroFile) : current.hero_image || '',
    };
    categories().forEach((cat) => {
      const field = 'menu_image_' + cat.slug;
      const file = files[field] && files[field][0];
      next[field] = file ? storeUpload(file) : current[field] || '';
    });
    Object.keys(next).forEach((name) => {
      const existing = db.get('SELECT name FROM settings WHERE name = ?', [name]);
      if (existing) db.run('UPDATE settings SET value = ? WHERE name = ?', [next[name], name]);
      else db.run('INSERT INTO settings (name, value) VALUES (?, ?)', [name, next[name]]);
    });
    db.save();
    req.session.flash = 'Homepage words saved.';
    res.redirect('/admin/homepage');
  });
});

function readTestimonial(body) {
  return {
    quote: String(body.quote || '').replace(/\u0000/g, '').trim().slice(0, 600),
    name: String(body.name || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80),
    detail: String(body.detail || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 80),
    products: String(body.products || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 200),
    published: body.published ? 1 : 0,
  };
}

function productLines(text, catalog, hidden) {
  const list = catalog || db.all('SELECT id, name, slug, launched, category_id FROM products');
  const hiddenIds = hidden || hiddenCategoryIds();
  const names = String(text || '').split(',').map((part) => part.trim()).filter(Boolean);
  return names.map((name) => {
    const key = name.toLowerCase();
    const match = list.find((product) => {
      return shopName(product.name).toLowerCase() === key || String(product.name).toLowerCase() === key;
    });
    const onShop = match && Number(match.launched) === 1 && !hiddenIds.has(Number(match.category_id));
    return { name, href: onShop ? '/product/' + match.slug : '' };
  });
}

function allTestimonials() {
  const hidden = hiddenCategoryIds();
  const catalog = db.all('SELECT id, name, slug, launched, category_id FROM products');
  const rows = db.all('SELECT * FROM testimonials ORDER BY sort_order, id');
  rows.forEach((row) => {
    row.productLines = productLines(row.products, catalog, hidden);
  });
  return rows;
}

app.get('/admin/testimonials', requireAdmin, (req, res) => {
  res.render('admin/testimonials', { title: 'Loved by Customers', testimonials: allTestimonials() });
});

app.post('/admin/testimonials', requireAdmin, (req, res) => {
  const fields = readTestimonial(req.body);
  if (!fields.quote || !fields.name) {
    req.session.flash = 'A testimonial needs the customer’s words and a name.';
    return res.redirect('/admin/testimonials#new');
  }
  const max = db.get('SELECT COALESCE(MAX(sort_order), -1) AS m FROM testimonials');
  db.run(
    'INSERT INTO testimonials (quote, name, detail, products, rating, published, sort_order, created_at) VALUES (?, ?, ?, ?, 0, ?, ?, ?)',
    [fields.quote, fields.name, fields.detail, fields.products, fields.published, Number(max.m) + 1, new Date().toISOString()]
  );
  db.save();
  req.session.flash = fields.published ? 'Testimonial added to the homepage.' : 'Testimonial saved as a draft.';
  res.redirect('/admin/testimonials');
});

app.post('/admin/testimonials/:id', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const fields = readTestimonial(req.body);
  if (!db.get('SELECT id FROM testimonials WHERE id = ?', [id])) return res.redirect('/admin/testimonials');
  if (!fields.quote || !fields.name) {
    req.session.flash = 'A testimonial needs the customer’s words and a name.';
    return res.redirect('/admin/testimonials#t-' + id);
  }
  db.run('UPDATE testimonials SET quote = ?, name = ?, detail = ?, products = ?, published = ? WHERE id = ?', [
    fields.quote, fields.name, fields.detail, fields.products, fields.published, id,
  ]);
  db.save();
  req.session.flash = 'Testimonial updated.';
  res.redirect('/admin/testimonials#t-' + id);
});

app.post('/admin/testimonials/:id/delete', requireAdmin, (req, res) => {
  db.run('DELETE FROM testimonials WHERE id = ?', [Number(req.params.id)]);
  db.save();
  req.session.flash = 'Testimonial removed.';
  res.redirect('/admin/testimonials');
});

app.post('/admin/testimonials/:id/move', requireAdmin, (req, res) => {
  const id = Number(req.params.id);
  const rows = allTestimonials();
  const index = rows.findIndex((row) => Number(row.id) === id);
  const next = req.body.direction === 'up' ? index - 1 : index + 1;
  if (index >= 0 && next >= 0 && next < rows.length) {
    const hold = rows[index];
    rows[index] = rows[next];
    rows[next] = hold;
    rows.forEach((row, i) => db.run('UPDATE testimonials SET sort_order = ? WHERE id = ?', [i, row.id]));
    db.save();
  }
  res.redirect('/admin/testimonials#t-' + id);
});

app.get('/admin/pages', requireAdmin, (req, res) => {
  res.render('admin/pages', { title: 'Pages', settings: ensurePageCopy() });
});

app.post('/admin/pages/story', requireAdmin, (req, res) => {
  savePageFields(PAGE_GROUPS.story, req.body);
  req.session.flash = 'Our Story saved.';
  res.redirect('/admin/pages#edit-story');
});

app.post('/admin/pages/standards', requireAdmin, (req, res) => {
  savePageFields(STANDARDS_FIELDS, req.body);
  req.session.flash = 'Our Standards saved.';
  res.redirect('/admin/pages');
});

app.post('/admin/pages/pickup', requireAdmin, (req, res) => {
  savePageFields(PICKUP_FIELDS, req.body);
  req.session.flash = 'Delivery & Pick up saved.';
  res.redirect('/admin/pages');
});

app.post('/admin/pages/contact', requireAdmin, (req, res) => {
  const email = String(req.body.contact_email || '').replace(/\s+/g, '').slice(0, 120);
  savePageFields(PAGE_GROUPS.contact, { contact_email: email });
  req.session.flash = 'Contact email saved.';
  res.redirect('/admin/pages');
});

app.post('/admin/pages/glossary', requireAdmin, (req, res) => {
  savePageFields(PAGE_GROUPS.glossary, req.body);
  req.session.flash = 'Glossary saved.';
  res.redirect('/admin/pages#edit-glossary');
});

app.post('/admin/pages/terms', requireAdmin, (req, res) => {
  savePageFields(PAGE_GROUPS.terms, req.body);
  req.session.flash = 'Terms of Use saved.';
  res.redirect('/admin/pages#edit-terms');
});

app.post('/admin/pages/privacy', requireAdmin, (req, res) => {
  savePageFields(PAGE_GROUPS.privacy, req.body);
  req.session.flash = 'Privacy saved.';
  res.redirect('/admin/pages#edit-privacy');
});

app.post('/admin/pages/returns', requireAdmin, (req, res) => {
  savePageFields(PAGE_GROUPS.returns, req.body);
  req.session.flash = 'Returns Policy saved.';
  res.redirect('/admin/pages#edit-returns');
});

app.use((req, res) => {
  res.status(404).render('missing', { title: 'Not found', status: 404 });
});

app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) return next(err);
  if (req.path === '/mcp' || req.path === '/.well-known/mcp/server-card.json') {
    res.set('Access-Control-Allow-Origin', '*');
    return res.status(400).json({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
  }
  res.locals.categories = res.locals.categories || [];
  res.locals.allCategories = res.locals.allCategories || res.locals.categories;
  res.locals.cartCount = res.locals.cartCount || 0;
  res.locals.path = res.locals.path || req.path || '/';
  res.locals.year = res.locals.year || new Date().getFullYear();
  res.locals.assetVersion = res.locals.assetVersion || stillRoomVersion;
  res.locals.description = res.locals.description || 'Petite Botanicals.';
  res.locals.canonical = res.locals.canonical || '/';
  res.locals.settings = res.locals.settings || {};
  res.locals.admin = !!res.locals.admin;
  res.locals.flash = res.locals.flash || null;
  res.locals.menuImageFor = res.locals.menuImageFor || function () { return '/images/brand/logo.png'; };
  res.locals.sizedMedia = res.locals.sizedMedia || function (src) { return src; };
  res.locals.liveImage = res.locals.liveImage || liveImage;
  res.locals.responsiveImage = res.locals.responsiveImage || function () { return null; };
  res.locals.isHidden = res.locals.isHidden || function () { return false; };
  res.locals.isComingSoon = res.locals.isComingSoon || function () { return false; };
  res.locals.shopName = res.locals.shopName || shopName;
  res.locals.textBlocks = res.locals.textBlocks || aboutBlocks;
  res.status(500).render('missing', { title: 'Something went wrong', status: 500 }, function (renderErr, html) {
    if (renderErr) return res.status(500).type('text').send('Something went wrong.');
    res.send(html);
  });
});

db.init()
  .then(() => {
    if (!db.bootStampMatches()) {
      ensureCollectionLanguage();
      ensureProductMockups();
      ensureFaqs();
      ensureLocalCollection();
      ensureComingSoon();
      ensurePageCopy();
      ensureCopyPolish();
      db.markBootStamp();
    }
    warmCatalog();
    app.listen(PORT, '0.0.0.0', () => {
      const pruneTimer = setInterval(function pruneSessions() {
        const now = Date.now();
        Object.keys(sessionStore.sessions || {}).forEach((sid) => {
          let sess;
          try { sess = JSON.parse(sessionStore.sessions[sid]); } catch (err) {
            delete sessionStore.sessions[sid];
            return;
          }
          const expires = sess && sess.cookie && sess.cookie.expires;
          if (expires && new Date(expires).getTime() <= now) delete sessionStore.sessions[sid];
        });
      }, 15 * 60 * 1000);
      if (pruneTimer.unref) pruneTimer.unref();
      console.log('Petite Botanicals at ' + (publicUrl || 'http://localhost:' + PORT));
    });
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
