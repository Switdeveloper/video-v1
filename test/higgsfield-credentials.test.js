'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vitour-credentials-'));
process.env.DATA_DIR = DATA_DIR;
process.env.APP_SECRET = 'vitour-test-app-secret-0123456789abcdef';

let store;
let higgsfield;
let server;
let status = 404;
const seen = [];

const KEY_ID = '11111111-1111-1111-1111-111111111111';
const KEY_SECRET = 'a'.repeat(64);

before(async () => {
  server = http.createServer((req, res) => {
    seen.push({ url: req.url, authorization: req.headers.authorization || '' });
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ detail: status === 401 ? 'Invalid credentials' : 'Not found' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.HIGGSFIELD_BASE = `http://127.0.0.1:${server.address().port}`;
  store = require('../server/store');
  higgsfield = require('../server/higgsfield');
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('normalises the combined key-id:secret form in either field', () => {
  for (const input of [
    { keyId: KEY_ID, keySecret: KEY_SECRET },
    { keyId: `${KEY_ID}:${KEY_SECRET}`, keySecret: '' },
    { keyId: '', keySecret: `${KEY_ID}:${KEY_SECRET}` },
    { keyId: KEY_ID, keySecret: `${KEY_ID}:${KEY_SECRET}` },
    { keyId: `${KEY_ID}:${KEY_SECRET}`, keySecret: 'ignored-overwrite' },
  ]) {
    assert.deepEqual(store.normaliseHiggsfield(input), { keyId: KEY_ID, keySecret: KEY_SECRET });
  }
  assert.equal(store.normaliseHiggsfield({ keyId: '', keySecret: KEY_ID }), null);
});

test('saving a pasted combined secret stores the pair separately', async () => {
  store.updateSecrets({ higgsfield: { keyId: KEY_ID, keySecret: `${KEY_ID}:${KEY_SECRET}` } });
  assert.deepEqual(store.loadSecrets().higgsfield, { keyId: KEY_ID, keySecret: KEY_SECRET });

  status = 404;
  seen.length = 0;
  const result = await higgsfield.testCredentials();
  assert.equal(result.ok, true);
  assert.equal(seen[0].authorization, `Key ${KEY_ID}:${KEY_SECRET}`);
});

test('accepts a combined value pasted into the test form', async () => {
  status = 404;
  seen.length = 0;
  const result = await higgsfield.testCredentials({ keyId: '', keySecret: `${KEY_ID}:${KEY_SECRET}` });
  assert.equal(result.ok, true);
  assert.equal(seen[0].authorization, `Key ${KEY_ID}:${KEY_SECRET}`);
});

test('surfaces invalid credentials with an actionable message', async () => {
  status = 401;
  seen.length = 0;
  const result = await higgsfield.testCredentials({ keyId: KEY_ID, keySecret: KEY_SECRET });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'invalid_credentials');
  assert.match(result.message, /key ID and secret/);
});

test('rejects a half-entered key pair before calling the provider', async () => {
  const result = await higgsfield.testCredentials({ keyId: KEY_ID, keySecret: '' });
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'incomplete');
});
