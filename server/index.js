'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Load .env before any module reads DATA_DIR, APP_SECRET or provider keys.
const { loadEnv } = require('./env');
loadEnv();

const express = require('express');
const multer = require('multer');
const store = require('./store');
const higgsfield = require('./higgsfield');
const openrouter = require('./openrouter');
const elevenlabs = require('./elevenlabs');
const voiceprofile = require('./voiceprofile');
const accent = require('./accent');
const scriptEngine = require('./script');
const imageAnalysis = require('./imageAnalysis');
const audioTools = require('./audio');
const stitcher = require('./stitch');

const PORT = Number(process.env.PORT) || 8787;
const HOST = process.env.HOST || '127.0.0.1';
const MOCK_MODE = String(process.env.MOCK_MODE || '').toLowerCase() === 'true';
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || 'admin';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const COOKIE_NAME = 'vitour_admin';

if (!process.env.ADMIN_PASSWORD) {
  console.warn('[auth] ADMIN_PASSWORD is not set — the admin panel uses the default password "admin". Set it in .env.');
}

// ── Helpers ────────────────────────────────────────────────────────────
const wrap = (handler) => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

function httpError(status, message, code = null) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  if (left.length !== right.length) {
    // Still burn a comparison to reduce trivial length oracle.
    crypto.timingSafeEqual(left, left);
    return false;
  }
  return crypto.timingSafeEqual(left, right);
}

function parseCookies(header) {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    out[part.slice(0, eq).trim()] = decodeURIComponent(part.slice(eq + 1).trim());
  }
  return out;
}

const sessions = new Map();

function currentSession(req) {
  const token = parseCookies(req.headers.cookie)[COOKIE_NAME];
  if (!token) return null;
  const expires = sessions.get(token);
  if (!expires || expires < Date.now()) {
    sessions.delete(token);
    return null;
  }
  return token;
}

function requireAdmin(req, res, next) {
  if (!currentSession(req)) {
    return res.status(401).json({ error: { message: 'Admin login required', code: 'ADMIN_REQUIRED' } });
  }
  next();
}

function settingsPayload() {
  const secrets = store.loadSecrets();
  const hf = secrets.higgsfield || {};
  const or = secrets.openrouter || {};
  const el = secrets.elevenlabs || {};
  const models = store.getModels();
  return {
    higgsfield: {
      configured: Boolean(hf.keyId && hf.keySecret),
      keyIdMasked: store.maskSecret(hf.keyId),
      hasSecret: Boolean(hf.keySecret),
    },
    openrouter: {
      configured: Boolean(or.apiKey),
      keyMasked: store.maskSecret(or.apiKey),
    },
    elevenlabs: {
      configured: Boolean(el.apiKey),
      keyMasked: store.maskSecret(el.apiKey),
    },
    models,
    vault: store.vaultStatus(),
    mockMode: MOCK_MODE || !higgsfield.isConfigured(),
    mockForced: MOCK_MODE,
  };
}

function publicJob(job) {
  if (!job) return null;
  return {
    id: job.id,
    provider: job.provider || 'higgsfield',
    mode: job.mode || 'image',
    status: job.status,
    mock: Boolean(job.mock),
    endpoint: job.endpoint || null,
    videoUrl: job.videoUrl || null,
    posterUrl: job.posterUrl || null,
    error: job.error || null,
    progress: job.progress ?? null,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
}

function extractError(result) {
  if (!result) return 'Generation failed';
  return (
    result.error?.message ||
    result.error ||
    result.message ||
    result.detail ||
    `Generation ended with status "${result.status || 'unknown'}"`
  );
}

function mapProviderStatus(result) {
  const status = String(result?.status || '').toLowerCase();
  if (status === 'completed' || status === 'succeeded' || status === 'success') {
    const videoUrl =
      result?.video?.url ||
      result?.video_url ||
      result?.output?.video?.url ||
      (Array.isArray(result?.output) ? result.output.find((o) => o?.url)?.url : null) ||
      (Array.isArray(result?.videos) ? result.videos[0]?.url : null) ||
      null;
    return { status: 'completed', videoUrl, providerStatus: status };
  }
  if (status === 'failed' || status === 'error') {
    return { status: 'failed', error: extractError(result), providerStatus: status };
  }
  if (status === 'nsfw') {
    return { status: 'nsfw', error: 'The provider rejected this output as NSFW.', providerStatus: status };
  }
  if (status === 'canceled' || status === 'cancelled') {
    return { status: 'canceled', providerStatus: status };
  }
  return { status: 'in_progress', progress: result?.progress ?? null, providerStatus: status || 'processing' };
}

// ── Media ──────────────────────────────────────────────────────────────
const MIME_EXT = {
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
};

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 60 * 1024 * 1024 },
  fileFilter(req, file, cb) {
    if (!MIME_EXT[String(file.mimetype || '').toLowerCase()]) {
      return cb(httpError(415, `Unsupported media type: ${file.mimetype || 'unknown'}`));
    }
    cb(null, true);
  },
});

// Presenter voice samples are capped smaller than general media because they
// are forwarded to ElevenLabs for instant voice cloning.
const voiceUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: elevenlabs.MAX_CLONE_BYTES, files: 1 },
  fileFilter(req, file, cb) {
    const type = String(file.mimetype || '').toLowerCase().split(';')[0].trim();
    if (!type.startsWith('audio/') || !MIME_EXT[type]) {
      return cb(httpError(415, `Upload an audio sample (WAV, MP3, M4A or WebM). Received: ${type || 'unknown'}`));
    }
    cb(null, true);
  },
});

async function resolvePublicMedia(ref, label) {
  if (!ref || typeof ref !== 'string') throw httpError(400, `${label} is required`);
  if (/^https:\/\//i.test(ref)) return ref;
  if (/^http:\/\//i.test(ref)) throw httpError(400, `${label} must use https`);
  if (ref.startsWith('data:')) throw httpError(400, `Upload ${label} with /api/media before generating`);

  const record = store.getMedia(ref) || store.findMediaByPath(ref);
  if (!record) throw httpError(404, `Unknown ${label} reference`);
  if (record.publicUrl) return record.publicUrl;

  if (!higgsfield.isConfigured()) {
    throw httpError(400, 'Higgsfield API keys are not configured, so media cannot be uploaded for generation.', 'NO_PROVIDER');
  }

  const file = path.join(store.UPLOAD_DIR, record.filename);
  if (!fs.existsSync(file)) throw httpError(404, `${label} file is missing`);
  const publicUrl = await higgsfield.upload(fs.readFileSync(file), record.contentType);
  store.updateMedia(record.id, { publicUrl, publicizedAt: store.now() });
  return publicUrl;
}

function mediaUrl(ref) {
  if (!ref) return null;
  if (/^https:\/\//i.test(ref)) return ref;
  const record = store.getMedia(ref) || store.findMediaByPath(ref);
  return record?.url || null;
}

// Align the narration with the presenter's physical walkthrough. The original
// audio is wrapped with a silent walk-in and walk-out and padded to the exact
// clip length, so the lips start moving only after the presenter enters and the
// final frame is not cut mid-word.
function prepareWalkthroughAudio(ref, { leadSeconds = 0, tailSeconds = 0, duration = 0, maxSeconds = 30 } = {}) {
  const record = store.getMedia(ref) || store.findMediaByPath(ref);
  if (!record?.filename) return null;
  const file = path.join(store.UPLOAD_DIR, record.filename);
  if (!fs.existsSync(file)) return null;

  let buffer;
  try {
    buffer = fs.readFileSync(file);
  } catch {
    return null;
  }

  const padded = audioTools.padNarration(buffer, {
    leadSeconds,
    tailSeconds,
    preferredSeconds: duration,
    maxSeconds,
    integerSeconds: true,
  });
  if (!padded) return null;

  const media = persistMedia(padded.buffer, {
    contentType: 'audio/wav',
    extension: '.wav',
    name: `walkthrough-${record.id.slice(0, 6)}-${crypto.randomBytes(3).toString('hex')}.wav`,
  });
  return {
    ref: media.url,
    duration: padded.duration,
    timing: {
      speech: padded.speechSeconds,
      lead: padded.leadSeconds,
      tail: padded.tailSeconds,
      trimmed: padded.trimmed,
    },
  };
}

// ── Provider job polling ───────────────────────────────────────────────
const activePolls = new Map();

async function pollProviderJob(job) {
  if (!job?.statusUrl || job.mock || store.isTerminal(job.status)) return job;
  try {
    const result = await higgsfield.status(job.statusUrl);
    const patch = mapProviderStatus(result);
    return store.updateJob(job.id, { ...patch, pollFailures: 0, lastPollError: null });
  } catch (err) {
    const failures = (job.pollFailures || 0) + 1;
    if (failures >= 6) {
      return store.updateJob(job.id, {
        status: 'failed',
        error: `Status polling failed: ${err.message}`,
        pollFailures: failures,
      });
    }
    return store.updateJob(job.id, { pollFailures: failures, lastPollError: err.message });
  }
}

function ensurePolling(jobId) {
  if (activePolls.has(jobId)) return;
  const tick = async () => {
    const job = store.getJob(jobId);
    if (!job || job.mock || !job.statusUrl || store.isTerminal(job.status)) {
      activePolls.delete(jobId);
      return;
    }
    const updated = await pollProviderJob(job);
    const latest = updated || store.getJob(jobId);
    if (latest && !store.isTerminal(latest.status)) {
      const timer = setTimeout(tick, 5000);
      timer.unref?.();
      activePolls.set(jobId, timer);
    } else {
      activePolls.delete(jobId);
    }
  };
  const timer = setTimeout(tick, 1500);
  timer.unref?.();
  activePolls.set(jobId, timer);
}

// ── App ────────────────────────────────────────────────────────────────
const app = express();
app.disable('x-powered-by');

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), geolocation=(), microphone=(self)');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob: https:",
      "media-src 'self' blob: https:",
      "connect-src 'self'",
      "font-src 'self' data:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
    ].join('; ')
  );
  next();
});

app.use(express.json({ limit: '25mb' }));

app.use('/media', express.static(store.UPLOAD_DIR, { fallthrough: true, index: false, maxAge: '1h' }));
app.use('/stitched', express.static(store.STITCH_DIR, { fallthrough: true, index: false, maxAge: '1h' }));
app.use(express.static(PUBLIC_DIR, { index: 'index.html', maxAge: 0 }));

// ── Health & config ────────────────────────────────────────────────────
app.get('/api/health', wrap(async (req, res) => {
  res.json({
    ok: true,
    app: 'vitour',
    version: require('../package.json').version,
    node: process.version,
    ffmpeg: await stitcher.ffmpegAvailable(),
    higgsfield: higgsfield.isConfigured(),
    openrouter: openrouter.isConfigured(),
    elevenlabs: elevenlabs.isConfigured(),
    vaultLocked: store.vaultStatus().locked,
    mockMode: MOCK_MODE || !higgsfield.isConfigured(),
  });
}));

app.get('/api/config', wrap(async (req, res) => {
  const models = store.getModels();
  res.json({
    app: 'vitour',
    provider: 'higgsfield',
    mockMode: MOCK_MODE || !higgsfield.isConfigured(),
    mockForced: MOCK_MODE,
    models: {
      script: {
        model: models.script.model,
        fallbackModels: models.script.fallbackModels || [],
        temperature: models.script.temperature,
        // Default video styles are disabled: no built-in presets are exposed.
        // The only style is the user's configured custom style (client-side).
        styles: [],
        continuity: scriptEngine.CONTINUITY_DIRECTIVE,
        negativePrompt: scriptEngine.DEFAULT_NEGATIVE_PROMPT,
        systemInstruction: {
          default: scriptEngine.DEFAULT_SYSTEM_INSTRUCTION,
          guardrails: scriptEngine.MANDATORY_SYSTEM_GUARDRAILS,
        },
        subclips: {
          minSeconds: scriptEngine.SUB_CLIP_MIN_SECONDS,
          maxSeconds: scriptEngine.SUB_CLIP_MAX_SECONDS,
          defaultSeconds: scriptEngine.SUB_CLIP_DEFAULT_SECONDS,
          roomReferenceLimit: 2,
        },
      },
      imageAnalysis: {
        model: models.imageAnalysis?.model || 'google/gemini-3.5-flash-lite',
        fallbackModels: models.imageAnalysis?.fallbackModels || [],
      },
      video: {
        referenceEndpoint: models.video.referenceEndpoint,
        imageEndpoint: models.video.imageEndpoint,
        textEndpoint: models.video.textEndpoint,
        resolution: models.video.resolution,
        bitrateMode: models.video.bitrateMode,
        duration: models.video.duration,
        aspectRatio: models.video.aspectRatio,
      },
      voice: {
        provider: 'elevenlabs',
        configured: elevenlabs.isConfigured(),
        mockMode: MOCK_MODE || (!elevenlabs.isConfigured() && !higgsfield.isConfigured()),
        model: models.voice.model,
        fallbackModels: models.voice.fallbackModels || [],
        voiceId: models.voice.voiceId,
        stability: models.voice.stability,
        similarityBoost: models.voice.similarityBoost,
      },
    },
    features: {
      stitch: await stitcher.ffmpegAvailable(),
      lipSync: true,
      openrouter: openrouter.isConfigured(),
      tts: elevenlabs.isConfigured() || MOCK_MODE || !higgsfield.isConfigured(),
    },
  });
}));

// ── Shared workspace data ──────────────────────────────────────────────
// Projects, properties, presenters and settings live on the server so every
// device that opens the same VITOUR URL works against the same workspace.
app.get('/api/data', (req, res) => {
  res.json({ data: store.exportAppData() });
});

app.get('/api/data/:collection', (req, res) => {
  res.json({ items: store.listRecords(req.params.collection) });
});

app.post('/api/data/:collection/bulk', (req, res) => {
  const items = store.putRecords(req.params.collection, req.body?.items);
  res.json({ items, count: items.length });
});

app.get('/api/data/:collection/:id', (req, res) => {
  res.json({ item: store.getRecord(req.params.collection, req.params.id) });
});

app.put('/api/data/:collection/:id', (req, res) => {
  const record = { ...(req.body || {}), id: req.params.id };
  res.json({ item: store.putRecord(req.params.collection, record) });
});

app.delete('/api/data/:collection/:id', (req, res) => {
  res.json({ ok: true, deleted: store.deleteRecord(req.params.collection, req.params.id) });
});

app.delete('/api/data/:collection', (req, res) => {
  res.json({ ok: true, cleared: store.clearCollection(req.params.collection) });
});

// ── Admin auth ─────────────────────────────────────────────────────────
const loginAttempts = new Map();

app.post('/api/admin/login', (req, res) => {
  const ip = req.ip || 'local';
  const attempt = loginAttempts.get(ip) || { count: 0, resetAt: Date.now() + 900000 };
  if (Date.now() > attempt.resetAt) {
    attempt.count = 0;
    attempt.resetAt = Date.now() + 900000;
  }
  if (attempt.count >= 10) {
    return res.status(429).json({ error: { message: 'Too many attempts. Try again in 15 minutes.' } });
  }
  attempt.count += 1;
  loginAttempts.set(ip, attempt);

  const password = String(req.body?.password || '');
  if (!safeEqual(password, ADMIN_PASSWORD)) {
    return res.status(401).json({ error: { message: 'Incorrect password' } });
  }

  attempt.count = 0;
  const token = crypto.randomBytes(32).toString('hex');
  sessions.set(token, Date.now() + SESSION_TTL_MS);
  res.setHeader(
    'Set-Cookie',
    `${COOKIE_NAME}=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`
  );
  res.json({ ok: true });
});

app.post('/api/admin/logout', (req, res) => {
  const token = currentSession(req);
  if (token) sessions.delete(token);
  res.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
  res.json({ ok: true });
});

app.get('/api/admin/session', (req, res) => {
  res.json({ authenticated: Boolean(currentSession(req)) });
});

app.get('/api/admin/settings', requireAdmin, (req, res) => {
  res.json(settingsPayload());
});

app.put('/api/admin/settings', requireAdmin, (req, res) => {
  const body = req.body || {};
  const patch = {};

  if (body.higgsfield && typeof body.higgsfield === 'object') {
    const rawKeyId = typeof body.higgsfield.keyId === 'string' ? body.higgsfield.keyId.trim() : '';
    const rawSecret = typeof body.higgsfield.keySecret === 'string' ? body.higgsfield.keySecret.trim() : '';
    if (rawKeyId.length > 300 || rawSecret.length > 500) throw httpError(400, 'Higgsfield credentials are too long');
    if (rawKeyId || rawSecret) {
      // Accept the key ID and secret separately, or the combined "id:secret"
      // form pasted into either field.
      const pair = store.normaliseHiggsfield({ keyId: rawKeyId, keySecret: rawSecret });
      if (!pair) throw httpError(400, 'Provide the Higgsfield key ID and secret (or paste the combined key-id:secret value)');
      patch.higgsfield = pair;
    }
  }

  if (body.openrouter && typeof body.openrouter === 'object') {
    const apiKey = typeof body.openrouter.apiKey === 'string' ? body.openrouter.apiKey.trim() : '';
    if (apiKey.length > 500) throw httpError(400, 'OpenRouter key is too long');
    if (apiKey) patch.openrouter = { apiKey };
  }

  if (body.elevenlabs && typeof body.elevenlabs === 'object') {
    const apiKey = typeof body.elevenlabs.apiKey === 'string' ? body.elevenlabs.apiKey.trim() : '';
    if (apiKey.length > 500) throw httpError(400, 'ElevenLabs key is too long');
    if (apiKey) patch.elevenlabs = { apiKey };
  }

  if (Array.isArray(body.clear)) {
    for (const provider of body.clear) {
      if (provider === 'higgsfield' || provider === 'openrouter' || provider === 'elevenlabs') {
        patch[provider] = null;
      }
    }
  }

  if (body.models && typeof body.models === 'object') {
    const m = body.models;
    const next = {};
    if (m.script) {
      next.script = {};
      if (typeof m.script.model === 'string' && m.script.model.trim()) next.script.model = m.script.model.trim().slice(0, 200);
      if (m.script.fallbackModels !== undefined) {
        const raw = Array.isArray(m.script.fallbackModels)
          ? m.script.fallbackModels
          : String(m.script.fallbackModels || '').split(',');
        const list = [];
        for (const entry of raw) {
          const modelId = String(entry || '').trim();
          if (!modelId) continue;
          if (!/^[A-Za-z0-9._:\/-]{1,200}$/.test(modelId)) throw httpError(400, `Invalid fallback script model ID: ${modelId}`);
          if (!list.includes(modelId)) list.push(modelId);
        }
        next.script.fallbackModels = list.slice(0, 10);
      }
      if (m.script.temperature !== undefined) {
        const t = Number(m.script.temperature);
        if (!Number.isFinite(t) || t < 0 || t > 2) throw httpError(400, 'Script temperature must be between 0 and 2');
        next.script.temperature = t;
      }
      if (m.script.maxTokens !== undefined) {
        const mt = Number(m.script.maxTokens);
        if (!Number.isInteger(mt) || mt < 256 || mt > 32000) throw httpError(400, 'maxTokens must be between 256 and 32000');
        next.script.maxTokens = mt;
      }
    }
    if (m.imageAnalysis) {
      next.imageAnalysis = {};
      if (typeof m.imageAnalysis.model === 'string' && m.imageAnalysis.model.trim()) {
        const modelId = m.imageAnalysis.model.trim().slice(0, 200);
        if (!/^[A-Za-z0-9._:\/-]{1,200}$/.test(modelId)) throw httpError(400, 'Invalid image analysis model ID');
        next.imageAnalysis.model = modelId;
      }
    }
    if (m.video) {
      next.video = {};
      for (const key of ['referenceEndpoint', 'imageEndpoint', 'textEndpoint']) {
        if (typeof m.video[key] === 'string' && m.video[key].trim()) {
          if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(m.video[key].trim())) {
            throw httpError(400, `Invalid ${key}`);
          }
          next.video[key] = m.video[key].trim().slice(0, 200);
        }
      }
      if (m.video.resolution !== undefined) {
        if (!['480p', '720p', '1080p', '4K'].includes(m.video.resolution)) throw httpError(400, 'Resolution must be 480p, 720p, 1080p or 4K');
        next.video.resolution = m.video.resolution;
      }
      if (m.video.bitrateMode !== undefined) {
        if (!['standard', 'high'].includes(m.video.bitrateMode)) throw httpError(400, 'bitrateMode must be standard or high');
        next.video.bitrateMode = m.video.bitrateMode;
      }
      if (m.video.duration !== undefined) {
        const d = Number(m.video.duration);
        if (!Number.isFinite(d) || d < 4 || d > 30) throw httpError(400, 'Video duration must be between 4 and 30 seconds');
        next.video.duration = d;
      }
      if (m.video.aspectRatio !== undefined) {
        if (!['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'].includes(m.video.aspectRatio)) {
          throw httpError(400, 'Unsupported aspect ratio');
        }
        next.video.aspectRatio = m.video.aspectRatio;
      }
    }
    if (m.voice) {
      next.voice = {};
      if (typeof m.voice.model === 'string' && m.voice.model.trim()) {
        next.voice.model = m.voice.model.trim().slice(0, 100);
      }
      if (m.voice.fallbackModels !== undefined) {
        const raw = Array.isArray(m.voice.fallbackModels)
          ? m.voice.fallbackModels
          : String(m.voice.fallbackModels || '').split(',');
        const list = [];
        for (const entry of raw) {
          const modelId = String(entry || '').trim();
          if (!modelId) continue;
          if (!/^[A-Za-z0-9_.:-]{1,100}$/.test(modelId)) throw httpError(400, `Invalid fallback model ID: ${modelId}`);
          if (!list.includes(modelId)) list.push(modelId);
        }
        next.voice.fallbackModels = list.slice(0, 10);
      }
      if (m.voice.voiceId !== undefined) {
        const voiceId = String(m.voice.voiceId || '').trim();
        if (!/^[A-Za-z0-9_-]{4,64}$/.test(voiceId)) throw httpError(400, 'Invalid ElevenLabs voice ID');
        next.voice.voiceId = voiceId;
      }
      for (const key of ['stability', 'similarityBoost', 'style']) {
        if (m.voice[key] !== undefined) {
          const value = Number(m.voice[key]);
          if (!Number.isFinite(value) || value < 0 || value > 1) {
            throw httpError(400, `${key} must be between 0 and 1`);
          }
          next.voice[key] = value;
        }
      }
      if (m.voice.speakerBoost !== undefined) next.voice.speakerBoost = Boolean(m.voice.speakerBoost);
    }
    store.saveModels(next);
  }

  if (Object.keys(patch).length) {
    store.updateSecrets(patch);
    if (Object.prototype.hasOwnProperty.call(patch, 'elevenlabs')) elevenlabs.clearVoicesCache();
  }
  res.json(settingsPayload());
});

app.post('/api/admin/test/higgsfield', requireAdmin, wrap(async (req, res) => {
  const enteredId = typeof req.body?.keyId === 'string' && req.body.keyId.trim();
  const enteredSecret = typeof req.body?.keySecret === 'string' && req.body.keySecret.trim();
  if (!enteredId && !enteredSecret && store.vaultStatus().locked) {
    return res.json({
      ok: false,
      reason: 'vault_locked',
      message: store.vaultStatus().error,
    });
  }
  res.json(await higgsfield.testCredentials({
    keyId: req.body?.keyId,
    keySecret: req.body?.keySecret,
  }));
}));

app.post('/api/admin/test/openrouter', requireAdmin, wrap(async (req, res) => {
  res.json(await openrouter.testKey(req.body?.apiKey));
}));

app.post('/api/admin/test/elevenlabs', requireAdmin, wrap(async (req, res) => {
  res.json(await elevenlabs.testKey(req.body?.apiKey));
}));

app.get('/api/admin/openrouter/models', requireAdmin, wrap(async (req, res) => {
  res.json({ models: await openrouter.listModels() });
}));

app.get('/api/admin/elevenlabs/voices', requireAdmin, wrap(async (req, res) => {
  if (!elevenlabs.isConfigured()) return res.json({ configured: false, voices: [] });
  res.json({ configured: true, voices: await elevenlabs.listVoices({ fresh: true }) });
}));

app.get('/api/admin/elevenlabs/models', requireAdmin, wrap(async (req, res) => {
  if (!elevenlabs.isConfigured()) return res.json({ configured: false, models: [] });
  res.json({
    configured: true,
    models: await elevenlabs.listModels({ fresh: req.query.fresh === '1' }),
    defaultModel: elevenlabs.DEFAULT_MODEL_ID,
    fallbackModels: elevenlabs.FALLBACK_MODEL_IDS,
  });
}));

app.get('/api/admin/jobs', requireAdmin, (req, res) => {
  res.json({ jobs: store.listJobs(100).map(publicJob) });
});

// ── Media upload ───────────────────────────────────────────────────────
function persistMedia(buffer, { contentType, extension, name }) {
  const filename = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}${extension}`;
  fs.writeFileSync(path.join(store.UPLOAD_DIR, filename), buffer);
  const record = {
    id: store.id(),
    filename,
    contentType,
    size: buffer.length,
    url: `/media/${filename}`,
    publicUrl: '',
    name: name || filename,
    createdAt: store.now(),
  };
  store.addMedia(record);
  return record;
}

app.post('/api/media', upload.single('file'), (req, res) => {
  if (!req.file) throw httpError(400, 'No file uploaded');
  const contentType = String(req.file.mimetype || '').toLowerCase();
  const ext = MIME_EXT[contentType];
  if (!ext) throw httpError(415, `Unsupported media type: ${contentType}`);
  const record = persistMedia(req.file.buffer, {
    contentType,
    extension: ext,
    name: req.file.originalname,
  });
  res.status(201).json({ media: record });
});

// ── Presenter voice cloning (ElevenLabs IVC) ───────────────────────────
function cleanPresenterName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Presenter';
}

function wavDuration(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null;
  let offset = 12;
  let byteRate = 0;
  while (offset + 8 <= buffer.length) {
    const chunk = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    if (chunk === 'fmt ' && size >= 16 && offset + 20 <= buffer.length) {
      byteRate = buffer.readUInt32LE(offset + 16);
    }
    if (chunk === 'data') {
      const dataSize = Math.min(size, buffer.length - offset - 8);
      return byteRate > 0 && dataSize > 0 ? dataSize / byteRate : null;
    }
    offset += 8 + size + (size % 2);
  }
  return null;
}

// Measure the presenter's delivery from the stored sample. This runs locally and
// feeds the per-presenter ElevenLabs settings, so a clone follows the real
// accent/pace instead of the studio's generic narrator preset.
function analyzeMedia(media) {
  if (!media?.filename) return null;
  const file = path.join(store.UPLOAD_DIR, media.filename);
  if (!fs.existsSync(file)) return null;
  try {
    return voiceprofile.analyzeBuffer(fs.readFileSync(file), { contentType: media.contentType });
  } catch {
    return null;
  }
}

async function clonePresenterMedia(media, presenterName, description = '') {
  const profile = analyzeMedia(media);
  if (!elevenlabs.isConfigured()) {
    return {
      cloned: false,
      reason: 'not_configured',
      message: 'Voice sample received and saved. Add an ElevenLabs key in the admin console to finish cloning.',
      profile,
    };
  }

  const file = path.join(store.UPLOAD_DIR, media.filename);
  if (!fs.existsSync(file)) {
    return { cloned: false, reason: 'missing_file', message: 'The saved voice sample file is missing on the server.', profile };
  }

  try {
    const voice = await elevenlabs.cloneVoice({
      name: `${cleanPresenterName(presenterName)} — VITOUR`,
      audio: fs.readFileSync(file),
      filename: media.filename,
      contentType: media.contentType,
      description: String(description || '').slice(0, 400),
    });
    store.updateMedia(media.id, {
      kind: 'presenter-voice',
      presenterName: cleanPresenterName(presenterName),
      voiceId: voice.voiceId,
      voiceName: voice.name,
      clonedAt: store.now(),
      voiceProfile: profile,
    });
    return {
      cloned: true,
      voiceId: voice.voiceId,
      voiceName: voice.name,
      requiresVerification: voice.requiresVerification,
      profile,
    };
  } catch (err) {
    store.updateMedia(media.id, {
      kind: 'presenter-voice',
      presenterName: cleanPresenterName(presenterName),
      voiceProfile: profile,
    });
    return {
      cloned: false,
      reason: err.status === 401 ? 'invalid_key' : 'clone_failed',
      message: `Voice sample received, but cloning failed: ${err.message}`,
      profile,
    };
  }
}

app.post('/api/presenter-voice', voiceUpload.single('file'), wrap(async (req, res) => {
  if (!req.file) throw httpError(400, 'No voice sample uploaded');
  const contentType = String(req.file.mimetype || '').toLowerCase().split(';')[0].trim();
  const extension = MIME_EXT[contentType];
  if (!extension || !contentType.startsWith('audio/')) {
    throw httpError(415, `Unsupported audio type: ${contentType || 'unknown'}`);
  }

  const presenterName = cleanPresenterName(req.body?.name);
  const record = persistMedia(req.file.buffer, {
    contentType,
    extension,
    name: req.file.originalname || `presenter-voice${extension}`,
  });
  store.updateMedia(record.id, { kind: 'presenter-voice', presenterName });

  const duration = wavDuration(req.file.buffer);
  const clone = await clonePresenterMedia(record, presenterName, req.body?.notes);

  res.status(201).json({
    media: store.getMedia(record.id),
    duration: duration ? Math.round(duration * 10) / 10 : null,
    presenterName,
    ...clone,
  });
}));

app.post('/api/presenter-voice/:mediaId/clone', wrap(async (req, res) => {
  const media = store.getMedia(req.params.mediaId);
  if (!media) throw httpError(404, 'Voice sample not found');
  if (!String(media.contentType || '').startsWith('audio/')) {
    throw httpError(400, 'That upload is not an audio sample');
  }
  if (!elevenlabs.isConfigured()) {
    throw httpError(400, 'ElevenLabs is not configured. Add a key in the admin console first.', 'NO_VOICE_PROVIDER');
  }

  const presenterName = cleanPresenterName(req.body?.name || media.presenterName || media.name);
  const clone = await clonePresenterMedia(media, presenterName, req.body?.notes);
  if (!clone.cloned) {
    throw httpError(clone.reason === 'invalid_key' ? 401 : 502, clone.message, clone.reason === 'invalid_key' ? 'NO_VOICE_PROVIDER' : 'VOICE_CLONE_FAILED');
  }
  res.json({ media: store.getMedia(media.id), presenterName, ...clone });
}));

// ── Voice match: accent/delivery measurement ───────────────────────────
// Local acoustic profile of the real sample, plus an optional comparison with a
// generated clone. The AI listening pass only runs when `ai: true` is sent.
app.post('/api/voice/analyze', wrap(async (req, res) => {
  const body = req.body || {};
  const mediaId = String(body.mediaId || '').trim();
  const media = mediaId ? store.getMedia(mediaId) : null;
  if (!media) throw httpError(400, 'Upload or record a voice sample first');
  if (!String(media.contentType || '').startsWith('audio/')) {
    throw httpError(400, 'That sample is not an audio recording');
  }

  const file = path.join(store.UPLOAD_DIR, media.filename);
  if (!fs.existsSync(file)) throw httpError(404, 'The saved voice sample is missing on the server');
  const audio = fs.readFileSync(file);
  const profile = voiceprofile.analyzeBuffer(audio, { contentType: media.contentType });
  store.updateMedia(media.id, { voiceProfile: profile });

  let cloneMedia = null;
  let cloneAudio = null;
  let cloneProfile = null;
  let comparison = null;
  const testMediaId = String(body.testMediaId || '').trim();
  if (testMediaId) {
    cloneMedia = store.getMedia(testMediaId);
    if (cloneMedia && String(cloneMedia.contentType || '').startsWith('audio/')) {
      const cloneFile = path.join(store.UPLOAD_DIR, cloneMedia.filename);
      if (fs.existsSync(cloneFile)) {
        cloneAudio = fs.readFileSync(cloneFile);
        cloneProfile = voiceprofile.analyzeBuffer(cloneAudio, { contentType: cloneMedia.contentType });
        comparison = voiceprofile.compareProfiles(profile, cloneProfile);
      }
    }
  }

  let ai = null;
  if (body.ai) {
    ai = await accent.listen({
      sample: audio,
      sampleType: media.contentType,
      clone: cloneAudio,
      cloneType: cloneMedia?.contentType,
      sampleProfile: profile,
      cloneProfile,
      comparison,
    });
  }

  res.json({
    mediaId: media.id,
    testMediaId: cloneMedia?.id || null,
    profile,
    cloneProfile,
    comparison,
    ai,
  });
}));

// ── ElevenLabs voice synthesis ─────────────────────────────────────────
app.post('/api/tts', wrap(async (req, res) => {
  const body = req.body || {};
  const text = String(body.text || '').replace(/\s+/g, ' ').trim();
  if (!text) throw httpError(400, 'Narration text is required');
  if (text.length > elevenlabs.MAX_TEXT) {
    throw httpError(400, `Narration is too long for one voice clip (${elevenlabs.MAX_TEXT} characters max)`);
  }

  const voice = elevenlabs.settings({
    voiceId: typeof body.voiceId === 'string' ? body.voiceId.trim() : undefined,
    modelId: typeof body.modelId === 'string' ? body.modelId.trim() : undefined,
    stability: body.stability,
    similarityBoost: body.similarityBoost,
    style: body.style,
    speakerBoost: body.speakerBoost,
  });
  if (!/^[A-Za-z0-9_-]{4,64}$/.test(voice.voiceId)) {
    throw httpError(400, 'Choose a valid ElevenLabs voice in the admin console or presenter profile');
  }

  const mock = MOCK_MODE || (!elevenlabs.isConfigured() && !higgsfield.isConfigured());
  if (!elevenlabs.isConfigured() && !mock) {
    throw httpError(400, 'ElevenLabs is not configured. Add an API key in the admin console or record narration.', 'NO_VOICE_PROVIDER');
  }

  let pcm;
  let modelId;
  let modelFallback = false;
  let attemptedModels = [];
  if (mock) {
    pcm = elevenlabs.normalizePcm(elevenlabs.mockPcm(text));
    modelId = 'mock';
  } else {
    const result = await elevenlabs.synthesize({ text, ...voice });
    pcm = result.pcm;
    modelId = result.modelId;
    modelFallback = Boolean(result.fallback);
    attemptedModels = result.attempts || [];
  }

  const wav = elevenlabs.pcmToWav(pcm);
  const media = persistMedia(wav, {
    contentType: 'audio/wav',
    extension: '.wav',
    name: `elevenlabs-${voice.voiceId.slice(0, 8)}-${Date.now()}.wav`,
  });

  res.status(201).json({
    media,
    duration: elevenlabs.pcmDuration(pcm),
    voiceId: voice.voiceId,
    model: modelId,
    requestedModel: voice.modelId,
    modelFallback,
    attemptedModels,
    mock,
  });
}));

app.get('/api/voices', wrap(async (req, res) => {
  if (!elevenlabs.isConfigured()) {
    return res.json({ configured: false, voices: [] });
  }
  const voices = await elevenlabs.listVoices();
  res.json({ configured: true, voices });
}));

// ── Script generation ──────────────────────────────────────────────────
app.get('/api/script/models', wrap(async (req, res) => {
  if (!openrouter.isConfigured()) return res.json({ configured: false, models: [] });
  try {
    const models = await openrouter.listModels();
    res.json({
      configured: true,
      models: models
        .filter((m) => (m.inputModalities || []).includes('text'))
        .slice(0, 300),
    });
  } catch (err) {
    res.json({ configured: true, models: [], warning: err.message });
  }
}));

app.post('/api/script', wrap(async (req, res) => {
  const { property, agent, options } = req.body || {};
  if (!property || typeof property !== 'object') throw httpError(400, 'property is required');
  const result = await scriptEngine.generateScript({ property, agent, options });
  res.json(result);
}));

// Sequential script pipeline: the backend iterates clips 1..N one at a time,
// filters each payload to only that scene's images, carries clip N-1's
// trailing state (final camera vector + last narration line) into clip N,
// and streams a status event per clip so the UI displays each clip as it is
// generated (clip-start → "Writing clip n of N...", clip-complete → "Clip n
// Complete") before the next clip is initiated.
app.post('/api/script/sequence', wrap(async (req, res) => {
  const { property, agent, options } = req.body || {};
  if (!property || typeof property !== 'object') throw httpError(400, 'property is required');

  res.statusCode = 200;
  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (typeof res.flushHeaders === 'function') res.flushHeaders();

  let finished = false;
  let clientClosed = false;
  res.on('close', () => {
    if (!finished) clientClosed = true;
  });

  const send = (event) => {
    if (res.writableEnded || res.destroyed) return;
    res.write(`event: ${event.type || 'message'}\n`);
    res.write(`data: ${JSON.stringify(event)}\n\n`);
    if (typeof res.flush === 'function') res.flush();
  };

  try {
    const result = await scriptEngine.generateScriptSequential({
      property,
      agent,
      options: { ...(options || {}), shouldStop: () => clientClosed },
      onEvent: send,
    });
    send({
      type: 'done',
      title: result.title || '',
      scenes: result.scenes,
      model: result.model || '',
      style: result.style || 'custom',
      sequential: true,
      total: result.scenes.length,
      message: `All ${result.scenes.length} clips written one after another.`,
    });
  } catch (err) {
    send({
      type: 'error',
      error: err?.message || 'Script generation failed',
      message: err?.message || 'Script generation failed',
      status: Number(err?.status) || 502,
    });
  } finally {
    finished = true;
    if (!res.writableEnded) res.end();
  }
}));

app.post('/api/analyze-images', wrap(async (req, res) => {
  const { images, property, model, instruction, customCategories, categories } = req.body || {};
  const result = await imageAnalysis.analyzeImages({
    images,
    property,
    model,
    instruction,
    customCategories: customCategories != null ? customCategories : categories,
  });
  res.json(result);
}));

// ── Video generation ───────────────────────────────────────────────────
app.post('/api/video', wrap(async (req, res) => {
  const body = req.body || {};
  const models = store.getModels().video;
  const subclip = body.subclip === true || body.subclip === 'true';
  // Every sub-clip pairs a start and an end anchor. When two distinct room
  // photos are attached, route b-roll through reference-to-video as well so
  // the provider receives BOTH anchors (portrait clips already use it).
  const requestedImages = (Array.isArray(body.images) ? body.images : [])
    .filter((ref) => typeof ref === 'string' && ref.trim())
    .map((ref) => ref.trim());
  const distinctImages = [...new Set(requestedImages)];
  const anchorPair = subclip && distinctImages.length >= 2;
  const mode = body.mode === 'reference' || anchorPair ? 'reference' : 'image';
  const audio = body.audio;
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, 4000) : '';
  // Every clip duration sent to the provider is a whole number of seconds
  // (rounded up so narration is never shortened). Sub-clips are locked to the
  // 5–8s anchor-pair window; legacy clips keep the 4–30s window.
  const requestedDuration = Number(body.duration) || Number(models.duration) || 5;
  const roundedDuration = Math.ceil(Math.round(requestedDuration * 100) / 100);
  let duration = subclip
    ? Math.min(scriptEngine.SUB_CLIP_MAX_SECONDS, Math.max(scriptEngine.SUB_CLIP_MIN_SECONDS, roundedDuration || scriptEngine.SUB_CLIP_DEFAULT_SECONDS))
    : Math.min(30, Math.max(4, roundedDuration));
  const leadSeconds = Math.min(5, Math.max(0, Number(body.lead) || 0));
  const tailSeconds = Math.min(5, Math.max(0, Number(body.tail) || 0));
  // Rendering resolution: the user's menu choice wins (480p is the default);
  // anything outside the offered values falls back to 480p.
  const resolution = ['480p', '720p', '1080p', '4K'].includes(body.resolution) ? body.resolution : '480p';
  const aspectRatio = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'].includes(body.aspectRatio) ? body.aspectRatio : models.aspectRatio;
  const endpoint =
    typeof body.endpoint === 'string' && body.endpoint.trim()
      ? body.endpoint.trim()
      : mode === 'reference'
        ? models.referenceEndpoint
        : models.imageEndpoint;

  // Reference mode can receive the presenter portrait plus the start/end
  // anchors. Keep the primary image first and cap the array at the provider's
  // four references.
  const imageRefs = [...requestedImages];
  const image = typeof body.image === 'string' && body.image.trim() ? body.image.trim() : imageRefs[0];
  if (image && !imageRefs.includes(image)) imageRefs.unshift(image);
  const references = imageRefs.slice(0, 4);

  if (!image) throw httpError(400, 'image is required');
  // Lip-sync reference clips still require narration; silent b-roll anchor
  // pairs (subclip + two room anchors, no presenter) do not.
  const silentAnchorPair = anchorPair && body.presenter !== true;
  if (mode === 'reference' && !audio && !silentAnchorPair) {
    throw httpError(400, 'audio is required for lip-sync (reference) mode');
  }
  if (!/^[a-z0-9][a-z0-9._/-]*$/i.test(endpoint)) throw httpError(400, 'Invalid model endpoint');

  // The provider rejects empty prompts; meaningful fallbacks keep b-roll usable.
  const finalPrompt =
    prompt ||
    (mode === 'reference'
      ? silentAnchorPair
        ? 'Empty-room real-estate sub-clip between the two attached anchor photos: begin on the START anchor, one slow forward glide or gentle pan tracking from its geometry into the END anchor perspective, preserve exact architecture, furniture and lighting, no people, no cuts or reversal.'
        : 'The presenter walks naturally through the room shown in the attached reference photo, speaking directly to camera with natural expression and precise lip-sync to the supplied narration audio. Keep their identity exactly consistent with the presenter reference portrait.'
      : 'Cinematic real-estate shot, smooth camera move, natural light, high-end listing footage.');

  function assertLocalMedia(ref, label) {
    if (!ref || /^https:\/\//i.test(ref)) return;
    if (/^data:/i.test(ref)) throw httpError(400, `Upload ${label} with /api/media before generating`);
    if (/^http:\/\//i.test(ref)) throw httpError(400, `${label} must use https`);
    if (!store.getMedia(ref) && !store.findMediaByPath(ref)) throw httpError(404, `Unknown ${label} reference`);
  }

  // Presenter clips are timed to the physical walkthrough: silence before and
  // after the narration gives the model room to enter, speak while moving, and
  // settle in the room instead of cutting on the last syllable.
  let audioRef = audio;
  let audioTiming = null;
  if (mode === 'reference' && audioRef) {
    const prepared = prepareWalkthroughAudio(audioRef, {
      leadSeconds,
      tailSeconds,
      duration,
      maxSeconds: subclip ? scriptEngine.SUB_CLIP_MAX_SECONDS : 30,
    });
    if (prepared) {
      audioRef = prepared.ref;
      duration = subclip
        ? Math.min(scriptEngine.SUB_CLIP_MAX_SECONDS, Math.max(scriptEngine.SUB_CLIP_MIN_SECONDS, prepared.duration))
        : prepared.duration;
      audioTiming = prepared.timing;
    }
  }

  const mock = MOCK_MODE || !higgsfield.isConfigured();
  if (mock) {
    // Validate references even without a provider so bad uploads fail fast.
    references.forEach((ref, index) => assertLocalMedia(ref, index === 0 ? 'image' : 'reference image'));
    if (audioRef) assertLocalMedia(audioRef, 'audio');
    const job = store.createJob({
      kind: 'video',
      provider: 'higgsfield',
      mock: true,
      mode,
      endpoint,
      subclip,
      status: 'queued',
      readyAt: Date.now() + 6000,
      posterUrl: mediaUrl(image),
      input: { prompt: finalPrompt, duration, resolution, aspectRatio, references, leadSeconds, tailSeconds, audioTiming, subclip },
      videoUrl: null,
    });
    return res.status(202).json({ job: publicJob(job), mock: true });
  }

  const imageUrls = await Promise.all(references.map((ref, index) => resolvePublicMedia(ref, index === 0 ? 'image' : 'reference image')));
  const audioUrl = audioRef ? await resolvePublicMedia(audioRef, 'audio') : null;

  const payload =
    mode === 'reference'
      ? {
          image_urls: imageUrls,
          ...(audioUrl ? { audio_urls: [audioUrl] } : {}),
          prompt: finalPrompt,
          duration,
          resolution,
          aspect_ratio: aspectRatio,
          bitrate_mode: models.bitrateMode,
          // Keep the provider's audio track for lip-sync; silent anchor-pair
          // b-roll clips render without generated audio.
          generate_audio: Boolean(audioUrl),
        }
      : {
          image_url: imageUrls[0],
          prompt: finalPrompt,
          duration,
          resolution,
          bitrate_mode: models.bitrateMode,
          generate_audio: false,
        };

  const submission = await higgsfield.submit(endpoint, payload);
  const job = store.createJob({
    kind: 'video',
    provider: 'higgsfield',
    mock: false,
    mode,
    endpoint,
    subclip,
    status: submission.status || 'queued',
    requestId: submission.request_id || null,
    statusUrl: submission.status_url || null,
    cancelUrl: submission.cancel_url || null,
    posterUrl: mediaUrl(image),
    input: { prompt: finalPrompt, duration, resolution, aspectRatio, references, leadSeconds, tailSeconds, audioTiming, subclip },
    videoUrl: null,
  });
  ensurePolling(job.id);
  res.status(202).json({ job: publicJob(job) });
}));

app.get('/api/jobs/:id', wrap(async (req, res) => {
  let job = store.getJob(req.params.id);
  if (!job) throw httpError(404, 'Job not found');

  if (job.mock) {
    if (!store.isTerminal(job.status) && Date.now() >= Number(job.readyAt || 0)) {
      job = store.updateJob(job.id, {
        status: 'completed',
        videoUrl: null,
        mock: true,
        error: null,
      });
    }
  } else if (!store.isTerminal(job.status) && job.statusUrl) {
    job = (await pollProviderJob(job)) || job;
  }
  res.json({ job: publicJob(job) });
}));

app.post('/api/jobs/:id/cancel', wrap(async (req, res) => {
  const job = store.getJob(req.params.id);
  if (!job) throw httpError(404, 'Job not found');
  if (store.isTerminal(job.status)) return res.json({ job: publicJob(job) });

  if (job.mock) {
    return res.json({ job: publicJob(store.updateJob(job.id, { status: 'canceled' })) });
  }
  if (job.cancelUrl) {
    try {
      await higgsfield.cancel(job.cancelUrl);
    } catch (err) {
      if (err.status !== 409 && err.status !== 400) throw err;
    }
  }
  res.json({ job: publicJob(store.updateJob(job.id, { status: 'canceled' })) });
}));

// ── Stitching ──────────────────────────────────────────────────────────
app.post('/api/stitch', wrap(async (req, res) => {
  const { urls, title } = req.body || {};
  const result = await stitcher.stitch({ urls, title });
  res.json(result);
}));

// ── Errors ─────────────────────────────────────────────────────────────
app.use('/api', (req, res) => {
  res.status(404).json({ error: { message: 'API route not found' } });
});

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err instanceof multer.MulterError) {
    const message = err.code === 'LIMIT_FILE_SIZE' ? 'File is too large (60 MB max)' : err.message;
    return res.status(413).json({ error: { message, code: err.code } });
  }
  const status = Number(err.status) || 500;
  if (status >= 500) console.error('[error]', err);
  res.status(status).json({
    error: {
      message: err.message || 'Internal server error',
      code: err.code || null,
      detail: process.env.NODE_ENV === 'production' ? undefined : err.detail || undefined,
    },
  });
});

// SPA fallback (never hijack /api, /media or /stitched).
app.get(/^\/(?!api\/|media\/|stitched\/).*/, (req, res) => {
  res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
});

// ── Boot ───────────────────────────────────────────────────────────────
store.pruneJobs();
for (const job of store.listJobs(1000)) {
  if (!job.mock && !store.isTerminal(job.status) && job.statusUrl) ensurePolling(job.id);
}
const pruneTimer = setInterval(() => store.pruneJobs(), 6 * 60 * 60 * 1000);
pruneTimer.unref?.();

const sessionTimer = setInterval(() => {
  const now = Date.now();
  for (const [token, expires] of sessions) {
    if (expires < now) sessions.delete(token);
  }
}, 15 * 60 * 1000);
sessionTimer.unref?.();

const server = app.listen(PORT, HOST, () => {
  const mode = MOCK_MODE || !higgsfield.isConfigured() ? 'MOCK (no Higgsfield keys)' : 'LIVE (Higgsfield)';
  console.log('');
  console.log('  VITOUR — AI real-estate video studio');
  console.log(`  → http://${HOST}:${PORT}`);
  console.log(`  Generation: ${mode}`);
  console.log(`  Scripts:    ${openrouter.isConfigured() ? 'OpenRouter' : 'mock fallback'}`);
  console.log(`  Voice:      ${elevenlabs.isConfigured() ? 'ElevenLabs' : MOCK_MODE || !higgsfield.isConfigured() ? 'mock silence' : 'not configured'}`);
  console.log(`  ffmpeg:     ${'pending check'}`);
  console.log(`  Admin:      http://${HOST}:${PORT}/#/admin`);
  console.log('');
  stitcher.ffmpegAvailable().then((ok) => {
    if (!ok) console.warn('[stitch] ffmpeg not found — clip stitching will be unavailable until it is installed.');
  });
});

function shutdown(signal) {
  console.log(`\n[server] ${signal} — shutting down`);
  store.persistJobsNow();
  store.persistAppDataNow();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));

module.exports = app;
