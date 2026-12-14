const { FULFILLED_STATUSES, parseItems, orderNumber } = require('./orders');

// One joined Zoho organisation: Inventory is the API, and Books receives the
// same invoices, contacts, and payments. No separate Books call.
const SCOPES = [
  'ZohoInventory.items.READ',
  'ZohoInventory.contacts.READ',
  'ZohoInventory.contacts.CREATE',
  'ZohoInventory.invoices.READ',
  'ZohoInventory.invoices.CREATE',
  'ZohoInventory.customerpayments.CREATE',
].join(',');

const DC_HOSTS = {
  'com.au': ['accounts.zoho.com.au', 'www.zohoapis.com.au'],
  com: ['accounts.zoho.com', 'www.zohoapis.com'],
  eu: ['accounts.zoho.eu', 'www.zohoapis.eu'],
  in: ['accounts.zoho.in', 'www.zohoapis.in'],
  ca: ['accounts.zohocloud.ca', 'www.zohoapis.ca'],
  jp: ['accounts.zoho.jp', 'www.zohoapis.jp'],
  sa: ['accounts.zoho.sa', 'www.zohoapis.sa'],
};

function clean(value) {
  let text = String(value == null ? '' : value).trim();
  if ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'"))) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function publicZohoMessage(text) {
  const msg = String(text || 'Zoho could not complete that request.')
    .replace(/1000\.[A-Za-z0-9._-]+/g, '[redacted]')
    .replace(/Zoho-oauthtoken\s+\S+/gi, 'Zoho-oauthtoken [redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return msg.slice(0, 240) || 'Zoho could not complete that request.';
}

function dataCentreKey(value) {
  const raw = clean(value).toLowerCase().replace(/^\.+/, '');
  if (!raw) return 'com.au';
  if (raw === 'au' || raw === 'com.au' || raw.includes('zoho.com.au') || raw.includes('zohoapis.com.au')) return 'com.au';
  if (raw === 'us' || raw === 'com' || raw === 'zoho.com' || raw === 'www.zohoapis.com') return 'com';
  if (raw === 'eu' || raw.includes('zoho.eu') || raw.includes('zohoapis.eu')) return 'eu';
  if (raw === 'in' || raw.includes('zoho.in') || raw.includes('zohoapis.in')) return 'in';
  if (raw === 'ca' || raw.includes('zohocloud.ca') || raw.includes('zohoapis.ca')) return 'ca';
  if (raw === 'jp' || raw.includes('zoho.jp') || raw.includes('zohoapis.jp')) return 'jp';
  if (raw === 'sa' || raw.includes('zoho.sa') || raw.includes('zohoapis.sa')) return 'sa';
  return '';
}

function readConfig(env) {
  env = env || process.env;
  const dc = dataCentreKey(env.ZOHO_DC);
  return {
    clientId: clean(env.ZOHO_CLIENT_ID),
    clientSecret: clean(env.ZOHO_CLIENT_SECRET),
    refreshToken: clean(env.ZOHO_REFRESH_TOKEN),
    organizationId: clean(env.ZOHO_ORGANIZATION_ID),
    dc,
    hosts: dc ? DC_HOSTS[dc] : null,
  };
}

function configured(env) {
  const config = readConfig(env);
  return !!(config.clientId && config.clientSecret && config.refreshToken && config.organizationId && config.hosts);
}

function aucklandDate(iso) {
  const date = iso ? new Date(iso) : new Date();
  const when = Number.isNaN(date.getTime()) ? new Date() : date;
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Pacific/Auckland',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(when);
}

function roundMoney(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 100) / 100;
}

function moneyFromCents(cents) {
  return roundMoney((Number(cents) || 0) / 100);
}

function stockQuantity(raw) {
  const source = raw && raw.available_stock != null && raw.available_stock !== ''
    ? raw.available_stock
    : raw && raw.stock_on_hand;
  if (source == null || source === '') return null;
  const n = Number(source);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.floor(n));
}

function normalizeItem(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const status = String(raw.status || 'active').toLowerCase();
  if (status === 'inactive') return null;
  const id = clean(raw.item_id || raw.variant_id);
  const sku = clean(raw.sku).slice(0, 80);
  const name = clean(raw.name || raw.variant_name || raw.item_name).slice(0, 120);
  if (!id && !sku) return null;
  if (!name && !sku) return null;
  const rate = Number(raw.rate);
  return {
    id,
    sku,
    name: name || sku,
    stock: stockQuantity(raw),
    price_cents: Number.isFinite(rate) && rate > 0 ? Math.round(rate * 100) : null,
  };
}

function itemsFromBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  if (body.code != null && body.code !== '' && Number(body.code) !== 0) return null;
  if (Array.isArray(body.items)) return body.items;
  if (Array.isArray(body.item_variants)) return body.item_variants;
  if (Array.isArray(body.itemvariants)) return body.itemvariants;
  return null;
}

function unpostedQtyMap(orderRows) {
  const map = {};
  (orderRows || []).forEach((order) => {
    if (clean(order && order.zoho_invoice_id)) return;
    if (!Number(order && order.stock_applied)) return;
    if (!FULFILLED_STATUSES.includes(order && order.status)) return;
    parseItems(order.items_json).forEach((line) => {
      const id = Number(line.id);
      const qty = Math.max(0, Math.floor(Number(line.qty) || 0));
      if (!id || !qty) return;
      map[id] = (map[id] || 0) + qty;
    });
  });
  return map;
}

function planCatalogSync(localProducts, zohoItems, unpostedByProductId) {
  const local = Array.isArray(localProducts) ? localProducts : [];
  if (!Array.isArray(zohoItems) || !zohoItems.length) {
    return {
      leaveCatalog: true,
      updates: [],
      creates: [],
      message: 'Zoho returned no items. Nothing on the shop was changed.',
    };
  }
  const items = zohoItems.map(normalizeItem).filter(Boolean);
  if (!items.length) {
    return {
      leaveCatalog: true,
      updates: [],
      creates: [],
      message: 'Zoho returned nothing the shop could use. Nothing on the shop was changed.',
    };
  }
  const pending = unpostedByProductId || {};
  const used = new Set();
  const claimedSkus = new Set();
  const updates = [];
  const creates = [];
  let ambiguous = 0;
  items.forEach((item) => {
    const skuKey = item.sku.toLowerCase();
    if (skuKey && claimedSkus.has(skuKey)) return;
    let match = null;
    if (item.id) {
      match = local.find((row) => clean(row.zoho_item_id) === item.id) || null;
    }
    if (!match && item.sku) {
      const found = local.filter((row) => clean(row.sku).toLowerCase() === skuKey);
      if (found.length > 1) {
        ambiguous += 1;
        return;
      }
      match = found[0] || null;
    }
    if (match) {
      if (used.has(match.id)) return;
      used.add(match.id);
      if (skuKey) claimedSkus.add(skuKey);
      let stock = item.stock;
      if (stock != null) {
        const hold = Math.max(0, Math.floor(Number(pending[match.id]) || 0));
        stock = Math.max(0, stock - hold);
      }
      updates.push({
        id: match.id,
        sku: item.sku || clean(match.sku),
        zoho_item_id: item.id || clean(match.zoho_item_id),
        price_cents: item.price_cents,
        stock,
      });
      return;
    }
    if (skuKey) claimedSkus.add(skuKey);
    creates.push({
      name: item.name,
      sku: item.sku,
      zoho_item_id: item.id,
      price_cents: item.price_cents == null ? 0 : item.price_cents,
      stock: item.stock == null ? 0 : item.stock,
    });
  });
  return { leaveCatalog: false, updates, creates, ambiguous, message: '' };
}

function slugify(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/['’]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
}

function uniqueSlug(db, name) {
  const base = slugify(name) || 'product';
  let candidate = base;
  let n = 1;
  while (n < 100) {
    if (!db.get('SELECT id FROM products WHERE slug = ?', [candidate])) return candidate;
    n += 1;
    candidate = base + '-' + n;
  }
  return base + '-' + Date.now().toString(36);
}

function syncMessage(updated, created, skippedNew, ambiguous) {
  const parts = [];
  if (updated) parts.push('Updated ' + updated + (updated === 1 ? ' product' : ' products') + ' from Zoho.');
  if (created) {
    parts.push('Added ' + created + (created === 1 ? ' new product' : ' new products') + ' to the desk. They stay off the shop until you launch them.');
  }
  if (!updated && !created) parts.push('No shop products were changed.');
  if (skippedNew) parts.push('Some new Zoho items were not added because the shop has no category yet.');
  if (ambiguous) parts.push('A SKU matched more than one shop product, so that Zoho item was left alone.');
  parts.push('Nothing already on the shop was removed.');
  return parts.join(' ');
}

function applyCatalogPlan(db, plan) {
  if (!plan || plan.leaveCatalog) {
    return {
      changed: false,
      message: (plan && plan.message) || 'Nothing on the shop was changed.',
    };
  }
  let categoryId = 0;
  if (plan.creates && plan.creates.length) {
    const cat = db.get('SELECT id FROM categories ORDER BY sort_order, id LIMIT 1');
    categoryId = cat ? Number(cat.id) : 0;
  }
  let updated = 0;
  (plan.updates || []).forEach((update) => {
    const current = db.get('SELECT id, launched FROM products WHERE id = ?', [update.id]);
    if (!current) return;
    const sets = ['sku = ?', 'zoho_item_id = ?'];
    const params = [update.sku || '', update.zoho_item_id || ''];
    if (update.price_cents != null) {
      sets.push('price_cents = ?');
      params.push(update.price_cents);
    }
    if (update.stock != null) {
      const stock = Math.max(0, Math.floor(Number(update.stock) || 0));
      const launched = Number(current.launched) ? 1 : 0;
      sets.push('stock = ?', 'in_stock = ?');
      params.push(stock, launched && stock > 0 ? 1 : 0);
    }
    params.push(update.id);
    db.run('UPDATE products SET ' + sets.join(', ') + ' WHERE id = ?', params);
    updated += 1;
  });
  let created = 0;
  let skippedNew = 0;
  (plan.creates || []).forEach((item) => {
    if (!categoryId || !item.name) {
      skippedNew += 1;
      return;
    }
    const slug = uniqueSlug(db, item.name);
    const stock = Math.max(0, Math.floor(Number(item.stock) || 0));
    db.run(
      `INSERT INTO products (
        slug, category_id, name, price_cents, size, short_description, long_description,
        notes, ingredients, how_to_use, precautions, image, featured, in_stock, stock, launched, is_starter, sku, zoho_item_id
      ) VALUES (?, ?, ?, ?, '', '', '', '', '', '', '', '', 0, 0, ?, 0, 0, ?, ?)`,
      [slug, categoryId, item.name, item.price_cents || 0, stock, item.sku || '', item.zoho_item_id || '']
    );
    created += 1;
  });
  return {
    changed: updated + created > 0,
    updated,
    created,
    message: syncMessage(updated, created, skippedNew, plan.ambiguous || 0),
  };
}

function putSetting(db, name, value) {
  const existing = db.get('SELECT name FROM settings WHERE name = ?', [name]);
  if (existing) db.run('UPDATE settings SET value = ? WHERE name = ?', [String(value), name]);
  else db.run('INSERT INTO settings (name, value) VALUES (?, ?)', [name, String(value)]);
}

function rememberSync(db, message) {
  const at = new Date().toISOString();
  putSetting(db, 'zoho_sync_at', at);
  putSetting(db, 'zoho_sync_message', String(message || '').replace(/\s+/g, ' ').trim().slice(0, 500));
  return at;
}

function lastSync(db) {
  const at = db.get("SELECT value FROM settings WHERE name = 'zoho_sync_at'");
  const message = db.get("SELECT value FROM settings WHERE name = 'zoho_sync_message'");
  if (!at && !message) return null;
  return {
    at: at ? String(at.value || '') : '',
    message: message ? String(message.value || '') : '',
  };
}

async function collectItems(request) {
  const paths = ['/items', '/itemvariants'];
  let lastErr = null;
  for (let i = 0; i < paths.length; i += 1) {
    try {
      return await pages(request, paths[i]);
    } catch (err) {
      lastErr = err;
      if (!err || err.status !== 404) throw err;
    }
  }
  throw lastErr || new Error('Zoho\'s item list could not be read.');
}

async function pages(request, path) {
  const all = [];
  for (let page = 1; page <= 20; page += 1) {
    const body = await request('GET', path, { query: { page: String(page), per_page: '200' } });
    const batch = itemsFromBody(body);
    if (!batch) {
      const err = new Error('Zoho\'s item list could not be read.');
      err.status = 0;
      throw err;
    }
    batch.forEach((row) => all.push(row));
    const more = body.page_context && (body.page_context.has_more_page === true || body.page_context.has_more_page === 'true');
    if (!more) return all;
    if (page === 20) throw new Error('Zoho returned more items than this sync will apply.');
  }
  return all;
}

async function syncFromInventory(db, opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  if (!configured(env)) {
    const message = 'Zoho is not set up yet. Nothing on the shop was changed.';
    try {
      rememberSync(db, message);
      db.save();
    } catch (err) {
      return { ok: false, configured: false, changed: false, message };
    }
    return { ok: false, configured: false, changed: false, message };
  }
  const request = opts.request || createClient(env, opts.fetchImpl);
  try {
    const remote = await collectItems(request);
    const local = db.all('SELECT id, name, sku, zoho_item_id, price_cents, stock, launched FROM products');
    const openSales = db.all('SELECT id, status, stock_applied, zoho_invoice_id, items_json FROM orders');
    const plan = planCatalogSync(local, remote, unpostedQtyMap(openSales));
    if (plan.leaveCatalog) {
      rememberSync(db, plan.message);
      db.save();
      return { ok: true, configured: true, changed: false, message: plan.message };
    }
    const applied = applyCatalogPlan(db, plan);
    rememberSync(db, applied.message);
    db.save();
    return { ok: true, configured: true, changed: applied.changed, message: applied.message };
  } catch (err) {
    const message = publicZohoMessage(err && err.message) + ' Nothing on the shop was changed.';
    try {
      rememberSync(db, message);
      db.save();
    } catch (saveErr) {
      return { ok: false, configured: true, changed: false, message };
    }
    return { ok: false, configured: true, changed: false, message };
  }
}

function createClient(env, fetchImpl) {
  const config = readConfig(env || process.env);
  const fetchFn = fetchImpl || global.fetch;
  let cache = { token: '', until: 0 };

  async function accessToken(force) {
    if (!force && cache.token && Date.now() < cache.until) return cache.token;
    const body = new URLSearchParams({
      refresh_token: config.refreshToken,
      client_id: config.clientId,
      client_secret: config.clientSecret,
      grant_type: 'refresh_token',
    });
    const response = await fetchFn('https://' + config.hosts[0] + '/oauth/v2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: body.toString(),
      signal: AbortSignal.timeout(12000),
    });
    const json = await readJson(response);
    if (!response.ok || !json.access_token) {
      const err = new Error(publicZohoMessage(json.error || json.message || 'Zoho did not refresh access.'));
      err.status = response.status;
      throw err;
    }
    const expiresIn = Number(json.expires_in) || 3600;
    cache = { token: json.access_token, until: Date.now() + Math.max(30, expiresIn - 60) * 1000 };
    return cache.token;
  }

  return async function request(method, path, options) {
    options = options || {};
    const send = async (token) => {
      const url = new URL('https://' + config.hosts[1] + '/inventory/v1' + path);
      url.searchParams.set('organization_id', config.organizationId);
      Object.keys(options.query || {}).forEach((key) => {
        if (options.query[key] != null && options.query[key] !== '') url.searchParams.set(key, String(options.query[key]));
      });
      const headers = { Authorization: 'Zoho-oauthtoken ' + token, Accept: 'application/json' };
      let body;
      if (options.json) {
        headers['Content-Type'] = 'application/json';
        body = JSON.stringify(options.json);
      }
      return fetchFn(url, { method, headers, body, signal: AbortSignal.timeout(12000) });
    };
    let response = await send(await accessToken(false));
    if (response.status === 401) response = await send(await accessToken(true));
    const json = await readJson(response);
    if (!response.ok || (json.code != null && json.code !== '' && Number(json.code) !== 0)) {
      const err = new Error(publicZohoMessage(json.message || json.error || ('Zoho returned ' + response.status)));
      err.status = response.status;
      throw err;
    }
    return json;
  };
}

async function readJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    return {};
  }
}

function cleanSku(value) {
  return clean(value).slice(0, 80);
}

function splitName(name) {
  const parts = clean(name).split(/\s+/).filter(Boolean);
  return {
    first: (parts[0] || 'Customer').slice(0, 100),
    last: parts.slice(1).join(' ').slice(0, 100),
  };
}

function pickContact(body, email) {
  const rows = body && Array.isArray(body.contacts) ? body.contacts : [];
  const want = clean(email).toLowerCase();
  const exact = rows.find((row) => clean(row.email).toLowerCase() === want && row.contact_id);
  if (exact) return String(exact.contact_id);
  const person = rows.find((row) => {
    const people = Array.isArray(row.contact_persons) ? row.contact_persons : [];
    return people.some((one) => clean(one.email).toLowerCase() === want);
  });
  if (person && person.contact_id) return String(person.contact_id);
  if (rows.length === 1 && rows[0].contact_id) return String(rows[0].contact_id);
  return '';
}

async function ensureCustomer(request, order) {
  const email = clean(order.customer_email).toLowerCase();
  if (email) {
    const listed = await request('GET', '/contacts', { query: { email } });
    const existing = pickContact(listed, email);
    if (existing) return existing;
  }
  const name = clean(order.customer_name) || email || 'Petite Botanicals customer';
  const personName = splitName(name);
  const person = { first_name: personName.first, is_primary_contact: true };
  if (personName.last) person.last_name = personName.last;
  if (email) person.email = email;
  if (clean(order.customer_phone)) person.mobile = clean(order.customer_phone).slice(0, 50);
  const created = await request('POST', '/contacts', {
    json: {
      contact_name: name.slice(0, 200),
      contact_type: 'customer',
      contact_persons: [person],
    },
  });
  const contact = created.contact || created;
  const id = clean(contact.contact_id);
  if (!id) throw new Error('Zoho did not return a customer.');
  return id;
}

function pickInvoice(body, number) {
  const rows = body && Array.isArray(body.invoices) ? body.invoices : [];
  return rows.find((row) => clean(row.invoice_number) === number && row.invoice_id) || null;
}

async function findInvoice(request, number) {
  const body = await request('GET', '/invoices', { query: { invoice_number: number } });
  const row = pickInvoice(body, number);
  if (!row) return null;
  return {
    invoiceId: String(row.invoice_id),
    status: clean(row.status).toLowerCase(),
    balance: row.balance,
    total: row.total,
    customerId: clean(row.customer_id),
  };
}

async function resolveLinks(db, request, order) {
  const missing = [];
  const links = [];
  const lines = parseItems(order.items_json);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const qty = Math.max(0, Math.floor(Number(line.qty) || 0));
    if (!qty) continue;
    const product = db.get('SELECT id, name, sku, zoho_item_id FROM products WHERE id = ?', [Number(line.id)]);
    let itemId = product ? clean(product.zoho_item_id) : '';
    const sku = product ? cleanSku(product.sku) : '';
    if (!itemId && sku) {
      const found = await request('GET', '/items', { query: { sku } });
      const rows = itemsFromBody(found) || [];
      const match = rows.find((row) => clean(row.sku).toLowerCase() === sku.toLowerCase()) || null;
      itemId = match ? clean(match.item_id || match.variant_id) : '';
      if (itemId && product) {
        db.run(
          "UPDATE products SET zoho_item_id = ? WHERE id = ? AND (zoho_item_id IS NULL OR zoho_item_id = '')",
          [itemId, product.id]
        );
      }
    }
    if (!itemId) {
      missing.push((line.name || (product && product.name) || 'Item').slice(0, 80));
      continue;
    }
    links.push({
      item_id: itemId,
      name: clean(line.name || (product && product.name) || 'Item').slice(0, 100),
      rate: moneyFromCents(line.unit_cents),
      quantity: qty,
    });
  }
  return { missing, links };
}

function invoiceJson(order, links, customerId) {
  const number = orderNumber(order.id);
  const reference = clean(order.stripe_payment_intent || order.stripe_session_id || number).slice(0, 100);
  return {
    customer_id: customerId,
    invoice_number: number,
    reference_number: reference,
    date: aucklandDate(order.paid_at),
    is_inclusive_tax: true,
    line_items: links.map((line) => ({
      item_id: line.item_id,
      name: line.name,
      rate: line.rate,
      quantity: line.quantity,
    })),
  };
}

function paymentJson(order, customerId, invoiceId, amount) {
  const number = orderNumber(order.id);
  const reference = clean(order.stripe_payment_intent || number).slice(0, 100);
  return {
    customer_id: customerId,
    payment_mode: 'creditcard',
    amount,
    date: aucklandDate(order.paid_at),
    reference_number: reference,
    description: 'Paid on the Petite Botanicals website. Order ' + number + '.',
    invoices: [{ invoice_id: invoiceId, amount_applied: amount }],
  };
}

function setStatus(db, orderId, message) {
  db.run('UPDATE orders SET zoho_status = ? WHERE id = ?', [publicZohoMessage(message).slice(0, 300), orderId]);
  db.save();
}

async function loadInvoice(request, invoiceId) {
  const body = await request('GET', '/invoices/' + encodeURIComponent(invoiceId));
  const invoice = body.invoice || body;
  return {
    invoiceId: String(invoice.invoice_id || invoiceId),
    status: clean(invoice.status).toLowerCase(),
    balance: invoice.balance,
    total: invoice.total,
    customerId: clean(invoice.customer_id),
  };
}

async function postPaidOrder(db, orderId, opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  if (!configured(env)) {
    return {
      ok: false,
      skipped: 'not_configured',
      changed: false,
      message: 'Zoho is not set up yet. This order stays on the shop.',
    };
  }
  const order = db.get('SELECT * FROM orders WHERE id = ?', [orderId]);
  if (!order) return { ok: false, skipped: 'missing', message: 'That order is not on the desk.' };
  if (!FULFILLED_STATUSES.includes(order.status)) {
    return { ok: false, skipped: 'not_paid', message: 'Only a paid order is sent to Zoho.' };
  }
  if (clean(order.zoho_invoice_id) && clean(order.zoho_payment_id)) {
    return {
      ok: true,
      skipped: 'already_posted',
      message: 'This order is already in Zoho as invoice ' + orderNumber(order.id) + '.',
    };
  }
  if (opts.retry && clean(order.zoho_status) === 'posting') {
    db.run("UPDATE orders SET zoho_status = '' WHERE id = ? AND zoho_status = 'posting'", [orderId]);
    order.zoho_status = '';
  }
  if (clean(order.zoho_status) === 'posting') {
    return { ok: false, skipped: 'busy', message: 'Zoho is already receiving this order.' };
  }
  db.run(
    "UPDATE orders SET zoho_status = 'posting' WHERE id = ? AND IFNULL(zoho_status, '') != 'posting'",
    [orderId]
  );
  const claimed = db.get('SELECT zoho_status FROM orders WHERE id = ?', [orderId]);
  if (!claimed || claimed.zoho_status !== 'posting') {
    return { ok: false, skipped: 'busy', message: 'Zoho is already receiving this order.' };
  }

  const request = opts.request || createClient(env, opts.fetchImpl);
  try {
    const linked = await resolveLinks(db, request, order);
    if (!linked.links.length) {
      const message = linked.missing.length
        ? 'Not sent to Zoho. Put the same SKU on the shop and in Zoho Inventory for: ' + linked.missing.join(', ') + '.'
        : 'Not sent to Zoho. This order has no items.';
      setStatus(db, orderId, message);
      return { ok: false, message };
    }
    if (linked.missing.length) {
      const message = 'Not sent to Zoho. Every line needs a Zoho item. Still missing: ' + linked.missing.join(', ') + '.';
      setStatus(db, orderId, message);
      return { ok: false, message };
    }

    let invoice = null;
    if (clean(order.zoho_invoice_id)) {
      invoice = await loadInvoice(request, clean(order.zoho_invoice_id));
    } else {
      const number = orderNumber(order.id);
      invoice = await findInvoice(request, number);
      if (!invoice) {
        const customerId = await ensureCustomer(request, order);
        let created;
        try {
          created = await request('POST', '/invoices', {
            query: { ignore_auto_number_generation: 'true' },
            json: invoiceJson(order, linked.links, customerId),
          });
        } catch (err) {
          invoice = await findInvoice(request, number);
          if (!invoice) throw err;
        }
        if (!invoice) {
          const row = (created && (created.invoice || created)) || {};
          const invoiceId = clean(row.invoice_id);
          if (!invoiceId) throw new Error('Zoho did not return an invoice.');
          invoice = {
            invoiceId,
            status: clean(row.status).toLowerCase() || 'draft',
            balance: row.balance,
            total: row.total,
            customerId: clean(row.customer_id) || customerId,
          };
        }
      }
      db.run('UPDATE orders SET zoho_invoice_id = ? WHERE id = ?', [invoice.invoiceId, orderId]);
      db.save();
      order.zoho_invoice_id = invoice.invoiceId;
    }

    if (invoice.status === 'void') {
      const message = 'Zoho already has invoice ' + orderNumber(order.id) + ', and it is void. The shop order was not posted again.';
      setStatus(db, orderId, message);
      return { ok: false, message };
    }
    if (!invoice.status || invoice.status === 'draft') {
      await request('POST', '/invoices/' + encodeURIComponent(invoice.invoiceId) + '/status/sent');
      invoice.status = 'sent';
    }

    const balance = Number(invoice.balance);
    if (clean(order.zoho_payment_id) || invoice.status === 'paid' || (Number.isFinite(balance) && balance <= 0 && invoice.balance != null)) {
      const paymentId = clean(order.zoho_payment_id) || 'settled';
      db.run('UPDATE orders SET zoho_payment_id = ?, zoho_status = ? WHERE id = ?', [paymentId, 'posted', orderId]);
      db.save();
      return { ok: true, message: 'This order is in Zoho as invoice ' + orderNumber(order.id) + '.' };
    }

    const customerId = invoice.customerId || await ensureCustomer(request, order);
    const lineTotal = linked.links.reduce((sum, line) => sum + line.rate * line.quantity, 0);
    const owed = Number(invoice.balance);
    const amount = roundMoney(Number.isFinite(owed) && owed > 0 ? owed : (invoice.total != null && invoice.total !== '' ? invoice.total : lineTotal));
    const paid = await request('POST', '/customerpayments', {
      json: paymentJson(order, customerId, invoice.invoiceId, amount),
    });
    const payment = paid.payment || paid.customerpayment || paid;
    const paymentId = clean(payment.payment_id);
    if (!paymentId) throw new Error('Zoho did not record the payment.');
    db.run('UPDATE orders SET zoho_payment_id = ?, zoho_status = ? WHERE id = ?', [paymentId, 'posted', orderId]);
    db.save();
    return { ok: true, message: 'Sent to Zoho as invoice ' + orderNumber(order.id) + '.' };
  } catch (err) {
    const current = db.get('SELECT zoho_invoice_id FROM orders WHERE id = ?', [orderId]);
    const detail = publicZohoMessage(err && err.message);
    const message = current && clean(current.zoho_invoice_id)
      ? 'Invoice saved in Zoho. The Stripe payment was not recorded on it yet. ' + detail
      : 'Not sent to Zoho. ' + detail;
    setStatus(db, orderId, message);
    return { ok: false, message };
  }
}

module.exports = {
  SCOPES,
  configured,
  dataCentreKey,
  publicZohoMessage,
  normalizeItem,
  itemsFromBody,
  unpostedQtyMap,
  planCatalogSync,
  applyCatalogPlan,
  lastSync,
  syncFromInventory,
  postPaidOrder,
  invoiceJson,
  createClient,
  cleanSku,
};
