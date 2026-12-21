const test = require('node:test');
const assert = require('node:assert/strict');
const initSqlJs = require('sql.js');
const zoho = require('./zoho');

const ENV = {
  ZOHO_CLIENT_ID: 'test-client',
  ZOHO_CLIENT_SECRET: 'test-secret',
  ZOHO_REFRESH_TOKEN: 'test-refresh',
  ZOHO_ORGANIZATION_ID: 'test-org',
};

async function memoryDb() {
  const SQL = await initSqlJs();
  const database = new SQL.Database();
  database.run(`
    CREATE TABLE categories (
      id INTEGER PRIMARY KEY,
      slug TEXT,
      name TEXT,
      intro TEXT,
      hero_image TEXT,
      sort_order INTEGER
    );
    CREATE TABLE products (
      id INTEGER PRIMARY KEY,
      slug TEXT UNIQUE,
      category_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      price_cents INTEGER NOT NULL,
      size TEXT,
      short_description TEXT,
      long_description TEXT,
      notes TEXT,
      ingredients TEXT,
      how_to_use TEXT,
      precautions TEXT,
      image TEXT,
      featured INTEGER DEFAULT 0,
      in_stock INTEGER DEFAULT 1,
      stock INTEGER NOT NULL DEFAULT 0,
      launched INTEGER NOT NULL DEFAULT 0,
      is_starter INTEGER DEFAULT 0,
      sku TEXT,
      zoho_item_id TEXT
    );
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      status TEXT,
      stock_applied INTEGER,
      items_json TEXT,
      amount_cents INTEGER,
      customer_name TEXT,
      customer_email TEXT,
      customer_phone TEXT,
      paid_at TEXT,
      stripe_payment_intent TEXT,
      stripe_session_id TEXT,
      zoho_invoice_id TEXT,
      zoho_payment_id TEXT,
      zoho_status TEXT
    );
    CREATE TABLE settings (
      name TEXT PRIMARY KEY,
      value TEXT
    );
  `);
  function all(sql, params) {
    const stmt = database.prepare(sql);
    if (params && params.length) stmt.bind(params);
    const rows = [];
    while (stmt.step()) rows.push(stmt.getAsObject());
    stmt.free();
    return rows;
  }
  return {
    all,
    get(sql, params) {
      return all(sql, params || [])[0] || null;
    },
    run(sql, params) {
      if (params && params.length) database.run(sql, params);
      else database.run(sql);
      const row = all('SELECT last_insert_rowid() AS id')[0];
      return row ? Number(row.id) : 0;
    },
    save() {},
  };
}

function seedShop(db) {
  db.run(
    'INSERT INTO categories (slug, name, intro, hero_image, sort_order) VALUES (?, ?, ?, ?, ?)',
    ['botanical-perfumes', 'Botanical Perfumes', '', '', 1]
  );
  db.run(
    `INSERT INTO products (
      slug, category_id, name, price_cents, size, short_description, long_description,
      notes, ingredients, how_to_use, precautions, image, featured, in_stock, stock, launched, is_starter, sku, zoho_item_id
    ) VALUES (?, 1, ?, ?, '10 ml', '', '', '', '', '', '', '', 0, 1, ?, 1, 0, ?, ?)`,
    ['aurielle', 'Aurielle', 1500, 4, 'AUR-10', '']
  );
  db.run(
    `INSERT INTO products (
      slug, category_id, name, price_cents, size, short_description, long_description,
      notes, ingredients, how_to_use, precautions, image, featured, in_stock, stock, launched, is_starter, sku, zoho_item_id
    ) VALUES (?, 1, ?, ?, '10 ml', '', '', '', '', '', '', '', 0, 1, ?, 1, 0, ?, ?)`,
    ['ember', 'Ember', 1500, 3, '', '']
  );
}

function names(db) {
  return db.all('SELECT id, name, sku, stock, price_cents, launched, zoho_item_id FROM products ORDER BY id');
}

test('a New Zealand data centre is the default and credentials are a yes or no', () => {
  assert.equal(zoho.dataCentreKey(''), 'com.au');
  assert.equal(zoho.dataCentreKey('com.au'), 'com.au');
  assert.equal(zoho.dataCentreKey('com'), 'com');
  assert.equal(zoho.configured({}), false);
  assert.equal(zoho.configured(Object.assign({}, ENV, { ZOHO_DC: 'not-a-zoho-domain' })), false);
  assert.equal(zoho.configured(ENV), true);
  assert.match(zoho.SCOPES, /ZohoInventory\.items\.READ/);
  assert.match(zoho.SCOPES, /ZohoInventory\.invoices\.CREATE/);
  assert.equal(zoho.SCOPES.includes('ZohoBooks'), false);
});

test('missing Zoho credentials leave the catalog and a paid order untouched', async () => {
  const db = await memoryDb();
  seedShop(db);
  db.run(
    `INSERT INTO orders (status, stock_applied, items_json, amount_cents, customer_name, customer_email, zoho_status)
     VALUES ('paid', 1, ?, 1500, 'Ana Moss', 'ana@example.com', '')`,
    ['[{"id":1,"name":"Aurielle","qty":1,"unit_cents":1500,"line_cents":1500}]']
  );
  let calls = 0;
  const request = async () => {
    calls += 1;
    return {};
  };
  const synced = await zoho.syncFromInventory(db, { env: {}, request });
  const posted = await zoho.postPaidOrder(db, 1, { env: {}, request });
  assert.equal(synced.changed, false);
  assert.match(synced.message, /not set up/i);
  assert.equal(posted.skipped, 'not_configured');
  assert.equal(calls, 0);
  assert.equal(names(db).length, 2);
  assert.equal(names(db)[0].stock, 4);
  const order = db.get('SELECT zoho_invoice_id, zoho_status FROM orders WHERE id = 1');
  assert.equal(order.zoho_invoice_id, null);
  assert.equal(order.zoho_status, '');
});

test('an empty or unusable Zoho item list does not delete local products', async () => {
  const db = await memoryDb();
  seedShop(db);
  const before = names(db);
  const empty = await zoho.syncFromInventory(db, {
    env: ENV,
    request: async () => ({ code: 0, items: [], page_context: { has_more_page: false } }),
  });
  assert.equal(empty.changed, false);
  assert.match(empty.message, /no items/i);
  assert.deepEqual(names(db).map((row) => row.name), before.map((row) => row.name));

  const useless = await zoho.syncFromInventory(db, {
    env: ENV,
    request: async () => ({ code: 0, items: [{ status: 'active' }, { name: 'No identity' }] }),
  });
  assert.equal(useless.changed, false);
  assert.match(useless.message, /nothing the shop could use/i);
  assert.equal(names(db).length, 2);
  assert.equal(db.get('SELECT stock FROM products WHERE id = 2').stock, 3);

  const broken = await zoho.syncFromInventory(db, {
    env: ENV,
    request: async () => ({ code: 57, message: 'not a list' }),
  });
  assert.equal(broken.changed, false);
  assert.match(broken.message, /nothing on the shop was changed/i);
  assert.equal(names(db).length, 2);
});

test('product sync matches by SKU, keeps unmatched products, and holds new items off the shop', async () => {
  const db = await memoryDb();
  seedShop(db);
  db.run(
    `INSERT INTO orders (status, stock_applied, items_json, zoho_invoice_id) VALUES ('paid', 1, ?, '')`,
    ['[{"id":1,"qty":1}]']
  );
  const result = await zoho.syncFromInventory(db, {
    env: ENV,
    request: async () => ({
      code: 0,
      items: [
        { item_id: 'z-aur', name: 'Aurielle oil', sku: 'aur-10', rate: 18, available_stock: 10, status: 'active' },
        { item_id: 'z-new', name: 'Latitude 44', sku: 'LAT-10', rate: 0, stock_on_hand: 2, status: 'active' },
        { item_id: 'z-off', name: 'Old', sku: 'OLD', status: 'inactive', stock_on_hand: 9 },
      ],
      page_context: { has_more_page: false },
    }),
  });
  const rows = names(db);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].name, 'Aurielle');
  assert.equal(rows[0].stock, 9);
  assert.equal(rows[0].price_cents, 1800);
  assert.equal(rows[0].zoho_item_id, 'z-aur');
  assert.equal(rows[1].name, 'Ember');
  assert.equal(rows[1].stock, 3);
  assert.equal(rows[1].price_cents, 1500);
  assert.equal(rows[2].name, 'Latitude 44');
  assert.equal(rows[2].launched, 0);
  assert.equal(rows[2].stock, 2);
  assert.equal(rows[2].price_cents, 0);
  assert.match(result.message, /removed/);
  assert.equal(result.changed, true);
});

test('a paid order is posted once, then a retry only finishes an unpaid invoice', async () => {
  const db = await memoryDb();
  seedShop(db);
  db.run('UPDATE products SET zoho_item_id = ? WHERE id = 1', ['z-aur']);
  db.run(
    `INSERT INTO orders (
      status, stock_applied, items_json, amount_cents, customer_name, customer_email, customer_phone,
      paid_at, stripe_payment_intent, zoho_invoice_id, zoho_payment_id, zoho_status
    ) VALUES ('paid', 1, ?, 1500, 'Ana Moss', 'ana@example.com', '0215550188', ?, 'pi_test', '', '', '')`,
    [
      '[{"id":1,"name":"Aurielle","qty":1,"unit_cents":1500,"line_cents":1500}]',
      '2026-12-14T01:00:00.000Z',
    ]
  );
  const calls = [];
  let payments = 0;
  const request = async (method, path, options) => {
    calls.push(method + ' ' + path);
    if (method === 'GET' && path === '/invoices') return { code: 0, invoices: [] };
    if (method === 'GET' && path === '/contacts') {
      return { code: 0, contacts: [{ contact_id: 'c1', email: 'ana@example.com' }] };
    }
    if (method === 'POST' && path === '/invoices') {
      assert.equal(options.json.invoice_number, 'PB-0001');
      assert.equal(options.json.line_items[0].item_id, 'z-aur');
      assert.equal(options.json.line_items[0].quantity, 1);
      assert.equal(options.json.line_items[0].rate, 15);
      assert.equal(options.query.ignore_auto_number_generation, 'true');
      return { code: 0, invoice: { invoice_id: '900', status: 'draft', total: 15, balance: 15, customer_id: 'c1' } };
    }
    if (method === 'POST' && path.indexOf('/status/sent') !== -1) return { code: 0, message: 'success' };
    if (method === 'GET' && path.indexOf('/invoices/') === 0) {
      return { code: 0, invoice: { invoice_id: '900', status: 'sent', total: 15, balance: 15, customer_id: 'c1' } };
    }
    if (method === 'POST' && path === '/customerpayments') {
      payments += 1;
      if (payments === 1) throw new Error('Zoho payment account is missing');
      assert.equal(options.json.invoices[0].invoice_id, '900');
      assert.equal(options.json.amount, 15);
      return { code: 0, payment: { payment_id: 'pay9' } };
    }
    throw new Error('unexpected ' + method + ' ' + path);
  };

  const first = await zoho.postPaidOrder(db, 1, { env: ENV, request });
  assert.equal(first.ok, false);
  assert.match(first.message, /payment was not recorded/i);
  const mid = db.get('SELECT zoho_invoice_id, zoho_payment_id FROM orders WHERE id = 1');
  assert.equal(mid.zoho_invoice_id, '900');
  assert.equal(mid.zoho_payment_id, '');
  assert.equal(calls.filter((call) => call === 'POST /invoices').length, 1);

  const second = await zoho.postPaidOrder(db, 1, { env: ENV, request });
  assert.equal(second.ok, true);
  assert.equal(calls.filter((call) => call === 'POST /invoices').length, 1);
  assert.equal(db.get('SELECT zoho_payment_id, zoho_status FROM orders WHERE id = 1').zoho_payment_id, 'pay9');

  const third = await zoho.postPaidOrder(db, 1, { env: ENV, request });
  assert.equal(third.skipped, 'already_posted');
  assert.equal(calls.filter((call) => call === 'POST /invoices').length, 1);
  assert.equal(calls.filter((call) => call === 'POST /customerpayments').length, 2);
});

test('an order without a Zoho SKU is not invoiced', async () => {
  const db = await memoryDb();
  seedShop(db);
  db.run(
    `INSERT INTO orders (status, stock_applied, items_json, customer_name, customer_email, paid_at, zoho_status)
     VALUES ('paid', 1, ?, 'Ana Moss', 'ana@example.com', '2026-12-14T01:00:00.000Z', '')`,
    ['[{"id":2,"name":"Ember","qty":1,"unit_cents":1500,"line_cents":1500}]']
  );
  let calls = 0;
  const result = await zoho.postPaidOrder(db, 1, {
    env: ENV,
    request: async () => {
      calls += 1;
      return {};
    },
  });
  assert.equal(calls, 0);
  assert.match(result.message, /SKU/);
  assert.equal(db.get('SELECT zoho_invoice_id FROM orders WHERE id = 1').zoho_invoice_id, null);
  assert.equal(db.get('SELECT stock FROM products WHERE id = 2').stock, 3);
});
