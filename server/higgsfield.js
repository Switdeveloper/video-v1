'use strict';

const store = require('./store');

const BASE = (process.env.HIGGSFIELD_BASE || 'https://api.higgsfield.ai').replace(/\/+$/, '');
const TERMINAL = store.TERMINAL;

class ProviderError extends Error {
  constructor(message, status = 502, detail = null) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.detail = detail;
  }
}

function credentials() {
  const hf = store.loadSecrets().higgsfield || {};
  if (!hf.keyId || !hf.keySecret) return null;
  return hf;
}

function isConfigured() {
  return Boolean(credentials());
}

function authHeader(creds) {
  return `Key ${creds.keyId}:${creds.keySecret}`;
}

function assertEndpoint(endpoint) {
  if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(String(endpoint || ''))) {
    throw new ProviderError('Invalid model endpoint', 400);
  }
  return endpoint.replace(/^\/+/, '');
}

function assertHiggsfieldUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ProviderError('Invalid provider URL', 400);
  }
  if (url.protocol !== 'https:' || !(url.hostname === 'higgsfield.ai' || url.hostname.endsWith('.higgsfield.ai'))) {
    throw new ProviderError('Refusing to call a non-Higgsfield URL', 400);
  }
  return url.toString();
}

async function readBody(res) {
  const text = await res.text();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 2000) };
  }
}

async function httpJson(url, options = {}) {
  const { method = 'GET', body, headers = {}, timeout = 60000, auth = true } = options;
  const creds = credentials();
  if (auth && !creds) throw new ProviderError('Higgsfield API key is not configured', 401);

  const finalHeaders = { Accept: 'application/json', ...headers };
  if (auth) finalHeaders.Authorization = authHeader(creds);
  if (body !== undefined) finalHeaders['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(url, {
      method,
      headers: finalHeaders,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new ProviderError(`Higgsfield request failed: ${err.message}`, 502);
  }

  const payload = await readBody(res);
  if (!res.ok) {
    const message =
      payload?.detail || payload?.error?.message || payload?.message || `Higgsfield returned HTTP ${res.status}`;
    throw new ProviderError(String(message), res.status, payload);
  }
  return payload;
}

async function submit(endpoint, payload, { timeout = 60000 } = {}) {
  const path = assertEndpoint(endpoint);
  return httpJson(`${BASE}/${path}`, { method: 'POST', body: payload, timeout });
}

async function status(statusUrl) {
  return httpJson(assertHiggsfieldUrl(statusUrl), { timeout: 30000 });
}

async function cancel(cancelUrl) {
  return httpJson(assertHiggsfieldUrl(cancelUrl), { method: 'POST', timeout: 30000 });
}

async function upload(buffer, contentType) {
  const creds = credentials();
  if (!creds) throw new ProviderError('Higgsfield API key is not configured', 401);

  const upload = await httpJson(`${BASE}/files/generate-upload-url`, {
    method: 'POST',
    body: { content_type: contentType },
    timeout: 30000,
  });
  if (!upload?.upload_url || !upload?.public_url) {
    throw new ProviderError('Higgsfield did not return an upload URL', 502, upload);
  }

  let putRes;
  try {
    const headers = { ...(upload.upload_headers || {}), 'Content-Type': upload.content_type || contentType };
    putRes = await fetch(upload.upload_url, {
      method: 'PUT',
      headers,
      body: buffer,
      signal: AbortSignal.timeout(120000),
    });
  } catch (err) {
    throw new ProviderError(`Upload to storage failed: ${err.message}`, 502);
  }
  if (!putRes.ok) {
    throw new ProviderError(`Upload to storage failed (HTTP ${putRes.status})`, 502);
  }
  return upload.public_url;
}

async function testCredentials(overrides = {}) {
  const keyId = typeof overrides.keyId === 'string' ? overrides.keyId.trim() : '';
  const keySecret = typeof overrides.keySecret === 'string' ? overrides.keySecret.trim() : '';
  let creds = null;
  if (keyId || keySecret) {
    // Accept the combined "key-id:secret" value pasted into either field.
    creds = store.normaliseHiggsfield({ keyId, keySecret });
    if (!creds) {
      return {
        ok: false,
        reason: 'incomplete',
        message: 'Provide both the key ID and key secret, or paste the combined key-id:secret value',
      };
    }
  } else {
    creds = credentials();
  }
  if (!creds) return { ok: false, reason: 'not_configured' };
  try {
    const res = await fetch(`${BASE}/requests/00000000-0000-0000-0000-000000000000/status`, {
      headers: { Accept: 'application/json', Authorization: authHeader(creds) },
      signal: AbortSignal.timeout(15000),
    });
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        reason: 'invalid_credentials',
        status: res.status,
        message:
          'Higgsfield rejected the key pair. Check that the key ID and secret belong to the same key, or paste the combined key-id:secret value.',
      };
    }
    return { ok: true, status: res.status };
  } catch (err) {
    return { ok: false, reason: 'network', message: err.message };
  }
}

function isTerminalStatus(status) {
  return TERMINAL.has(status);
}

module.exports = {
  BASE,
  ProviderError,
  credentials,
  isConfigured,
  submit,
  status,
  cancel,
  upload,
  testCredentials,
  isTerminalStatus,
};
