#!/usr/bin/env node
// Converts JPG and PNG files under public/images to WebP sized for how the site shows them.
// Run after adding a new photo: `npm run optimize:images`. Rerunning is safe.
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');

const ROOT = path.join(__dirname, '..', 'public', 'images');

// Link previews (og:image), schema.org and home-screen icons need these formats, so they stay
// beside the WebP copy and are only recompressed.
const KEEP_ORIGINAL = new Set([
  'brand/meadow.jpg',
  'brand/balms-banner.jpg',
  'brand/mist-banner.jpg',
  'brand/logo.png',
  'brand/apple-touch-icon.png',
  'brand/favicon-32.png',
  'brand/favicon-48.png',
]);
const SKIP_WEBP = new Set(['brand/apple-touch-icon.png', 'brand/favicon-32.png', 'brand/favicon-48.png']);

// Longest edge, in pixels, for files larger than the site ever draws them.
const MAX_EDGE = {
  'marks/': 480,
  'mockups/': 1080,
  'brand/': 1920,
};

function maxEdgeFor(rel) {
  const key = Object.keys(MAX_EDGE).find((prefix) => rel.startsWith(prefix));
  return key ? MAX_EDGE[key] : 1920;
}

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

async function toWebp(file, rel) {
  const meta = await sharp(file).metadata();
  const edge = maxEdgeFor(rel);
  if (/\.webp$/i.test(file) && Math.max(meta.width, meta.height) <= edge) return null;
  const out = file.replace(/\.(jpe?g|png|webp)$/i, '.webp');
  const before = fs.statSync(file).size;
  const encode = (quality) => sharp(file)
    .rotate()
    .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
    .webp(meta.hasAlpha ? { quality, alphaQuality: 90, effort: 6 } : { quality, effort: 6, smartSubsample: true })
    .toBuffer();
  // Grainy photos can come out larger than a well-made JPG, so step down until WebP is a clear win.
  let quality = meta.hasAlpha ? 88 : 78;
  let buffer = await encode(quality);
  while (buffer.length > before * 0.8 && quality > 62) {
    quality -= 4;
    buffer = await encode(quality);
  }
  if (path.extname(file).toLowerCase() === '.webp' && buffer.length >= before) return null;
  if (out !== file && fs.existsSync(out) && fs.statSync(out).size <= buffer.length) {
    return { out, before, after: fs.statSync(out).size };
  }
  fs.writeFileSync(out, buffer);
  return { out, before, after: buffer.length };
}

async function recompress(file) {
  const before = fs.statSync(file).size;
  const ext = path.extname(file).toLowerCase();
  const meta = await sharp(file).metadata();
  // A palette PNG has been through here already; quantising it again only loses colour.
  if (ext === '.png' && (meta.isPalette || meta.paletteBitDepth)) return { before, after: before };
  const buffer = ext === '.png'
    ? await sharp(file).png({ palette: true, quality: 90, effort: 10, compressionLevel: 9 }).toBuffer()
    : await sharp(file).jpeg({ quality: 78, mozjpeg: true, progressive: true }).toBuffer();
  if (buffer.length >= before * 0.9) return { before, after: before };
  fs.writeFileSync(file, buffer);
  return { before, after: buffer.length };
}

function hasSource(webpFile) {
  return ['.jpg', '.jpeg', '.png'].some((ext) => fs.existsSync(webpFile.replace(/\.webp$/i, ext)));
}

async function main() {
  let saved = 0;
  for (const file of walk(ROOT).sort()) {
    const rel = path.relative(ROOT, file).split(path.sep).join('/');
    if (!/\.(jpe?g|png|webp)$/i.test(rel)) continue;
    const isWebp = /\.webp$/i.test(rel);
    if (isWebp && hasSource(file)) continue;
    // A kept original that already has its WebP was handled on an earlier run.
    if (!isWebp && KEEP_ORIGINAL.has(rel) && fs.existsSync(file.replace(/\.(jpe?g|png)$/i, '.webp'))) continue;
    if (!SKIP_WEBP.has(rel)) {
      const result = await toWebp(file, rel);
      if (result) {
        saved += result.before - result.after;
        console.log(`${rel} -> ${path.relative(ROOT, result.out)}  ${result.before} -> ${result.after}`);
      }
    }
    if (isWebp) continue;
    if (KEEP_ORIGINAL.has(rel)) {
      const result = await recompress(file);
      console.log(`${rel} kept  ${result.before} -> ${result.after}`);
    } else {
      fs.unlinkSync(file);
    }
  }
  console.log(`WebP copies are ${Math.round(saved / 1024)} KB smaller than the files they replace.`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
