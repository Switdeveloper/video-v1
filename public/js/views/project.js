import {
  api,
  dbGet,
  dbGetAll,
  saveProject,
  getAppSettings,
  saveAppSettings,
  projectStats,
  deriveStatus,
  statusBadge,
  esc,
  icon,
  toast,
  confirmDialog,
  openModal,
  fmtDuration,
  fmtBytes,
  wordCount,
  estimateSeconds,
  clamp,
  dataUrlToBlob,
  downloadText,
  safeFileName,
  go,
  uid,
} from '../core.js';
import { propertyModal, agentModal } from '../forms.js';
import { VoiceRecorder, audioFileToWav, microphoneStatus } from '../voice.js';

const STEPS = [
  { n: 1, name: 'Property', icon: 'home', key: 'property' },
  { n: 2, name: 'Presenter', icon: 'users', key: 'presenter' },
  { n: 3, name: 'Images', icon: 'image', key: 'images' },
  { n: 4, name: 'Script', icon: 'edit', key: 'script' },
  { n: 5, name: 'Voice', icon: 'mic', key: 'voice' },
  { n: 6, name: 'Generate', icon: 'sparkles', key: 'generate' },
  { n: 7, name: 'Export', icon: 'film', key: 'export' },
];

const ACTIVE_STATUSES = ['submitting', 'queued', 'processing', 'in_progress'];
const IMAGE_ANALYSIS_LIMIT = 32;
const ROOM_LABELS = [
  'Exterior', 'Front', 'Backyard', 'Interior', 'Living room', 'Dining room', 'Kitchen',
  'Bedroom', 'Bathroom', 'Toilet', 'Staircase', 'Hallway', 'Balcony', 'Garage', 'Pool', 'Office',
];
const MAX_CUSTOM_CATEGORIES = 40;
const MAX_CATEGORY_NAME_LENGTH = 60;

function cleanCategoryName(value) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_CATEGORY_NAME_LENGTH);
}

// Provider clip durations are whole seconds. Round any requested length up
// (never shorten narration) after removing binary floating-point noise, then
// keep it inside the 4–30s window.
function wholeClipSeconds(value, fallback = 8) {
  const n = Number(value);
  const seconds = Number.isFinite(n) && n > 0 ? n : Number(fallback) || 8;
  return clamp(Math.ceil(Math.round(seconds * 100) / 100), 4, 30);
}

// Saved custom categories are shared workspace settings. Keep them clean,
// unique (case-insensitive), and never duplicate a built-in room label.
function normaliseCustomCategories(raw) {
  const seen = new Set(ROOM_LABELS.map((label) => label.toLowerCase()));
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const rawLabel = typeof item === 'string' ? item : item?.label || item?.name || item?.value || '';
    const label = cleanCategoryName(rawLabel);
    if (!label) continue;
    const key = label.toLowerCase();
    if (key === '__custom__' || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= MAX_CUSTOM_CATEGORIES) break;
  }
  return out;
}
// Canonical walkthrough order for fresh scene plans: establish outside, move
// through the shared living spaces, then private rooms and finally outdoor living.
const WALKTHROUGH_ORDER = [
  'front', 'exterior', 'hallway', 'staircase', 'living room', 'dining room', 'kitchen',
  'office', 'bedroom', 'bathroom', 'toilet', 'balcony', 'garage', 'pool', 'backyard', 'interior',
];
const WALKTHROUGH_RANK = new Map(WALKTHROUGH_ORDER.map((label, index) => [label, index]));
const ANALYSIS_BATCH_SIZE = 8;
const ANALYSIS_MAX_DIMENSION = 900;
const ANALYSIS_JPEG_QUALITY = 0.78;
const ANALYSIS_FALLBACK_LABELS = [
  'Front', 'Exterior', 'Living room', 'Kitchen', 'Dining room', 'Bedroom',
  'Bathroom', 'Backyard', 'Hallway', 'Office', 'Balcony', 'Garage', 'Pool', 'Staircase', 'Toilet', 'Interior',
];

// Default video styles are disabled. Script generation executes exclusively
// using the user-configured custom style and its designated prompt (see
// customStyleList / activeCustomGuide); no built-in preset is ever offered
// or applied.

// Fixed 30-second director cut: 0:00–0:08 arrival anchor, 0:08 slow pan into the
// next category, 0:18 flow into the adjoining category, 0:25 hallway exit.
const TIMESTAMPED_BEATS = [
  { start: 0, end: 8, role: 'arrival', camera: 'steady anchor frame on the arrival category' },
  { start: 8, end: 18, role: 'features', camera: 'slow pan into the next category' },
  { start: 18, end: 25, role: 'adjoining', camera: 'fluid move into the adjoining category' },
  { start: 25, end: 30, role: 'exit', camera: 'clean exit through the hallway' },
];

// Clamp a timestamped scene back onto its 30-second beat so edits never let
// the camera path, visual action and voiceover drift out of sync. The fixed
// beat table only applies while the timestamped style is active. The helper
// takes the style explicitly because it is defined at module scope.
function timestampedBeat(scene, index, style) {
  if (scene && scene.timestamp && Number.isFinite(Number(scene.start)) && Number.isFinite(Number(scene.end))) {
    return {
      start: clamp(Number(scene.start), 0, 30),
      end: clamp(Number(scene.end), 0, 30),
      timestamp: String(scene.timestamp),
      role: String(scene.role || ''),
      camera: String(scene.camera || ''),
      direction: String(scene.direction || '').trim(),
    };
  }
  if (style !== 'timestamped') return null;
  if (typeof index === 'number' && TIMESTAMPED_BEATS[index]) {
    const beat = TIMESTAMPED_BEATS[index];
    return { ...beat, timestamp: `${beatLabel(beat.start)}–${beatLabel(beat.end)}` };
  }
  return null;
}

function beatLabel(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

// Render resolutions offered in the menu. 480p is the default; alternatives
// are selectable per project and sent with every clip request.
const RESOLUTION_OPTIONS = ['480p', '720p', '1080p', '4K'];
const DEFAULT_RESOLUTION = '480p';

// No built-in style prompt fallback: without a user-configured custom style
// there is no designated style prompt to display or send.
const CONTINUITY_FALLBACK =
  'Maintain strict narrative continuity across all scenes. Synthesize every assigned category — from exterior to interior spaces — into a cohesive tour. Each segment must logically transition from the last, explicitly referencing the previous space while describing fluid, continuous camera movements that showcase the entire property.';
const NEGATIVE_PROMPT_FALLBACK =
  'No invented furniture, decor, fixtures, structures, views or finishes; no virtual staging; no architectural changes; no people or animals unless the presenter is on camera; no visible camera operator or crew; no text, captions, logos or watermarks; no distorted geometry, flickering, morphing, warped walls or duplicated rooms.';

// Every stage accepts its own free-form instruction. The note is saved with the
// project and passed to the stage that can honour it (analysis, script or video).
const STAGE_INSTRUCTION_META = {
  property: {
    title: 'Your instructions for this property',
    applies: 'script generation',
    hint: 'Tell the scriptwriter what to emphasise or avoid for this listing — renovation highlights, neighbourhood selling points, features that must be mentioned. Applied the next time the script is generated or regenerated.',
    placeholder: 'e.g. Emphasise the recent kitchen renovation and the quiet cul-de-sac; do not mention the pool.',
  },
  presenter: {
    title: 'Your instructions for the presenter',
    applies: 'script generation',
    hint: 'Describe the presenter’s delivery and point of view — pace, energy, first-person stories, phrases they would use. Applied the next time the script is generated or regenerated.',
    placeholder: 'e.g. Warm and unhurried, speaks like a friend showing their own home; avoid corporate sales language.',
  },
  images: {
    title: 'Your instructions for image analysis',
    applies: 'image analysis',
    hint: 'Help the analyser interpret ambiguous photos. Labels use the built-in room keywords plus your saved custom categories (such as Gym), and this note gives extra context.',
    placeholder: 'e.g. The second living area is a converted garage; the small room beside the stairs is a study.',
  },
  script: {
    title: 'How you want the script written',
    applies: 'script generation',
    hint: 'Tell the scriptwriter exactly how you want the tour written — structure, must-mention features, phrases to avoid, pacing and tone.',
    placeholder: 'e.g. Open with the garden, keep each scene under 30 words, and end with “Book your private viewing today.”',
  },
  voice: {
    title: 'Your instructions for the voice',
    applies: 'script generation and narration',
    hint: 'Delivery notes for the narration — pace, energy, pronunciation or emphasis. These shape the script the voice reads; regenerate the script after changing them.',
    placeholder: 'e.g. Speak slowly and clearly; sound genuinely excited about the garden; pronounce the street name “Bel-voy”.',
  },
  generate: {
    title: 'Your instructions for clip generation',
    applies: 'every clip render',
    hint: 'Added to each clip’s video-agent prompt — lighting mood, camera energy, framing or elements to avoid.',
    placeholder: 'e.g. Golden-hour warmth, slow elegant glides, no fast zooms, keep the presenter centred in lip-sync shots.',
  },
  export: {
    title: 'Your instructions for export',
    applies: 'exported project',
    hint: 'Production notes saved with the project and included in the downloaded script.',
    placeholder: 'e.g. Deliver a 9:16 cut for socials; keep the final tour under 60 seconds.',
  },
};

function isDefaultTitle(title) {
  const value = String(title || '').trim();
  return !value || value === 'Untitled tour';
}

function migrateProjectStep(project) {
  const raw = clamp(Number(project?.step) || 1, 1, 7);
  if (project?.uiVersion >= 2) return raw;
  // Legacy 6-step flow: 1 property,2 presenter,3 script,4 voice,5 generate,6 export.
  return raw >= 3 ? Math.min(7, raw + 1) : raw;
}

export default async function render(root, params) {
  const project = await dbGet('projects', params.id);
  if (!project) {
    root.innerHTML = `<div class="empty">
      <div class="empty-icon">${icon('alert')}</div>
      <h3>Tour not found</h3>
      <p>It may have been deleted from the shared workspace.</p>
      <button class="btn btn-accent" data-back>Back to dashboard</button>
    </div>`;
    root.querySelector('[data-back]').addEventListener('click', () => go('/'));
    return;
  }

  project.script = project.script || { settings: {}, scenes: [] };
  project.script.scenes = Array.isArray(project.script.scenes) ? project.script.scenes : [];
  project.clips = project.clips || {};
  project.audio = project.audio || {};
  project.uploads = project.uploads || {};
  project.paused = Boolean(project.paused);

  const prefs = await getAppSettings();
  project.script.settings = { ...prefs, ...(project.script.settings || {}) };
  // Saved image categories are shared workspace settings, so the server copy
  // always wins over any older per-project snapshot.
  let customCategories = normaliseCustomCategories(prefs.customCategories);
  project.script.settings.customCategories = customCategories;
  // Clips always generate strictly one after another — never in parallel.
  project.script.settings.concurrency = 1;
  // Rendering resolution defaults to 480p; a user-chosen alternative in the
  // menu wins (kept only if it is one of the offered values).
  if (!RESOLUTION_OPTIONS.includes(project.script.settings.resolution)) {
    project.script.settings.resolution = DEFAULT_RESOLUTION;
  }
  // Default video styles are disabled: the active style must be a
  // user-configured custom style. Any legacy preset value migrates to the
  // first configured custom style (or to no style until one is created).
  if (!customStyleByValue(project.script.settings.videoStyle)) {
    const firstCustom = customStyleList()[0];
    project.script.settings.videoStyle = firstCustom ? firstCustom.value : '';
  }
  project.script.settings.instructionCustom = project.script.settings.instructionCustom || '';
  // Clip durations are sent to the video provider in whole seconds only.
  project.script.settings.duration = wholeClipSeconds(project.script.settings.duration, 8);
  project.script.scenes.forEach((scene) => {
    if (!scene || scene.duration == null || scene.duration === '') return;
    if (Number.isFinite(Number(scene.duration))) {
      scene.duration = wholeClipSeconds(scene.duration, project.script.settings.duration);
    }
  });
  // Presenter clips carry silent walk-in/walk-out timing around the narration.
  project.script.settings.walkLead = clamp(project.script.settings.walkLead ?? 1, 0, 5);
  project.script.settings.walkTail = clamp(project.script.settings.walkTail ?? 0.6, 0, 5);
  // Per-stage user instructions. Kept separate from script settings so each
  // step can carry its own notes and they survive generation.
  project.instructions =
    project.instructions && typeof project.instructions === 'object' && !Array.isArray(project.instructions)
      ? project.instructions
      : {};
  for (const stage of Object.keys(STAGE_INSTRUCTION_META)) {
    if (typeof project.instructions[stage] !== 'string') project.instructions[stage] = '';
  }

  let properties = await dbGetAllSafe('properties');
  let agents = await dbGetAllSafe('agents');
  let config = null;
  try {
    config = await api.config();
  } catch {
    config = null;
  }

  const state = {
    step: migrateProjectStep(project),
    recorder: null,
    recScene: null,
    recTimer: null,
    tts: new Set(),
    saving: false,
    saveTimer: null,
    stopped: false,
    startedToast: false,
    analyzingImages: false,
    analysisProgress: null,
    scriptReview: false,
    dragPhoto: null,
    editingClip: null,
    scriptModels: [],
    newCategoryName: '',
    // Position of the clip the backend is writing right now (sequential
    // script pipeline); the matching scene card shows a live writing state.
    writingClip: null,
    // Human-readable stage for the live progress banner on the Script step.
    scriptStatus: '',
  };

  project.imageAnalysis = project.imageAnalysis && typeof project.imageAnalysis === 'object' ? project.imageAnalysis : null;
  project.uiVersion = 2;
  project.step = clamp(Number(state.step) || 1, 1, 7);
  try {
    const modelRes = await api.scriptModels();
    state.scriptModels = Array.isArray(modelRes?.models) ? modelRes.models : [];
  } catch {
    state.scriptModels = [];
  }

  const scenes = () => project.script.scenes || [];
  const currentProperty = () => properties.find((p) => p.id === project.propertyId) || null;
  const currentAgent = () => agents.find((a) => a.id === project.agentId) || null;
  // Presenter visibility is a hard override: when the toggle is off, no
  // scene renders the presenter — per-scene switches and defaults are
  // ignored everywhere (script, references, prompts, voice step).
  const presenterVisibilityOn = () => project.script.settings.presenterVisible !== false;
  const sceneIsPresenter = (scene) => {
    if (!presenterVisibilityOn()) return false;
    return scene.presenter === undefined ? Boolean(project.script.settings.presenterMode) : Boolean(scene.presenter);
  };
  const save = () => saveProject(project);

  const saveSoon = () => {
    clearTimeout(state.saveTimer);
    state.saveTimer = setTimeout(() => {
      save().then(() => {
        const el = root.querySelector('[data-save-state]');
        if (el) el.textContent = 'All changes saved';
      });
    }, 450);
    const el = root.querySelector('[data-save-state]');
    if (el) el.textContent = 'Saving…';
  };

  // ── Image analysis helpers ───────────────────────────────────────────
  // The property record embeds every photo as a data URL. Strip them from
  // JSON requests so the same megabytes are not uploaded twice.
  function propertyForApi(property) {
    if (!property || typeof property !== 'object') return property;
    const { photos, ...rest } = property;
    return rest;
  }

  let canvasSupported;
  function canShrinkImages() {
    if (canvasSupported != null) return canvasSupported;
    try {
      const canvas = document.createElement('canvas');
      canvasSupported = Boolean(canvas.getContext && canvas.getContext('2d'));
    } catch {
      canvasSupported = false;
    }
    return canvasSupported;
  }

  function loadImageElement(src) {
    return new Promise((resolve, reject) => {
      const img = new window.Image();
      const timer = setTimeout(() => reject(new Error('Image decode timed out')), 5000);
      img.onload = () => { clearTimeout(timer); resolve(img); };
      img.onerror = () => { clearTimeout(timer); reject(new Error('Image could not be decoded')); };
      img.src = src;
    });
  }

  // Downscale large photos before analysis so each request stays small and
  // vision models respond faster. Falls back to the original if anything fails.
  async function shrinkPhoto(src) {
    if (typeof src !== 'string' || !/^data:image\//i.test(src) || src.length < 90000 || !canShrinkImages()) return src;
    try {
      const img = await loadImageElement(src);
      const width = img.naturalWidth || img.width;
      const height = img.naturalHeight || img.height;
      if (!width || !height) return src;
      const scale = Math.min(1, ANALYSIS_MAX_DIMENSION / Math.max(width, height));
      if (scale >= 1 && src.length < 400000) return src;
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      const ctx = canvas.getContext('2d');
      if (!ctx) return src;
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      const out = canvas.toDataURL('image/jpeg', ANALYSIS_JPEG_QUALITY);
      return out && out.length < src.length ? out : src;
    } catch {
      return src;
    }
  }

  function clientFallbackAnalysisRow(index) {
    const label = ANALYSIS_FALLBACK_LABELS[index % ANALYSIS_FALLBACK_LABELS.length];
    return {
      index,
      category: label,
      label,
      confidence: 'low',
      reason: 'Suggested locally because the server could not be reached.',
      source: 'client-fallback',
    };
  }

  // ── Media helpers ────────────────────────────────────────────────────
  async function ensureUpload(key, dataUrl, name) {
    if (project.uploads[key]?.url) return project.uploads[key].url;
    const blob = dataUrlToBlob(dataUrl);
    const file = new File([blob], name, { type: blob.type || 'image/jpeg' });
    const { media } = await api.uploadMedia(file);
    project.uploads[key] = { id: media.id, url: media.url, contentType: media.contentType };
    await save();
    return media.url;
  }

  // STRICT REFERENCE SCOPING: only images explicitly assigned to a scene may
  // ever show or render for that clip. There is deliberately NO positional
  // fallback — an unreferenced photo is never substituted, previewed or sent
  // to the renderer.
  function propertyPhotoFor(scene, indexOverride = null) {
    const property = currentProperty();
    const photos = property?.photos || [];
    if (!photos.length) return null;
    const approved = scenePhotoList(scene).filter((i) => photos[i]);
    if (indexOverride != null && approved.includes(Number(indexOverride))) return photos[Number(indexOverride)];
    return approved.length ? photos[approved[0]] : null;
  }

  function propertyPhotoIndex(scene, indexOverride = null) {
    const photos = currentProperty()?.photos || [];
    if (!photos.length) return null;
    const approved = scenePhotoList(scene).filter((i) => photos[i]);
    if (indexOverride != null && approved.includes(Number(indexOverride))) return Number(indexOverride);
    return approved.length ? approved[0] : null;
  }

  async function imageForScene(scene) {
    const presenter = sceneIsPresenter(scene);
    const agent = currentAgent();
    if (presenter && agent?.image) {
      return ensureUpload(`agent:${agent.id}`, agent.image, `presenter-${safeFileName(agent.name)}.jpg`);
    }
    const photo = propertyPhotoFor(scene);
    if (photo) {
      const photoKey = propertyPhotoIndex(scene);
      return ensureUpload(`property:${project.propertyId}:photo-${photoKey}`, photo, `scene-${scene.id.slice(0, 6)}.jpg`);
    }
    // No positional fallback: a photo that is not assigned to this clip is
    // never sent to the renderer.
    throw new Error('This clip has no approved reference image. Assign at least one image to it in the scene plan first.');
  }

  // Every approved room image that belongs to this scene. Used by both the
  // prompt and the reference upload so the labels the renderer reads match the
  // photos it receives.
  function sceneRoomIndexes(scene) {
    const photos = currentProperty()?.photos || [];
    // Approved references only — an unassigned photo is never added.
    return scenePhotoList(scene).filter((i) => photos[i]);
  }

  // The exact room photos that are attached to this clip's renderer payload.
  // Presenter clips reserve the first reference slot for the portrait, so only
  // three room photos are sent; b-roll clips send one property photo. The
  // script writer is scoped to this same set so it can never name an image the
  // renderer does not receive.
  const PRESENTER_ROOM_REFERENCE_LIMIT = 3;
  const BROLL_ROOM_REFERENCE_LIMIT = 1;
  function attachedRoomIndexes(scene) {
    const approved = sceneRoomIndexes(scene);
    const limit = sceneIsPresenter(scene) ? PRESENTER_ROOM_REFERENCE_LIMIT : BROLL_ROOM_REFERENCE_LIMIT;
    return approved.slice(0, limit);
  }

  function imageNumbersInText(text) {
    return [...String(text || '').matchAll(/\bImages?\s+(\d+)\b/gi)].map((match) => Number(match[1]));
  }

  // Remove comma/semicolon clauses that name an image outside the allowed
  // set. This strips stale references from older scripts and prevents a
  // previous scene's images from leaking into the current video prompt.
  function stripForeignImageClauses(text, allowedNumbers = []) {
    const source = String(text || '').trim();
    if (!source) return '';
    const allowed = new Set((Array.isArray(allowedNumbers) ? allowedNumbers : []).map(Number));
    const parts = source.split(/([,;])/);
    const kept = [];
    for (let i = 0; i < parts.length; i += 2) {
      const clause = parts[i] || '';
      const separator = parts[i + 1] || '';
      if (imageNumbersInText(clause).some((number) => !allowed.has(number))) continue;
      const value = clause.trim();
      if (!value) continue;
      kept.push({ value, separator });
    }
    if (!kept.length) return '';
    let result = kept
      .map((part, index) => `${part.value}${index < kept.length - 1 ? (part.separator || ' ') : ''}`)
      .join(' ')
      .replace(/\s+([,.;:])/g, '$1')
      .replace(/([,;])\s*(?=[,;.])/g, '')
      .replace(/\s{2,}/g, ' ')
      .trim();
    if (/[.!?]$/.test(source) && !/[.!?]$/.test(result)) result = `${result}.`;
    return result;
  }

  function stripImportantVisibleDetails(text) {
    return String(text || '')
      .replace(/\s*Important visible details:\s*[^.]*\.?/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  function stripReferenceAppendices(text) {
    return String(text || '')
      .replace(/\s*Approved reference images?:.*?(?=(?:\s+Approved reference categories:|\s+Important visible details:|\s+Do not\b|\s+Use fluid\b|$))/gi, ' ')
      .replace(/\s*Approved reference categories:.*?(?=(?:\s+Approved reference images?:|\s+Important visible details:|\s+Do not\b|\s+Use fluid\b|$))/gi, ' ')
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  // Presenter clips use up to four references: the portrait for identity plus
  // the approved room photos for the actual space they walk through. B-roll
  // clips keep a single room photo.
  async function referenceImagesForScene(scene) {
    const presenter = sceneIsPresenter(scene);
    const agent = currentAgent();
    const refs = [];
    if (presenter && agent?.image) {
      refs.push(await ensureUpload(`agent:${agent.id}`, agent.image, `presenter-${safeFileName(agent.name)}.jpg`));
    }
    const property = currentProperty();
    const photos = property?.photos || [];
    // Exactly the attached room photos: three for a presenter clip (the
    // portrait takes the fourth reference slot), one for b-roll.
    const indexes = attachedRoomIndexes(scene);
    for (const index of indexes) {
      refs.push(await ensureUpload(`property:${project.propertyId}:photo-${index}`, photos[index], `scene-${scene.id.slice(0, 6)}-image-${index}.jpg`));
    }
    // References are exactly the clip's attached images (plus the presenter
    // portrait on lip-sync scenes). Nothing unreferenced may be shown or sent.
    if (!refs.length) {
      throw new Error('This clip has no approved reference image. Assign at least one image to it in the scene plan first.');
    }
    return refs;
  }

  function imagePlan() {
    const property = currentProperty();
    const photos = property?.photos || [];
    const labels = Array.isArray(project.imageAnalysis?.images) ? project.imageAnalysis.images : [];
    return photos.map((image, index) => ({
      image,
      index,
      label: labels[index]?.label || labels[index]?.room || labels[index]?.category || propertyPhotoLabel(index),
    }));
  }

  function propertyPhotoLabel(index) {
    const labels = Array.isArray(project.imageAnalysis?.images) ? project.imageAnalysis.images : [];
    const row = labels[index];
    const known = row?.label || row?.room || row?.category;
    if (known) return known;
    const photos = currentProperty()?.photos || [];
    if (Number.isInteger(Number(index)) && photos[index] != null) {
      const fallback = ensureImageAnalysisRows(photos)[index];
      if (fallback?.label || fallback?.category) return fallback.label || fallback.category;
    }
    return 'Interior';
  }

  // Individual identifier for one property image. The stable image number makes
  // duplicate room labels distinguishable everywhere in the studio.
  function propertyPhotoTitle(index) {
    const label = propertyPhotoLabel(index);
    const n = Number(index);
    return Number.isInteger(n) && n >= 0 ? `Image ${n + 1} — ${label}` : label;
  }

  // Unique categories inside a scene's image group, listed in walkthrough order.
  function sceneCategories(indexes = []) {
    const seen = new Set();
    const labels = [];
    for (const index of indexes) {
      const label = propertyPhotoLabel(index);
      const key = String(label || '').toLowerCase();
      if (!label || seen.has(key)) continue;
      seen.add(key);
      labels.push(label);
    }
    const rank = (label) => WALKTHROUGH_RANK.get(String(label).toLowerCase()) ?? WALKTHROUGH_ORDER.length;
    return labels.sort((a, b) => rank(a) - rank(b));
  }

  // START/END clip labelling shared by the image-group plan, the final
  // review, the script cards and clip cards, and the payload sent to the
  // script writer — so everyone (user, UI and AI) knows which clip opens
  // the tour and which clip closes it.
  function clipPositionLabel(index, total) {
    const n = Number(total) || 0;
    const i = Number(index);
    if (!n || !Number.isFinite(i)) return '';
    if (n === 1) return 'START + END CLIP';
    if (i === 0) return 'START CLIP';
    if (i === n - 1) return 'END CLIP';
    return '';
  }

  function clipBadgeHtml(index, total) {
    const label = clipPositionLabel(index, total);
    if (!label) return '';
    const iconName = index === 0 ? 'play' : 'check';
    return `<span class="chip clip-position-chip" data-clip-position="${esc(label)}" title="${esc(label)} — clip ${Number(index) + 1} of ${Number(total)}">${icon(iconName)} ${esc(label)}</span>`;
  }

  // Full context for one scene as sent to the script writer: every approved
  // reference identified individually, every category, must-show details,
  // negatives, camera and a plain summary of what the scene already shows.
  function scriptSceneContext(item) {
    if (!item) return null;
    const indexes = attachedRoomIndexes(item);
    const narration = String(item.narration || '');
    return {
      id: item.id,
      room: item.room,
      narration: item.narration,
      summary: narration ? narration.trim().slice(0, 500) : '',
      visualPrompt: item.visualPrompt,
      important: item.important,
      negatives: sceneNegatives(item),
      camera: item.camera,
      duration: item.duration,
      start: item.start,
      end: item.end,
      timestamp: item.timestamp,
      role: item.role,
      direction: item.direction,
      photoIndex: item.photoIndex,
      photoIndexes: indexes,
      labels: indexes.map((i) => propertyPhotoLabel(i)),
      categories: sceneCategories(indexes),
      references: indexes.map((i) => propertyPhotoTitle(i)),
      presenter: sceneIsPresenter(item),
      model: item.model,
    };
  }

  // Approved plan for EVERY clip (references + categories + details), each
  // labelled START/END, exactly as the script writer must receive it.
  function fullScenePlanForScript() {
    const list = scenes();
    return list.map((scene, index) => {
      // Only the images actually attached to this clip's renderer payload may
      // reach the script writer. The UI may show the full approved group, but
      // the writer and the renderer share this exact subset.
      const indexes = attachedRoomIndexes(scene);
      return {
        id: scene.id,
        room: scene.room,
        photoIndex: indexes[0] != null ? indexes[0] : (scene.photoIndex ?? null),
        photoIndexes: indexes,
        labels: indexes.map((i) => propertyPhotoLabel(i)),
        categories: sceneCategories(indexes),
        references: indexes.map((i) => propertyPhotoTitle(i)),
        important: scene.important || '',
        negatives: sceneNegatives(scene),
        camera: scene.camera || '',
        presenter: sceneIsPresenter(scene),
        duration: wholeClipSeconds(scene.duration || project.script.settings.duration, project.script.settings.duration),
        position: index + 1,
        total: list.length,
        clipLabel: clipPositionLabel(index, list.length),
        isStart: index === 0,
        isEnd: index === list.length - 1,
      };
    });
  }

  // User-created video styles live in the shared app settings, so they are
  // available in every project. Each carries its own designated prompt.
  function customStyleList() {
    const raw = project.script.settings.customStyles;
    return (Array.isArray(raw) ? raw : [])
      .map((item) => ({
        value: String(item?.value || '').trim(),
        label: String(item?.label || '').trim(),
        direction: String(item?.direction || '').trim(),
      }))
      .filter((item) => item.value && item.label && item.direction);
  }

  function customStyleByValue(value) {
    return customStyleList().find((item) => item.value === value) || null;
  }

  // The designated prompt to send with the script request. This is the ONLY
  // style prompt the system executes; null when no custom style is selected.
  function activeCustomGuide() {
    const custom = customStyleByValue(project.script.settings.videoStyle);
    return custom ? { label: custom.label, direction: custom.direction } : null;
  }

  async function persistCustomStyles(next) {
    project.script.settings.customStyles = next;
    await saveAppSettings({ customStyles: next });
  }

  // Default styles are disabled: the only style metadata the UI can show is
  // the user-configured custom style (or a prompt to create one).
  function stylePreset(value = project.script.settings.videoStyle) {
    const custom = customStyleByValue(value);
    if (custom) return { label: custom.label, hint: 'Your custom style — its designated instruction prompt below is sent with every generation. No default style is applied.' };
    return { label: 'No custom style', hint: 'Create a custom style below — the system executes exclusively using your configured custom style and its designated prompt.' };
  }

  function styleGuide(value = project.script.settings.videoStyle) {
    const custom = customStyleByValue(value);
    if (custom) return { label: custom.label, hint: stylePreset(value).hint, direction: custom.direction };
    return { label: 'Custom style', hint: stylePreset(value).hint, direction: '' };
  }

  function continuityDirective() {
    return config?.models?.script?.continuity || CONTINUITY_FALLBACK;
  }

  function defaultNegatives() {
    return config?.models?.script?.negativePrompt || NEGATIVE_PROMPT_FALLBACK;
  }

  function sceneNegatives(scene) {
    const text = String(scene?.negatives || '').trim() || defaultNegatives();
    // Presenter hidden is a hard override: the "unless the presenter is on
    // camera" exception must never reach the renderer.
    if (!presenterVisibilityOn()) {
      const scrubbed = text
        .replace(/\s+unless the presenter is on camera/gi, '')
        .replace(/\bno people or animals\b/gi, 'no people, presenter, host or human figures');
      return /no people/i.test(scrubbed)
        ? scrubbed
        : `${scrubbed.replace(/\.?\s*$/, '')}; no people, presenter, host or human figures whatsoever.`;
    }
    return text;
  }

  function roundOne(value) {
    return Math.round((Number(value) || 0) * 10) / 10;
  }

  // Narration length and rendered clip length are different for presenter
  // scenes: the presenter needs a silent walk-in before speaking and a short
  // tail to settle afterwards. Keep both values in one place so the script,
  // Voice step, clip cards and export agree.
  function walkTiming(scene) {
    // A timestamped beat fixes the spoken window it must fill (e.g. 10s for
    // the slow pan). Keep narration, clip buttons and export on that window.
    const beatLength = scene && Number.isFinite(Number(scene.start)) && Number.isFinite(Number(scene.end))
      ? Math.max(0, Number(scene.end) - Number(scene.start))
      : 0;
    const speech = roundOne(clamp(
      beatLength > 0
        ? beatLength
        : Number(project.audio?.[scene?.id]?.duration) || Number(scene?.duration) || Number(project.script.settings.duration) || 8,
      4,
      30
    ));
    // Clip duration is always a whole number of seconds for every clip
    // (presenter walkthrough or b-roll), while narration timing stays precise.
    if (!sceneIsPresenter(scene)) {
      const clip = wholeClipSeconds(speech, speech);
      return { speech, clip, lead: 0, tail: 0, presenter: false };
    }

    const requestedLead = clamp(project.script.settings.walkLead ?? 1, 0, 5);
    const requestedTail = clamp(project.script.settings.walkTail ?? 0.6, 0, 5);
    const clip = wholeClipSeconds(speech + requestedLead + requestedTail, speech);
    const room = Math.max(0, clip - speech);
    const lead = roundOne(Math.min(requestedLead, room));
    const tail = roundOne(Math.max(0, room - lead));
    return { speech, clip, lead, tail, presenter: true };
  }

  function clipDurationFor(scene) {
    return walkTiming(scene).clip;
  }

  // Free-form user instruction for one stage. The Script stage reuses the
  // existing custom-rules setting so older projects keep their notes.
  function stageInstruction(stage) {
    if (stage === 'script') return String(project.script.settings.instructionCustom || '').trim();
    return String(project.instructions?.[stage] || '').trim();
  }

  // Stage notes that can shape the written narration. Generate/export notes are
  // applied to their own stages instead.
  function scriptStageNotes() {
    const notes = {};
    for (const stage of ['property', 'presenter', 'images', 'voice']) {
      const value = stageInstruction(stage);
      if (value) notes[stage] = value;
    }
    return notes;
  }

  function stageInstructionPanel(stage) {
    const meta = STAGE_INSTRUCTION_META[stage];
    // The Script stage already surfaces this prominently in the instruction
    // panel as "How you want the script written".
    if (!meta || stage === 'script') return '';
    const value = stageInstruction(stage);
    return `<section class="card card-pad stage-instructions mt-3" data-stage-instruction-card="${stage}">
      <div class="between wrap" style="gap:10px;align-items:flex-start">
        <div>
          <h3 style="margin:0;font-size:15px">${icon('edit')} ${esc(meta.title)}</h3>
          <p class="small muted" style="margin:4px 0 0">${esc(meta.hint)}</p>
        </div>
        <span class="chip">${esc(meta.applies)}</span>
      </div>
      <label class="field full mt-3">
        <textarea class="textarea" rows="3" data-stage-instruction="${stage}" placeholder="${esc(meta.placeholder)}">${esc(value)}</textarea>
      </label>
      <span class="hint">${value ? 'Saved automatically and applied to this stage.' : 'Optional. Add notes, must-mentions or constraints for this stage.'}</span>
    </section>`;
  }

  // Build the full prompt handed to the video agent. It carries only the exact
  // images attached to this clip's renderer payload, the must-show details, the
  // presenter reference, the walkthrough timing and the negative guardrails, so
  // the renderer receives a complete and strictly scoped brief.
  function videoPromptFor(scene) {
    if (!scene) return '';
    const presenter = sceneIsPresenter(scene);
    // Presenter mode accepts four references total; reserve the first for the
    // portrait and name exactly the room photos that are sent with it. B-roll
    // sends one property photo. Never name an image that is not attached.
    const roomIndexes = attachedRoomIndexes(scene);
    const allowedNumbers = roomIndexes.map((i) => Number(i) + 1);
    const images = roomIndexes.map((i) => propertyPhotoTitle(i));
    const categories = sceneCategories(roomIndexes);
    const important = stripForeignImageClauses(String(scene.important || '').trim(), allowedNumbers);
    const visualDirection = stripForeignImageClauses(
      stripImportantVisibleDetails(stripReferenceAppendices(scene.visualPrompt)),
      allowedNumbers,
    );
    const camera = stripForeignImageClauses(String(scene.camera || '').trim(), allowedNumbers);
    const negatives = sceneNegatives(scene);
    const agent = presenter ? currentAgent() : null;
    const presenterName = String(agent?.name || 'the presenter').trim();
    const timing = walkTiming(scene);
    const list = scenes();
    const index = list.findIndex((item) => item.id === scene.id);
    const previous = index > 0 ? list[index - 1]?.room : '';
    const next = index >= 0 && index < list.length - 1 ? list[index + 1]?.room : '';
    const continuity = [
      previous ? `Continue the same walkthrough from the ${previous}` : 'Open the tour at this space',
      next ? `and hand off naturally toward the ${next}` : 'and close the tour here',
      'keeping the same architecture, finishes, furniture and lighting.',
    ].join(' ');

    // Timestamped sequences keep the same category order, camera path and
    // narration window in every generated scene. The timestamp is carried on
    // the scene itself, so regenerated clips stay on their original beat.
    const activeStyle = project.script.settings.videoStyle || '';
    const beat = timestampedBeat(scene, index, activeStyle);
    const timestampedLine = activeStyle === 'timestamped' && beat
      ? `Timestamped director sequence: this clip is the ${beat.timestamp} segment (${beat.start}s–${beat.end}s) of the 30-second cut. Camera path, visual action and voiceover stay in sync for this window — ${beat.direction || 'follow the approved category order and hand off to the next segment'} — then hold until the next segment begins.`
      : scene.timestamp && beat
        ? `Timestamped segment ${beat.timestamp} (${beat.start}s–${beat.end}s) of the 30-second director cut. Keep the camera path, visual action and voiceover in sync for this window${beat.direction ? `: ${beat.direction}` : ''}.`
        : '';

    const referenceLine = presenter
      ? `Reference photos in order: 1 — ${presenterName} presenter portrait (identity reference; preserve their face, hair, build and outfit exactly); ${images.length ? images.map((label, i) => `${i + 2} — ${label}`).join('; ') : 'no room photo supplied'}. Use the room photos only for the real architecture, furniture, finishes and view.`
      : images.length
        ? `Attached reference images — use exactly these individually: ${images.join('; ')}.`
        : '';

    const subject = presenter
      ? `Subject: ${presenterName} is on camera for the whole clip, walking naturally through the ${scene.room || 'space'} at an unhurried real-estate-host pace. They enter from the ${previous || 'entrance'}, stay centred in the frame as they move, and continue toward the ${next || 'final view'}. When narration audio is supplied, they speak directly to camera in precise lip-sync while walking, with natural gestures and expression.`
      : `Subject: the ${scene.room || 'room'} itself, empty of people, with every attached detail visible.`;

    const cameraDirection = presenter
      ? `Camera direction: one continuous eye-level gimbal follow shot. Start slightly wide as ${presenterName} enters the ${scene.room || 'space'}, ease into a medium three-quarter framing as they walk and speak, and keep the room's architecture, furniture and finishes visible around them. Match the camera pace to the narration; no cuts, no orbit, no whip pan, no second person and no visible crew.`
      : `Camera direction: one continuous eye-level gimbal walkthrough that enters the ${scene.room || 'room'}${previous ? ` from the ${previous}` : ''} and moves steadily toward the ${next || 'the final view'}, matching the narration pace. No cuts, no orbit and no whip pan.`;

    const timingLine = presenter && timing.clip !== timing.speech
      ? `Walkthrough timing: ${timing.clip}s clip. The narration starts after a ${timing.lead}s silent walk-in and runs about ${timing.speech}s; use the final ${timing.tail}s for ${presenterName} to settle in the room before the cut.`
      : '';

    return [
      `Cinematic real-estate clip${scene.room ? ` of the ${scene.room}` : ''}${list.length ? ` — scene ${index + 1} of ${list.length}` : ''}.`,
      referenceLine,
      categories.length ? `Attached reference categories that must appear: ${categories.join(', ')}.` : '',
      important ? `Important details that must be visible: ${important}.` : '',
      subject,
      visualDirection ? `Visual direction: ${visualDirection}` : '',
      camera ? `Requested camera move: ${camera}.` : '',
      cameraDirection,
      timingLine,
      timestampedLine,
      continuity,
      stageInstruction('generate') ? `Director instructions for this stage: ${stageInstruction('generate')}.` : '',
      `Negative prompt — never include: ${negatives}.`,
    ].filter(Boolean).join(' ');
  }

  function refreshVideoPrompt(scene) {
    if (!scene) return;
    root.querySelectorAll(`[data-video-prompt="${scene.id}"]`).forEach((el) => {
      el.value = videoPromptFor(scene);
    });
  }

  // The selected AI voice provider resolves to a concrete ElevenLabs voice ID.
  // Auto prefers the presenter clone so the tour keeps the presenter's accent.
  function voiceProviderInfo() {
    const mode = project.script.settings.voiceProvider || 'auto';
    const agent = currentAgent();
    const presenterVoice = agent?.voiceId || '';
    const studioVoice = config?.models?.voice?.voiceId || '';
    const presenterLabel = presenterVoice
      ? `ElevenLabs · ${agent?.voiceClone?.status === 'cloned' ? 'cloned presenter voice' : 'presenter voice'}`
      : 'Presenter voice not ready';
    if (mode === 'presenter') {
      return { mode, provider: 'ElevenLabs', modeLabel: 'Presenter clone', label: presenterLabel, voiceId: presenterVoice, configured: Boolean(presenterVoice) };
    }
    if (mode === 'studio') {
      return { mode, provider: 'ElevenLabs', modeLabel: 'Studio voice', label: 'ElevenLabs · studio voice', voiceId: studioVoice, configured: Boolean(studioVoice) };
    }
    return {
      mode: 'auto',
      provider: 'ElevenLabs',
      modeLabel: 'Auto',
      label: presenterVoice ? presenterLabel : 'ElevenLabs · studio voice',
      voiceId: presenterVoice || studioVoice,
      configured: Boolean(presenterVoice || studioVoice),
    };
  }

  // Every category present in the property photos, ordered by walkthrough priority.
  function availableCategories() {
    return categorizedImages().map(([label, items]) => ({ label, count: items.length }));
  }

  function categoryPhotoIndexes(label) {
    const photos = currentProperty()?.photos || [];
    const target = String(label || '').toLowerCase();
    return photos
      .map((_, index) => index)
      .filter((index) => String(propertyPhotoLabel(index)).toLowerCase() === target);
  }

  function ensureImageAnalysisRows(photos = []) {
    const count = Math.min(photos.length, IMAGE_ANALYSIS_LIMIT);
    if (!Array.isArray(project.imageAnalysis?.images) || project.imageAnalysis.images.length !== count) {
      const existing = Array.isArray(project.imageAnalysis?.images) ? project.imageAnalysis.images : [];
      project.imageAnalysis = {
        ...(project.imageAnalysis || {}),
        propertyId: currentProperty()?.id || null,
        analyzedAt: project.imageAnalysis?.analyzedAt || null,
        model: project.imageAnalysis?.model || 'manual',
        mock: Boolean(project.imageAnalysis?.mock),
        images: photos.slice(0, count).map((_, i) => existing[i] || ({ index: i, category: 'Interior', label: 'Interior', confidence: 'low', reason: '' })),
      };
    }
    return project.imageAnalysis.images;
  }

  function availableLabels() {
    return [...ROOM_LABELS, ...customCategories];
  }

  function canonicalImageLabel(value) {
    const cleaned = cleanCategoryName(value);
    if (!cleaned) return 'Interior';
    const match = availableLabels().find((label) => label.toLowerCase() === cleaned.toLowerCase());
    return match || cleaned;
  }

  function isAvailableLabel(value) {
    return availableLabels().some((label) => label.toLowerCase() === String(value || '').toLowerCase());
  }

  async function persistCustomCategories(next) {
    customCategories = normaliseCustomCategories(next);
    project.script.settings.customCategories = customCategories;
    await saveAppSettings({ customCategories });
  }

  async function saveImageCategory(rawName, { applyToIndex = null } = {}) {
    const requested = cleanCategoryName(rawName);
    if (!requested || requested.toLowerCase() === '__custom__') {
      toast('Type a category name first.', 'warn');
      return null;
    }
    const builtIn = ROOM_LABELS.find((label) => label.toLowerCase() === requested.toLowerCase());
    const existing = customCategories.find((label) => label.toLowerCase() === requested.toLowerCase());
    const label = builtIn || existing || requested;
    if (!builtIn && !existing) {
      if (customCategories.length >= MAX_CUSTOM_CATEGORIES) {
        toast(`You can save up to ${MAX_CUSTOM_CATEGORIES} custom categories.`, 'warn');
        return null;
      }
      await persistCustomCategories([...customCategories, label]);
    }
    state.newCategoryName = '';
    if (applyToIndex != null && Number.isInteger(Number(applyToIndex))) {
      setImageLabel(Number(applyToIndex), label, 'manual');
    }
    await save();
    paintStepBodyOnly();
    const message = builtIn
      ? `“${label}” is already a built-in category.`
      : existing
        ? `“${label}” is already saved.`
        : `Category “${label}” saved — available in every image label menu and future analysis.`;
    toast(message, builtIn || existing ? 'info' : 'ok');
    return label;
  }

  async function removeImageCategory(rawName) {
    const target = cleanCategoryName(rawName).toLowerCase();
    const existing = customCategories.find((label) => label.toLowerCase() === target);
    if (!existing) return;
    await persistCustomCategories(customCategories.filter((label) => label !== existing));
    await save();
    paintStepBodyOnly();
    toast(`Saved category “${existing}” removed. Photos already using it keep their label.`, 'ok');
  }

  function setImageLabel(index, value, confidence = 'manual') {
    const rows = ensureImageAnalysisRows((currentProperty()?.photos) || []);
    const row = rows[index];
    if (!row) return;
    const label = canonicalImageLabel(value);
    row.label = label;
    row.category = label;
    row.room = label;
    row.confidence = confidence;
    row.reason = confidence === 'manual' ? 'Edited by you' : (row.reason || '');
    project.imageAnalysis.edited = true;
    project.imageAnalysis.propertyId = currentProperty()?.id || project.imageAnalysis.propertyId || null;

    // Keep any scenes already assigned to this photo in sync immediately.
    const list = scenes();
    list.forEach((scene, sceneIndex) => {
      const effective = propertyPhotoIndex(scene, sceneIndex);
      if (Number(effective) === Number(index)) {
        scene.room = label;
        scene.photoLabel = label;
      }
    });
  }

  // ── Generation controller ───────────────────────────────────────────
  const controller = {
    timer: null,
    busy: false,
    token: 0,

    stop() {
      this.token += 1;
      clearInterval(this.timer);
      this.timer = null;
    },

    attachIfActive() {
      const hasActive = scenes().some((s) => ACTIVE_STATUSES.includes(project.clips[s.id]?.status));
      if (hasActive && !project.paused) {
        this.ensureTimer();
        this.tick();
      }
    },

    ensureTimer() {
      if (this.timer) return;
      const token = ++this.token;
      this.timer = setInterval(() => {
        if (token !== this.token) return;
        this.tick();
      }, 2000);
    },

    async start() {
      project.paused = false;
      project.autoRun = true;
      state.startedToast = false;
      await save();
      this.ensureTimer();
      await this.tick();
      paint();
    },

    async pause() {
      project.paused = true;
      await save();
      this.stop();
      paint();
      toast('Generation paused. Running jobs continue on the server and will be picked up when you resume.', 'info', 6000);
    },

    activeClips() {
      return scenes().filter((s) => ACTIVE_STATUSES.includes(project.clips[s.id]?.status));
    },

    needsJob(scene) {
      // Only scenes with no job at all are auto-submitted. Failed or canceled
      // clips stay put until the user explicitly retries them.
      return !project.clips[scene.id];
    },

    async tick() {
      if (this.busy || state.stopped) return;
      this.busy = true;
      try {
        const active = this.activeClips();
        let completedNow = false;
        await Promise.all(
          active.map(async (scene) => {
            const clip = project.clips[scene.id];
            const wasStatus = clip.status;
            try {
              const { job } = await api.job(clip.jobId);
              if (job.status === 'completed' && wasStatus !== 'completed') completedNow = true;
              Object.assign(clip, {
                status: job.status,
                videoUrl: job.videoUrl || clip.videoUrl || null,
                posterUrl: job.posterUrl || clip.posterUrl || null,
                mock: Boolean(job.mock),
                error: job.error || null,
                updatedAt: new Date().toISOString(),
              });
            } catch (err) {
              clip.status = 'failed';
              clip.error = err.message;
            }
          })
        );

        if (active.length) await save();
        // Display the clip the moment it is generated, before the next one
        // starts rendering.
        if (completedNow) refreshGenerationUI();

        // Fill free slots when the user has started / resumed the queue.
        // SEQUENTIAL: exactly one clip renders at a time, one after the
        // other — the next clip is submitted only once the previous one
        // has finished (completed or failed).
        if (project.autoRun && !project.paused) {
          const limit = 1;
          let slots = limit - this.activeClips().length;
          const queue = scenes().filter((s) => this.needsJob(s));
          while (slots > 0 && queue.length) {
            const scene = queue.shift();
            slots -= 1;
            await this.submit(scene);
          }
        }

        await save();

        const stillActive = this.activeClips().length;
        const pending = scenes().filter((s) => this.needsJob(s)).length;
        if (!stillActive && (!project.autoRun || project.paused || pending === 0)) {
          this.stop();
          const completed = scenes().length && scenes().every((s) => project.clips[s.id]?.status === 'completed');
          if (project.autoRun) {
            project.autoRun = false;
            project.status = completed ? 'completed' : 'ready';
            if (completed) project.completedAt = new Date().toISOString();
            await save();
            if (!state.startedToast) {
              state.startedToast = true;
              if (completed) toast('All clips generated — your tour is ready to export.', 'ok', 6000);
              else toast('Generation stopped with some clips unfinished. Retry the failed scenes.', 'err', 7000);
            }
          }
        }

        if (project.autoRun && !this.timer && !project.paused) this.ensureTimer();
        refreshGenerationUI();
      } finally {
        this.busy = false;
      }
    },

    async submit(scene) {
      const presenter = sceneIsPresenter(scene);
      const audio = project.audio[scene.id];
      project.clips[scene.id] = {
        status: 'submitting',
        mode: presenter ? 'reference' : 'image',
        mock: Boolean(config?.mockMode),
        videoUrl: null,
        error: null,
        updatedAt: new Date().toISOString(),
      };
      refreshGenerationUI();

      try {
        if (presenter && !audio?.url) {
          throw new Error('No narration audio recorded for this presenter scene.');
        }
        const image = await imageForScene(scene);
        const references = await referenceImagesForScene(scene);
        const timing = walkTiming(scene);
        const { job } = await api.video({
          mode: presenter ? 'reference' : 'image',
          image,
          images: references.length ? references : [image],
          audio: presenter ? audio?.url : undefined,
          lead: presenter ? timing.lead : undefined,
          tail: presenter ? timing.tail : undefined,
          prompt: videoPromptFor(scene),
          duration: timing.clip,
          resolution: project.script.settings.resolution,
          aspectRatio: project.script.settings.aspectRatio,
        });
        project.clips[scene.id] = {
          jobId: job.id,
          status: job.status || 'queued',
          mode: job.mode,
          mock: Boolean(job.mock),
          posterUrl: job.posterUrl || null,
          videoUrl: null,
          error: null,
          updatedAt: new Date().toISOString(),
        };
      } catch (err) {
        project.clips[scene.id] = {
          mode: presenter ? 'reference' : 'image',
          status: 'failed',
          error: err.message,
          mock: Boolean(config?.mockMode),
          updatedAt: new Date().toISOString(),
        };
      }
      await save();
      refreshGenerationUI();
    },

    // Render one clip without touching the rest of the queue. Used by the
    // per-card Generate button so a single scene can be re-rendered cheaply.
    async submitOne(sceneId) {
      const scene = scenes().find((s) => s.id === sceneId);
      if (!scene) return false;
      // Sequential: a single-clip render waits its turn behind any clip
      // currently generating instead of running in parallel with it.
      while (!state.stopped && this.activeClips().length) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (state.stopped) return false;
      delete project.clips[sceneId];
      project.paused = false;
      project.autoRun = false;
      state.startedToast = false;
      await save();
      await this.submit(scene);
      this.ensureTimer();
      await this.tick();
      paint();
      return true;
    },
  };

  // Stop generation polling when leaving the view.
  const originalStop = controller.stop.bind(controller);
  controller.stop = (...args) => {
    clearInterval(state.recTimer);
    originalStop(...args);
  };

  // ── Recording ────────────────────────────────────────────────────────
  async function startRecording(sceneId) {
    if (state.recorder) return;
    const scene = scenes().find((s) => s.id === sceneId);
    if (!scene) return;

    const recorder = new VoiceRecorder({
      onLevel: (rms) => {
        const meter = root.querySelector(`[data-level="${sceneId}"]`);
        if (meter) meter.style.width = `${Math.min(100, Math.round(rms * 900))}%`;
      },
    });
    if (!recorder.supported) {
      const mic = microphoneStatus();
      const input = root.querySelector('[data-audio-input]');
      if (input) {
        input.dataset.scene = sceneId;
        input.value = '';
        input.click();
      }
      toast(`${mic.message} Choose an audio file to upload instead.`, 'err', 9000);
      return;
    }

    try {
      await recorder.start();
    } catch (err) {
      toast(err.message || 'Could not access the microphone', 'err', 7000);
      recorder.cancel();
      return;
    }

    state.recorder = recorder;
    state.recScene = sceneId;
    paintStepBodyOnly();

    clearInterval(state.recTimer);
    state.recTimer = setInterval(async () => {
      const timerEl = root.querySelector(`[data-rec-timer="${sceneId}"]`);
      if (timerEl) timerEl.textContent = `${recorder.elapsed().toFixed(1)}s`;
      if (recorder.elapsed() >= 30) await stopRecording();
    }, 100);
  }

  async function stopRecording() {
    const recorder = state.recorder;
    const sceneId = state.recScene;
    if (!recorder || !sceneId) return;
    clearInterval(state.recTimer);
    state.recTimer = null;
    state.recorder = null;
    state.recScene = null;

    let result;
    try {
      result = await recorder.stop();
    } catch (err) {
      toast(err.message, 'err');
      paintStepBodyOnly();
      return;
    }
    if (!result) {
      paintStepBodyOnly();
      return;
    }
    await storeAudio(sceneId, result.blob, `narration-${sceneId.slice(0, 6)}.wav`, result.duration, 'recording');
  }

  async function storeAudio(sceneId, blob, name, duration, source) {
    const scene = scenes().find((s) => s.id === sceneId);
    if (!scene) return;
    if (!Number.isFinite(duration) || duration < 2) {
      toast('Narration is too short — record or upload at least 2 seconds of audio.', 'err', 6000);
      paintStepBodyOnly();
      return;
    }
    const file = new File([blob], name, { type: blob.type || 'audio/wav' });
    try {
      const { media } = await api.uploadMedia(file);
      project.audio[sceneId] = {
        mediaId: media.id,
        url: media.url,
        name,
        duration: Math.round((duration || 0) * 10) / 10,
        source,
        createdAt: new Date().toISOString(),
      };
      // Keep the clip duration a whole number in the 4–30s provider window.
      scene.duration = wholeClipSeconds(duration || scene.duration, 8);
      await save();
      toast(`Narration saved (${fmtDuration(duration)})`, 'ok');
      paintStepBodyOnly();
    } catch (err) {
      toast(`Audio upload failed: ${err.message}`, 'err', 7000);
      paintStepBodyOnly();
    }
  }

  // ── AI voiceover (ElevenLabs) ───────────────────────────────────────
  async function applyServerAudio(scene, media, duration, source) {
    project.audio[scene.id] = {
      mediaId: media.id,
      url: media.url,
      name: media.name || `voice-${scene.id.slice(0, 6)}.wav`,
      duration: Math.round((duration || 0) * 10) / 10,
      source,
      createdAt: new Date().toISOString(),
    };
    scene.duration = wholeClipSeconds(duration || scene.duration, 8);
    await save();
  }

  async function synthesizeScene(sceneId, { quiet = false } = {}) {
    const scene = findScene(sceneId);
    if (!scene || state.tts.has(sceneId)) return false;
    const text = String(scene.narration || '').replace(/\s+/g, ' ').trim();
    if (!text) {
      if (!quiet) toast('Add narration text to this scene first.', 'err');
      return false;
    }

    state.tts.add(sceneId);
    paintStepBodyOnly();
    try {
      const agent = currentAgent();
      const voice = voiceProviderInfo();
      // Accent/delivery tuning only applies when the presenter clone is used.
      const delivery = voice.mode !== 'studio' && agent?.voiceId && agent.voiceSettings ? agent.voiceSettings : null;
      const result = await api.tts({
        text,
        voiceId: voice.voiceId || undefined,
        modelId: config?.models?.voice?.model || undefined,
        stability: delivery?.stability,
        similarityBoost: delivery?.similarityBoost,
        style: delivery?.style,
        speakerBoost: delivery?.speakerBoost,
      });
      const source = result.mock ? 'ai-mock' : 'ai';
      await applyServerAudio(scene, result.media, result.duration, source);
      if (!quiet) {
        toast(
          result.mock
            ? 'Mock voice track generated (silent). Add an ElevenLabs key in the admin console for a real voice.'
            : result.modelFallback
              ? `AI voice generated with ${result.model} (fallback from ${result.requestedModel})`
              : `AI voice generated (${fmtDuration(result.duration)})`,
          result.mock ? 'info' : 'ok',
          result.mock || result.modelFallback ? 6000 : 4000
        );
      }
      return true;
    } catch (err) {
      toast(`Voice generation failed: ${err.message}`, 'err', 7000);
      return false;
    } finally {
      state.tts.delete(sceneId);
      paintStepBodyOnly();
    }
  }

  async function synthesizeAll() {
    const list = scenes().filter((s) => String(s.narration || '').trim());
    if (!list.length) return toast('No narration text to synthesize yet.', 'err');
    const targets = list.filter((s) => !project.audio[s.id]?.url);
    if (!targets.length) {
      return toast('Every scene already has narration. Use “AI voice from script” on a scene to replace it.', 'info', 6000);
    }
    const live = Boolean(config?.models?.voice?.configured) && !config?.models?.voice?.mockMode;
    const voice = voiceProviderInfo();

    const ok = await confirmDialog({
      title: live ? `Generate ${targets.length} AI voice clip${targets.length === 1 ? '' : 's'}?` : 'Generate mock voice tracks?',
      message: live
        ? `ElevenLabs will synthesize ${targets.length} scene${targets.length === 1 ? '' : 's'} using ${voice.label} (${voice.modeLabel} mode). Each clip is billed by ElevenLabs.`
        : 'No ElevenLabs key is configured, so silent placeholder tracks will be created. Add a key in the admin console for real narration.',
      confirmLabel: live ? 'Generate voice' : 'Create placeholders',
    });
    if (!ok) return;

    let done = 0;
    for (const scene of targets) {
      if (state.stopped) break;
      if (await synthesizeScene(scene.id, { quiet: true })) done += 1;
    }
    paintStepBodyOnly();
    toast(`AI voice ready for ${done} of ${targets.length} scene${targets.length === 1 ? '' : 's'}`, done ? 'ok' : 'err', 5000);
  }

  // ── Script ───────────────────────────────────────────────────────────
  async function analyzePropertyImages({ force = false, quiet = false } = {}) {
    const property = currentProperty();
    if (!property) {
      if (!quiet) toast('Choose a property first', 'err');
      return null;
    }
    const photos = property.photos || [];
    if (!photos.length) {
      project.imageAnalysis = null;
      if (!quiet) toast('Add property images first so the AI can place them into scenes.', 'err');
      return null;
    }
    if (!force && project.imageAnalysis?.analyzedAt && Array.isArray(project.imageAnalysis?.images) && project.imageAnalysis.images.length === Math.min(photos.length, IMAGE_ANALYSIS_LIMIT) && project.imageAnalysis.propertyId === property.id) {
      return project.imageAnalysis;
    }

    const items = photos.slice(0, IMAGE_ANALYSIS_LIMIT).map((image, index) => ({
      index,
      image,
      name: `Photo ${index + 1}`,
    }));
    const collected = new Array(items.length).fill(null);
    const warnings = [];
    let usedModel = '';
    let mocked = false;

    state.analyzingImages = true;
    state.analysisProgress = { done: 0, total: items.length, stage: 'preparing' };
    paint();

    try {
      for (let start = 0; start < items.length; start += ANALYSIS_BATCH_SIZE) {
        const batch = items.slice(start, start + ANALYSIS_BATCH_SIZE);
        const prepared = [];
        // Decode a few images at a time to keep memory reasonable.
        for (let offset = 0; offset < batch.length; offset += 4) {
          const chunk = await Promise.all(
            batch.slice(offset, offset + 4).map(async (item) => ({ ...item, image: await shrinkPhoto(item.image) }))
          );
          prepared.push(...chunk);
        }

        try {
          const result = await api.analyzeImages({
            property: propertyForApi(property),
            images: prepared.map(({ index, image, name }) => ({ index, image, name })),
            model: config?.models?.imageAnalysis?.model || undefined,
            instruction: stageInstruction('images') || undefined,
            // Saved custom categories (e.g. Gym) are valid analysis labels.
            customCategories: customCategories.slice(),
          });
          if (result?.model) usedModel = usedModel ? `${usedModel}, ${result.model}` : result.model;
          if (result?.mock) mocked = true;
          if (result?.warning) warnings.push(result.warning);
          const rows = Array.isArray(result?.images) ? result.images : [];
          batch.forEach((item, localIndex) => {
            const row = rows.find((entry) => Number(entry?.index) === localIndex) || rows[localIndex] || {};
            const label = row.room || row.label || row.category || clientFallbackAnalysisRow(item.index).label;
            collected[item.index] = {
              index: item.index,
              category: row.category || label,
              label,
              confidence: row.confidence || 'low',
              reason: row.reason || '',
              source: row.source || 'ai',
            };
          });
        } catch (err) {
          warnings.push(`Photos ${start + 1}–${start + batch.length} could not be analysed (${err.message}). Suggested labels were filled in.`);
          batch.forEach((item) => {
            collected[item.index] = clientFallbackAnalysisRow(item.index);
          });
        }

        state.analysisProgress = { done: Math.min(items.length, start + batch.length), total: items.length, stage: 'analyzing' };
        paint();
      }

      if (currentProperty()?.id !== property.id) {
        if (!quiet) toast('The property changed, so the image analysis was discarded. Analyze the new property when you are ready.', 'info', 6000);
        return null;
      }

      project.imageAnalysis = {
        propertyId: property.id,
        analyzedAt: new Date().toISOString(),
        model: usedModel || 'fallback',
        mock: mocked,
        warning: warnings.join(' '),
        images: collected.filter(Boolean),
      };
      await save();

      if (!quiet) {
        const unreachable = warnings.some((message) => /reach|network|load failed|failed to fetch/i.test(message));
        if (unreachable) {
          toast('Could not reach the VITOUR server for some photos. Suggested labels were filled in — check the connection and re-analyze.', 'err', 9000);
        } else if (warnings.length) {
          toast(mocked ? 'Image labels suggested. Review them before generating the script.' : warnings[0], mocked ? 'info' : 'warn', 8000);
        } else {
          toast('Images analysed. Review the room labels before generating the script.', 'ok', 5000);
        }
      }
      return project.imageAnalysis;
    } catch (err) {
      if (!quiet) toast(`Image analysis failed: ${err.message}`, 'err', 7000);
      return null;
    } finally {
      state.analyzingImages = false;
      state.analysisProgress = null;
      paint();
    }
  }

  async function regenerateScene(sceneId) {
    const scene = findScene(sceneId);
    const property = currentProperty();
    if (!scene || !property) return;
    if (!activeCustomGuide()) return toast('Create or select a custom video style first — generation runs exclusively on your configured custom style.', 'err');
    const agent = currentAgent();
    const settings = project.script.settings;
    const btn = root.querySelector(`[data-regenerate-scene="${sceneId}"]`);
    if (btn) { btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> Regenerating…'; }
    try {
      const plan = (property.photos || []).map((image, index) => ({
        index,
        image,
        category: project.imageAnalysis?.images?.[index]?.category || propertyPhotoLabel(index),
        label: project.imageAnalysis?.images?.[index]?.label || propertyPhotoLabel(index),
      }));
      // Regeneration keeps the exact tour context. A clip after the first one
      // receives the previously generated scene so it continues that exact
      // narration and camera path instead of restarting the walkthrough.
      const tourScenes = scenes();
      const position = tourScenes.findIndex((s) => s.id === sceneId) + 1;
      const sceneContext = scriptSceneContext;
      const previous = position > 1 ? sceneContext(tourScenes[position - 2]) : null;
      const following = position > 0 && position < tourScenes.length ? sceneContext(tourScenes[position]) : null;
      // Summary of the past: EVERY earlier scene (room, narration summary,
      // categories, individual references, must-show details, camera) so the
      // writer continues the accumulated story instead of restarting it.
      const pastScenes = position > 1
        ? tourScenes.slice(0, position - 1).map((item) => sceneContext(item)).filter(Boolean)
        : [];
      const pastSummary = pastScenes
        .map((item, i) => `Scene ${i + 1} — ${item.room || 'previous space'}: ${item.summary || item.narration || ''}`.trim())
        .filter((line) => line && !line.endsWith(':'))
        .join('\n');
      // Every clip's references + categories, labelled START/END.
      const scenePlanAll = fullScenePlanForScript();
      const targetPlan = scenePlanAll[position - 1] || {};
      // AUTO-DELETE the old script the moment Regenerate is clicked: clear
      // this clip's narration + visual direction in the UI and in storage
      // (and mark any rendered clip stale) BEFORE asking the writer for a
      // fresh one, so the old words can never leak into the new prompt.
      // Approved photo groups, categories, must-show details and negatives
      // are settings, not script — they are preserved.
      scene.narration = '';
      scene.visualPrompt = '';
      if (project.clips[scene.id]) project.clips[scene.id].stale = true;
      await save();
      const narrationField = root.querySelector(`textarea[data-scene-field="narration"][data-scene-id="${sceneId}"]`);
      if (narrationField) narrationField.value = '';
      const visualField = root.querySelector(`textarea[data-scene-field="visualPrompt"][data-scene-id="${sceneId}"]`);
      if (visualField) visualField.value = '';
      const liveBtn = root.querySelector(`[data-regenerate-scene="${sceneId}"]`);
      if (liveBtn) { liveBtn.disabled = true; liveBtn.innerHTML = '<span class="spinner"></span> Regenerating…'; }
      const result = await api.script({
        property: propertyForApi(property),
        agent: agent || undefined,
        options: {
          sceneCount: 1,
          duration: wholeClipSeconds(scene.duration || settings.duration, settings.duration),
          language: settings.language,
          tone: settings.tone,
          style: settings.videoStyle || '',
          styleGuide: activeCustomGuide() || undefined,
          presenterVisible: presenterVisibilityOn(),
          instructionCustom: settings.instructionCustom || '',
          stageNotes: scriptStageNotes(),
          model: scene.model || settings.scriptModel || config?.models?.script?.model || undefined,
          imagePlan: plan,
          scenePlan: scenePlanAll,
          pastScenes,
          pastSummary,
          focus: {
            id: scene.id,
            room: scene.room,
            // The old script was auto-deleted on click — never send it back.
            narration: '',
            oldScriptDeleted: true,
            visualPrompt: '',
            important: scene.important,
            negatives: sceneNegatives(scene),
            camera: scene.camera,
            photoIndex: attachedRoomIndexes(scene)[0] ?? scene.photoIndex,
            photoIndexes: attachedRoomIndexes(scene),
            labels: targetPlan.labels || [],
            categories: targetPlan.categories || sceneCategories(attachedRoomIndexes(scene)),
            references: targetPlan.references || attachedRoomIndexes(scene).map((i) => propertyPhotoTitle(i)),
            clipLabel: targetPlan.clipLabel || clipPositionLabel(position - 1, tourScenes.length),
            isStart: position === 1,
            isEnd: position === tourScenes.length && tourScenes.length > 0,
            pastScenes,
            pastSummary,
            presenter: sceneIsPresenter(scene),
            presenterVisible: presenterVisibilityOn(),
            duration: wholeClipSeconds(scene.duration || settings.duration, settings.duration),
            start: scene.start,
            end: scene.end,
            timestamp: scene.timestamp,
            role: scene.role,
            direction: scene.direction,
            position,
            total: tourScenes.length,
            previous,
            next: following,
          },
        },
      });
      const next = (result.scenes || [])[0];
      if (!next) throw new Error('No scene returned by the script model');
      scene.room = next.room || scene.room;
      scene.narration = next.narration || scene.narration;
      scene.visualPrompt = next.visualPrompt || scene.visualPrompt;
      scene.important = next.important || scene.important;
      scene.negatives = next.negatives || sceneNegatives(scene);
      scene.camera = next.camera || scene.camera;
      // A regenerated timestamped scene keeps its original beat, camera path
      // and window so the 30-second sequence stays in sync end to end.
      if (next.timestamp || scene.timestamp) {
        scene.timestamp = next.timestamp || scene.timestamp;
        scene.start = Number.isFinite(Number(next.start)) ? Number(next.start) : scene.start;
        scene.end = Number.isFinite(Number(next.end)) ? Number(next.end) : scene.end;
        scene.role = next.role || scene.role || '';
        scene.direction = next.direction || scene.direction || '';
        const windowSeconds = scene.end != null && scene.start != null ? scene.end - scene.start : 0;
        scene.duration = wholeClipSeconds(windowSeconds > 0 ? windowSeconds : (next.duration || scene.duration), settings.duration);
      } else {
        scene.duration = wholeClipSeconds(next.duration || scene.duration, settings.duration);
      }
      if (Number.isInteger(Number(next.photoIndex))) {
        const suggested = clamp(Number(next.photoIndex), 0, Math.max(0, (property.photos || []).length - 1));
        const approved = scenePhotoList(scene);
        scene.photoIndexes = approved.length ? approved : [suggested];
        scene.photoIndex = approved.includes(suggested) ? suggested : scene.photoIndexes[0];
        scene.photoLabel = scene.photoIndex != null ? propertyPhotoLabel(scene.photoIndex) : '';
      }
      scene.model = scene.model || settings.scriptModel || config?.models?.script?.model || '';
      await save();
      paint();
      toast('Scene regenerated.', 'ok');
    } catch (err) {
      toast(`Could not regenerate scene: ${err.message}`, 'err', 7000);
      paint();
    }
  }
  async function generateScript() {
    const property = currentProperty();
    if (!property) return toast('Choose a property first', 'err');
    // Default styles are disabled: generation executes exclusively using the
    // user-configured custom style, so one must be selected first.
    if (!activeCustomGuide()) return toast('Create or select a custom video style first — generation runs exclusively on your configured custom style.', 'err');
    if (state.generatingScript) return;
    const agent = currentAgent();
    const settings = project.script.settings;
    const genButtons = [...root.querySelectorAll('[data-gen-script], [data-gen-all-script]')];
    const originalLabels = new Map(genButtons.map((btn) => [btn, btn.innerHTML]));
    const setProgress = (label) => {
      root.querySelectorAll('[data-gen-script], [data-gen-all-script]').forEach((btn) => {
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner light"></span> ${label}`;
      });
    };
    let written = 0;
    let total = 0;
    state.generatingScript = true;
    // Switch straight into the script section and show the live progress
    // banner before any network call, so the click never looks idle.
    state.scriptReview = false;
    state.writingClip = null;
    state.scriptStatus = 'Preparing the approved scene plan…';
    paintStepBodyOnly();
    setProgress(state.scriptStatus);
    try {
      let analysis = project.imageAnalysis;
      if (!analysis?.analyzedAt || !Array.isArray(analysis?.images) || analysis.images.length !== Math.min((property.photos || []).length, IMAGE_ANALYSIS_LIMIT) || analysis.propertyId !== property.id) {
        analysis = await analyzePropertyImages({ quiet: true });
      }
      const plan = (property.photos || []).map((image, index) => ({
        index,
        image,
        category: analysis?.images?.[index]?.category || propertyPhotoLabel(index),
        label: analysis?.images?.[index]?.label || propertyPhotoLabel(index),
      }));

      // Every clip's references + categories + must-show details, labelled
      // START/END — sent with every sequential call at highest priority.
      const scenePlan = fullScenePlanForScript();
      total = scenes().length;
      if (!total) throw new Error('Create the scene plan first, then generate the script.');
      state.scriptStatus = 'Queuing every clip for regeneration…';
      paintStepBodyOnly();
      setProgress(state.scriptStatus);
      // Auto-delete the old script before regenerating everything: clear
      // every narration/visual direction (approved photo groups, categories,
      // details and negatives stay) so stale wording cannot be reused.
      scenes().forEach((scene) => {
        scene.narration = '';
        scene.visualPrompt = '';
        if (project.clips[scene.id]) project.clips[scene.id].stale = true;
      });
      await save();
      state.scriptStatus = `Starting clip 1 of ${total}…`;
      paintStepBodyOnly();
      setProgress(state.scriptStatus);

      // SEQUENTIAL BACKEND PIPELINE (no mock): the server strictly controls
      // the iteration — it writes clip 1, emits its completion event, then
      // starts clip 2 from clip 1's trailing state (final camera vector +
      // last narration line), and so on. Each payload the server sends the
      // writer is dynamically filtered to ONLY that scene's images. This
      // client consumes the streamed status events ("Writing clip n of N..."
      // → "Clip n Complete"): every completed clip is applied, saved and
      // painted immediately — the stream reader awaits this handler before
      // processing the next event — so each clip displays the moment it is
      // generated, one after the other.
      let tourTitle = '';
      let streamError = null;
      const applyClip = async (generated, positionHint) => {
        if (!generated || !String(generated.narration || '').trim()) return;
        const position = Number.isInteger(Number(generated.__position))
          ? Number(generated.__position)
          : (Number.isInteger(Number(positionHint)) ? Number(positionHint) : 0);
        const scene = scenes().find((item) => item.id === generated.id)
          || (position > 0 ? scenes()[position - 1] : null)
          || null;
        if (!scene) return;
        scene.room = generated.room || scene.room;
        scene.narration = generated.narration || '';
        scene.visualPrompt = generated.visualPrompt || '';
        scene.important = generated.important || scene.important || '';
        scene.negatives = generated.negatives || sceneNegatives(scene);
        scene.camera = generated.camera || scene.camera;
        if (generated.timestamp || scene.timestamp) {
          scene.timestamp = generated.timestamp || scene.timestamp;
          scene.start = Number.isFinite(Number(generated.start)) ? Number(generated.start) : scene.start;
          scene.end = Number.isFinite(Number(generated.end)) ? Number(generated.end) : scene.end;
          scene.role = generated.role || scene.role || '';
          scene.direction = generated.direction || scene.direction || '';
          const windowSeconds = scene.end != null && scene.start != null ? scene.end - scene.start : 0;
          scene.duration = wholeClipSeconds(windowSeconds > 0 ? windowSeconds : (generated.duration || scene.duration), settings.duration);
        } else {
          scene.duration = wholeClipSeconds(generated.duration || scene.duration || settings.duration, settings.duration);
        }
        const approved = scenePhotoList(scene).filter((i) => plan[i]);
        if (approved.length) {
          scene.photoIndexes = approved;
          scene.photoIndex = approved[0];
          scene.photoLabel = plan[approved[0]]?.label || propertyPhotoLabel(approved[0]);
        }
        scene.model = generated.model || settings.scriptModel || config?.models?.script?.model || scene.model || '';
        if (project.audio[scene.id]) {
          scene.duration = wholeClipSeconds(project.audio[scene.id].duration || scene.duration, scene.duration);
        }
        written += 1;
        // Persist after every clip so progress survives a later failure,
        // and reveal each finished clip in the UI as it lands.
        state.scriptStatus = position && position < total
          ? `Clip ${position} complete — writing clip ${position + 1} of ${total}…`
          : 'Finishing the script…';
        await save();
        paintStepBodyOnly();
        setProgress(state.scriptStatus);
      };
      const finalPayload = await api.scriptSequence({
        property: propertyForApi(property),
        agent: agent || undefined,
        options: {
          sceneCount: total,
          duration: settings.duration,
          language: settings.language,
          tone: settings.tone,
          style: settings.videoStyle || '',
          styleGuide: activeCustomGuide() || undefined,
          presenterVisible: presenterVisibilityOn(),
          instructionCustom: settings.instructionCustom || '',
          stageNotes: scriptStageNotes(),
          model: settings.scriptModel || config?.models?.script?.model || undefined,
          // The full approved plan is sent ONCE; the backend filters the
          // image array per clip to only that scene's assigned images.
          imagePlan: plan,
          scenePlan,
          sequential: true,
        },
      }, async (event) => {
        if (event.type === 'clip-start') {
          // Reveal which clip is being written before it lands: repaint the
          // step so that scene's card shows a live "writing" state, then keep
          // the progress label on the freshly rendered buttons.
          state.writingClip = event.position;
          state.scriptStatus = event.message || `Writing clip ${event.position} of ${event.total || total}…`;
          paintStepBodyOnly();
          setProgress(state.scriptStatus);
          return;
        }
        if (event.type === 'clip-complete') {
          state.writingClip = null;
          await applyClip(event.scene ? { ...event.scene, __position: event.position } : null, event.position);
          return;
        }
        if (event.type === 'error') {
          streamError = event;
          // Clips the server already completed (e.g. missed in a non-stream
          // transport) are still applied; written ones are kept.
          if (Array.isArray(event.scenes)) {
            for (const [sceneIndex, generatedScene] of event.scenes.entries()) {
              if (!scenes()[sceneIndex]?.narration) {
                await applyClip({ ...generatedScene, __position: sceneIndex + 1 }, sceneIndex + 1);
              }
            }
          }
        }
      });
      if (streamError) {
        const err = new Error(streamError.error || streamError.message || 'Script generation failed');
        err.status = streamError.status;
        throw err;
      }
      if (finalPayload?.title) tourTitle = finalPayload.title;
      // Non-streaming transports: apply any scenes returned in one payload.
      if (!written && Array.isArray(finalPayload?.scenes)) {
        for (const [sceneIndex, generatedScene] of finalPayload.scenes.entries()) {
          await applyClip({ ...generatedScene, __position: sceneIndex + 1 }, sceneIndex + 1);
        }
      }
      if (written < total) throw new Error(`The script model returned ${written} of ${total} clips.`);

      if (tourTitle && isDefaultTitle(project.title)) project.title = tourTitle;
      project.status = 'ready';
      state.scriptReview = false;
      state.step = 4;
      project.step = 4;
      await save();
      paint();
      toast(`Script ready — ${total} clips written one after another, each continuing the last. Review per scene.`, 'ok');
    } catch (err) {
      await save().catch(() => {});
      paint();
      toast(
        written
          ? `Script generation stopped at clip ${written + 1} of ${total}: ${err.message} The ${written} clip(s) already written were kept — press Generate all script to write the rest.`
          : `Script generation failed at clip 1 of ${total || '?'}: ${err.message}`,
        'err',
        9000,
      );
    } finally {
      state.generatingScript = false;
      state.writingClip = null;
      state.scriptStatus = '';
      genButtons.forEach((btn) => {
        btn.disabled = false;
        btn.innerHTML = originalLabels.get(btn) || `${icon('sparkles')} Generate script`;
      });
      // Repaint the Script step one last time so the header returns to
      // "Generated script", the queue chips clear and the live buttons are
      // re-enabled even when the run ended with an error.
      if (state.step === 4) paintStepBodyOnly();
    }
  }

  // ── Rendering ────────────────────────────────────────────────────────
  function shell() {
    const stats = projectStats(project);
    const property = currentProperty();
    const status = deriveStatus(project);
    const mock = Boolean(config?.mockMode);
    return `
      <div class="wizard-head">
        <div class="project-head">
          <button class="btn btn-ghost btn-icon" data-back title="Back to dashboard">${icon('left')}</button>
          <div>
            <input class="project-name-input" data-project-title value="${esc(project.title || 'Untitled tour')}" aria-label="Tour title" />
            <div class="flex wrap" style="gap:8px;margin-top:5px">
              ${statusBadge(status, { mock: mock && status !== 'draft' })}
              <span class="tiny muted">${property ? `${icon('home')} ${esc(property.title)}` : 'No property selected'}</span>
              <span class="tiny faint" data-save-state>All changes saved</span>
            </div>
          </div>
        </div>
        <div class="page-actions">
          <button class="btn" data-back>${icon('folder')} All tours</button>
        </div>
      </div>

      <div class="stepper">
        ${STEPS.map((s, i) => {
          const done = s.n < state.step;
          const active = s.n === state.step;
          return `${i ? '<span class="step-line"></span>' : ''}
            <button class="step-item ${done ? 'done' : ''} ${active ? 'active' : ''}" data-step="${s.n}">
              <span class="num">${done ? '✓' : s.n}</span>
              <span class="step-name">${s.name}</span>
            </button>`;
        }).join('')}
      </div>

      <div class="wizard-panel">
        <div class="wizard-body" data-step-body>${stepBody()}</div>
        <div class="wizard-foot">
          <div class="flex">
            ${state.step > 1 ? `<button class="btn" data-prev>${icon('left')} Back</button>` : '<span class="small faint">Step 1 — choose the listing</span>'}
          </div>
          <div class="flex">
            ${state.step === 6 && stats.done ? `<button class="btn" data-step="7">Review export ${icon('right')}</button>` : ''}
            ${state.step === 3 ? `<button class="btn btn-primary" data-save-continue ${state.analyzingImages ? 'disabled' : ''}>${icon('check')} Save and continue ${icon('right')}</button>` : ''}
            ${state.step < 6 && state.step !== 3 ? `<button class="btn btn-primary" data-next>Save &amp; continue ${icon('right')}</button>` : ''}
            ${state.step === 6 ? `<button class="btn btn-primary" data-start>${icon('sparkles')} ${stats.done || stats.failed ? 'Generate / resume' : 'Start generation'}</button>` : ''}
            ${state.step === 7 ? `<button class="btn btn-primary" data-back>Done ${icon('right')}</button>` : ''}
          </div>
        </div>
      </div>

      <input type="file" accept="audio/*" data-audio-input class="hidden" />
    `;
  }

  function stepBody() {
    let body;
    switch (state.step) {
      case 1:
        body = stepProperty();
        break;
      case 2:
        body = stepPresenter();
        break;
      case 3:
        body = stepImages();
        break;
      case 4:
        body = stepScript();
        break;
      case 5:
        body = stepVoice();
        break;
      case 6:
        body = stepGenerate();
        break;
      case 7:
        body = stepExport();
        break;
      default:
        body = stepProperty();
    }
    const stage = STEPS[Math.min(7, Math.max(1, state.step)) - 1]?.key;
    return `${body}${stageInstructionPanel(stage)}`;
  }

  function stepProperty() {
    const selected = currentProperty();
    return `
      <h2 class="wizard-title">Choose the property</h2>
      <p class="wizard-desc">The listing description and specs become the source material for every word the presenter says.</p>
      ${
        properties.length
          ? `<div class="select-grid">
              ${properties
                .map(
                  (p) => `<article class="select-card ${project.propertyId === p.id ? 'selected' : ''}" data-select-property="${p.id}">
                    <div class="select-check">${icon('check')}</div>
                    <div class="thumb">${p.photos?.[0] ? `<img src="${p.photos[0]}" alt="" />` : `<div class="thumb placeholder">${icon('home')}</div>`}</div>
                    <div class="body">
                      <div class="name truncate">${esc(p.title)}</div>
                      <div class="meta truncate">${esc(p.address || 'No address')}</div>
                      <div class="meta">${[p.beds && `${p.beds} bd`, p.baths && `${p.baths} ba`, p.sqft && `${p.sqft} sq ft`].filter(Boolean).map(esc).join(' · ') || 'Add specs'}</div>
                    </div>
                  </article>`
                )
                .join('')}
            </div>`
          : `<div class="empty">
              <div class="empty-icon">${icon('home')}</div>
              <h3>No properties yet</h3>
              <p>Add a listing with a detailed description, specs and photos. You only need to do this once — reuse it for future tours.</p>
              <button class="btn btn-accent" data-add-property>${icon('plus')} Add property</button>
            </div>`
      }
      <div class="flex wrap mt-3">
        <button class="btn" data-add-property>${icon('plus')} New property</button>
        ${selected ? `<button class="btn" data-edit-property="${selected.id}">${icon('edit')} Edit “${esc(selected.title)}”</button>` : ''}
      </div>
      ${
        selected
          ? `<div class="callout info mt-3">${icon('info')} <strong>${esc(selected.title)}</strong>${
              selected.price ? ` · ${esc(selected.price)}` : ''
            }${selected.beds ? ` · ${esc(selected.beds)} bd` : ''}${selected.baths ? ` · ${esc(selected.baths)} ba` : ''}${
              selected.sqft ? ` · ${esc(selected.sqft)} sq ft` : ''
            }. ${esc((selected.description || '').slice(0, 220))}${(selected.description || '').length > 220 ? '…' : ''}</div>`
          : ''
      }
    `;
  }

  function stepPresenter() {
    const selected = currentAgent();
    // One truth: presenterMode (default) AND presenterVisible (hard override).
    const usingPresenter = presenterVisibilityOn() && project.script.settings.presenterMode !== false;
    return `
      <h2 class="wizard-title">Choose the presenter</h2>
      <p class="wizard-desc">A presenter portrait enables lip-synced delivery. Their bio and voice notes shape how the script is written.</p>
      <div class="gen-toolbar" style="margin-bottom:18px">
        <label class="switch">
          <input type="checkbox" data-presenter-mode ${usingPresenter ? 'checked' : ''} />
          <span class="switch-track"></span>
          <span class="switch-label">Presenter-led lip-sync</span>
        </label>
        <span class="hint">${usingPresenter ? 'Each scene can be a talking-head lip-sync shot or a property b-roll shot.' : 'All scenes render as property b-roll without lip-sync. Narration audio is optional.'}</span>
      </div>
      ${
        agents.length
          ? `<div class="select-grid">
              <article class="select-card ${!project.agentId ? 'selected' : ''}" data-select-agent="none">
                <div class="select-check">${icon('check')}</div>
                <div class="thumb placeholder">${icon('video')}</div>
                <div class="body">
                  <div class="name">No presenter — b-roll only</div>
                  <div class="meta">Cinematic property shots with narration captions optional</div>
                </div>
              </article>
              ${agents
                .map(
                  (a) => `<article class="select-card ${project.agentId === a.id ? 'selected' : ''}" data-select-agent="${a.id}">
                    <div class="select-check">${icon('check')}</div>
                    <div class="thumb">${a.image ? `<img src="${a.image}" alt="" />` : `<div class="thumb placeholder">${icon('user')}</div>`}</div>
                    <div class="body">
                      <div class="name truncate">${esc(a.name)}</div>
                      <div class="meta truncate">${esc(a.role || 'Presenter')}</div>
                      <div class="meta truncate">${esc((a.bio || '').slice(0, 70))}</div>
                    </div>
                  </article>`
                )
                .join('')}
            </div>`
          : `<div class="empty">
              <div class="empty-icon">${icon('users')}</div>
              <h3>No presenters yet</h3>
              <p>Add a presenter with a clear front-facing portrait, a biography and delivery notes. This is what makes the tour feel like a real host is showing the home.</p>
              <button class="btn btn-accent" data-add-agent>${icon('plus')} Add presenter</button>
            </div>`
      }
      <div class="flex wrap mt-3">
        <button class="btn" data-add-agent>${icon('plus')} New presenter</button>
        ${selected ? `<button class="btn" data-edit-agent="${selected.id}">${icon('edit')} Edit “${esc(selected.name)}”</button>` : ''}
      </div>
      ${
        selected
          ? `<div class="callout info mt-3">${icon('user')} <strong>${esc(selected.name)}</strong> — ${esc(selected.role || 'Presenter')}. ${
              selected.bio ? `${esc(selected.bio.slice(0, 260))}${selected.bio.length > 260 ? '…' : ''}` : ''
            }${selected.voiceStyle ? ` <em>Delivery: ${esc(selected.voiceStyle)}</em>` : ''}${
              selected.voiceClone?.status === 'cloned'
                ? ' <span class="badge completed">Cloned voice</span>'
                : selected.voiceSample
                  ? ' <span class="badge processing">Voice sample saved</span>'
                  : ''
            }</div>`
          : ''
      }
    `;
  }

  function categorizedImages() {
    const property = currentProperty();
    const photos = property?.photos || [];
    const rows = ensureImageAnalysisRows(photos);
    const groups = new Map();
    photos.forEach((src, index) => {
      const row = rows[index] || {};
      const label = row.label || row.category || propertyPhotoLabel(index) || 'Interior';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push({ index, src, label, row });
    });
    // Order rows by scene priority (the same order used to pre-assign scene
    // image references), with custom tags kept in first-seen order.
    const rank = (label) => WALKTHROUGH_RANK.get(String(label).toLowerCase()) ?? WALKTHROUGH_ORDER.length;
    return [...groups.entries()].sort((a, b) => rank(a[0]) - rank(b[0]));
  }

  async function maybeAutoAnalyzeImages({ force = false } = {}) {
    const property = currentProperty();
    const photos = property?.photos || [];
    if (!photos.length || state.analyzingImages) return;
    const has = Boolean(project.imageAnalysis?.analyzedAt)
      && Array.isArray(project.imageAnalysis?.images)
      && project.imageAnalysis.images.length === Math.min(photos.length, IMAGE_ANALYSIS_LIMIT)
      && project.imageAnalysis.propertyId === property.id;
    if (has && !force) return;
    await analyzePropertyImages({ force });
  }

  function buildScenePlan({ count, duration, preserveText = true } = {}) {
    const property = currentProperty();
    const photos = property?.photos || [];
    ensureImageAnalysisRows(photos);
    const total = clamp(Number(count) || Number(project.script.settings.sceneCount) || 6, 1, 12);
    const secs = wholeClipSeconds(duration || project.script.settings.duration, 8);
    const existing = scenes();
    const labelsFor = photos.map((_, index) => propertyPhotoLabel(index));

    // The timestamped 30-second cut always uses its four fixed beats: arrival,
    // slow pan, adjoining flow and hallway exit.
    if ((project.script.settings.videoStyle || '') === 'timestamped') {
      const groupsByBeat = TIMESTAMPED_BEATS.map(() => []);
      let aisle = 0;
      while (photos.length && groupsByBeat.some((group) => !group.length)) {
        const slot = groupsByBeat.findIndex((group) => !group.length);
        groupsByBeat[slot].push(aisle++ % Math.max(1, photos.length));
        if (aisle > photos.length * 4 + 4) break;
      }
      photos.forEach((_, index) => {
        if (groupsByBeat.some((group) => group.includes(index))) return;
        const label = labelsFor[index].toLowerCase();
        const hallwayBeat = groupsByBeat[3];
        const isHallway = /hallway|hall|stair|corridor|passage|foyer|entry/.test(label);
        const target = isHallway && hallwayBeat.length < 6 ? 3 : groupsByBeat.reduce((best, group, i) => (group.length < groupsByBeat[best].length ? i : best), 0);
        groupsByBeat[target].push(index);
      });
      const next = groupsByBeat.map((group, i) => {
        const prev = existing[i] || {};
        const primary = group[0] != null ? group[0] : null;
        const label = primary != null ? labelsFor[primary] : (prev.room || `Scene ${i + 1}`);
        const keep = preserveText && String(prev.narration || '').trim();
        const beat = TIMESTAMPED_BEATS[i];
        return {
          id: prev.id || uid(),
          room: keep ? (prev.room || label) : label,
          narration: prev.narration || '',
          visualPrompt: prev.visualPrompt || '',
          important: prev.important || '',
          negatives: prev.negatives || defaultNegatives(),
          camera: prev.camera || beat.camera,
          duration: beat.end - beat.start,
          start: beat.start,
          end: beat.end,
          timestamp: `${beatLabel(beat.start)}–${beatLabel(beat.end)}`,
          role: beat.role,
          direction: '',
          presenter: prev.presenter,
          photoIndex: primary,
          photoIndexes: group,
          photoLabel: primary != null ? label : (prev.photoLabel || prev.room || ''),
          model: prev.model || project.script.settings.scriptModel || '',
          status: prev.status || 'draft',
        };
      });
      project.script.scenes = next;
      project.script.settings.sceneCount = 4;
      // The global "seconds per scene" setting stays the fallback for other
      // styles; timestamped beats carry their own durations.
      return next;
    }

    // Balanced category allocation: divide the distinct categories evenly
    // across the scenes (per-scene categories = available_categories /
    // total_scenes, differing by at most one) and assign each scene exactly
    // that subset, so every clip gets equal visual coverage and the first
    // scene is never front-loaded. Categories keep walkthrough order
    // (exterior → living spaces → private rooms → outdoor living), so the
    // chunks still flow as one continuous tour.
    const distinctLabels = [];
    const seenLabels = new Set();
    labelsFor.forEach((label) => {
      const key = String(label || '').toLowerCase();
      if (!seenLabels.has(key)) { seenLabels.add(key); distinctLabels.push(label); }
    });
    const rankOf = (label) => WALKTHROUGH_RANK.get(String(label || '').toLowerCase()) ?? WALKTHROUGH_ORDER.length;
    distinctLabels.sort((a, b) => rankOf(a) - rankOf(b));

    const categoryTotal = distinctLabels.length;
    const baseCount = Math.floor(categoryTotal / total);
    const remainder = categoryTotal % total;
    // Remainder categories go to the LAST scenes, never front-loading scene 1.
    const counts = Array.from({ length: total }, (_, i) => baseCount + (i >= total - remainder ? 1 : 0));
    const sceneCategorySets = [];
    let cursor = 0;
    for (let i = 0; i < total; i++) {
      sceneCategorySets.push(new Set(distinctLabels.slice(cursor, cursor + counts[i]).map((label) => String(label).toLowerCase())));
      cursor += counts[i];
    }

    // Each photo joins the single scene whose subset owns its category.
    const groups = Array.from({ length: total }, () => []);
    photos.forEach((_, index) => {
      const key = String(labelsFor[index] || '').toLowerCase();
      const owner = sceneCategorySets.findIndex((set) => set.has(key));
      if (owner >= 0) groups[owner].push(index);
    });
    // Safety net: a photo matching no subset (label drift) joins the
    // least-loaded scene rather than being dropped.
    const placed = new Set(groups.flat());
    photos.forEach((_, index) => {
      if (placed.has(index)) return;
      const target = groups.reduce((best, group, i) => (group.length < groups[best].length ? i : best), 0);
      groups[target].push(index);
      placed.add(index);
    });
    // Keep a manually chosen primary photo first when it still fits the
    // scene's balanced subset.
    groups.forEach((group, i) => {
      const prev = existing[i] || {};
      const prevPrimary = Number.isInteger(Number(prev.photoIndex)) && photos[Number(prev.photoIndex)]
        ? Number(prev.photoIndex)
        : null;
      if (prevPrimary != null && group.includes(prevPrimary) && group[0] !== prevPrimary) {
        group.splice(group.indexOf(prevPrimary), 1);
        group.unshift(prevPrimary);
      }
    });

    const next = groups.map((group, i) => {
      const prev = existing[i] || {};
      const primary = group[0] != null ? group[0] : null;
      const label = primary != null ? labelsFor[primary] : (prev.room || `Scene ${i + 1}`);
      const keep = preserveText && String(prev.narration || '').trim();
      return {
        id: prev.id || uid(),
        room: keep ? (prev.room || label) : label,
        narration: prev.narration || '',
        visualPrompt: prev.visualPrompt || '',
        important: prev.important || '',
        negatives: prev.negatives || defaultNegatives(),
        camera: prev.camera || 'slow push-in',
        duration: secs,
        presenter: prev.presenter,
        photoIndex: primary,
        photoIndexes: group,
        photoLabel: primary != null ? label : (prev.photoLabel || prev.room || ''),
        model: prev.model || project.script.settings.scriptModel || '',
        status: prev.status || 'draft',
      };
    });

    project.script.scenes = next;
    project.script.settings.sceneCount = total;
    project.script.settings.duration = secs;
    return next;
  }

  function ensureScenePlan({ force = false, preserveText = true } = {}) {
    const property = currentProperty();
    const photos = property?.photos || [];
    const timestamped = (project.script.settings.videoStyle || '') === 'timestamped';
    const desired = timestamped ? 4 : clamp(Number(project.script.settings.sceneCount) || 6, 1, 12);
    const list = scenes();
    const needs = force
      || !list.length
      || list.length !== desired
      || list.some((s, i) => s.photoIndex == null && photos.length)
      || (timestamped && list.some((s, i) => !s.timestamp || s.start !== TIMESTAMPED_BEATS[i]?.start || s.end !== TIMESTAMPED_BEATS[i]?.end));
    if (!needs) return list;
    return buildScenePlan({ count: desired, duration: project.script.settings.duration, preserveText: preserveText && list.some((s) => String(s.narration || '').trim()) });
  }

  async function saveAndContinueFromImages() {
    if (state.analyzingImages) return;
    await maybeAutoAnalyzeImages();
    // Lock in segmentation by ensuring labels exist for every image.
    const photos = (currentProperty()?.photos) || [];
    ensureImageAnalysisRows(photos);
    // Auto-aggregate scene groups based on selected scene count.
    buildScenePlan({ count: project.script.settings.sceneCount, duration: project.script.settings.duration, preserveText: true });
    await save();
    toast('Image segmentation saved. Scene groups were pre-assigned.', 'ok');
    await setStep(4);
  }

  function stepImages() {
    const property = currentProperty();
    const photos = property?.photos || [];
    const labels = Array.isArray(project.imageAnalysis?.images) ? project.imageAnalysis.images : [];
    const analyzed = Boolean(project.imageAnalysis?.analyzedAt);
    const progress = state.analysisProgress;
    const analysisLabel = progress?.stage === 'preparing'
      ? 'Preparing photos…'
      : progress
        ? `Analysing ${progress.done}/${progress.total}…`
        : 'Analysing…';
    const groups = photos.length ? categorizedImages() : [];

    return `
      <div class="between wrap" style="align-items:flex-start;gap:14px">
        <div>
          <h2 class="wizard-title">Image analysis &amp; segmentation</h2>
          <p class="wizard-desc" style="margin-bottom:0">Automatically categorize every property photo, review the labels, then save and continue to scriptwriting.</p>
        </div>
        <div class="flex wrap" style="gap:8px">
          <button class="btn" data-analyze-images ${state.analyzingImages ? 'disabled' : ''}>${state.analyzingImages ? `<span class="spinner"></span> ${analysisLabel}` : icon('sparkles') + (analyzed ? ' Re-analyze images' : ' Analyze images')}</button>
        </div>
      </div>

      ${!property ? `<div class="callout warn mt-3">${icon('alert')} Choose a property first so its photos can be analyzed.</div>` : ''}
      ${property && !photos.length ? `<div class="callout warn mt-3">${icon('alert')} This property has no images yet. Add photos in the Property step, then come back to analyze them.</div>` : ''}

      <div class="card card-pad mt-3">
        <div class="between wrap" style="gap:10px;align-items:flex-start">
          <div>
            <h3 style="margin:0;font-size:15px">Automated categorization</h3>
            <p class="small muted" style="margin:4px 0 0">On this step VITOUR sorts photos into categories like Kitchen, Living Room, Dining Room, Interior, Exterior, and Garage. You can adjust any label, save your own categories such as Gym, or type a one-off custom tag.</p>
          </div>
          <span class="badge ${analyzed ? 'completed' : 'draft'}">${analyzed ? `${labels.length} categorized` : 'Not analyzed yet'}</span>
        </div>
        ${project.imageAnalysis?.warning ? `<div class="callout warn mt-2">${icon('alert')} ${esc(project.imageAnalysis.warning)}</div>` : ''}
        ${state.analyzingImages ? `<div class="callout info mt-2"><span class="spinner"></span> ${analysisLabel} Large photo sets are processed in small batches; keep this tab open until it finishes.</div>` : ''}
        <div class="stats mt-3" style="grid-template-columns:repeat(3,minmax(0,1fr));margin-bottom:0">
          <div class="stat"><div class="stat-label">Photos</div><div class="stat-value">${photos.length}</div></div>
          <div class="stat"><div class="stat-label">Categories</div><div class="stat-value">${groups.length}</div></div>
          <div class="stat"><div class="stat-label">Status</div><div class="stat-value" style="font-size:18px">${analyzed ? 'Ready' : 'Pending'}</div></div>
        </div>
      </div>

      <div class="card card-pad mt-3">
        <div class="between wrap" style="gap:10px;align-items:flex-start">
          <div>
            <h3 style="margin:0;font-size:15px">Categorized images</h3>
            <p class="small muted" style="margin:4px 0 0">Images are organized into horizontal rows by category, ordered by scene priority — exterior first, then living spaces, private rooms and outdoor areas. Use the label menu on any thumbnail to fix or customize its category.</p>
          </div>
          <span class="tiny muted">Click a label to change it. Save custom categories to reuse them.</span>
        </div>

        <div class="category-saved mt-3" data-saved-categories>
          <div class="between wrap" style="gap:8px;align-items:center">
            <div>
              <strong style="font-size:12px">Saved image categories</strong>
              <div class="tiny muted">Save a category like Gym once — it appears in every image's label menu, in every project, and is offered to image analysis.</div>
            </div>
            <div class="flex" style="gap:6px;align-items:center">
              <input class="input input-sm" style="min-width:170px" data-new-category-input placeholder="e.g. Gym" value="${esc(state.newCategoryName || '')}" aria-label="New image category name" />
              <button type="button" class="btn btn-accent btn-sm" data-save-category>${icon('plus')} Save category</button>
            </div>
          </div>
          ${customCategories.length
            ? `<div class="category-saved-list mt-2">
                ${customCategories.map((label) => `<span class="category-saved-chip" data-saved-category="${esc(label)}">${esc(label)}<button type="button" class="category-chip-remove" data-remove-category="${esc(label)}" aria-label="Remove saved category ${esc(label)}" title="Remove saved category ${esc(label)}">${icon('x')}</button></span>`).join('')}
              </div>`
            : `<div class="tiny faint mt-2">No custom categories saved yet. Try Gym, Laundry room, Rooftop or Study nook.</div>`}
        </div>

        ${groups.length ? `<div class="category-priority mt-3">
          <div class="between wrap" style="gap:6px;align-items:baseline">
            <strong style="font-size:12px">Scene priority</strong>
            <span class="tiny muted">Image references are added to scenes from left to right in this order.</span>
          </div>
          <div class="category-priority-list">
            ${groups.map(([label], index) => `<span class="priority-chip"><span class="priority-num">${index + 1}</span>${esc(label)}</span>`).join('')}
          </div>
        </div>
        <div class="category-rows mt-3">
          ${groups.map(([label, items], groupIndex) => `
            <section class="category-row" data-category-row="${esc(label)}">
              <div class="category-row-head">
                <div class="flex" style="gap:8px;align-items:center">
                  <span class="priority-badge" title="Scene priority ${groupIndex + 1}">#${groupIndex + 1}</span>
                  <span class="category-pill">${esc(label)}</span>
                  <span class="tiny muted">${items.length} image${items.length === 1 ? '' : 's'}</span>
                </div>
              </div>
              <div class="category-strip" aria-label="${esc(label)} images">
                ${items.map(({ index, src }) => {
                  const row = labels[index] || {};
                  const value = row.label || row.category || propertyPhotoLabel(index);
                  const known = availableLabels().find((opt) => opt.toLowerCase() === String(value).toLowerCase());
                  const selectValue = known || '__custom__';
                  const isKnown = Boolean(known);
                  return `<div class="category-thumb" data-photo-plan-item="${index}">
                    <div class="category-thumb-media"><img src="${esc(src)}" alt="Property image ${index + 1}" loading="lazy" /><span class="category-thumb-num">${index + 1}</span></div>
                    <select class="select select-sm" data-image-label-select="${index}" aria-label="Category for image ${index + 1}">
                      ${ROOM_LABELS.map((opt) => `<option value="${esc(opt)}" ${opt === selectValue ? 'selected' : ''}>${esc(opt)}</option>`).join('')}
                      ${customCategories.length
                        ? `<optgroup label="Saved categories">${customCategories.map((opt) => `<option value="${esc(opt)}" ${opt === selectValue ? 'selected' : ''}>${esc(opt)}</option>`).join('')}</optgroup>`
                        : ''}
                      <option value="__custom__" ${selectValue === '__custom__' ? 'selected' : ''}>Custom…</option>
                    </select>
                    <input class="input input-sm ${selectValue === '__custom__' ? '' : 'hidden'}" data-image-label-custom="${index}" value="${esc(isKnown ? '' : value)}" placeholder="Custom tag" />
                    <button type="button" class="btn btn-sm ${selectValue === '__custom__' ? '' : 'hidden'}" data-save-image-label="${index}" title="Save this label as a reusable image category">${icon('check')} Save category</button>
                  </div>`;
                }).join('')}
              </div>
            </section>`).join('')}
        </div>` : `<div class="empty mt-3" style="padding:28px 16px">
          <div class="empty-icon">${icon('image')}</div>
          <h3>No images to segment</h3>
          <p>${photos.length ? 'Run analysis to categorize the uploaded property photos.' : 'Add property photos first, then analyze and segment them here.'}</p>
          ${photos.length ? `<button class="btn btn-accent" data-analyze-images>${icon('sparkles')} Analyze images</button>` : `<button class="btn" data-step="1">Go to property</button>`}
        </div>`}
      </div>

      <div class="callout info mt-3">${icon('info')} When you click <strong>Save and Continue</strong>, the current segmentation is locked in and scene groups are pre-assigned for the script step.</div>
    `;
  }

  function stepScript() {
    const settings = project.script.settings;
    const list = scenes();
    // No mock mode for scripts: generation always uses the live model.
    const scriptLive = Boolean(config?.features?.openrouter);
    const property = currentProperty();
    const photos = property?.photos || [];
    const modelOptions = [...new Set([settings.scriptModel || config?.models?.script?.model || '', ...state.scriptModels.map((m) => m.id)])].filter(Boolean);
    // Show the scene list for the whole sequential run, even before the first
    // clip lands, so every clip's writing/generated state is visible as it
    // happens instead of the cards appearing only after clip 1 completes.
    const hasScript = Boolean(state.generatingScript) || list.some((s) => String(s.narration || '').trim());
    const scriptProgress = state.scriptStatus || 'Preparing the sequential run…';
    const categoryList = availableCategories();
    const style = stylePreset();
    const voice = voiceProviderInfo();
    const promptGuide = styleGuide();
    const instructionPrompt = `${promptGuide.direction}\n\n${continuityDirective()}`;

    const assignedFor = (scene) => scenePhotoList(scene).filter((i) => photos[i]);

    const matrix = photos.length
      ? `<div class="plan-matrix">
          ${list.map((scene, index) => {
            const assigned = assignedFor(scene);
            const cats = sceneCategories(assigned);
            return `<article class="plan-scene" data-plan-scene="${scene.id}">
              <div class="plan-scene-head">
                <span class="scene-index">${index + 1}</span>
                ${clipBadgeHtml(index, list.length)}
                ${scene.timestamp ? `<span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}
                <input class="input input-sm" style="max-width:200px" data-scene-field="room" data-scene-id="${scene.id}" value="${esc(scene.room)}" aria-label="Scene ${index + 1} name" />
                <span style="flex:1"></span>
                <span class="tiny muted">${assigned.length} reference image${assigned.length === 1 ? '' : 's'}</span>
              </div>
              ${scene.direction ? `<div class="tiny muted" style="margin:2px 0 6px">${esc(scene.direction)}</div>` : ''}
              <div class="plan-scene-cats">
                ${cats.length
                  ? cats.map((label) => `<span class="scene-cat">${esc(label)}</span>`).join('')
                  : `<span class="tiny faint">No categories yet</span>`}
              </div>
              <div class="plan-scene-category-controls">
                <span class="tiny muted">Reference categories</span>
                <div class="cat-toggle-list">
                  ${categoryList.map(({ label, count }) => {
                    const indexes = categoryPhotoIndexes(label);
                    const active = indexes.length > 0 && indexes.every((i) => assigned.includes(i));
                    const partial = !active && indexes.some((i) => assigned.includes(i));
                    return `<button type="button" class="cat-toggle ${active ? 'on' : ''} ${partial ? 'partial' : ''}" data-scene-category="${scene.id}" data-category-label="${esc(label)}" aria-pressed="${active}" title="${active ? `Remove all ${esc(label)} images from this scene` : `Assign all ${count} ${esc(label)} image${count === 1 ? '' : 's'} to this scene`}">${esc(label)} <span>${count}</span></button>`;
                  }).join('')}
                </div>
              </div>
              <div class="plan-scene-strip ${assigned.length ? '' : 'empty'}" data-plan-drop="${scene.id}">
                ${assigned.length
                  ? assigned.map((i) => `<div class="plan-thumb ${i === scene.photoIndex ? 'primary' : ''}" draggable="true" data-plan-drag="${scene.id}:${i}" data-photo-index="${i}" title="${esc(propertyPhotoTitle(i))} — drag to another scene">
                      <img src="${esc(photos[i])}" alt="${esc(propertyPhotoTitle(i))}" loading="lazy" />
                      <span class="plan-thumb-label">${esc(propertyPhotoTitle(i))}</span>
                      <button type="button" class="plan-thumb-remove" data-scene-photo-remove="${scene.id}:${i}" title="Remove from scene" aria-label="Remove image ${i + 1}">${icon('x')}</button>
                      <select class="select select-xs" data-scene-photo-move="${scene.id}:${i}" aria-label="Move image ${i + 1} to another scene">
                        <option value="">Move to…</option>
                        ${list.map((other, otherIndex) => otherIndex === index ? '' : `<option value="${other.id}">Scene ${otherIndex + 1} — ${esc(other.room)}</option>`).join('')}
                        <option value="__remove__">Remove</option>
                      </select>
                    </div>`).join('')
                  : `<div class="plan-empty">Drop an image here, or toggle a category above.</div>`}
              </div>
              <div class="plan-scene-add">
                <select class="select select-sm" data-scene-photo-add="${scene.id}" aria-label="Add image to scene ${index + 1}">
                  <option value="">Add image to this scene…</option>
                  ${photos.map((_, i) => `<option value="${i}">${esc(propertyPhotoTitle(i))}</option>`).join('')}
                </select>
              </div>
            </article>`;
          }).join('')}
        </div>`
      : `<div class="callout warn">${icon('alert')} This property has no images yet. Add photos in the Property step so scenes can reference them.</div>`;

    const review = state.scriptReview
      ? `<div class="card card-pad plan-review mt-3">
          <div class="between wrap" style="gap:12px;align-items:flex-start">
            <div>
              <h3 style="margin:0;font-size:16px">Final review</h3>
              <p class="small muted" style="margin:4px 0 0">${list.length} scene${list.length === 1 ? '' : 's'} · ${esc(settings.duration)}s each · ${esc(style.label)} style · ${esc(voice.label)} · ${photos.length} property image${photos.length === 1 ? '' : 's'} available. Confirm the scene groups, then generate the script.</p>
            </div>
            <div class="flex wrap" style="gap:8px">
              <button class="btn" data-cancel-review ${state.generatingScript ? 'disabled' : ''}>${icon('left')} Back to editing</button>
              <button class="btn btn-accent" data-gen-script ${state.analyzingImages || state.generatingScript ? 'disabled' : ''}>${state.generatingScript ? `<span class="spinner light"></span> ${esc(scriptProgress)}` : `${icon('sparkles')} Generate script`}</button>
            </div>
          </div>
          <div class="plan-review-grid mt-3">
            ${list.map((scene, index) => {
              const assigned = assignedFor(scene);
              const cats = sceneCategories(assigned);
              return `<div class="plan-review-row">
                <div class="flex" style="gap:8px;align-items:center">
                  <span class="scene-index">${index + 1}</span>
                  ${clipBadgeHtml(index, list.length)}
                  ${scene.timestamp ? `<span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}
                  <strong style="font-size:12.5px">${esc(scene.room)}</strong>
                  <span class="tiny faint">${assigned.length} image${assigned.length === 1 ? '' : 's'}</span>
                </div>
                <div class="scene-cats">
                  ${cats.length
                    ? cats.map((label) => `<span class="scene-cat">${esc(label)}</span>`).join('')
                    : `<span class="tiny faint">No categories yet</span>`}
                </div>
                <div class="plan-review-thumbs">
                  ${assigned.length
                    ? assigned.map((i) => `<div class="plan-review-thumb" title="${esc(propertyPhotoTitle(i))}"><img src="${esc(photos[i])}" alt="${esc(propertyPhotoTitle(i))}" loading="lazy" /><span>${esc(propertyPhotoTitle(i))}</span></div>`).join('')
                    : '<span class="tiny faint">No reference images</span>'}
                </div>
              </div>`;
            }).join('')}
          </div>
          <div class="callout info mt-3">${icon('info')} Generating auto-deletes the old script first, then writes the clips <strong>one after another</strong> with the live model (no mock): clip 1 first, then each next clip receives the summary of the clip before it — its exact last line and camera move — and continues from there, ending on the END CLIP. The approved image groups stay attached to their scenes.</div>
        </div>`
      : '';

    return `
      <div class="between wrap" style="align-items:flex-start;gap:14px">
        <div>
          <h2 class="wizard-title">Script studio</h2>
          <p class="wizard-desc" style="margin-bottom:0">Set the global tour configuration, pre-assign the exact reference categories for every scene, then review the plan before generating the script.</p>
        </div>
        <div class="flex wrap" style="gap:8px">
          ${state.scriptReview || hasScript
            ? ''
            : `<button class="btn ${list.length ? '' : 'btn-accent'}" data-review-plan ${list.length ? '' : 'disabled'}>${icon('check')} Review plan</button>`}
        </div>
      </div>

      ${state.generatingScript
        ? `<div class="callout info script-progress mt-3" data-script-progress role="status" aria-live="polite" style="display:flex;align-items:center;gap:10px">
            <span class="spinner"></span>
            <div>
              <strong>Writing every clip one after another</strong>
              <div class="small" style="margin-top:2px">${esc(scriptProgress)}</div>
            </div>
          </div>`
        : ''}

      <div class="card card-pad script-config mt-3">
        <div class="between wrap" style="gap:10px;align-items:flex-start">
          <div>
            <h3 style="margin:0;font-size:16px">Global configuration</h3>
            <p class="small muted" style="margin:4px 0 0">These settings apply to every scene and clip in this tour. Duration controls the narration word budget, and the style preset shapes the writing and visual direction.</p>
          </div>
          <div class="flex wrap" style="gap:6px">
            <span class="chip">${icon('video')} ${esc(style.label)}</span>
            <span class="chip">${icon('mic')} ${esc(voice.label)}</span>
            <span class="chip">${esc(settings.resolution)}</span>
          </div>
        </div>
        <div class="config-grid mt-3">
          <label class="field">
            <span class="label">Video style</span>
            <select class="select" data-setting="videoStyle">
              ${customStyleList().length
                ? customStyleList().map((item) => `<option value="${esc(item.value)}" ${(settings.videoStyle || '') === item.value ? 'selected' : ''}>${esc(item.label)} (custom)</option>`).join('')
                : `<option value="" disabled selected>No custom style yet — create one to generate</option>`}
              <option value="__new__">+ New custom style…</option>
            </select>
            <span class="hint">${esc(style.hint)}</span>
          </label>
          ${state.showNewStyle
            ? `<div class="instruction-panel full" data-new-style-form>
                <div class="instruction-body">
                  <label class="field full">
                    <span class="label">Name for your video style</span>
                    <input class="input" data-new-style-name placeholder="e.g. Coastal luxury" value="${esc(state.newStyleName || '')}" />
                  </label>
                  <label class="field full">
                    <span class="label">Instruction prompt for this style</span>
                    <textarea class="textarea mono" rows="4" data-new-style-direction placeholder="Write the designated prompt the scriptwriter should follow for this style — persona, tone, structure and must-mentions. Strict cross-scene continuity is always added on top.">${esc(state.newStyleDirection || '')}</textarea>
                    <span class="hint">Saved to your styles and available in every project. You can edit it any time from the Instruction prompt panel.</span>
                  </label>
                  <div class="flex wrap" style="gap:8px">
                    <button class="btn btn-accent btn-sm" data-save-new-style>${icon('check')} Save new style</button>
                    <button class="btn btn-sm" data-cancel-new-style>Cancel</button>
                  </div>
                </div>
              </div>`
            : ''}
          <label class="field">
            <span class="label">Rendering resolution</span>
            <select class="select" data-setting="resolution" title="Render resolution for every clip">
              ${RESOLUTION_OPTIONS.map((value) => `<option value="${esc(value)}" ${(settings.resolution || DEFAULT_RESOLUTION) === value ? 'selected' : ''}>${esc(value)}</option>`).join('')}
            </select>
            <span class="hint">${(settings.resolution || DEFAULT_RESOLUTION) === '480p' ? '480p is the default for faster, lower-cost output. Higher resolutions render slower and cost more.' : 'Higher resolution renders slower and costs more. 480p stays the default for faster output.'}</span>
          </label>
          <div class="field">
            <span class="label">Presenter visibility</span>
            <label class="switch" title="Show or hide the presenter face in every rendered clip">
              <input type="checkbox" data-setting="presenterVisible" ${settings.presenterVisible !== false ? 'checked' : ''} />
              <span class="switch-track"></span>
              <span class="switch-label tiny">${settings.presenterVisible !== false ? 'Show presenter' : 'Presenter hidden'}</span>
            </label>
            <span class="hint">${settings.presenterVisible !== false ? 'The presenter appears in lip-sync scenes (per-scene switches still apply).' : 'Hard override: the presenter face never appears — every clip is b-roll with no portrait sent, whatever the per-scene switches say. The script is written as detached voiceover.'}</span>
          </div>
          <div class="instruction-panel full">
            <details open>
              <summary>
                <span class="flex" style="gap:6px;align-items:center">${icon('edit')} Instruction prompt</span>
                <span class="tiny faint">Auto · ${esc(promptGuide.label)}${settings.instructionCustom ? ' · custom rules' : ''}</span>
              </summary>
              <div class="instruction-body">
                <label class="field full">
                  <span class="label">Designated prompt for ${esc(promptGuide.label)}${activeCustomGuide() ? ' <span class="tiny faint">— yours, editable</span>' : ''}</span>
                  ${activeCustomGuide()
                    ? `<textarea class="textarea mono" rows="5" data-custom-style-direction placeholder="Write the instruction prompt for this style…">${esc(promptGuide.direction)}</textarea>
                       <span class="hint">This custom prompt is saved with your style and sent with every script generation. Strict cross-scene narrative continuity is added on top.</span>`
                    : `<textarea class="textarea mono" rows="5" readonly data-instruction-prompt placeholder="Create a custom style above to set its designated prompt…">${esc(instructionPrompt.trim())}</textarea>
                       <span class="hint">Default styles are disabled: create or select a custom style and its designated prompt will appear here and run exclusively with every generation. Only strict cross-scene continuity is added on top.</span>`}
                </label>
                ${activeCustomGuide()
                  ? `<div class="flex wrap" style="gap:8px">
                      <button class="btn btn-sm btn-danger" data-delete-custom-style>${icon('trash')} Delete this custom style</button>
                    </div>`
                  : ''}
                <label class="field full">
                  <span class="label">How you want the script written — your custom instruction</span>
                  <textarea class="textarea" rows="4" data-setting="instructionCustom" placeholder="e.g. Open with the garden, keep each scene under 30 words, use first-person storytelling, and end with “Book your private viewing today.”">${esc(settings.instructionCustom || '')}</textarea>
                  <span class="hint">Optional. Your instruction is added to the designated style prompt, continuity directive and every other stage note, then applied to every generated scene.</span>
                </label>
              </div>
            </details>
          </div>
          <label class="field">
            <span class="label">Number of scenes</span>
            ${
              (settings.videoStyle || '') === 'timestamped'
                ? `<div class="locked-field" title="The timestamped sequence always uses the fixed four-segment 30-second cut">
                     ${icon('lock')} <span class="mono">4 scenes</span>
                     <span class="tiny faint">fixed</span>
                   </div>
                   <span class="hint">0:00–0:08 arrival · 0:08–0:18 slow pan · 0:18–0:25 adjoining flow · 0:25–0:30 hallway exit.</span>`
                : `<input class="input" type="number" min="1" max="12" value="${esc(settings.sceneCount)}" data-setting="sceneCount" />
                   <span class="hint">1–12 scenes.</span>`
            }
          </label>
          <label class="field">
            <span class="label">Seconds / scene</span>
            ${
              (settings.videoStyle || '') === 'timestamped'
                ? `<div class="locked-field" title="Timestamped beats set the length of each narration">
                     ${icon('lock')} <span class="mono">8s · 10s · 7s · 5s</span>
                     <span class="tiny faint">fixed</span>
                   </div>
                   <span class="hint">Each segment’s narration is fitted to its timestamp window, and the whole tour is 30 seconds.</span>`
                : `<input class="input" type="number" min="4" max="30" step="1" value="${esc(wholeClipSeconds(settings.duration, 8))}" data-setting="duration" />
                   <span class="hint">Each narration is fitted to ~${Math.round((Number(settings.duration) || 8) * 2.4)} words.</span>`
            }
          </label>
          <label class="field">
            <span class="label">Language</span>
            <input class="input" value="${esc(settings.language)}" data-setting="language" />
          </label>
          <label class="field">
            <span class="label">Tone</span>
            <input class="input" value="${esc(settings.tone)}" data-setting="tone" />
          </label>
          <label class="field full">
            <span class="label">Script AI model</span>
            <input class="input mono" list="script-model-options" data-setting="scriptModel" value="${esc(settings.scriptModel || config?.models?.script?.model || '')}" placeholder="${esc(config?.models?.script?.model || 'anthropic/claude-sonnet-5')}" />
            <datalist id="script-model-options">${modelOptions.map((id) => `<option value="${esc(id)}"></option>`).join('')}</datalist>
            <span class="hint">Used for script generation. Leave blank to use the admin default.</span>
          </label>
        </div>
      </div>

      ${scriptLive ? '' : `<div class="callout warn mt-2">${icon('alert')} Script generation needs a live OpenRouter model — mock mode is disabled, so no fake narration will be substituted. Add an OpenRouter API key in the admin console first. You can still edit everything manually.</div>`}

      ${state.scriptReview
        ? review
        : `<div class="card card-pad mt-3">
            <div class="between wrap" style="gap:10px;align-items:flex-start">
              <div>
                <h3 style="margin:0;font-size:15px">Scene image groups</h3>
                <p class="small muted" style="margin:4px 0 0">Pre-assign exact reference categories per scene so the AI never groups unrelated rooms. Toggling a category moves all its photos into that scene and out of the others; you can still drag thumbnails or use the menus to fine-tune. The first group is labelled <strong>START CLIP</strong> and the last <strong>END CLIP</strong>, so the script writer always knows which clip opens the tour and which one must land the closing summary.</p>
              </div>
              <div class="flex wrap" style="gap:8px">
                <button class="btn btn-sm" data-add-scene>${icon('plus')} Add scene</button>
                <button class="btn btn-sm" data-rebuild-plan>${icon('refresh')} Auto-assign again</button>
              </div>
            </div>
            ${list.length ? matrix : `<div class="empty mt-3" style="padding:26px 16px">
              <div class="empty-icon">${icon('edit')}</div>
              <h3>No scenes yet</h3>
              <p>Set the number of scenes above and VITOUR will create the scene groups for you.</p>
              <button class="btn btn-accent" data-rebuild-plan>${icon('sparkles')} Create scene plan</button>
            </div>`}
          </div>`}

      ${!state.scriptReview && list.length
        ? `<div class="between wrap mt-3" style="gap:10px;align-items:center">
            <span class="tiny faint">Generating auto-deletes the old script first, then writes every clip one after another with the live model — each next clip gets the summary (last line + camera) of the clip before it. The approved image groups stay attached to their scenes.</span>
            <button class="btn btn-accent" data-gen-all-script ${state.analyzingImages || state.generatingScript ? 'disabled' : ''}>${state.generatingScript ? `<span class="spinner light"></span> ${esc(scriptProgress)}` : `${icon('sparkles')} Generate all script`}</button>
          </div>`
        : ''}

      ${hasScript
        ? `<div class="between wrap mt-4" style="align-items:flex-end;gap:10px">
            <div>
              <h3 style="margin:0;font-size:16px">${state.generatingScript ? 'Writing the script…' : 'Generated script'}</h3>
              <p class="small muted" style="margin:4px 0 0">${state.generatingScript ? 'Clips are written one after another by the backend — each appears here the moment it is complete.' : 'Narration and the approved reference images for each scene.'}</p>
            </div>
            <span class="tiny faint">${state.generatingScript ? 'Sequential generation' : 'Edits save automatically'}</span>
          </div>
          <div class="scene-list mt-2">
            ${list.map((scene, index) => sceneCard(scene, index)).join('')}
          </div>`
        : `<div class="empty mt-3">
            <div class="empty-icon">${icon('file')}</div>
            <h3>Script output appears here</h3>
            <p>Review the scene groups, then generate the script. Each scene will show its narration with the approved reference images in a row underneath.</p>
          </div>`}
    `;
  }

  function sceneCard(scene, index) {
    const words = wordCount(scene.narration);
    const seconds = estimateSeconds(scene.narration);
    const target = Number(scene.duration) || project.script.settings.duration;
    const tooLong = seconds > target + 2.5;
    const presenter = sceneIsPresenter(scene);
    const timing = walkTiming(scene);
    const property = currentProperty();
    const photos = property?.photos || [];
    const photoIndex = propertyPhotoIndex(scene, index);
    const approved = scenePhotoList(scene).filter((i) => photos[i]);
    const categories = sceneCategories(approved);
    // Lip-sync scenes send the presenter portrait first, ahead of the room
    // photos, so show it as reference 1 in the gallery.
    const agent = currentAgent();
    const presenterRef = presenter && agent?.image ? agent : null;
    const presenterRefLabel = presenterRef ? `Presenter ref — ${agent.name || 'Presenter'}` : '';
    const modelOptions = [...new Set([scene.model || project.script.settings.scriptModel || config?.models?.script?.model || '', ...state.scriptModels.map((m) => m.id)])].filter(Boolean);
    // Sequential script pipeline state, displayed per card: the clip being
    // written right now, and the clips still queued behind it. Each finished
    // clip's narration appears in place the moment it lands.
    const writingNow = state.writingClip === index + 1;
    const queued = Boolean(state.generatingScript) && !writingNow && !String(scene.narration || '').trim();

    return `<article class="scene-card${writingNow ? ' is-writing' : ''}" data-scene-card="${scene.id}">
      <div class="scene-head">
        <span class="scene-index">${index + 1}</span>
        ${clipBadgeHtml(index, scenes().length)}
        ${writingNow
          ? `<span class="chip clip-seq-chip" data-scene-writing="${index + 1}">${icon('sparkles')} Writing clip ${index + 1} of ${scenes().length}…</span>`
          : queued
            ? `<span class="chip clip-seq-chip" data-scene-queued="${index + 1}">${icon('clock')} Queued · clip ${index + 1}</span>`
            : ''}
        ${scene.timestamp ? `<span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}${scene.role ? ` · ${esc(scene.role)}` : ''}</span>` : ''}
        <input class="input" style="max-width:180px;padding:5px 9px;font-weight:650;font-size:12.5px" value="${esc(scene.room)}" data-scene-field="room" data-scene-id="${scene.id}" aria-label="Room name" />
        <span class="spacer"></span>
        <label class="switch" title="${presenterVisibilityOn() ? 'Render this scene as a talking-head lip-sync shot' : 'Presenter visibility is off — this scene always renders as b-roll'}">
          <input type="checkbox" data-scene-field="presenter" data-scene-id="${scene.id}" ${presenter ? 'checked' : ''} ${presenterVisibilityOn() ? '' : 'disabled'} />
          <span class="switch-track"></span>
          <span class="switch-label tiny">${presenter ? 'Lip-sync' : 'B-roll'}</span>
        </label>
        <div class="flex" style="gap:2px">
          <button class="btn btn-sm btn-icon btn-ghost" data-move-scene="${scene.id}:up" ${index === 0 ? 'disabled' : ''} title="Move up">${icon('up')}</button>
          <button class="btn btn-sm btn-icon btn-ghost" data-move-scene="${scene.id}:down" ${index === scenes().length - 1 ? 'disabled' : ''} title="Move down">${icon('down')}</button>
          <button class="btn btn-sm btn-icon btn-ghost" data-del-scene="${scene.id}" title="Delete scene" style="color:var(--err)">${icon('trash')}</button>
        </div>
      </div>
      <div class="scene-body">
        <label class="field full">
          <span class="label">Narration <span class="words ${tooLong ? 'warn' : ''}" data-words="${scene.id}">${words} words · ~${seconds}s speech${presenter && timing.clip !== timing.speech ? ` · ${timing.clip}s clip (${timing.lead}s walk-in + ${timing.tail}s tail)` : ''}${tooLong ? ` — too long for ${target}s` : ''}</span></span>
          <textarea class="textarea" rows="3" data-scene-field="narration" data-scene-id="${scene.id}" placeholder="What the presenter says, in their own voice…">${esc(scene.narration)}</textarea>
        </label>
        <div class="field full">
          <span class="label">Approved reference images <span class="tiny faint">— ${presenterRef ? 'presenter portrait is reference 1; tap a room thumbnail to make it primary' : 'tap a thumbnail to make it this clip’s primary image'}</span></span>
          ${categories.length ? `<div class="scene-cats">${categories.map((label) => `<span class="scene-cat">${esc(label)}</span>`).join('')}</div>` : ''}
          ${approved.length || presenterRef
            ? `<div class="scene-gallery" role="group" aria-label="Approved reference images for this clip">
                ${presenterRef ? `<div class="scene-gallery-item presenter-ref" title="${esc(presenterRefLabel)} — identity reference sent first to the video agent">
                    <span class="scene-gallery-num">P</span>
                    <img src="${esc(presenterRef.image)}" alt="${esc(presenterRefLabel)}" loading="lazy" />
                    <span class="scene-gallery-label">${esc(presenterRefLabel)}</span>
                  </div>` : ''}
                ${approved.map((i) => {
                  const selected = i === photoIndex;
                  return `<button type="button" class="scene-gallery-item approved ${selected ? 'selected' : ''}" data-scene-photo-pick="${scene.id}" data-photo-index="${i}" aria-pressed="${selected}" title="${esc(propertyPhotoTitle(i))}">
                    <span class="scene-gallery-num">${selected ? '★' : approved.indexOf(i) + 1}</span>
                    <img src="${esc(photos[i])}" alt="${esc(propertyPhotoTitle(i))}" loading="lazy" />
                    <span class="scene-gallery-label">${esc(propertyPhotoTitle(i))}</span>
                  </button>`;
                }).join('')}
              </div>`
            : `<div class="callout warn" style="font-size:11.5px">${icon('image')} No approved images for this scene yet. Assign images in the scene plan above.</div>`}
        </div>
        <div class="scene-tools">
          <label class="field">
            <span class="label">Script AI for this clip</span>
            <input class="input mono" list="script-model-options" data-scene-field="model" data-scene-id="${scene.id}" value="${esc(scene.model || project.script.settings.scriptModel || config?.models?.script?.model || '')}" placeholder="${esc(config?.models?.script?.model || 'anthropic/claude-sonnet-5')}" />
          </label>
          <div class="field">
            <span class="label">Script actions</span>
            <div class="flex wrap" style="gap:6px">
              <button class="btn btn-sm" data-copy-scene="${scene.id}">${icon('copy')} Copy</button>
              <button class="btn btn-sm" data-regenerate-scene="${scene.id}" title="Deletes the old script for this clip first, then writes a fresh one from its approved references, categories, your instructions and the summary of the past">${icon('refresh')} Regenerate script</button>
            </div>
          </div>
        </div>
        <label class="field full">
          <span class="label">Important details <span class="tiny faint">— must appear in the clip</span></span>
          <textarea class="textarea" rows="2" data-scene-field="important" data-scene-id="${scene.id}" placeholder="White shaker cabinets; stone island; north-facing window…">${esc(scene.important || '')}</textarea>
        </label>
        <label class="field">
          <span class="label">Visual direction</span>
          <textarea class="textarea" rows="2" data-scene-field="visualPrompt" data-scene-id="${scene.id}" placeholder="Slow push-in, soft window light…">${esc(scene.visualPrompt || '')}</textarea>
        </label>
        <label class="field full">
          <span class="label">Negative prompt <span class="tiny faint">— elements the video agent must avoid</span></span>
          <textarea class="textarea mono" rows="2" data-scene-field="negatives" data-scene-id="${scene.id}" placeholder="No invented furniture, no people, no text…">${esc(sceneNegatives(scene))}</textarea>
        </label>
        <div class="stack" style="gap:12px">
          <label class="field">
            <span class="label">Camera move</span>
            <input class="input" value="${esc(scene.camera || '')}" data-scene-field="camera" data-scene-id="${scene.id}" placeholder="slow dolly-in" />
          </label>
          <label class="field">
            <span class="label">Narration length (4–30s)${scene.timestamp ? ' — locked to this timestamped beat' : ''}</span>
            <input class="input" type="number" min="4" max="30" step="1" value="${esc(wholeClipSeconds(scene.duration || project.script.settings.duration, 8))}" data-scene-field="duration" data-scene-id="${scene.id}" ${scene.timestamp ? 'readonly title="Locked to the timestamped segment window"' : ''} />
            <span class="hint">${scene.timestamp ? `Timestamped segment ${esc(scene.timestamp)} — the narration must fill this window. ${presenter ? `Presenter clip: ${timing.clip}s total with ${timing.lead}s walk-in and ${timing.tail}s tail.` : ''}` : presenter ? `Presenter clip: ${timing.clip}s total with ${timing.lead}s walk-in and ${timing.tail}s tail.` : 'B-roll clip length.'}</span>
          </label>
        </div>
        ${scene.timestamp || scene.direction
          ? `<label class="field full">
              <span class="label">Directorial beat <span class="tiny faint">— camera path, visual action${scene.timestamp ? ` for ${esc(scene.timestamp)}` : ''}</span></span>
              <textarea class="textarea" rows="2" data-scene-field="direction" data-scene-id="${scene.id}" placeholder="Anchor frame on the arrival category; slow pan into the next category…">${esc(scene.direction || '')}</textarea>
            </label>`
          : ''}
        <details class="video-agent-prompt">
          <summary>${icon('sparkles')} Full prompt sent to the video agent</summary>
          <textarea class="textarea mono" rows="6" readonly data-video-prompt="${scene.id}">${esc(videoPromptFor(scene))}</textarea>
          <span class="hint">Includes every approved image, category, must-show detail, camera direction, continuity hand-off and negative constraint.</span>
        </details>
      </div>
    </article>`;
  }

  function stepVoice() {
    const list = scenes();
    const presenterMode = presenterVisibilityOn() && project.script.settings.presenterMode !== false;
    const ready = list.filter((s) => project.audio[s.id]?.url).length;
    const ttsReady = config?.features?.tts !== false;
    const ttsLive = Boolean(config?.models?.voice?.configured) && !config?.models?.voice?.mockMode;
    const mic = microphoneStatus();
    const voice = voiceProviderInfo();
    const voiceName = voice.label;
    const walkLead = project.script.settings.walkLead ?? 1;
    const walkTail = project.script.settings.walkTail ?? 0.6;
    return `
      <div class="between wrap" style="align-items:flex-start;gap:14px">
        <div>
          <h2 class="wizard-title">Narrate the tour</h2>
          <p class="wizard-desc" style="margin-bottom:0">Generate AI voice from each scene’s script, record in the browser, or upload pre-recorded audio. Presenter scenes add a silent walk-in before the voiceover and a short tail after it, so the narration lands while they are moving through the room. 2–30 seconds per scene.</p>
        </div>
        <div class="page-actions">
          <span class="badge ${ready === list.length && list.length ? 'completed' : 'draft'}">${ready}/${list.length} narrated</span>
          <button class="btn btn-accent" data-tts-all ${ttsReady && list.length ? '' : 'disabled'}>${icon('sparkles')} Generate AI voice</button>
        </div>
      </div>

      ${
        presenterMode
          ? `<div class="callout info mt-3">${icon('mic')} In lip-sync mode every presenter scene needs audio. Scenes marked <strong>B-roll</strong> can stay silent. If you upload a long take, it is trimmed to 30 seconds.</div>`
          : `<div class="callout mt-3">${icon('info')} B-roll mode is on, so audio is optional. Turn on presenter lip-sync in the Presenter step to use narration for lip movement.</div>`
      }

      ${
        mic.available
          ? ''
          : `<div class="callout warn mt-2">${icon('alert')} <div><strong>In-browser recording needs HTTPS or localhost.</strong><div class="small" style="margin-top:3px">This page is open at <span class="mono">${esc(typeof location !== 'undefined' ? location.origin : '')}</span> over plain HTTP, so the browser blocks the microphone. Clicking <strong>Record</strong> opens the upload picker instead — choose a WAV, MP3, M4A or WebM file. To record directly, use <span class="mono">http://127.0.0.1:8787</span> or an HTTPS address.</div></div></div>`
      }

      ${
        ttsReady
          ? `<div class="callout ${ttsLive ? 'info' : 'mock'} mt-2">${icon('sparkles')} ${
              ttsLive
                ? `Narration can be synthesized with <strong>ElevenLabs</strong> using ${esc(voiceName)}. Review each script first — every AI clip is billed.`
                : 'No ElevenLabs key is configured, so AI voice creates silent placeholder tracks. Add a key in the admin console for a real voiceover.'
            }</div>`
          : `<div class="callout warn mt-2">${icon('alert')} ElevenLabs is not configured and mock mode is off, so AI voice is unavailable. Add a key in the admin console, or record/upload narration.</div>`
      }

      <div class="card card-pad mt-3">
        <div>
          <h3 style="margin:0;font-size:15px">Walkthrough timing</h3>
          <p class="small muted" style="margin:4px 0 0">Presenter clips are timed to physical movement: the voiceover starts after a silent walk-in and the clip holds for a short tail after the last word. B-roll clips use the narration length only.</p>
        </div>
        <div class="config-grid mt-2">
          <label class="field">
            <span class="label">Walk-in before speech (seconds)</span>
            <input class="input" type="number" min="0" max="5" step="0.1" value="${esc(walkLead)}" data-setting="walkLead" />
            <span class="hint">Silent time for the presenter to enter and face the room.</span>
          </label>
          <label class="field">
            <span class="label">Walk-out after speech (seconds)</span>
            <input class="input" type="number" min="0" max="5" step="0.1" value="${esc(walkTail)}" data-setting="walkTail" />
            <span class="hint">Time to settle in the space before the clip ends.</span>
          </label>
        </div>
      </div>

      ${
        list.length
          ? `<div class="mt-3">${list.map((scene, index) => voiceRow(scene, index)).join('')}</div>`
          : `<div class="empty mt-3">
              <div class="empty-icon">${icon('mic')}</div>
              <h3>No scenes to narrate</h3>
              <p>Generate or add scenes in the Script step first.</p>
              <button class="btn" data-step="4">Go to script ${icon('right')}</button>
            </div>`
      }
    `;
  }

  function voiceRow(scene, index) {
    const audio = project.audio[scene.id];
    const active = state.recScene === scene.id && state.recorder;
    const synthing = state.tts.has(scene.id);
    const presenter = sceneIsPresenter(scene);
    const timing = walkTiming(scene);
    const canTts = config?.features?.tts !== false && Boolean(String(scene.narration || '').trim());
    const sourceLabel =
      audio?.source === 'recording'
        ? 'Recorded in browser'
        : audio?.source === 'ai'
          ? `AI voice · ${audio.name}`
          : audio?.source === 'ai-mock'
            ? 'AI voice placeholder (silent)'
            : `Uploaded: ${audio?.name || ''}`;

    let side;
    if (synthing) {
      side = `<div class="audio-box">
          <div class="between"><span class="flex small" style="gap:6px"><span class="spinner"></span> Synthesizing voice…</span></div>
          <div class="level mt-2"><div class="level-fill" style="width:65%;opacity:.4"></div></div>
        </div>
        <button class="btn btn-block" disabled>${icon('sparkles')} Please wait</button>`;
    } else if (active) {
      side = `<div class="audio-box">
          <div class="between"><span class="flex small" style="gap:6px"><span class="rec-dot"></span> Recording</span><span class="timer" data-rec-timer="${scene.id}">0.0s</span></div>
          <div class="level mt-2"><div class="level-fill" data-level="${scene.id}" style="width:0%"></div></div>
        </div>
        <button class="btn btn-danger btn-block" data-stop-rec>${icon('stop')} Stop &amp; use take</button>`;
    } else if (audio?.url) {
      side = `<div class="audio-box"><audio controls preload="metadata" src="${esc(audio.url)}"></audio></div>
        <button class="btn btn-sm btn-block" data-tts="${scene.id}" ${canTts ? '' : 'disabled'}>${icon('sparkles')} AI voice from script</button>
        <div class="flex" style="gap:6px">
          <button class="btn btn-sm grow" data-record="${scene.id}">${icon('mic')} Re-record</button>
          <button class="btn btn-sm" data-upload-audio="${scene.id}">${icon('upload')} Replace</button>
          <button class="btn btn-sm btn-icon btn-danger" data-remove-audio="${scene.id}" title="Remove audio">${icon('trash')}</button>
        </div>
        <span class="tiny faint">${esc(sourceLabel)}</span>`;
    } else {
      side = `<button class="btn btn-accent btn-block" data-record="${scene.id}">${icon('mic')} Record narration</button>
        <button class="btn btn-block" data-upload-audio="${scene.id}">${icon('upload')} Upload audio file</button>
        <button class="btn btn-block" data-tts="${scene.id}" ${canTts ? '' : 'disabled'}>${icon('sparkles')} Generate AI voice</button>
        <span class="tiny faint">WAV, MP3, M4A or WebM · or AI voice from the script</span>`;
    }

    return `<div class="voice-row" data-voice-row="${scene.id}">
      <div class="voice-script">
        <div class="flex" style="gap:7px">
          <span class="scene-index">${index + 1}</span>
          ${scene.timestamp ? `<span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}
          <strong>${esc(scene.room)}</strong>
          <span class="badge ${presenter ? 'ready' : 'draft'}">${presenter ? 'lip-sync' : 'b-roll'}</span>
          ${
            audio?.url
              ? `<span class="badge completed">${icon('check')} ${esc(fmtDuration(audio.duration))}</span>`
              : presenter
                ? '<span class="badge queued">needs audio</span>'
                : ''
          }
        </div>
        <p class="mt-1" style="color:var(--ink-2);font-size:12.5px;line-height:1.5">${esc(scene.narration || 'No narration text for this scene yet.')}</p>
        ${presenter && timing.clip !== timing.speech ? `<p class="tiny faint" style="margin:4px 0 0">${timing.speech}s narration + ${timing.lead}s walk-in + ${timing.tail}s tail = ${timing.clip}s clip</p>` : ''}
      </div>
      <div class="voice-side">${side}</div>
    </div>`;
  }

  function stepGenerate() {
    const stats = projectStats(project);
    const list = scenes();
    const active = controller.activeClips().length;
    const mock = Boolean(config?.mockMode);
    return `
      <div class="between wrap" style="align-items:flex-start;gap:14px">
        <div>
          <h2 class="wizard-title">Generate the clips</h2>
          <p class="wizard-desc" style="margin-bottom:0">Each scene becomes one HD clip. Presenter scenes send the presenter portrait plus the room reference and timed narration to Seedance 2.5, so the presenter walks through the actual space while speaking. B-roll scenes use the property photo as their only reference.</p>
        </div>
        <div class="flex wrap">
          ${
            project.paused
              ? `<button class="btn btn-accent" data-resume>${icon('play')} Resume</button>`
              : `<button class="btn" data-pause ${active ? '' : 'disabled'}>${icon('pause')} Pause</button>`
          }
          <button class="btn" data-retry-failed ${stats.failed ? '' : 'disabled'}>${icon('refresh')} Retry failed</button>
        </div>
      </div>

      ${mock ? `<div class="callout mock mt-3">${icon('info')} Mock mode: clips simulate progress and finish without a video file. Add Higgsfield keys in the admin console to render real lip-synced video.</div>` : ''}
      ${project.paused ? `<div class="callout warn mt-3">${icon('pause')} Generation is paused. Running provider jobs continue in the background; resume to keep polling and fan out the rest.</div>` : ''}

      <div class="gen-toolbar mt-3">
        <div class="grow">
          <div class="between" style="margin-bottom:6px">
            <span class="small" style="font-weight:650" data-gen-count>${stats.done} of ${stats.total} clips complete${stats.failed ? ` · ${stats.failed} failed` : ''}</span>
            <span class="tiny faint">${esc(project.script.settings.resolution)} · ${esc(project.script.settings.aspectRatio)} · ${esc(project.script.settings.concurrency)} parallel · ${esc(voiceProviderInfo().modeLabel)} voice</span>
          </div>
          <div class="progress-bar"><span data-gen-progress style="width:${stats.percent}%"></span></div>
        </div>
        <button class="btn btn-accent" data-start>${icon('sparkles')} ${stats.done ? 'Continue' : 'Generate all'}</button>
      </div>

      ${
        list.length
          ? `<div class="clip-grid">${list.map((scene, index) => clipCard(scene, index)).join('')}</div>`
          : `<div class="empty mt-3">
              <div class="empty-icon">${icon('film')}</div>
              <h3>No scenes yet</h3>
              <p>Add scenes and narration before generating clips.</p>
              <button class="btn" data-step="4">Go to script ${icon('right')}</button>
            </div>`
      }
    `;
  }

  function clipCard(scene, index) {
    const clip = project.clips[scene.id];
    const status = clip?.status || 'pending';
    const presenter = sceneIsPresenter(scene);
    const property = currentProperty();
    const agent = currentAgent();
    const photos = property?.photos || [];
    const approved = scenePhotoList(scene).filter((i) => photos[i]);
    const photoIndex = propertyPhotoIndex(scene, index);
    const scenePhoto = photoIndex != null ? photos[photoIndex] : null;
    // Strict references: b-roll may only preview one of its approved room
    // photos; a presenter clip may also show the presenter portrait (its
    // identity reference). Nothing else is displayed.
    const preview = presenter ? agent?.image || scenePhoto : scenePhoto;
    const categories = sceneCategories(approved);
    const voice = voiceProviderInfo();
    const timing = walkTiming(scene);
    const editing = state.editingClip === scene.id;
    const stale = Boolean(clip?.stale);
    const active = ACTIVE_STATUSES.includes(status);
    const canCancel = active;
    const canRetry = ['failed', 'nsfw', 'canceled'].includes(status);
    const isMockDone = clip?.mock && status === 'completed' && !clip.videoUrl;
    const generateLabel = clip?.videoUrl ? 'Regenerate clip' : 'Generate clip';
    // Sequential generation state: clips render strictly one after another,
    // so each card shows whether it is generating now, waiting its turn, or
    // already generated — and finished clips appear the moment they land.
    const totalClips = scenes().length;
    const seqChip = active
      ? '<span class="chip clip-seq-chip" data-clip-seq="generating">' + icon('sparkles') + ' Generating now · Clip ' + (index + 1) + ' of ' + totalClips + '</span>'
      : status === 'completed'
        ? '<span class="chip ok clip-seq-chip" data-clip-seq="generated">' + icon('check') + ' Generated · Clip ' + (index + 1) + ' of ' + totalClips + '</span>'
        : !clip
          ? '<span class="chip clip-seq-chip" data-clip-seq="waiting">' + icon('clock') + ' ' + (index === 0 ? 'First up' : 'Up next · after clip ' + index) + ' · Clip ' + (index + 1) + ' of ' + totalClips + '</span>'
          : '';

    return `<article class="clip-card${active ? ' is-generating' : ''}${status === 'completed' ? ' is-generated' : ''}" data-clip="${scene.id}" data-clip-status="${esc(status)}">
      <div class="clip-media" style="aspect-ratio:${project.script.settings.aspectRatio === '9:16' ? '9/16' : '16/9'}">
        ${
          clip?.videoUrl
            ? `<video src="${esc(clip.videoUrl)}" controls preload="metadata" poster="${esc(preview || '')}"></video>`
            : preview
              ? `<img src="${esc(preview)}" alt="" />`
              : `<div class="fallback">${icon('image')} No reference image</div>`
        }
        ${status !== 'pending' ? `<span class="badge ${esc(status)}">${esc(String(status).replace(/_/g, ' '))}</span>` : ''}
        ${clip?.mock ? '<span class="badge mock mockflag">mock</span>' : ''}
        ${stale ? '<span class="badge stale mockflag" title="Edited after rendering">edited</span>' : ''}
      </div>
      <div class="clip-body">
        <div class="between" style="align-items:flex-start;gap:8px">
          <div class="grow">
            <div class="clip-room truncate">${index + 1}. ${esc(scene.room)} ${clipBadgeHtml(index, scenes().length)}${scene.timestamp ? ` <span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}</div>
            ${scene.direction ? `<div class="tiny muted truncate" title="${esc(scene.direction)}">${esc(scene.direction)}</div>` : ''}
            <div class="clip-narr">${esc(scene.narration || '')}</div>
          </div>
          <button class="btn btn-sm btn-icon btn-ghost" data-edit-clip="${scene.id}" aria-pressed="${editing ? 'true' : 'false'}" title="${editing ? 'Close clip editor' : 'Edit clip details'}">${icon(editing ? 'x' : 'edit')}</button>
        </div>
        ${categories.length
          ? `<div class="scene-cats clip-cats">${categories.map((label) => `<span class="scene-cat">${esc(label)}</span>`).join('')}</div>`
          : ''}
        ${approved.length || (presenter && agent?.image)
          ? `<div class="scene-cats clip-cats clip-image-cats">${presenter && agent?.image ? `<span class="scene-cat image-ref presenter-ref-chip" title="Presenter identity reference — sent first to the video agent"><img class="presenter-ref-thumb" src="${esc(agent.image)}" alt="" loading="lazy" />${esc(`Presenter ref — ${agent.name || 'Presenter'}`)}</span>` : ''}${approved.map((i) => `<span class="scene-cat image-ref" title="Approved reference image">${esc(propertyPhotoTitle(i))}</span>`).join('')}</div>`
          : ''}
        <div class="clip-foot">
          <div class="flex wrap" style="gap:5px">
            <span class="chip">${presenter ? icon('mic') + ' Presenter walkthrough' : icon('video') + ' B-roll'}</span>
            <span class="chip" title="${presenter ? `${timing.speech}s narration + ${timing.lead}s walk-in + ${timing.tail}s tail` : `${timing.speech}s narration`}">${esc(timing.clip)}s clip</span>
            <span class="chip" title="${esc(voice.label)}">${icon('mic')} ${esc(voice.modeLabel)} · ${esc(voice.provider)}</span>
            ${seqChip}
            ${stale ? `<span class="chip warn">${icon('refresh')} Needs render</span>` : ''}
          </div>
          <div class="flex wrap" style="gap:4px">
            ${canCancel ? `<button class="btn btn-sm" data-cancel-job="${scene.id}">Cancel</button>` : ''}
            <button class="btn btn-sm ${clip?.videoUrl ? '' : 'btn-accent'}" data-generate-clip="${scene.id}" ${active ? 'disabled' : ''}>${icon('sparkles')} ${generateLabel}</button>
            ${canRetry ? `<button class="btn btn-sm" data-retry-scene="${scene.id}">${icon('refresh')} Retry</button>` : ''}
            ${clip?.videoUrl ? `<a class="btn btn-sm btn-icon" href="${esc(clip.videoUrl)}" target="_blank" rel="noopener" title="Open clip">${icon('external')}</a>` : ''}
            ${isMockDone ? '<span class="tiny faint">Simulated render</span>' : ''}
          </div>
        </div>
        ${clip?.error ? `<div class="callout warn mt-2" style="font-size:11px">${icon('alert')} ${esc(clip.error)}</div>` : ''}
        ${editing
          ? `<div class="clip-edit">
              <label class="field">
                <span class="label">Room</span>
                <input class="input input-sm" data-clip-field="room" data-clip-id="${scene.id}" value="${esc(scene.room)}" />
              </label>
              <label class="field">
                <span class="label">Narration</span>
                <textarea class="textarea" rows="3" data-clip-field="narration" data-clip-id="${scene.id}">${esc(scene.narration || '')}</textarea>
              </label>
              <label class="field">
                <span class="label">Important details <span class="tiny faint">— must appear</span></span>
                <textarea class="textarea" rows="2" data-clip-field="important" data-clip-id="${scene.id}" placeholder="White shaker cabinets; stone island…">${esc(scene.important || '')}</textarea>
              </label>
              <label class="field">
                <span class="label">Visual direction</span>
                <textarea class="textarea" rows="2" data-clip-field="visualPrompt" data-clip-id="${scene.id}">${esc(scene.visualPrompt || '')}</textarea>
              </label>
              ${scene.timestamp || scene.direction
                ? `<label class="field">
                    <span class="label">Directorial beat${scene.timestamp ? ` <span class="tiny faint">${esc(scene.timestamp)}</span>` : ''}</span>
                    <textarea class="textarea" rows="2" data-clip-field="direction" data-clip-id="${scene.id}" placeholder="Anchor frame… slow pan… adjoining flow… hallway exit…">${esc(scene.direction || '')}</textarea>
                  </label>`
                : ''}
              <label class="field">
                <span class="label">Negative prompt <span class="tiny faint">— avoid</span></span>
                <textarea class="textarea mono" rows="2" data-clip-field="negatives" data-clip-id="${scene.id}">${esc(sceneNegatives(scene))}</textarea>
              </label>
              <div class="clip-edit-row">
                <label class="field">
                  <span class="label">Camera move</span>
                  <input class="input input-sm" data-clip-field="camera" data-clip-id="${scene.id}" value="${esc(scene.camera || '')}" placeholder="slow dolly-in" />
                </label>
                <label class="field" style="max-width:138px">
                  <span class="label">Narration secs</span>
                  <input class="input input-sm" type="number" min="4" max="30" step="1" data-clip-field="duration" data-clip-id="${scene.id}" value="${esc(wholeClipSeconds(scene.duration || project.script.settings.duration, 8))}" />
                </label>
              </div>
              <div class="field">
                <span class="label">Primary image <span class="tiny faint">— the clip starts from this reference</span></span>
                ${approved.length
                  ? `<div class="clip-edit-images">${approved.map((i) => `<button type="button" class="clip-edit-img ${i === photoIndex ? 'selected' : ''}" data-clip-primary="${scene.id}" data-photo-index="${i}" title="${esc(propertyPhotoTitle(i))}">
                      <img src="${esc(photos[i])}" alt="" loading="lazy" />
                      <span>${esc(propertyPhotoTitle(i))}</span>
                    </button>`).join('')}</div>`
                  : `<span class="tiny faint">No approved images for this scene.</span>`}
              </div>
              <details class="video-agent-prompt">
                <summary>${icon('sparkles')} Full prompt sent to the video agent</summary>
                <textarea class="textarea mono" rows="6" readonly data-video-prompt="${scene.id}">${esc(videoPromptFor(scene))}</textarea>
              </details>
              <div class="callout info" style="font-size:11px">${icon('info')} Editing marks this clip stale. Use <strong>Regenerate clip</strong> to re-render only this scene.</div>
            </div>`
          : ''}
      </div>
    </article>`;
  }

  function stepExport() {
    const stats = projectStats(project);
    const list = scenes();
    const property = currentProperty();
    const stitched = project.stitched;
    const videoClips = list.filter((s) => project.clips[s.id]?.videoUrl);
    const canStitch = videoClips.length >= 2;
    const totalDuration = list.reduce((sum, s) => sum + (Number(project.clips[s.id]?.duration || clipDurationFor(s)) || 0), 0);

    return `
      <div class="between wrap" style="align-items:flex-start;gap:14px">
        <div>
          <h2 class="wizard-title">Review &amp; export</h2>
          <p class="wizard-desc" style="margin-bottom:0">Stitch the clips into one continuous tour, or download each scene. The final file is rendered on the server with ffmpeg.</p>
        </div>
        <div class="page-actions">
          <button class="btn" data-download-project>${icon('download')} Project JSON</button>
          <button class="btn" data-download-script>${icon('list')} Script</button>
        </div>
      </div>

      <div class="stats" style="grid-template-columns:repeat(4,minmax(0,1fr));margin:18px 0 20px">
        <div class="stat accent"><div class="stat-label">Scenes</div><div class="stat-value">${stats.total}</div></div>
        <div class="stat"><div class="stat-label">Rendered</div><div class="stat-value">${stats.done}</div></div>
        <div class="stat"><div class="stat-label">Tour length</div><div class="stat-value" style="font-size:24px">${fmtDuration(totalDuration)}</div></div>
        <div class="stat"><div class="stat-label">Property</div><div class="stat-value" style="font-size:18px;font-family:var(--sans);font-weight:650;line-height:1.3">${esc(property?.title || '—')}</div></div>
      </div>

      ${
        stitched
          ? `<div class="result-box">
              <div class="between">
                <div><strong>${icon('check')} Final tour ready</strong><div class="small muted">${esc(stitched.filename)} · ${esc(fmtBytes(stitched.size))} · ${stitched.clips} clips</div></div>
                <a class="btn btn-accent" href="${esc(stitched.url)}" download="${esc(stitched.filename)}">${icon('download')} Download MP4</a>
              </div>
              <video src="${esc(stitched.url)}" controls preload="metadata"></video>
            </div>`
          : `<div class="gen-toolbar">
              <div class="grow small">${canStitch ? `${videoClips.length} rendered clips are ready to stitch in scene order.` : 'At least two rendered clips with video files are needed to stitch a tour.'}</div>
              <button class="btn btn-accent" data-stitch ${canStitch ? '' : 'disabled'}>${icon('scissors')} Stitch final tour</button>
            </div>`
      }

      ${
        !config?.features?.stitch
          ? `<div class="callout warn mt-2">${icon('alert')} ffmpeg is not installed on this server, so stitching will return an error. Install it (<span class="code">sudo apt-get install -y ffmpeg</span>) and restart the server. You can still download each clip below.</div>`
          : ''
      }

      <h3 class="section-title mt-4 mb-2">Scene timeline</h3>
      <div class="timeline">
        ${list
          .map((scene, index) => {
            const clip = project.clips[scene.id];
            const preview = project.audio[scene.id] ? null : null;
            const propertyPhotos = property?.photos || [];
            const photoIndex = propertyPhotoIndex(scene, index);
            const scenePhoto = photoIndex != null ? propertyPhotos[photoIndex] : null;
            const thumb = clip?.posterUrl || (sceneIsPresenter(scene) ? currentAgent()?.image || scenePhoto : scenePhoto);
            void preview;
            return `<div class="timeline-row" data-timeline="${scene.id}">
              <div class="timeline-reorder">
                <button class="btn btn-sm btn-icon btn-ghost" data-move-scene="${scene.id}:up" ${index === 0 ? 'disabled' : ''}>${icon('up')}</button>
                <button class="btn btn-sm btn-icon btn-ghost" data-move-scene="${scene.id}:down" ${index === list.length - 1 ? 'disabled' : ''}>${icon('down')}</button>
              </div>
              <div class="timeline-thumb">
                ${thumb ? `<img src="${esc(thumb)}" alt="" />` : ''}
                <span class="num">${index + 1}</span>
              </div>
              <div class="grow">
                <div class="clip-room">${esc(scene.room)}${scene.timestamp ? ` <span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}</div>
                <div class="small muted truncate">${esc(scene.narration || '')}</div>
                <div class="flex wrap mt-1" style="gap:5px">
                  ${statusBadge(clip?.status || 'pending', { mock: clip?.mock })}
                  <span class="chip">${esc(clipDurationFor(scene))}s clip</span>
                  ${project.audio[scene.id]?.url ? `<span class="chip">${icon('music')} narrated</span>` : ''}
                </div>
              </div>
              <div class="row-actions flex" style="gap:5px">
                ${clip?.videoUrl ? `<a class="btn btn-sm" href="${esc(clip.videoUrl)}" target="_blank" rel="noopener" download>${icon('download')} Clip</a>` : ''}
                ${['failed', 'nsfw', 'canceled'].includes(clip?.status) ? `<button class="btn btn-sm" data-retry-scene="${scene.id}">${icon('refresh')} Retry</button>` : ''}
              </div>
            </div>`;
          })
          .join('') || '<p class="small muted">No scenes yet.</p>'}
      </div>
    `;
  }

  function refreshGenerationUI() {
    if (state.step !== 6) return;

    const stats = projectStats(project);
    const count = root.querySelector('[data-gen-count]');
    if (count) count.textContent = `${stats.done} of ${stats.total} clips complete${stats.failed ? ` · ${stats.failed} failed` : ''}`;
    const progress = root.querySelector('[data-gen-progress]');
    if (progress) progress.style.width = `${stats.percent}%`;

    for (const scene of scenes()) {
      // Never replace the card the user is editing — it would steal focus.
      if (state.editingClip === scene.id) continue;
      const el = root.querySelector(`[data-clip="${scene.id}"]`);
      if (el) {
        const temp = document.createElement('div');
        temp.innerHTML = clipCard(scene, scenes().indexOf(scene));
        const next = temp.firstElementChild;
        if (next) el.replaceWith(next);
      }
    }

    const retry = root.querySelector('[data-retry-failed]');
    if (retry) retry.disabled = !stats.failed;
    const pause = root.querySelector('[data-pause]');
    if (pause) pause.disabled = !controller.activeClips().length;
  }

  function paintStepBodyOnly() {
    const body = root.querySelector('[data-step-body]');
    if (body) body.innerHTML = stepBody();
  }

  function paint() {
    if (state.stopped) return;
    root.innerHTML = shell();
  }

  // ── Wizard actions ───────────────────────────────────────────────────
  async function setStep(next) {
    state.step = clamp(next, 1, 7);
    project.step = state.step;
    project.uiVersion = 2;
    if (state.step === 4) ensureScenePlan();
    await save();
    paint();
    if (state.step === 3) maybeAutoAnalyzeImages();
    if (state.step === 4 && !state.scriptReview) toast('Scene groups were pre-assigned from your image categories.', 'info', 4000);
  }

  async function selectProperty(id) {
    project.propertyId = id;
    const property = properties.find((p) => p.id === id);
    if (property && isDefaultTitle(project.title)) project.title = `${property.title} tour`;
    await save();
    paint();
  }

  async function selectAgent(id) {
    project.agentId = id === 'none' ? null : id;
    await save();
    paint();
  }

  function findScene(id) {
    return scenes().find((s) => s.id === id);
  }

  // Re-render one scene card in place so picking an image doesn't jump the page.
  function refreshSceneCard(scene) {
    if (!scene) return;
    const el = root.querySelector(`[data-scene-card="${scene.id}"]`);
    if (!el) return;
    const temp = document.createElement('div');
    temp.innerHTML = sceneCard(scene, scenes().indexOf(scene));
    const next = temp.firstElementChild;
    if (next) el.replaceWith(next);
  }

  async function assignScenePhoto(sceneId, next) {
    const scene = findScene(sceneId);
    const photos = currentProperty()?.photos || [];
    if (!scene || !Number.isInteger(next) || next < 0 || !photos[next]) return;
    const approved = scenePhotoList(scene).filter((i) => i !== next);
    approved.unshift(next);
    scene.photoIndexes = approved;
    scene.photoIndex = next;
    scene.photoLabel = propertyPhotoLabel(next);
    const hadClip = Boolean(project.clips[scene.id]);
    if (hadClip) delete project.clips[scene.id];
    refreshSceneCard(scene);
    await save();
    if (hadClip) toast('Image changed. This clip will be regenerated when you start generation again.', 'info', 6000);
  }

  function scenePhotoList(scene) {
    if (!scene) return [];
    // An explicit photoIndexes array is authoritative, even when empty — that
    // is how a scene records "all of its references were removed".
    const source = Array.isArray(scene.photoIndexes)
      ? scene.photoIndexes
      : scene.photoIndex != null
        ? [scene.photoIndex]
        : [];
    return source.map(Number).filter((n) => Number.isInteger(n) && n >= 0);
  }

  function syncScenePrimary(scene) {
    const list = [...new Set(scenePhotoList(scene))];
    scene.photoIndexes = list;
    scene.photoIndex = list.length ? list[0] : null;
    scene.photoLabel = scene.photoIndex != null ? propertyPhotoLabel(scene.photoIndex) : '';
    if (project.clips[scene.id]) delete project.clips[scene.id];
  }

  async function addScenePhoto(sceneId, index) {
    const scene = findScene(sceneId);
    const i = Number(index);
    if (!scene || !Number.isInteger(i) || !(currentProperty()?.photos || [])[i]) return;
    const list = scenePhotoList(scene);
    if (!list.includes(i)) list.push(i);
    scene.photoIndexes = list;
    if (scene.photoIndex == null) scene.photoIndex = i;
    scene.photoLabel = propertyPhotoLabel(scene.photoIndex);
    await save();
    paintStepBodyOnly();
  }

  // Toggle an entire reference category for one scene. Assigning a category
  // removes those photos from every other scene so unrelated rooms cannot be
  // merged into a single AI scene.
  async function assignSceneCategory(sceneId, label) {
    const scene = findScene(sceneId);
    const indexes = categoryPhotoIndexes(label);
    if (!scene || !indexes.length) return;
    const current = scenePhotoList(scene);
    const wasEmpty = current.length === 0;
    const allAssigned = indexes.every((i) => current.includes(i));
    if (allAssigned) {
      scene.photoIndexes = current.filter((i) => !indexes.includes(i));
    } else {
      scenes().forEach((other) => {
        if (other.id === scene.id) return;
        const remaining = scenePhotoList(other).filter((i) => !indexes.includes(i));
        if (remaining.length !== scenePhotoList(other).length) {
          other.photoIndexes = remaining;
          syncScenePrimary(other);
        }
      });
      scene.photoIndexes = [...new Set([...current.filter((i) => !indexes.includes(i)), ...indexes])];
    }
    syncScenePrimary(scene);
    if (wasEmpty && scene.photoIndexes.length) scene.room = label;
    await save();
    paintStepBodyOnly();
  }

  async function setClipPrimary(sceneId, index) {
    const scene = findScene(sceneId);
    const i = Number(index);
    const photos = currentProperty()?.photos || [];
    if (!scene || !Number.isInteger(i) || !photos[i]) return;
    const approved = scenePhotoList(scene);
    if (!approved.includes(i)) approved.push(i);
    scene.photoIndexes = [i, ...approved.filter((n) => n !== i)];
    scene.photoIndex = i;
    scene.photoLabel = propertyPhotoLabel(i);
    if (project.clips[scene.id]) project.clips[scene.id].stale = true;
    await save();
    paint();
  }

  // Render one scene independently from the queue.
  async function generateSingleClip(sceneId) {
    const scene = findScene(sceneId);
    if (!scene) return;
    if (!String(scene.narration || '').trim()) {
      state.editingClip = scene.id;
      paint();
      return toast('Add narration to this scene before generating its clip.', 'err', 6000);
    }
    if (sceneIsPresenter(scene) && !project.audio[scene.id]?.url) {
      return toast('This is a lip-sync scene. Generate or record narration for it in the Voice step first.', 'info', 8000);
    }
    state.editingClip = null;
    await controller.submitOne(sceneId);
  }

  async function removeScenePhoto(sceneId, index) {
    const scene = findScene(sceneId);
    const i = Number(index);
    if (!scene || !Number.isInteger(i)) return;
    scene.photoIndexes = scenePhotoList(scene).filter((n) => n !== i);
    syncScenePrimary(scene);
    await save();
    paintStepBodyOnly();
  }

  async function moveScenePhoto(fromId, index, toId) {
    if (!fromId || !toId || fromId === toId) return;
    const from = findScene(fromId);
    const to = findScene(toId);
    const i = Number(index);
    if (!from || !to || !Number.isInteger(i)) return;
    const target = scenePhotoList(to);
    if (!target.includes(i)) target.push(i);
    from.photoIndexes = scenePhotoList(from).filter((n) => n !== i);
    to.photoIndexes = target;
    syncScenePrimary(from);
    syncScenePrimary(to);
    await save();
    paintStepBodyOnly();
  }

  async function rebuildScenePlan() {
    buildScenePlan({ count: project.script.settings.sceneCount, duration: project.script.settings.duration, preserveText: true });
    state.scriptReview = false;
    await save();
    paint();
    toast('Scene groups re-assigned from the approved image categories.', 'ok');
  }

  async function moveScene(id, direction) {
    const list = scenes();
    const index = list.findIndex((s) => s.id === id);
    const target = direction === 'up' ? index - 1 : index + 1;
    if (index < 0 || target < 0 || target >= list.length) return;
    [list[index], list[target]] = [list[target], list[index]];
    await save();
    paint();
  }

  async function deleteScene(id) {
    if (!(await confirmDialog({ title: 'Delete this scene?', message: 'The script line, narration audio reference and generated clip for this scene will be removed.', confirmLabel: 'Delete scene', danger: true }))) return;
    project.script.scenes = scenes().filter((s) => s.id !== id);
    delete project.clips[id];
    delete project.audio[id];
    await save();
    paint();
  }

  async function stitchTour() {
    const list = scenes();
    const urls = list.map((s) => project.clips[s.id]?.videoUrl).filter(Boolean);
    if (urls.length < 2) return toast('At least two rendered clips are needed', 'err');
    const btn = root.querySelector('[data-stitch]');
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner light"></span> Stitching…';
    }
    try {
      const result = await api.stitch({ urls, title: project.title });
      project.stitched = result;
      project.status = 'completed';
      project.completedAt = new Date().toISOString();
      await save();
      toast('Final tour stitched', 'ok');
      paint();
    } catch (err) {
      toast(err.code === 'NO_FFMPEG' ? 'ffmpeg is not installed on the server, so the tour cannot be stitched yet.' : err.message, 'err', 9000);
      if (btn) {
        btn.disabled = false;
        btn.innerHTML = `${icon('scissors')} Stitch final tour`;
      }
    }
  }

  function downloadScript() {
    const property = currentProperty();
    const agent = currentAgent();
    const stageNotes = Object.entries(STAGE_INSTRUCTION_META)
      .map(([stage, meta]) => {
        const value = stageInstruction(stage);
        return value ? `${meta.title}: ${value}` : '';
      })
      .filter(Boolean);
    const lines = [
      `VITOUR — ${project.title || 'Property tour'}`,
      property ? `${property.title}${property.address ? ` · ${property.address}` : ''}` : '',
      agent ? `Presenter: ${agent.name}${agent.role ? ` (${agent.role})` : ''}` : '',
      property ? `Price: ${property.price || '—'} · ${property.beds || '—'} bd · ${property.baths || '—'} ba · ${property.sqft || '—'} sq ft` : '',
      '',
      ...(stageNotes.length ? ['USER INSTRUCTIONS', ...stageNotes, ''] : []),
      ...scenes().flatMap((s, i) => [
        `SCENE ${i + 1} — ${s.room} (${s.duration || 8}s)${s.timestamp ? ` [${s.timestamp}${s.role ? ` · ${s.role}` : ''}]` : ''}`,
        s.direction ? `Beat: ${s.direction}` : '',
        s.narration || '',
        s.important ? `Important: ${s.important}` : '',
        s.visualPrompt ? `Camera action: ${s.visualPrompt}` : '',
        `Negative: ${sceneNegatives(s)}`,
        '',
      ]),
    ].filter((line) => line !== undefined);
    downloadText(`${safeFileName(project.title)}-script.txt`, lines.join('\n'));
  }

  function downloadProject() {
    downloadText(`${safeFileName(project.title)}.json`, JSON.stringify(project, null, 2), 'application/json');
  }

  // ── Event wiring (attached once per mount) ───────────────────────────
  root.addEventListener('click', async (e) => {
    if (e.target.closest('[data-cancel-new-style]')) {
      state.showNewStyle = false;
      state.newStyleName = '';
      state.newStyleDirection = '';
      paintStepBodyOnly();
      return;
    }

    if (e.target.closest('[data-save-new-style]')) {
      const name = String(root.querySelector('[data-new-style-name]')?.value || '').trim();
      const direction = String(root.querySelector('[data-new-style-direction]')?.value || '').trim();
      if (!name || !direction) {
        toast('Give your new style a name and an instruction prompt.', 'warn', 6000);
        return;
      }
      const value = `custom-${uid()}`;
      await persistCustomStyles([...customStyleList(), { value, label: name, direction }]);
      project.script.settings.videoStyle = value;
      state.showNewStyle = false;
      state.newStyleName = '';
      state.newStyleDirection = '';
      state.scriptReview = false;
      await save();
      paintStepBodyOnly();
      toast(`Custom style “${name}” saved and selected.`, 'ok');
      return;
    }

    if (e.target.closest('[data-delete-custom-style]')) {
      const active = customStyleByValue(project.script.settings.videoStyle);
      if (!active) return;
      const confirmed = await confirmDialog({
        title: 'Delete custom style',
        message: `Delete “${active.label}”? Projects using it will fall back to your next custom style (or none, until you create one).`,
        confirmLabel: 'Delete style',
        danger: true,
      });
      if (!confirmed) return;
      await persistCustomStyles(customStyleList().filter((item) => item.value !== active.value));
      // Default styles are disabled: fall back to the next configured custom
      // style, or to no style until the user creates one.
      project.script.settings.videoStyle = customStyleList()[0]?.value || '';
      state.scriptReview = false;
      await save();
      paintStepBodyOnly();
      toast('Custom style deleted.', 'ok');
      return;
    }

    if (e.target.closest('[data-save-category]')) {
      const input = root.querySelector('[data-new-category-input]');
      await saveImageCategory(input?.value || state.newCategoryName || '');
      return;
    }

    if (e.target.closest('[data-remove-category]')) {
      const button = e.target.closest('[data-remove-category]');
      await removeImageCategory(button.dataset.removeCategory);
      return;
    }

    if (e.target.closest('[data-save-image-label]')) {
      const button = e.target.closest('[data-save-image-label]');
      const index = Number(button.dataset.saveImageLabel);
      if (!Number.isInteger(index) || index < 0) return;
      const input = root.querySelector(`[data-image-label-custom="${index}"]`);
      await saveImageCategory(input?.value || propertyPhotoLabel(index), { applyToIndex: index });
      return;
    }

    const stepBtn = e.target.closest('[data-step]');
    if (stepBtn) return setStep(Number(stepBtn.dataset.step));

    if (e.target.closest('[data-back]')) return go('/');
    if (e.target.closest('[data-next]')) return setStep(state.step + 1);
    if (e.target.closest('[data-prev]')) return setStep(state.step - 1);
    if (e.target.closest('[data-save-continue]')) return saveAndContinueFromImages();

    const propBtn = e.target.closest('[data-select-property]');
    if (propBtn) return selectProperty(propBtn.dataset.selectProperty);

    if (e.target.closest('[data-add-property]')) {
      const created = await propertyModal();
      if (created) {
        properties = await dbGetAllSafe('properties');
        project.propertyId = created.id;
        await save();
        paint();
      }
      return;
    }
    const editProp = e.target.closest('[data-edit-property]');
    if (editProp) {
      const existing = properties.find((p) => p.id === editProp.dataset.editProperty);
      const updated = await propertyModal(existing);
      if (updated) {
        properties = await dbGetAllSafe('properties');
        paint();
      }
      return;
    }

    const agentBtn = e.target.closest('[data-select-agent]');
    if (agentBtn) return selectAgent(agentBtn.dataset.selectAgent);

    if (e.target.closest('[data-add-agent]')) {
      const created = await agentModal();
      if (created) {
        agents = await dbGetAllSafe('agents');
        project.agentId = created.id;
        await save();
        paint();
      }
      return;
    }
    const editAgent = e.target.closest('[data-edit-agent]');
    if (editAgent) {
      const existing = agents.find((a) => a.id === editAgent.dataset.editAgent);
      const updated = await agentModal(existing);
      if (updated) {
        agents = await dbGetAllSafe('agents');
        paint();
      }
      return;
    }

    if (e.target.closest('[data-review-plan]')) {
      ensureScenePlan();
      state.scriptReview = true;
      await save();
      paint();
      return;
    }
    if (e.target.closest('[data-cancel-review]')) {
      state.scriptReview = false;
      paint();
      return;
    }
    if (e.target.closest('[data-rebuild-plan]')) return rebuildScenePlan();
    if (e.target.closest('[data-gen-script], [data-gen-all-script]')) return generateScript();
    if (e.target.closest('[data-analyze-images]')) return analyzePropertyImages({ force: true });

    const categoryToggle = e.target.closest('[data-scene-category]');
    if (categoryToggle) {
      return assignSceneCategory(categoryToggle.dataset.sceneCategory, categoryToggle.dataset.categoryLabel);
    }

    const clipGenerate = e.target.closest('[data-generate-clip]');
    if (clipGenerate) return generateSingleClip(clipGenerate.dataset.generateClip);

    const clipEdit = e.target.closest('[data-edit-clip]');
    if (clipEdit) {
      const id = clipEdit.dataset.editClip;
      state.editingClip = state.editingClip === id ? null : id;
      // Repaint the step body directly: the polling refresh deliberately skips
      // the card being edited so it never steals focus from an open editor.
      paintStepBodyOnly();
      return;
    }

    const clipPrimary = e.target.closest('[data-clip-primary]');
    if (clipPrimary) {
      return setClipPrimary(clipPrimary.dataset.clipPrimary, Number(clipPrimary.dataset.photoIndex));
    }

    const photoPick = e.target.closest('[data-scene-photo-pick]');
    if (photoPick) {
      return assignScenePhoto(photoPick.dataset.scenePhotoPick, Number(photoPick.dataset.photoIndex));
    }
    const removePhotoBtn = e.target.closest('[data-scene-photo-remove]');
    if (removePhotoBtn) {
      const [sceneId, index] = removePhotoBtn.dataset.scenePhotoRemove.split(':');
      return removeScenePhoto(sceneId, Number(index));
    }

    const copyBtn = e.target.closest('[data-copy-scene]');
    if (copyBtn) {
      const scene = findScene(copyBtn.dataset.copyScene);
      if (!scene) return;
      const text = [
        scene.room,
        '',
        scene.narration,
        '',
        scene.important ? `Important: ${scene.important}` : '',
        scene.visualPrompt ? `Visual: ${scene.visualPrompt}` : '',
        `Negative: ${sceneNegatives(scene)}`,
      ].filter(Boolean).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        toast('Scene copied.', 'ok');
      } catch {
        downloadText(`${safeFileName(scene.room || 'scene')}.txt`, text);
        toast('Clipboard unavailable; downloaded the scene text instead.', 'info', 5000);
      }
      return;
    }

    const regenBtn = e.target.closest('[data-regenerate-scene]');
    if (regenBtn) return regenerateScene(regenBtn.dataset.regenerateScene);

    if (e.target.closest('[data-add-scene]')) {
      const photos = currentProperty()?.photos || [];
      const used = new Set(scenes().flatMap((scene) => scenePhotoList(scene)));
      const nextPhoto = photos.findIndex((_, i) => !used.has(i));
      scenes().push({
        id: uid(),
        room: nextPhoto >= 0 ? propertyPhotoLabel(nextPhoto) : 'New room',
        narration: '',
        visualPrompt: '',
        important: '',
        negatives: defaultNegatives(),
        camera: 'slow push-in',
        duration: Number(project.script.settings.duration) || 8,
        presenter: undefined,
        photoIndex: nextPhoto >= 0 ? nextPhoto : null,
        photoIndexes: nextPhoto >= 0 ? [nextPhoto] : [],
        photoLabel: nextPhoto >= 0 ? propertyPhotoLabel(nextPhoto) : '',
      });
      await save();
      paint();
      return;
    }

    const delBtn = e.target.closest('[data-del-scene]');
    if (delBtn) return deleteScene(delBtn.dataset.delScene);

    const moveBtn = e.target.closest('[data-move-scene]');
    if (moveBtn) {
      const [id, direction] = moveBtn.dataset.moveScene.split(':');
      return moveScene(id, direction);
    }

    // Voice.
    const recBtn = e.target.closest('[data-record]');
    if (recBtn) return startRecording(recBtn.dataset.record);
    if (e.target.closest('[data-stop-rec]')) return stopRecording();

    const ttsBtn = e.target.closest('[data-tts]');
    if (ttsBtn) return synthesizeScene(ttsBtn.dataset.tts);
    if (e.target.closest('[data-tts-all]')) return synthesizeAll();

    const uploadAudio = e.target.closest('[data-upload-audio]');
    if (uploadAudio) {
      const input = root.querySelector('[data-audio-input]');
      input.dataset.scene = uploadAudio.dataset.uploadAudio;
      input.value = '';
      input.click();
      return;
    }

    const removeAudio = e.target.closest('[data-remove-audio]');
    if (removeAudio) {
      delete project.audio[removeAudio.dataset.removeAudio];
      await save();
      paintStepBodyOnly();
      toast('Narration removed', 'ok');
      return;
    }

    // Generation.
    if (e.target.closest('[data-start]')) {
      if (!scenes().length) return toast('Add scenes first', 'err');
      const presenter = presenterVisibilityOn() && project.script.settings.presenterMode !== false;
      if (presenter) {
        const missing = scenes().filter((s) => sceneIsPresenter(s) && !project.audio[s.id]?.url);
        if (missing.length) {
          toast(`${missing.length} lip-sync scene${missing.length === 1 ? '' : 's'} still need narration audio. Generate AI voice or record them first.`, 'info', 8000);
        }
        if (!currentAgent()?.image) {
          toast('The selected presenter has no portrait, so lip-sync scenes will fall back to property photos. Add a portrait for precise lip-sync.', 'info', 8000);
        }
      }
      return controller.start();
    }
    if (e.target.closest('[data-pause]')) return controller.pause();
    if (e.target.closest('[data-resume]')) return controller.start();

    const retryScene = e.target.closest('[data-retry-scene]');
    if (retryScene) {
      delete project.clips[retryScene.dataset.retryScene];
      await save();
      project.paused = false;
      project.autoRun = true;
      await controller.start();
      return;
    }

    if (e.target.closest('[data-retry-failed]')) {
      for (const scene of scenes()) {
        if (['failed', 'nsfw', 'canceled'].includes(project.clips[scene.id]?.status)) delete project.clips[scene.id];
      }
      await save();
      return controller.start();
    }

    const cancelBtn = e.target.closest('[data-cancel-job]');
    if (cancelBtn) {
      const scene = findScene(cancelBtn.dataset.cancelJob);
      const clip = project.clips[scene?.id];
      if (!clip?.jobId) return;
      try {
        const { job } = await api.cancelJob(clip.jobId);
        Object.assign(clip, { status: job.status, updatedAt: new Date().toISOString() });
        await save();
        refreshGenerationUI();
      } catch (err) {
        toast(err.message, 'err');
      }
      return;
    }

    if (e.target.closest('[data-stitch]')) return stitchTour();
    if (e.target.closest('[data-download-script]')) return downloadScript();
    if (e.target.closest('[data-download-project]')) return downloadProject();
  });

  root.addEventListener('input', (e) => {
    const title = e.target.closest('[data-project-title]');
    if (title) {
      project.title = title.value;
      saveSoon();
      return;
    }

    const newStyleNameInput = e.target.closest('[data-new-style-name]');
    if (newStyleNameInput) {
      state.newStyleName = newStyleNameInput.value;
      return;
    }

    const newStyleDirectionInput = e.target.closest('[data-new-style-direction]');
    if (newStyleDirectionInput) {
      state.newStyleDirection = newStyleDirectionInput.value;
      return;
    }

    // Editing the designated prompt of the active custom style updates that
    // style everywhere; debounce the shared-settings write.
    const customDirectionInput = e.target.closest('[data-custom-style-direction]');
    if (customDirectionInput) {
      const active = customStyleByValue(project.script.settings.videoStyle);
      if (active) {
        project.script.settings.customStyles = customStyleList().map((item) =>
          item.value === active.value ? { ...item, direction: customDirectionInput.value } : item
        );
        clearTimeout(state.customStyleTimer);
        state.customStyleTimer = setTimeout(() => {
          saveAppSettings({ customStyles: project.script.settings.customStyles }).catch(() => {});
        }, 600);
        saveSoon();
      }
      return;
    }

    const stageInstructionInput = e.target.closest('[data-stage-instruction]');
    if (stageInstructionInput) {
      const stage = stageInstructionInput.dataset.stageInstruction;
      if (STAGE_INSTRUCTION_META[stage]) {
        if (stage === 'script') project.script.settings.instructionCustom = stageInstructionInput.value;
        else project.instructions[stage] = stageInstructionInput.value;
        saveSoon();
      }
      return;
    }

    const setting = e.target.closest('[data-setting]');
    if (setting) {
      const key = setting.dataset.setting;
      let value = setting.value;
      // The style picker and presenter-visibility switch are handled on
      // change (they repaint dependent UI); never persist raw values here.
      if (key === 'videoStyle' || key === 'presenterVisible') return;
      if (['sceneCount', 'duration', 'walkLead', 'walkTail'].includes(key)) value = Number(value);
      if (key === 'sceneCount') value = clamp(value, 1, 12);
      if (key === 'duration') {
        value = wholeClipSeconds(value, 8);
        if (setting.value !== '' && !Number.isInteger(Number(setting.value))) setting.value = value;
      }
      if (['walkLead', 'walkTail'].includes(key)) value = clamp(value, 0, 5);
      project.script.settings[key] = value;
      saveSoon();
      return;
    }

    const newCategoryInput = e.target.closest('[data-new-category-input]');
    if (newCategoryInput) {
      state.newCategoryName = newCategoryInput.value;
      return;
    }

    const imageLabelCustom = e.target.closest('[data-image-label-custom]');
    if (imageLabelCustom) {
      const index = Number(imageLabelCustom.dataset.imageLabelCustom);
      if (!Number.isInteger(index) || index < 0) return;
      const property = currentProperty();
      const photos = property?.photos || [];
      ensureImageAnalysisRows(photos);
      const value = imageLabelCustom.value.trim() || 'Interior';
      setImageLabel(index, value, 'manual');
      const meta = root.querySelector(`[data-image-label-meta="${index}"]`);
      if (meta) meta.textContent = `${canonicalImageLabel(value)} · manual`;
      saveSoon();
      return;
    }

    const clipField = e.target.closest('[data-clip-field]');
    if (clipField) {
      const scene = findScene(clipField.dataset.clipId);
      if (!scene) return;
      const key = clipField.dataset.clipField;
      if (key === 'duration') {
        scene.duration = wholeClipSeconds(clipField.value, scene.duration || 8);
        if (clipField.value !== '' && !Number.isInteger(Number(clipField.value))) clipField.value = scene.duration;
      } else scene[key] = clipField.value;
      const clip = project.clips[scene.id];
      if (clip) {
        clip.stale = true;
        clip.updatedAt = new Date().toISOString();
      }
      refreshVideoPrompt(scene);
      saveSoon();
      return;
    }

    const field = e.target.closest('[data-scene-field]');
    if (field) {
      const scene = findScene(field.dataset.sceneId);
      if (!scene) return;
      const key = field.dataset.sceneField;
      if (key === 'presenter') {
        scene.presenter = field.checked;
        const label = field.parentElement?.querySelector('.switch-label');
        if (label) label.textContent = field.checked ? 'Lip-sync' : 'B-roll';
      } else if (key === 'duration') {
        scene.duration = wholeClipSeconds(field.value, scene.duration || 8);
        if (field.value !== '' && !Number.isInteger(Number(field.value))) field.value = scene.duration;
      } else {
        scene[key] = field.value;
      }
      if (key === 'narration') {
        const words = wordCount(field.value);
        const seconds = estimateSeconds(field.value);
        const target = Number(scene.duration) || project.script.settings.duration;
        const timing = walkTiming(scene);
        const badge = root.querySelector(`[data-words="${scene.id}"]`);
        if (badge) {
          const presenter = sceneIsPresenter(scene);
          badge.textContent = `${words} words · ~${seconds}s speech${presenter && timing.clip !== timing.speech ? ` · ${timing.clip}s clip (${timing.lead}s walk-in + ${timing.tail}s tail)` : ''}${seconds > target + 2.5 ? ` — too long for ${target}s` : ''}`;
          badge.classList.toggle('warn', seconds > target + 2.5);
        }
      }
      refreshVideoPrompt(scene);
      saveSoon();
    }
  });

  root.addEventListener('change', async (e) => {
    const sceneCountChange = e.target.closest('[data-setting="sceneCount"]');
    if (sceneCountChange) {
      const value = clamp(Number(sceneCountChange.value) || 6, 1, 12);
      project.script.settings.sceneCount = value;
      buildScenePlan({ count: value, duration: project.script.settings.duration, preserveText: true });
      state.scriptReview = false;
      await save();
      paint();
      return;
    }

    const durationChange = e.target.closest('[data-setting="duration"]');
    if (durationChange) {
      const value = wholeClipSeconds(durationChange.value, 8);
      project.script.settings.duration = value;
      if ((project.script.settings.videoStyle || '') !== 'timestamped') {
        scenes().forEach((scene) => { scene.duration = value; });
      }
      state.scriptReview = false;
      await save();
      paint();
      return;
    }

    const clipDurationChange = e.target.closest('[data-clip-field="duration"]');
    if (clipDurationChange) {
      const scene = findScene(clipDurationChange.dataset.clipId);
      if (scene) {
        scene.duration = wholeClipSeconds(clipDurationChange.value, scene.duration || 8);
        clipDurationChange.value = scene.duration;
        refreshVideoPrompt(scene);
        await save();
      }
      return;
    }

    const sceneDurationChange = e.target.closest('[data-scene-field="duration"]');
    if (sceneDurationChange) {
      const scene = findScene(sceneDurationChange.dataset.sceneId);
      if (scene) {
        scene.duration = wholeClipSeconds(sceneDurationChange.value, scene.duration || 8);
        sceneDurationChange.value = scene.duration;
        refreshVideoPrompt(scene);
        await save();
      }
      return;
    }

    const presenterVisibleToggle = e.target.closest('[data-setting="presenterVisible"]');
    if (presenterVisibleToggle) {
      const visible = Boolean(presenterVisibleToggle.checked);
      project.script.settings.presenterVisible = visible;
      // Turning visibility back on restores presenter defaults; turning it
      // off is a hard override the whole pipeline obeys immediately.
      if (visible) project.script.settings.presenterMode = true;
      const label = presenterVisibleToggle.parentElement?.querySelector('.switch-label');
      if (label) label.textContent = visible ? 'Show presenter' : 'Presenter hidden';
      await save();
      paintStepBodyOnly();
      toast(
        visible ? 'Presenter will appear in lip-sync scenes.' : 'Presenter hidden — every clip renders as b-roll with no presenter face.',
        'ok'
      );
      return;
    }

    const selectSetting = e.target.closest('[data-setting="videoStyle"]');
    if (selectSetting) {
      const key = selectSetting.dataset.setting;
      // "+ New custom style…" opens the creator form instead of switching.
      if (selectSetting.value === '__new__') {
        state.showNewStyle = true;
        state.newStyleName = '';
        state.newStyleDirection = '';
        selectSetting.value = project.script.settings.videoStyle || '';
        paintStepBodyOnly();
        root.querySelector('[data-new-style-name]')?.focus();
        return;
      }
      project.script.settings[key] = selectSetting.value;
      // Switching into the timestamped style forces the fixed four-beat,
      // 30-second cut so the plan, word budgets and clip renders stay in sync.
      if (selectSetting.value === 'timestamped') {
        buildScenePlan({ count: 4, duration: project.script.settings.duration, preserveText: true });
      }
      await save();
      paintStepBodyOnly();
      return;
    }

    const addPhotoSelect = e.target.closest('[data-scene-photo-add]');
    if (addPhotoSelect) {
      const value = addPhotoSelect.value;
      if (value === '') return;
      addPhotoSelect.value = '';
      return addScenePhoto(addPhotoSelect.dataset.scenePhotoAdd, Number(value));
    }

    const movePhotoSelect = e.target.closest('[data-scene-photo-move]');
    if (movePhotoSelect) {
      const [sceneId, index] = movePhotoSelect.dataset.scenePhotoMove.split(':');
      const target = movePhotoSelect.value;
      movePhotoSelect.value = '';
      if (target === '__remove__') return removeScenePhoto(sceneId, Number(index));
      if (target) return moveScenePhoto(sceneId, Number(index), target);
      return;
    }

    const imageSelect = e.target.closest('[data-image-label-select]');
    if (imageSelect) {
      const index = Number(imageSelect.dataset.imageLabelSelect);
      if (!Number.isInteger(index) || index < 0) return;
      const custom = root.querySelector(`[data-image-label-custom="${index}"]`);
      const saveLabelBtn = root.querySelector(`[data-save-image-label="${index}"]`);
      const isCustom = imageSelect.value === '__custom__';
      if (custom) {
        custom.classList.toggle('hidden', !isCustom);
        if (isCustom) {
          const current = propertyPhotoLabel(index);
          if (!custom.value || custom.value === 'Interior') custom.value = isAvailableLabel(current) ? '' : current;
          custom.focus();
        }
      }
      if (saveLabelBtn) saveLabelBtn.classList.toggle('hidden', !isCustom);
      if (!isCustom) {
        const label = canonicalImageLabel(imageSelect.value);
        setImageLabel(index, label, 'manual');
        const meta = root.querySelector(`[data-image-label-meta="${index}"]`);
        if (meta) meta.textContent = `${label} · manual`;
        paintStepBodyOnly();
        saveSoon();
      } else if (custom?.value.trim()) {
        setImageLabel(index, custom.value, 'manual');
        paintStepBodyOnly();
      }
      return;
    }

    const customLabel = e.target.closest('[data-image-label-custom]');
    if (customLabel) {
      const index = Number(customLabel.dataset.imageLabelCustom);
      if (!Number.isInteger(index) || index < 0) return;
      setImageLabel(index, customLabel.value.trim() || 'Interior', 'manual');
      paintStepBodyOnly();
      saveSoon();
      return;
    }

    const presenterToggle = e.target.closest('[data-presenter-mode]');
    if (presenterToggle) {
      project.script.settings.presenterMode = presenterToggle.checked;
      // Keep the hard Script-step visibility toggle in sync with this switch.
      project.script.settings.presenterVisible = presenterToggle.checked;
      await save();
      paint();
      return;
    }

    const photoSelect = e.target.closest('[data-scene-photo]');
    if (photoSelect) {
      return assignScenePhoto(photoSelect.dataset.scenePhoto, Number(photoSelect.value));
    }

    const audioInput = e.target.closest('[data-audio-input]');
    if (audioInput) {
      const sceneId = audioInput.dataset.scene;
      const file = audioInput.files?.[0];
      audioInput.value = '';
      if (!file || !sceneId) return;
      try {
        toast('Preparing audio…', 'info', 1800);
        const { blob, duration, truncated } = await audioFileToWav(file, 30);
        if (truncated) toast('Audio was trimmed to 30 seconds to match the provider limit.', 'info', 6000);
        await storeAudio(sceneId, blob, `narration-${sceneId.slice(0, 6)}.wav`, duration, 'upload');
      } catch (err) {
        toast(err.message, 'err', 7000);
      }
    }
  });

  root.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    if (e.target.closest('[data-new-category-input]')) {
      e.preventDefault();
      root.querySelector('[data-save-category]')?.click();
    }
  });

  // ── Drag & drop for the scene image matrix ──────────────────────────
  root.addEventListener('dragstart', (e) => {
    const item = e.target.closest('[data-plan-drag]');
    if (!item) return;
    const [sceneId, photoIndex] = item.dataset.planDrag.split(':');
    state.dragPhoto = { sceneId, photoIndex: Number(photoIndex) };
    item.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', item.dataset.planDrag); } catch { /* noop */ }
    }
  });

  root.addEventListener('dragend', (e) => {
    const item = e.target.closest('[data-plan-drag]');
    if (item) item.classList.remove('dragging');
    root.querySelectorAll('.plan-scene-strip.drop-target').forEach((el) => el.classList.remove('drop-target'));
    state.dragPhoto = null;
  });

  root.addEventListener('dragover', (e) => {
    const drop = e.target.closest('[data-plan-drop]');
    if (!drop || !state.dragPhoto) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    root.querySelectorAll('.plan-scene-strip.drop-target').forEach((el) => { if (el !== drop) el.classList.remove('drop-target'); });
    drop.classList.add('drop-target');
  });

  root.addEventListener('dragleave', (e) => {
    const drop = e.target.closest('[data-plan-drop]');
    if (drop && !drop.contains(e.relatedTarget)) drop.classList.remove('drop-target');
  });

  root.addEventListener('drop', async (e) => {
    const drop = e.target.closest('[data-plan-drop]');
    if (!drop || !state.dragPhoto) return;
    e.preventDefault();
    drop.classList.remove('drop-target');
    const { sceneId, photoIndex } = state.dragPhoto;
    state.dragPhoto = null;
    await moveScenePhoto(sceneId, photoIndex, drop.dataset.planDrop);
  });

  // ── Mount ────────────────────────────────────────────────────────────
  if (state.step === 4) {
    ensureScenePlan();
    await save();
  }
  paint();
  controller.attachIfActive();
  if (state.step === 3) maybeAutoAnalyzeImages();

  return () => {
    state.stopped = true;
    controller.stop();
    clearTimeout(state.saveTimer);
    try {
      state.recorder?.cancel();
    } catch {
      /* noop */
    }
  };
}

// Local helper so a single failed DB read never blocks the wizard.
async function dbGetAllSafe(storeName) {
  try {
    return await dbGetAll(storeName);
  } catch {
    return [];
  }
}
