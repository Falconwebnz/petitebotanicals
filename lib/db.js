const fs = require('fs');
const path = require('path');
const initSqlJs = require('sql.js');
const bcrypt = require('bcryptjs');
const { seed } = require('./seed');
const { openTurso } = require('./turso-sync');

const dbFile = path.join(__dirname, '..', 'data', 'still-room.sqlite');
let sqlDb = null;
let backend = null;
let usingTurso = false;
let revision = 0;

function save() {
  if (usingTurso || !sqlDb) return;
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const bytes = sqlDb.export();
  fs.writeFileSync(dbFile, Buffer.from(bytes));
}

let cacheReads = false;
let readCacheRevision = -1;
let readCache = new Map();

function copyRow(row) {
  return Object.assign({}, row);
}

function cacheableRead(sql) {
  return !/\bdata\b/i.test(sql);
}

function all(sql, params = []) {
  const key = cacheReads && cacheableRead(sql) ? sql + '\0' + JSON.stringify(params) : '';
  if (key) {
    if (readCacheRevision !== revision) {
      readCacheRevision = revision;
      readCache = new Map();
    } else if (readCache.has(key)) {
      return readCache.get(key).map(copyRow);
    }
  }
  const rows = backend.query(sql, params);
  if (key) readCache.set(key, rows);
  return rows.map(copyRow);
}

const BOOT_STAMP = '2026-12-12-load';

function bootStampMatches() {
  const row = get("SELECT value FROM settings WHERE name = 'boot_stamp'");
  return !!(row && row.value === BOOT_STAMP);
}

function markBootStamp() {
  const existing = get("SELECT name FROM settings WHERE name = 'boot_stamp'");
  if (existing) run('UPDATE settings SET value = ? WHERE name = ?', [BOOT_STAMP, 'boot_stamp']);
  else run('INSERT INTO settings (name, value) VALUES (?, ?)', ['boot_stamp', BOOT_STAMP]);
  save();
}

function get(sql, params = []) {
  return all(sql, params)[0] || null;
}

function run(sql, params = []) {
  const result = backend.run(sql, params);
  revision += 1;
  return result.lastInsertRowid ? Number(result.lastInsertRowid) : 0;
}

function attachSqlJs(database) {
  sqlDb = database;
  let lastAffected = 0;
  backend = {
    query(sql, params = []) {
      const stmt = sqlDb.prepare(sql);
      stmt.bind(params);
      const rows = [];
      while (stmt.step()) rows.push(stmt.getAsObject());
      stmt.free();
      return rows;
    },
    run(sql, params = []) {
      if (params.length) sqlDb.run(sql, params);
      else sqlDb.run(sql);
      lastAffected = sqlDb.getRowsModified();
      const idRow = this.query('SELECT last_insert_rowid() AS id')[0];
      return { lastInsertRowid: idRow ? idRow.id : 0, rowsAffected: lastAffected };
    },
    getRowsModified() {
      return lastAffected;
    },
  };
}

function migrate() {
  backend.run(`
    CREATE TABLE categories (
      id INTEGER PRIMARY KEY,
      slug TEXT UNIQUE,
      name TEXT NOT NULL,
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
      is_starter INTEGER DEFAULT 0
    );
    CREATE TABLE settings (
      name TEXT PRIMARY KEY,
      value TEXT
    );
    CREATE TABLE users (
      id INTEGER PRIMARY KEY,
      username TEXT UNIQUE,
      password_hash TEXT
    );
    CREATE TABLE faqs (
      id INTEGER PRIMARY KEY,
      category_id INTEGER NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
  `);
}

function ensureSchema() {
  const hadFaqs = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'faqs'").length > 0;
  backend.run(`
    CREATE TABLE IF NOT EXISTS faqs (
      id INTEGER PRIMARY KEY,
      category_id INTEGER NOT NULL,
      question TEXT NOT NULL,
      answer TEXT NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
  `);
  const cols = all('PRAGMA table_info(faqs)').map((col) => col.name);
  let changed = !hadFaqs;
  const extra = [
    ['product_id', 'INTEGER'],
    ['topic', 'TEXT'],
    ['on_product', 'INTEGER NOT NULL DEFAULT 0'],
    ['reviewed_on', 'TEXT'],
    ['evidence', 'TEXT'],
  ];
  extra.forEach(([name, type]) => {
    if (!cols.includes(name)) {
      backend.run('ALTER TABLE faqs ADD COLUMN ' + name + ' ' + type);
      changed = true;
    }
  });
  if (changed) save();
}

function ensureOrders() {
  const hadOrders = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'orders'").length > 0;
  backend.run(`
    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      fulfilment TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft',
      stripe_session_id TEXT
    );
  `);
  const cols = all('PRAGMA table_info(orders)').map((col) => col.name);
  let changed = !hadOrders;
  const extra = [
    ['items_json', 'TEXT'],
    ['stock_applied', 'INTEGER NOT NULL DEFAULT 0'],
    ['customer_name', "TEXT NOT NULL DEFAULT ''"],
    ['customer_email', "TEXT NOT NULL DEFAULT ''"],
    ['customer_phone', "TEXT NOT NULL DEFAULT ''"],
    ['amount_cents', 'INTEGER NOT NULL DEFAULT 0'],
    ['paid_at', 'TEXT'],
    ['stripe_payment_intent', 'TEXT'],
    ['stripe_customer_id', 'TEXT'],
    ['receipt_token', 'TEXT'],
    ['confirmation_status', "TEXT NOT NULL DEFAULT ''"],
    ['notice_status', "TEXT NOT NULL DEFAULT ''"],
  ];
  extra.forEach(([name, type]) => {
    if (!cols.includes(name)) {
      backend.run('ALTER TABLE orders ADD COLUMN ' + name + ' ' + type);
      changed = true;
    }
  });
  const hadMessages = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'order_messages'").length > 0;
  backend.run(`
    CREATE TABLE IF NOT EXISTS order_messages (
      id INTEGER PRIMARY KEY,
      order_id INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      kind TEXT NOT NULL,
      direction TEXT NOT NULL DEFAULT 'out',
      recipient TEXT NOT NULL DEFAULT '',
      subject TEXT NOT NULL DEFAULT '',
      body TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'held',
      detail TEXT NOT NULL DEFAULT ''
    );
  `);
  if (!hadMessages) changed = true;
  if (changed) save();
}

function ensureMedia() {
  const hadMedia = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'media'").length > 0;
  if (hadMedia) return;
  backend.run(`
    CREATE TABLE IF NOT EXISTS media (
      id INTEGER PRIMARY KEY,
      mime TEXT NOT NULL,
      data BLOB NOT NULL,
      created_at TEXT NOT NULL
    )
  `);
  save();
}

function ensureContactNotes() {
  const had = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'contact_notes'").length > 0;
  if (had) return;
  backend.run(`
    CREATE TABLE IF NOT EXISTS contact_notes (
      id INTEGER PRIMARY KEY,
      created_at TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      topic TEXT NOT NULL,
      message TEXT NOT NULL,
      inbox TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'saved',
      copy_status TEXT NOT NULL DEFAULT '',
      detail TEXT NOT NULL DEFAULT ''
    )
  `);
  save();
}

function ensureTestimonials() {
  const had = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'testimonials'").length > 0;
  if (!had) {
    backend.run(`
      CREATE TABLE testimonials (
        id INTEGER PRIMARY KEY,
        quote TEXT NOT NULL,
        name TEXT NOT NULL,
        detail TEXT,
        products TEXT,
        rating INTEGER NOT NULL DEFAULT 5,
        published INTEGER NOT NULL DEFAULT 0,
        sort_order INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      )
    `);
    save();
  }
  const cols = all('PRAGMA table_info(testimonials)').map((col) => col.name);
  if (!cols.includes('products')) {
    backend.run('ALTER TABLE testimonials ADD COLUMN products TEXT');
    save();
  }
}

function ensureStock() {
  const cols = all('PRAGMA table_info(products)').map((col) => col.name);
  let changed = false;
  if (!cols.includes('stock')) {
    backend.run('ALTER TABLE products ADD COLUMN stock INTEGER NOT NULL DEFAULT 0');
    backend.run('UPDATE products SET stock = 1 WHERE in_stock = 1');
    changed = true;
  }
  const withLaunch = all('PRAGMA table_info(products)').map((col) => col.name);
  if (!withLaunch.includes('launched')) {
    backend.run('ALTER TABLE products ADD COLUMN launched INTEGER NOT NULL DEFAULT 0');
    backend.run('UPDATE products SET launched = 1 WHERE stock > 0');
    changed = true;
  }
  backend.run('UPDATE products SET in_stock = CASE WHEN launched = 1 AND stock > 0 THEN 1 ELSE 0 END');
  if (backend.getRowsModified()) changed = true;
  if (changed) save();
}

function ensureZoho() {
  let changed = false;
  [
    ['products', 'sku', 'TEXT'],
    ['products', 'zoho_item_id', 'TEXT'],
    ['orders', 'zoho_invoice_id', 'TEXT'],
    ['orders', 'zoho_payment_id', 'TEXT'],
    ['orders', 'zoho_status', 'TEXT'],
  ].forEach(([table, name, type]) => {
    const cols = all('PRAGMA table_info(' + table + ')').map((col) => col.name);
    if (!cols.length || cols.includes(name)) return;
    backend.run('ALTER TABLE ' + table + ' ADD COLUMN ' + name + ' ' + type);
    changed = true;
  });
  if (changed) save();
}

function localRows(database, table) {
  const info = database.exec('PRAGMA table_info(' + table + ')');
  if (!info.length) return { columns: [], rows: [] };
  const columns = info[0].values.map((row) => row[1]);
  const selected = database.exec('SELECT ' + columns.map((name) => '"' + name + '"').join(', ') + ' FROM ' + table);
  if (!selected.length) return { columns, rows: [] };
  const rows = selected[0].values.map((values) => {
    const row = {};
    columns.forEach((name, index) => {
      row[name] = values[index];
    });
    return row;
  });
  return { columns, rows };
}

async function importLocalFile() {
  if (!fs.existsSync(dbFile)) return false;
  const SQL = await initSqlJs();
  const local = new SQL.Database(new Uint8Array(fs.readFileSync(dbFile)));
  const tables = ['categories', 'users', 'settings', 'products', 'faqs', 'orders', 'order_messages'];
  tables.forEach((table) => {
    const remoteCols = new Set(all('PRAGMA table_info(' + table + ')').map((col) => col.name));
    if (!remoteCols.size) return;
    const { columns, rows } = localRows(local, table);
    const shared = columns.filter((name) => remoteCols.has(name));
    if (!shared.length || !rows.length) return;
    const sql = 'INSERT INTO ' + table + ' (' + shared.join(', ') + ') VALUES (' + shared.map(() => '?').join(', ') + ')';
    rows.forEach((row) => {
      backend.run(sql, shared.map((name) => row[name]));
    });
  });
  local.close();
  return true;
}

function seedFreshShop() {
  const password = process.env.ADMIN_PASSWORD || 'stillroom-dev';
  const username = process.env.ADMIN_USER || 'admin';
  seed({ run, get, all }, bcrypt.hashSync(password, 10), username);
  save();
}

async function init() {
  const tursoUrl = process.env.TURSO_DATABASE_URL;
  const tursoToken = process.env.TURSO_AUTH_TOKEN;
  if (tursoUrl && tursoToken) {
    usingTurso = true;
    backend = openTurso(tursoUrl, tursoToken);
    const existing = all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'products'");
    if (!existing.length) {
      migrate();
      ensureSchema();
      ensureOrders();
      ensureStock();
      ensureZoho();
      ensureAboutTitles();
      const imported = await importLocalFile();
      if (!imported) seedFreshShop();
    }
  } else {
    console.log('Turso environment variables are not set. Using a local SQLite file.');
    const SQL = await initSqlJs();
    if (fs.existsSync(dbFile)) {
      attachSqlJs(new SQL.Database(new Uint8Array(fs.readFileSync(dbFile))));
    } else {
      attachSqlJs(new SQL.Database());
      migrate();
      seedFreshShop();
    }
  }
  ensureSchema();
  ensureOrders();
  ensureMedia();
  ensureTestimonials();
  ensureContactNotes();
  ensureStock();
  ensureZoho();
  ensureAboutTitles();
  if (!bootStampMatches()) {
    renameMagnesiumBodyMists();
    renameBalmsAndRubs();
    renameBotanicalRoomMists();
    tidyShopIntro();
  }
  cacheReads = true;
  return api;
}

function tidyShopIntro() {
  const row = get("SELECT value FROM settings WHERE name = 'shop_intro'");
  if (!row || row.value == null) return;
  const next = String(row.value)
    .replace(/^Small-batch botanical skincare\s*&\s*fragrance,\s*made in Canterbury\.\s*/i, '')
    .trim();
  if (next === String(row.value).trim()) return;
  run('UPDATE settings SET value = ? WHERE name = ?', [next, 'shop_intro']);
  save();
}

function ensureAboutTitles() {
  const cols = all('PRAGMA table_info(categories)').map((col) => col.name);
  if (!cols.includes('about_title')) backend.run('ALTER TABLE categories ADD COLUMN about_title TEXT');
  const titles = {
    'botanical-perfumes': 'About our Perfumes',
    balms: 'About our Balms & Rubs',
    'mist-sprays': 'About our Magnesium Body Mists',
    'room-mists': 'About our Botanical Room Mists',
  };
  let changed = !cols.includes('about_title');
  Object.keys(titles).forEach((slug) => {
    const row = get('SELECT id, about_title FROM categories WHERE slug = ?', [slug]);
    if (!row || String(row.about_title || '').trim()) return;
    run('UPDATE categories SET about_title = ? WHERE id = ?', [titles[slug], row.id]);
    changed = true;
  });
  if (changed) save();
}

function renameBotanicalRoomMists() {
  const row = get('SELECT id, name, about_title FROM categories WHERE slug = ?', ['room-mists']);
  if (!row) return;
  let changed = false;
  if (row.name === 'Room Mists') {
    run('UPDATE categories SET name = ? WHERE id = ?', ['Botanical Room Mists', row.id]);
    changed = true;
  }
  if (row.about_title === 'About our Room Mists') {
    run('UPDATE categories SET about_title = ? WHERE id = ?', ['About our Botanical Room Mists', row.id]);
    changed = true;
  }
  if (changed) save();
}

function renameBalmsAndRubs() {
  const row = get('SELECT id, name, about_title FROM categories WHERE slug = ?', ['balms']);
  if (!row) return;
  let changed = false;
  if (row.name === 'Balms') {
    run('UPDATE categories SET name = ? WHERE id = ?', ['Balms & Rubs', row.id]);
    changed = true;
  }
  if (row.about_title === 'About our Balms') {
    run('UPDATE categories SET about_title = ? WHERE id = ?', ['About our Balms & Rubs', row.id]);
    changed = true;
  }
  if (changed) save();
}

function renameMagnesiumBodyMists() {
  const pairs = [
    ['Magnesium Body Sprays', 'Magnesium Body Mists'],
    ['magnesium body sprays', 'magnesium body mists'],
    ['Magnesium Body Spray', 'Magnesium Body Mist'],
    ['magnesium body spray', 'magnesium body mist'],
    ['magnesium sprays', 'magnesium mists'],
    ['Magnesium sprays', 'Magnesium mists'],
    ['magnesium spray', 'magnesium mist'],
    ['Magnesium spray', 'Magnesium mist'],
    ['The unscented spray is the magnesium mist', 'The unscented mist is the magnesium mist'],
    ['a cosmetic spray for skin', 'a cosmetic mist for skin'],
    ['Mist Sprays', 'Magnesium Body Mists'],
    ['They are not body sprays.', 'They are not body mists.'],
    ['Opened balms, sprays and perfume oils', 'Opened balms, mists and perfume oils'],
  ];
  const fields = [
    ['categories', 'name', 'id'],
    ['categories', 'intro', 'id'],
    ['products', 'name', 'id'],
    ['products', 'short_description', 'id'],
    ['products', 'long_description', 'id'],
    ['products', 'how_to_use', 'id'],
    ['products', 'notes', 'id'],
    ['products', 'ingredients', 'id'],
    ['products', 'precautions', 'id'],
    ['settings', 'value', 'name'],
    ['faqs', 'question', 'id'],
    ['faqs', 'answer', 'id'],
    ['faqs', 'evidence', 'id'],
  ];
  let changed = false;
  fields.forEach(([table, column, key]) => {
    all('SELECT ' + key + ' AS rowkey, ' + column + ' AS value FROM ' + table).forEach((row) => {
      if (row.value == null) return;
      let next = String(row.value);
      pairs.forEach(([from, to]) => {
        if (next.includes(from)) next = next.split(from).join(to);
      });
      if (next !== String(row.value)) {
        run('UPDATE ' + table + ' SET ' + column + ' = ? WHERE ' + key + ' = ?', [next, row.rowkey]);
        changed = true;
      }
    });
  });
  if (changed) save();
}

const api = {
  all,
  get,
  run,
  save,
  init,
  bootStampMatches,
  markBootStamp,
  revision() {
    return revision;
  },
};

module.exports = api;
