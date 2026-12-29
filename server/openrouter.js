'use strict';

const store = require('./store');

const BASE = (process.env.OPENROUTER_BASE || 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
const SITE_URL = process.env.PUBLIC_URL || 'http://localhost:8787';
const SITE_NAME = 'VITOUR';

class LlmError extends Error {
  constructor(message, status = 502, detail = null) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.detail = detail;
  }
}

function credentials() {
  const or = store.loadSecrets().openrouter || {};
  if (!or.apiKey) return null;
  return or;
}

function isConfigured() {
  return Boolean(credentials());
}

// OpenRouter wraps upstream provider failures (rate limits, overloads,
// outages) in a generic "Provider returned error" message. Pull the
// provider's own explanation out of the payload so the UI can tell the user
// what actually happened and which model/provider failed.
function describeOpenRouterError(payload, status, retryAfterHeader = null) {
  const err =
    payload && typeof payload === 'object' && payload.error && typeof payload.error === 'object'
      ? payload.error
      : {};
  const metadata =
    err.metadata && typeof err.metadata === 'object' ? err.metadata : {};
  const provider = String(metadata.provider_name || metadata.provider || '').trim();
  const raw = String(metadata.raw || metadata.provider_message || '').trim();
  const code = err.code != null ? String(err.code) : '';
  const base =
    String(err.message || payload?.message || '').trim() ||
    `OpenRouter returned HTTP ${status}`;
  let message = base;
  if (/^provider returned error$/i.test(base)) {
    const detail = [provider, raw].filter(Boolean).join(': ');
    message = `OpenRouter provider error${code ? ` (${code})` : ''}${detail ? ` — ${detail}` : ''}`;
  } else if (provider || raw) {
    const suffix = [provider, raw].filter(Boolean).join(': ');
    if (suffix && !base.toLowerCase().includes(suffix.toLowerCase())) {
      message = `${base} — ${suffix}`;
    }
  }
  const numericRetry = Number(metadata.retry_after_seconds ?? metadata.retry_after ?? retryAfterHeader);
  const retryAfter =
    Number.isFinite(numericRetry) && numericRetry > 0 ? numericRetry : null;
  return {
    message: message.replace(/\s+/g, ' ').trim().slice(0, 800),
    provider: provider || null,
    code: code || null,
    retryAfter,
  };
}

async function httpJson(path, options = {}) {
  const { method = 'GET', body, timeout = 120000, auth = true, apiKey = '' } = options;
  const creds = credentials();
  if (auth && !apiKey && !creds) throw new LlmError('OpenRouter API key is not configured', 401);

  const headers = {
    Accept: 'application/json',
    'HTTP-Referer': SITE_URL,
    'X-Title': SITE_NAME,
  };
  if (auth) headers.Authorization = `Bearer ${apiKey || creds.apiKey}`;
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new LlmError(`OpenRouter request failed: ${err.message}`, 502);
  }

  const text = await res.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text.slice(0, 2000) };
  }

  if (!res.ok) {
    const info = describeOpenRouterError(
      payload,
      res.status,
      res.headers?.get?.('retry-after') ?? null
    );
    const error = new LlmError(info.message, res.status, payload);
    error.provider = info.provider;
    error.retryAfter = info.retryAfter;
    throw error;
  }
  return payload;
}

async function chat({ model, messages, temperature = 0.7, maxTokens = 4096, jsonMode = true }) {
  if (!model) throw new LlmError('No script model configured', 400);
  const body = {
    model,
    messages,
    temperature,
    max_tokens: maxTokens,
  };
  if (jsonMode) body.response_format = { type: 'json_object' };

  const payload = await httpJson('/chat/completions', { method: 'POST', body, timeout: 180000 });
  const content = payload?.choices?.[0]?.message?.content;
  if (!content) throw new LlmError('OpenRouter returned an empty completion', 502, payload);

  return {
    content,
    model: payload.model || model,
    usage: payload.usage || null,
    id: payload.id || null,
  };
}

function parseJsonLoose(text) {
  const raw = String(text || '').trim();
  try {
    return JSON.parse(raw);
  } catch {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start >= 0 && end > start) {
      return JSON.parse(raw.slice(start, end + 1));
    }
    throw new LlmError('Model did not return valid JSON', 502, { raw: raw.slice(0, 2000) });
  }
}

async function testKey(apiKey) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key && !credentials()) return { ok: false, reason: 'not_configured' };
  try {
    const payload = await httpJson('/key', { timeout: 20000, apiKey: key });
    return { ok: true, label: payload?.data?.label || 'key', usage: payload?.data?.usage ?? null };
  } catch (err) {
    return { ok: false, reason: err.status === 401 ? 'invalid_key' : 'error', message: err.message };
  }
}

async function listModels() {
  const payload = await httpJson('/models', { timeout: 30000, auth: false });
  return (payload?.data || []).map((m) => ({
    id: m.id,
    name: m.name,
    context: m.context_length,
    promptPrice: m.pricing?.prompt,
    completionPrice: m.pricing?.completion,
    inputModalities: m.architecture?.input_modalities || [],
    outputModalities: m.architecture?.output_modalities || [],
  }));
}

module.exports = {
  BASE,
  LlmError,
  credentials,
  isConfigured,
  chat,
  describeOpenRouterError,
  parseJsonLoose,
  testKey,
  listModels,
};
