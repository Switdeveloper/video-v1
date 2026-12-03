'use strict';

const store = require('./store');

const BASE = (process.env.ELEVENLABS_BASE || 'https://api.elevenlabs.io').replace(/\/+$/, '');
const SAMPLE_RATE = 24000;
const BYTES_PER_SAMPLE = 2; // signed 16-bit little-endian mono PCM
const MIN_SECONDS = 2;
const MAX_SECONDS = 30;
const MAX_TEXT = 1200;
const MAX_CLONE_BYTES = 25 * 1024 * 1024;

const DEFAULT_VOICE_ID = '21m00Tcm4TlvDq8ikWAM'; // ElevenLabs "Rachel"
const DEFAULT_MODEL_ID = 'eleven_multilingual_v2';

class VoiceError extends Error {
  constructor(message, status = 502, detail = null) {
    super(message);
    this.name = 'VoiceError';
    this.status = status;
    this.detail = detail;
  }
}

function credentials() {
  const el = store.loadSecrets().elevenlabs || {};
  if (!el.apiKey) return null;
  return el;
}

function isConfigured() {
  return Boolean(credentials());
}

function clamp01(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(1, Math.max(0, number));
}

function settings(overrides = {}) {
  const models = store.getModels().voice || {};
  return {
    modelId: String(overrides.modelId || models.model || DEFAULT_MODEL_ID).slice(0, 100),
    voiceId: String(overrides.voiceId || models.voiceId || DEFAULT_VOICE_ID).trim(),
    stability: clamp01(overrides.stability ?? models.stability, 0.5),
    similarityBoost: clamp01(overrides.similarityBoost ?? models.similarityBoost, 0.75),
    style: clamp01(overrides.style ?? models.style, 0),
    speakerBoost: Boolean(overrides.speakerBoost ?? models.speakerBoost ?? true),
  };
}

function assertVoiceId(voiceId) {
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(String(voiceId || ''))) {
    throw new VoiceError('A valid ElevenLabs voice ID is required', 400);
  }
  return voiceId;
}

async function http(path, options = {}) {
  const { method = 'GET', body, form, timeout = 60000, raw = false, apiKey = '' } = options;
  const creds = credentials();
  if (!apiKey && !creds) throw new VoiceError('ElevenLabs API key is not configured', 401);

  const headers = { Accept: raw ? 'audio/pcm' : 'application/json', 'xi-api-key': apiKey || creds.apiKey };
  if (body !== undefined) headers['Content-Type'] = 'application/json';

  let res;
  try {
    res = await fetch(`${BASE}${path}`, {
      method,
      headers,
      // FormData sets its own multipart boundary — never add Content-Type here.
      body: form !== undefined ? form : body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (err) {
    throw new VoiceError(`ElevenLabs request failed: ${err.message}`, 502);
  }

  if (raw) {
    if (!res.ok) throw await errorFromResponse(res);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (!buffer.length) throw new VoiceError('ElevenLabs returned empty audio', 502);
    return buffer;
  }

  const text = await res.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text.slice(0, 2000) };
  }
  if (!res.ok) {
    const detail = payload?.detail;
    const message =
      (typeof detail === 'string' && detail) ||
      detail?.message ||
      payload?.error?.message ||
      payload?.message ||
      `ElevenLabs returned HTTP ${res.status}`;
    throw new VoiceError(String(message), res.status, payload);
  }
  return payload;
}

async function errorFromResponse(res) {
  const text = await res.text();
  let payload = null;
  try {
    payload = text ? JSON.parse(text) : null;
  } catch {
    payload = { raw: text.slice(0, 2000) };
  }
  const detail = payload?.detail;
  const message =
    (typeof detail === 'string' && detail) ||
    detail?.message ||
    payload?.message ||
    `ElevenLabs returned HTTP ${res.status}`;
  return new VoiceError(String(message), res.status, payload);
}

async function synthesize({ text, voiceId, modelId, stability, similarityBoost, style, speakerBoost }) {
  const value = String(text || '').replace(/\s+/g, ' ').trim();
  if (!value) throw new VoiceError('Narration text is required', 400);
  if (value.length > MAX_TEXT) {
    throw new VoiceError(`Narration is too long for one voice clip (${MAX_TEXT} characters max)`, 400);
  }

  const voice = settings({ voiceId, modelId, stability, similarityBoost, style, speakerBoost });
  assertVoiceId(voice.voiceId);

  const pcm = await http(
    `/v1/text-to-speech/${encodeURIComponent(voice.voiceId)}?output_format=pcm_${SAMPLE_RATE}`,
    {
      method: 'POST',
      raw: true,
      timeout: 120000,
      body: {
        text: value,
        model_id: voice.modelId,
        voice_settings: {
          stability: voice.stability,
          similarity_boost: voice.similarityBoost,
          style: voice.style,
          use_speaker_boost: voice.speakerBoost,
        },
      },
    }
  );

  return {
    pcm: normalizePcm(pcm),
    voiceId: voice.voiceId,
    modelId: voice.modelId,
  };
}

function normalizePcm(input) {
  let pcm = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (pcm.length % 2) pcm = pcm.subarray(0, pcm.length - 1);

  const maxBytes = MAX_SECONDS * SAMPLE_RATE * BYTES_PER_SAMPLE;
  if (pcm.length > maxBytes) pcm = pcm.subarray(0, maxBytes);

  const minBytes = MIN_SECONDS * SAMPLE_RATE * BYTES_PER_SAMPLE;
  if (pcm.length < minBytes) {
    const padded = Buffer.alloc(minBytes);
    pcm.copy(padded);
    pcm = padded;
  }
  return pcm;
}

function pcmDuration(pcm) {
  return pcm.length / BYTES_PER_SAMPLE / SAMPLE_RATE;
}

// Wrap raw 16-bit mono PCM in a WAV container so Seedance and browsers agree.
function pcmToWav(pcm, sampleRate = SAMPLE_RATE) {
  const data = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * BYTES_PER_SAMPLE, 28);
  header.writeUInt16LE(BYTES_PER_SAMPLE, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// Deterministic silent track for mock mode, sized from the narration length.
function mockPcm(text) {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean).length || 20;
  const seconds = Math.min(MAX_SECONDS, Math.max(MIN_SECONDS, words / 2.4));
  return Buffer.alloc(Math.round(seconds * SAMPLE_RATE) * BYTES_PER_SAMPLE);
}

let voicesCache = null;

function clearVoicesCache() {
  voicesCache = null;
}

async function listVoices({ fresh = false, apiKey = '' } = {}) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key && !fresh && voicesCache && voicesCache.expires > Date.now()) return voicesCache.value;
  const payload = await http('/v1/voices', { timeout: 30000, apiKey: key });
  const voices = (payload?.voices || [])
    .map((voice) => ({
      id: voice.voice_id,
      name: voice.name || 'Unnamed voice',
      category: voice.category || '',
      labels: voice.labels || {},
      description: voice.description || '',
    }))
    .filter((voice) => voice.id);
  if (!key) voicesCache = { value: voices, expires: Date.now() + 10 * 60 * 1000 };
  return voices;
}

// Instant Voice Clone (IVC): upload a presenter sample, get a reusable voice ID.
// The returned ID is stored on the presenter profile and replaces the default
// studio voice for that presenter on every future TTS/render call.
async function cloneVoice({ name, audio, filename = 'presenter-sample.wav', contentType = 'audio/wav', description = '' } = {}) {
  if (!credentials()) {
    throw new VoiceError('ElevenLabs API key is not configured, so voice cloning is unavailable', 400);
  }

  const buffer = Buffer.isBuffer(audio) ? audio : Buffer.from(audio || []);
  if (!buffer.length) throw new VoiceError('A voice sample is required', 400);
  if (buffer.length > MAX_CLONE_BYTES) {
    throw new VoiceError('Voice sample is too large (25 MB max)', 413);
  }

  const voiceName = String(name || 'Presenter')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80) || 'Presenter';
  const safeFilename = String(filename || 'presenter-sample.wav')
    .replace(/[^\w.-]+/g, '-')
    .slice(-100) || 'presenter-sample.wav';

  const form = new FormData();
  form.append('name', voiceName);
  form.append('files', new Blob([buffer], { type: contentType || 'audio/wav' }), safeFilename);
  const notes = String(description || '').replace(/\s+/g, ' ').trim();
  if (notes) form.append('description', notes.slice(0, 500));

  const payload = await http('/v1/voices/add', { method: 'POST', form, timeout: 180000 });
  const voiceId = payload?.voice_id || payload?.voiceId;
  if (!voiceId) throw new VoiceError('ElevenLabs did not return a cloned voice ID', 502, payload);

  clearVoicesCache();
  return {
    voiceId: String(voiceId),
    name: voiceName,
    requiresVerification: Boolean(payload?.requires_verification),
  };
}

async function testKey(apiKey) {
  const key = typeof apiKey === 'string' ? apiKey.trim() : '';
  if (!key && !credentials()) return { ok: false, reason: 'not_configured' };
  try {
    const voices = await listVoices({ fresh: true, apiKey: key });
    return { ok: true, label: `${voices.length} voice${voices.length === 1 ? '' : 's'} available` };
  } catch (err) {
    return { ok: false, reason: err.status === 401 ? 'invalid_key' : 'error', message: err.message };
  }
}

module.exports = {
  BASE,
  DEFAULT_MODEL_ID,
  DEFAULT_VOICE_ID,
  MAX_TEXT,
  MAX_SECONDS,
  MIN_SECONDS,
  MAX_CLONE_BYTES,
  VoiceError,
  credentials,
  isConfigured,
  settings,
  synthesize,
  cloneVoice,
  normalizePcm,
  pcmDuration,
  pcmToWav,
  mockPcm,
  clearVoicesCache,
  listVoices,
  testKey,
};
