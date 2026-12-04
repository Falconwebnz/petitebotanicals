const fs = require('fs');
const path = require('path');

let sharp = null;
try {
  sharp = require('sharp');
} catch (err) {
  console.warn('sharp is not installed. Images are stored and served as uploaded.');
}

const MAX_EDGE = 1600;
// Bump when the encoding below changes so cached copies are rebuilt.
const CACHE_VERSION = 'v1';
const EXT = { 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif' };
const MIME = Object.fromEntries(Object.entries(EXT).map(([mime, ext]) => [ext, mime]));

async function optimizeImage(buffer, mime) {
  const original = { mime, data: buffer };
  if (!sharp || !buffer || !buffer.length || mime === 'image/gif') return original;
  try {
    const meta = await sharp(buffer, { failOn: 'none' }).metadata();
    if ((meta.pages || 1) > 1) return original;
    const oversized = Math.max(meta.width || 0, meta.height || 0) > MAX_EDGE;
    const data = await sharp(buffer, { failOn: 'none' })
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .webp(meta.hasAlpha ? { quality: 86, alphaQuality: 90, effort: 5 } : { quality: 80, effort: 5, smartSubsample: true })
      .toBuffer();
    // Re-encoding a WebP loses a little detail each time, so it has to pay for itself.
    const worthIt = mime === 'image/webp' ? buffer.length * 0.8 : buffer.length;
    if (data.length >= worthIt && !oversized) return original;
    return { mime: 'image/webp', data };
  } catch (err) {
    return original;
  }
}

function filesOf(req) {
  if (req.file) return [req.file];
  if (Array.isArray(req.files)) return req.files;
  if (req.files) return [].concat(...Object.values(req.files));
  return [];
}

// Wraps a multer instance so every uploaded image is shrunk to WebP before a route stores it.
function optimizingUpload(uploader) {
  const wrap = (middleware) => (req, res, done) => {
    middleware(req, res, (err) => {
      if (err) return done(err);
      Promise.all(filesOf(req).map(async (file) => {
        const next = await optimizeImage(file.buffer, file.mimetype);
        file.buffer = Buffer.from(next.data);
        file.mimetype = next.mime;
        file.size = file.buffer.length;
      })).then(() => done(), () => done());
    });
  };
  return {
    single: (name) => wrap(uploader.single(name)),
    fields: (spec) => wrap(uploader.fields(spec)),
  };
}

// Media rows are never edited, so an id always means the same picture and can be cached for good.
function createMediaStore({ load, dir, memoryLimit = 48 * 1024 * 1024 }) {
  const folder = path.join(dir, CACHE_VERSION);
  const memory = new Map();
  const pending = new Map();
  let memoryBytes = 0;

  function remember(id, item) {
    if (memory.has(id)) return;
    memory.set(id, item);
    memoryBytes += item.data.length;
    for (const [key, old] of memory) {
      if (memoryBytes <= memoryLimit) break;
      memory.delete(key);
      memoryBytes -= old.data.length;
    }
  }

  function fromDisk(id) {
    for (const ext of Object.keys(MIME)) {
      const file = path.join(folder, id + '.' + ext);
      try {
        return { mime: MIME[ext], data: fs.readFileSync(file) };
      } catch (err) {
        if (err.code !== 'ENOENT') return null;
      }
    }
    return null;
  }

  function toDisk(id, item) {
    const ext = EXT[item.mime];
    if (!ext) return;
    try {
      fs.mkdirSync(folder, { recursive: true });
      const file = path.join(folder, id + '.' + ext);
      fs.writeFileSync(file + '.tmp', item.data);
      fs.renameSync(file + '.tmp', file);
    } catch (err) {
      // The cache is only a shortcut; the database still has the image.
    }
  }

  function etagFor(id) {
    return '"m' + id + '-' + CACHE_VERSION + '"';
  }

  async function build(id) {
    const cached = fromDisk(id);
    if (cached) return cached;
    const row = load(id);
    if (!row || row.data == null) return null;
    const item = await optimizeImage(Buffer.from(row.data), row.mime || 'application/octet-stream');
    item.data = Buffer.from(item.data);
    toDisk(id, item);
    return item;
  }

  function get(id) {
    if (memory.has(id)) {
      const item = memory.get(id);
      memory.delete(id);
      memory.set(id, item);
      return Promise.resolve(item);
    }
    if (pending.has(id)) return pending.get(id);
    const job = build(id)
      .then((item) => {
        if (item) remember(id, Object.assign(item, { etag: etagFor(id) }));
        return item;
      })
      .finally(() => pending.delete(id));
    pending.set(id, job);
    return job;
  }

  return { get, etagFor };
}

module.exports = { optimizeImage, optimizingUpload, createMediaStore };
