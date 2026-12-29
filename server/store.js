'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// Keep DATA_DIR and APP_SECRET consistent for every entrypoint (server, tests,
// maintenance scripts), not only when server/index.js is the process root.
require('./env').loadEnv();

const ROOT = path.join(__dirname, '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const STITCH_DIR = path.join(DATA_DIR, 'stitch');

for (const dir of [DATA_DIR, UPLOAD_DIR, STITCH_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

function atomicWrite(file, text, mode) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, text, mode ? { mode } : undefined);
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function id() {
  return crypto.randomUUID();
}

function now() {
  return new Date().toISOString();
}

// ── Vault: AES-256-GCM encryption for provider credentials ─────────────
const SECRET_FILE = path.join(DATA_DIR, '.appsecret');
const VAULT_FILE = path.join(DATA_DIR, 'vault.json');

function readAppSecret({ create = false } = {}) {
  if (process.env.APP_SECRET) return process.env.APP_SECRET;
  if (fs.existsSync(SECRET_FILE)) return fs.readFileSync(SECRET_FILE, 'utf8').trim();
  if (!create) return null;
  const secret = crypto.randomBytes(32).toString('hex');
  atomicWrite(SECRET_FILE, secret, 0o600);
  console.warn('[vault] APP_SECRET not set — generated data/.appsecret. Back up this file; without it the vault cannot be decrypted.');
  return secret;
}

function deriveVaultKey(secret) {
  return crypto.scryptSync(secret, 'vitour-vault-v1', 32);
}

let vaultKeyCache = null;
function vaultKey() {
  if (!vaultKeyCache) {
    const secret = readAppSecret({ create: false });
    if (!secret) {
      const err = new Error('Vault encryption secret is missing');
      err.code = 'VAULT_LOCKED';
      throw err;
    }
    vaultKeyCache = deriveVaultKey(secret);
  }
  return vaultKeyCache;
}

function encryptJson(obj, key = vaultKey()) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return {
    v: 1,
    iv: iv.toString('base64'),
    tag: cipher.getAuthTag().toString('base64'),
    data: data.toString('base64'),
  };
}

function decryptJson(doc, key = vaultKey()) {
  const decipher = crypto.createDecipheriv(
    'aes-256-gcm',
    key,
    Buffer.from(doc.iv, 'base64')
  );
  decipher.setAuthTag(Buffer.from(doc.tag, 'base64'));
  const out = Buffer.concat([
    decipher.update(Buffer.from(doc.data, 'base64')),
    decipher.final(),
  ]);
  return JSON.parse(out.toString('utf8'));
}

// Higgsfield credentials are a key ID plus a secret. Accept the combined
// "key-id:secret" form (the HF_KEY env / dashboard copy format) and store the
// pair separately so Authorization headers are always valid.
function normaliseHiggsfield(value) {
  if (!value || typeof value !== 'object') return null;
  let keyId = String(value.keyId == null ? '' : value.keyId).trim();
  let keySecret = String(value.keySecret == null ? '' : value.keySecret).trim();

  // A Higgsfield key is a key ID plus a 64-char hex secret, and the console
  // also shows the combined "key-id:secret" form. Split it wherever it was
  // pasted so Authorization headers always contain exactly one pair.
  if (keyId.includes(':')) {
    const at = keyId.indexOf(':');
    keySecret = keyId.slice(at + 1).trim() || keySecret;
    keyId = keyId.slice(0, at).trim();
  }
  if (keySecret.includes(':')) {
    const at = keySecret.indexOf(':');
    const idPart = keySecret.slice(0, at).trim();
    const secPart = keySecret.slice(at + 1).trim();
    if (idPart && secPart) {
      keyId = idPart;
      keySecret = secPart;
    }
  }

  return keyId && keySecret ? { keyId, keySecret } : null;
}

let secretsCache = null;
let vaultState = 'empty';
let vaultError = '';

function vaultStatus() {
  if (!secretsCache) loadSecrets();
  return {
    state: vaultState,
    locked: vaultState === 'locked',
    error: vaultError,
    secretFile: Boolean(process.env.APP_SECRET) || fs.existsSync(SECRET_FILE),
  };
}

function loadSecrets() {
  if (secretsCache) return secretsCache;
  secretsCache = {};

  const doc = readJson(VAULT_FILE, null);
  if (doc && doc.v === 1) {
    const secret = readAppSecret({ create: false });
    if (!secret) {
      vaultState = 'locked';
      vaultError = 'data/.appsecret is missing, so the saved provider keys cannot be decrypted. Re-enter each provider key below to create a new vault.';
      console.error(`[vault] ${vaultError}`);
    } else {
      try {
        secretsCache = decryptJson(doc, deriveVaultKey(secret));
        vaultState = 'ready';
      } catch (err) {
        vaultState = 'locked';
        vaultError = `The saved provider keys cannot be decrypted (${err.message}). Re-enter each provider key below to create a new vault.`;
        console.error(`[vault] ${vaultError}`);
      }
    }
  } else if (doc) {
    vaultState = 'locked';
    vaultError = 'vault.json has an unsupported format. Re-enter each provider key below to create a new vault.';
    console.error(`[vault] ${vaultError}`);
  } else {
    vaultState = 'empty';
  }

  // First-run / recovery seeding from environment variables.
  const combined = String(process.env.HF_API_KEY || '');
  const combinedAt = combined.indexOf(':');
  const envHiggsfield = normaliseHiggsfield({
    keyId: process.env.HF_API_KEY_ID || (combinedAt > 0 ? combined.slice(0, combinedAt) : ''),
    keySecret: process.env.HF_API_KEY_SECRET || (combinedAt > 0 ? combined.slice(combinedAt + 1) : ''),
  });
  if (!secretsCache.higgsfield && envHiggsfield) secretsCache.higgsfield = envHiggsfield;
  if (!secretsCache.openrouter && process.env.OPENROUTER_API_KEY) {
    secretsCache.openrouter = { apiKey: process.env.OPENROUTER_API_KEY };
  }
  if (!secretsCache.elevenlabs && process.env.ELEVENLABS_API_KEY) {
    secretsCache.elevenlabs = { apiKey: process.env.ELEVENLABS_API_KEY };
  }

  if (secretsCache.higgsfield) {
    const hf = normaliseHiggsfield(secretsCache.higgsfield);
    if (hf) secretsCache.higgsfield = hf;
    else delete secretsCache.higgsfield;
  }
  return secretsCache;
}

function saveSecrets(next) {
  const payload = { ...(next || {}) };
  if (payload.higgsfield) {
    const hf = normaliseHiggsfield(payload.higgsfield);
    if (hf) payload.higgsfield = hf;
    else delete payload.higgsfield;
  }

  // Always derive from the current secret file. Using a cached key here can
  // silently create a vault that becomes unreadable after a restart.
  const key = deriveVaultKey(readAppSecret({ create: true }));
  secretsCache = payload;
  atomicWrite(VAULT_FILE, JSON.stringify(encryptJson(payload, key), null, 2), 0o600);
  vaultKeyCache = key;
  vaultState = 'ready';
  vaultError = '';
  return payload;
}

function updateSecrets(patch) {
  const cur = JSON.parse(JSON.stringify(loadSecrets()));
  for (const [provider, values] of Object.entries(patch || {})) {
    if (values === null || values === undefined) {
      delete cur[provider];
      continue;
    }
    cur[provider] = { ...(cur[provider] || {}) };
    for (const [key, value] of Object.entries(values)) {
      if (value === null || value === '') delete cur[provider][key];
      else cur[provider][key] = value;
    }
    if (!Object.keys(cur[provider]).length) delete cur[provider];
  }
  if (cur.higgsfield) {
    const hf = normaliseHiggsfield(cur.higgsfield);
    if (hf) cur.higgsfield = hf;
    else delete cur.higgsfield;
  }
  saveSecrets(cur);
  return cur;
}

function maskSecret(value, visible = 4) {
  if (!value) return '';
  const str = String(value);
  return str.length <= visible ? '••••' : `••••${str.slice(-visible)}`;
}

// ── Model registry (not secret, admin editable) ────────────────────────
const DEFAULT_MODELS = {
  script: {
    provider: 'openrouter',
    // Premium default chosen for strong spatial/instruction reasoning. The
    // legacy openrouter/free value is migrated automatically below.
    model: 'anthropic/claude-sonnet-5',
    // Extra OpenRouter model IDs tried, in order, when the selected model is
    // rate-limited or unavailable. The configured default model is always
    // appended by the script writer's fallback chain.
    fallbackModels: [],
    temperature: 0.7,
    maxTokens: 4096,
  },
  imageAnalysis: {
    provider: 'openrouter',
    // Vision model used to label property photos before script writing.
    model: 'google/gemini-3.5-flash-lite',
    fallbackModels: ['google/gemini-3.8-flash', 'google/gemini-3.5-flash', 'inclusionai/lingsante-3.1-air-vl'],
  },
  video: {
    provider: 'higgsfield',
    // Seedance 2.5 is the lip-sync capable workflow (audio reference).
    referenceEndpoint: 'bytedance/seedance-2.5/reference-to-video',
    imageEndpoint: 'bytedance/seedance-2.5/image-to-video',
    textEndpoint: 'bytedance/seedance-2.5/text-to-video',
    resolution: '480p',
    bitrateMode: 'high',
    duration: 5,
    aspectRatio: '16:9',
  },
  voice: {
    provider: 'elevenlabs',
    model: 'eleven_multilingual_v2',
    // Tried in order when the selected model is blocked or missing from the plan.
    fallbackModels: ['eleven_multilingual_v2', 'eleven_turbo_v2_5', 'eleven_flash_v2_5'],
    voiceId: '21m00Tcm4TlvDq8ikWAM', // ElevenLabs "Rachel"
    stability: 0.5,
    similarityBoost: 0.75,
    style: 0,
    speakerBoost: true,
  },
};

function deepMerge(base, patch) {
  if (Array.isArray(patch)) return patch.slice();
  if (patch && typeof patch === 'object') {
    const out = { ...(base && typeof base === 'object' ? base : {}) };
    for (const [key, value] of Object.entries(patch)) {
      out[key] = deepMerge(out[key], value);
    }
    return out;
  }
  return patch === undefined ? base : patch;
}

const MODELS_FILE = path.join(DATA_DIR, 'models.json');
let modelsCache = null;

// Resolutions the user may pick in the rendering menu. 480p is the default;
// the other values stay available so the user can trade cost for quality.
const ALLOWED_RESOLUTIONS = ['480p', '720p', '1080p', '4K'];

// Apply product-level defaults that must stay consistent even for installs with
// an existing models.json: upgrade the old free script model and keep the
// default render resolution at 480p (user-selectable alternatives are kept).
function normaliseModels(models) {
  const next = models && typeof models === 'object' ? models : {};
  next.script = { ...(next.script || {}) };
  if (!next.script.model || String(next.script.model).trim() === '' || next.script.model === 'openrouter/free') {
    next.script.model = DEFAULT_MODELS.script.model;
  }
  next.video = { ...(next.video || {}) };
  if (!ALLOWED_RESOLUTIONS.includes(next.video.resolution)) {
    next.video.resolution = '480p';
  }
  return next;
}

function getModels() {
  if (!modelsCache) {
    modelsCache = normaliseModels(deepMerge(DEFAULT_MODELS, readJson(MODELS_FILE, {})));
  }
  return modelsCache;
}

function saveModels(patch) {
  modelsCache = normaliseModels(deepMerge(getModels(), patch || {}));
  atomicWrite(MODELS_FILE, JSON.stringify(modelsCache, null, 2));
  return modelsCache;
}

// ── Jobs ───────────────────────────────────────────────────────────────
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const TERMINAL = new Set(['completed', 'failed', 'canceled', 'nsfw']);
let jobs = readJson(JOBS_FILE, {});
let jobSaveTimer = null;

function persistJobsNow() {
  if (jobSaveTimer) {
    clearTimeout(jobSaveTimer);
    jobSaveTimer = null;
  }
  atomicWrite(JOBS_FILE, JSON.stringify(jobs, null, 2));
}

function persistJobsSoon() {
  if (jobSaveTimer) return;
  jobSaveTimer = setTimeout(() => {
    jobSaveTimer = null;
    try {
      atomicWrite(JOBS_FILE, JSON.stringify(jobs, null, 2));
    } catch (err) {
      console.error('[jobs] persist failed:', err.message);
    }
  }, 250);
  jobSaveTimer.unref?.();
}

function createJob(job) {
  const record = {
    id: job.id || id(),
    status: 'queued',
    createdAt: now(),
    updatedAt: now(),
    ...job,
  };
  jobs[record.id] = record;
  persistJobsSoon();
  return record;
}

function updateJob(jobId, patch) {
  const job = jobs[jobId];
  if (!job) return null;
  Object.assign(job, patch, { updatedAt: now() });
  persistJobsSoon();
  return job;
}

function getJob(jobId) {
  return jobs[jobId] || null;
}

function listJobs(limit = 100) {
  return Object.values(jobs)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
    .slice(0, limit);
}

function isTerminal(status) {
  return TERMINAL.has(status);
}

function pruneJobs(maxAgeDays = 14) {
  const cutoff = Date.now() - maxAgeDays * 864e5;
  let changed = false;
  for (const [jobId, job] of Object.entries(jobs)) {
    if (isTerminal(job.status) && new Date(job.updatedAt).getTime() < cutoff) {
      delete jobs[jobId];
      changed = true;
    }
  }
  if (changed) persistJobsNow();
}

// ── Media metadata ─────────────────────────────────────────────────────
const MEDIA_FILE = path.join(DATA_DIR, 'media.json');
let media = readJson(MEDIA_FILE, {});

function persistMediaSoon() {
  setTimeout(() => {
    try {
      atomicWrite(MEDIA_FILE, JSON.stringify(media, null, 2));
    } catch (err) {
      console.error('[media] persist failed:', err.message);
    }
  }, 100).unref?.();
}

function addMedia(record) {
  media[record.id] = record;
  persistMediaSoon();
  return record;
}

function getMedia(mediaId) {
  return media[mediaId] || null;
}

function updateMedia(mediaId, patch) {
  const record = media[mediaId];
  if (!record) return null;
  Object.assign(record, patch);
  persistMediaSoon();
  return record;
}

function findMediaByPath(urlPath) {
  return Object.values(media).find((m) => m.url === urlPath || `/media/${m.filename}` === urlPath) || null;
}

function listMedia() {
  return Object.values(media);
}

// ── Shared workspace data (projects, properties, presenters, settings) ─
// Stored on the server so every device opening the same VITOUR URL sees the
// same workspace. Each collection is an id-keyed map inside appdata.json.
const DATA_FILE = path.join(DATA_DIR, 'appdata.json');
const DATA_COLLECTIONS = ['projects', 'properties', 'agents', 'settings'];
const DATA_COLLECTION_SET = new Set(DATA_COLLECTIONS);
const RECORD_ID_RE = /^[A-Za-z0-9._:-]{1,200}$/;

function blankData() {
  const out = {};
  for (const name of DATA_COLLECTIONS) out[name] = Object.create(null);
  return out;
}

let appData = null;

function loadAppData() {
  if (appData) return appData;
  appData = blankData();
  const raw = readJson(DATA_FILE, null);
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    for (const name of DATA_COLLECTIONS) {
      const rows = raw[name];
      if (!rows || typeof rows !== 'object' || Array.isArray(rows)) continue;
      for (const [key, value] of Object.entries(rows)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          appData[name][key] = value;
        }
      }
    }
  }
  return appData;
}

function persistAppDataNow() {
  atomicWrite(DATA_FILE, JSON.stringify(loadAppData(), null, 2));
}

function assertCollection(collection) {
  if (!DATA_COLLECTION_SET.has(collection)) {
    const err = new Error('Unknown data collection');
    err.status = 404;
    err.code = 'UNKNOWN_COLLECTION';
    throw err;
  }
  return collection;
}

function assertRecordId(recordId) {
  const value = String(recordId == null ? '' : recordId).trim();
  if (!RECORD_ID_RE.test(value)) {
    const err = new Error('Invalid record id');
    err.status = 400;
    err.code = 'INVALID_ID';
    throw err;
  }
  return value;
}

function assertRecord(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    const err = new Error('Record must be a JSON object');
    err.status = 400;
    err.code = 'INVALID_RECORD';
    throw err;
  }
  return record;
}

function listRecords(collection) {
  assertCollection(collection);
  return Object.values(loadAppData()[collection]);
}

function getRecord(collection, recordId) {
  assertCollection(collection);
  return loadAppData()[collection][assertRecordId(recordId)] || null;
}

function putRecord(collection, record) {
  assertCollection(collection);
  assertRecord(record);
  const key = assertRecordId(record.id);
  const saved = { ...record, id: key };
  loadAppData()[collection][key] = saved;
  persistAppDataNow();
  return saved;
}

function putRecords(collection, records) {
  assertCollection(collection);
  if (!Array.isArray(records)) {
    const err = new Error('Records must be an array');
    err.status = 400;
    err.code = 'INVALID_RECORD';
    throw err;
  }
  const staged = records.map((record) => {
    assertRecord(record);
    const key = assertRecordId(record.id);
    return [key, { ...record, id: key }];
  });
  for (const [key, saved] of staged) loadAppData()[collection][key] = saved;
  if (staged.length) persistAppDataNow();
  return staged.map(([, saved]) => saved);
}

function deleteRecord(collection, recordId) {
  assertCollection(collection);
  const key = assertRecordId(recordId);
  const rows = loadAppData()[collection];
  const existed = Object.prototype.hasOwnProperty.call(rows, key);
  if (existed) {
    delete rows[key];
    persistAppDataNow();
  }
  return existed;
}

function clearCollection(collection) {
  assertCollection(collection);
  const count = Object.keys(loadAppData()[collection]).length;
  loadAppData()[collection] = Object.create(null);
  if (count) persistAppDataNow();
  return count;
}

function exportAppData() {
  const data = loadAppData();
  const out = {};
  for (const name of DATA_COLLECTIONS) {
    out[name] = Object.values(data[name]);
  }
  return out;
}

module.exports = {
  DATA_COLLECTIONS,
  listRecords,
  getRecord,
  putRecord,
  putRecords,
  deleteRecord,
  clearCollection,
  exportAppData,
  persistAppDataNow,
  ROOT,
  DATA_DIR,
  UPLOAD_DIR,
  STITCH_DIR,
  id,
  now,
  atomicWrite,
  readJson,
  loadSecrets,
  updateSecrets,
  saveSecrets,
  vaultStatus,
  normaliseHiggsfield,
  maskSecret,
  getModels,
  saveModels,
  DEFAULT_MODELS,
  createJob,
  updateJob,
  getJob,
  listJobs,
  persistJobsNow,
  isTerminal,
  pruneJobs,
  addMedia,
  getMedia,
  updateMedia,
  findMediaByPath,
  listMedia,
  TERMINAL,
};
