const fs = require('fs');
const os = require('os');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { openLocalReplica } = require('./turso-sync');

test('the replica stores a photo and answers local reads', () => {
  const file = path.join(os.tmpdir(), 'petite-replica-' + process.pid + '.sqlite');
  const backend = openLocalReplica(file);
  backend.run('CREATE TABLE media (id INTEGER PRIMARY KEY, mime TEXT, data BLOB)');
  const id = backend.run('INSERT INTO media (mime, data) VALUES (?, ?)', ['image/png', new Uint8Array([1, 2, 3, 4])]).lastInsertRowid;
  const row = backend.query('SELECT mime, data FROM media WHERE id = ?', [id])[0];
  assert.equal(row.mime, 'image/png');
  assert.deepEqual([...Buffer.from(row.data)], [1, 2, 3, 4]);
  const started = process.hrtime.bigint();
  for (let i = 0; i < 200; i += 1) backend.query('SELECT id FROM media WHERE id = ?', [id]);
  const ms = Number(process.hrtime.bigint() - started) / 1e6;
  assert.ok(ms < 500, '200 replica reads took ' + ms.toFixed(1) + 'ms');
  fs.unlinkSync(file);
});
