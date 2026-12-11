const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const IMAGES_DIR = path.join(PUBLIC_DIR, 'images');
const CACHE_DIR = path.join(__dirname, '..', 'data', 'image-cache');

const WIDTHS = [240, 320, 480, 640, 960, 1280, 1600];

const SIZES = {
  card: '(min-width: 1200px) 230px, (min-width: 992px) 330px, (min-width: 700px) 46vw, 92vw',
  figure: '(min-width: 992px) 640px, calc(100vw - 4.5rem)',
};

function allowedWidth(value) {
  const width = Number(value);
  return WIDTHS.includes(width) ? width : 0;
}

function publicImagePath(rel) {
  const cleaned = String(rel || '').replace(/^\/+/, '');
  if (!cleaned || cleaned.includes('\0') || cleaned.includes('..')) return '';
  const resolved = path.resolve(PUBLIC_DIR, cleaned);
  if (resolved !== IMAGES_DIR && !resolved.startsWith(IMAGES_DIR + path.sep)) return '';
  return resolved;
}

function staticVersion(src) {
  const file = publicImagePath(src);
  if (!file) return '';
  try {
    return String(Math.round(fs.statSync(file).mtimeMs));
  } catch (err) {
    return '';
  }
}

function variantUrl(src, width) {
  if (src.startsWith('/media/')) {
    const id = src.slice('/media/'.length).split(/[?#]/)[0];
    return '/media/' + id + '?w=' + width;
  }
  const version = staticVersion(src);
  return '/img/' + width + src + (version ? '?v=' + version : '');
}

function imageAttrs(src, kind) {
  const value = String(src || '');
  if (!value) return null;
  if (!value.startsWith('/images/') && !value.startsWith('/media/')) {
    return { src: value, srcset: '', sizes: '' };
  }
  return {
    src: variantUrl(value, 640),
    srcset: WIDTHS.map((width) => variantUrl(value, width) + ' ' + width + 'w').join(', '),
    sizes: SIZES[kind] || SIZES.card,
  };
}

function cacheFile(parts) {
  const name = crypto.createHash('sha1').update(parts.join('\0')).digest('hex') + '.webp';
  return path.join(CACHE_DIR, name);
}

async function resizeWebp(input, width) {
  return sharp(input, { failOn: 'none', animated: false })
    .rotate()
    .resize({ width, height: width, fit: 'inside', withoutEnlargement: true })
    .webp({ quality: 72, effort: 4 })
    .toBuffer();
}

function readCache(parts) {
  try {
    return fs.readFileSync(cacheFile(parts));
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    return null;
  }
}

function writeCache(parts, buffer) {
  const dest = cacheFile(parts);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const tmp = dest + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
  fs.writeFileSync(tmp, buffer);
  fs.renameSync(tmp, dest);
  return buffer;
}

async function cachedResize(parts, loadInput) {
  const cached = readCache(parts);
  if (cached) return cached;
  const width = Number(parts[0]);
  const output = await resizeWebp(await loadInput(), Number.isFinite(width) && width > 0 ? width : 640);
  return writeCache(parts, output);
}

function sendWebp(res, buffer, immutable) {
  const cache = immutable ? 'public, max-age=31536000, immutable' : 'public, max-age=604800';
  res.removeHeader('Pragma');
  res.set('Cache-Control', cache);
  res.set('X-LiteSpeed-Cache-Control', cache);
  res.set('X-Content-Type-Options', 'nosniff');
  res.type('image/webp').send(buffer);
}

module.exports = {
  WIDTHS,
  allowedWidth,
  imageAttrs,
  publicImagePath,
  cachedResize,
  readCache,
  writeCache,
  sendWebp,
};
