'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vitour-openrouter-'));
process.env.DATA_DIR = DATA_DIR;
process.env.APP_SECRET = 'vitour-test-app-secret-0123456789abcdef';

let openrouter;
let store;

before(() => {
  store = require('../server/store');
  openrouter = require('../server/openrouter');
  store.updateSecrets({ openrouter: { apiKey: 'sk-or-test-key' } });
});

after(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

const RATE_LIMIT_PAYLOAD = {
  error: {
    message: 'Provider returned error',
    code: 429,
    metadata: {
      raw: 'z-ai/glm-5.3:free is temporarily rate-limited upstream. Please retry shortly.',
      provider_name: 'Decart',
      provider_error_code: 'overloaded',
      retry_after_seconds: 5,
      headers: { 'Retry-After': '5' },
    },
  },
};

test('describeOpenRouterError expands generic provider errors with upstream detail', () => {
  const info = openrouter.describeOpenRouterError(RATE_LIMIT_PAYLOAD, 429, '5');
  assert.equal(info.provider, 'Decart');
  assert.equal(info.code, '429');
  assert.equal(info.retryAfter, 5);
  assert.match(info.message, /OpenRouter provider error \(429\)/);
  assert.match(info.message, /Decart/);
  assert.match(info.message, /temporarily rate-limited upstream/);
});

test('openrouter.chat surfaces the provider explanation instead of only "Provider returned error"', async () => {
  const originalFetch = global.fetch;
  global.fetch = async () => ({
    ok: false,
    status: 429,
    headers: { get: (name) => (String(name).toLowerCase() === 'retry-after' ? '5' : null) },
    text: async () => JSON.stringify(RATE_LIMIT_PAYLOAD),
  });
  try {
    await assert.rejects(
      openrouter.chat({
        model: 'z-ai/glm-5.3:free',
        messages: [{ role: 'user', content: 'Return JSON.' }],
        maxTokens: 32,
      }),
      (err) => {
        assert.equal(err.status, 429);
        assert.equal(err.provider, 'Decart');
        assert.equal(err.retryAfter, 5);
        assert.match(err.message, /rate-limited upstream/);
        assert.equal(err.detail.error.code, 429);
        return true;
      },
    );
  } finally {
    global.fetch = originalFetch;
  }
});
