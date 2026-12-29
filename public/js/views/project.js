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
import {
  subclipPairsForPhotos,
  orderedScenePhotoGroups,
  anchorPairsAreMutuallyExclusive,
} from '../anchor-plan.js';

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
// keep it inside the legacy 4–30s window.
function wholeClipSeconds(value, fallback = 8) {
  const n = Number(value);
  const seconds = Number.isFinite(n) && n > 0 ? n : Number(fallback) || 8;
  return clamp(Math.ceil(Math.round(seconds * 100) / 100), 4, 30);
}

// Sub-clips are locked to the 5–10 whole-second anchor-pair window. The total
// rendered clip (including presenter walk-in/tail) always lives in this range.
const SUB_CLIP_MIN_SECONDS = 5;
const SUB_CLIP_MAX_SECONDS = 10;
const SUB_CLIP_DEFAULT_SECONDS = 5;
const IMAGES_PER_SCENE_MAX = 20;
// Bump when the automatic scene-grouping algorithm changes. Saved plans from
// older versions are migrated once, then manual scene edits in the assignment
// matrix are preserved on later loads.
const SCENE_PLAN_VERSION = 2;
const TOTAL_DURATION_MAX = 600;

function wholeSubclipSeconds(value, fallback = SUB_CLIP_DEFAULT_SECONDS) {
  const n = Number(value);
  const seconds = Number.isFinite(n) && n > 0 ? n : Number(fallback) || SUB_CLIP_DEFAULT_SECONDS;
  return clamp(Math.ceil(Math.round(seconds * 100) / 100), SUB_CLIP_MIN_SECONDS, SUB_CLIP_MAX_SECONDS);
}

// Optional numeric settings: blank/null stays null (automatic), otherwise
// round to a whole number and clamp into the allowed range.
function optionalWholeNumber(value, min, max) {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return clamp(Math.round(n), min, max);
}

// Null-safe property photo anchor parser. Never coerce null/'' to 0.
function anchorIndex(value) {
  if (value == null || value === '') return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// Rendered if /api/config is unreachable. The live server copy in
// config.models.script.systemInstruction.default is always preferred.
const DEFAULT_SYSTEM_INSTRUCTION_FALLBACK =
  'You are a senior real-estate walkthrough director and scriptwriter working across many properties and presenters. Each request is ONE 5–8 second sub-clip built from a START and END anchor image pair. Use one stabilized camera motion (slow forward glide or gentle pan) from the start geometry into the end perspective, preserve exact architecture, furniture, lighting and presenter identity, never warp or invent elements, and write only the requested JSON.';

const MANDATORY_GUARDRAILS_FALLBACK =
  'MANDATORY GUARDRAILS: the attached property photos are the only source of truth; never invent or stage anything; keep geometry and presenter identity exact; no on-screen text, logos or crew; every sub-clip must meet its narration word budget; continue sequentially without reversing or retracing.';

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

const SYSTEM_PROMPT_MAX_LENGTH = 8000;
const SYSTEM_PROMPT_NAME_MAX_LENGTH = 80;

function cleanSystemPromptText(value) {
  return String(value == null ? '' : value).trim().slice(0, SYSTEM_PROMPT_MAX_LENGTH);
}

function cleanSystemPromptName(value) {
  return String(value == null ? '' : value).replace(/\s+/g, ' ').trim().slice(0, SYSTEM_PROMPT_NAME_MAX_LENGTH);
}

// Saved custom system prompts are shared workspace settings (like custom
// styles/categories). A legacy single custom instruction is migrated into a
// saved prompt so it stays editable and selectable in the manager.
function normaliseSystemPrompts(raw, legacyText = '') {
  const seenIds = new Set();
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const id = String(item?.id || '').trim().slice(0, 120);
    const name = cleanSystemPromptName(item?.name);
    const prompt = cleanSystemPromptText(item?.prompt ?? item?.text);
    if (!id || !name || !prompt || seenIds.has(id)) continue;
    seenIds.add(id);
    out.push({ id, name, prompt });
  }
  const legacy = cleanSystemPromptText(legacyText);
  if (legacy && !out.some((item) => item.prompt === legacy)) {
    let id = 'saved-custom';
    let n = 2;
    while (seenIds.has(id)) id = `saved-custom-${n++}`;
    out.push({ id, name: 'Custom prompt', prompt: legacy });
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
    hint: 'Production notes saved with the project.',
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
  project.script.settings = project.script.settings || {};
  project.script.settings.categoryOrder = Array.isArray(project.script.settings.categoryOrder)
    ? project.script.settings.categoryOrder.filter((x) => typeof x === 'string' && x.trim())
    : [];
  const currentProperty = () => {
    if (typeof properties === 'undefined') return null;
    return properties.find((p) => p.id === project.propertyId) || null;
  };
  project.script.settings.imageOrder = Array.isArray(project.script.settings.imageOrder)
    ? project.script.settings.imageOrder.filter((x) => Number.isInteger(Number(x)))
    : [];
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
  // Video Settings section: optional plan overrides, selected OpenRouter
  // model and render resolution. Blank optional fields fall back to defaults.
  const rawSceneCount = project.script.settings.sceneCount;
  project.script.settings.sceneCount =
    rawSceneCount == null || rawSceneCount === '' || !Number.isFinite(Number(rawSceneCount))
      ? null
      : clamp(Math.round(Number(rawSceneCount)), 1, 12);
  project.script.settings.imagesPerScene = optionalWholeNumber(
    project.script.settings.imagesPerScene,
    1,
    IMAGES_PER_SCENE_MAX
  );
  project.script.settings.totalDuration = optionalWholeNumber(
    project.script.settings.totalDuration,
    SUB_CLIP_MIN_SECONDS,
    TOTAL_DURATION_MAX
  );
  project.script.settings.scriptModel = String(project.script.settings.scriptModel || '').trim();
  // System Prompt Manager: shared saved custom prompts and the selected one.
  // The selected prompt overrides the built-in instruction for every OpenRouter
  // request; mandatory guardrails are always appended by the server.
  const promptLibrary = normaliseSystemPrompts(prefs.systemPrompts, prefs.systemInstructionCustom);
  let selectedPrompt = null;
  if (prefs.systemInstructionMode === 'custom') {
    const requestedPromptId = String(prefs.systemPromptId || '').trim();
    selectedPrompt = promptLibrary.find((item) => item.id === requestedPromptId) || null;
    if (!selectedPrompt) {
      const legacyText = cleanSystemPromptText(prefs.systemInstructionCustom);
      selectedPrompt = promptLibrary.find((item) => item.prompt === legacyText) || promptLibrary[0] || null;
    }
  }
  project.script.settings.systemPrompts = promptLibrary;
  project.script.settings.systemPromptId = selectedPrompt ? selectedPrompt.id : '';
  project.script.settings.systemInstructionMode = selectedPrompt ? 'custom' : 'default';
  project.script.settings.systemInstructionCustom = selectedPrompt ? selectedPrompt.prompt : '';
  // Sub-clip durations are whole seconds locked to the 5–8s anchor-pair window.
  project.script.settings.duration = wholeSubclipSeconds(project.script.settings.duration, SUB_CLIP_DEFAULT_SECONDS);
  project.script.scenes.forEach((scene) => {
    if (!scene || scene.duration == null || scene.duration === '') return;
    if (Number.isFinite(Number(scene.duration))) {
      scene.duration = wholeSubclipSeconds(scene.duration, project.script.settings.duration);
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
    systemInstructionTimer: null,
    systemInstructionDraft: String(project.script.settings.systemInstructionCustom || ''),
    showSystemPromptForm: false,
    editingSystemPromptId: null,
    systemPromptName: '',
    systemPromptDraft: '',
    // Category accordion state for the Script step. Categories start in the
    // compact (collapsed) view; labels listed here are expanded.
    expandedCategories: new Set(),
    // Top-level Script step section accordions. Every section starts in the
    // compact view; keys listed here are expanded.
    expandedScriptSections: new Set(),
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

  // ── Anchor-paired sub-clip model ─────────────────────────────────────
  // Each scene owns one or more sequential sub-clips derived from its
  // reference images in mutually exclusive pairs: 1 image → one hold clip,
  // 2 images → [img1 → img2], 3 images → [img1 → img2] + [img3 → img3],
  // 4 images → [img1 → img2] + [img3 → img4]. No image is reused by two
  // pairs and pairs never cross scene boundaries. Every sub-clip has
  // explicit start/end anchors, a 5–10s whole-second duration and its own
  // narration/visual direction. Important details, negatives, camera,
  // presenter and model stay scene-wide so editing them once applies to
  // every sub-clip in that scene.

  function makeSubclip(scene, startPhotoIndex, endPhotoIndex) {
    const settings = project.script.settings || {};
    const start = startPhotoIndex != null && Number.isInteger(Number(startPhotoIndex)) ? Number(startPhotoIndex) : null;
    const end = endPhotoIndex != null && Number.isInteger(Number(endPhotoIndex)) ? Number(endPhotoIndex) : null;
    return {
      id: uid(),
      startPhotoIndex: start,
      endPhotoIndex: end,
      duration: wholeSubclipSeconds(scene?.duration ?? settings.duration, settings.duration || SUB_CLIP_DEFAULT_SECONDS),
      narration: '',
      visualPrompt: '',
    };
  }

  function normalizeSubclip(scene, sub) {
    if (!sub || typeof sub !== 'object') return makeSubclip(scene, null, null);
    if (!sub.id) sub.id = uid();
    sub.startPhotoIndex = anchorIndex(sub.startPhotoIndex);
    sub.endPhotoIndex = anchorIndex(sub.endPhotoIndex);
    const settings = project.script.settings || {};
    sub.duration = wholeSubclipSeconds(sub.duration ?? scene?.duration ?? settings.duration, settings.duration || SUB_CLIP_DEFAULT_SECONDS);
    if (typeof sub.narration !== 'string') sub.narration = '';
    if (typeof sub.visualPrompt !== 'string') sub.visualPrompt = '';
    // Scene-wide fields live on the scene, never duplicated on the sub-clip.
    delete sub.important;
    delete sub.negatives;
    delete sub.camera;
    delete sub.presenter;
    delete sub.model;
    delete sub.startReference;
    delete sub.endReference;
    return sub;
  }

  function syncSceneNarration(scene) {
    if (!scene || !Array.isArray(scene.subclips)) return;
    scene.narration = scene.subclips
      .map((sub) => String(sub?.narration || '').trim())
      .filter(Boolean)
      .join(' ');
  }

  // Existing rendered clips and narration audio were keyed by scene id.
  // Move them onto the scene's first sub-clip so no old work is lost.
  function migrateLegacyClipKeys(scene) {
    const first = Array.isArray(scene?.subclips) ? scene.subclips[0] : null;
    if (!scene || !first) return;
    if (project.clips && project.clips[scene.id]) {
      if (!project.clips[first.id]) project.clips[first.id] = project.clips[scene.id];
      delete project.clips[scene.id];
    }
    if (project.audio && project.audio[scene.id]) {
      if (!project.audio[first.id]) project.audio[first.id] = project.audio[scene.id];
      delete project.audio[scene.id];
    }
  }

  function syncSceneSubclips(scene, { forceSequential = false } = {}) {
    if (!scene) return [];
    const photos = currentProperty()?.photos || [];
    const list = [...new Set(scenePhotoList(scene).filter((i) => !photos.length || photos[i] != null))];
    const source = list.length
      ? list
      : (scene.photoIndex != null && Number.isInteger(Number(scene.photoIndex)) ? [Number(scene.photoIndex)] : []);
    const pairs = subclipPairsForPhotos(source);
    const existing = (Array.isArray(scene.subclips) ? scene.subclips : []).filter((s) => s && typeof s === 'object');
    const pairMatches = (sub, pair) => anchorIndex(sub.startPhotoIndex) === pair[0] && anchorIndex(sub.endPhotoIndex) === pair[1];
    const anchorsValid = existing.length === pairs.length
      && existing.every((s, index) => pairMatches(s, pairs[index]));
    let next;
    if (!forceSequential && existing.length && anchorsValid) {
      next = existing.map((s) => normalizeSubclip(scene, s));
    } else {
      const used = new Set();
      next = pairs.map(([start, end], index) => {
        let match = existing.find((s) => !used.has(s) && pairMatches(s, [start, end])) || null;
        // Same number of sub-clips at this position: keep its text and id,
        // updating the anchors to the new sequential pair.
        if (!match && existing.length === pairs.length && existing[index] && !used.has(existing[index])) {
          match = existing[index];
        }
        if (match) used.add(match);
        const chosen = match ? normalizeSubclip(scene, match) : makeSubclip(scene, start, end);
        const changed = chosen.startPhotoIndex !== start || chosen.endPhotoIndex !== end;
        chosen.startPhotoIndex = start;
        chosen.endPhotoIndex = end;
        // Anchor changed — an old rendered clip for this sub-clip is invalid.
        if (changed && chosen.id && project.clips?.[chosen.id]) delete project.clips[chosen.id];
        return chosen;
      });
    }
    const seen = new Set();
    next.forEach((sub) => {
      if (seen.has(sub.id)) sub.id = uid();
      seen.add(sub.id);
    });
    const nextIds = new Set(next.map((s) => s.id));
    existing.forEach((old) => {
      if (old?.id && !nextIds.has(old.id)) {
        if (project.clips) delete project.clips[old.id];
        if (project.audio) delete project.audio[old.id];
      }
    });
    scene.subclips = next;
    syncSceneNarration(scene);
    if (next[0]) scene.duration = wholeSubclipSeconds(next[0].duration, project.script.settings.duration);
    return next;
  }

  function migrateSceneSubclips(scene) {
    if (!scene || typeof scene !== 'object') return scene;
    const settings = project.script.settings || {};
    const existing = (Array.isArray(scene.subclips) ? scene.subclips : []).filter((s) => s && typeof s === 'object');
    const photos = currentProperty()?.photos || [];
    const list = [...new Set(scenePhotoList(scene).filter((i) => !photos.length || photos[i] != null))];
    const source = list.length ? list : (scene.photoIndex != null ? [Number(scene.photoIndex)] : []);
    const expectedPairs = subclipPairsForPhotos(source);
    if (existing.length) {
      scene.subclips = existing.map((s) => normalizeSubclip(scene, s));
      const approved = new Set(source);
      const anchors = scene.subclips.map((s) => [anchorIndex(s.startPhotoIndex), anchorIndex(s.endPhotoIndex)]);
      const valid = scene.subclips.length === expectedPairs.length
        && anchorPairsAreMutuallyExclusive(anchors)
        && scene.subclips.every((s, index) => {
          const start = anchors[index][0];
          const end = anchors[index][1];
          if (!source.length) return start === null && end === null;
          return start != null && end != null
            && approved.has(start) && approved.has(end)
            && (!photos.length || (photos[start] != null && photos[end] != null));
        });
      if (!valid) syncSceneSubclips(scene, { forceSequential: true });
      migrateLegacyClipKeys(scene);
      syncSceneNarration(scene);
      return scene;
    }
    const pairs = expectedPairs;
    const legacyNarration = String(scene.narration || '');
    const legacyVisual = String(scene.visualPrompt || '');
    const legacyDuration = wholeSubclipSeconds(scene.duration ?? settings.duration, settings.duration || SUB_CLIP_DEFAULT_SECONDS);
    scene.subclips = pairs.map(([start, end], index) => {
      const sub = makeSubclip(scene, start, end);
      sub.duration = legacyDuration;
      if (index === 0) {
        sub.narration = legacyNarration;
        sub.visualPrompt = legacyVisual;
      }
      return normalizeSubclip(scene, sub);
    });
    migrateLegacyClipKeys(scene);
    syncSceneNarration(scene);
    if (scene.subclips[0]) scene.duration = scene.subclips[0].duration;
    return scene;
  }

  function sceneSubclips(scene) {
    if (!scene) return [];
    if (!Array.isArray(scene.subclips) || !scene.subclips.length) migrateSceneSubclips(scene);
    return Array.isArray(scene.subclips) ? scene.subclips : [];
  }

  function allSubclips() {
    const sceneList = scenes();
    const flat = [];
    sceneList.forEach((scene, sceneIndex) => {
      const subs = sceneSubclips(scene);
      subs.forEach((sub, subIndex) => {
        flat.push({
          scene,
          sub,
          id: sub.id,
          sceneId: scene.id,
          sceneIndex,
          subIndex,
          sceneTotal: sceneList.length,
          subTotal: subs.length,
        });
      });
    });
    const total = flat.length;
    return flat.map((entry, index) => ({ ...entry, flatIndex: index, flatTotal: total }));
  }

  function findSubclipEntry(subclipId) {
    if (!subclipId) return null;
    return allSubclips().find((entry) => entry.id === subclipId) || null;
  }

  // Resolve a clip target id. New ids are sub-clip ids; a legacy scene id
  // falls back to that scene's first sub-clip so old handlers keep working.
  function findClipEntry(id) {
    if (!id) return null;
    const direct = findSubclipEntry(id);
    if (direct) return direct;
    const scene = findScene(id);
    if (!scene) return null;
    const first = sceneSubclips(scene)[0];
    return first ? findSubclipEntry(first.id) : null;
  }

  function subclipIsPresenter(scene) {
    return sceneIsPresenter(scene);
  }

  // The exact room photos attached to a sub-clip's renderer payload: its
  // START and END anchors (deduplicated for a one-image hold clip). Both
  // anchors reach the writer and renderer, presenter portrait aside.
  function attachedSubclipIndexes(scene, sub) {
    if (!sub) return [];
    const photos = currentProperty()?.photos || [];
    const approved = new Set(scenePhotoList(scene));
    const raw = [sub.startPhotoIndex, sub.endPhotoIndex]
      .map((value) => anchorIndex(value))
      .filter((n) => n != null
        && (!photos.length || photos[n] != null)
        && approved.has(n));
    return [...new Set(raw)].slice(0, 2);
  }

  // Human-readable anchor pair for a sub-clip, e.g.
  // "Image 2 — Kitchen → Image 3 — Living room" or a one-image hold.
  function subclipAnchorPair(scene, sub) {
    if (!scene || !sub) return '';
    const start = Number.isInteger(Number(sub.startPhotoIndex)) && sub.startPhotoIndex !== null && sub.startPhotoIndex !== ''
      ? propertyPhotoTitle(sub.startPhotoIndex)
      : 'No start anchor';
    const end = Number.isInteger(Number(sub.endPhotoIndex)) && sub.endPhotoIndex !== null && sub.endPhotoIndex !== ''
      ? propertyPhotoTitle(sub.endPhotoIndex)
      : 'No end anchor';
    if (start === end) return `${start} · single-image hold`;
    return `${start} → ${end}`;
  }

  function subclipAnchorRefs(scene, sub) {
    const start = Number.isInteger(Number(sub?.startPhotoIndex)) && sub.startPhotoIndex !== null && sub.startPhotoIndex !== ''
      ? propertyPhotoTitle(sub.startPhotoIndex)
      : '';
    const end = Number.isInteger(Number(sub?.endPhotoIndex)) && sub.endPhotoIndex !== null && sub.endPhotoIndex !== ''
      ? propertyPhotoTitle(sub.endPhotoIndex)
      : '';
    return { start, end };
  }

  // Migrate every existing scene to the anchor-paired sub-clip model on load.
  // Legacy narration/visual direction and any rendered clip/narration audio
  // are preserved on the first sub-clip; additional sequential pairs start
  // ready for script generation.
  project.script.scenes.forEach((scene) => migrateSceneSubclips(scene));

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

  // The primary image for a sub-clip: presenter portrait for lip-sync clips,
  // otherwise the START anchor (the clip begins on that image).
  async function imageForSubclip(scene, sub) {
    const presenter = subclipIsPresenter(scene, sub);
    const agent = currentAgent();
    if (presenter && agent?.image) {
      return ensureUpload(`agent:${agent.id}`, agent.image, `presenter-${safeFileName(agent.name)}.jpg`);
    }
    const index = attachedSubclipIndexes(scene, sub)[0];
    const photos = currentProperty()?.photos || [];
    if (index != null && photos[index]) {
      return ensureUpload(
        `property:${project.propertyId}:photo-${index}`,
        photos[index],
        `subclip-${String(sub.id || 'clip').slice(0, 6)}-anchor-${index}.jpg`
      );
    }
    throw new Error('This sub-clip has no approved anchor images. Choose its start and end images first.');
  }

  // Exact reference order for one sub-clip: presenter portrait first (when
  // on camera), then the START anchor, then the END anchor. A one-image hold
  // clip sends that image once.
  async function referenceImagesForSubclip(scene, sub) {
    const presenter = subclipIsPresenter(scene, sub);
    const agent = currentAgent();
    const refs = [];
    if (presenter && agent?.image) {
      refs.push(await ensureUpload(`agent:${agent.id}`, agent.image, `presenter-${safeFileName(agent.name)}.jpg`));
    }
    const photos = currentProperty()?.photos || [];
    for (const index of attachedSubclipIndexes(scene, sub)) {
      refs.push(await ensureUpload(
        `property:${project.propertyId}:photo-${index}`,
        photos[index],
        `subclip-${String(sub.id || 'clip').slice(0, 6)}-anchor-${index}.jpg`
      ));
    }
    if (!refs.length) {
      throw new Error('This sub-clip has no approved anchor images. Choose its start and end images first.');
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

  // Full context for one legacy scene (kept for compatibility) as sent to the
  // script writer: every attached reference identified individually.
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

  // Context for one anchor-paired sub-clip. Used for past/previous/next
  // continuity entries and for single-sub-clip regeneration, so every beat
  // stays scoped to its own START/END anchors.
  function subclipContext(scene, sub, overrides = {}) {
    if (!scene || !sub) return null;
    const indexes = attachedSubclipIndexes(scene, sub);
    const refs = subclipAnchorRefs(scene, sub);
    const narration = String((overrides.narration !== undefined ? overrides.narration : sub.narration) || '');
    return {
      id: sub.id,
      subclipId: sub.id,
      sceneId: scene.id,
      room: scene.room,
      narration,
      summary: narration ? narration.trim().slice(0, 500) : '',
      visualPrompt: (overrides.visualPrompt !== undefined ? overrides.visualPrompt : sub.visualPrompt) || '',
      important: scene.important || '',
      negatives: sceneNegatives(scene),
      camera: scene.camera || '',
      duration: wholeSubclipSeconds(sub.duration ?? scene.duration ?? project.script.settings.duration, project.script.settings.duration),
      start: scene.start,
      end: scene.end,
      timestamp: scene.timestamp,
      role: scene.role,
      direction: scene.direction,
      photoIndex: indexes[0] ?? null,
      photoIndexes: indexes,
      startPhotoIndex: sub.startPhotoIndex,
      endPhotoIndex: sub.endPhotoIndex,
      startReference: refs.start,
      endReference: refs.end,
      labels: indexes.map((i) => propertyPhotoLabel(i)),
      categories: sceneCategories(indexes),
      references: indexes.map((i) => propertyPhotoTitle(i)),
      presenter: subclipIsPresenter(scene, sub),
      model: scene.model || '',
      ...overrides,
    };
  }

  // Approved plan for EVERY scene with nested anchor-paired sub-clips. The
  // server expands this into one flat row per sub-clip (START/END anchors,
  // 5–8s duration, categories, references, details) so the writer receives
  // exactly one clip per anchor pair, in walkthrough order.
  function fullScenePlanForScript() {
    const list = scenes();
    const settings = project.script.settings || {};
    return list.map((scene, index) => {
      const subs = sceneSubclips(scene);
      const approved = sceneRoomIndexes(scene);
      const sceneDuration = wholeSubclipSeconds(subs[0]?.duration ?? scene.duration ?? settings.duration, settings.duration);
      return {
        id: scene.id,
        room: scene.room,
        photoIndex: approved[0] ?? scene.photoIndex ?? null,
        photoIndexes: approved,
        labels: approved.map((i) => propertyPhotoLabel(i)),
        categories: sceneCategories(approved),
        references: approved.map((i) => propertyPhotoTitle(i)),
        important: scene.important || '',
        negatives: sceneNegatives(scene),
        camera: scene.camera || '',
        presenter: sceneIsPresenter(scene),
        duration: sceneDuration,
        start: scene.start,
        end: scene.end,
        timestamp: scene.timestamp,
        role: scene.role,
        direction: scene.direction,
        position: index + 1,
        total: list.length,
        clipLabel: clipPositionLabel(index, list.length),
        isStart: index === 0,
        isEnd: index === list.length - 1,
        subclips: subs.map((sub) => {
          const indexes = attachedSubclipIndexes(scene, sub);
          const refs = subclipAnchorRefs(scene, sub);
          return {
            id: sub.id,
            subclipId: sub.id,
            startPhotoIndex: sub.startPhotoIndex,
            endPhotoIndex: sub.endPhotoIndex,
            startReference: refs.start,
            endReference: refs.end,
            duration: wholeSubclipSeconds(sub.duration ?? sceneDuration, settings.duration),
            narration: sub.narration || '',
            visualPrompt: sub.visualPrompt || '',
            presenter: subclipIsPresenter(scene, sub),
            important: scene.important || '',
            negatives: sceneNegatives(scene),
            camera: scene.camera || '',
            photoIndexes: indexes,
            labels: indexes.map((i) => propertyPhotoLabel(i)),
            categories: sceneCategories(indexes),
            references: indexes.map((i) => propertyPhotoTitle(i)),
          };
        }),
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

  // Active multi-property/multi-presenter system instruction: the built-in
  // default or the saved custom override. Mandatory guardrails are always
  // appended by the server, whichever mode is active.
  function systemInstructionInfo() {
    const settings = project.script.settings || {};
    const builtin = config?.models?.script?.systemInstruction?.default || DEFAULT_SYSTEM_INSTRUCTION_FALLBACK;
    const guardrails = config?.models?.script?.systemInstruction?.guardrails || MANDATORY_GUARDRAILS_FALLBACK;
    const prompts = Array.isArray(settings.systemPrompts) ? settings.systemPrompts : [];
    const selectedPrompt = prompts.find((item) => item && item.id === settings.systemPromptId) || null;
    const custom = String(settings.systemInstructionCustom || selectedPrompt?.prompt || '').trim();
    const mode = settings.systemInstructionMode === 'custom' ? 'custom' : 'default';
    const usingCustom = mode === 'custom' && Boolean(custom);
    return {
      mode,
      builtin,
      guardrails,
      custom,
      usingCustom,
      promptName: usingCustom ? String(selectedPrompt?.name || 'Custom prompt') : 'Built-in default',
      selectedPromptId: usingCustom && selectedPrompt ? selectedPrompt.id : '',
      active: usingCustom ? custom : builtin,
      limits: config?.models?.script?.subclips || {
        minSeconds: SUB_CLIP_MIN_SECONDS,
        maxSeconds: SUB_CLIP_MAX_SECONDS,
        defaultSeconds: SUB_CLIP_DEFAULT_SECONDS,
      },
    };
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
  // tail to settle afterwards. Sub-clips lock the TOTAL rendered clip to 5–8
  // whole seconds; the presenter lead/tail live INSIDE that window and the
  // narration fills the remaining speech seconds. This matches the server's
  // subclipSpeechSeconds() budget exactly.
  function walkTiming(scene, sub = null) {
    if (sub) {
      const settings = project.script.settings || {};
      const clip = wholeSubclipSeconds(sub.duration ?? scene?.duration ?? settings.duration, settings.duration || SUB_CLIP_DEFAULT_SECONDS);
      if (!subclipIsPresenter(scene, sub)) {
        return { speech: clip, clip, lead: 0, tail: 0, presenter: false };
      }
      const requestedLead = clamp(settings.walkLead ?? 1, 0, 5);
      const requestedTail = clamp(settings.walkTail ?? 0.6, 0, 5);
      const maxPad = Math.max(0, clip - 2);
      const appliedLead = Math.min(requestedLead, maxPad);
      const appliedTail = Math.min(requestedTail, Math.max(0, maxPad - appliedLead));
      const speech = roundOne(Math.max(2, clip - appliedLead - appliedTail));
      return {
        speech,
        clip,
        lead: roundOne(appliedLead),
        tail: roundOne(appliedTail),
        presenter: true,
      };
    }
    // Legacy scene-level timing (used only if a caller has no sub-clip).
    const beatLength = scene && Number.isFinite(Number(scene.start)) && Number.isFinite(Number(scene.end))
      ? Math.max(0, Number(scene.end) - Number(scene.start))
      : 0;
    const speech = roundOne(clamp(
      beatLength > 0
        ? beatLength
        : Number(project.audio?.[scene?.id]?.duration) || Number(scene?.duration) || Number(project.script.settings.duration) || 5,
      4,
      30
    ));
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

  function clipDurationFor(scene, sub = null) {
    if (sub) return walkTiming(scene, sub).clip;
    const first = sceneSubclips(scene)[0];
    if (first) return walkTiming(scene, first).clip;
    return walkTiming(scene).clip;
  }

  function subclipWordBadge(scene, sub) {
    const text = String(sub?.narration || '');
    const words = wordCount(text);
    const seconds = estimateSeconds(text);
    const presenter = subclipIsPresenter(scene, sub);
    const timing = walkTiming(scene, sub);
    const over = seconds > timing.speech + 1.5;
    const parts = [
      `${words} words`,
      `~${seconds}s speech`,
      `${timing.speech}s narration window`,
      presenter
        ? `${timing.clip}s clip (${timing.lead}s walk-in + ${timing.tail}s tail)`
        : `${timing.clip}s clip`,
    ];
    if (over) parts.push(`too long for ${timing.speech}s`);
    return { text: parts.join(' · '), over };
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

  // Build the full prompt handed to the video agent for ONE anchor-paired
  // sub-clip. It names only the exact anchors attached to that sub-clip's
  // renderer payload (plus the presenter portrait when on camera), locks one
  // stabilized motion between START and END, preserves presenter integrity and
  // carries the timing, continuity and negative guardrails.
  function videoPromptFor(scene, sub = null) {
    if (!scene) return '';
    if (sub) {
      const presenter = subclipIsPresenter(scene, sub);
      const roomIndexes = attachedSubclipIndexes(scene, sub);
      const allowedNumbers = roomIndexes.map((i) => Number(i) + 1);
      const refs = subclipAnchorRefs(scene, sub);
      const startTitle = refs.start || 'the START anchor';
      const endTitle = refs.end || 'the END anchor';
      const categories = sceneCategories(roomIndexes);
      const important = stripForeignImageClauses(String(scene.important || '').trim(), allowedNumbers);
      const visualDirection = stripForeignImageClauses(
        stripImportantVisibleDetails(stripReferenceAppendices(sub.visualPrompt)),
        allowedNumbers,
      );
      const camera = stripForeignImageClauses(String(scene.camera || '').trim(), allowedNumbers);
      const negatives = sceneNegatives(scene);
      const agent = presenter ? currentAgent() : null;
      const presenterName = String(agent?.name || 'the presenter').trim();
      const timing = walkTiming(scene, sub);
      const entries = allSubclips();
      const entry = entries.find((item) => item.id === sub.id) || {
        flatIndex: 0,
        flatTotal: Math.max(1, entries.length),
        subIndex: 0,
        subTotal: 1,
        sceneIndex: Math.max(0, scenes().findIndex((item) => item.id === scene.id)),
        sceneTotal: Math.max(1, scenes().length),
      };
      const prevEntry = entry.flatIndex > 0 ? entries[entry.flatIndex - 1] : null;
      const nextEntry = entry.flatIndex < entries.length - 1 ? entries[entry.flatIndex + 1] : null;
      const presenterHasPortrait = presenter && Boolean(agent?.image);
      const anchorSlots = roomIndexes.map((idx, k) => ({
        idx,
        slot: k + (presenterHasPortrait ? 2 : 1),
        title: propertyPhotoTitle(idx),
      }));
      const slotFor = (idx) => anchorSlots.find((item) => item.idx === anchorIndex(idx))?.slot;
      const startSlot = slotFor(sub.startPhotoIndex);
      const endSlot = slotFor(sub.endPhotoIndex);
      const startAnchor = anchorIndex(sub.startPhotoIndex);
      const endAnchor = anchorIndex(sub.endPhotoIndex);
      const singleAnchor = startAnchor != null && startAnchor === endAnchor;
      const referenceLine = presenter
        ? `Reference photos in order: 1 — ${presenterName} presenter portrait (identity + outfit reference; preserve their face, hair, build and fitted suit/outfit exactly); ${anchorSlots.length ? anchorSlots.map((item) => `${item.slot} — ${item.title}`).join('; ') : 'no room anchors supplied'}. Use the room photos only for the real architecture, furniture, finishes and view.`
        : anchorSlots.length
          ? `Attached reference images in order — use exactly these individually: ${anchorSlots.map((item) => `${item.slot} — ${item.title}`).join('; ')}.`
          : '';
      const anchorLine = `Anchor pair: START IMAGE — ${startTitle}${startSlot ? ` (reference ${startSlot})` : ''}; END IMAGE — ${endTitle}${endSlot ? ` (reference ${endSlot})` : ''}.${singleAnchor ? ' Single-image hold clip: stay on this anchor and only move within its visible geometry.' : ' Begin exactly on the START IMAGE and finish exactly on the END IMAGE.'}`;
      const subject = presenter
        ? `Subject: ${presenterName} is on camera for the whole ${timing.clip}s sub-clip, moving naturally between the anchors while speaking directly to camera with precise lip-sync to the supplied narration. Preserve their exact face, hair, build and fitted suit/outfit from the presenter portrait in every sub-clip — no morphing, facial jitter or wardrobe drift.`
        : `Subject: the ${scene.room || 'room'} itself, empty of people, with only the elements visible in the START and END anchor images.`;
      const cameraDirection = `Camera direction: use ONE stabilized motion only — a slow forward glide or gentle pan — that tracks directly from the START IMAGE's geometry into the END IMAGE's perspective${presenter ? `, keeping ${presenterName} framed naturally` : ''}. No cuts, no orbit, no whip pan, no reversal and no retracing steps.`;
      const spatialLock = 'Spatial lock: geometry, architecture, furniture, finishes and lighting must align strictly with the START and END anchor images; do not introduce, move or stage any element not visible in the anchors, and never warp the room.';
      const continuity = [
        prevEntry
          ? `Continue seamlessly from the previous sub-clip (${prevEntry.scene.room || 'previous space'} → ${scene.room || 'this space'}) along the same linear forward path.`
          : 'Open the tour at this space on the START anchor.',
        nextEntry
          ? `Hand off forward toward the next sub-clip (${nextEntry.scene.room || 'next space'}) without reversing or retracing steps.`
          : 'Close the tour on the END anchor without reversing or retracing steps.',
      ].join(' ');
      const timingLine = `Sub-clip timing: ${timing.clip}s total (sub-clip ${entry.flatIndex + 1} of ${entry.flatTotal}, scene ${entry.sceneIndex + 1} of ${entry.sceneTotal}).${presenter ? ` Narration starts after a ${timing.lead}s silent lead, runs about ${timing.speech}s and closes precisely as the camera finishes the transition into the END IMAGE, followed by a ${timing.tail}s tail.` : ` Narration runs about ${timing.speech}s and closes precisely as the camera finishes the transition into the END IMAGE.`}`;
      const activeStyle = project.script.settings.videoStyle || '';
      const sceneIndex = scenes().findIndex((item) => item.id === scene.id);
      const beat = timestampedBeat(scene, sceneIndex, activeStyle);
      const timestampedLine = scene.timestamp && beat
        ? `Timestamped segment ${beat.timestamp}: keep the camera path, visual action and voiceover in sync for this window${beat.direction ? `: ${beat.direction}` : ''}.`
        : '';
      return [
        `Cinematic real-estate sub-clip of the ${scene.room || 'space'} — sub-clip ${entry.flatIndex + 1} of ${entry.flatTotal} (scene ${entry.sceneIndex + 1} of ${entry.sceneTotal}).`,
        referenceLine,
        anchorLine,
        categories.length ? `Attached reference categories that must appear: ${categories.join(', ')}.` : '',
        important ? `Important details that must be visible: ${important}.` : '',
        subject,
        presenter ? `Presenter integrity: keep ${presenterName}'s exact appearance and fitted suit/outfit identical across every sub-clip; no morphing or facial jitter.` : '',
        visualDirection ? `Visual direction: ${visualDirection}` : '',
        camera ? `Requested camera move: ${camera}.` : '',
        cameraDirection,
        spatialLock,
        timingLine,
        timestampedLine,
        continuity,
        stageInstruction('generate') ? `Director instructions for this stage: ${stageInstruction('generate')}.` : '',
        `Negative prompt — never include: ${negatives}.`,
      ].filter(Boolean).join(' ');
    }

    // Legacy scene-only prompt (kept for older callers/tests).
    const presenter = sceneIsPresenter(scene);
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
    const activeStyle = project.script.settings.videoStyle || '';
    const beat = timestampedBeat(scene, index, activeStyle);
    const timestampedLine = scene.timestamp && beat
      ? `Timestamped segment ${beat.timestamp} (${beat.start}s–${beat.end}s) of the 30-second director cut. Keep the camera path, visual action and voiceover in sync for this window${beat.direction ? `: ${beat.direction}` : ''}.`
      : '';
    const referenceLine = presenter
      ? `Reference photos in order: 1 — ${presenterName} presenter portrait (identity reference; preserve their face, hair, build and outfit exactly); ${images.length ? images.map((label, i) => `${i + 2} — ${label}`).join('; ') : 'no room photo supplied'}. Use the room photos only for the real architecture, furniture, finishes and view.`
      : images.length
        ? `Attached reference images — use exactly these individually: ${images.join('; ')}.`
        : '';
    const subject = presenter
      ? `Subject: ${presenterName} is on camera for the whole clip, walking naturally through the ${scene.room || 'space'} at an unhurried real-estate-host pace.`
      : `Subject: the ${scene.room || 'room'} itself, empty of people, with every attached detail visible.`;
    const cameraDirection = presenter
      ? `Camera direction: one continuous eye-level gimbal follow shot. No cuts, no orbit, no whip pan, no second person and no visible crew.`
      : `Camera direction: one continuous eye-level gimbal walkthrough. No cuts, no orbit and no whip pan.`;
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

  function refreshVideoPrompt(scene, sub = null) {
    if (!scene) return;
    if (sub) {
      root.querySelectorAll(`[data-video-prompt="${sub.id}"]`).forEach((el) => {
        el.value = videoPromptFor(scene, sub);
      });
      return;
    }
    sceneSubclips(scene).forEach((item) => {
      root.querySelectorAll(`[data-video-prompt="${item.id}"]`).forEach((el) => {
        el.value = videoPromptFor(scene, item);
      });
    });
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
      refreshScenePlanAfterOrderChange();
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
      const hasActive = allSubclips().some((e) => ACTIVE_STATUSES.includes(project.clips[e.id]?.status));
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
      return allSubclips().filter((e) => ACTIVE_STATUSES.includes(project.clips[e.id]?.status));
    },

    needsJob(entry) {
      // Only sub-clips with no job at all are auto-submitted. Failed or
      // canceled clips stay put until the user explicitly retries them.
      return !project.clips[entry.id];
    },

    async tick() {
      if (this.busy || state.stopped) return;
      this.busy = true;
      try {
        const active = this.activeClips();
        let completedNow = false;
        await Promise.all(
          active.map(async (entry) => {
            const clip = project.clips[entry.id];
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
        // Display the sub-clip the moment it is generated, before the next
        // one starts rendering.
        if (completedNow) refreshGenerationUI();

        // Fill free slots when the user has started / resumed the queue.
        // SEQUENTIAL: exactly one sub-clip renders at a time, one after the
        // other — the next sub-clip is submitted only once the previous one
        // has finished (completed or failed).
        if (project.autoRun && !project.paused) {
          const limit = 1;
          let slots = limit - this.activeClips().length;
          const queue = allSubclips().filter((e) => this.needsJob(e));
          while (slots > 0 && queue.length) {
            const entry = queue.shift();
            slots -= 1;
            await this.submit(entry);
          }
        }

        await save();

        const entries = allSubclips();
        const stillActive = this.activeClips().length;
        const pending = entries.filter((e) => this.needsJob(e)).length;
        if (!stillActive && (!project.autoRun || project.paused || pending === 0)) {
          this.stop();
          const completed = entries.length && entries.every((e) => project.clips[e.id]?.status === 'completed');
          if (project.autoRun) {
            project.autoRun = false;
            project.status = completed ? 'completed' : 'ready';
            if (completed) project.completedAt = new Date().toISOString();
            await save();
            if (!state.startedToast) {
              state.startedToast = true;
              if (completed) toast('All sub-clips generated — your tour is ready to export.', 'ok', 6000);
              else toast('Generation stopped with some sub-clips unfinished. Retry the failed sub-clips.', 'err', 7000);
            }
          }
        }

        if (project.autoRun && !this.timer && !project.paused) this.ensureTimer();
        refreshGenerationUI();
      } finally {
        this.busy = false;
      }
    },

    async submit(entry) {
      if (!entry?.scene || !entry?.sub) return;
      const { scene, sub } = entry;
      const presenter = subclipIsPresenter(scene);
      const audio = project.audio[sub.id];
      const anchors = attachedSubclipIndexes(scene, sub);
      // B-roll pairs with two distinct anchors also go through reference mode
      // so both START and END reach the provider; single-image b-roll stays
      // image-to-video. Presenter sub-clips always use reference mode.
      const mode = presenter || anchors.length >= 2 ? 'reference' : 'image';
      project.clips[sub.id] = {
        status: 'submitting',
        mode,
        subclip: true,
        mock: Boolean(config?.mockMode),
        videoUrl: null,
        error: null,
        updatedAt: new Date().toISOString(),
      };
      refreshGenerationUI();

      try {
        if (presenter && !audio?.url) {
          throw new Error('No narration audio recorded for this presenter sub-clip.');
        }
        const image = await imageForSubclip(scene, sub);
        const references = await referenceImagesForSubclip(scene, sub);
        const timing = walkTiming(scene, sub);
        const { job } = await api.video({
          mode,
          image,
          images: references.length ? references : [image],
          audio: presenter ? audio?.url : undefined,
          lead: presenter ? timing.lead : undefined,
          tail: presenter ? timing.tail : undefined,
          prompt: videoPromptFor(scene, sub),
          duration: timing.clip,
          resolution: project.script.settings.resolution,
          aspectRatio: project.script.settings.aspectRatio,
          subclip: true,
          presenter,
        });
        project.clips[sub.id] = {
          jobId: job.id,
          status: job.status || 'queued',
          mode: job.mode || mode,
          subclip: true,
          mock: Boolean(job.mock),
          posterUrl: job.posterUrl || null,
          videoUrl: null,
          error: null,
          updatedAt: new Date().toISOString(),
        };
      } catch (err) {
        project.clips[sub.id] = {
          mode,
          subclip: true,
          status: 'failed',
          error: err.message,
          mock: Boolean(config?.mockMode),
          updatedAt: new Date().toISOString(),
        };
      }
      await save();
      refreshGenerationUI();
    },

    // Render one sub-clip without touching the rest of the queue. Used by
    // the per-card Generate button so a single sub-clip can be re-rendered
    // cheaply without regenerating the whole scene.
    async submitOne(entryId) {
      const entry = findClipEntry(entryId);
      if (!entry) return false;
      // Sequential: a single-clip render waits its turn behind any clip
      // currently generating instead of running in parallel with it.
      while (!state.stopped && this.activeClips().length) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
      if (state.stopped) return false;
      const current = findClipEntry(entryId) || entry;
      delete project.clips[current.id];
      project.paused = false;
      project.autoRun = false;
      state.startedToast = false;
      await save();
      await this.submit(current);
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
  async function startRecording(entryId) {
    if (state.recorder) return;
    const entry = findClipEntry(entryId);
    if (!entry) return;
    const id = entry.id;

    const recorder = new VoiceRecorder({
      onLevel: (rms) => {
        const meter = root.querySelector(`[data-level="${id}"]`);
        if (meter) meter.style.width = `${Math.min(100, Math.round(rms * 900))}%`;
      },
    });
    if (!recorder.supported) {
      const mic = microphoneStatus();
      const input = root.querySelector('[data-audio-input]');
      if (input) {
        input.dataset.scene = id;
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
    state.recScene = id;
    paintStepBodyOnly();

    clearInterval(state.recTimer);
    state.recTimer = setInterval(async () => {
      const timerEl = root.querySelector(`[data-rec-timer="${id}"]`);
      if (timerEl) timerEl.textContent = `${recorder.elapsed().toFixed(1)}s`;
      if (recorder.elapsed() >= 30) await stopRecording();
    }, 100);
  }

  async function stopRecording() {
    const recorder = state.recorder;
    const id = state.recScene;
    if (!recorder || !id) return;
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
    await storeAudio(id, result.blob, `narration-${id.slice(0, 6)}.wav`, result.duration, 'recording');
  }

  // Narration audio is keyed per sub-clip. A sub-clip's TOTAL rendered length
  // stays locked to 5–8 whole seconds; if the narration needs a longer window
  // we grow the sub-clip duration up to 8s, and warn when it cannot fit.
  function fitSubclipDurationToNarration(entry, duration) {
    const { scene, sub } = entry;
    const presenter = subclipIsPresenter(scene);
    const settings = project.script.settings || {};
    const lead = presenter ? clamp(settings.walkLead ?? 1, 0, 5) : 0;
    const tail = presenter ? clamp(settings.walkTail ?? 0.6, 0, 5) : 0;
    const maxSpeech = Math.max(2, SUB_CLIP_MAX_SECONDS - lead - tail);
    const needed = Math.ceil(Math.round((Number(duration) + lead + tail) * 100) / 100);
    sub.duration = wholeSubclipSeconds(Math.max(Number(sub.duration) || 0, needed, SUB_CLIP_MIN_SECONDS), sub.duration);
    if (sub.duration === SUB_CLIP_MIN_SECONDS && needed < SUB_CLIP_MIN_SECONDS) sub.duration = SUB_CLIP_MIN_SECONDS;
    scene.duration = wholeSubclipSeconds(sub.duration, project.script.settings.duration);
    return { overflow: Number(duration) > maxSpeech + 0.05, maxSpeech: roundOne(maxSpeech) };
  }

  async function storeAudio(entryId, blob, name, duration, source) {
    const entry = findClipEntry(entryId);
    if (!entry) return;
    if (!Number.isFinite(duration) || duration < 2) {
      toast('Narration is too short — record or upload at least 2 seconds of audio.', 'err', 6000);
      paintStepBodyOnly();
      return;
    }
    const file = new File([blob], name, { type: blob.type || 'audio/wav' });
    try {
      const { media } = await api.uploadMedia(file);
      project.audio[entry.id] = {
        mediaId: media.id,
        url: media.url,
        name,
        duration: Math.round((duration || 0) * 10) / 10,
        source,
        createdAt: new Date().toISOString(),
      };
      const fit = fitSubclipDurationToNarration(entry, duration);
      syncSceneNarration(entry.scene);
      await save();
      if (fit.overflow) {
        toast(`Narration saved (${fmtDuration(duration)}), but a sub-clip is capped at 8s (about ${fit.maxSpeech}s of speech). Shorten the narration or reduce walk-in/tail so the full line fits.`, 'warn', 9000);
      } else {
        toast(`Narration saved (${fmtDuration(duration)})`, 'ok');
      }
      paintStepBodyOnly();
    } catch (err) {
      toast(`Audio upload failed: ${err.message}`, 'err', 7000);
      paintStepBodyOnly();
    }
  }

  // ── AI voiceover (ElevenLabs) ───────────────────────────────────────
  async function applyServerAudio(entry, media, duration, source) {
    if (!entry) return;
    project.audio[entry.id] = {
      mediaId: media.id,
      url: media.url,
      name: media.name || `voice-${entry.id.slice(0, 6)}.wav`,
      duration: Math.round((duration || 0) * 10) / 10,
      source,
      createdAt: new Date().toISOString(),
    };
    const fit = fitSubclipDurationToNarration(entry, duration);
    if (fit.overflow) {
      toast(`AI voice is ${fmtDuration(duration)}, but a sub-clip is capped at 8s (about ${fit.maxSpeech}s of speech). Shorten the narration to keep the whole line.`, 'warn', 8000);
    }
    await save();
  }

  async function synthesizeScene(entryId, { quiet = false } = {}) {
    const entry = findClipEntry(entryId);
    if (!entry || state.tts.has(entry.id)) return false;
    const text = String(entry.sub.narration || '').replace(/\s+/g, ' ').trim();
    if (!text) {
      if (!quiet) toast('Add narration text to this sub-clip first.', 'err');
      return false;
    }

    state.tts.add(entry.id);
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
      await applyServerAudio(entry, result.media, result.duration, source);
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
      state.tts.delete(entry.id);
      paintStepBodyOnly();
    }
  }

  async function synthesizeAll() {
    const entries = allSubclips();
    const list = entries.filter((e) => String(e.sub.narration || '').trim());
    if (!list.length) return toast('No narration text to synthesize yet.', 'err');
    const targets = list.filter((e) => !project.audio[e.id]?.url);
    if (!targets.length) {
      return toast('Every sub-clip already has narration. Use “AI voice from script” on a sub-clip to replace it.', 'info', 6000);
    }
    const live = Boolean(config?.models?.voice?.configured) && !config?.models?.voice?.mockMode;
    const voice = voiceProviderInfo();

    const ok = await confirmDialog({
      title: live ? `Generate ${targets.length} AI voice clip${targets.length === 1 ? '' : 's'}?` : 'Generate mock voice tracks?',
      message: live
        ? `ElevenLabs will synthesize ${targets.length} sub-clip${targets.length === 1 ? '' : 's'} using ${voice.label} (${voice.modeLabel} mode). Each clip is billed by ElevenLabs.`
        : 'No ElevenLabs key is configured, so silent placeholder tracks will be created. Add a key in the admin console for real narration.',
      confirmLabel: live ? 'Generate voice' : 'Create placeholders',
    });
    if (!ok) return;

    let done = 0;
    for (const entry of targets) {
      if (state.stopped) break;
      if (await synthesizeScene(entry.id, { quiet: true })) done += 1;
    }
    paintStepBodyOnly();
    toast(`AI voice ready for ${done} of ${targets.length} sub-clip${targets.length === 1 ? '' : 's'}`, done ? 'ok' : 'err', 5000);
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

  // Apply a script model result to exactly one sub-clip (and its scene-wide
  // metadata), preserving the explicit start/end anchors and the 5–8s lock.
  function applyGeneratedToSubclip(entry, generated) {
    if (!entry || !generated) return;
    const { scene, sub } = entry;
    scene.room = generated.room || scene.room || '';
    if (String(generated.narration || '').trim()) sub.narration = String(generated.narration).trim();
    if (String(generated.visualPrompt || '').trim()) sub.visualPrompt = String(generated.visualPrompt).trim();
    if (Number.isFinite(Number(generated.duration)) && Number(generated.duration) > 0) {
      sub.duration = wholeSubclipSeconds(generated.duration, sub.duration);
    }
    scene.important = generated.important || scene.important || '';
    scene.negatives = generated.negatives || sceneNegatives(scene);
    scene.camera = generated.camera || scene.camera;
    if (generated.timestamp || scene.timestamp) {
      scene.timestamp = generated.timestamp || scene.timestamp;
      scene.start = Number.isFinite(Number(generated.start)) ? Number(generated.start) : scene.start;
      scene.end = Number.isFinite(Number(generated.end)) ? Number(generated.end) : scene.end;
      scene.role = generated.role || scene.role || '';
      scene.direction = generated.direction || scene.direction || '';
    }
    scene.model = generated.model || scene.model || project.script.settings.scriptModel || config?.models?.script?.model || '';
    syncSceneNarration(scene);
    const first = sceneSubclips(scene)[0];
    scene.duration = wholeSubclipSeconds(first?.duration ?? sub.duration ?? scene.duration, project.script.settings.duration);
  }

  // Regenerate ONE anchor-paired sub-clip without touching the rest of the
  // scene or tour. The old script for this sub-clip alone is auto-deleted on
  // click; approved anchors, categories, details and negatives are preserved.
  async function regenerateSubclip(subclipId) {
    const initial = findClipEntry(subclipId);
    const property = currentProperty();
    if (!initial || !property) return;
    if (state.generatingScript) return toast('Script generation is already running — wait for it to finish first.', 'info', 6000);
    if (!activeCustomGuide()) return toast('Create or select a custom video style first — generation runs exclusively on your configured custom style.', 'err');
    const settings = project.script.settings;
    const agent = currentAgent();
    const subId = initial.id;
    const disableButtons = () => {
      root.querySelectorAll(`[data-regenerate-subclip="${subId}"]`).forEach((b) => {
        b.disabled = true;
        b.innerHTML = '<span class="spinner"></span> Regenerating…';
      });
    };
    disableButtons();
    let failureSnapshot = null;
    try {
      const plan = (property.photos || []).map((image, index) => ({
        index,
        image,
        category: project.imageAnalysis?.images?.[index]?.category || propertyPhotoLabel(index),
        label: project.imageAnalysis?.images?.[index]?.label || propertyPhotoLabel(index),
      }));
      const flatEntries = allSubclips();
      const target = flatEntries.find((e) => e.id === subId) || initial;
      const { scene, sub } = target;
      // Keep the old script in memory only so a failed regeneration (provider
      // outage, rate limit) does not destroy the sub-clip's existing words.
      failureSnapshot = {
        narration: sub.narration,
        visualPrompt: sub.visualPrompt,
        duration: sub.duration,
        clip: project.clips[sub.id]
          ? { stale: project.clips[sub.id].stale, updatedAt: project.clips[sub.id].updatedAt }
          : null,
        sceneState: {
          room: scene.room,
          important: scene.important,
          negatives: scene.negatives,
          camera: scene.camera,
          timestamp: scene.timestamp,
          start: scene.start,
          end: scene.end,
          role: scene.role,
          direction: scene.direction,
          model: scene.model,
          narration: scene.narration,
          visualPrompt: scene.visualPrompt,
          duration: scene.duration,
        },
      };
      const duration = wholeSubclipSeconds(sub.duration ?? scene.duration ?? settings.duration, settings.duration);
      const timing = walkTiming(scene, sub);
      const before = flatEntries.slice(0, target.flatIndex);
      const pastScenes = before.map((e) => subclipContext(e.scene, e.sub));
      const pastSummary = pastScenes
        .map((item, i) => [
          `Clip ${i + 1} — ${item.room || 'previous space'}`,
          item.startReference || item.endReference ? `anchors: ${item.startReference || '?'} → ${item.endReference || '?'}` : '',
          item.summary || item.narration || '',
        ].filter(Boolean).join(' — '))
        .filter(Boolean)
        .join('\n');
      const previous = pastScenes.length ? pastScenes[pastScenes.length - 1] : null;
      const nextEntry = flatEntries[target.flatIndex + 1] || null;
      const next = nextEntry
        ? {
            room: nextEntry.scene.room,
            categories: sceneCategories(attachedSubclipIndexes(nextEntry.scene, nextEntry.sub)),
            narration: '',
          }
        : null;
      // Full nested plan for every scene, with anchor pairs expanded by the
      // server; built BEFORE clearing so other clips keep their context.
      const scenePlanAll = fullScenePlanForScript();

      // AUTO-DELETE only THIS sub-clip's old script before asking the writer
      // for a fresh line so stale wording can never leak into the new prompt.
      sub.narration = '';
      sub.visualPrompt = '';
      syncSceneNarration(scene);
      if (project.clips[sub.id]) {
        project.clips[sub.id].stale = true;
        project.clips[sub.id].updatedAt = new Date().toISOString();
      }
      await save();
      root.querySelectorAll(`[data-sub-field="narration"][data-sub-id="${sub.id}"]`).forEach((el) => { el.value = ''; });
      root.querySelectorAll(`[data-sub-field="visualPrompt"][data-sub-id="${sub.id}"]`).forEach((el) => { el.value = ''; });
      disableButtons();

      const indexes = attachedSubclipIndexes(scene, sub);
      const refs = subclipAnchorRefs(scene, sub);
      const targetPlan = scenePlanAll[target.sceneIndex]?.subclips?.find((row) => row.id === sub.id) || {};
      const focus = {
        id: sub.id,
        subclipId: sub.id,
        sceneId: scene.id,
        room: scene.room,
        narration: '',
        oldScriptDeleted: true,
        visualPrompt: '',
        important: scene.important || '',
        negatives: sceneNegatives(scene),
        camera: scene.camera || '',
        photoIndex: indexes[0] ?? null,
        photoIndexes: indexes,
        startPhotoIndex: sub.startPhotoIndex,
        endPhotoIndex: sub.endPhotoIndex,
        startReference: refs.start,
        endReference: refs.end,
        labels: targetPlan.labels || indexes.map((i) => propertyPhotoLabel(i)),
        categories: targetPlan.categories || sceneCategories(indexes),
        references: targetPlan.references || indexes.map((i) => propertyPhotoTitle(i)),
        presenter: subclipIsPresenter(scene, sub),
        presenterVisible: presenterVisibilityOn(),
        duration,
        leadSeconds: timing.lead,
        tailSeconds: timing.tail,
        subclipIndex: target.subIndex,
        subclipTotal: target.subTotal,
        sceneIndex: target.sceneIndex,
        sceneTotal: target.sceneTotal,
        position: target.flatIndex + 1,
        total: target.flatTotal,
        clipLabel: clipPositionLabel(target.flatIndex, target.flatTotal),
        isStart: target.flatIndex === 0,
        isEnd: target.flatIndex === target.flatTotal - 1,
        pastScenes,
        pastSummary,
        previous,
        next,
        stateContinuity: previous
          ? {
              fromPosition: target.flatIndex,
              room: previous.room,
              lastLine: String(previous.narration || '').slice(-300),
              finalCamera: previous.camera || previous.visualPrompt || '',
            }
          : null,
        timestamp: scene.timestamp,
        start: scene.start,
        end: scene.end,
        role: scene.role,
        direction: scene.direction,
      };
      const result = await api.script({
        property: propertyForApi(property),
        agent: agent || undefined,
        options: {
          sceneCount: 1,
          imagesPerScene: settings.imagesPerScene ?? undefined,
          totalDuration: settings.totalDuration ?? undefined,
          duration,
          walkLead: settings.walkLead,
          walkTail: settings.walkTail,
          language: settings.language,
          tone: settings.tone,
          style: settings.videoStyle || '',
          styleGuide: activeCustomGuide() || undefined,
          presenterVisible: presenterVisibilityOn(),
          instructionCustom: settings.instructionCustom || '',
          systemInstructionMode: settings.systemInstructionMode === 'custom' ? 'custom' : 'default',
          systemInstructionCustom: settings.systemInstructionCustom || '',
          stageNotes: scriptStageNotes(),
          model: scene.model || settings.scriptModel || config?.models?.script?.model || undefined,
          imagePlan: plan,
          scenePlan: scenePlanAll,
          pastScenes,
          pastSummary,
          focus,
        },
      });
      const nextScene = (result.scenes || [])[0];
      if (!nextScene) throw new Error('No sub-clip returned by the script model');
      applyGeneratedToSubclip(target, nextScene);
      await save();
      paint();
      const fallbackNote = result.modelFallback && result.model ? ` (using ${result.model})` : '';
      toast(`Sub-clip regenerated${fallbackNote}.`, 'ok');
    } catch (err) {
      if (failureSnapshot) {
        const target = findClipEntry(subId) || initial;
        if (target) {
          const { scene, sub } = target;
          sub.narration = failureSnapshot.narration;
          sub.visualPrompt = failureSnapshot.visualPrompt;
          sub.duration = failureSnapshot.duration;
          Object.assign(scene, failureSnapshot.sceneState);
          syncSceneNarration(scene);
          const clip = project.clips[sub.id];
          if (clip && failureSnapshot.clip) {
            clip.stale = failureSnapshot.clip.stale;
            clip.updatedAt = failureSnapshot.clip.updatedAt;
          }
          try {
            await save();
          } catch {
            /* keep the restored script visible even if the save retry fails */
          }
        }
      }
      toast(`Could not regenerate sub-clip: ${err.message}`, 'err', 7000);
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
    state.writingSubclip = null;
    state.scriptStatus = 'Preparing the approved sub-clip plan…';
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

      total = allSubclips().length;
      if (!total) throw new Error('Create the scene plan first, then generate the script.');
      state.scriptStatus = 'Queuing every sub-clip for regeneration…';
      paintStepBodyOnly();
      setProgress(state.scriptStatus);

      // Auto-delete the old script before regenerating everything: clear every
      // sub-clip's narration/visual direction (approved anchors, categories,
      // details and negatives stay) so stale wording cannot be reused.
      scenes().forEach((scene) => {
        sceneSubclips(scene).forEach((sub) => {
          sub.narration = '';
          sub.visualPrompt = '';
          if (project.clips[sub.id]) {
            project.clips[sub.id].stale = true;
            project.clips[sub.id].updatedAt = new Date().toISOString();
          }
        });
        syncSceneNarration(scene);
      });
      await save();
      const scenePlan = fullScenePlanForScript();
      state.scriptStatus = `Starting sub-clip 1 of ${total}…`;
      paintStepBodyOnly();
      setProgress(state.scriptStatus);

      // SEQUENTIAL BACKEND PIPELINE (no mock): the server strictly controls
      // the iteration — it writes sub-clip 1, emits its completion event, then
      // starts sub-clip 2 from sub-clip 1's trailing state (final camera
      // vector + last narration line), and so on. Each payload is dynamically
      // filtered to ONLY that sub-clip's anchor pair. Every completed sub-clip
      // is applied, saved and painted immediately as the event lands.
      let tourTitle = '';
      let streamError = null;
      const resolveGeneratedEntry = (generated, positionHint) => {
        if (!generated) return null;
        if (generated.subclipId) {
          const hit = findSubclipEntry(generated.subclipId);
          if (hit) return hit;
        }
        if (generated.id) {
          const hit = findSubclipEntry(generated.id);
          if (hit) return hit;
        }
        const pos = Number(positionHint);
        if (Number.isInteger(pos) && pos >= 1) {
          const byPos = allSubclips()[pos - 1];
          if (byPos) return byPos;
        }
        if (generated.sceneId) {
          const scene = scenes().find((item) => item.id === generated.sceneId);
          const first = scene ? sceneSubclips(scene)[0] : null;
          if (first) return findSubclipEntry(first.id);
        }
        return null;
      };
      const applyClip = async (generated, positionHint) => {
        if (!generated || !String(generated.narration || '').trim()) return;
        const entry = resolveGeneratedEntry(generated, positionHint);
        if (!entry) return;
        const position = Number.isInteger(Number(generated.__position))
          ? Number(generated.__position)
          : (Number.isInteger(Number(positionHint)) ? Number(positionHint) : entry.flatIndex + 1);
        applyGeneratedToSubclip(entry, generated);
        written += 1;
        state.scriptStatus = position && position < total
          ? `Sub-clip ${position} complete — writing sub-clip ${position + 1} of ${total}…`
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
          imagesPerScene: settings.imagesPerScene ?? undefined,
          totalDuration: settings.totalDuration ?? undefined,
          duration: settings.duration,
          walkLead: settings.walkLead,
          walkTail: settings.walkTail,
          language: settings.language,
          tone: settings.tone,
          style: settings.videoStyle || '',
          styleGuide: activeCustomGuide() || undefined,
          presenterVisible: presenterVisibilityOn(),
          instructionCustom: settings.instructionCustom || '',
          systemInstructionMode: settings.systemInstructionMode === 'custom' ? 'custom' : 'default',
          systemInstructionCustom: settings.systemInstructionCustom || '',
          stageNotes: scriptStageNotes(),
          model: settings.scriptModel || config?.models?.script?.model || undefined,
          // The full approved plan (scenes with nested anchor pairs) is sent
          // ONCE; the backend filters the image array per sub-clip.
          imagePlan: plan,
          scenePlan,
          sequential: true,
        },
      }, async (event) => {
        if (event.type === 'clip-start') {
          state.writingClip = event.position;
          state.writingSubclip = event.subclipId || null;
          state.scriptStatus = event.message || `Writing clip ${event.position} of ${event.total || total}…`;
          paintStepBodyOnly();
          setProgress(state.scriptStatus);
          return;
        }
        if (event.type === 'clip-complete') {
          state.writingClip = null;
          state.writingSubclip = null;
          const generated = event.scene
            ? {
                ...event.scene,
                subclipId: event.scene.subclipId || event.subclipId || null,
                sceneId: event.scene.sceneId || event.sceneId || event.scene.id || null,
              }
            : null;
          await applyClip(generated, event.position);
          return;
        }
        if (event.type === 'error') {
          streamError = event;
          // Sub-clips the server already completed are still applied.
          if (Array.isArray(event.scenes)) {
            for (const [index, generatedScene] of event.scenes.entries()) {
              const target = resolveGeneratedEntry(generatedScene, index + 1);
              if (target && !String(target.sub.narration || '').trim()) {
                await applyClip({ ...generatedScene, __position: index + 1 }, index + 1);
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
      // Non-streaming transports: apply any sub-clips returned in one payload.
      if (!written && Array.isArray(finalPayload?.scenes)) {
        for (const [index, generatedScene] of finalPayload.scenes.entries()) {
          await applyClip({ ...generatedScene, __position: index + 1 }, index + 1);
        }
      }
      if (written < total) throw new Error(`The script model returned ${written} of ${total} sub-clips.`);

      if (tourTitle && isDefaultTitle(project.title)) project.title = tourTitle;
      project.status = 'ready';
      state.scriptReview = false;
      state.step = 4;
      project.step = 4;
      await save();
      paint();
      toast(`Script ready — ${total} sub-clips written one after another, each continuing the last. Review per scene.`, 'ok');
    } catch (err) {
      await save().catch(() => {});
      paint();
      toast(
        written
          ? `Script generation stopped at sub-clip ${written + 1} of ${total}: ${err.message} The ${written} sub-clip(s) already written were kept — press Generate all script to write the rest.`
          : `Script generation failed at sub-clip 1 of ${total || '?'}: ${err.message}`,
        'err',
        9000,
      );
    } finally {
      state.generatingScript = false;
      state.writingClip = null;
      state.writingSubclip = null;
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

  function categoryGroupsOrdered() {
    const property = currentProperty();
    const photos = property?.photos || [];
    const rows = ensureImageAnalysisRows(photos);
    const groups = new Map();
    photos.forEach((src, index) => {
      const row = rows[index] || {};
      const label = row.label || row.category || propertyPhotoLabel(index) || 'Interior';
      if (!groups.has(label)) groups.set(label, []);
      groups.get(label).push({ index, src, label, row });
    })
    const categoryOrder = project.script.settings.categoryOrder || [];
    const imageOrder = project.script.settings.imageOrder || [];
    const imageRank = new Map();
    imageOrder.forEach((photoIndex, position) => {
      imageRank.set(Number(photoIndex), position);
    })
    const orderMap = new Map();
    categoryOrder.forEach((label, index) => {
      const key = String(label).toLowerCase();
      if (!orderMap.has(key)) orderMap.set(key, index);
    })
    const categoryRank = (label) => {
      const key = String(label).toLowerCase();
      if (orderMap.has(key)) return orderMap.get(key);
      return WALKTHROUGH_RANK.get(key) ?? WALKTHROUGH_ORDER.length;
    }
    return [...groups.entries()]
      .sort((a, b) => categoryRank(a[0]) - categoryRank(b[0]))
      .map(([label, items]) => {
        items.sort((x, y) => {
          const rx = imageRank.has(x.index) ? imageRank.get(x.index) : imageOrder.length + x.index;
          const ry = imageRank.has(y.index) ? imageRank.get(y.index) : imageOrder.length + y.index;
          return rx - ry;
        });
        return [label, items];
      });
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

  // Ordered image indexes for scene allocation: category priority order,
  // then image order inside each category, with any ungrouped photos at the
  // end so every property image is placed exactly once.
  function orderedPhotoIndexes() {
    const photos = currentProperty()?.photos || [];
    const ordered = [];
    const seen = new Set();
    if (photos.length) {
      categoryGroupsOrdered().forEach(([, items]) => {
        items.forEach(({ index }) => {
          if (photos[index] == null || seen.has(index)) return;
          seen.add(index);
          ordered.push(index);
        });
      });
    }
    photos.forEach((_, index) => {
      if (seen.has(index)) return;
      seen.add(index);
      ordered.push(index);
    });
    return ordered;
  }

  function expectedScenePhotoGroups(photos = currentProperty()?.photos || []) {
    const auto = isAutoSceneCount();
    const total = auto
      ? effectiveSceneCount(photos)
      : clamp(Math.round(Number(project.script.settings.sceneCount)), 1, 12);
    return orderedScenePhotoGroups(orderedPhotoIndexes(), total, {
      imagesPerScene: project.script.settings.imagesPerScene,
      autoCount: auto,
    });
  }

  // Re-derive the sequential scene groups when the user reorders categories,
  // images or labels on the Script step. Matching anchor pairs keep their
  // text and rendered clips; new pair boundaries are created cleanly.
  function refreshScenePlanAfterOrderChange() {
    if (state.step !== 4 || !scenes().length) return;
    buildScenePlan({
      count: project.script.settings.sceneCount,
      duration: project.script.settings.duration,
      preserveText: true,
    });
    state.scriptReview = false;
  }

  function buildScenePlan({ count, duration, preserveText = true } = {}) {
    const property = currentProperty();
    const photos = property?.photos || [];
    ensureImageAnalysisRows(photos);
    const requestedCount = count == null || count === '' ? null : Number(count);
    const total = clamp(
      Number.isFinite(requestedCount) && requestedCount > 0
        ? Math.round(requestedCount)
        : effectiveSceneCount(photos),
      1,
      12
    );
    const secs = wholeSubclipSeconds(duration || project.script.settings.duration, SUB_CLIP_DEFAULT_SECONDS);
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
        const scene = {
          id: prev.id || uid(),
          room: keep ? (prev.room || label) : label,
          narration: keep ? prev.narration || '' : '',
          visualPrompt: '',
          important: prev.important || '',
          negatives: prev.negatives || defaultNegatives(),
          camera: prev.camera || beat.camera,
          duration: wholeSubclipSeconds(beat.end - beat.start, secs),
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
        if (preserveText && Array.isArray(prev.subclips)) scene.subclips = prev.subclips;
        else if (preserveText && String(prev.narration || '').trim()) {
          scene.subclips = [makeSubclip(scene, primary, primary)];
          scene.subclips[0].narration = String(prev.narration || '');
          scene.subclips[0].visualPrompt = String(prev.visualPrompt || '');
        }
        syncSceneSubclips(scene, { forceSequential: !(preserveText && Array.isArray(prev.subclips)) });
        return scene;
      });
      project.script.scenes = next;
      // Forced four-beat cut: only set an explicit scene count; keep an
      // automatic blank Number of Scenes blank for other styles.
      if (!isAutoSceneCount()) project.script.settings.sceneCount = 4;
      // The global "seconds per scene" setting stays the fallback for other
      // styles; timestamped beats carry their own durations.
      return next;
    }

    // Sequential image allocation: split the ordered image list into
    // contiguous, non-overlapping slices per scene (Number of Images per
    // Scene when set, otherwise balanced across the scene count). Each scene
    // therefore owns a strictly exclusive image array and its anchor pairs
    // stay inside that array.
    const groups = orderedScenePhotoGroups(orderedPhotoIndexes(), total, {
      imagesPerScene: project.script.settings.imagesPerScene,
      autoCount: isAutoSceneCount(),
    });

    // Index prior sub-clips by their exact anchor pair so narration, visual
    // direction, IDs, audio and rendered clips follow the same anchor pair
    // even when scene boundaries shift, while removed/overlapping pairs are
    // cleaned up below.
    const priorSubclips = [];
    existing.forEach((oldScene) => {
      (Array.isArray(oldScene?.subclips) ? oldScene.subclips : []).forEach((oldSub) => {
        if (!oldSub || typeof oldSub !== 'object') return;
        priorSubclips.push({
          scene: oldScene,
          sub: oldSub,
          start: anchorIndex(oldSub.startPhotoIndex),
          end: anchorIndex(oldSub.endPhotoIndex),
        });
      });
    });
    const claimed = new Set();

    const next = groups.map((group, i) => {
      const prev = existing[i] || {};
      const prevSubs = (Array.isArray(prev.subclips) ? prev.subclips : []).filter((s) => s && typeof s === 'object');
      const pairs = subclipPairsForPhotos(group);
      const primary = group[0] != null ? group[0] : null;
      const label = primary != null ? labelsFor[primary] : (prev.room || `Scene ${i + 1}`);
      const prevLegacyNarration = String(prev.narration || '');
      const prevIsLegacyText = preserveText && !Array.isArray(prev.subclips) && Boolean(prevLegacyNarration.trim());
      const picks = pairs.map(([start, end], index) => {
        if (!preserveText) return null;
        let match = priorSubclips.find((item) => !claimed.has(item.sub) && item.start === start && item.end === end) || null;
        if (!match && prevSubs.length === pairs.length && prevSubs[index] && !claimed.has(prevSubs[index])) {
          // Same pair count at the same slot: carry this sub-clip's text and
          // id to the new anchors (its rendered clip is invalidated below).
          match = priorSubclips.find((item) => item.sub === prevSubs[index]) || {
            scene: prev,
            sub: prevSubs[index],
            start: anchorIndex(prevSubs[index].startPhotoIndex),
            end: anchorIndex(prevSubs[index].endPhotoIndex),
          };
        }
        if (match) claimed.add(match.sub);
        return match;
      });
      const sourceScene = (picks.find((item) => item && String(item.sub.narration || '').trim()) || picks.find(Boolean))?.scene || prev;
      const keep = preserveText && (picks.some((item) => item && String(item.sub.narration || '').trim()) || prevIsLegacyText);
      const scene = {
        id: prev.id || uid(),
        room: keep ? (sourceScene.room || prev.room || label) : label,
        narration: '',
        visualPrompt: '',
        important: sourceScene.important ?? prev.important ?? '',
        negatives: sourceScene.negatives || prev.negatives || defaultNegatives(),
        camera: sourceScene.camera || prev.camera || 'slow push-in',
        duration: secs,
        presenter: sourceScene.presenter !== undefined ? sourceScene.presenter : prev.presenter,
        photoIndex: primary,
        photoIndexes: group,
        photoLabel: primary != null ? label : (prev.photoLabel || prev.room || ''),
        model: sourceScene.model || prev.model || project.script.settings.scriptModel || '',
        status: sourceScene.status || prev.status || 'draft',
      };
      scene.subclips = pairs.map(([start, end], index) => {
        const picked = picks[index];
        const base = picked ? normalizeSubclip(scene, picked.sub) : makeSubclip(scene, start, end);
        const changed = anchorIndex(base.startPhotoIndex) !== start || anchorIndex(base.endPhotoIndex) !== end;
        base.startPhotoIndex = start;
        base.endPhotoIndex = end;
        // Anchor changed — any old rendered clip for this sub-clip is invalid.
        if (changed && base.id && project.clips?.[base.id]) delete project.clips[base.id];
        return base;
      });
      if (prevIsLegacyText && scene.subclips.length && !String(scene.subclips[0].narration || '').trim()) {
        scene.subclips[0].narration = prevLegacyNarration;
        scene.subclips[0].visualPrompt = String(prev.visualPrompt || '');
      }
      syncSceneNarration(scene);
      if (scene.subclips[0]) scene.duration = wholeSubclipSeconds(scene.subclips[0].duration, secs);
      return scene;
    });

    // Remove audio/rendered clips belonging to sub-clips that no longer exist
    // after the exclusive re-pairing (old overlapping pairs and dropped ids).
    const nextSubIds = new Set();
    next.forEach((scene) => (scene.subclips || []).forEach((sub) => { if (sub?.id) nextSubIds.add(sub.id); }));
    existing.forEach((oldScene) => {
      (Array.isArray(oldScene?.subclips) ? oldScene.subclips : []).forEach((oldSub) => {
        if (!oldSub?.id || nextSubIds.has(oldSub.id)) return;
        if (project.clips) delete project.clips[oldSub.id];
        if (project.audio) delete project.audio[oldSub.id];
      });
    });

    project.script.scenes = next;
    project.script.settings.scenePlanVersion = SCENE_PLAN_VERSION;
    // Keep Number of Scenes blank when it is in automatic mode so the count
    // keeps deriving from total images ÷ images per scene.
    if (!isAutoSceneCount()) project.script.settings.sceneCount = total;
    project.script.settings.duration = secs;
    return next;
  }

  function ensureScenePlan({ force = false, preserveText = true } = {}) {
    const property = currentProperty();
    const photos = property?.photos || [];
    const timestamped = (project.script.settings.videoStyle || '') === 'timestamped';
    const desired = timestamped ? 4 : effectiveSceneCount(photos);
    const list = scenes();
    const planVersioned = Number(project.script.settings.scenePlanVersion) >= SCENE_PLAN_VERSION;
    // Legacy (unversioned) category-balanced plans are migrated once to the
    // sequential image allocation. Versioned plans may carry deliberate manual
    // scene edits from the assignment matrix and are never re-grouped here.
    const legacyGrouping = !timestamped && !planVersioned;
    const expectedGroups = timestamped ? [] : expectedScenePhotoGroups(photos);
    const scenePairsValid = (scene, expected) => {
      const subs = Array.isArray(scene?.subclips) ? scene.subclips : [];
      if (!subs.length) return false;
      const pairs = subclipPairsForPhotos(expected);
      if (subs.length !== pairs.length) return false;
      const anchors = subs.map((sub) => [anchorIndex(sub?.startPhotoIndex), anchorIndex(sub?.endPhotoIndex)]);
      if (!anchorPairsAreMutuallyExclusive(anchors)) return false;
      if (!expected.length) return subs.every((sub, index) => anchors[index][0] == null && anchors[index][1] == null);
      const allowed = new Set(expected);
      return subs.every((sub, index) => {
        const [start, end] = anchors[index];
        return start != null && end != null && allowed.has(start) && allowed.has(end);
      });
    };
    const legacyGroupsMismatch = legacyGrouping && list.some((scene, i) => {
      const current = scenePhotoList(scene);
      const expected = expectedGroups[i] || [];
      return current.length !== expected.length || current.some((n, j) => n !== expected[j]);
    });
    const needs = force
      || !list.length
      || list.length !== desired
      || list.some((s) => !Array.isArray(s.subclips) || !s.subclips.length)
      || list.some((s) => !Array.isArray(s.photoIndexes) && s.photoIndex == null && photos.length)
      || (!timestamped && list.some((s) => s && (s.timestamp || s.start != null || s.end != null)))
      || (timestamped && list.some((s, i) => !s.timestamp || s.start !== TIMESTAMPED_BEATS[i]?.start || s.end !== TIMESTAMPED_BEATS[i]?.end))
      || legacyGroupsMismatch;
    if (needs) {
      return buildScenePlan({
        count: timestamped ? desired : project.script.settings.sceneCount,
        duration: project.script.settings.duration,
        preserveText: preserveText && list.some((s) => String(s.narration || '').trim() || Array.isArray(s.subclips)),
      });
    }
    if (timestamped) return list;

    // Preserve manual scene grouping, but repair any scene whose anchors
    // overlap, escape its assigned array or no longer pair the whole array.
    let touched = false;
    list.forEach((scene) => {
      const current = scenePhotoList(scene);
      if (!scenePairsValid(scene, current)) {
        syncSceneSubclips(scene, { forceSequential: true });
        migrateLegacyClipKeys(scene);
        touched = true;
      }
    });
    if (!planVersioned) {
      // Legacy plan groups already matched the sequential allocation (or were
      // repaired above); stamp the version so later manual edits are kept.
      project.script.settings.scenePlanVersion = SCENE_PLAN_VERSION;
      touched = true;
    }
    return touched ? scenes() : list;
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
                  return `<div class="category-thumb" data-plan-drag="${index}" data-category-strip="${esc(label)}" data-photo-plan-item="${index}" draggable="true">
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

  function ensureImageOrder(photos) {
    const count = photos.length;
    const existing = Array.isArray(project.script.settings.imageOrder) ? project.script.settings.imageOrder : [];
    const seen = new Set();
    const order = [];
    for (const raw of existing) {
      const n = Number(raw);
      if (Number.isInteger(n) && n >= 0 && n < count && !seen.has(n)) {
        seen.add(n);
        order.push(n);
      }
    }
    for (let i = 0; i < count; i++) {
      if (!seen.has(i)) {
        seen.add(i);
        order.push(i);
      }
    }
    project.script.settings.imageOrder = order;
    return order;
  }

  function isAutoSceneCount() {
    const raw = project.script.settings?.sceneCount;
    return raw == null || raw === '' || !Number.isFinite(Number(raw)) || Number(raw) <= 0;
  }

  // Effective scene count: an explicit Number of Scenes wins. When it is
  // blank, derive the scene count by dividing the total reference images by
  // Number of Images per Scene (ceiling so every image fits), clamped to the
  // pipeline's 1–12 scene range.
  function effectiveSceneCount(photos = currentProperty()?.photos || []) {
    if (!isAutoSceneCount()) {
      return clamp(Math.round(Number(project.script.settings.sceneCount)), 1, 12);
    }
    const pairMode = Number(project.script.settings.imagesPerScene);
    const imageCount = Array.isArray(photos) ? photos.length : 0;
    if (imageCount > 0 && Number.isFinite(pairMode) && pairMode > 0) {
      return clamp(Math.ceil(imageCount / Math.max(1, Math.round(pairMode))), 1, 12);
    }
    return 6;
  }

  async function persistSystemPromptState(prompts, selectedId = '') {
    const cleanList = normaliseSystemPrompts(prompts);
    const chosen = cleanList.find((item) => item.id === String(selectedId || '').trim()) || null;
    const activeText = chosen ? chosen.prompt : '';
    project.script.settings.systemPrompts = cleanList;
    project.script.settings.systemPromptId = chosen ? chosen.id : '';
    project.script.settings.systemInstructionMode = chosen ? 'custom' : 'default';
    project.script.settings.systemInstructionCustom = activeText;
    state.systemInstructionDraft = activeText;
    await save();
    await saveAppSettings({
      systemPrompts: cleanList,
      systemPromptId: chosen ? chosen.id : '',
      systemInstructionMode: chosen ? 'custom' : 'default',
      systemInstructionCustom: activeText,
    });
  }

  function systemPromptList() {
    const settings = project.script.settings || {};
    return normaliseSystemPrompts(settings.systemPrompts, settings.systemInstructionCustom);
  }

  // Shared accordion wrapper for every section on the Script step. All
  // sections start compact (collapsed) and keep their expansion state in
  // state.expandedScriptSections across step body repaints.
  function scriptSectionHtml(key, title, summary, body, options = {}) {
    const expanded = state.expandedScriptSections instanceof Set && state.expandedScriptSections.has(key);
    const panelId = `script-section-panel-${key}`;
    const extraClass = options.className ? ` ${options.className}` : '';
    return `<section class="card card-pad script-section${extraClass} ${expanded ? 'is-expanded' : 'is-collapsed'}" data-script-section="${esc(key)}">
      <div class="script-section-head">
        <button type="button" class="script-section-toggle" data-toggle-script-section="${esc(key)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${panelId}" title="${expanded ? 'Collapse' : 'Expand'} ${esc(title)}">
          <span class="script-section-chevron" aria-hidden="true">${icon(expanded ? 'chevron-down' : 'chevron-right')}</span>
          <span class="script-section-title">${esc(title)}</span>
          ${summary ? `<span class="script-section-summary tiny muted">${esc(summary)}</span>` : ''}
          <span class="script-section-state tiny">${expanded ? 'Expanded' : 'Compact'}</span>
        </button>
      </div>
      <div class="script-section-panel" id="${panelId}" data-script-section-panel="${esc(key)}" ${expanded ? '' : 'hidden'}>
        ${body}
      </div>
    </section>`;
  }

  function scriptSectionsToolbar(keys) {
    const expandedSet = state.expandedScriptSections instanceof Set ? state.expandedScriptSections : new Set();
    const expandedCount = keys.filter((key) => expandedSet.has(key)).length;
    const allExpanded = keys.length > 0 && expandedCount === keys.length;
    const allCollapsed = expandedCount === 0;
    return `<div class="script-sections-toolbar" role="group" aria-label="Script section visibility">
      <span class="tiny muted" data-script-section-expanded-count>${expandedCount} of ${keys.length} sections expanded</span>
      <div class="flex" style="gap:6px;flex-wrap:wrap">
        <button type="button" class="btn btn-sm" data-script-expand-all ${allExpanded ? 'disabled' : ''} title="Expand every script section">${icon('chevron-down')} Expand all</button>
        <button type="button" class="btn btn-sm" data-script-collapse-all ${allCollapsed ? 'disabled' : ''} title="Collapse every script section">${icon('chevron-up')} Collapse all</button>
      </div>
    </div>`;
  }

  function systemPromptManagerHtml() {
    const settings = project.script.settings || {};
    const sysInfo = systemInstructionInfo();
    const prompts = systemPromptList();
    const selectedId = sysInfo.selectedPromptId || '';
    const editingId = state.editingSystemPromptId || '';
    const showForm = Boolean(state.showSystemPromptForm || editingId);
    const editing = editingId ? prompts.find((item) => item.id === editingId) || null : null;
    const promptRows = prompts.map((item) => {
      const active = selectedId === item.id;
      return `<div class="system-prompt-row ${active ? 'active' : ''}" data-system-prompt-row="${esc(item.id)}">
        <div class="system-prompt-row-head">
          <div class="flex" style="gap:6px;align-items:center;flex-wrap:wrap">
            <strong style="font-size:12.5px">${esc(item.name)}</strong>
            ${active ? '<span class="badge completed">Active override</span>' : ''}
          </div>
          <div class="flex" style="gap:6px;flex-wrap:wrap">
            <button type="button" class="btn btn-sm ${active ? '' : 'btn-accent'}" data-select-system-prompt="${esc(item.id)}" ${active ? 'disabled' : ''}>${active ? `${icon('check')} Selected` : 'Select'}</button>
            <button type="button" class="btn btn-sm" data-edit-system-prompt="${esc(item.id)}">${icon('edit')} Edit</button>
            <button type="button" class="btn btn-sm btn-icon btn-danger" data-delete-system-prompt="${esc(item.id)}" title="Delete prompt">${icon('trash')}</button>
          </div>
        </div>
        <p class="system-prompt-preview">${esc(item.prompt)}</p>
      </div>`;
    }).join('');
    const selectedPrompt = prompts.find((item) => item.id === selectedId) || null;
    const summary = prompts.length
      ? `${prompts.length} saved · ${selectedPrompt ? `override “${selectedPrompt.name}”` : 'built-in default active'}`
      : 'No saved prompts · built-in default active';
    const body = `<div class="system-prompt-manager" data-system-prompt-manager>
      <div class="between wrap" style="gap:10px;align-items:center">
        <p class="small muted" style="margin:0">Save, edit and select custom system prompts. The selected prompt overrides the built-in System Instruction before every OpenRouter request; mandatory guardrails are still appended by the server.</p>
        <button type="button" class="btn btn-sm btn-accent" data-new-system-prompt>${icon('plus')} New prompt</button>
      </div>
      <div class="system-prompt-list mt-3">
        <div class="system-prompt-row ${selectedId ? '' : 'active'}">
          <div class="system-prompt-row-head">
            <div class="flex" style="gap:6px;align-items:center;flex-wrap:wrap">
              <strong style="font-size:12.5px">Built-in default</strong>
              ${selectedId ? '' : '<span class="badge completed">Active</span>'}
            </div>
            <button type="button" class="btn btn-sm ${selectedId ? 'btn-accent' : ''}" data-select-system-prompt="" ${selectedId ? '' : 'disabled'}>${selectedId ? 'Use default' : `${icon('check')} Active`}</button>
          </div>
          <p class="system-prompt-preview">${esc(sysInfo.builtin)}</p>
        </div>
        ${promptRows}
        ${prompts.length ? '' : '<p class="tiny muted" style="margin:2px 0 0">No custom prompts saved yet. Choose “New prompt” to create one.</p>'}
      </div>
      ${showForm ? `<div class="system-prompt-editor mt-3">
        <div class="between wrap" style="gap:8px">
          <strong style="font-size:12.5px">${editing ? `Edit “${esc(editing.name)}”` : 'New custom system prompt'}</strong>
          <button type="button" class="btn btn-sm" data-cancel-system-prompt>Cancel</button>
        </div>
        <div class="config-grid mt-2">
          <label class="field full">
            <span class="label">Prompt name</span>
            <input class="input" data-system-prompt-name maxlength="${SYSTEM_PROMPT_NAME_MAX_LENGTH}" placeholder="e.g. Warm walkthrough host" value="${esc(state.systemPromptName)}" />
          </label>
          <label class="field full">
            <span class="label">Custom system prompt</span>
            <textarea class="textarea mono" data-system-prompt-draft maxlength="${SYSTEM_PROMPT_MAX_LENGTH}" placeholder="Write the custom system instruction sent to OpenRouter…">${esc(state.systemPromptDraft)}</textarea>
            <span class="hint">Overrides the default system instruction narrative. Mandatory guardrails are appended automatically by the server and cannot be removed.</span>
          </label>
        </div>
        <div class="flex mt-2" style="gap:8px">
          <button type="button" class="btn btn-accent" data-save-system-prompt>${icon('check')} ${editing ? 'Save changes' : 'Save & select prompt'}</button>
        </div>
      </div>` : ''}
    </div>`;
    return scriptSectionHtml('system-prompts', 'System Prompt Manager', summary, body, { className: 'system-prompt-manager-card' });
  }

  function videoSettingsCard() {
    const settings = project.script.settings || {};
    const presenterOn = presenterVisibilityOn();
    const photos = currentProperty()?.photos || [];
    const autoScene = isAutoSceneCount();
    const effectiveScenes = effectiveSceneCount(photos);
    const models = Array.isArray(state.scriptModels) ? state.scriptModels : [];
    const modelById = new Map();
    for (const model of models) {
      const id = String(model?.id || '').trim();
      if (!id || modelById.has(id)) continue;
      modelById.set(id, String(model?.name || id));
    }
    const defaultModel = String(config?.models?.script?.model || '').trim();
    const selectedModel = String(settings.scriptModel || '').trim();
    if (selectedModel && !modelById.has(selectedModel)) modelById.set(selectedModel, selectedModel);
    const modelOptions = [...modelById.entries()]
      .sort((a, b) => {
        if (a[0] === defaultModel) return -1;
        if (b[0] === defaultModel) return 1;
        return a[1].localeCompare(b[1]);
      })
      .map(([id, name]) => `<option value="${esc(id)}" ${id === selectedModel ? 'selected' : ''}>${esc(name)}${id === defaultModel ? ' (default)' : ''}</option>`)
      .join('');
    const resolution = RESOLUTION_OPTIONS.includes(settings.resolution) ? settings.resolution : DEFAULT_RESOLUTION;
    const sceneCount = autoScene ? '' : settings.sceneCount;
    const clipSeconds = settings.duration == null || settings.duration === '' ? '' : settings.duration;
    const perScene = settings.imagesPerScene == null || settings.imagesPerScene === '' ? '' : settings.imagesPerScene;
    const totalDuration = settings.totalDuration == null || settings.totalDuration === '' ? '' : settings.totalDuration;
    const computedTotal = effectiveScenes * (Number(clipSeconds) || SUB_CLIP_DEFAULT_SECONDS);
    const imageCount = photos.length;
    const autoSceneHint = autoScene
      ? (Number(perScene) > 0
        ? `Auto: ${imageCount} reference image${imageCount === 1 ? '' : 's'} ÷ ${Number(perScene)} image${Number(perScene) === 1 ? '' : 's'} per scene = ${effectiveScenes} scene${effectiveScenes === 1 ? '' : 's'}.`
        : `Blank: set Number of Images per Scene to derive the count from the ${imageCount} reference image${imageCount === 1 ? '' : 's'} (fallback 6).`)
      : 'How many scenes / sub-clips to divide the tour into (1–12).';
    const chosenModelLabel = selectedModel
      ? (modelById.get(selectedModel) || selectedModel)
      : (defaultModel ? `Default — ${defaultModel}` : 'Default model');
    const summary = `${resolution} · ${chosenModelLabel} · presenter ${presenterOn ? 'shown' : 'hidden'}`;
    const body = `<p class="small muted" style="margin:0">Optional controls for the tour plan and rendered clips. Leave optional numeric fields blank to use automatic defaults.</p>
      <div class="config-grid mt-3">
        <label class="field">
          <span class="label">Number of Scenes</span>
          <input class="input" type="number" min="1" max="12" step="1" placeholder="Auto (${effectiveScenes})" value="${esc(sceneCount)}" data-setting="sceneCount" />
          <span class="hint">${esc(autoSceneHint)}</span>
        </label>
        <label class="field">
          <span class="label">Number of Images per Scene</span>
          <input class="input" type="number" min="1" max="${IMAGES_PER_SCENE_MAX}" step="1" placeholder="Auto" value="${esc(perScene)}" data-setting="imagesPerScene" />
          <span class="hint">When Number of Scenes is blank, scene count = total reference images ÷ this value (rounded up).</span>
        </label>
        <label class="field">
          <span class="label">Seconds per Clip</span>
          <input class="input" type="number" min="${SUB_CLIP_MIN_SECONDS}" max="${SUB_CLIP_MAX_SECONDS}" step="1" placeholder="Auto" value="${esc(clipSeconds)}" data-setting="duration" />
          <span class="hint">Whole seconds per clip (${SUB_CLIP_MIN_SECONDS}–${SUB_CLIP_MAX_SECONDS}).</span>
        </label>
        <label class="field">
          <span class="label">Total Duration</span>
          <input class="input" type="number" min="${SUB_CLIP_MIN_SECONDS}" max="${TOTAL_DURATION_MAX}" step="1" placeholder="Auto (${computedTotal}s)" value="${esc(totalDuration)}" data-setting="totalDuration" />
          <span class="hint">Optional target length in seconds. Current plan ≈ ${computedTotal}s.</span>
        </label>
        <label class="field">
          <span class="label">Target Resolution</span>
          <select class="select" data-setting="resolution">
            ${RESOLUTION_OPTIONS.map((opt) => `<option value="${esc(opt)}" ${resolution === opt ? 'selected' : ''}>${esc(opt)}${opt === DEFAULT_RESOLUTION ? ' (default)' : ''}</option>`).join('')}
          </select>
          <span class="hint">480p is the default for faster, lower-cost renders.</span>
        </label>
        <label class="field">
          <span class="label">OpenRouter AI Model</span>
          <select class="select" data-setting="scriptModel" ${modelById.size ? '' : 'disabled'}>
            <option value="" ${selectedModel ? '' : 'selected'}>Default${defaultModel ? ` — ${esc(defaultModel)}` : ''}</option>
            ${modelOptions}
          </select>
          <span class="hint">${modelById.size ? 'The OpenRouter model that writes the script.' : 'OpenRouter models are unavailable; the configured server model will be used.'}</span>
        </label>
      </div>
      <div class="video-settings-presence mt-3">
        <div>
          <span class="label">Presenter Presence</span>
          <p class="hint" style="margin:2px 0 0">${presenterOn ? 'Presenter is shown in lip-sync scenes.' : 'Presenter is hidden; every clip renders as b-roll.'}</p>
        </div>
        <label class="switch" title="Toggle presenter presence">
          <input type="checkbox" data-setting="presenterVisible" ${presenterOn ? 'checked' : ''} />
          <span class="switch-track"></span>
          <span class="switch-label">${presenterOn ? 'Show presenter' : 'Presenter hidden'}</span>
        </label>
      </div>`;
    return scriptSectionHtml('video-settings', 'Video Settings', summary, body, { className: 'video-settings-card' });
  }

  function systemInstructionSection() {
    const sysInfo = systemInstructionInfo();
    const summary = sysInfo.usingCustom
      ? `Custom override · ${sysInfo.promptName}`
      : 'Built-in default · guardrails enforced';
    const body = `<div class="between wrap" style="gap:8px;align-items:center">
        <span class="badge ${sysInfo.usingCustom ? 'completed' : 'draft'}">${sysInfo.usingCustom ? `Custom: ${esc(sysInfo.promptName)}` : 'Built-in default'}</span>
        <span class="tiny muted">${sysInfo.usingCustom ? 'Overrides the built-in default; mandatory guardrails are still appended.' : 'Mandatory guardrails are appended automatically.'}</span>
      </div>
      <div class="mono small system-instruction-box mt-2">${esc(sysInfo.active)}</div>
      ${sysInfo.usingCustom ? `<p class="tiny muted mt-2" style="margin-bottom:0">Custom override active — “${esc(sysInfo.promptName)}”. Mandatory guardrails remain enforced.</p>` : ''}`;
    return scriptSectionHtml('system-instruction', 'System Instruction', summary, body);
  }

  function referenceImagesSection(photos, groups) {
    const imageCount = photos.length;
    const summary = groups.length
      ? `${imageCount} image${imageCount === 1 ? '' : 's'} · ${groups.length} categor${groups.length === 1 ? 'y' : 'ies'}`
      : 'No images to arrange';
    let body;
    if (groups.length) {
      const expandedSet = state.expandedCategories instanceof Set ? state.expandedCategories : new Set();
      const expandedCount = groups.filter(([label]) => expandedSet.has(label)).length;
      const allExpanded = expandedCount === groups.length;
      const allCollapsed = expandedCount === 0;
      body = `<div class="between wrap" style="gap:10px;align-items:flex-start">
          <p class="small muted" style="margin:0">Arrange the order of categories and images within each category for the script sequence. Categories start compact — expand a category to view and rearrange its images.</p>
          <div class="category-accordion-toolbar" role="group" aria-label="Category section visibility">
            <span class="tiny muted" data-category-expanded-count>${expandedCount} of ${groups.length} expanded</span>
            <button type="button" class="btn btn-sm" data-category-expand-all ${allExpanded ? 'disabled' : ''} title="Expand every category section">${icon('chevron-down')} Expand all</button>
            <button type="button" class="btn btn-sm" data-category-collapse-all ${allCollapsed ? 'disabled' : ''} title="Collapse every category section">${icon('chevron-up')} Collapse all</button>
          </div>
        </div>
        <div class="category-priority mt-3">
          <div class="between wrap" style="gap:6px;align-items:baseline">
            <strong style="font-size:12px">Category Priority</strong>
            <span class="tiny muted">Drag to reorder categories. Scenes are assigned from left to right in this order.</span>
          </div>
          <div class="category-priority-list" data-reorder-target="category">
            ${groups.map(([label], index) => `<span class="priority-chip" data-category="${esc(label)}" draggable="true"><span class="priority-num">${index + 1}</span>${esc(label)}</span>`).join('')}
          </div>
        </div>
        <div class="category-rows mt-3">
          ${groups.map(([label, items], groupIndex) => {
            const expanded = expandedSet.has(label);
            const panelId = `category-panel-${groupIndex}`;
            return `
            <section class="category-row category-accordion-item ${expanded ? 'is-expanded' : 'is-collapsed'}" data-category-row="${esc(label)}" data-category-accordion="${esc(label)}">
              <div class="category-row-head category-accordion-head">
                <button type="button" class="category-accordion-toggle" data-toggle-category="${esc(label)}" aria-expanded="${expanded ? 'true' : 'false'}" aria-controls="${panelId}" title="${expanded ? 'Collapse' : 'Expand'} ${esc(label)} category">
                  <span class="category-accordion-chevron" aria-hidden="true">${icon(expanded ? 'chevron-down' : 'chevron-right')}</span>
                  <span class="priority-badge" title="Category priority ${groupIndex + 1}">#${groupIndex + 1}</span>
                  <span class="category-pill">${esc(label)}</span>
                  <span class="tiny muted">${items.length} image${items.length === 1 ? '' : 's'}</span>
                  <span class="category-accordion-state tiny">${expanded ? 'Expanded' : 'Compact'}</span>
                </button>
                <div class="category-accordion-actions flex" style="gap:6px;align-items:center">
                  <button type="button" class="btn btn-sm" data-move-category="${esc(label)}" data-direction="up" ${groupIndex === 0 ? 'disabled' : ''} title="Move category up">${icon('chevron-up')}</button>
                  <button type="button" class="btn btn-sm" data-move-category="${esc(label)}" data-direction="down" ${groupIndex === groups.length - 1 ? 'disabled' : ''} title="Move category down">${icon('chevron-down')}</button>
                </div>
              </div>
              <div class="category-accordion-panel" id="${panelId}" data-category-panel="${esc(label)}" role="region" aria-label="${esc(label)} images" ${expanded ? '' : 'hidden'}>
                <div class="category-strip" data-category="${esc(label)}" aria-label="${esc(label)} images">
                  ${items.map(({ index, src }, pos) => `<div class="category-thumb" data-plan-drag="${index}" data-category-strip="${esc(label)}" data-photo-plan-item="${index}" draggable="true">
                    <div class="category-thumb-media"><img src="${esc(src)}" alt="Property image ${index + 1}" loading="lazy" /><span class="category-thumb-num">${index + 1}</span></div>
                    <div class="thumb-move-controls" style="margin:4px 0; text-align:center; display:flex; gap:4px; justify-content:center;">
                      <button type="button" class="btn btn-sm btn-icon btn-ghost" data-move-image="${index}" data-direction="left" ${pos === 0 ? 'disabled' : ''} title="Move left">${icon('chevron-left')}</button>
                      <button type="button" class="btn btn-sm btn-icon btn-ghost" data-move-image="${index}" data-direction="right" ${pos === items.length - 1 ? 'disabled' : ''} title="Move right">${icon('chevron-right')}</button>
                    </div>
                    <select class="select select-sm" data-image-label-select="${index}" aria-label="Category for image ${index + 1}">
                      ${ROOM_LABELS.map((opt) => `<option value="${esc(opt)}" ${opt === propertyPhotoLabel(index) ? 'selected' : ''}>${esc(opt)}</option>`).join('')}
                      ${customCategories.length ? `<optgroup label="Saved categories">${customCategories.map((opt) => `<option value="${esc(opt)}" ${opt === propertyPhotoLabel(index) ? 'selected' : ''}>${esc(opt)}</option>`).join('')}</optgroup>` : ''}
                      <option value="__custom__" ${!ROOM_LABELS.some(o => o === propertyPhotoLabel(index)) && !customCategories.some(o => o === propertyPhotoLabel(index)) ? 'selected' : ''}>Custom…</option>
                    </select>
                    <input class="input input-sm ${propertyPhotoLabel(index) === '__custom__' || (!ROOM_LABELS.some(o => o === propertyPhotoLabel(index)) && !customCategories.some(o => o === propertyPhotoLabel(index))) ? '' : 'hidden'}" data-image-label-custom="${index}" value="${esc(propertyPhotoLabel(index))}" placeholder="Custom tag" />
                  </div>`).join('')}
                </div>
              </div>
            </section>`;
          }).join('')}
        </div>`;
    } else {
      body = `<div class="empty" style="padding:18px 12px"><div class="empty-icon">${icon('image')}</div><h3>No images to arrange</h3><p>Add property photos first, then analyze them to create categories.</p></div>`;
    }
    return scriptSectionHtml('reference-images', 'Reference Images by Category', summary, body, { className: 'category-accordion-card' });
  }

  // Read-only preview of the exact START → END anchor mapping that will be
  // sent to the script writer. Each row maps to one sequential sub-clip, so
  // the order and transitions can be verified before generation starts.
  function anchorPreviewSection() {
    const settings = project.script.settings || {};
    const entries = allSubclips();
    const photos = currentProperty()?.photos || [];
    const sceneList = scenes();
    const agent = currentAgent();
    const agentImage = agent?.image || '';
    const presenterPairCount = entries.filter((entry) => subclipIsPresenter(entry.scene, entry.sub)).length;
    const presenterPortraitMissing = presenterPairCount > 0 && !agentImage;
    const totalSeconds = entries.reduce(
      (sum, entry) => sum + wholeSubclipSeconds(
        entry.sub.duration ?? entry.scene.duration ?? settings.duration,
        settings.duration || SUB_CLIP_DEFAULT_SECONDS
      ),
      0
    );
    const missingCount = entries.filter((entry) => {
      const startIdx = anchorIndex(entry.sub.startPhotoIndex);
      const endIdx = anchorIndex(entry.sub.endPhotoIndex);
      return startIdx == null || endIdx == null || !photos[startIdx] || !photos[endIdx];
    }).length;
    const hasScript = entries.some((entry) => String(entry.sub.narration || '').trim());
    const generating = Boolean(state.generatingScript);
    const summary = entries.length
      ? `${sceneList.length} scene${sceneList.length === 1 ? '' : 's'} · ${entries.length} mapped pair${entries.length === 1 ? '' : 's'} · ~${totalSeconds}s · ${photos.length} reference image${photos.length === 1 ? '' : 's'}${project.script.settings.imagesPerScene ? ` · ${project.script.settings.imagesPerScene} image${project.script.settings.imagesPerScene === 1 ? '' : 's'} per scene` : ''}${missingCount ? ` · ${missingCount} missing anchor${missingCount === 1 ? '' : 's'}` : ''}${presenterPortraitMissing ? ` · ${presenterPairCount} presenter portrait${presenterPairCount === 1 ? '' : 's'} missing` : ''}`
      : 'No anchor pairs yet';

    const pairHtml = (entry) => {
      const { scene, sub } = entry;
      const startIdx = anchorIndex(sub.startPhotoIndex);
      const endIdx = anchorIndex(sub.endPhotoIndex);
      const startPhoto = startIdx != null ? photos[startIdx] : null;
      const endPhoto = endIdx != null ? photos[endIdx] : null;
      const sameAnchor = startIdx != null && startIdx === endIdx;
      const startTitle = startIdx != null ? propertyPhotoTitle(startIdx) : 'No start anchor';
      const endTitle = endIdx != null ? propertyPhotoTitle(endIdx) : 'No end anchor';
      const missing = !startPhoto || !endPhoto;
      const presenter = subclipIsPresenter(scene, sub);
      const seconds = wholeSubclipSeconds(
        sub.duration ?? scene.duration ?? settings.duration,
        settings.duration || SUB_CLIP_DEFAULT_SECONDS
      );
      const camera = String(scene.camera || '').trim();
      const direction = String(sub.visualPrompt || scene.direction || '').trim();
      const narration = String(sub.narration || '').trim();
      const narrationPreview = narration.length > 220 ? `${narration.slice(0, 220)}…` : narration;
      const presenterPortraitMissing = presenter && !agentImage;
      const regenDisabled = missing || generating;
      const regenLabel = narration ? 'Regenerate' : 'Generate';
      return `<article class="anchor-pair-card${missing ? ' is-missing' : ''}" data-anchor-pair="${esc(sub.id)}">
        <div class="anchor-pair-head">
          <div class="flex wrap" style="gap:6px;align-items:center">
            ${clipBadgeHtml(entry.flatIndex, entry.flatTotal)}
            <span class="chip">${icon('clock')} ${esc(seconds)}s</span>
            <span class="badge ${presenter ? 'ready' : 'draft'}">${presenter ? 'Presenter' : 'B-roll'}</span>
            ${sameAnchor ? '<span class="chip">Single-image hold</span>' : ''}
            ${missing ? '<span class="badge failed">Missing anchor</span>' : ''}
            ${presenterPortraitMissing ? '<span class="badge failed">Presenter portrait missing</span>' : ''}
          </div>
          <div class="anchor-pair-right">
            <span class="tiny faint">Scene ${entry.sceneIndex + 1} · Pair ${entry.subIndex + 1}/${entry.subTotal} · Clip ${entry.flatIndex + 1}/${entry.flatTotal}</span>
            <button type="button" class="btn btn-sm" data-regenerate-subclip="${esc(sub.id)}" ${regenDisabled ? 'disabled' : ''} title="${missing ? 'Fix this pair’s missing anchor before regenerating.' : `Regenerate only this pair’s script (${esc(subclipAnchorPair(scene, sub))}).`}">${icon('refresh')} ${regenLabel}</button>
          </div>
        </div>
        <div class="anchor-pair-frames${presenter ? ' has-presenter' : ''}">
          ${presenter ? `<figure class="anchor-frame anchor-frame-presenter">
            <div class="anchor-frame-media">
              ${agentImage ? `<img src="${esc(agentImage)}" alt="Presenter portrait — ${esc(agent?.name || 'Presenter')}" loading="lazy" />` : `<div class="anchor-frame-empty">${icon('user')}<span>No presenter portrait</span></div>`}
            </div>
            <figcaption>
              <span class="anchor-tag presenter">PRESENTER</span>
              <span class="anchor-frame-title" title="${esc(agent?.name || 'Presenter')}">${esc(agent?.name || 'No presenter selected')}</span>
            </figcaption>
          </figure>` : ''}
          <figure class="anchor-frame anchor-frame-start">
            <div class="anchor-frame-media">
              ${startPhoto ? `<img src="${esc(startPhoto)}" alt="START anchor — ${esc(startTitle)}" loading="lazy" />` : `<div class="anchor-frame-empty">${icon('image')}<span>No start image</span></div>`}
            </div>
            <figcaption>
              <span class="anchor-tag start">START</span>
              <span class="anchor-frame-title" title="${esc(startTitle)}">${esc(startTitle)}</span>
            </figcaption>
          </figure>
          <div class="anchor-transition" aria-hidden="true">
            <span class="anchor-transition-arrow">${icon('right')}</span>
            ${camera ? `<span class="anchor-transition-label" title="${esc(camera)}">${esc(camera)}</span>` : ''}
          </div>
          <figure class="anchor-frame anchor-frame-end">
            <div class="anchor-frame-media">
              ${endPhoto ? `<img src="${esc(endPhoto)}" alt="END anchor — ${esc(endTitle)}" loading="lazy" />` : `<div class="anchor-frame-empty">${icon('image')}<span>No end image</span></div>`}
            </div>
            <figcaption>
              <span class="anchor-tag end">END</span>
              <span class="anchor-frame-title" title="${esc(endTitle)}">${esc(endTitle)}</span>
            </figcaption>
          </figure>
        </div>
        ${direction ? `<p class="anchor-pair-direction tiny muted">${esc(direction)}</p>` : ''}
        ${narrationPreview ? `<p class="anchor-pair-narration">${esc(narrationPreview)}</p>` : ''}
      </article>`;
    };

    let groupsHtml = '';
    if (entries.length) {
      const sceneGroups = new Map();
      entries.forEach((entry) => {
        if (!sceneGroups.has(entry.sceneId)) sceneGroups.set(entry.sceneId, []);
        sceneGroups.get(entry.sceneId).push(entry);
      });
      groupsHtml = [...sceneGroups.values()].map((sceneEntries) => {
        const scene = sceneEntries[0].scene;
        const sceneIndex = sceneEntries[0].sceneIndex;
        const assignedPhotos = scenePhotoList(scene);
        const sceneImageCount = assignedPhotos.length;
        return `<section class="anchor-scene-group">
          <div class="anchor-scene-head">
            <span class="priority-badge">Scene ${sceneIndex + 1}</span>
            <strong>${esc(scene.room || `Scene ${sceneIndex + 1}`)}</strong>
            <span class="tiny muted">${sceneImageCount} image${sceneImageCount === 1 ? '' : 's'} · ${sceneEntries.length} mapped pair${sceneEntries.length === 1 ? '' : 's'}</span>
            ${scene.timestamp ? `<span class="chip timestamp-chip">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}
          </div>
          <div class="anchor-pair-list">${sceneEntries.map(pairHtml).join('')}</div>
        </section>`;
      }).join('');
    }

    const canGenerate = entries.length > 0 && missingCount === 0 && !generating;
    const generateLabel = generating
      ? '<span class="spinner light"></span> Generating script…'
      : `${icon('sparkles')} ${hasScript ? 'Regenerate script' : 'Generate script'}`;
    const body = `<div class="anchor-preview-toolbar">
        <div class="anchor-preview-stats">
          <span class="chip">${icon('film')} ${sceneList.length} scene${sceneList.length === 1 ? '' : 's'}</span>
          <span class="chip">${icon('image')} ${entries.length} mapped pair${entries.length === 1 ? '' : 's'}</span>
          <span class="chip">${icon('image')} ${photos.length} reference images</span>
          <span class="chip">${icon('clock')} ~${totalSeconds}s</span>
          <span class="badge ${hasScript ? 'completed' : 'draft'}">${hasScript ? 'Script written' : 'Script not generated'}</span>
        </div>
        <button type="button" class="btn btn-accent" data-gen-all-script ${canGenerate ? '' : 'disabled'} title="${entries.length ? (missingCount ? 'Resolve missing anchors before generating the script.' : 'Generate the script for this exact anchor sequence.') : 'No anchor pairs to generate.'}">${generateLabel}</button>
      </div>
      <p class="small muted mt-2" style="margin-bottom:0">Each row below is one sub-clip. Confirm every START and END anchor and the transition between them before generating. Presenter pairs also include the presenter/agent portrait that is sent as the first reference image.</p>
      ${generating ? `<div class="callout info mt-3 anchor-preview-progress">${icon('sparkles')} <div><strong>Writing the script…</strong><div class="small" style="margin-top:2px">${esc(state.scriptStatus || 'Preparing the anchor-paired sequence…')}</div></div></div>` : ''}
      ${missingCount ? `<div class="callout warn mt-3">${icon('alert')} <div><strong>${missingCount} mapped pair${missingCount === 1 ? '' : 's'} missing a START or END anchor.</strong><div class="small" style="margin-top:2px">Fix the image mapping in Reference Images by Category before generating the script.</div></div></div>` : ''}
      ${presenterPortraitMissing ? `<div class="callout warn mt-3">${icon('alert')} <div><strong>${presenterPairCount} presenter pair${presenterPairCount === 1 ? '' : 's'} need a presenter reference image, but ${agent ? `“${esc(agent.name || 'Presenter')}” has no portrait` : 'no presenter is selected'}.</strong><div class="small" style="margin-top:2px">Choose a presenter with a portrait in the Presenter step so their image is included first in every presenter pair.</div></div></div>` : ''}
      ${entries.length
        ? `<div class="anchor-preview-list mt-3">${groupsHtml}</div>`
        : `<div class="empty mt-3" style="padding:24px 16px"><div class="empty-icon">${icon('image')}</div><h3>No anchor pairs to review</h3><p>Add property photos and arrange them in Reference Images by Category to build the START → END mapping.</p></div>`}`;
    return scriptSectionHtml('anchor-preview', 'Review & Anchor Mapping Preview', summary, body, { className: 'anchor-preview-section' });
  }

  function stepScript() {
    // Safety check: ensure we have a valid property
    const property = currentProperty();
    if (!property) {
      const sections = [
        { key: 'video-settings', html: videoSettingsCard() },
        { key: 'system-instruction', html: systemInstructionSection() },
        { key: 'system-prompts', html: systemPromptManagerHtml() },
      ];
      return `<div class="system-instruction-only">
        ${scriptSectionsToolbar(sections.map((item) => item.key))}
        <div class="script-sections mt-3">
          ${sections.map((item) => item.html).join('')}
        </div>
        <p class="small muted mt-3">Property data is still loading. Please wait…</p>
      </div>`;
    }

    const photos = property.photos || [];
    // Ensure every photo has an entry so users can rearrange images within categories
    ensureImageOrder(photos);
    const groups = photos.length ? categoryGroupsOrdered() : [];
    const sections = [
      { key: 'video-settings', html: videoSettingsCard() },
      { key: 'system-instruction', html: systemInstructionSection() },
      { key: 'system-prompts', html: systemPromptManagerHtml() },
      { key: 'reference-images', html: referenceImagesSection(photos, groups) },
      { key: 'anchor-preview', html: anchorPreviewSection() },
    ];
    return `<div class="system-instruction-only">
      ${scriptSectionsToolbar(sections.map((item) => item.key))}
      <div class="script-sections mt-3">
        ${sections.map((item) => item.html).join('')}
      </div>
    </div>`;
  }

function stepVoice() {
    const entries = allSubclips();
    const presenterMode = presenterVisibilityOn() && project.script.settings.presenterMode !== false;
    const ready = entries.filter((e) => project.audio[e.id]?.url).length;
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
          <p class="wizard-desc" style="margin-bottom:0">Every anchor-paired sub-clip has its own concise narration line, timed to close as the camera finishes the transition into its END image. Generate AI voice from the sub-clip’s script, record in the browser, or upload pre-recorded audio. Each rendered sub-clip is locked to 5–8 whole seconds; presenter scenes carve a silent lead and short tail inside that window.</p>
        </div>
        <div class="page-actions">
          <span class="badge ${ready === entries.length && entries.length ? 'completed' : 'draft'}">${ready}/${entries.length} narrated</span>
          <button class="btn btn-accent" data-tts-all ${ttsReady && entries.length ? '' : 'disabled'}>${icon('sparkles')} Generate AI voice</button>
        </div>
      </div>

      ${
        presenterMode
          ? `<div class="callout info mt-3">${icon('mic')} In lip-sync mode every presenter sub-clip needs audio. Sub-clips marked <strong>B-roll</strong> can stay silent. Uploaded recordings longer than 30 seconds are trimmed; aim for each sub-clip’s narration window.</div>`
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
          <p class="small muted" style="margin:4px 0 0">Sub-clip length is locked to 5–8 whole seconds. In presenter sub-clips the voiceover starts after a silent walk-in and the clip holds for a short tail after the last word — both are carved inside the locked clip window, so the narration must fit the remaining speech seconds.</p>
        </div>
        <div class="config-grid mt-2">
          <label class="field">
            <span class="label">Walk-in before speech (seconds)</span>
            <input class="input" type="number" min="0" max="5" step="0.1" value="${esc(walkLead)}" data-setting="walkLead" />
            <span class="hint">Silent time for the presenter to enter and face the room (inside the sub-clip).</span>
          </label>
          <label class="field">
            <span class="label">Walk-out after speech (seconds)</span>
            <input class="input" type="number" min="0" max="5" step="0.1" value="${esc(walkTail)}" data-setting="walkTail" />
            <span class="hint">Time to settle in the space before the sub-clip ends (inside the sub-clip).</span>
          </label>
        </div>
      </div>

      ${
        entries.length
          ? `<div class="mt-3">${entries.map((entry, index) => voiceRow(entry, index)).join('')}</div>`
          : `<div class="empty mt-3">
              <div class="empty-icon">${icon('mic')}</div>
              <h3>No sub-clips to narrate</h3>
              <p>Generate or add scenes in the Script step first.</p>
              <button class="btn" data-step="4">Go to script ${icon('right')}</button>
            </div>`
      }
    `;
  }

  function voiceRow(entry, index) {
    if (!entry) return '';
    const { scene, sub } = entry;
    const subId = sub.id;
    const audio = project.audio[subId];
    const active = state.recScene === subId && state.recorder;
    const synthing = state.tts.has(subId);
    const presenter = subclipIsPresenter(scene, sub);
    const timing = walkTiming(scene, sub);
    const canTts = config?.features?.tts !== false && Boolean(String(sub.narration || '').trim());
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
          <div class="between"><span class="flex small" style="gap:6px"><span class="rec-dot"></span> Recording</span><span class="timer" data-rec-timer="${subId}">0.0s</span></div>
          <div class="level mt-2"><div class="level-fill" data-level="${subId}" style="width:0%"></div></div>
        </div>
        <button class="btn btn-danger btn-block" data-stop-rec>${icon('stop')} Stop &amp; use take</button>`;
    } else if (audio?.url) {
      side = `<div class="audio-box"><audio controls preload="metadata" src="${esc(audio.url)}"></audio></div>
        <button class="btn btn-sm btn-block" data-tts="${subId}" ${canTts ? '' : 'disabled'}>${icon('sparkles')} AI voice from script</button>
        <div class="flex" style="gap:6px">
          <button class="btn btn-sm grow" data-record="${subId}">${icon('mic')} Re-record</button>
          <button class="btn btn-sm" data-upload-audio="${subId}">${icon('upload')} Replace</button>
          <button class="btn btn-sm btn-icon btn-danger" data-remove-audio="${subId}" title="Remove audio">${icon('trash')}</button>
        </div>
        <span class="tiny faint">${esc(sourceLabel)}</span>`;
    } else {
      side = `<button class="btn btn-accent btn-block" data-record="${subId}">${icon('mic')} Record narration</button>
        <button class="btn btn-block" data-upload-audio="${subId}">${icon('upload')} Upload audio file</button>
        <button class="btn btn-block" data-tts="${subId}" ${canTts ? '' : 'disabled'}>${icon('sparkles')} Generate AI voice</button>
        <span class="tiny faint">WAV, MP3, M4A or WebM · or AI voice from the script</span>`;
    }

    return `<div class="voice-row" data-voice-row="${subId}">
      <div class="voice-script">
        <div class="flex wrap" style="gap:7px;align-items:center">
          <span class="scene-index">${entry.flatIndex + 1}</span>
          ${clipBadgeHtml(entry.flatIndex, entry.flatTotal)}
          ${scene.timestamp ? `<span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}
          <strong>${esc(scene.room)}</strong>
          <span class="tiny faint">sub-clip ${entry.subIndex + 1}/${entry.subTotal} · ${esc(subclipAnchorPair(scene, sub))}</span>
          <span class="badge ${presenter ? 'ready' : 'draft'}">${presenter ? 'lip-sync' : 'b-roll'}</span>
          ${
            audio?.url
              ? `<span class="badge completed">${icon('check')} ${esc(fmtDuration(audio.duration))}</span>`
              : presenter
                ? '<span class="badge queued">needs audio</span>'
                : ''
          }
        </div>
        <p class="mt-1" style="color:var(--ink-2);font-size:12.5px;line-height:1.5">${esc(sub.narration || 'No narration text for this sub-clip yet.')}</p>
        <p class="tiny faint" style="margin:4px 0 0">${presenter && timing.clip !== timing.speech ? `${timing.speech}s narration + ${timing.lead}s walk-in + ${timing.tail}s tail = ${timing.clip}s sub-clip` : `${timing.speech}s narration · ${timing.clip}s sub-clip`}</p>
      </div>
      <div class="voice-side">${side}</div>
    </div>`;
  }

  function stepGenerate() {
    const stats = projectStats(project);
    const entries = allSubclips();
    const active = controller.activeClips().length;
    const mock = Boolean(config?.mockMode);
    return `
      <div class="between wrap" style="align-items:flex-start;gap:14px">
        <div>
          <h2 class="wizard-title">Generate the sub-clips</h2>
          <p class="wizard-desc" style="margin-bottom:0">Each anchor-paired sub-clip renders as its own 5–8s clip, strictly one after another. Presenter sub-clips send the presenter portrait plus the START and END anchor images with timed narration so the presenter moves from the start perspective into the end perspective while speaking. B-roll sub-clips send their START and END anchors as references (single-image hold clips use the image directly).</p>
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
      ${project.paused ? `<div class="callout warn mt-3">${icon('pause')} Generation is paused. Running provider jobs continue in the background; resume to keep polling and continue down the queue.</div>` : ''}

      <div class="gen-toolbar mt-3">
        <div class="grow">
          <div class="between" style="margin-bottom:6px">
            <span class="small" style="font-weight:650" data-gen-count>${stats.done} of ${stats.total} sub-clips complete${stats.failed ? ` · ${stats.failed} failed` : ''}</span>
            <span class="tiny faint">${esc(project.script.settings.resolution)} · ${esc(project.script.settings.aspectRatio)} · sequential · ${esc(voiceProviderInfo().modeLabel)} voice</span>
          </div>
          <div class="progress-bar"><span data-gen-progress style="width:${stats.percent}%"></span></div>
        </div>
        <button class="btn btn-accent" data-start>${icon('sparkles')} ${stats.done ? 'Continue' : 'Generate all'}</button>
      </div>

      ${
        entries.length
          ? `<div class="clip-grid">${entries.map((entry, index) => clipCard(entry, index)).join('')}</div>`
          : `<div class="empty mt-3">
              <div class="empty-icon">${icon('film')}</div>
              <h3>No sub-clips yet</h3>
              <p>Add scenes, images and narration before generating clips.</p>
              <button class="btn" data-step="4">Go to script ${icon('right')}</button>
            </div>`
      }
    `;
  }

  function clipCard(entry, index) {
    if (!entry) return '';
    const { scene, sub } = entry;
    const subId = sub.id;
    const clip = project.clips[subId];
    const status = clip?.status || 'pending';
    const presenter = subclipIsPresenter(scene, sub);
    const property = currentProperty();
    const agent = currentAgent();
    const photos = property?.photos || [];
    const anchorIndexes = attachedSubclipIndexes(scene, sub);
    const refs = subclipAnchorRefs(scene, sub);
    const startIdx = anchorIndex(sub.startPhotoIndex);
    const endIdx = anchorIndex(sub.endPhotoIndex);
    const startPhoto = startIdx != null ? photos[startIdx] : null;
    const endPhoto = endIdx != null ? photos[endIdx] : null;
    // Strict references: only this sub-clip's START/END anchors may preview
    // (plus the presenter portrait for lip-sync sub-clips).
    const preview = presenter ? agent?.image || startPhoto || endPhoto : startPhoto || endPhoto;
    const categories = sceneCategories(anchorIndexes);
    const voice = voiceProviderInfo();
    const timing = walkTiming(scene, sub);
    const editing = state.editingClip === subId;
    const stale = Boolean(clip?.stale);
    const active = ACTIVE_STATUSES.includes(status);
    const canCancel = active;
    const canRetry = ['failed', 'nsfw', 'canceled'].includes(status);
    const isMockDone = clip?.mock && status === 'completed' && !clip.videoUrl;
    const generateLabel = clip?.videoUrl ? 'Regenerate sub-clip' : 'Generate sub-clip';
    const totalClips = allSubclips().length;
    const clipNumber = entry.flatIndex + 1;
    const seqChip = active
      ? '<span class="chip clip-seq-chip" data-clip-seq="generating">' + icon('sparkles') + ' Generating now · Clip ' + clipNumber + ' of ' + totalClips + '</span>'
      : status === 'completed'
        ? '<span class="chip ok clip-seq-chip" data-clip-seq="generated">' + icon('check') + ' Generated · Clip ' + clipNumber + ' of ' + totalClips + '</span>'
        : !clip
          ? '<span class="chip clip-seq-chip" data-clip-seq="waiting">' + icon('clock') + ' ' + (clipNumber === 1 ? 'First up' : 'Up next · after clip ' + (clipNumber - 1)) + ' · Clip ' + clipNumber + ' of ' + totalClips + '</span>'
          : '';
    const availableForAnchors = [...new Set([
      ...anchorIndexes,
      ...[startIdx, endIdx].filter((i) => i != null && i >= 0 && photos[i]),
      ...scenePhotoList(scene).filter((i) => photos[i]),
    ])];

    return `<article class="clip-card${active ? ' is-generating' : ''}${status === 'completed' ? ' is-generated' : ''}" data-clip="${subId}" data-clip-status="${esc(status)}">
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
            <div class="clip-room truncate">${clipNumber}. ${esc(scene.room)} ${clipBadgeHtml(entry.flatIndex, entry.flatTotal)} <span class="tiny faint">sub-clip ${entry.subIndex + 1}/${entry.subTotal}</span>${scene.timestamp ? ` <span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}</div>
            <div class="tiny muted truncate" title="${esc(subclipAnchorPair(scene, sub))}">${esc(refs.start || 'No start')} → ${esc(refs.end || 'No end')}</div>
            ${scene.direction ? `<div class="tiny muted truncate" title="${esc(scene.direction)}">${esc(scene.direction)}</div>` : ''}
            <div class="clip-narr">${esc(sub.narration || '')}</div>
          </div>
          <button class="btn btn-sm btn-icon btn-ghost" data-edit-clip="${subId}" aria-pressed="${editing ? 'true' : 'false'}" title="${editing ? 'Close sub-clip editor' : 'Edit sub-clip details'}">${icon(editing ? 'x' : 'edit')}</button>
        </div>
        ${categories.length
          ? `<div class="scene-cats clip-cats">${categories.map((label) => `<span class="scene-cat">${esc(label)}</span>`).join('')}</div>`
          : ''}
        ${anchorIndexes.length || (presenter && agent?.image)
          ? `<div class="scene-cats clip-cats clip-image-cats">${presenter && agent?.image ? `<span class="scene-cat image-ref presenter-ref-chip" title="Presenter identity reference — sent first to the video agent"><img class="presenter-ref-thumb" src="${esc(agent.image)}" alt="" loading="lazy" />${esc(`Presenter ref — ${agent.name || 'Presenter'}`)}</span>` : ''}${startPhoto ? `<span class="scene-cat image-ref" title="START anchor image"><img class="presenter-ref-thumb" src="${esc(startPhoto)}" alt="" loading="lazy" />START · ${esc(refs.start || propertyPhotoTitle(startIdx))}</span>` : ''}${endPhoto && endIdx !== startIdx ? `<span class="scene-cat image-ref" title="END anchor image"><img class="presenter-ref-thumb" src="${esc(endPhoto)}" alt="" loading="lazy" />END · ${esc(refs.end || propertyPhotoTitle(endIdx))}</span>` : ''}</div>`
          : ''}
        <div class="clip-foot">
          <div class="flex wrap" style="gap:5px">
            <span class="chip">${presenter ? icon('mic') + ' Presenter walkthrough' : icon('video') + ' B-roll'}</span>
            <span class="chip" title="${presenter ? `${timing.speech}s narration + ${timing.lead}s walk-in + ${timing.tail}s tail inside a ${timing.clip}s clip` : `${timing.speech}s narration · ${timing.clip}s clip`}">${esc(timing.clip)}s sub-clip</span>
            <span class="chip" title="${esc(voice.label)}">${icon('mic')} ${esc(voice.modeLabel)} · ${esc(voice.provider)}</span>
            ${seqChip}
            ${stale ? `<span class="chip warn">${icon('refresh')} Needs render</span>` : ''}
          </div>
          <div class="flex wrap" style="gap:4px">
            ${canCancel ? `<button class="btn btn-sm" data-cancel-job="${subId}">Cancel</button>` : ''}
            <button class="btn btn-sm ${clip?.videoUrl ? '' : 'btn-accent'}" data-generate-clip="${subId}" ${active ? 'disabled' : ''}>${icon('sparkles')} ${generateLabel}</button>
            ${canRetry ? `<button class="btn btn-sm" data-retry-scene="${subId}">${icon('refresh')} Retry</button>` : ''}
            ${clip?.videoUrl ? `<a class="btn btn-sm btn-icon" href="${esc(clip.videoUrl)}" target="_blank" rel="noopener" title="Open clip">${icon('external')}</a>` : ''}
            ${isMockDone ? '<span class="tiny faint">Simulated render</span>' : ''}
          </div>
        </div>
        ${clip?.error ? `<div class="callout warn mt-2" style="font-size:11px">${icon('alert')} ${esc(clip.error)}</div>` : ''}
        ${editing
          ? `<div class="clip-edit">
              <label class="field">
                <span class="label">Room</span>
                <input class="input input-sm" data-clip-field="room" data-clip-id="${subId}" value="${esc(scene.room)}" />
              </label>
              <label class="field">
                <span class="label">Narration</span>
                <textarea class="textarea" rows="3" data-clip-field="narration" data-clip-id="${subId}">${esc(sub.narration || '')}</textarea>
              </label>
              <label class="field">
                <span class="label">Visual direction <span class="tiny faint">— brief, START → END only</span></span>
                <textarea class="textarea" rows="2" data-clip-field="visualPrompt" data-clip-id="${subId}">${esc(sub.visualPrompt || '')}</textarea>
              </label>
              <div class="clip-edit-row">
                <label class="field">
                  <span class="label">Start image</span>
                  <select class="select select-sm" data-clip-field="startPhotoIndex" data-clip-id="${subId}" ${availableForAnchors.length ? '' : 'disabled'}>
                    ${availableForAnchors.length
                      ? availableForAnchors.map((i) => `<option value="${i}" ${anchorIndex(sub.startPhotoIndex) === i ? 'selected' : ''}>${esc(propertyPhotoTitle(i))}</option>`).join('')
                      : '<option value="">No images</option>'}
                  </select>
                </label>
                <label class="field">
                  <span class="label">End image</span>
                  <select class="select select-sm" data-clip-field="endPhotoIndex" data-clip-id="${subId}" ${availableForAnchors.length ? '' : 'disabled'}>
                    ${availableForAnchors.length
                      ? availableForAnchors.map((i) => `<option value="${i}" ${anchorIndex(sub.endPhotoIndex) === i ? 'selected' : ''}>${esc(propertyPhotoTitle(i))}</option>`).join('')
                      : '<option value="">No images</option>'}
                  </select>
                </label>
              </div>
              <label class="field">
                <span class="label">Important details <span class="tiny faint">— must appear (scene-wide)</span></span>
                <textarea class="textarea" rows="2" data-clip-field="important" data-clip-id="${subId}" placeholder="White shaker cabinets; stone island…">${esc(scene.important || '')}</textarea>
              </label>
              ${scene.timestamp || scene.direction
                ? `<label class="field">
                    <span class="label">Directorial beat${scene.timestamp ? ` <span class="tiny faint">${esc(scene.timestamp)}</span>` : ''}</span>
                    <textarea class="textarea" rows="2" data-clip-field="direction" data-clip-id="${subId}" placeholder="Anchor frame… slow pan… adjoining flow… hallway exit…">${esc(scene.direction || '')}</textarea>
                  </label>`
                : ''}
              <label class="field">
                <span class="label">Negative prompt <span class="tiny faint">— avoid (scene-wide)</span></span>
                <textarea class="textarea mono" rows="2" data-clip-field="negatives" data-clip-id="${subId}">${esc(sceneNegatives(scene))}</textarea>
              </label>
              <div class="clip-edit-row">
                <label class="field">
                  <span class="label">Camera move</span>
                  <input class="input input-sm" data-clip-field="camera" data-clip-id="${subId}" value="${esc(scene.camera || '')}" placeholder="slow forward glide" />
                </label>
                <label class="field" style="max-width:138px">
                  <span class="label">Clip secs (${SUB_CLIP_MIN_SECONDS}–${SUB_CLIP_MAX_SECONDS})</span>
                  <input class="input input-sm" type="number" min="${SUB_CLIP_MIN_SECONDS}" max="${SUB_CLIP_MAX_SECONDS}" step="1" data-clip-field="duration" data-clip-id="${subId}" value="${esc(wholeSubclipSeconds(sub.duration ?? scene.duration ?? project.script.settings.duration, project.script.settings.duration))}" />
                </label>
              </div>
              <details class="video-agent-prompt">
                <summary>${icon('sparkles')} Full prompt sent to the video agent</summary>
                <textarea class="textarea mono" rows="6" readonly data-video-prompt="${subId}">${esc(videoPromptFor(scene, sub))}</textarea>
              </details>
              <div class="callout info" style="font-size:11px">${icon('info')} Editing marks this sub-clip stale. Use <strong>Regenerate sub-clip</strong> to re-render only this sub-clip.</div>
            </div>`
          : ''}
      </div>
    </article>`;
  }

  function stepExport() {
    const stats = projectStats(project);
    const entries = allSubclips();
    const property = currentProperty();
    const stitched = project.stitched;
    const videoEntries = entries.filter((e) => project.clips[e.id]?.videoUrl);
    const canStitch = videoEntries.length >= 2;
    const totalDuration = entries.reduce((sum, e) => sum + (Number(project.clips[e.id]?.duration || clipDurationFor(e.scene, e.sub)) || 0), 0);

    return `
      <div class="between wrap" style="align-items:flex-start;gap:14px">
        <div>
          <h2 class="wizard-title">Review &amp; export</h2>
          <p class="wizard-desc" style="margin-bottom:0">Stitch the sequential sub-clips into one continuous tour, or download each sub-clip. The final file is rendered on the server with ffmpeg.</p>
        </div>
        <div class="page-actions">
          <button class="btn" data-download-project>${icon('download')} Project JSON</button>
        </div>
      </div>

      <div class="stats" style="grid-template-columns:repeat(4,minmax(0,1fr));margin:18px 0 20px">
        <div class="stat accent"><div class="stat-label">Sub-clips</div><div class="stat-value">${stats.total}</div></div>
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
              <div class="grow small">${canStitch ? `${videoEntries.length} rendered sub-clips are ready to stitch in sequence.` : 'At least two rendered sub-clips with video files are needed to stitch a tour.'}</div>
              <button class="btn btn-accent" data-stitch ${canStitch ? '' : 'disabled'}>${icon('scissors')} Stitch final tour</button>
            </div>`
      }

      ${
        !config?.features?.stitch
          ? `<div class="callout warn mt-2">${icon('alert')} ffmpeg is not installed on this server, so stitching will return an error. Install it (<span class="code">sudo apt-get install -y ffmpeg</span>) and restart the server. You can still download each clip below.</div>`
          : ''
      }

      <h3 class="section-title mt-4 mb-2">Sub-clip timeline</h3>
      <div class="timeline">
        ${entries
          .map((entry, index) => {
            const { scene, sub } = entry;
            const clip = project.clips[sub.id];
            const presenter = subclipIsPresenter(scene, sub);
            const propertyPhotos = property?.photos || [];
            const photos = propertyPhotos;
            const startIdx = anchorIndex(sub.startPhotoIndex);
            const endIdx = anchorIndex(sub.endPhotoIndex);
            const startPhoto = startIdx != null ? photos[startIdx] : null;
            const endPhoto = endIdx != null ? photos[endIdx] : null;
            const thumb = clip?.posterUrl || (presenter ? currentAgent()?.image || startPhoto : startPhoto) || endPhoto;
            const refs = subclipAnchorRefs(scene, sub);
            const timing = walkTiming(scene, sub);
            const sceneItems = entries.filter((e) => e.scene.id === scene.id);
            const sceneFirst = sceneItems[0]?.id === sub.id;
            const sceneIndex = scenes().findIndex((s) => s.id === scene.id);
            return `<div class="timeline-row" data-timeline="${sub.id}">
              <div class="timeline-reorder">
                ${sceneFirst
                  ? `<button class="btn btn-sm btn-icon btn-ghost" data-move-scene="${scene.id}:up" ${sceneIndex === 0 ? 'disabled' : ''} title="Move scene up">${icon('up')}</button>
                     <button class="btn btn-sm btn-icon btn-ghost" data-move-scene="${scene.id}:down" ${sceneIndex === scenes().length - 1 ? 'disabled' : ''} title="Move scene down">${icon('down')}</button>`
                  : ''}
              </div>
              <div class="timeline-thumb">
                ${thumb ? `<img src="${esc(thumb)}" alt="" />` : ''}
                <span class="num">${entry.flatIndex + 1}</span>
              </div>
              <div class="grow">
                <div class="clip-room">${esc(scene.room)} <span class="tiny faint">sub-clip ${entry.subIndex + 1}/${entry.subTotal} · ${esc(refs.start || '?')} → ${esc(refs.end || '?')}</span>${scene.timestamp ? ` <span class="chip timestamp-chip" title="Timestamped segment of the 30-second directorial sequence">${icon('clock')} ${esc(scene.timestamp)}</span>` : ''}</div>
                <div class="small muted truncate">${esc(sub.narration || '')}</div>
                <div class="flex wrap mt-1" style="gap:5px">
                  ${statusBadge(clip?.status || 'pending', { mock: clip?.mock })}
                  <span class="chip">${esc(timing.clip)}s sub-clip</span>
                  ${project.audio[sub.id]?.url ? `<span class="chip">${icon('music')} narrated</span>` : ''}
                </div>
              </div>
              <div class="row-actions flex" style="gap:5px">
                ${clip?.videoUrl ? `<a class="btn btn-sm" href="${esc(clip.videoUrl)}" target="_blank" rel="noopener" download>${icon('download')} Clip</a>` : ''}
                ${['failed', 'nsfw', 'canceled'].includes(clip?.status) ? `<button class="btn btn-sm" data-retry-scene="${sub.id}">${icon('refresh')} Retry</button>` : ''}
              </div>
            </div>`;
          })
          .join('') || '<p class="small muted">No sub-clips yet.</p>'}
      </div>
    `;
  }

  function refreshGenerationUI() {
    if (state.step !== 6) return;

    const stats = projectStats(project);
    const count = root.querySelector('[data-gen-count]');
    if (count) count.textContent = `${stats.done} of ${stats.total} sub-clips complete${stats.failed ? ` · ${stats.failed} failed` : ''}`;
    const progress = root.querySelector('[data-gen-progress]');
    if (progress) progress.style.width = `${stats.percent}%`;

    for (const entry of allSubclips()) {
      // Never replace the card the user is editing — it would steal focus.
      if (state.editingClip === entry.id) continue;
      const el = root.querySelector(`[data-clip="${entry.id}"]`);
      if (el) {
        const temp = document.createElement('div');
        temp.innerHTML = clipCard(entry, entry.flatIndex);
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
    const hadClip = allSubclips().some((e) => e.scene.id === scene.id && project.clips[e.id]);
    const approved = scenePhotoList(scene).filter((i) => i !== next);
    approved.unshift(next);
    scene.photoIndexes = approved;
    scene.photoIndex = next;
    scene.photoLabel = propertyPhotoLabel(next);
    syncSceneSubclips(scene);
    refreshSceneCard(scene);
    await save();
    if (hadClip) toast('Reference order changed. Affected sub-clips will be regenerated when you start generation again.', 'info', 6000);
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
    // Rebuild the scene's sequential anchor pairs for its new image list;
    // unchanged pairs keep their text, audio and rendered clip.
    syncSceneSubclips(scene);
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
    syncSceneSubclips(scene);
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

  async function setClipPrimary(clipId, index) {
    const entry = findClipEntry(clipId);
    const i = Number(index);
    const photos = currentProperty()?.photos || [];
    if (!entry || !Number.isInteger(i) || !photos[i]) return;
    const { scene, sub } = entry;
    const approved = scenePhotoList(scene);
    if (!approved.includes(i)) approved.push(i);
    scene.photoIndexes = approved;
    scene.photoIndex = i;
    scene.photoLabel = propertyPhotoLabel(i);
    // The picked image becomes this sub-clip's START anchor.
    sub.startPhotoIndex = i;
    if (project.clips[sub.id]) {
      project.clips[sub.id].stale = true;
      project.clips[sub.id].updatedAt = new Date().toISOString();
    }
    await save();
    paint();
  }

  // Render one sub-clip independently from the queue.
  async function generateSingleClip(clipId) {
    const entry = findClipEntry(clipId);
    if (!entry) return;
    const { scene, sub } = entry;
    if (!String(sub.narration || '').trim()) {
      state.editingClip = sub.id;
      paint();
      return toast('Add narration to this sub-clip before generating its clip.', 'err', 6000);
    }
    if (subclipIsPresenter(scene, sub) && !project.audio[sub.id]?.url) {
      return toast('This is a lip-sync sub-clip. Generate or record narration for it in the Voice step first.', 'info', 8000);
    }
    state.editingClip = null;
    await controller.submitOne(sub.id);
  }

  function sceneHasRenderedClips(scene) {
    return Boolean(scene) && sceneSubclips(scene).some((sub) => project.clips?.[sub.id]);
  }

  function notifyImageOrderChanged(hadClip) {
    if (hadClip) {
      toast('Image order changed. Sub-clips rebuild around the new anchor order; affected rendered clips will need re-rendering.', 'info', 6000);
    }
  }

  async function shiftScenePhoto(sceneId, photoIndex, direction) {
    const scene = findScene(sceneId);
    const i = Number(photoIndex);
    if (!scene || !Number.isInteger(i)) return false;
    const list = scenePhotoList(scene);
    const from = list.indexOf(i);
    if (from < 0) return false;
    const to = direction === 'left' || direction === 'up' ? from - 1 : from + 1;
    if (to < 0 || to >= list.length) return false;
    const hadClip = sceneHasRenderedClips(scene);
    [list[from], list[to]] = [list[to], list[from]];
    scene.photoIndexes = list;
    syncScenePrimary(scene);
    await save();
    paintStepBodyOnly();
    notifyImageOrderChanged(hadClip);
    return true;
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

  async function moveImagePosition(from, to, after) {
    const photos = currentProperty()?.photos || [];
    const order = ensureImageOrder(photos);
    if (from === to || order.length <= 1) return;
    const fromIdx = order.indexOf(from);
    if (fromIdx < 0) return;
    const without = order.filter((x) => x !== from);
    let insertAt = without.length;
    if (after && without.includes(to)) {
      insertAt = without.indexOf(to) + 1;
    } else if (!after && without.includes(to)) {
      insertAt = without.indexOf(to);
    }
    without.splice(insertAt, 0, from);
    project.script.settings.imageOrder = without;
    refreshScenePlanAfterOrderChange();
    await save();
    paintStepBodyOnly();
  }

  async function moveScenePhoto(fromId, index, toId, options = {}) {
    if (!fromId || !toId) return false;
    const from = findScene(fromId);
    const to = findScene(toId);
    const i = Number(index);
    if (!from || !to || !Number.isInteger(i)) return false;
    const fromList = scenePhotoList(from);
    if (!fromList.includes(i)) return false;
    const before = options.beforePhotoIndex != null ? Number(options.beforePhotoIndex) : null;
    const after = options.afterPhotoIndex != null ? Number(options.afterPhotoIndex) : null;
    const toEnd = Boolean(options.toEnd);
    if (fromId === toId) {
      const remaining = fromList.slice();
      remaining.splice(remaining.indexOf(i), 1);
      let insertAt;
      if (before != null && remaining.includes(before)) insertAt = remaining.indexOf(before);
      else if (after != null && remaining.includes(after)) insertAt = remaining.indexOf(after) + 1;
      else if (toEnd) insertAt = remaining.length;
      else return false;
      remaining.splice(insertAt, 0, i);
      if (remaining.join(',') === fromList.join(',')) return false;
      const hadClip = sceneHasRenderedClips(from);
      from.photoIndexes = remaining;
      syncScenePrimary(from);
      await save();
      paintStepBodyOnly();
      notifyImageOrderChanged(hadClip);
      return true;
    }
    const hadClip = sceneHasRenderedClips(from) || sceneHasRenderedClips(to);
    const source = fromList.filter((n) => n !== i);
    const target = scenePhotoList(to).filter((n) => n !== i);
    let insertAt = target.length;
    if (before != null && target.includes(before)) insertAt = target.indexOf(before);
    else if (after != null && target.includes(after)) insertAt = target.indexOf(after) + 1;
    target.splice(insertAt, 0, i);
    from.photoIndexes = source;
    to.photoIndexes = target;
    syncScenePrimary(from);
    syncScenePrimary(to);
    await save();
    paintStepBodyOnly();
    notifyImageOrderChanged(hadClip);
    return true;
  }

  async function rebuildScenePlan() {
    buildScenePlan({ count: project.script.settings.sceneCount, duration: project.script.settings.duration, preserveText: true });
    state.scriptReview = false;
    await save();
    paint();
    toast('Scene groups re-assigned from the ordered reference images.', 'ok');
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
    if (!(await confirmDialog({ title: 'Delete this scene?', message: 'Its sub-clips, narration audio references and generated clips will be removed.', confirmLabel: 'Delete scene', danger: true }))) return;
    const scene = findScene(id);
    if (scene) {
      sceneSubclips(scene).forEach((sub) => {
        delete project.clips[sub.id];
        delete project.audio[sub.id];
      });
    }
    delete project.clips[id];
    delete project.audio[id];
    project.script.scenes = scenes().filter((s) => s.id !== id);
    await save();
    paint();
  }

  async function stitchTour() {
    const urls = allSubclips().map((e) => project.clips[e.id]?.videoUrl).filter(Boolean);
    if (urls.length < 2) return toast('At least two rendered sub-clips are needed', 'err');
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

  function downloadProject() {
    downloadText(`${safeFileName(project.title)}.json`, JSON.stringify(project, null, 2), 'application/json');
  }

  // ── Event wiring (attached once per mount) ───────────────────────────
  root.addEventListener('click', async (e) => {
    if (e.target.closest('[data-script-expand-all]')) {
      const keys = [...root.querySelectorAll('[data-toggle-script-section]')]
        .map((btn) => btn.dataset.toggleScriptSection || '')
        .filter(Boolean);
      state.expandedScriptSections = new Set(keys);
      paintStepBodyOnly();
      return;
    }

    if (e.target.closest('[data-script-collapse-all]')) {
      state.expandedScriptSections = new Set();
      paintStepBodyOnly();
      return;
    }

    const toggleScriptSectionBtn = e.target.closest('[data-toggle-script-section]');
    if (toggleScriptSectionBtn) {
      const key = toggleScriptSectionBtn.dataset.toggleScriptSection || '';
      if (!key) return;
      const expanded = new Set(state.expandedScriptSections instanceof Set ? state.expandedScriptSections : []);
      if (expanded.has(key)) expanded.delete(key);
      else expanded.add(key);
      state.expandedScriptSections = expanded;
      paintStepBodyOnly();
      return;
    }

    if (e.target.closest('[data-category-expand-all]')) {
      state.expandedCategories = new Set(categoryGroupsOrdered().map(([label]) => label));
      paintStepBodyOnly();
      return;
    }

    if (e.target.closest('[data-category-collapse-all]')) {
      state.expandedCategories = new Set();
      paintStepBodyOnly();
      return;
    }

    const toggleCategoryBtn = e.target.closest('[data-toggle-category]');
    if (toggleCategoryBtn) {
      const label = toggleCategoryBtn.dataset.toggleCategory || '';
      if (!label) return;
      const expanded = new Set(state.expandedCategories instanceof Set ? state.expandedCategories : []);
      if (expanded.has(label)) expanded.delete(label);
      else expanded.add(label);
      state.expandedCategories = expanded;
      paintStepBodyOnly();
      return;
    }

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

    if (e.target.closest('[data-new-system-prompt]')) {
      state.showSystemPromptForm = true;
      state.editingSystemPromptId = null;
      state.systemPromptName = '';
      state.systemPromptDraft = '';
      paintStepBodyOnly();
      root.querySelector('[data-system-prompt-name]')?.focus();
      return;
    }

    const editSystemPromptBtn = e.target.closest('[data-edit-system-prompt]');
    if (editSystemPromptBtn) {
      const id = editSystemPromptBtn.dataset.editSystemPrompt || '';
      const prompt = systemPromptList().find((item) => item.id === id);
      if (!prompt) return toast('That saved system prompt no longer exists.', 'err');
      state.showSystemPromptForm = true;
      state.editingSystemPromptId = prompt.id;
      state.systemPromptName = prompt.name;
      state.systemPromptDraft = prompt.prompt;
      paintStepBodyOnly();
      root.querySelector('[data-system-prompt-draft]')?.focus();
      return;
    }

    if (e.target.closest('[data-cancel-system-prompt]')) {
      state.showSystemPromptForm = false;
      state.editingSystemPromptId = null;
      state.systemPromptName = '';
      state.systemPromptDraft = '';
      paintStepBodyOnly();
      return;
    }

    if (e.target.closest('[data-save-system-prompt]')) {
      const nameInput = root.querySelector('[data-system-prompt-name]');
      const draftInput = root.querySelector('[data-system-prompt-draft]');
      const name = cleanSystemPromptName(nameInput ? nameInput.value : state.systemPromptName);
      const text = cleanSystemPromptText(draftInput ? draftInput.value : state.systemPromptDraft);
      if (!name) {
        toast('Give this system prompt a name before saving.', 'warn', 5000);
        nameInput?.focus();
        return;
      }
      if (!text) {
        toast('Write the custom system prompt text before saving.', 'warn', 5000);
        draftInput?.focus();
        return;
      }
      const prompts = systemPromptList();
      const editingId = state.editingSystemPromptId || '';
      const currentlySelectedId = project.script.settings.systemInstructionMode === 'custom'
        ? String(project.script.settings.systemPromptId || '')
        : '';
      let saved = null;
      if (editingId) {
        const index = prompts.findIndex((item) => item.id === editingId);
        if (index >= 0) {
          saved = { ...prompts[index], name, prompt: text };
          prompts[index] = saved;
        }
      }
      const isNew = !saved;
      if (!saved) {
        saved = { id: `prompt-${uid()}`, name, prompt: text };
        prompts.push(saved);
      }
      const nextSelectedId = isNew || currentlySelectedId === saved.id ? saved.id : currentlySelectedId;
      await persistSystemPromptState(prompts, nextSelectedId);
      state.showSystemPromptForm = false;
      state.editingSystemPromptId = null;
      state.systemPromptName = '';
      state.systemPromptDraft = '';
      paintStepBodyOnly();
      toast(
        nextSelectedId === saved.id
          ? `Custom system prompt “${saved.name}” saved and selected — it overrides the default for OpenRouter requests.`
          : `Custom system prompt “${saved.name}” saved.`,
        'ok'
      );
      return;
    }

    const selectSystemPromptBtn = e.target.closest('[data-select-system-prompt]');
    if (selectSystemPromptBtn) {
      const id = selectSystemPromptBtn.dataset.selectSystemPrompt || '';
      const prompts = systemPromptList();
      if (id && !prompts.some((item) => item.id === id)) return;
      await persistSystemPromptState(prompts, id);
      state.showSystemPromptForm = false;
      state.editingSystemPromptId = null;
      state.systemPromptName = '';
      state.systemPromptDraft = '';
      paintStepBodyOnly();
      const chosen = prompts.find((item) => item.id === id);
      toast(
        chosen
          ? `Custom system prompt “${chosen.name}” selected — it overrides the default system instruction for OpenRouter requests.`
          : 'Built-in default system instruction active.',
        'ok'
      );
      return;
    }

    const deleteSystemPromptBtn = e.target.closest('[data-delete-system-prompt]');
    if (deleteSystemPromptBtn) {
      const id = deleteSystemPromptBtn.dataset.deleteSystemPrompt || '';
      const prompts = systemPromptList();
      const target = prompts.find((item) => item.id === id);
      if (!target) return;
      const confirmed = await confirmDialog({
        title: 'Delete custom system prompt',
        message: `Delete “${target.name}”? This cannot be undone.`,
        confirmLabel: 'Delete prompt',
        danger: true,
      });
      if (!confirmed) return;
      const wasSelected = project.script.settings.systemInstructionMode === 'custom'
        && String(project.script.settings.systemPromptId || '') === id;
      const currentSelectedId = wasSelected ? '' : String(project.script.settings.systemPromptId || '');
      const next = prompts.filter((item) => item.id !== id);
      await persistSystemPromptState(next, currentSelectedId);
      if (state.editingSystemPromptId === id) {
        state.showSystemPromptForm = false;
        state.editingSystemPromptId = null;
        state.systemPromptName = '';
        state.systemPromptDraft = '';
      }
      paintStepBodyOnly();
      toast(
        wasSelected
          ? `Deleted “${target.name}”. Built-in default system instruction is active.`
          : `Deleted “${target.name}”.`,
        'ok'
      );
      return;
    }

    if (e.target.closest('[data-save-system-instruction]')) {
      const area = root.querySelector('[data-system-instruction-custom]');
      const value = String(area ? area.value : state.systemInstructionDraft || '').trim();
      if (!value) {
        toast('Write a custom system instruction before saving — or reset to the built-in default.', 'warn', 6000);
        return;
      }
      project.script.settings.systemInstructionMode = 'custom';
      project.script.settings.systemInstructionCustom = value;
      state.systemInstructionDraft = value;
      await save();
      await saveAppSettings({ systemInstructionMode: 'custom', systemInstructionCustom: value });
      paintStepBodyOnly();
      toast('Custom system instruction saved and active. Mandatory guardrails stay appended.', 'ok');
      return;
    }

    if (e.target.closest('[data-reset-system-instruction]')) {
      project.script.settings.systemInstructionMode = 'default';
      project.script.settings.systemInstructionCustom = '';
      state.systemInstructionDraft = '';
      await save();
      await saveAppSettings({ systemInstructionMode: 'default', systemInstructionCustom: '' });
      paintStepBodyOnly();
      toast('Reset to the built-in default system instruction.', 'ok');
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

    const moveImageBtn = e.target.closest('[data-move-image]');
    if (moveImageBtn) {
      const photoIndex = Number(moveImageBtn.dataset.moveImage);
      const direction = moveImageBtn.dataset.direction;
      const photos = currentProperty()?.photos || [];
      const currentOrder = ensureImageOrder(photos);
      // Swap with the adjacent image within the same category group (as displayed).
      const groups = categoryGroupsOrdered();
      const group = groups.find(([, items]) => items.some((it) => it.index === photoIndex));
      if (!group) return;
      const items = group[1];
      const pos = items.findIndex((it) => it.index === photoIndex);
      if (pos < 0) return;
      const neighborPos = direction === 'left' ? pos - 1 : pos + 1;
      if (neighborPos < 0 || neighborPos >= items.length) return;
      const neighborIndex = items[neighborPos].index;
      const idx = currentOrder.indexOf(photoIndex);
      const nIdx = currentOrder.indexOf(neighborIndex);
      if (idx < 0 || nIdx < 0) return;
      [currentOrder[idx], currentOrder[nIdx]] = [currentOrder[nIdx], currentOrder[idx]];
      project.script.settings.imageOrder = currentOrder;
      refreshScenePlanAfterOrderChange();
      await save();
      paintStepBodyOnly();
      toast(`Image ${photoIndex + 1} moved to ${direction === 'left' ? 'previous' : 'next'} position in its category.`, 'ok');
      return;
    }

    const moveCategoryBtn = e.target.closest('[data-move-category]');
    if (moveCategoryBtn) {
      const label = moveCategoryBtn.dataset.moveCategory;
      const direction = moveCategoryBtn.dataset.direction;
      const currentGroups = categoryGroupsOrdered();
      const labels = currentGroups.map(([l]) => l);
      const from = labels.indexOf(label);
      if (from < 0) return;
      const to = direction === 'up' ? from - 1 : from + 1;
      if (to < 0 || to >= labels.length) return;
      [labels[from], labels[to]] = [labels[to], labels[from]];
      project.script.settings.categoryOrder = labels;
      refreshScenePlanAfterOrderChange();
      await save();
      paintStepBodyOnly();
      toast(`Category "${label}" moved ${direction === 'up' ? 'up' : 'down'}.`, 'ok');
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
    const shiftPhotoBtn = e.target.closest('[data-scene-photo-shift]');
    if (shiftPhotoBtn) {
      const [sceneId, index, direction] = shiftPhotoBtn.dataset.scenePhotoShift.split(':');
      return shiftScenePhoto(sceneId, Number(index), direction);
    }

    const copySubBtn = e.target.closest('[data-copy-subclip]');
    if (copySubBtn) {
      const entry = findClipEntry(copySubBtn.dataset.copySubclip);
      if (!entry) return;
      const { scene, sub } = entry;
      const text = [
        `${scene.room} — sub-clip ${entry.subIndex + 1}/${entry.subTotal} (${subclipAnchorPair(scene, sub)})`,
        '',
        sub.narration || '',
        '',
        sub.visualPrompt ? `Visual: ${sub.visualPrompt}` : '',
        scene.important ? `Important: ${scene.important}` : '',
        `Negative: ${sceneNegatives(scene)}`,
      ].filter(Boolean).join('\n');
      try {
        await navigator.clipboard.writeText(text);
        toast('Sub-clip copied.', 'ok');
      } catch {
        downloadText(`${safeFileName(`${scene.room || 'scene'}-subclip-${entry.subIndex + 1}`)}.txt`, text);
        toast('Clipboard unavailable; downloaded the sub-clip text instead.', 'info', 5000);
      }
      return;
    }

    const regenBtn = e.target.closest('[data-regenerate-subclip], [data-regenerate-scene]');
    if (regenBtn) {
      const id = regenBtn.dataset.regenerateSubclip || regenBtn.dataset.regenerateScene;
      return regenerateSubclip(id);
    }

    if (e.target.closest('[data-add-scene]')) {
      const photos = currentProperty()?.photos || [];
      const used = new Set(scenes().flatMap((scene) => scenePhotoList(scene)));
      const nextPhoto = photos.findIndex((_, i) => !used.has(i));
      const scene = {
        id: uid(),
        room: nextPhoto >= 0 ? propertyPhotoLabel(nextPhoto) : 'New room',
        narration: '',
        visualPrompt: '',
        important: '',
        negatives: defaultNegatives(),
        camera: 'slow forward glide',
        duration: wholeSubclipSeconds(project.script.settings.duration, SUB_CLIP_DEFAULT_SECONDS),
        presenter: undefined,
        photoIndex: nextPhoto >= 0 ? nextPhoto : null,
        photoIndexes: nextPhoto >= 0 ? [nextPhoto] : [],
        photoLabel: nextPhoto >= 0 ? propertyPhotoLabel(nextPhoto) : '',
      };
      syncSceneSubclips(scene);
      scenes().push(scene);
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
      if (!allSubclips().length) return toast('Add scenes first', 'err');
      const presenter = presenterVisibilityOn() && project.script.settings.presenterMode !== false;
      if (presenter) {
        const missing = allSubclips().filter((e) => subclipIsPresenter(e.scene, e.sub) && !project.audio[e.id]?.url);
        if (missing.length) {
          toast(`${missing.length} lip-sync sub-clip${missing.length === 1 ? '' : 's'} still need narration audio. Generate AI voice or record them first.`, 'info', 8000);
        }
        if (!currentAgent()?.image) {
          toast('The selected presenter has no portrait, so lip-sync sub-clips will fall back to property photos. Add a portrait for precise lip-sync.', 'info', 8000);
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
      for (const entry of allSubclips()) {
        if (['failed', 'nsfw', 'canceled'].includes(project.clips[entry.id]?.status)) delete project.clips[entry.id];
      }
      await save();
      return controller.start();
    }

    const cancelBtn = e.target.closest('[data-cancel-job]');
    if (cancelBtn) {
      const entry = findClipEntry(cancelBtn.dataset.cancelJob);
      const clip = entry ? project.clips[entry.id] : null;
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

    const sysCustomInput = e.target.closest('[data-system-instruction-custom]');
    if (sysCustomInput) {
      state.systemInstructionDraft = sysCustomInput.value;
      return;
    }

    const systemPromptNameInput = e.target.closest('[data-system-prompt-name]');
    if (systemPromptNameInput) {
      state.systemPromptName = systemPromptNameInput.value;
      return;
    }

    const systemPromptDraftInput = e.target.closest('[data-system-prompt-draft]');
    if (systemPromptDraftInput) {
      state.systemPromptDraft = systemPromptDraftInput.value;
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
      // The select pickers and presenter-visibility switch are handled on
      // change (they repaint dependent UI); never persist raw values here.
      if (['videoStyle', 'presenterVisible', 'resolution', 'scriptModel'].includes(key)) return;
      if (key === 'sceneCount' || key === 'imagesPerScene' || key === 'totalDuration') {
        const raw = String(setting.value ?? '').trim();
        if (raw === '') {
          project.script.settings[key] = null;
        } else {
          const n = Number(raw);
          if (!Number.isFinite(n)) return;
          if (key === 'sceneCount') project.script.settings[key] = clamp(Math.round(n), 1, 12);
          else project.script.settings[key] = Math.max(0, Math.round(n));
        }
        saveSoon();
        return;
      }
      if (['duration', 'walkLead', 'walkTail'].includes(key)) value = Number(value);
      if (key === 'duration') {
        value = wholeSubclipSeconds(value, SUB_CLIP_DEFAULT_SECONDS);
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

    const subField = e.target.closest('[data-sub-field]');
    if (subField) {
      const entry = findClipEntry(subField.dataset.subId);
      if (!entry) return;
      const { scene, sub } = entry;
      const key = subField.dataset.subField;
      if (key === 'duration') {
        sub.duration = wholeSubclipSeconds(subField.value, sub.duration || SUB_CLIP_DEFAULT_SECONDS);
        if (subField.value !== '' && !Number.isInteger(Number(subField.value))) subField.value = sub.duration;
        if (sceneSubclips(scene)[0]?.id === sub.id) scene.duration = sub.duration;
      } else if (key === 'narration') {
        sub.narration = subField.value;
        syncSceneNarration(scene);
        const badge = root.querySelector(`[data-sub-words="${sub.id}"]`);
        if (badge) {
          const info = subclipWordBadge(scene, sub);
          badge.textContent = info.text;
          badge.classList.toggle('warn', info.over);
        }
      } else if (key === 'visualPrompt') {
        sub.visualPrompt = subField.value;
      } else if (key === 'startPhotoIndex' || key === 'endPhotoIndex') {
        sub[key] = anchorIndex(subField.value);
      } else {
        return;
      }
      if (key !== 'narration') {
        const clip = project.clips[sub.id];
        if (clip) {
          clip.stale = true;
          clip.updatedAt = new Date().toISOString();
        }
        const anchorLabel = root.querySelector(`[data-subclip-card="${sub.id}"] .sub-anchor-label`);
        if (anchorLabel) {
          anchorLabel.textContent = subclipAnchorPair(scene, sub);
          anchorLabel.title = subclipAnchorPair(scene, sub);
        }
      }
      refreshVideoPrompt(scene, sub);
      saveSoon();
      return;
    }

    const clipField = e.target.closest('[data-clip-field]');
    if (clipField) {
      const entry = findClipEntry(clipField.dataset.clipId);
      if (!entry) return;
      const { scene, sub } = entry;
      const key = clipField.dataset.clipField;
      const sceneKeys = ['room', 'important', 'negatives', 'camera', 'direction'];
      if (key === 'duration') {
        sub.duration = wholeSubclipSeconds(clipField.value, sub.duration || SUB_CLIP_DEFAULT_SECONDS);
        if (clipField.value !== '' && !Number.isInteger(Number(clipField.value))) clipField.value = sub.duration;
        if (sceneSubclips(scene)[0]?.id === sub.id) scene.duration = sub.duration;
      } else if (key === 'narration') {
        sub.narration = clipField.value;
        syncSceneNarration(scene);
      } else if (key === 'visualPrompt') {
        sub.visualPrompt = clipField.value;
      } else if (key === 'startPhotoIndex' || key === 'endPhotoIndex') {
        sub[key] = anchorIndex(clipField.value);
      } else if (sceneKeys.includes(key)) {
        scene[key] = clipField.value;
      } else {
        return;
      }
      const clip = project.clips[sub.id];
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
        const value = wholeSubclipSeconds(field.value, scene.duration || SUB_CLIP_DEFAULT_SECONDS);
        if (field.value !== '' && !Number.isInteger(Number(field.value))) field.value = value;
        sceneSubclips(scene).forEach((sub) => { sub.duration = value; });
        scene.duration = value;
      } else if (key === 'narration') {
        // Legacy scene-level narration input (if ever rendered): keep the
        // first sub-clip in sync and derive scene.narration from sub-clips.
        const first = sceneSubclips(scene)[0];
        if (first) first.narration = field.value;
        syncSceneNarration(scene);
      } else {
        scene[key] = field.value;
      }
      refreshVideoPrompt(scene);
      saveSoon();
    }
  });

  root.addEventListener('change', async (e) => {
    const sceneCountChange = e.target.closest('[data-setting="sceneCount"]');
    if (sceneCountChange) {
      const raw = String(sceneCountChange.value ?? '').trim();
      const value = raw === '' ? null : clamp(Number(raw) || 6, 1, 12);
      project.script.settings.sceneCount = value;
      buildScenePlan({ count: value, duration: project.script.settings.duration, preserveText: true });
      state.scriptReview = false;
      await save();
      paint();
      if (value == null) {
        toast(
          `Number of Scenes left blank — scene count derived automatically: ${project.script.scenes.length}.`,
          'info',
          5000
        );
      }
      return;
    }

    const systemModeChange = e.target.closest('[data-system-instruction-mode]');
    if (systemModeChange) {
      const mode = systemModeChange.value === 'custom' ? 'custom' : 'default';
      project.script.settings.systemInstructionMode = mode;
      if (mode === 'custom') state.systemInstructionDraft = String(project.script.settings.systemInstructionCustom || '');
      await save();
      await saveAppSettings({ systemInstructionMode: mode });
      paintStepBodyOnly();
      toast(
        mode === 'custom'
          ? 'Custom system instruction mode selected — write or edit your instruction, then Save.'
          : 'Built-in default system instruction active.',
        'info',
        4000
      );
      return;
    }

    const optionalSettingChange = e.target.closest('[data-setting="imagesPerScene"], [data-setting="totalDuration"]');
    if (optionalSettingChange) {
      const key = optionalSettingChange.dataset.setting;
      const min = key === 'imagesPerScene' ? 1 : SUB_CLIP_MIN_SECONDS;
      const max = key === 'imagesPerScene' ? IMAGES_PER_SCENE_MAX : TOTAL_DURATION_MAX;
      const raw = String(optionalSettingChange.value ?? '').trim();
      const value = raw === '' ? null : optionalWholeNumber(raw, min, max);
      project.script.settings[key] = value;
      optionalSettingChange.value = value == null ? '' : String(value);
      if (key === 'imagesPerScene' && isAutoSceneCount()) {
        buildScenePlan({ duration: project.script.settings.duration, preserveText: true });
        state.scriptReview = false;
      }
      await save();
      paintStepBodyOnly();
      return;
    }

    const resolutionChange = e.target.closest('[data-setting="resolution"]');
    if (resolutionChange) {
      const value = RESOLUTION_OPTIONS.includes(resolutionChange.value) ? resolutionChange.value : DEFAULT_RESOLUTION;
      project.script.settings.resolution = value;
      await save();
      paintStepBodyOnly();
      toast(`Target resolution set to ${value}.`, 'ok');
      return;
    }

    const scriptModelChange = e.target.closest('[data-setting="scriptModel"]');
    if (scriptModelChange) {
      const value = String(scriptModelChange.value || '').trim();
      project.script.settings.scriptModel = value;
      await save();
      paintStepBodyOnly();
      toast(value ? `OpenRouter model set to ${value}.` : 'Using the default OpenRouter script model.', 'ok');
      return;
    }

    const durationChange = e.target.closest('[data-setting="duration"]');
    if (durationChange) {
      const value = wholeSubclipSeconds(durationChange.value, SUB_CLIP_DEFAULT_SECONDS);
      project.script.settings.duration = value;
      if ((project.script.settings.videoStyle || '') !== 'timestamped') {
        scenes().forEach((scene) => {
          sceneSubclips(scene).forEach((sub) => { sub.duration = value; });
          scene.duration = value;
        });
      }
      state.scriptReview = false;
      await save();
      paint();
      return;
    }

    const subDurationChange = e.target.closest('[data-sub-field="duration"]');
    if (subDurationChange) {
      const entry = findClipEntry(subDurationChange.dataset.subId);
      if (entry) {
        const { scene, sub } = entry;
        sub.duration = wholeSubclipSeconds(subDurationChange.value, sub.duration || SUB_CLIP_DEFAULT_SECONDS);
        subDurationChange.value = sub.duration;
        if (sceneSubclips(scene)[0]?.id === sub.id) scene.duration = sub.duration;
        const clip = project.clips[sub.id];
        if (clip) {
          clip.stale = true;
          clip.updatedAt = new Date().toISOString();
        }
        refreshVideoPrompt(scene, sub);
        await save();
      }
      return;
    }

    const subAnchorChange = e.target.closest('[data-sub-field="startPhotoIndex"], [data-sub-field="endPhotoIndex"]');
    if (subAnchorChange) {
      const entry = findClipEntry(subAnchorChange.dataset.subId);
      if (entry) {
        const { scene, sub } = entry;
        const key = subAnchorChange.dataset.subField;
        sub[key] = anchorIndex(subAnchorChange.value);
        const clip = project.clips[sub.id];
        if (clip) {
          clip.stale = true;
          clip.updatedAt = new Date().toISOString();
        }
        refreshVideoPrompt(scene, sub);
        await save();
        paintStepBodyOnly();
      }
      return;
    }

    const clipDurationChange = e.target.closest('[data-clip-field="duration"]');
    if (clipDurationChange) {
      const entry = findClipEntry(clipDurationChange.dataset.clipId);
      if (entry) {
        const { scene, sub } = entry;
        sub.duration = wholeSubclipSeconds(clipDurationChange.value, sub.duration || SUB_CLIP_DEFAULT_SECONDS);
        clipDurationChange.value = sub.duration;
        if (sceneSubclips(scene)[0]?.id === sub.id) scene.duration = sub.duration;
        const clip = project.clips[sub.id];
        if (clip) {
          clip.stale = true;
          clip.updatedAt = new Date().toISOString();
        }
        refreshVideoPrompt(scene, sub);
        await save();
      }
      return;
    }

    const clipAnchorChange = e.target.closest('[data-clip-field="startPhotoIndex"], [data-clip-field="endPhotoIndex"]');
    if (clipAnchorChange) {
      const entry = findClipEntry(clipAnchorChange.dataset.clipId);
      if (entry) {
        const { scene, sub } = entry;
        const key = clipAnchorChange.dataset.clipField;
        sub[key] = anchorIndex(clipAnchorChange.value);
        const clip = project.clips[sub.id];
        if (clip) {
          clip.stale = true;
          clip.updatedAt = new Date().toISOString();
        }
        refreshVideoPrompt(scene, sub);
        await save();
        paintStepBodyOnly();
      }
      return;
    }

    const sceneDurationChange = e.target.closest('[data-scene-field="duration"]');
    if (sceneDurationChange) {
      const scene = findScene(sceneDurationChange.dataset.sceneId);
      if (scene) {
        const value = wholeSubclipSeconds(sceneDurationChange.value, scene.duration || SUB_CLIP_DEFAULT_SECONDS);
        sceneDurationChange.value = value;
        sceneSubclips(scene).forEach((sub) => {
          sub.duration = value;
          const clip = project.clips[sub.id];
          if (clip) {
            clip.stale = true;
            clip.updatedAt = new Date().toISOString();
          }
        });
        scene.duration = value;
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
        refreshScenePlanAfterOrderChange();
        paintStepBodyOnly();
        saveSoon();
      } else if (custom?.value.trim()) {
        setImageLabel(index, custom.value, 'manual');
        refreshScenePlanAfterOrderChange();
        paintStepBodyOnly();
      }
      return;
    }

    const customLabel = e.target.closest('[data-image-label-custom]');
    if (customLabel) {
      const index = Number(customLabel.dataset.imageLabelCustom);
      if (!Number.isInteger(index) || index < 0) return;
      setImageLabel(index, customLabel.value.trim() || 'Interior', 'manual');
      refreshScenePlanAfterOrderChange();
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
        if (truncated) toast('Audio was trimmed to 30 seconds; a sub-clip is capped at 8 seconds, so shorten the narration if needed.', 'info', 6000);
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

  // ── Drag & drop for the scene image matrix, review and scene galleries ──
  function clearPhotoDropMarks(except = null) {
    root.querySelectorAll('.drop-target, .drop-before, .drop-after').forEach((el) => {
      if (el !== except) el.classList.remove('drop-target', 'drop-before', 'drop-after');
    });
  }

  function dragPhotoDropTarget(e) {
    const drag = state.dragPhoto;
    if (!drag) return null;
    if (drag.type === 'image') {
      const strip = e.target.closest?.('[data-category-strip]');
      if (strip) {
        const index = Number(strip.querySelectorAll('.category-thumb').length) - 1;
        return { element: strip, category: strip.dataset.categoryStrip, after: false, onStrip: true };
      }
      const thumb = e.target.closest?.('.category-thumb');
      if (thumb) return { element: thumb, category: strip?.dataset.categoryStrip || null, after: false, onStrip: true, thumb };
    }
    const thumb = e.target.closest?.('[data-plan-photo-drop]');
    if (thumb) {
      const [sceneId, photoIndex] = thumb.dataset.planPhotoDrop.split(':');
      const targetPhotoIndex = Number(photoIndex);
      if (sceneId === drag.sceneId && targetPhotoIndex === drag.photoIndex) return null;
      const rect = thumb.getBoundingClientRect();
      const after = rect.width > 0 && e.clientX > rect.left + rect.width / 2;
      return { element: thumb, sceneId, photoIndex: targetPhotoIndex, after, onPhoto: true };
    }
    const zone = e.target.closest?.('[data-plan-drop]');
    if (zone) {
      return { element: zone, sceneId: zone.dataset.planDrop, photoIndex: null, after: false, onPhoto: false };
    }
    return null;
  }

  root.addEventListener('dragstart', (e) => {
    const item = e.target.closest?.('[data-plan-drag]');
    if (!item) return;
    const strip = item.closest?.('[data-category-strip]');
    state.dragPhoto = {
      type: 'image',
      sceneId: strip ? strip.dataset.categoryStrip : null,
      photoIndex: Number(item.dataset.planDrag),
    };
    item.classList.add('dragging');
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', item.dataset.planDrag); } catch { /* noop */ }
    }
  });

  root.addEventListener('dragend', (e) => {
    const item = e.target.closest?.('[data-plan-drag]');
    if (item) item.classList.remove('dragging');
    clearPhotoDropMarks();
    state.dragPhoto = null;
  });

  root.addEventListener('dragover', (e) => {
    if (!state.dragPhoto) return;
    const intent = dragPhotoDropTarget(e);
    clearPhotoDropMarks(intent?.element || null);
    if (!intent) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'move';
    intent.element.classList.remove('drop-target', 'drop-before', 'drop-after');
    if (intent.onPhoto) intent.element.classList.add(intent.after ? 'drop-after' : 'drop-before');
    else intent.element.classList.add('drop-target');
  });

  root.addEventListener('dragleave', (e) => {
    const zone = e.target.closest?.('[data-plan-photo-drop], [data-plan-drop]');
    if (zone && !zone.contains(e.relatedTarget)) zone.classList.remove('drop-target', 'drop-before', 'drop-after');
  });

  root.addEventListener('drop', async (e) => {
    const drag = state.dragPhoto;
    if (!drag) return;
    if (drag.type === 'image') {
      e.preventDefault();
      clearPhotoDropMarks();
      state.dragPhoto = null;
      const targetThumb = e.target.closest?.('.category-thumb');
      if (!targetThumb) return;
      const targetIndex = Number(targetThumb.dataset.planDrag);
      const after = targetThumb.getBoundingClientRect().width > 0 && e.clientX > targetThumb.getBoundingClientRect().left + targetThumb.getBoundingClientRect().width / 2;
      await moveImagePosition(drag.photoIndex, targetIndex, after);
      root.querySelectorAll('[data-plan-drag].dragging').forEach((el) => el.classList.remove('dragging'));
      return;
    }
    const thumb = e.target.closest?.('[data-plan-photo-drop]');
    e.preventDefault();
    clearPhotoDropMarks();
    state.dragPhoto = null;
    root.querySelectorAll('[data-plan-drag].dragging').forEach((el) => el.classList.remove('dragging'));
    let targetSceneId;
    const options = {};
    if (thumb) {
      const [sceneId, photoIndex] = thumb.dataset.planPhotoDrop.split(':');
      targetSceneId = sceneId;
      const targetPhotoIndex = Number(photoIndex);
      if (targetSceneId === drag.sceneId && targetPhotoIndex === drag.photoIndex) return;
      const rect = thumb.getBoundingClientRect();
      const after = rect.width > 0 && e.clientX > rect.left + rect.width / 2;
      if (after) options.afterPhotoIndex = targetPhotoIndex;
      else options.beforePhotoIndex = targetPhotoIndex;
    } else {
      targetSceneId = zone.dataset.planDrop;
      if (targetSceneId === drag.sceneId) options.toEnd = true;
    }
    await moveScenePhoto(drag.sceneId, drag.photoIndex, targetSceneId, options);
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
