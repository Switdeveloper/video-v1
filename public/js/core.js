/* VITOUR core: API client, shared workspace storage, UI primitives, helpers. */

// ── API ────────────────────────────────────────────────────────────────
export class ApiError extends Error {
  constructor(message, status = 0, code = null, detail = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.detail = detail;
  }
}

async function request(path, { method = 'GET', body, form } = {}) {
  const opts = { method, credentials: 'same-origin', headers: {} };
  if (form) {
    opts.body = form;
  } else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }

  let res;
  try {
    res = await fetch(`/api${path}`, opts);
  } catch (err) {
    throw new ApiError(`Cannot reach the VITOUR server (${err.message})`, 0, 'NETWORK');
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON response */
  }

  if (!res.ok) {
    throw new ApiError(
      data?.error?.message || `Request failed (HTTP ${res.status})`,
      res.status,
      data?.error?.code || null,
      data?.error?.detail || null
    );
  }
  return data;
}

// Streaming request for the sequential script pipeline. Reads the server's
// per-clip status events ("Writing clip n of N..." → "Clip n Complete") and
// awaits the handler for each event before processing the next — so the
// studio saves and displays every clip the moment it is generated, strictly
// one after another. Resolves with the final event payload (done/error).
async function requestEventStream(path, body, onEvent) {
  let res;
  try {
    res = await fetch(`/api${path}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  } catch (err) {
    throw new ApiError(`Cannot reach the VITOUR server (${err.message})`, 0, 'NETWORK');
  }

  // Non-streaming fallback (e.g. simplified fetch doubles): a plain JSON
  // response is treated as the final result.
  if (!res.body || typeof res.body.getReader !== 'function') {
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON response */ }
    if (!res.ok) {
      throw new ApiError(
        data?.error?.message || data?.message || `Request failed (${res.status})`,
        res.status,
        data?.error?.code || null,
        data?.error?.detail || null,
      );
    }
    const done = data && data.type ? data : { type: 'done', ...data };
    if (onEvent) await onEvent(done);
    return done;
  }

  if (!res.ok) {
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON response */ }
    throw new ApiError(
      data?.error?.message || data?.message || `Request failed (${res.status})`,
      res.status,
      data?.error?.code || null,
      data?.error?.detail || null,
    );
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let finalEvent = null;
  const handleChunk = async (chunk) => {
    const blocks = chunk.split(/\n\n+/);
    buffer = blocks.pop() || '';
    for (const block of blocks) {
      let eventName = 'message';
      const dataLines = [];
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('event:')) eventName = line.slice(6).trim();
        else if (line.startsWith('data:')) dataLines.push(line.slice(5).trim());
      }
      if (!dataLines.length) continue;
      let payload;
      try { payload = JSON.parse(dataLines.join('\n')); } catch { continue; }
      if (!payload.type) payload.type = eventName;
      finalEvent = payload;
      // Awaited: the UI update for this clip completes before the next
      // event is processed — clips display strictly one after another.
      if (onEvent) await onEvent(payload);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    await handleChunk(buffer + decoder.decode(value, { stream: true }));
  }
  await handleChunk(buffer + decoder.decode());
  return finalEvent || { type: 'done' };
}

export const api = {
  health: () => request('/health'),
  config: () => request('/config'),

  login: (password) => request('/admin/login', { method: 'POST', body: { password } }),
  logout: () => request('/admin/logout', { method: 'POST' }),
  session: () => request('/admin/session'),
  adminSettings: () => request('/admin/settings'),
  saveAdminSettings: (body) => request('/admin/settings', { method: 'PUT', body }),
  testHiggsfield: (body) => request('/admin/test/higgsfield', { method: 'POST', body }),
  testOpenrouter: (apiKey) => request('/admin/test/openrouter', { method: 'POST', body: apiKey ? { apiKey } : undefined }),
  testElevenlabs: (apiKey) => request('/admin/test/elevenlabs', { method: 'POST', body: apiKey ? { apiKey } : undefined }),
  openrouterModels: () => request('/admin/openrouter/models'),
  elevenlabsVoices: () => request('/admin/elevenlabs/voices'),
  elevenlabsModels: (fresh = false) => request(`/admin/elevenlabs/models${fresh ? '?fresh=1' : ''}`),
  adminJobs: () => request('/admin/jobs'),

  uploadMedia: (file) => {
    const form = new FormData();
    form.append('file', file, file.name || 'upload');
    return request('/media', { method: 'POST', form });
  },
  presenterVoice: (file, name = '', notes = '') => {
    const form = new FormData();
    form.append('file', file, file.name || 'presenter-sample.wav');
    form.append('name', name || 'Presenter');
    if (notes) form.append('notes', notes);
    return request('/presenter-voice', { method: 'POST', form });
  },
  clonePresenterVoice: (mediaId, name = '', notes = '') =>
    request(`/presenter-voice/${encodeURIComponent(mediaId)}/clone`, { method: 'POST', body: { name, notes } }),
  analyzeVoice: (body) => request('/voice/analyze', { method: 'POST', body }),
  script: (body) => request('/script', { method: 'POST', body }),
  // Backend-controlled sequential pipeline: server writes clips 1..N one
  // after another (each payload filtered to that scene's images, each next
  // clip starting from the previous clip's final camera + last line) and
  // streams per-clip status events for progressive UI updates.
  scriptSequence: (body, onEvent) => requestEventStream('/script/sequence', body, onEvent),
  scriptModels: () => request('/script/models'),
  analyzeImages: (body) => request('/analyze-images', { method: 'POST', body }),
  tts: (body) => request('/tts', { method: 'POST', body }),
  voices: () => request('/voices'),
  video: (body) => request('/video', { method: 'POST', body }),
  job: (id) => request(`/jobs/${encodeURIComponent(id)}`),
  cancelJob: (id) => request(`/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' }),
  stitch: (body) => request('/stitch', { method: 'POST', body }),
};

// ── Shared workspace storage ───────────────────────────────────────────
// Projects, properties, presenters and settings live on the VITOUR server
// (data/appdata.json). Every device opening the same URL sees the same data.
// The db* names are kept so the views read naturally and stay unchanged.

function dataPath(store, key) {
  const base = `/data/${encodeURIComponent(store)}`;
  return key == null ? base : `${base}/${encodeURIComponent(key)}`;
}

export async function dbGet(store, key) {
  const { item } = await request(dataPath(store, key));
  return item || null;
}

export async function dbGetAll(store) {
  const { items } = await request(dataPath(store));
  return Array.isArray(items) ? items : [];
}

export async function dbPut(store, value) {
  if (!value || !value.id) throw new Error('Cannot save a record without an id');
  const { item } = await request(dataPath(store, value.id), { method: 'PUT', body: value });
  return item;
}

export async function dbPutMany(store, values) {
  if (!Array.isArray(values) || !values.length) return [];
  const { items } = await request(`${dataPath(store)}/bulk`, {
    method: 'POST',
    body: { items: values },
  });
  return Array.isArray(items) ? items : [];
}

export async function dbDelete(store, key) {
  await request(dataPath(store, key), { method: 'DELETE' });
  return true;
}

export async function dbClear(store) {
  await request(dataPath(store), { method: 'DELETE' });
  return true;
}

// ── Legacy browser data (read-only migration helper) ───────────────────
// Earlier builds saved everything in the browser's `vitour-db` IndexedDB.
// These helpers only read that old database so Settings can move it to the
// server once; new data is never written back to the browser.
const LEGACY_DB_NAME = 'vitour-db';
const LEGACY_STORES = ['projects', 'properties', 'agents', 'settings'];

function openLegacyDatabase() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve, reject) => {
    let existed = true;
    const req = indexedDB.open(LEGACY_DB_NAME);
    req.onupgradeneeded = () => {
      existed = false;
      req.transaction.abort();
    };
    req.onsuccess = () => {
      if (!existed) {
        req.result.close();
        resolve(null);
        return;
      }
      resolve(req.result);
    };
    req.onerror = () => (existed ? reject(req.error) : resolve(null));
    req.onblocked = () => reject(new Error('Close other VITOUR tabs and try again'));
  });
}

function readLegacyStore(db, name) {
  if (!db.objectStoreNames.contains(name)) return Promise.resolve([]);
  return new Promise((resolve, reject) => {
    try {
      const req = db.transaction(name, 'readonly').objectStore(name).getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    } catch (err) {
      reject(err);
    }
  });
}

export async function getLegacyBrowserData() {
  let db;
  try {
    db = await openLegacyDatabase();
    if (!db) return { available: false, data: {}, total: 0 };
    const data = {};
    let total = 0;
    for (const name of LEGACY_STORES) {
      const rows = await readLegacyStore(db, name);
      data[name] = rows;
      total += rows.length;
    }
    return { available: total > 0, data, total };
  } catch (err) {
    return { available: false, data: {}, total: 0, error: err.message };
  } finally {
    db?.close();
  }
}

export function deleteLegacyBrowserData() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(false);
  return new Promise((resolve) => {
    const req = indexedDB.deleteDatabase(LEGACY_DB_NAME);
    req.onsuccess = () => resolve(true);
    req.onerror = () => resolve(false);
    req.onblocked = () => resolve(false);
  });
}

// ── App settings & project helpers ─────────────────────────────────────
export const DEFAULT_PREFS = {
  language: 'English',
  sceneCount: 6,
  // Optional Video Settings override: reference images grouped per scene.
  imagesPerScene: null,
  // Default whole-second duration for every anchor-paired sub-clip (locked
  // to 5–10s; see SUB_CLIP_* on the server and project.js).
  duration: 5,
  // Optional total tour length target in seconds.
  totalDuration: null,
  // OpenRouter model for script writing; blank uses the server default.
  scriptModel: '',
  tone: 'warm, confident, conversational luxury host',
  presenterMode: true,
  // Hard presenter-visibility override: when false the presenter face never
  // appears in any clip, whatever per-scene switches or defaults say.
  presenterVisible: true,
  resolution: '480p',
  aspectRatio: '16:9',
  concurrency: 1,
  // Default video styles are disabled: no style is active until the user
  // configures and selects a custom style (see customStyles below).
  videoStyle: '',
  // User-created video styles: [{ value, label, direction }]. Shared across
  // every project so a custom instruction prompt only has to be written once.
  customStyles: [],
  // User-saved image categories such as Gym: ['Gym', 'Laundry room'].
  // Shared across every project so a custom label only has to be saved once.
  customCategories: [],
  voiceProvider: 'auto',
  instructionCustom: '',
  // Multi-property / multi-presenter walkthrough system instruction: either
  // the built-in default or a saved custom override, with mandatory guardrails
  // always appended by the server.
  systemInstructionMode: 'default',
  systemInstructionCustom: '',
  // System Prompt Manager library shared across projects. The selected prompt
  // (systemPromptId) overrides the built-in instruction when mode is custom.
  systemPrompts: [],
  systemPromptId: '',
  // Presenter clips get a silent walk-in before the voiceover and a short tail
  // after it, so the edit matches the physical movement through the room.
  walkLead: 1,
  walkTail: 0.6,
};

export async function getAppSettings() {
  return { ...DEFAULT_PREFS, ...((await dbGet('settings', 'app')) || {}) };
}

export async function saveAppSettings(patch) {
  const next = { ...(await getAppSettings()), ...patch, id: 'app' };
  await dbPut('settings', next);
  return next;
}

export function newProject(overrides = {}) {
  const ts = new Date().toISOString();
  return {
    id: uid(),
    title: 'Untitled tour',
    status: 'draft',
    step: 1,
    createdAt: ts,
    updatedAt: ts,
    propertyId: null,
    agentId: null,
    script: {
      settings: { ...DEFAULT_PREFS },
      scenes: [],
    },
    voice: {},
    clips: {},
    uploads: {},
    paused: false,
    stitched: null,
    ...overrides,
  };
}

export async function saveProject(project) {
  project.updatedAt = new Date().toISOString();
  await dbPut('projects', project);
  return project;
}

export function projectStats(project) {
  const scenes = project.script?.scenes || [];
  const clips = project.clips || {};
  // Each scene is rendered as one or more anchor-paired sub-clips.
  // Legacy projects without subclips no longer exist (they were migrated to
  // sub-clips); therefore only the sub-clips of existing scenes contribute to
  // the beat count below.
  const beats = [];
  for (const scene of scenes) {
    const subs = Array.isArray(scene?.subclips) ? scene.subclips.filter((sub) => sub && typeof sub === 'object') : [];
    if (subs.length) {
      subs.forEach((sub) => beats.push(clips[sub.id] || ''));
    }
  }
  const done = beats.filter((clip) => clip?.status === 'completed').length;
  const failed = beats.filter((clip) => ['failed', 'nsfw'].includes(clip?.status)).length;
  const total = beats.length;
  const percent = total ? Math.round((done / total) * 100) : 0;
  return { total, done, failed, percent };
}

export function deriveStatus(project) {
  if (project.status === 'completed') return 'completed';
  if (project.paused) return 'paused';
  const stats = projectStats(project);
  if (stats.total && stats.done === stats.total) return 'completed';
  if (Object.values(project.clips || {}).some((c) => ['queued', 'processing', 'in_progress'].includes(c.status))) return 'generating';
  if (project.status === 'generating') return 'generating';
  if (project.script?.scenes?.length) return 'ready';
  return project.status || 'draft';
}

// ── Media / files ──────────────────────────────────────────────────────
export function dataUrlToBlob(dataUrl) {
  const [meta, base64] = String(dataUrl).split(',');
  const mime = (meta.match(/data:([^;]+)/) || [, 'application/octet-stream'])[1];
  const binary = atob(base64 || '');
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Blob([bytes], { type: mime });
}

function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('Could not read image'));
    img.src = src;
  });
}

export async function fileToDataUrl(file, maxDim = 1600, quality = 0.85) {
  let source;
  let width;
  let height;
  try {
    source = await createImageBitmap(file, { imageOrientation: 'from-image' });
    width = source.width;
    height = source.height;
  } catch {
    const url = URL.createObjectURL(file);
    source = await loadImage(url);
    width = source.naturalWidth;
    height = source.naturalHeight;
    URL.revokeObjectURL(url);
  }
  const scale = Math.min(1, maxDim / Math.max(width, height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  source.close?.();
  return canvas.toDataURL('image/jpeg', quality);
}

export function downloadText(filename, text, type = 'text/plain') {
  const blob = new Blob([text], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

export function downloadUrl(filename, url) {
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  a.target = '_blank';
  a.rel = 'noopener';
  a.click();
}

// ── Formatting ─────────────────────────────────────────────────────────
export function esc(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function uid() {
  if (crypto.randomUUID) return crypto.randomUUID();
  return 'id-' + Math.random().toString(36).slice(2) + Date.now().toString(36);
}

export function fmtDate(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
  } catch {
    return '—';
  }
}

export function fmtDateTime(iso) {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  } catch {
    return '—';
  }
}

export function fmtRelative(iso) {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.round(diff / 60000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return fmtDate(iso);
}

export function fmtDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

export function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

export function wordCount(text) {
  return String(text || '').trim().split(/\s+/).filter(Boolean).length;
}

export function estimateSeconds(text) {
  return Math.round((wordCount(text) / 2.4) * 10) / 10;
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

// ── Icons ──────────────────────────────────────────────────────────────
const ICONS = {
  dashboard: '<rect x="3" y="3" width="7" height="9" rx="1.5"/><rect x="14" y="3" width="7" height="5" rx="1.5"/><rect x="14" y="12" width="7" height="9" rx="1.5"/><rect x="3" y="16" width="7" height="5" rx="1.5"/>',
  film: '<rect x="2.5" y="4" width="19" height="16" rx="2"/><path d="M7 4v16M17 4v16M2.5 9h4.5M2.5 15h4.5M17 9h4.5M17 15h4.5"/>',
  home: '<path d="M3 10.5 12 3l9 7.5"/><path d="M5 9.5V21h14V9.5"/><path d="M9.5 21v-6h5v6"/>',
  users: '<circle cx="9" cy="8" r="3.2"/><path d="M2.8 20c.5-3.4 3-5.4 6.2-5.4s5.7 2 6.2 5.4"/><circle cx="17.5" cy="9" r="2.4"/><path d="M16 14.7c2.6.2 4.5 1.9 4.9 4.4"/>',
  user: '<circle cx="12" cy="8" r="3.6"/><path d="M4.5 21c.6-4 3.7-6.3 7.5-6.3s6.9 2.3 7.5 6.3"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.7 1.7 0 0 0 .34 1.87l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06A1.7 1.7 0 0 0 15 19.4a1.7 1.7 0 0 0-1 1.55V21a2 2 0 1 1-4 0v-.09A1.7 1.7 0 0 0 9 19.4a1.7 1.7 0 0 0-1.87.34l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.7 1.7 0 0 0 4.6 15a1.7 1.7 0 0 0-1.55-1H3a2 2 0 1 1 0-4h.09A1.7 1.7 0 0 0 4.6 9a1.7 1.7 0 0 0-.34-1.87l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.7 1.7 0 0 0 9 4.6a1.7 1.7 0 0 0 1-1.55V3a2 2 0 1 1 4 0v.09a1.7 1.7 0 0 0 1 1.55 1.7 1.7 0 0 0 1.87-.34l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06A1.7 1.7 0 0 0 19.4 9c.2.6.78 1 1.55 1H21a2 2 0 1 1 0 4h-.09a1.7 1.7 0 0 0-1.51 1z"/>',
  shield: '<path d="M12 3 5 6v5.5c0 4.5 3 7.7 7 9.5 4-1.8 7-5 7-9.5V6z"/><path d="m9 12 2 2 4-4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  play: '<path d="m7 4 13 8-13 8z"/>',
  pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5"/><path d="M4 15v4a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-4"/>',
  mic: '<rect x="9" y="2.5" width="6" height="11" rx="3"/><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M9 21h6"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/><path d="M10 11v5M14 11v5"/>',
  edit: '<path d="M4 20h4l10.5-10.5a2.1 2.1 0 0 0-3-3L5 17v3z"/><path d="m13.5 6.5 3 3"/>',
  left: '<path d="M15 5l-7 7 7 7"/>',
  right: '<path d="m9 5 7 7-7 7"/>',
  up: '<path d="m6 14 6 -6 6 6"/>',
  down: '<path d="m6 10 6 6 6 -6"/>',
  check: '<path d="m5 12 4.5 4.5L19 7"/>',
  sparkles: '<path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6z"/><path d="M18.5 15.5 19.4 18l2.1.9-2.1.9-.9 2.2-.9-2.2-2.1-.9 2.1-.9z"/><path d="M5 15l.7 1.8L7.5 17.5l-1.8.7L5 20l-.7-1.8L2.5 17.5l1.8-.7z"/>',
  download: '<path d="M12 4v12M7 11l5 5 5-5"/><path d="M4 19h16"/>',
  link: '<path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.3"/><path d="M20 4v7h-7"/>',
  alert: '<path d="M12 3 2.5 20h19z"/><path d="M12 9v5M12 17.5v.1"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9.5" r="1.6"/><path d="m3.5 18 5-5 4 4 3-3 5 5"/>',
  wand: '<path d="m4 20 11-11M14 4l1 2 2 1-2 1-1 2-1-2-2-1 2-1z"/><path d="M18 12l.7 1.4 1.4.6-1.4.6L18 16l-.7-1.4-1.4-.6 1.4-.6z"/>',
  layers: '<path d="m12 3 9 5-9 5-9-5z"/><path d="m3 13 9 5 9-5"/><path d="m3 17 9 5 9-5"/>',
  key: '<circle cx="8" cy="15" r="4"/><path d="m11 12 8-8M17 6l3 3M14 9l2 2"/>',
  lock: '<rect x="4.5" y="10" width="15" height="10.5" rx="2"/><path d="M8 10V7.5a4 4 0 0 1 8 0V10"/>',
  logout: '<path d="M14 4h5a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1h-5"/><path d="M10 8l-4 4 4 4M6 12h9"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 5 5"/>',
  x: '<path d="M6 6l12 12M18 6 6 18"/>',
  video: '<rect x="2.5" y="6" width="13" height="12" rx="2"/><path d="m15.5 10 6-3v10l-6-3z"/>',
  scissors: '<circle cx="6" cy="6" r="2.7"/><circle cx="6" cy="18" r="2.7"/><path d="M8.3 7.8 20 19M8.3 16.2 20 5"/>',
  copy: '<rect x="8" y="8" width="12" height="12" rx="2"/><path d="M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3"/>',
  external: '<path d="M14 4h6v6M20 4l-9 9"/><path d="M19 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1h5"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13"/><path d="M3.5 6h.1M3.5 12h.1M3.5 18h.1"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8v.1"/>',
  zap: '<path d="M13 2 4 14h6l-1 8 9-12h-6z"/>',
  star: '<path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2L12 17.3 6.4 20.2l1.1-6.2L3 9.6l6.2-.9z"/>',
  dot: '<circle cx="12" cy="12" r="3"/>',
  'chevron-up': '<path d="M7 14l5-5 5 5"/>',
  'chevron-down': '<path d="M7 10l5 5 5-5"/>',
  'chevron-left': '<path d="M14 7l-5 5 5 5"/>',
  'chevron-right': '<path d="M10 7l5 5-5 5"/>',
  music: '<path d="M9 18V6l10-2v12"/><circle cx="6.5" cy="18" r="2.5"/><circle cx="16.5" cy="16" r="2.5"/>',
  globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.5 4 5.7 4 9s-1.5 6.5-4 9c-2.5-2.5-4-5.7-4-9s1.5-6.5 4-9z"/>',
};

export function icon(name, cls = 'icon') {
  const body = ICONS[name] || ICONS.dot;
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
}

// ── Toasts / modals ────────────────────────────────────────────────────
export function toast(message, type = 'info', ms = 4200) {
  const root = document.getElementById('toast-root');
  if (!root) return;
  const el = document.createElement('div');
  el.className = `toast-item ${type}`;
  const iconName = type === 'ok' ? 'check' : type === 'err' ? 'alert' : 'info';
  el.innerHTML = `${icon(iconName)}<div>${esc(message)}</div>`;
  root.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .2s, transform .2s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 220);
  }, ms);
}

export function openModal({ title, body, footer = '', wide = false, onMount, onClose } = {}) {
  const root = document.getElementById('modal-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'modal-backdrop';
  backdrop.innerHTML = `
    <div class="modal ${wide ? 'wide' : ''}" role="dialog" aria-modal="true" aria-label="${esc(title || 'Dialog')}">
      <div class="modal-head">
        <h3 class="modal-title">${esc(title || '')}</h3>
        <button type="button" class="modal-close" data-close aria-label="Close">${icon('x')}</button>
      </div>
      <div class="modal-body">${body || ''}</div>
      ${footer ? `<div class="modal-foot">${footer}</div>` : ''}
    </div>`;
  document.body.style.overflow = 'hidden';

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    document.removeEventListener('keydown', onKey);
    document.body.style.overflow = '';
    backdrop.remove();
    onClose?.();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };

  backdrop.addEventListener('click', (e) => {
    if (e.target === backdrop) close();
  });
  backdrop.querySelector('[data-close]').addEventListener('click', close);
  document.addEventListener('keydown', onKey);
  root.appendChild(backdrop);

  onMount?.(backdrop, close);
  setTimeout(() => {
    const focusable = backdrop.querySelector('input:not([type=hidden]), textarea, select, button');
    focusable?.focus({ preventScroll: true });
  }, 30);

  return { root: backdrop, close };
}

export function confirmDialog({ title = 'Are you sure?', message = '', confirmLabel = 'Confirm', danger = false } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    const { root } = openModal({
      title,
      body: `<p class="muted" style="font-size:13px">${esc(message)}</p>`,
      footer: `<button class="btn" data-no>Cancel</button><button class="btn ${danger ? 'btn-danger' : 'btn-accent'}" data-yes>${esc(confirmLabel)}</button>`,
      onClose: () => {
        if (!settled) {
          settled = true;
          resolve(false);
        }
      },
      onMount: (modal, close) => {
        modal.querySelector('[data-no]').addEventListener('click', () => {
          settled = true;
          close();
          resolve(false);
        });
        modal.querySelector('[data-yes]').addEventListener('click', () => {
          settled = true;
          close();
          resolve(true);
        });
        modal.querySelector('[data-yes]').focus();
      },
    });
    void root;
  });
}

// ── Misc ────────────────────────────────────────────────────────────────
export function go(path) {
  window.location.hash = `#${path}`;
}

export function currentRoute() {
  const hash = window.location.hash.replace(/^#/, '') || '/';
  return hash.startsWith('/') ? hash : `/${hash}`;
}

export function statusBadge(status, { mock = false } = {}) {
  const label = String(status || 'draft').replace(/_/g, ' ');
  return `<span class="badge ${esc(status || 'draft')}"><span class="dot"></span>${esc(label)}</span>${mock ? '<span class="badge mock">mock</span>' : ''}`;
}

export function debounce(fn, ms = 250) {
  let timer;
  return (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), ms);
  };
}

export function objectUrl(blob) {
  return URL.createObjectURL(blob);
}

export function safeFileName(name, fallback = 'tour') {
  return (
    String(name || fallback)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || fallback
  );
}

export function aspectClass(ratio) {
  if (ratio === '9:16') return 'ratio-portrait';
  if (ratio === '1:1') return 'ratio-square';
  return 'ratio-wide';
}

export function emptyState({ iconName = 'film', title, message, action = '' }) {
  return `<div class="empty">
    <div class="empty-icon">${icon(iconName)}</div>
    <h3>${esc(title)}</h3>
    <p>${esc(message)}</p>
    ${action}
  </div>`;
}
