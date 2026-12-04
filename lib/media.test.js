const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const sharp = require('sharp');
const { optimizeImage, optimizingUpload, createMediaStore } = require('./media');

function photo(width, height) {
  return sharp({
    create: { width, height, channels: 3, background: { r: 40, g: 90, b: 60 } },
  })
    .composite([{
      input: Buffer.from(`<svg width="${width}" height="${height}"><circle cx="${width / 2}" cy="${height / 2}" r="${Math.min(width, height) / 3}" fill="#e8c27a"/></svg>`),
    }])
    .png()
    .toBuffer();
}

test('a large PNG becomes a WebP no wider than 1600 px', async () => {
  const input = await photo(2400, 1800);
  const out = await optimizeImage(input, 'image/png');
  assert.equal(out.mime, 'image/webp');
  assert.ok(out.data.length < input.length);
  const meta = await sharp(out.data).metadata();
  assert.equal(meta.format, 'webp');
  assert.equal(meta.width, 1600);
  assert.equal(meta.height, 1200);
});

test('a small WebP is left alone rather than encoded twice', async () => {
  const input = await sharp(await photo(600, 400)).webp({ quality: 80 }).toBuffer();
  const out = await optimizeImage(input, 'image/webp');
  assert.equal(out.mime, 'image/webp');
  assert.equal(out.data, input);
});

test('GIFs and unreadable files keep their bytes', async () => {
  const gif = Buffer.from('GIF89a-not-really');
  assert.deepEqual(await optimizeImage(gif, 'image/gif'), { mime: 'image/gif', data: gif });
  const junk = Buffer.from('not an image at all');
  assert.deepEqual(await optimizeImage(junk, 'image/jpeg'), { mime: 'image/jpeg', data: junk });
});

test('uploads are converted before the route sees them', async () => {
  const input = await photo(2000, 2000);
  const fakeMulter = {
    single: () => (req, res, next) => {
      req.file = { buffer: input, mimetype: 'image/png', size: input.length };
      next();
    },
    fields: () => (req, res, next) => {
      req.files = { hero_image: [{ buffer: input, mimetype: 'image/png', size: input.length }] };
      next();
    },
  };
  const upload = optimizingUpload(fakeMulter);

  const single = {};
  await new Promise((resolve, reject) => upload.single('image')(single, {}, (err) => (err ? reject(err) : resolve())));
  assert.equal(single.file.mimetype, 'image/webp');
  assert.equal(single.file.size, single.file.buffer.length);
  assert.ok(single.file.size < input.length);

  const fields = {};
  await new Promise((resolve, reject) => upload.fields([])(fields, {}, (err) => (err ? reject(err) : resolve())));
  assert.equal(fields.files.hero_image[0].mimetype, 'image/webp');
});

test('upload errors pass straight through', async () => {
  const upload = optimizingUpload({ single: () => (req, res, next) => next(new Error('too big')) });
  const err = await new Promise((resolve) => upload.single('image')({}, {}, resolve));
  assert.equal(err.message, 'too big');
});

test('the media store reads the database once and then serves from memory or disk', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-cache-'));
  const input = await photo(1800, 1200);
  let loads = 0;
  const load = (id) => {
    loads += 1;
    return id === 7 ? { mime: 'image/png', data: new Uint8Array(input) } : null;
  };
  const store = createMediaStore({ dir, load });

  const [first, same] = await Promise.all([store.get(7), store.get(7)]);
  assert.equal(loads, 1);
  assert.equal(first, same);
  assert.equal(first.mime, 'image/webp');
  assert.equal(first.etag, store.etagFor(7));
  await store.get(7);
  assert.equal(loads, 1);

  const fresh = createMediaStore({ dir, load });
  const fromDisk = await fresh.get(7);
  assert.equal(loads, 1);
  assert.deepEqual(fromDisk.data, first.data);

  assert.equal(await store.get(8), null);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the memory cache drops the oldest images past its limit', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-cache-'));
  const small = await sharp(await photo(200, 200)).webp().toBuffer();
  let loads = 0;
  const store = createMediaStore({
    dir,
    memoryLimit: small.length * 2,
    load: () => {
      loads += 1;
      return { mime: 'image/webp', data: small };
    },
  });
  await store.get(1);
  await store.get(2);
  await store.get(3);
  fs.rmSync(dir, { recursive: true, force: true });
  await store.get(1);
  assert.equal(loads, 4);
  await store.get(3);
  assert.equal(loads, 4);
});
