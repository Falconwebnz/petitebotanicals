const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { imageAttrs, allowedWidth, publicImagePath, cachedResize, readCache } = require('./images');

test('product card srcset offers a 240px candidate and keeps the full file out of the set', () => {
  const attrs = imageAttrs('/images/mockups/magnesium-sweet-orange-cucumber.png', 'card');
  assert.match(attrs.sizes, /230px/);
  assert.match(attrs.src, /^\/img\/640\/images\/mockups\/magnesium-sweet-orange-cucumber\.png\?v=\d+$/);
  assert.match(attrs.srcset, /\/img\/240\/images\/mockups\/magnesium-sweet-orange-cucumber\.png\?v=\d+ 240w/);
  assert.match(attrs.srcset, / 1600w/);
  assert.doesNotMatch(attrs.srcset, / 2139w/);
});

test('stored photos use a width query on the media url', () => {
  const attrs = imageAttrs('/media/8', 'card');
  assert.equal(attrs.src, '/media/8?w=640');
  assert.match(attrs.srcset, /\/media\/8\?w=240 240w/);
  assert.match(attrs.srcset, /\/media\/8\?w=480 480w/);
});

test('unknown addresses stay a single src', () => {
  assert.deepEqual(imageAttrs('https://example.com/a.jpg', 'card'), {
    src: 'https://example.com/a.jpg',
    srcset: '',
    sizes: '',
  });
  assert.equal(imageAttrs('', 'card'), null);
});

test('width and path checks reject sizes and paths outside the image folder', () => {
  assert.equal(allowedWidth('240'), 240);
  assert.equal(allowedWidth('241'), 0);
  assert.equal(allowedWidth('20'), 0);
  assert.ok(publicImagePath('images/mockups/magnesium-sweet-orange-cucumber.png'));
  assert.equal(publicImagePath('images/../server.js'), '');
  assert.equal(publicImagePath('vendor/css/theme.css'), '');
});

test('a 240px copy of the sweet orange photo is a small webp', async () => {
  const file = path.join(__dirname, '..', 'public/images/mockups/magnesium-sweet-orange-cucumber.png');
  const original = fs.statSync(file).size;
  const output = await cachedResize(
    ['240', file, String(fs.statSync(file).mtimeMs), String(original), 'test'],
    () => fs.promises.readFile(file)
  );
  const meta = await sharp(output).metadata();
  assert.equal(meta.format, 'webp');
  assert.ok(meta.width <= 240);
  assert.ok(meta.height <= 240);
  assert.ok(output.length < 40 * 1024, 'resized file is ' + output.length + ' bytes');
  assert.ok(output.length < original / 10);
});

test('a cached resize does not read the source again', async () => {
  const file = path.join(__dirname, '..', 'public/images/mockups/magnesium-sweet-orange-cucumber.png');
  const parts = ['240', 'cache-hit', 'once'];
  let calls = 0;
  const first = await cachedResize(parts, async () => {
    calls += 1;
    return fs.promises.readFile(file);
  });
  const second = await cachedResize(parts, async () => {
    calls += 1;
    throw new Error('source should stay on disk');
  });
  assert.equal(calls, 1);
  assert.deepEqual(second, first);
  assert.ok(readCache(parts));
});
