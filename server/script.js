'use strict';

const store = require('./store');
const openrouter = require('./openrouter');

const DEFAULT_ROOMS = ['Front Exterior', 'Living Room', 'Kitchen', 'Primary Bedroom', 'Bathroom', 'Backyard'];

// Sub-clips are short, anchor-paired beats. The provider can render 4–30s,
// but every generated sub-clip is locked to 5–8 whole seconds so the camera
// cannot wander and the presenter stays trackable.
const SUB_CLIP_MIN_SECONDS = 5;
const SUB_CLIP_MAX_SECONDS = 10;
const SUB_CLIP_DEFAULT_SECONDS = 5;
const SUB_CLIP_ROOM_REFERENCE_LIMIT = 2;

// Script generation uses the project's selected OpenRouter model first, then
// any admin-configured fallbacks, then the server default model and a premium
// safe fallback. Free OpenRouter models are frequently rate-limited upstream
// ("Provider returned error"); the chain keeps regeneration working.
const SCRIPT_MODEL_FALLBACKS = ['anthropic/claude-sonnet-5'];
const SCRIPT_MODEL_PATTERN = /^[A-Za-z0-9._:\/-]{1,200}$/;
const SCRIPT_MODEL_RETRY_DELAY_MS = 800;

function scriptModelCandidates(preferred) {
  const registry = store.getModels().script || {};
  const configured = Array.isArray(registry.fallbackModels)
    ? registry.fallbackModels
    : String(registry.fallbackModels || '').split(',');
  const list = [
    clean(preferred, 200),
    ...configured.map((model) => clean(model, 200)),
    clean(registry.model, 200),
    ...SCRIPT_MODEL_FALLBACKS,
  ];
  return [...new Set(list.filter((model) => model && SCRIPT_MODEL_PATTERN.test(model)))];
}

function shouldTryNextScriptModel(err) {
  const status = Number(err?.status);
  // Auth failures apply to the shared OpenRouter key, so other models fail
  // the same way. Cancellation must never trigger another call.
  return status !== 401 && status !== 403 && status !== 499;
}

function isTransientScriptModelError(err) {
  const status = Number(err?.status) || 0;
  return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
}

function waitForRetry(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function aggregateScriptModelErrors(attempts) {
  const first = attempts[0]?.error;
  if (attempts.length <= 1 && first) return first;
  const unique = new Map();
  for (const attempt of attempts) {
    if (!unique.has(attempt.model)) unique.set(attempt.model, attempt.error);
  }
  const summary = [...unique.entries()]
    .map(([model, error]) => `${model}: ${error?.message || 'unknown error'}`)
    .join('; ');
  return new openrouter.LlmError(
    `All script models failed — ${summary}`.slice(0, 1200),
    Number(first?.status) || 502,
    {
      attempts: attempts.map(({ model, error }) => ({
        model,
        status: Number(error?.status) || null,
        message: error?.message || '',
      })),
    }
  );
}

// Built-in system instruction. It is deliberately property- and
// presenter-agnostic: every property, room, name, outfit and anchor pair is
// supplied dynamically in the user prompt. A saved custom instruction may
// replace the narrative/persona text, but the mandatory guardrails below are
// always appended and can never be overridden.
const DEFAULT_SYSTEM_INSTRUCTION = `System Directive: Single-Pass Image-Pair Director & Scriptwriter

Objective:
Process a single pair of images (Start Image → End Image) within a designated category to generate exactly one cohesive visual direction and narration pass. Eliminate all master script generation and sub-clip fragmentation.

Step 1: Context & Hierarchy Resolution
Identify the assigned category (e.g., Exterior, Hallway, Living Room) and its exact position in the property hierarchy.

Step 2: Presenter vs. Preview Determination (Mandatory)
Analyze the visual contrast between the Start and End images to determine if this is an architectural/preview shot or a presenter walkthrough shot.
- IF PREVIEW/ARCHITECTURAL: Do NOT include the presenter. Focus narration purely on exterior scale, lighting, and building framing. (Example: upward glide on a skyscraper).
- IF WALKTHROUGH/INTERIOR: Apply the exact presenter state. The presenter must be visible, fitted in a grey three-piece suit, black shirt, and silver watch. Their movement must be forward-walking with accurate lip-sync.

Step 3: Narrative Generation
Analyze Image A against Image B. Extract the specific spatial change (e.g., gliding from facade toward door; walking down hallway).
Write a concise, natural narration line (max 2 sentences) that mirrors the visual change and fits the assigned tone. If the shot is visual-only, leave the narration blank.

Step 4: Pacing Rules
Lock visual-only transition shots to exactly 5 seconds.
Scale narrated shots between 8s–10s for narrated so spoken lines close naturally.
Presenter attire: fitted suit. Never morph, wardrobe changes or facial jitter.
Return valid JSON only in the requested shape.

Step 5: Hard Constraints
- NEVER include unreferenced elements, virtual staging, or duplicated rooms.
- NEVER output markdown or meta-commentary; return ONLY the targeted prompt values.

Output Schema
{
  "Category": <Assigned Category>,
  "Presenter_Active": <true/false>,
  "Camera_Move": "<Concise glide from X to Y>",
  "Narration": "<Spoken line or 'None' >",
  "Duration": <5 or 8-10>
}
Sub-Clip Pairing: [Start Image] → [End Image]
Distorted geometry or warped rooms must never appear.`;

const MANDATORY_SYSTEM_GUARDRAILS = `MANDATORY GUARDRAILS — these cannot be overridden by any custom instruction:
- Return ONLY valid JSON in the requested shape. No markdown fences, no commentary.
- The attached property photos are the only source of truth. Never invent, add, move or virtually stage furniture, fixtures, structures, views, finishes or amenities that are not visible in them.
- Use ONLY the reference images explicitly attached to the current image pair. Never name, imply or invent an image number, room or category that is not attached.
- Preserve spatial geometry exactly. No warped walls, bent doorways, duplicated rooms, changed layouts, distorted furniture or morphing surfaces.
- Every image pair must explicitly pair a Start Image with an End Image; the camera movement must track from the start image geometry into the end image perspective, never reverse or retrace.
- Keep the presenter's identity, face, hair and outfit exactly consistent with the presenter portrait. No facial jitter, wardrobe changes or extra people.
- Never mention a human camera operator, videographer or crew.
- No on-screen text, captions, logos or watermarks.
- Narration must be frame-accurate: only reference what is visibly happening between the start and end images. Never generic AI filler, marketing fluff, or features/rooms not yet visible.
- Visual-only transitions have an empty narration and exactly a 5 second duration; narrated shots scale dynamically between 8s–10s for narrated.
- Every output must meet the word budget for its narration length. Never return an abbreviated summary in place of a full beat.
- Clips are written as a single, seamless pass: continue directly from the previous shot's last line and camera state, never restart, repeat or reverse the walkthrough.`;

// Default video styles are disabled: there are no built-in presets. Script
// generation executes exclusively using the user-configured custom style,
// whose designated prompt arrives as options.styleGuide. When no custom
// style is supplied, no style direction is injected at all.

// Fixed 30-second director cut used by the timestamped style. The four beats
// add up to exactly 30 seconds; every generated scene maps to one beat and the
// voiceover word budget is fitted to that window.
const TIMESTAMPED_SEGMENTS = [
  {
    start: 0,
    end: 8,
    role: 'arrival',
    camera: 'steady anchor frame on the arrival category',
  },
  {
    start: 8,
    end: 18,
    role: 'features',
    camera: 'slow pan into the next category',
  },
  {
    start: 18,
    end: 25,
    role: 'adjoining',
    camera: 'fluid move into the adjoining category',
  },
  {
    start: 25,
    end: 30,
    role: 'exit',
    camera: 'clean exit through the hallway',
  },
];

function clock(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

function timestampLabel(start, end) {
  return `${clock(start)}–${clock(end)}`;
}

// Collect the approved spaces in the order the user assigned them. Rows keep
// their own categories and photo references so the timestamped plan can name
// every approved image individually later.
function timestampedSpaces(scenePlan = [], imagePlan = []) {
  const entries = [];
  const push = (entry) => {
    const photoIndexes = (Array.isArray(entry.photoIndexes) ? entry.photoIndexes : [])
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 0 && n < Math.max(1, imagePlan.length));
    const labels = (Array.isArray(entry.labels) ? entry.labels : []).map((value) => clean(value, 80)).filter(Boolean);
    const categories = (Array.isArray(entry.categories) ? entry.categories : []).map((value) => clean(value, 60)).filter(Boolean);
    const room = clean(entry.room, 80) || labels[0] || categories[0];
    if (!room && !photoIndexes.length) return;
    entries.push({
      room: room || 'Approved space',
      categories,
      labels,
      photoIndexes,
    });
  };

  if (scenePlan.length) {
    scenePlan.forEach((row) => {
      const photoIndexes = Array.isArray(row.photoIndexes) && row.photoIndexes.length
        ? row.photoIndexes
        : row.photoIndex != null
          ? [row.photoIndex]
          : [];
      push({ room: row.room, labels: row.labels, categories: row.categories || row.labels, photoIndexes });
    });
  }

  if (!entries.length && imagePlan.length) {
    const groups = new Map();
    imagePlan.forEach((photo, index) => {
      const category = clean(photo.category || photo.label || photo.room, 60) || 'Interior';
      const key = category.toLowerCase();
      if (!groups.has(key)) {
        groups.set(key, {
          room: clean(photo.label || photo.room || category, 80) || category,
          categories: [category],
          labels: [],
          photoIndexes: [],
        });
      }
      const group = groups.get(key);
      group.labels.push(clean(photo.label || category, 80));
      group.photoIndexes.push(index);
    });
    groups.forEach(push);
  }

  if (!entries.length) {
    DEFAULT_ROOMS.slice(0, 4).forEach((room) => push({ room, categories: [], labels: [], photoIndexes: [] }));
  }
  return entries;
}

const HALLWAY_PATTERN = /\b(hallway|hall|stair|staircase|foyer|entry|entryway|landing|corridor|passage)\b/i;

function isHallwaySpace(space) {
  return [space.room, ...(space.categories || []), ...(space.labels || [])].some((value) => HALLWAY_PATTERN.test(value || ''));
}

// Build the fixed four-beat plan from the approved category order:
// arrival → next category → adjoining category → hallway exit. If the photos
// contain no hallway, the final approved space becomes the exit instead of
// inventing architecture that is not there.
function buildTimestampedPlan(scenePlan = [], imagePlan = []) {
  const spaces = timestampedSpaces(scenePlan, imagePlan);
  const hallway = spaces.find(isHallwaySpace) || null;
  const arrival = spaces[0];
  let feature = spaces[1] || arrival;
  let adjoining = spaces[2] || spaces[spaces.length - 1] || arrival;
  let exit = hallway || spaces[3] || spaces[spaces.length - 1] || adjoining;

  // Keep adjacent beats on different approved spaces where alternatives exist.
  if (feature === arrival && spaces.length > 1) feature = spaces[1];
  if (adjoining === feature && spaces.length > 2) adjoining = spaces[2];
  if (exit === adjoining) {
    const alternative = spaces.find((space) => space !== adjoining && space !== feature && space !== arrival);
    if (alternative) exit = alternative;
  }

  const picked = [arrival, feature, adjoining, exit];
  return TIMESTAMPED_SEGMENTS.map((segment, index) => {
    const space = picked[index] || arrival;
    const category = space.categories[0] || space.room;
    const hallwayExit = segment.role === 'exit' && isHallwaySpace(space);
    const direction =
      segment.role === 'arrival'
        ? `Anchor frame: establish the ${space.room} and introduce the ${category} category for the arrival.`
        : segment.role === 'features'
          ? `Slow pan into the ${space.room}, highlighting the features of the ${category} category.`
          : segment.role === 'adjoining'
            ? `Detail the flow into the adjoining ${space.room}${space.categories.length ? ` (${space.categories.join(', ')})` : ''}.`
            : hallwayExit
              ? `Clean exit through the hallway${space.room && !HALLWAY_PATTERN.test(space.room) ? '' : `, the ${space.room}`}.`
              : `Clean exit through the final approved space, the ${space.room}.`;

    return {
      ...segment,
      room: space.room,
      categories: space.categories,
      labels: space.labels,
      photoIndexes: space.photoIndexes,
      photoIndex: space.photoIndexes[0] ?? null,
      duration: wholeSeconds(segment.end - segment.start, 8),
      timestamp: timestampLabel(segment.start, segment.end),
      direction,
    };
  });
}

const WORDS_PER_SECOND = 2.4;

// Shared guardrail list sent to the video model. It keeps unauthorised props,
// people and motion artefacts out of the render.
const DEFAULT_NEGATIVE_PROMPT =
  'No invented furniture, decor, fixtures, structures, views or finishes; no virtual staging; no architectural changes; ' +
  'no people or animals unless the presenter is on camera; no visible camera operator or crew; no text, captions, logos or watermarks; ' +
  'no distorted geometry, flickering, morphing, warped walls or duplicated rooms.';

// Normalise a free-form list (array or text) into one readable sentence.
function cleanDetails(value, max = 1200) {
  if (Array.isArray(value)) {
    return value.map((item) => clean(item, 400)).filter(Boolean).join('; ').slice(0, max);
  }
  return clean(value, max);
}

// Shared across every style. This is the contract that makes separate scenes
// read as one continuous tour of the whole property.
const CONTINUITY_DIRECTIVE =
  'Maintain strict narrative continuity across all scenes. ' +
  'Synthesize every assigned category — from exterior to interior spaces — into a cohesive tour. ' +
  'Each segment must logically transition from the last, explicitly referencing the previous space while describing fluid, continuous camera movements that showcase the entire property.';

// Governing narrative brief for every generated tour.
const NARRATIVE_DIRECTIVE =
  `${CONTINUITY_DIRECTIVE} ` +
  'Start at the exterior, move logically through the interior, and conclude with a strong summary and call to action. ' +
  'Keep one consistent tone, natural transitions, and no fragmented or repetitive descriptions. ' +
  'Describe only what the camera can actually see in the supplied reference photos.';

// Hard reference contract shared by every scene. This is what stops the model
// from inventing furniture or producing the generic "AI look".
const REFERENCE_LOCK_RULES =
  'REFERENCE LOCK — non-negotiable: every scene is anchored to the exact reference images attached to that clip. ' +
  'Explicitly name every attached reference image individually by its image number and label, and reference every attached category, in that scene\'s visualPrompt. ' +
  'Never name an image number that is not attached to the clip being written, even if it belongs to the same room or an earlier scene. ' +
  'Never invent, add, remove, move or restyle any room, furniture, fixture, structure, view, finish or amenity that is not clearly visible in the attached reference photos. ' +
  'No virtual staging, no added decor, no architectural changes, no people or animals unless the presenter is on camera. ' +
  'Describe real surfaces, proportions and imperfections honestly so the footage reads as documentary real-estate coverage rather than a rendered showroom.';

// Human identifier for one approved reference image. The property index is
// preserved so the same photo always gets the same number in prompts and UI.
function imageDescriptor(imagePlan, value) {
  const i = Number(value);
  if (!Number.isInteger(i) || i < 0 || !imagePlan[i]) return '';
  const label = clean(imagePlan[i].label || imagePlan[i].category || imagePlan[i].room, 80) || 'Property view';
  const display = imageDisplayNumber(imagePlan, i);
  return `Image ${display} — ${label}`;
}

// Stable 1-based number shown to the user and the writer. The image plan keeps
// the original property index, so filtering a clip's payload never renumbers
// its images.
function imageDisplayNumber(imagePlan, value) {
  const i = Number(value);
  if (!Number.isInteger(i) || i < 0 || !imagePlan[i]) return null;
  const display = Number(imagePlan[i].index);
  return Number.isInteger(display) ? display + 1 : i + 1;
}

// Reference budget shared with the renderer. Presenter clips reserve the first
// slot for the portrait, leaving three room photos; b-roll clips send one
// property photo. When the presenter flag is unknown (legacy/direct API calls),
// no limit is imposed so existing callers keep working.
const PRESENTER_ROOM_REFERENCE_LIMIT = 3;
const BROLL_ROOM_REFERENCE_LIMIT = 1;

function rawEntryIndexes(entry = {}) {
  const source = Array.isArray(entry.photoIndexes) && entry.photoIndexes.length
    ? entry.photoIndexes
    : entry.photoIndex != null
      ? [entry.photoIndex]
      : [];
  return source.map(Number).filter((n) => Number.isInteger(n) && n >= 0);
}

function roomReferenceLimit(entry = {}) {
  // Sub-clips are anchor pairs: both the start and end room photos must reach
  // the writer and renderer, even for b-roll. Presenter clips still reserve
  // the first provider reference slot for the portrait.
  if (isSubclipEntry(entry)) return SUB_CLIP_ROOM_REFERENCE_LIMIT;
  if (entry.presenter === true) return PRESENTER_ROOM_REFERENCE_LIMIT;
  if (entry.presenter === false) return BROLL_ROOM_REFERENCE_LIMIT;
  return Infinity;
}

// The exact image indexes that will be attached to this clip's renderer
// payload. This is the ONLY reference scope the script writer may see or name.
function attachedEntryIndexes(entry = {}) {
  const indexes = rawEntryIndexes(entry);
  const limit = roomReferenceLimit(entry);
  return Number.isFinite(limit) ? indexes.slice(0, limit) : indexes;
}

function imageNumbersInText(text) {
  return [...String(text || '').matchAll(/\bImages?\s+(\d+)\b/gi)].map((match) => Number(match[1]));
}

// Drop comma/semicolon clauses that mention an image number outside the
// allowed set. This removes both hallucinated image names and stale references
// copied from a previous scene, without deleting the rest of the direction.
function stripImageClauses(text, allowedNumbers = []) {
  const source = clean(text, 4000);
  if (!source) return '';
  const allowed = new Set((Array.isArray(allowedNumbers) ? allowedNumbers : []).map(Number));
  const parts = source.split(/([,;])/);
  const kept = [];
  for (let i = 0; i < parts.length; i += 2) {
    const clause = parts[i] || '';
    const separator = parts[i + 1] || '';
    const numbers = imageNumbersInText(clause);
    if (numbers.some((number) => !allowed.has(number))) continue;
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

// Remove the legacy server-side "Important visible details" appendix. The
// studio renders important details once, from scene.important, so keeping this
// inside the visual direction duplicated the block in the final video prompt.
function stripImportantVisibleDetails(text) {
  return String(text || '')
    .replace(/\s*Important visible details:\s*[^.]*\.?/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Remove reference appendices so they can be rebuilt from the current clip's
// exact attached images instead of stale names from an older generation.
function stripReferenceAppendices(text) {
  return String(text || '')
    .replace(/\s*Approved reference images?:.*?(?=(?:\s+Approved reference categories:|\s+Important visible details:|\s+Do not\b|\s+Use fluid\b|$))/gi, ' ')
    .replace(/\s*Approved reference categories:.*?(?=(?:\s+Approved reference images?:|\s+Important visible details:|\s+Do not\b|\s+Use fluid\b|$))/gi, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Camera moves are short prose, not identifiers. Keep the complete sentence
// instead of slicing it at an arbitrary character count (which produced
// endings such as "toward the interi.").
function cleanCamera(value) {
  return clean(value, 4000).replace(/[\s,;:–—-]+$/, '');
}

function scopeDetailsToImages(value, allowedNumbers = []) {
  return stripImageClauses(stripImportantVisibleDetails(cleanDetails(value, 1200)), allowedNumbers);
}

// Collect an individual identifier for every approved reference image in one
// scene. The identifier carries the image number and its label so prompts and
// UI never collapse multiple photos into one generic category.
function referenceLabelsFor(scene, index, { scenePlan = [], imagePlan = [] } = {}) {
  const descriptors = [];
  const seen = new Set();
  const addIndex = (value) => {
    const i = Number(value);
    if (!Number.isInteger(i) || i < 0 || !imagePlan[i] || seen.has(i)) return;
    seen.add(i);
    const descriptor = imageDescriptor(imagePlan, i);
    if (descriptor) descriptors.push(descriptor);
  };
  const addLabel = (value) => {
    const label = clean(value, 80);
    if (!label) return;
    // If a plan row carries labels but no indexes, resolve every matching photo
    // so even that fallback stays individually identified.
    const matches = imagePlan
      .map((photo, i) => ({ i, label: clean(photo.label || photo.category || photo.room, 80) }))
      .filter((photo) => photo.label.toLowerCase() === label.toLowerCase());
    if (matches.length) {
      matches.forEach((photo) => addIndex(photo.i));
      return;
    }
    if (!descriptors.some((existing) => existing.toLowerCase() === label.toLowerCase())) descriptors.push(label);
  };

  const planned = scenePlan[index];
  const source = planned || scene || {};
  const presenter = source.presenter !== undefined ? source.presenter : scene?.presenter;
  const limit = roomReferenceLimit({ presenter });
  const indexes = attachedEntryIndexes({ ...source, presenter });
  indexes.forEach(addIndex);

  if (!descriptors.length && planned) {
    const labels = (Array.isArray(planned.labels) ? planned.labels : [])
      .slice(0, Number.isFinite(limit) ? limit : undefined);
    const categories = (Array.isArray(planned.categories) ? planned.categories : [])
      .slice(0, Number.isFinite(limit) ? limit : undefined);
    labels.forEach(addLabel);
    categories.forEach(addLabel);
  }
  if (!descriptors.length) addLabel(scene.photoLabel);
  return Number.isFinite(limit) ? descriptors.slice(0, limit) : descriptors;
}

// Collect the approved categories for one scene so the video agent sees the
// same grouping the user approved, even when several rooms share a category.
function referenceCategoriesFor(scene, index, { scenePlan = [], imagePlan = [] } = {}) {
  const categories = [];
  const seen = new Set();
  const add = (value) => {
    const label = clean(value, 60);
    const key = label.toLowerCase();
    if (label && !seen.has(key)) {
      seen.add(key);
      categories.push(label);
    }
  };
  const planned = scenePlan[index];
  const source = planned || scene || {};
  const presenter = source.presenter !== undefined ? source.presenter : scene?.presenter;
  const limit = roomReferenceLimit({ presenter });
  const indexes = attachedEntryIndexes({ ...source, presenter });
  indexes.forEach((value) => {
    const i = Number(value);
    if (Number.isInteger(i) && i >= 0 && imagePlan[i]) {
      add(imagePlan[i].category || imagePlan[i].label || imagePlan[i].room);
    }
  });
  if (planned && !indexes.length) {
    const fallback = (Array.isArray(planned.categories) ? planned.categories : [])
      .concat(Array.isArray(planned.labels) ? planned.labels : [])
      .slice(0, Number.isFinite(limit) ? limit : undefined);
    fallback.forEach(add);
  }
  return categories;
}

// The visual recommendation must name every approved reference image and must
// forbid invented furniture, fixtures, structures or finishes. This runs after
// the model response so the guarantee holds even when the model ignores the
// instruction.
function enforceReferenceLock(scenes, { scenePlan = [], imagePlan = [], presenterVisible = true } = {}) {
  const antiInvention = /(do not (?:add|invent|stage|introduce)|not (?:visible|present)|no (?:added|invented|virtual|extra)|only (?:show|include))/i;
  const cameraMotion = /(camera movement|fluid|continuous|smooth|seamless|glide|dolly|push[- ]?in|tracking shot|moves? (?:from|through|into)|walk(?:ing|s)? (?:from|through|into))/i;
  const humanOperator = /\b(camera ?operator|videographer|cameraman)\b/i;
  return scenes.map((scene, index) => {
    const planned = scenePlan[index] || {};
    const presenter = planned.presenter !== undefined ? planned.presenter : scene.presenter;
    const attached = attachedEntryIndexes({ ...scene, ...planned, presenter });
    const allowedNumbers = attached
      .map((value) => imageDisplayNumber(imagePlan, value))
      .filter((value) => Number.isInteger(value));
    const labels = referenceLabelsFor(scene, index, { scenePlan, imagePlan });
    const categories = referenceCategoriesFor(scene, index, { scenePlan, imagePlan });

    // Start from the model's direction, then rebuild every reference appendix
    // from this clip's attached images. Any image number outside that exact
    // scope is removed, so a clip can never name a photo it does not receive.
    let prompt = clean(scene.visualPrompt, 4000);
    prompt = stripReferenceAppendices(prompt);
    prompt = stripImportantVisibleDetails(prompt);
    prompt = stripImageClauses(prompt, allowedNumbers);
    if (!prompt) {
      prompt = `Fluid, continuous camera movement glides through the ${clean(scene.room, 80).toLowerCase()}, carrying the viewer forward from the previous space.`;
    }
    // The walkthrough prompt forbids mentioning human operators. Strip the
    // phrase if a model slips it in, then re-check continuity below.
    prompt = prompt.replace(/\b(?:a|the)\s+(?:real\s+)?(?:camera ?operator|videographer|cameraman)\s+/gi, '').replace(humanOperator, 'the camera');
    const lower = prompt.toLowerCase();
    const missing = labels.filter((label) => !lower.includes(label.toLowerCase()));
    if (labels.length && missing.length) {
      prompt = `${prompt} Approved reference image${labels.length === 1 ? '' : 's'}: ${labels.join(', ')}. Show only what appears in ${labels.length === 1 ? 'this photo' : 'these photos'}.`;
    }
    const missingCategories = categories.filter((label) => !lower.includes(label.toLowerCase()));
    if (categories.length && missingCategories.length) {
      prompt = `${prompt} Approved reference categories: ${missingCategories.join(', ')}.`;
    }
    // Important details are a separate field consumed once by the studio's
    // video prompt. Do not append them to the visual direction as well.
    const important = scopeDetailsToImages(scene.important, allowedNumbers);
    if (!antiInvention.test(prompt)) {
      prompt = `${prompt} Do not invent, add, move or virtually stage any furniture, fixture, structure, view or finish that is not visible in the reference photos.`;
    }
    const subclip = isSubclipEntry(planned) || isSubclipEntry(scene);
    if (subclip) {
      const startRef = anchorReference(planned, imagePlan, 'start') || anchorReference(scene, imagePlan, 'start');
      const endRef = anchorReference(planned, imagePlan, 'end') || anchorReference(scene, imagePlan, 'end');
      const check = prompt.toLowerCase();
      const namesBoth = startRef && endRef
        && check.includes(startRef.toLowerCase())
        && check.includes(endRef.toLowerCase());
      if (namesBoth === false && (startRef || endRef)) {
        prompt = `${prompt} Begin on ${startRef || 'the start anchor'} and finish on ${endRef || startRef || 'the end anchor'}, tracking directly from the start geometry into the end perspective.`;
      }
      if (!/(one (?:stabilized|smooth|slow)|single (?:stabilized|smooth|slow)|slow forward glide|gentle pan)/i.test(prompt)) {
        prompt = `${prompt} Use one slow forward glide or gentle pan only — no cuts, orbit, reversal or retracing steps.`;
      }
      if (!/(match|preserve|align).{0,40}(geometry|furniture|lighting|anchor)/i.test(prompt)) {
        prompt = `${prompt} Keep the geometry, furniture and lighting aligned strictly with the anchor images.`;
      }
    } else if (!cameraMotion.test(prompt)) {
      prompt = `${prompt} Use fluid, continuous camera movement that transitions naturally from the previous space.`;
    }
    scene.visualPrompt = clean(prompt, 4000);
    scene.important = important;
    scene.camera = cleanCamera(scene.camera);
    scene.negatives = cleanDetails(scene.negatives, 1200) || DEFAULT_NEGATIVE_PROMPT;
    // Presenter hidden is a hard override: remove the "unless the presenter
    // is on camera" exception so no renderer can slip a person in.
    if (!presenterVisible) {
      scene.negatives = scene.negatives
        .replace(/\s+unless the presenter is on camera/gi, '')
        .replace(/\bno people or animals\b/gi, 'no people, presenter, host or human figures');
      if (!/no people/i.test(scene.negatives)) {
        scene.negatives = `${scene.negatives.replace(/\.?\s*$/, '')}; no people, presenter, host or human figures whatsoever.`;
      }
    }
    return scene;
  });
}

function clean(value, max = 4000) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function countWords(value) {
  return String(value == null ? '' : value).trim().split(/\s+/).filter(Boolean).length;
}

// Every scene duration passed to the writer/renderer is a whole number of
// seconds inside the 4–30s provider window. Round up so narration is never
// shortened, after stripping binary floating-point noise.
function wholeSeconds(value, fallback = 8) {
  const n = Number(value);
  const seconds = Number.isFinite(n) && n > 0 ? n : Number(fallback) || 8;
  return Math.min(30, Math.max(4, Math.ceil(Math.round(seconds * 100) / 100)));
}

// Sub-clips are locked to the 5–8s anchor-pair window. Round up so a spoken
// line is never cut short, then clamp into the window.
function wholeSubclipSeconds(value, fallback = SUB_CLIP_DEFAULT_SECONDS) {
  const n = Number(value);
  const seconds = Number.isFinite(n) && n > 0 ? n : Number(fallback) || SUB_CLIP_DEFAULT_SECONDS;
  return Math.min(SUB_CLIP_MAX_SECONDS, Math.max(SUB_CLIP_MIN_SECONDS, Math.ceil(Math.round(seconds * 100) / 100)));
}

function isSubclipEntry(entry = {}) {
  return Boolean(entry && (entry.subclipId || entry.startPhotoIndex != null || entry.endPhotoIndex != null));
}

// The spoken window inside a sub-clip. Presenter clips reserve a silent
// walk-in and a short tail inside the same 5–8s render window; b-roll uses the
// full duration. The script writer budgets words against this speech window.
function subclipSpeechSeconds(entry = {}, fallback = SUB_CLIP_DEFAULT_SECONDS) {
  const clip = wholeSubclipSeconds(entry?.duration, fallback);
  if (entry?.presenter !== true) return clip;
  const lead = Math.min(5, Math.max(0, Number(entry.leadSeconds ?? entry.lead) || 0));
  const tail = Math.min(5, Math.max(0, Number(entry.tailSeconds ?? entry.tail) || 0));
  const maxPad = Math.max(0, clip - 2);
  const appliedLead = Math.min(lead, maxPad);
  const appliedTail = Math.min(tail, Math.max(0, maxPad - appliedLead));
  return Math.max(2, Math.round((clip - appliedLead - appliedTail) * 10) / 10);
}

function savedSystemInstructionText(saved = {}, customOverride) {
  if (customOverride !== undefined && customOverride !== null) {
    return clean(customOverride, 8000);
  }
  const selectedId = String(saved.systemPromptId || '').trim();
  if (selectedId && Array.isArray(saved.systemPrompts)) {
    const selected = saved.systemPrompts.find((item) => item && String(item.id || '').trim() === selectedId);
    const prompt = clean(selected?.prompt ?? selected?.text, 8000);
    if (prompt) return prompt;
  }
  return clean(saved.systemInstructionCustom, 8000);
}

function resolveSystemInstruction(options = {}) {
  const saved = (() => {
    try {
      return store.getRecord('settings', 'app') || {};
    } catch {
      return {};
    }
  })();
  const mode = String(options.systemInstructionMode || saved.systemInstructionMode || 'default').toLowerCase() === 'custom'
    ? 'custom'
    : 'default';
  const custom = savedSystemInstructionText(saved, options.systemInstructionCustom);
  if (mode === 'custom' && custom) return { mode: 'custom', text: custom };
  return { mode: 'default', text: DEFAULT_SYSTEM_INSTRUCTION };
}

function anchorReference(entry = {}, imagePlan = [], which = 'start') {
  const explicit = which === 'end' ? entry.endReference : entry.startReference;
  if (clean(explicit, 160)) return clean(explicit, 160);
  const raw = which === 'end' ? entry.endPhotoIndex : entry.startPhotoIndex;
  const index = Number(raw);
  if (Number.isInteger(index) && imagePlan[index]) return imageDescriptor(imagePlan, index);
  return '';
}

function anchorPairLine(entry = {}, imagePlan = []) {
  if (!isSubclipEntry(entry)) return '';
  const start = anchorReference(entry, imagePlan, 'start');
  const end = anchorReference(entry, imagePlan, 'end');
  if (!start && !end) return '';
  return `START ANCHOR: ${start || 'the first attached image'} — END ANCHOR: ${end || start || 'the last attached image'}`;
}

// A positive-or-zero anchor index; null/blank values never coerce to image 0.
function anchorNumber(raw) {
  if (raw == null || raw === '') return null;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// Normalize a scene's ordered image references (numeric, unique, valid in the
// supplied image plan) without changing their order.
function normalizedImageIndexes(list = [], imagePlan = []) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const n = anchorNumber(raw);
    if (n == null || seen.has(n)) continue;
    if (Array.isArray(imagePlan) && imagePlan.length && !imagePlan[n]) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

// Partition one scene's ordered image array into mutually exclusive START/END
// anchor pairs: [a,b], [c,d], … A leftover single image becomes a one-image
// hold pair [e,e]. No image is used by two pairs and pairs never cross scene
// boundaries.
function exclusiveAnchorPairs(indexes = []) {
  const unique = normalizedImageIndexes(indexes);
  if (!unique.length) return [];
  const pairs = [];
  for (let i = 0; i < unique.length; i += 2) {
    const start = unique[i];
    const end = i + 1 < unique.length ? unique[i + 1] : start;
    pairs.push([start, end]);
  }
  return pairs;
}

// Expand a scene plan into flat sub-clip rows. Scenes without an explicit
// subclip array keep their legacy one-clip-per-scene behavior.
function expandSubclipPlan(rows = [], imagePlan = []) {
  const out = [];
  (Array.isArray(rows) ? rows : []).slice(0, 12).forEach((row, sceneIndex) => {
    if (!row || typeof row !== 'object') return;
    const subs = Array.isArray(row.subclips) ? row.subclips : [];
    if (!subs.length) {
      out.push({
        ...row,
        sceneId: row.sceneId || row.id,
        sceneIndex,
        sceneTotal: rows.length,
        subclipIndex: 0,
        subclipTotal: 1,
        startPhotoIndex: row.startPhotoIndex ?? row.photoIndex,
        endPhotoIndex: row.endPhotoIndex ?? row.photoIndex,
        duration: isSubclipEntry(row) ? wholeSubclipSeconds(row.duration, SUB_CLIP_DEFAULT_SECONDS) : wholeSeconds(row.duration, 8),
      });
      return;
    }
    // The scene's assigned image array is authoritative. Derive its
    // mutually exclusive anchor pairs and align the client's sub-clip rows
    // to those exact pairs, preserving matching/positional sub-clip content
    // while dropping any overlapping legacy pairs.
    let rowIndexes = normalizedImageIndexes(row.photoIndexes, imagePlan);
    if (!rowIndexes.length) {
      const seen = new Set();
      subs.forEach((sub) => {
        [sub?.startPhotoIndex, sub?.endPhotoIndex].forEach((raw) => {
          const n = anchorNumber(raw);
          if (n == null || seen.has(n)) return;
          if (Array.isArray(imagePlan) && imagePlan.length && !imagePlan[n]) return;
          seen.add(n);
          rowIndexes.push(n);
        });
      });
    }
    const plannedPairs = rowIndexes.length ? exclusiveAnchorPairs(rowIndexes) : null;
    const used = new Set();
    const entries = plannedPairs
      ? plannedPairs.map(([start, end], pairIndex) => {
          let match = subs.find((sub) => sub && typeof sub === 'object'
            && !used.has(sub)
            && anchorNumber(sub.startPhotoIndex) === start
            && anchorNumber(sub.endPhotoIndex) === end) || null;
          if (!match && subs.length === plannedPairs.length && subs[pairIndex] && typeof subs[pairIndex] === 'object' && !used.has(subs[pairIndex])) {
            // Same pair count at the same slot: keep the sub-clip's content
            // and id while re-anchoring it to the exclusive pair.
            match = subs[pairIndex];
          }
          if (match) used.add(match);
          return { source: match || {}, start, end };
        })
      : subs.map((sub) => ({
          source: sub && typeof sub === 'object' ? sub : {},
          start: anchorNumber(sub?.startPhotoIndex),
          end: anchorNumber(sub?.endPhotoIndex),
        }));

    entries.forEach((entry, subIndex) => {
      const sub = entry.source;
      const start = entry.start;
      const end = entry.end;
      const startValid = Number.isInteger(start) && start >= 0 && (!imagePlan.length || Boolean(imagePlan[start]));
      const endValid = Number.isInteger(end) && end >= 0 && (!imagePlan.length || Boolean(imagePlan[end]));
      const indexes = normalizedImageIndexes([start, end], imagePlan);
      const photoIndexes = indexes.length
        ? indexes
        : (Array.isArray(sub.photoIndexes) ? sub.photoIndexes : row.photoIndexes || []);
      const fallbackId = `${row.id || `scene-${sceneIndex + 1}`}-sub-${subIndex + 1}`;
      out.push({
        ...row,
        ...sub,
        id: sub.id || fallbackId,
        sceneId: row.id || row.sceneId,
        sceneIndex,
        sceneTotal: rows.length,
        subclipId: sub.id || fallbackId,
        subclipIndex: subIndex,
        subclipTotal: entries.length,
        room: sub.room || row.room,
        photoIndex: photoIndexes[0] ?? sub.photoIndex ?? row.photoIndex ?? null,
        photoIndexes,
        startPhotoIndex: startValid ? start : null,
        endPhotoIndex: endValid ? end : null,
        startReference: startValid && imagePlan[start] ? imageDescriptor(imagePlan, start) : (clean(sub.startReference, 160) || ''),
        endReference: endValid && imagePlan[end] ? imageDescriptor(imagePlan, end) : (clean(sub.endReference, 160) || ''),
        duration: wholeSubclipSeconds(sub.duration, row.duration || SUB_CLIP_DEFAULT_SECONDS),
        presenter: sub.presenter !== undefined ? sub.presenter : row.presenter,
        important: cleanDetails(sub.important, 1200) || row.important || '',
        negatives: cleanDetails(sub.negatives, 1200) || row.negatives || '',
        camera: cleanCamera(sub.camera) || row.camera || '',
      });
    });
  });
  // Flattened clip order drives the tour-wide START/END labels and position
  // continuity across sub-clips and scenes.
  return out.map((row, index) => ({
    ...row,
    position: index + 1,
    total: out.length,
    clipLabel: clipPositionLabel(index, out.length),
    isStart: index === 0,
    isEnd: index === out.length - 1,
  }));
}

// The prompt asks for roughly 2.4 spoken words per second. A tolerance keeps
// the script natural while still matching the user-defined scene duration.
function wordBudget(seconds) {
  const secs = Math.min(30, Math.max(4, Number(seconds) || 8));
  const target = Math.max(10, Math.round(secs * WORDS_PER_SECOND));
  return {
    target,
    min: Math.max(8, Math.round(target * 0.88)),
    max: Math.max(12, Math.round(target * 1.12)),
  };
}

function splitSentences(text) {
  return clean(text, 4000)
    .match(/[^.!?]+[.!?]+|[^.!?]+$/g)
    ?.map((sentence) => sentence.trim())
    .filter(Boolean) || [];
}

// Trim overlong narration at a sentence boundary so the last sentence is never
// cut in half. If even the first sentence is over budget, shorten it cleanly.
function trimNarration(text, maxWords) {
  if (countWords(text) <= maxWords) return clean(text);
  const sentences = splitSentences(text);
  let out = '';
  for (const sentence of sentences) {
    const candidate = out ? `${out} ${sentence}` : sentence;
    if (countWords(candidate) > maxWords) break;
    out = candidate;
  }
  if (out) return out;
  const words = clean(text).split(/\s+/).slice(0, maxWords);
  return `${words.join(' ').replace(/[,;:]$/, '')}.`;
}

const EXPANSION_TEMPLATES = [
  (ctx) => `Notice how the ${ctx.room} connects to the rest of the home.`,
  (ctx) => `The proportions and flow make the ${ctx.room} easy to live in.`,
  (ctx) => ctx.feature
    ? `${ctx.feature} quietly makes everyday life easier.`
    : `The finishes hold up beautifully to everyday life.`,
  (ctx) => `It feels just as good for quiet mornings as for entertaining.`,
  (ctx) => `From here, the tour flows naturally into the next space.`,
  (ctx) => `Everything feels considered, calm and ready to live in.`,
  (ctx) => `Watch how the light changes the mood through the day.`,
  (ctx) => `It works hard without ever feeling busy.`,
  (ctx) => `This is the kind of detail buyers remember.`,
  (ctx) => `You can already picture yourself settling in here.`,
];

// Guarantee the narration fills the scene duration instead of stopping early.
// This is the last line of defence: the prompt asks for the same budget, but
// models sometimes return a short summary regardless. Sentences that would
// push the scene past its maximum budget are skipped, not appended.
function expandNarration(text, { room, feature, index = 0, target = 19, max = Infinity } = {}) {
  let out = clean(text);
  const used = new Set(splitSentences(out).map((sentence) => sentence.toLowerCase()));
  let guard = 0;
  while (countWords(out) < target && guard < EXPANSION_TEMPLATES.length * 3) {
    const template = EXPANSION_TEMPLATES[(index + guard) % EXPANSION_TEMPLATES.length];
    const sentence = template({ room: String(room || 'space').toLowerCase(), feature });
    guard += 1;
    if (used.has(sentence.toLowerCase())) continue;
    const candidate = out ? `${out} ${sentence}` : sentence;
    if (countWords(candidate) > max) continue;
    used.add(sentence.toLowerCase());
    out = candidate;
  }
  return clean(out);
}

// A closing scene must always land a call to action, even when a tight word
// budget forces the rest of the sentence to be trimmed.
const CTA_PATTERN = /\b(reach out|call today|book (?:a|your)|arrange (?:a|your)|schedule (?:a|your)|contact (?:us|me)|get in touch|private viewing)\b/i;

function enforceNarrationLengths(scenes, { property = {}, style = 'walkthrough', scenePlan = [], duration = 8, closing = true } = {}) {
  const features = Array.isArray(property.features)
    ? property.features.map((feature) => clean(feature, 120)).filter(Boolean)
    : String(property.features || '').split(',').map((feature) => clean(feature, 120)).filter(Boolean);
  return scenes.map((scene, index) => {
    const planned = scenePlan[index] || {};
    // The approved scene plan is authoritative: every beat must fill the
    // duration the user assigned to it, not whatever the model echoed back.
    // Sub-clips are locked to 5–8s and budget words against their spoken
    // window (total clip minus the presenter walk-in/tail).
    const plannedSeconds = Number(planned.duration);
    const clipSeconds = isSubclipEntry(planned)
      ? wholeSubclipSeconds(plannedSeconds > 0 ? plannedSeconds : scene.duration, duration)
      : wholeSeconds(
          (Number.isFinite(plannedSeconds) && plannedSeconds > 0 ? plannedSeconds : 0) ||
          Number(scene.duration) ||
          Number(duration) ||
          8,
          duration
        );
    const speechSeconds = isSubclipEntry(planned) ? subclipSpeechSeconds(planned, clipSeconds) : clipSeconds;
    const budget = wordBudget(speechSeconds);
    let narration = clean(scene.narration, 4000);
    if (countWords(narration) > budget.max) narration = trimNarration(narration, budget.max);
    if (countWords(narration) < budget.min) {
      narration = expandNarration(narration, {
        room: scene.room,
        feature: features.length ? features[index % features.length] : '',
        index,
        target: budget.target,
        max: budget.max,
      });
    }
    if (countWords(narration) > budget.max) narration = trimNarration(narration, budget.max);
    if (closing && index === scenes.length - 1 && !CTA_PATTERN.test(narration)) {
      const ctas = [
        'Reach out today to arrange your private viewing.',
        'Book your viewing today.',
      ];
      for (const cta of ctas) {
        const ctaWords = countWords(cta);
        if (ctaWords > budget.max) continue;
        const room = budget.max - ctaWords;
        let lead = narration;
        if (countWords(lead) > room) lead = room >= 5 ? trimNarration(lead, room) : '';
        const candidate = lead ? `${lead} ${cta}` : cta;
        if (countWords(candidate) <= budget.max) {
          narration = candidate;
          break;
        }
      }
    }
    scene.narration = narration;
    scene.duration = clipSeconds;
    return scene;
  });
}


function propertyBrief(property = {}) {
  const features = Array.isArray(property.features) ? property.features.join(', ') : clean(property.features, 500);
  return [
    `Listing title: ${clean(property.title, 200) || 'Untitled property'}`,
    property.address ? `Address: ${clean(property.address, 300)}` : '',
   property.price ? `Price: ${clean(property.price, 80)}` : '',
    property.beds ? `Bedrooms: ${clean(property.beds, 20)}` : '',
    property.baths ? `Bathrooms: ${clean(property.baths, 20)}` : '',
    property.sqft ? `Interior size: ${clean(property.sqft, 40)} sq ft` : '',
    property.year ? `Year built: ${clean(property.year, 20)}` : '',
    property.description ? `Description: ${clean(property.description, 3000)}` : '',
    features ? `Key features: ${features}` : '',
    property.notes ? `Agent notes: ${clean(property.notes, 1000)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

function agentBrief(agent = {}) {
  return [
    `Presenter name: ${clean(agent.name, 120) || 'The presenter'}`,
    agent.role ? `Role: ${clean(agent.role, 160)}` : '',
    agent.bio ? `Bio / context: ${clean(agent.bio, 1500)}` : '',
    agent.voiceStyle ? `Voice and delivery: ${clean(agent.voiceStyle, 300)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
}

// --- High-priority clip context helpers -----------------------------------
// The script writer must receive, for EVERY clip: every approved reference
// image identified individually, every approved category, the must-show
// details and negatives, plus the user's own instructions — all treated as
// the highest-priority context — and a summary of everything that happened
// in the past (earlier) scenes so the walkthrough never restarts or repeats.

function entryIndexes(entry = {}) {
  return rawEntryIndexes(entry);
}

function entryReferences(entry = {}, imagePlan = []) {
  // Precomputed individual references win: in sequential generation each
  // clip's payload is filtered to its own images, so earlier clips are
  // carried as explicit "Image N — Label" strings rather than indexes into
  // the current clip's filtered array.
  const limit = roomReferenceLimit(entry);
  const preset = (Array.isArray(entry.references) ? entry.references : [])
    .map((value) => clean(value, 120))
    .filter(Boolean)
    .slice(0, Number.isFinite(limit) ? limit : undefined);
  if (preset.length) return preset;
  return attachedEntryIndexes(entry)
    .map((i) => imageDescriptor(imagePlan, i))
    .filter(Boolean);
}

function entryCategories(entry = {}, imagePlan = []) {
  const categories = [];
  const seen = new Set();
  const add = (value) => {
    const label = clean(value, 60);
    const key = label.toLowerCase();
    if (label && !seen.has(key)) { seen.add(key); categories.push(label); }
  };
  // Derive categories from the exact attached images first. Explicit
  // categories are a fallback for text-only past entries that carry no
  // indexes into the current clip's image plan.
  const indexes = attachedEntryIndexes(entry);
  indexes.forEach((i) => {
    if (imagePlan[i]) add(imagePlan[i].category || imagePlan[i].label || imagePlan[i].room);
  });
  if (categories.length) return categories;
  (Array.isArray(entry.categories) ? entry.categories : []).forEach(add);
  if (!categories.length) {
    (Array.isArray(entry.labels) ? entry.labels : []).forEach(add);
  }
  return categories;
}

function clipPositionLabel(index, total) {
  const n = Number(total) || 0;
  const i = Number(index);
  if (!n || !Number.isFinite(i)) return '';
  if (n === 1) return 'START + END CLIP (only scene)';
  if (i === 0) return 'START CLIP';
  if (i === n - 1) return 'END CLIP (final scene)';
  return '';
}

// One line per earlier scene: room, categories, what already happened
// (narration/summary), must-show details and camera — the accumulated
// "summary of the past" the writer must continue from. Image numbers from
// earlier clips are deliberately omitted: they are not attached to the clip
// currently being written and must never leak into its visual direction.
function pastSummaryLines(list = [], imagePlan = []) {
  const rows = (Array.isArray(list) ? list : [])
    .filter((entry) => entry && typeof entry === 'object')
    .slice(0, 12);
  return rows.map((entry, index) => {
    const room = clean(entry.room, 80) || `Scene ${index + 1}`;
    const categories = entryCategories(entry, imagePlan);
    const happened = clean(entry.summary || entry.narration, 600);
    const important = stripImageClauses(cleanDetails(entry.important, 400), []);
    const camera = cleanCamera(entry.camera);
    const visual = stripImageClauses(clean(entry.visualPrompt, 600), []);
    return [
      `Scene ${index + 1} — ${room}`,
      categories.length ? `categories: ${categories.join(', ')}` : '',
      happened ? `already shown (the exact line spoken): """${happened}"""` : '',
      visual ? `visual direction used: """${visual}"""` : '',
      important ? `must-show details: ${important}` : '',
      camera ? `camera: ${camera}` : '',
    ].filter(Boolean).join(' — ');
  });
}

function buildMessages({ property, agent, options = {} }) {
  const imagePlan = Array.isArray(options.imagePlan) ? options.imagePlan.slice(0, 32) : [];
  const focus = options.focus && typeof options.focus === 'object' ? options.focus : null;
  const focusPosition = Math.max(0, Number(focus?.position) || 0);
  const previous = focus?.previous && typeof focus.previous === 'object' ? focus.previous : null;
  const next = focus?.next && typeof focus.next === 'object' ? focus.next : null;
  const rawScenePlan = Array.isArray(options.scenePlan) ? options.scenePlan.slice(0, 12) : [];
  // A scene plan may arrive as scene groups with nested sub-clips. Flatten it
  // once so every downstream block sees the exact anchor-pair beat.
  const approvedScenePlan = rawScenePlan.some((row) => Array.isArray(row?.subclips) && row.subclips.length)
    ? expandSubclipPlan(rawScenePlan, imagePlan)
    : rawScenePlan;
  const subclipMode = isSubclipEntry(focus) || approvedScenePlan.some((row) => isSubclipEntry(row));
  const duration = subclipMode
    ? wholeSubclipSeconds(options.duration, SUB_CLIP_DEFAULT_SECONDS)
    : wholeSeconds(options.duration, 8);
  const activeInstruction = resolveSystemInstruction(options);
  const language = clean(options.language, 40) || 'English';
  const tone = clean(options.tone, 200) || 'warm, confident, conversational luxury real-estate host';
  // A user-created style supplies its own designated prompt; it overrides the
  // built-in presets and never triggers timestamped mode.
  const customGuide = options.styleGuide && typeof options.styleGuide === 'object'
    ? {
        label: clean(options.styleGuide.label, 80) || 'Custom style',
        direction: clean(options.styleGuide.direction, 4000),
      }
    : null;
  // Default styles are disabled: the only style is the user's custom style.
  const styleKey = 'custom';
  const timestamped = false;
  // Timestamped mode always uses the fixed four-beat 30-second plan, either
  // supplied by generateScript or rebuilt here for direct prompt tests.
  const focusRow = focus
    ? (approvedScenePlan.find((row) => row && row.id && row.id === focus.id) || approvedScenePlan[focusPosition - 1] || null)
    : null;
  const scenePlan = timestamped && !focus
    ? (Array.isArray(options.timestampedPlan) && options.timestampedPlan.length
        ? options.timestampedPlan.slice(0, 4)
        : buildTimestampedPlan(approvedScenePlan, imagePlan))
    : focus
      ? (focusRow ? [focusRow] : [])
      : approvedScenePlan;
  const sceneCount = focus ? 1 : (scenePlan.length || Math.min(12, Math.max(1, Number(options.sceneCount) || 6)));
  const styleGuide = customGuide?.direction ? customGuide : { label: 'Custom style', direction: '' };
  const customInstruction = clean(options.instructionCustom, 2000);
  const stageNotes = options.stageNotes && typeof options.stageNotes === 'object' ? options.stageNotes : {};
  const stageLabels = {
    property: 'PROPERTY STEP',
    presenter: 'PRESENTER STEP',
    images: 'IMAGES STEP',
    voice: 'VOICE STEP',
  };
  const stageInstruction = Object.entries(stageLabels)
    .map(([key, label]) => {
      const value = clean(stageNotes[key], 600);
      return value ? `${label}: ${value}` : '';
    })
    .filter(Boolean)
    .join('\n');
  const transcript = clean(options.transcript, 12000);
  const focusBudget = wordBudget(
    isSubclipEntry(focus) ? subclipSpeechSeconds(focus, duration) : (Number(options.focus?.duration) || duration)
  );
  const globalBudget = wordBudget(duration);
  // The presenter-visibility toggle is a hard override from the UI: when it is
  // off, no scene may put the presenter on camera, whatever any preset or
  // per-scene default says. When it is on, each scene-plan row's presenter
  // flag decides lip-sync vs b-roll.
  const presenterVisible = options.presenterVisible !== false && focus?.presenterVisible !== false;

  // Summary of the past: every scene already generated before the clip being
  // written. Accepted from the client as options.pastScenes / pastSummary or
  // inside the regeneration focus; falls back to the immediate previous scene.
  const rawPast = []
    .concat(Array.isArray(options.pastScenes) ? options.pastScenes : [])
    .concat(Array.isArray(options.previousScenes) ? options.previousScenes : [])
    .concat(focus && Array.isArray(focus.pastScenes) ? focus.pastScenes : [])
    .concat(focus && Array.isArray(focus.previousScenes) ? focus.previousScenes : []);
  if (!rawPast.length && previous) rawPast.push(previous);
  const pastScenes = rawPast.filter((entry) => entry && typeof entry === 'object').slice(0, 12);
  const pastSummaryText = stripImageClauses(clean(options.pastSummary || focus?.pastSummary, 4000), []);
  const pastLines = pastScenes.length ? pastSummaryLines(pastScenes, imagePlan) : [];
  const pastSummary = pastLines.length
    ? pastLines.join('\n')
    : pastSummaryText;

  // State continuity: the trailing state of the previous clip (its final
  // camera vector and the exact last narration line spoken), passed as the
  // initial state of the clip being written in sequential generation.
  const rawContinuity = (focus && focus.stateContinuity && typeof focus.stateContinuity === 'object')
    ? focus.stateContinuity
    : (options.stateContinuity && typeof options.stateContinuity === 'object' ? options.stateContinuity : null);
  const stateContinuity = rawContinuity ? {
    fromPosition: Math.max(0, Number(rawContinuity.fromPosition) || 0),
    room: clean(rawContinuity.room, 80),
    lastLine: clean(rawContinuity.lastLine, 800),
    finalCamera: cleanCamera(rawContinuity.finalCamera || rawContinuity.finalCameraVector),
  } : null;

  // HIGH-PRIORITY block: the user's own instructions plus EVERY reference and
  // category of EVERY clip, labelled START/END, with the summary of the past.
  // This is placed first in the user prompt so nothing below can override it.
  const focusIndexes = focus ? attachedEntryIndexes(focus) : [];
  const focusAllowedNumbers = focusIndexes
    .map((value) => imageDisplayNumber(imagePlan, value))
    .filter((value) => Number.isInteger(value));
  // Precomputed references win when present (sequential payloads are filtered
  // per clip, so the writer always gets this clip's images identified by
  // their stable global numbers); otherwise resolve through the image plan.
  const focusRefs = focus ? entryReferences(focus, imagePlan) : [];
  const focusCategories = focus ? entryCategories(focus, imagePlan) : [];
  const focusImportant = focus ? scopeDetailsToImages(focus.important, focusAllowedNumbers) : '';
  const focusDuration = focus
    ? (isSubclipEntry(focus) ? wholeSubclipSeconds(focus.duration, duration) : wholeSeconds(focus.duration, duration))
    : duration;
  const focusAnchorLine = focus ? anchorPairLine(focus, imagePlan) : '';
  const focusSubclipLine = focus && isSubclipEntry(focus)
    ? ` — SUB-CLIP ${Number(focus.subclipIndex || 0) + 1} OF ${Number(focus.subclipTotal) || 1} — SCENE ${Number(focus.sceneIndex || 0) + 1} OF ${Number(focus.sceneTotal) || 1}`
    : '';
  const highPriorityClips = (() => {
    if (focus) {
      const total = Number(focus.total) || scenePlan.length || focusPosition;
      const label = clipPositionLabel(focusPosition - 1, total)
        || (focus.clipLabel ? clean(focus.clipLabel, 60) : '');
      const room = clean(focus.room, 80) || 'this space';
      return [
        `TARGET CLIP — Clip ${focusPosition || 1}${total ? ` of ${total}` : ''}${label ? ` — ${label}` : ''}${focusSubclipLine} — ${room} — categories: ${focusCategories.join(', ') || 'none'} — references (identify every one individually): ${focusRefs.join('; ') || 'none'}${focusAnchorLine ? ` — ${focusAnchorLine}` : ''}${focusImportant ? ` — must-show details: ${clean(focusImportant, 600)}` : ''}${cleanDetails(focus.negatives, 600) ? ` — negatives: ${cleanDetails(focus.negatives, 600)}` : ''} — duration: ${focusDuration}s — narration speech window: ${isSubclipEntry(focus) ? subclipSpeechSeconds(focus, focusDuration) : focusDuration}s`,
      ];
    }
    if (scenePlan.length) {
      return scenePlan.map((scene, index) => {
        const label = clipPositionLabel(index, scenePlan.length) || clean(scene.clipLabel, 60);
        const refs = entryReferences(scene, imagePlan);
        const cats = entryCategories(scene, imagePlan);
        const sceneAllowedNumbers = attachedEntryIndexes(scene)
          .map((value) => imageDisplayNumber(imagePlan, value))
          .filter((value) => Number.isInteger(value));
        const important = scopeDetailsToImages(scene.important, sceneAllowedNumbers);
        const prevRoom = index > 0 ? clean(scenePlan[index - 1].room, 80) : '';
        const sceneDuration = isSubclipEntry(scene)
          ? wholeSubclipSeconds(scene.duration, duration)
          : wholeSeconds(scene.duration, duration);
        const subclipLine = isSubclipEntry(scene)
          ? `SUB-CLIP ${Number(scene.subclipIndex || 0) + 1} OF ${Number(scene.subclipTotal) || 1} (SCENE ${Number(scene.sceneIndex || 0) + 1} OF ${Number(scene.sceneTotal) || 1})`
          : '';
        const bits = [
          `Clip ${index + 1} of ${scenePlan.length}`,
          subclipLine,
          label || '',
          clean(scene.room, 80) || `Scene ${index + 1}`,
          `categories: ${cats.join(', ') || 'none'}`,
          `references: ${refs.join('; ') || 'none'}`,
          anchorPairLine(scene, imagePlan),
          important ? `must-show details: ${clean(important, 400)}` : '',
          cleanDetails(scene.negatives, 400) ? `negatives: ${cleanDetails(scene.negatives, 400)}` : '',
          prevRoom ? `continues from: ${prevRoom}` : '',
          `duration: ${sceneDuration}s`,
        ];
        return bits.filter(Boolean).join(' — ');
      });
    }
    if (imagePlan.length) {
      return imagePlan.map((photo, index) => `${imageDescriptor(imagePlan, index)} [${clean(photo.category, 60) || clean(photo.label, 60) || 'property photo'}]`);
    }
    return [];
  })();
  const subclipContext = focus && isSubclipEntry(focus)
    ? [
        'SUBCLIP CONTEXT — authoritative:',
        `- Scene ${Number(focus.sceneIndex || 0) + 1} of ${Number(focus.sceneTotal) || 1}: ${clean(focus.room, 80) || 'this space'}`,
        `- Sub-clip ${Number(focus.subclipIndex || 0) + 1} of ${Number(focus.subclipTotal) || 1} (tour clip ${focusPosition || 1} of ${Number(focus.total) || 1})`,
        focusAnchorLine ? `- ${focusAnchorLine}` : '',
        `- Duration: ${focusDuration}s (locked 5–8s window); narration speech window: ${subclipSpeechSeconds(focus, focusDuration)}s`,
        `- Presenter: ${presenterVisible && focus.presenter !== false ? 'on camera — preserve exact identity and outfit from the presenter portrait' : 'hidden — empty room, no people'}`,
        stateContinuity?.lastLine ? `- Previous sub-clip ended on: """${stateContinuity.lastLine}"""` : '',
        next ? `- Next sub-clip: ${clean(next.room, 80) || 'next space'}${entryCategories(next, imagePlan).length ? ` [${entryCategories(next, imagePlan).join(', ')}]` : ''} — do not write it` : '',
      ].filter(Boolean).join('\n')
    : '';
  const highPriorityBlock = [
    'HIGH-PRIORITY CONTEXT — HIGHEST PRIORITY (apply this before anything else; if any later or default instruction conflicts with it, this block — and especially the USER INSTRUCTION — wins):',
    [
      'USER INSTRUCTION (highest priority — follow exactly):',
      styleGuide.direction ? `- Custom video style "${styleGuide.label}": ${styleGuide.direction}` : `- Custom video style "${styleGuide.label}": (no designated prompt supplied)`,
      customInstruction ? `- Additional user rules: ${customInstruction}` : '',
      stageInstruction ? `- User instructions by stage:\n${stageInstruction}` : '',
      !presenterVisible ? '- Presenter visibility is OFF (hard override): no presenter, host or person on camera in any scene.' : '',
    ].filter(Boolean).join('\n'),
    subclipContext,
    highPriorityClips.length
      ? `EVERY CLIP REFERENCE + CATEGORIES (you must receive and use every reference of each clip — identify each image individually by number and label, reference every category, and never drop, merge or invent references):\n${highPriorityClips.join('\n')}`
      : '',
    pastSummary
      ? `SUMMARY OF THE PAST — these scenes are already shown; continue this exact accumulated story, reference it naturally, and never restart, repeat or contradict it:\n${pastSummary}`
      : 'SUMMARY OF THE PAST — no earlier scene has been shown yet; this clip opens the tour.',
    'The first clip is the START CLIP and the last clip is the END CLIP: open the tour on the START clip and land the summary + call to action on the END clip, then stop the walkthrough there.',
    stateContinuity && (stateContinuity.lastLine || stateContinuity.finalCamera)
      ? `STATE CONTINUITY — initial state for this clip, carried from clip ${stateContinuity.fromPosition || (focusPosition - 1) || ''}${stateContinuity.room ? ` (${stateContinuity.room})` : ''}: final camera vector: """${stateContinuity.finalCamera || 'the closing camera move of the previous clip'}""" — last narration line spoken: """${stateContinuity.lastLine || '(previous clip)'}""". Open this clip from exactly that camera position and continue AFTER that line; never repeat the line and never restart the walkthrough.`
      : '',
    focus
      ? `SEQUENTIAL GENERATION: clips are written ONE AFTER THE OTHER. Write ONLY this one clip now, knowing it to the line from the summary of the past above — pick up exactly where the last clip's narration and camera movement ended, do not repeat a single line already spoken, and end this clip on a clean hand-off line into the next space. The next clip will be generated afterwards from YOUR narration for this clip, so make the hand-off explicit.`
      : '',
  ].filter(Boolean).join('\n\n');

  const system = [
    activeInstruction.text,
    MANDATORY_SYSTEM_GUARDRAILS,
    'HIGHEST PRIORITY: the user instruction and every clip reference + category in the HIGH-PRIORITY CONTEXT block override all defaults. Use every reference of each clip (named individually) and every category, and continue the summary of the past scenes without restarting or repeating them. The last clip is the END clip and must land the summary and call to action.',
    'Scenes and sub-clips must flow into one another with natural transitions, one consistent tone, and no fragmented or repetitive descriptions.',
    ...(timestamped
      ? ['This request is a 30-second timestamped director sequence: the camera path, visual action and voiceover must sync to the exact segment order and timestamps.']
      : []),
    ...(!presenterVisible
      ? ['PRESENTER VISIBILITY IS OFF (hard override from the user): the presenter must never appear on camera in any scene. Write detached voiceover narration that describes the spaces without a person walking or speaking on screen, and direct every visual prompt as an empty room with no people whatsoever.']
      : []),
    presenterVisible
      ? REFERENCE_LOCK_RULES
      : REFERENCE_LOCK_RULES.replace(' unless the presenter is on camera', '').replace('no people or animals', 'no people, presenter, host or human figures whatsoever'),
  ].join(' ');

  // A focused clip only ever sees the exact images attached to its renderer
  // payload. A full-plan request sees the union of the images attached across
  // its clips — never an unassigned photo from elsewhere in the property.
  const briefImageIndexes = focus
    ? focusIndexes.filter((value) => imagePlan[value])
    : scenePlan.length
      ? [...new Set(scenePlan.flatMap((scene) => attachedEntryIndexes(scene)))]
          .filter((value) => imagePlan[value])
      : imagePlan.map((_, index) => index);
  const imageBrief = briefImageIndexes.length
    ? `AVAILABLE PROPERTY PHOTOS (already analysed, each identified individually):\n${briefImageIndexes
        .map((index) => {
          const photo = imagePlan[index];
          return `${imageDescriptor(imagePlan, index)}${photo?.category ? ` [${clean(photo.category, 60)}]` : ''}`;
        })
        .join('\n')}\n${focus ? 'These are the ONLY images attached to this clip. Use exactly these identified photos and never name an image that is not in this list.' : 'Use these exact identified photos across the scenes in a natural walkthrough order.'}`
    : '';

  const sceneBrief = scenePlan.length
    ? `APPROVED SCENE PLAN (follow this exactly — one output ${subclipMode ? 'sub-clip' : 'scene'} per row):\n${scenePlan
        .map((scene, index) => {
          const isSub = isSubclipEntry(scene);
          const seconds = isSub ? wholeSubclipSeconds(scene.duration, duration) : wholeSeconds(scene.duration, duration);
          const speechSeconds = isSub ? subclipSpeechSeconds(scene, seconds) : seconds;
          const budget = wordBudget(speechSeconds);
          const categories = entryCategories(scene, imagePlan);
          const indexes = attachedEntryIndexes(scene);
          const stamp = clean(scene.timestamp, 40)
            || (Number.isFinite(Number(scene.start)) && Number.isFinite(Number(scene.end))
              ? timestampLabel(scene.start, scene.end)
              : '');
          const beat = clean(scene.direction, 300);
          // Label the first and last clips explicitly so the writer always
          // knows the START (opening) and END (closing) clips of the tour.
          const clipLabel = index === 0 && scenePlan.length === 1
            ? 'START + END CLIP (only scene)'
            : index === 0
              ? 'START CLIP'
              : index === scenePlan.length - 1
                ? 'END CLIP (final scene)'
                : '';
          const previousRoom = index > 0 ? clean(scenePlan[index - 1].room, 80) : '';
          const presenterMode = !presenterVisible
            ? 'b-roll — presenter hidden by the visibility toggle; empty room, no people'
            : scene.presenter === true
              ? 'lip-sync — presenter on camera, walking and speaking through the space'
              : scene.presenter === false
                ? 'b-roll — empty room, no people'
                : '';
          const subLabel = isSub
            ? `SUB-CLIP ${Number(scene.subclipIndex || 0) + 1} OF ${Number(scene.subclipTotal) || 1} (SCENE ${Number(scene.sceneIndex || 0) + 1} OF ${Number(scene.sceneTotal) || 1}) — `
            : '';
          const anchorLine = anchorPairLine(scene, imagePlan);
          return `${index + 1}. ${subLabel}${clipLabel ? `${clipLabel} — ` : ''}${stamp ? `${stamp} — ` : ''}${clean(scene.room, 80) || `Scene ${index + 1}`} — ${seconds}s (${speechSeconds}s speech) — ${budget.min}–${budget.max} words${previousRoom ? ` — continues from ${previousRoom}` : ''}${beat ? ` — camera/action beat: ${beat}` : ''}${presenterMode ? ` — presenter: ${presenterMode}` : ''}${anchorLine ? ` — ${anchorLine}` : ''} — attached categories: ${categories
            .map((label) => clean(label, 60))
            .filter(Boolean)
            .join(', ') || 'none'} — attached reference images (identify every one individually): ${indexes.map((i) => imageDescriptor(imagePlan, i)).filter(Boolean).join('; ') || 'none'}`;
        })
        .join('\n')}\nWrite each row for the room shown and set photoIndex to that row's first attached photo index. Keep the attached scenes/sub-clips, rooms, durations, anchors, categories and photo groups exactly as given. Do not merge unrelated room categories into one row. Name every attached reference image individually by its image number and label in that row's visualPrompt, and never name an image number that is not listed for that row. For every sub-clip, the visualPrompt must begin on the START anchor, perform ONE stabilized camera motion (a slow forward glide or gentle pan) that tracks from the geometry of the start image into the perspective of the end image, and finish on the END anchor — no cuts, no orbit, no reversal or retracing. Keep the visual direction concise and strictly about the anchor pair. If the attached order differs from a perfect exterior-to-interior flow, use the narration to bridge the spaces so the tour still feels continuous and progressive. The first row is the START clip: open the tour there. The last row is the END clip: it must land the summary and call to action. Every row after the first must continue the story accumulated by the rows before it — the summary of the past — without restarting or repeating it.` +
      (timestamped ? '\nThe approved scene plan is the fixed 30-second timestamped sequence. Return exactly these four scenes in this order, keep each timestamp window, and write each scene\'s camera path and visual action to match its beat. Do not add, remove, merge or reorder segments.' : '')
    : '';

  const singleScene = focus
    ? (isSubclipEntry(focus) ? ' — regenerate exactly one sub-clip' : ' — regenerate exactly one scene')
    : '';
  const timestampBudgets = scenePlan
    .map((scene, index) => {
      const secs = isSubclipEntry(scene) ? subclipSpeechSeconds(scene, duration) : (Number(scene.duration) || duration);
      const budget = wordBudget(secs);
      return `row ${index + 1}${scene.timestamp ? ` (${scene.timestamp})` : ''} ${budget.min}–${budget.max} words`;
    })
    .join('; ');
  const focusSpeech = isSubclipEntry(focus) ? subclipSpeechSeconds(focus, focusDuration) : (Number(options.focus?.duration) || duration);
  const lengthRule = focus
    ? `- This ${isSubclipEntry(focus) ? 'sub-clip' : 'scene'} must be ${focusBudget.min}–${focusBudget.max} words so it fills the ${focusSpeech}s speech window (${focusDuration}s clip). Do not return a one-line summary.`
    : timestamped
      ? `- Match the timestamp windows exactly — ${timestampBudgets}. These are hard limits so the voiceover stays in sync with the 30-second camera walkthrough.`
      : `- Narration must be speakable in about ${duration} seconds at ~2.4 words per second: ${globalBudget.min}–${globalBudget.max} words per ${subclipMode ? 'sub-clip' : 'scene'}. This is a hard length requirement — never truncate a beat early and never write a short summary in place of a full beat.`;

  const timestampBlock = timestamped
    ? `TIMESTAMPED DIRECTOR SEQUENCE — 30-second window
${styleGuide.direction}
SEGMENT MAP — follow this exact order and sync the camera path, visual action and voiceover:
${scenePlan.map((scene, index) => `${index + 1}. ${scene.timestamp || timestampLabel(scene.start, scene.end)} (${scene.start}s–${scene.end}s) — ${scene.room}${scene.categories?.length ? ` [${scene.categories.join(', ')}]` : ''} — ${scene.direction}`).join('\n')}
Each scene is one timestamped beat. The narration must be written so its words fit inside that segment, and the visualPrompt must describe the camera path and visual action for that beat. Do not put timecodes, timestamps or stage directions inside the narration itself.`
    : '';

  const user = `Create a ${sceneCount}-${subclipMode ? 'sub-clip' : 'scene'} video tour script${singleScene}.

${highPriorityBlock}

NARRATIVE DIRECTIVE — this governs the entire script
${NARRATIVE_DIRECTIVE}
The property images have already been analysed; their labels are listed under AVAILABLE PROPERTY PHOTOS. Use the approved ${subclipMode ? 'scene / sub-clip' : 'scene'} plan as the canonical order and divide the narration across exactly ${sceneCount} sequential ${subclipMode ? 'sub-clips (anchor-paired beats)' : 'scenes'}.

VIDEO STYLE — ${styleGuide.label.toUpperCase()}
${styleGuide.direction}
${subclipMode ? `SUBCLIP FRAMEWORK — applies to every row
- Every sub-clip explicitly pairs a START image with an END image. The camera must begin on the start anchor's geometry and finish on the end anchor's perspective.
- Duration is locked to 5–8 whole seconds. Never request more or less.
- Use ONE stabilized camera motion only: a slow forward glide or a gentle pan. No cuts, orbit, whip pan, reversal or retracing.
- Keep visualPrompt brief, descriptive and strictly focused on the anchor pair.
- Narration is a short targeted beat timed to close precisely as the camera finishes the transition to the end anchor.
- Spatial lock: geometry, furniture and lighting must match the anchors exactly. Do not introduce unmentioned elements.
${presenterVisible ? '- Presenter integrity: preserve the exact appearance and outfit (including a fitted suit when that is what the portrait shows) across every sub-clip. No morphing, wardrobe changes or facial jitter.' : '- Presenter hidden: every sub-clip is an empty room with no people.'}
- Motion continuity: each sub-clip continues the previous one's linear path. Never reverse or retrace steps.` : ''}
${timestampBlock ? `\n${timestampBlock}` : ''}

CONTINUITY DIRECTIVE — applies to the whole tour
${CONTINUITY_DIRECTIVE}
${customInstruction ? `ADDITIONAL USER RULES — must follow:\n${customInstruction}` : ''}
${stageInstruction ? `USER INSTRUCTIONS BY STAGE — must follow where relevant to the narration:\n${stageInstruction}` : ''}
${!presenterVisible ? `PRESENTER VISIBILITY — OFF (hard override): do not put the presenter, a host or any person on camera in any scene, and do not write first-person presenter narration. Every scene is an empty room with detached voiceover.` : ''}

${presenterVisible ? REFERENCE_LOCK_RULES : REFERENCE_LOCK_RULES.replace(' unless the presenter is on camera', '').replace('no people or animals', 'no people, presenter, host or human figures whatsoever')}

PRESENTER
${agentBrief(agent)}

PROPERTY
${propertyBrief(property)}

REQUIREMENTS
- Language: ${language}. Tone: ${tone}.
- ${presenterVisible ? `The presenter speaks in first person, directly to the viewer, like a live walkthrough — not a corporate ad read.
- Make it interactive and conversational: ask the viewer a question, point things out, use natural transitions ("Now, come with me…", "Notice how…", "Picture yourself…").` : `PRESENTER VISIBILITY IS OFF: write detached, third-person voiceover narration. Never use first-person presenter language ("come with me", "I", "let me show you") and never imply a person is walking through the space — simply describe what the viewer is seeing as the camera moves.`}
- Every row after the first must explicitly reference the previous space and continue a fluid, linear camera movement from it into this one ("moving from the sitting room into the dining room through the wide doorway"), so the whole tour reads as one seamless walk. Never mention a human operator, videographer or crew.
- Every ${subclipMode ? 'sub-clip' : 'scene'} must highlight at least one concrete selling point taken from the property description/specs. Never invent facts, prices, dimensions or amenities that are not provided.
- Every narration must naturally reference each attached category assigned to that row as the walkthrough reaches it. Do not list image numbers or filenames in spoken narration.
- Follow the narrative directive for the walkthrough order: exterior first, then immersive interior spaces, then a closing summary with a clear call to action. Adapt to the rooms that actually exist in the photos and property description.
- Open with a welcoming exterior establishing shot and close on the strongest final impression — do not end on a random room.
- Use the analysed photo list below to choose each row's room. Do not invent rooms that are not present in the photos or property description.
- Each row must hand off naturally to the next (a doorway, a sightline, a shared material or a change in mood). Avoid repeating the same adjectives, phrases or selling points across beats.
- Strict spatial lock: describe only furniture, fixtures, finishes, structures, views and amenities that are actually visible in the attached reference photos. Geometry, furniture and lighting must match the anchors exactly. No virtual staging, no imagined decor, no architectural changes, no "AI showroom" look.
${imageBrief}
${sceneBrief}
${lengthRule}
- Each beat must fill its full word budget with useful detail, not filler. ${subclipMode ? 'A 5-second sub-clip needs roughly 12 words and an 8-second sub-clip roughly 19 words.' : 'A 20-second scene needs roughly 48 words, a 10-second scene roughly 24, and a 4-second scene roughly 10.'}
- Do not include stage directions, emojis, scene labels or markdown inside narration.
- visualPrompt: a concise cinematic camera direction for an image-to-video model. Name every attached reference image individually by its image number and label (for example, "Image 3 — Kitchen"), and explicitly reference every attached category in this row. Never name an image number that is not attached to this row.${subclipMode ? ' Begin on the START anchor and end on the END anchor. Use ONE stabilized motion only (slow forward glide or gentle pan) that tracks from the start image geometry into the end image perspective. Keep it brief and strictly about the anchor pair. No cuts, orbit, reversal or retracing.' : ' Describe fluid, continuous camera movement transitioning from the previous room, and keep the same light, layout and spatial continuity.'} ${presenterVisible ? 'Do not mention a human operator, crew or any people unless the row is the presenter speaking to camera. Preserve the presenter’s exact appearance and outfit across every sub-clip; no morphing or facial jitter.' : 'PRESENTER VISIBILITY IS OFF: do not mention a presenter, host, person or people anywhere — every row is an empty room. Never mention a human operator or crew either.'} Do not add furniture, fixtures, structures, views or finishes that are not visible in the attached reference photos. No virtual staging, on-screen text, captions, logos or watermarks.
- important: comma- or semicolon-separated must-show details taken only from the attached reference images (for example, "white shaker cabinets; stone island; north-facing window"). These are the concrete features the video agent must preserve. Do not name an image number that is not attached to this row.
- negatives: concrete things the video agent must avoid for this row. Start from the standard guardrail list (no invented furniture or structures, ${presenterVisible ? 'no people unless the presenter is on camera' : 'no people, presenter, host or human figures whatsoever'}, no text/logos/watermarks, no distorted geometry, warping, flicker or morphing) and add any row-specific exclusions.
- camera: a short fluid camera-move label (e.g. "slow forward glide from Image 3 toward Image 4").
- duration: ${subclipMode ? 'integer seconds locked between 5 and 8' : 'integer seconds between 4 and 30'}.

${transcript ? `The presenter already recorded this narration. Keep the script aligned to it and reuse its wording where possible:\n"""${transcript}"""` : ''}
${focus ? `REGENERATE ONE ${isSubclipEntry(focus) ? 'SUB-CLIP' : 'SCENE'} — this is ${isSubclipEntry(focus) ? 'sub-clip' : 'scene'} ${focusPosition || '?'}${Number(focus.total) ? ` of ${Number(focus.total)}` : ''}. Keep the same room (${clean(focus.room, 80)}), duration (${focusDuration}s), ${isSubclipEntry(focus) ? 'start/end anchors' : 'attached reference images'} and presenter setting.${isSubclipEntry(focus) ? ` ${focusAnchorLine}.` : ''}
${clean(focus.timestamp, 40) ? `This scene is the ${clean(focus.timestamp, 40)} segment of the 30-second timestamped sequence. Keep its camera path and visual action beat${clean(focus.direction, 300) ? `: ${clean(focus.direction, 300)}` : '.'}` : ''}
OLD SCRIPT AUTO-DELETED: when Regenerate was clicked the previous narration for this ${isSubclipEntry(focus) ? 'sub-clip' : 'scene'} was deleted in the studio and is intentionally NOT provided here — do not reproduce it. Write a completely fresh narration for this clip from its attached anchors, categories, must-show details and the summary of the past above, at the requested length.${focus.note ? ` Director note: ${clean(focus.note, 500)}` : ''}
THIS CLIP'S REFERENCES + CATEGORIES (highest priority — use every one, identified individually): categories: ${focusCategories.join(', ') || 'none'} — references: ${focusRefs.join('; ') || 'none'}.${focusPosition === 1 || (Number(focus.total) && focusPosition === Number(focus.total)) ? ` This is the ${clipPositionLabel(focusPosition - 1, Number(focus.total) || focusPosition) || 'clip'} of the tour.` : ''}${pastSummary ? `\nSUMMARY OF THE PAST for this regeneration — continue it exactly:\n${pastSummary}` : ''}
${focusImportant ? `PRESERVE these important visible details: ${clean(focusImportant, 800)}.` : ''}
${clean(focus.negatives, 800) ? `PRESERVE these negative constraints: ${clean(focus.negatives, 800)}.` : ''}
${previous ? `PREVIOUS SCENE — already generated and must be preserved exactly: ${clean(previous.room, 80) || 'previous space'}. Its narration was: """${clean(previous.narration, 800)}""".${stripImageClauses(clean(previous.visualPrompt, 600), []) ? ` Its visual direction was: """${stripImageClauses(clean(previous.visualPrompt, 600), [])}""".` : ''}${cleanCamera(previous.camera) ? ` Its camera move was: ${cleanCamera(previous.camera)}.` : ''}${clean(previous.lastLine, 800) ? ` It ended on the exact line: """${clean(previous.lastLine, 800)}""" — continue after it, never repeat it.` : ''}${cleanCamera(previous.finalCamera || previous.finalCameraVector) ? ` Its final camera vector was: ${cleanCamera(previous.finalCamera || previous.finalCameraVector)} — begin this clip from that exact camera position.` : ''} Your rewritten scene must open by explicitly referencing the ${clean(previous.room, 80).toLowerCase() || 'previous space'} and continue the exact camera movement from it. Do not contradict, repeat or restate the previous scene's wording.` : 'This is the opening scene. Establish the exterior and set up the tour without referencing a previous space.'}
${next ? (clean(next.narration, 500)
  ? `NEXT SCENE — already generated and must be preserved: ${clean(next.room, 80) || 'next space'}. Its narration was: """${clean(next.narration, 500)}""". Do not pre-empt, contradict or rewrite its content; hand off to it naturally.`
  : `NEXT SCENE — upcoming and not yet written (sequential generation writes it after this clip): ${clean(next.room, 80) || 'next space'}${entryCategories(next, imagePlan).length ? ` [${entryCategories(next, imagePlan).join(', ')}]` : ''}. End this clip with a clean hand-off toward it; it will be written next from your summary of this clip, so do not write its content yourself.`) : 'This is the final scene; land the summary and call to action.'}` : ''}

OUTPUT JSON SHAPE
{
  "title": "short tour title",
  "scenes": [
    {
      "room": "Kitchen",
      "photoIndex": 2,${timestamped ? `
      "start": 0,
      "end": 8,
      "timestamp": "0:00–0:08",
      "role": "arrival",` : ''}
      "narration": "spoken words only",
      "visualPrompt": "cinematic visual direction naming every attached image and category",
      "important": "must-show details visible in the attached photos",
      "negatives": "elements and artefacts the video agent must avoid",
      "camera": "shot label",
      "duration": ${focus ? focusDuration : duration}
    }
  ]
}`;

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function normalizeScenes(payload, { sceneCount = 6, duration = 8, imagePlan = [], subclip = false } = {}) {
  const rawScenes = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.scenes)
      ? payload.scenes
      : [];

  const scenes = rawScenes
    .map((scene, index) => {
      const narration = clean(scene?.narration ?? scene?.script ?? scene?.voiceover, 2000);
      if (!narration) return null;
      const room = clean(scene?.room ?? scene?.location ?? scene?.title, 120) || DEFAULT_ROOMS[index % DEFAULT_ROOMS.length];
      const photoIndexRaw = Number(scene?.photoIndex ?? scene?.photo_index ?? scene?.imageIndex);
      const photoIndex = Number.isInteger(photoIndexRaw)
        ? Math.max(0, Math.min(Math.max(0, imagePlan.length - 1), photoIndexRaw))
        : imagePlan.length
          ? index % imagePlan.length
          : null;
      const chosenPhoto = photoIndex != null ? imagePlan[photoIndex] : null;
      const fallbackImportant = chosenPhoto
        ? [chosenPhoto.label, chosenPhoto.category].map((value) => clean(value, 80)).filter(Boolean).join('; ')
        : '';
      const approvedIndexes = (Array.isArray(scene?.photoIndexes)
        ? scene.photoIndexes
        : Array.isArray(scene?.photo_indexes)
          ? scene.photo_indexes
          : []
      )
        .map(Number)
        .filter((n) => Number.isInteger(n) && n >= 0 && n < Math.max(1, imagePlan.length))
        .slice(0, 4);
      const photoIndexes = approvedIndexes.length ? approvedIndexes : photoIndex != null ? [photoIndex] : [];
      const startRaw = Number(scene?.start ?? scene?.startTime ?? scene?.startSeconds);
      const endRaw = Number(scene?.end ?? scene?.endTime ?? scene?.endSeconds);
      const start = Number.isFinite(startRaw) ? Math.max(0, startRaw) : null;
      const end = Number.isFinite(endRaw) ? Math.max(start ?? 0, endRaw) : null;
      const timestamp = clean(scene?.timestamp ?? scene?.timecode ?? scene?.time, 40)
        || (start != null && end != null ? timestampLabel(start, end) : '');
      return {
        id: store.id(),
        room,
        photoIndex,
        photoIndexes,
        photoLabel: chosenPhoto ? clean(chosenPhoto.label || chosenPhoto.room || chosenPhoto.category, 80) : '',
        narration,
        visualPrompt:
          clean(scene?.visualPrompt ?? scene?.visual_prompt ?? scene?.prompt, 4000) ||
          `Cinematic real-estate shot of the ${room.toLowerCase()}, slow push-in, soft natural light, high-end listing photography, no people, no text.`,
        important:
          cleanDetails(scene?.important ?? scene?.importantDetails ?? scene?.mustShow ?? scene?.details, 1200) ||
          fallbackImportant,
        negatives:
          cleanDetails(scene?.negatives ?? scene?.negative ?? scene?.negativePrompt ?? scene?.avoid, 1200) ||
          DEFAULT_NEGATIVE_PROMPT,
        camera: cleanCamera(scene?.camera ?? scene?.shot ?? scene?.cameraMove) || 'slow dolly-in',
        duration: subclip ? wholeSubclipSeconds(scene?.duration, duration) : wholeSeconds(scene?.duration, duration),
        start,
        end,
        timestamp,
        role: clean(scene?.role, 40),
        direction: clean(scene?.direction ?? scene?.beat, 300),
      };
    })
    .filter(Boolean);

  if (scenes.length) return scenes.slice(0, 12);

  // Last-resort deterministic fallback so the wizard never dead-ends.
  return mockScenes(
    { title: payload?.title || 'Property tour', rooms: rawScenes.map((s) => s?.room).filter(Boolean) },
    { sceneCount, duration }
  );
}

function mockScenes(property = {}, { sceneCount = 6, duration = 8, imagePlan = [], style = 'custom' } = {}) {
  const providedRooms = Array.isArray(property.rooms) && property.rooms.length
    ? property.rooms
    : DEFAULT_ROOMS;
  const count = Math.min(12, Math.max(1, Number(sceneCount) || 6));
  const title = clean(property.title, 200) || 'Property tour';
  const features = Array.isArray(property.features) ? property.features.filter(Boolean) : [];
  const labels = imagePlan.length
    ? imagePlan.map((photo) => clean(photo.label || photo.room || photo.category, 80)).filter(Boolean)
    : providedRooms;
  const feature = features[0] || 'the thoughtful layout';
  // Default styles are disabled, so the local fallback always uses the
  // generic closing line regardless of any legacy style value.
  void style;

  const lines = [
    `This is the heart of the home. Notice how the light moves through the space — can you picture yourself here?`,
    `Now, take a closer look at ${feature}. This is the kind of detail that changes how a home feels day to day.`,
    `Follow me — the private spaces are just as considered. Every room has been styled to feel calm and open.`,
    `Here's the part buyers always ask about: space, storage and a layout that actually works for real life.`,
    `Step this way — even the smaller details have been thought through, from the finishes to the flow.`,
    `And out here, the property really opens up and the lifestyle comes together.`,
  ];

  const closing = `That's the tour of ${title}. Picture yourself arriving here every day — reach out today and I'll arrange your private viewing.`;

  return Array.from({ length: count }, (_, index) => {
    const room = clean(labels[index % Math.max(1, labels.length)], 120) || DEFAULT_ROOMS[index % DEFAULT_ROOMS.length];
    let narration;
    if (count === 1) {
      narration = `Welcome to ${title}. ${lines[0]} ${closing}`;
    } else if (index === 0) {
      narration = `Welcome — I'm excited to show you ${title}. Come inside and see what makes this home different.`;
    } else if (index === count - 1) {
      narration = closing;
    } else {
      narration = lines[(index - 1) % lines.length];
    }
    return {
      id: store.id(),
      room,
      photoIndex: imagePlan.length ? index % imagePlan.length : null,
      photoLabel: room,
      narration,
      visualPrompt: `Fluid, continuous camera movement glides through the ${room.toLowerCase()} from the previous space, with a slow push-in and natural parallax, soft available light, photorealistic documentary real-estate footage. Approved reference image: ${room}. Show only the furniture, fixtures, finishes, structures and views visible in the reference photo — no virtual staging, no invented decor, no human operators, no added people or text overlays.`,
      important: [room, feature].map((value) => clean(value, 80)).filter(Boolean).join('; '),
      negatives: DEFAULT_NEGATIVE_PROMPT,
      camera: index === 0 ? 'continuous establishing glide' : 'continuous glide from the previous space',
      duration: wholeSeconds(duration, 8),
    };
  });
}

function applyFocus(scenes, focus, imagePlan) {
  if (!focus || !scenes.length) return scenes;
  const scene = scenes[0];
  scene.id = clean(focus.id, 80) || scene.id;
  scene.room = clean(focus.room, 120) || scene.room;
  if (focus.presenter !== undefined) scene.presenter = Boolean(focus.presenter);
  // Keep the user-approved must-show details and negative guardrails exactly
  // when regenerating one scene/sub-clip.
  if (cleanDetails(focus.important, 1200)) scene.important = cleanDetails(focus.important, 1200);
  if (cleanDetails(focus.negatives, 1200)) scene.negatives = cleanDetails(focus.negatives, 1200);

  // The regenerated clip keeps the exact reference set attached to its
  // renderer payload: a sub-clip keeps its two anchors; legacy scenes keep
  // the old three/one room-photo budget.
  const approved = attachedEntryIndexes(focus)
    .filter((n) => n < Math.max(1, imagePlan.length));
  const photoIndex = approved.length ? approved[0] : Number(focus.photoIndex);
  if (approved.length) {
    scene.photoIndexes = approved;
    scene.photoIndex = approved[0];
  } else if (Number.isInteger(photoIndex) && photoIndex >= 0 && photoIndex < Math.max(1, imagePlan.length)) {
    scene.photoIndex = photoIndex;
    scene.photoIndexes = [photoIndex];
  }
  if (scene.photoIndex != null) {
    scene.photoLabel = clean(imagePlan[scene.photoIndex]?.label || imagePlan[scene.photoIndex]?.category, 80) || scene.photoLabel;
  }
  const focusSeconds = Number(focus.duration);
  if (Number.isFinite(focusSeconds) && focusSeconds > 0) {
    scene.duration = isSubclipEntry(focus)
      ? wholeSubclipSeconds(focusSeconds, scene.duration)
      : wholeSeconds(focusSeconds, scene.duration);
  }
  if (isSubclipEntry(focus)) {
    scene.subclipId = clean(focus.subclipId || focus.id, 80) || scene.subclipId;
    scene.sceneId = clean(focus.sceneId, 80) || scene.sceneId;
    scene.subclipIndex = Number.isFinite(Number(focus.subclipIndex)) ? Number(focus.subclipIndex) : scene.subclipIndex;
    scene.subclipTotal = Number.isFinite(Number(focus.subclipTotal)) ? Number(focus.subclipTotal) : scene.subclipTotal;
    scene.sceneIndex = Number.isFinite(Number(focus.sceneIndex)) ? Number(focus.sceneIndex) : scene.sceneIndex;
    scene.sceneTotal = Number.isFinite(Number(focus.sceneTotal)) ? Number(focus.sceneTotal) : scene.sceneTotal;
    scene.startPhotoIndex = Number.isInteger(Number(focus.startPhotoIndex)) ? Number(focus.startPhotoIndex) : scene.startPhotoIndex;
    scene.endPhotoIndex = Number.isInteger(Number(focus.endPhotoIndex)) ? Number(focus.endPhotoIndex) : scene.endPhotoIndex;
    scene.startReference = clean(focus.startReference, 160) || scene.startReference;
    scene.endReference = clean(focus.endReference, 160) || scene.endReference;
  }

  // The timestamped cut keeps each regenerated scene on its original beat,
  // camera path and visual action so the 30-second sequence stays in sync.
  if (clean(focus.timestamp, 40)) scene.timestamp = clean(focus.timestamp, 40);
  if (Number.isFinite(Number(focus.start))) scene.start = Math.max(0, Number(focus.start));
  if (Number.isFinite(Number(focus.end))) scene.end = Math.max(Number(scene.start) || 0, Number(focus.end));
  if (clean(focus.role, 40)) scene.role = clean(focus.role, 40);
  if (clean(focus.direction, 300)) scene.direction = clean(focus.direction, 300);

  // Regenerating any scene after the first must continue the exact tour that
  // was already approved: open by explicitly referencing the previous space
  // and carry the same physical camera movement into this one.
  const previous = focus.previous && typeof focus.previous === 'object' ? focus.previous : null;
  const previousRoom = clean(previous?.room, 80);
  const room = clean(scene.room, 80);
  if (previousRoom && Number(focus.position) > 1) {
    const previousLower = previousRoom.toLowerCase();
    const roomLower = room.toLowerCase();
    const narration = clean(scene.narration, 4000);
    if (narration && !narration.toLowerCase().includes(previousLower)) {
      const bridge = previousLower === roomLower
        ? `Continuing in the ${roomLower}, `
        : `Moving from the ${previousLower} into the ${roomLower}, `;
      scene.narration = `${bridge}${narration.charAt(0).toLowerCase()}${narration.slice(1)}`;
    }
    const prompt = clean(scene.visualPrompt, 2000);
    if (prompt && !prompt.toLowerCase().includes(previousLower)) {
      scene.visualPrompt = `Continuous camera movement transitions from the ${previousLower} into the ${roomLower}. ${prompt}`;
    }
  }
  return scenes;
}

// A local, spoken-only line for each timestamped beat. It is used only when
// the script model returns fewer scenes than the four-beat cut, so the fallback
// still follows the ordered arrival → pan → adjoining flow → hallway exit.
function timestampedFallbackNarration(segment = {}) {
  const room = clean(segment.room, 80) || 'this space';
  const category = clean(segment.categories?.[0], 60) || room;
  if (segment.role === 'arrival') {
    return `Welcome. We begin at the ${room}, holding a steady anchor frame as the ${category} sets the tone for the tour.`;
  }
  if (segment.role === 'features') {
    return `A slow pan carries us into the ${room}, revealing the ${category} and the details that make this space feel considered.`;
  }
  if (segment.role === 'adjoining') {
    return `The flow leads naturally into the adjoining ${room}, where the ${category} continues the same calm, open rhythm.`;
  }
  return 'A clean exit through the hallway closes the tour, with one last look at the home and a simple next step.';
}

// Force the model output onto the fixed timestamped plan. Missing scenes are
// filled from the deterministic fallback so the 30-second cut is never short a
// beat; every scene carries its start, end, timestamp and camera/action beat.
function applyTimestampedPlan(scenes, plan, { property = {}, imagePlan = [] } = {}) {
  if (!Array.isArray(plan) || !plan.length) return scenes;
  const fallback = mockScenes(property, {
    sceneCount: plan.length,
    duration: wholeSeconds(plan[0]?.duration, 8),
    imagePlan,
    style: 'timestamped',
  });
  return plan.map((segment, index) => {
    const generated = scenes[index] || null;
    const base = { ...(generated || fallback[index] || {}) };
    if (!generated) base.narration = timestampedFallbackNarration(segment);
    base.room = segment.room || base.room;
    if (segment.photoIndexes?.length) {
      base.photoIndexes = segment.photoIndexes.slice();
      base.photoIndex = segment.photoIndexes[0];
      base.photoLabel = clean(segment.labels?.[0] || imagePlan[segment.photoIndexes[0]]?.label || segment.room, 80);
    } else if (segment.photoIndex != null) {
      base.photoIndex = segment.photoIndex;
      base.photoIndexes = [segment.photoIndex];
    }
    base.duration = wholeSeconds(segment.duration, base.duration);
    base.start = segment.start;
    base.end = segment.end;
    base.timestamp = segment.timestamp;
    base.role = segment.role;
    base.camera = segment.camera;
    base.direction = segment.direction;
    const beat = `Timestamp ${segment.timestamp} — ${segment.direction}`;
    const prompt = clean(base.visualPrompt, 2000);
    base.visualPrompt = prompt && prompt.toLowerCase().includes(segment.timestamp.toLowerCase())
      ? prompt
      : `${beat} ${prompt || `Fluid, continuous camera movement through the ${segment.room} from the previous space.`}`;
    return base;
  });
}

// ── Backend pipeline: sequential iteration + dynamic image filtering ─────
// The backend strictly controls the pipeline. Scenes are processed 1..N
// one at a time (never concurrently: the next clip is only requested after
// the current clip's generation has completed and its status event emitted).
// Before any payload reaches the script writer, the image array is filtered
// down to ONLY the asset IDs assigned to that specific scene — every other
// scene's images (and their indexes) are stripped. State continuity is the
// trailing summary of clip N-1: its final camera vector and its exact last
// narration line become the initial state input of clip N.

function lastSentence(text) {
  const value = clean(text, 4000);
  if (!value) return '';
  const parts = value.match(/[^.!?…]+(?:[.!?…]+["')\]]*)?/g) || [];
  const sentences = parts.map((part) => part.trim()).filter(Boolean);
  return sentences.length ? sentences[sentences.length - 1] : value;
}

// The trailing state a finished clip hands to the next one.
function trailingStateFor(scene = {}, { position = 0, total = 0, categories = [], references = [], row = {} } = {}) {
  const narration = clean(scene.narration, 2000);
  const finalCamera = cleanCamera(scene.camera) || lastSentence(clean(scene.visualPrompt, 2000));
  return {
    position: Number(position) || 0,
    total: Number(total) || 0,
    id: clean(scene.id, 80),
    room: clean(scene.room, 80),
    categories: (Array.isArray(categories) ? categories : []).map((value) => clean(value, 60)).filter(Boolean),
    references: (Array.isArray(references) ? references : []).map((value) => clean(value, 120)).filter(Boolean),
    narration,
    lastLine: lastSentence(narration),
    finalCamera,
    visualPrompt: clean(scene.visualPrompt, 600),
    important: cleanDetails(scene.important, 800),
    negatives: cleanDetails(scene.negatives, 800),
    camera: cleanCamera(scene.camera),
    ...trailingSubclipMeta(scene, row),
  };
}

// A past clip as carried into the next clip's payload: text continuity only
// (references named individually, categories, last line, final camera) —
// its image indexes/assets are stripped, never re-sent to the writer.
function stateToPastEntry(state = {}) {
  return {
    id: state.id || undefined,
    room: state.room,
    categories: state.categories || [],
    references: state.references || [],
    narration: state.narration,
    summary: state.narration,
    lastLine: state.lastLine,
    finalCamera: state.finalCamera,
    finalCameraVector: state.finalCamera,
    visualPrompt: state.visualPrompt,
    camera: state.camera || state.finalCamera,
    important: state.important,
    negatives: state.negatives,
    ...trailingSubclipMeta(state, state),
  };
}

function pastSummaryTextFromStates(states = []) {
  return (Array.isArray(states) ? states : []).map((state, index) => {
    const sceneLabel = Number(state.subclipTotal) > 1
      ? `Scene ${Number(state.sceneIndex) + 1} · Sub-clip ${Number(state.subclipIndex) + 1} of ${state.subclipTotal}`
      : `Scene ${index + 1}`;
    return [
    `${sceneLabel} — ${state.room || `Clip ${state.position || index + 1}`}`,
    state.subclipTotal > 1 && state.startReference ? `anchors: ${state.startReference} → ${state.endReference || state.startReference}` : '',
    state.categories?.length ? `categories: ${state.categories.join(', ')}` : '',
    state.references?.length ? `references: ${state.references.join('; ')}` : '',
    state.lastLine ? `last line spoken: """${state.lastLine}"""` : '',
    state.finalCamera ? `final camera: ${state.finalCamera}` : '',
  ].filter(Boolean).join(' — ');
  }).join('\n');
}

// Approved scene rows for sequential generation. Falls back to grouping the
// analysed images by category when the client sent no explicit plan.
function sequentialPlanRows(options = {}, imagePlan = []) {
  const rows = (Array.isArray(options.scenePlan) ? options.scenePlan : [])
    .slice(0, 12)
    .filter((row) => row && typeof row === 'object');
  if (rows.length) {
    // Sub-clip plans expand into one flat row per anchor pair; legacy scene
    // rows stay as a single clip each.
    const expanded = rows.some((row) => Array.isArray(row.subclips) && row.subclips.length)
      ? expandSubclipPlan(rows, imagePlan)
      : rows.map((row, index) => ({
          ...row,
          sceneId: row.sceneId || row.id,
          sceneIndex: index,
          sceneTotal: rows.length,
          subclipIndex: Number.isFinite(Number(row.subclipIndex)) ? Number(row.subclipIndex) : 0,
          subclipTotal: Number.isFinite(Number(row.subclipTotal)) ? Number(row.subclipTotal) : 1,
          subclipId: clean(row.subclipId, 80) || undefined,
          duration: isSubclipEntry(row) ? wholeSubclipSeconds(row.duration, SUB_CLIP_DEFAULT_SECONDS) : wholeSeconds(row.duration, options.duration),
        }));
    return expanded;
  }
  const groups = new Map();
  (Array.isArray(imagePlan) ? imagePlan : []).forEach((photo, index) => {
    const category = clean(photo.category || photo.label || photo.room, 60) || 'Interior';
    const key = category.toLowerCase();
    if (!groups.has(key)) {
      groups.set(key, {
        room: clean(photo.label || photo.room || category, 80) || category,
        categories: [category],
        labels: [],
        photoIndexes: [],
      });
    }
    const group = groups.get(key);
    group.labels.push(clean(photo.label || category, 80));
    group.photoIndexes.push(index);
  });
  const count = Math.min(12, Math.max(1, Number(options.sceneCount) || 6));
  return [...groups.values()].slice(0, count).map((group, index, list) => ({
    ...group,
    photoIndex: group.photoIndexes[0] ?? null,
    duration: wholeSeconds(options.duration, 8),
    sceneId: undefined,
    sceneIndex: index,
    sceneTotal: list.length,
    subclipIndex: 0,
    subclipTotal: 1,
  }));
}

// Trailing state for continuity. Keep anchor/sub-clip metadata with the state
// so the next beat can begin from the exact same camera and narrative line.
function trailingSubclipMeta(scene = {}, row = {}) {
  if (!isSubclipEntry(row)) return {};
  return {
    subclipId: clean(scene.subclipId || row.subclipId, 80),
    sceneId: clean(scene.sceneId || row.sceneId, 80),
    subclipIndex: Number.isFinite(Number(row.subclipIndex)) ? Number(row.subclipIndex) : null,
    subclipTotal: Number.isFinite(Number(row.subclipTotal)) ? Number(row.subclipTotal) : null,
    sceneIndex: Number.isFinite(Number(row.sceneIndex)) ? Number(row.sceneIndex) : null,
    sceneTotal: Number.isFinite(Number(row.sceneTotal)) ? Number(row.sceneTotal) : null,
    startPhotoIndex: Number.isInteger(Number(row.startPhotoIndex)) ? Number(row.startPhotoIndex) : null,
    endPhotoIndex: Number.isInteger(Number(row.endPhotoIndex)) ? Number(row.endPhotoIndex) : null,
    startReference: clean(row.startReference, 160),
    endReference: clean(row.endReference, 160),
  };
}

function applyTrailingSubclipMeta(state = {}, scene = {}, row = {}) {
  const meta = trailingSubclipMeta(scene, row);
  return { ...state, ...Object.fromEntries(Object.entries(meta).filter(([, value]) => value != null && value !== '')) };
}

// Scope a focused (single-clip) request to ONLY that scene's images before
// anything reaches the script writer: the image plan becomes just this
// scene's photos, the focus indexes are remapped into that filtered array,
// earlier clips are carried as text-only continuity entries (no image
// indexes), and the next clip is named by room + categories only. The
// returned scene's photo indexes are restored to full property numbering.
function scopeFocusOptions(options = {}) {
  const imagePlan = Array.isArray(options.imagePlan) ? options.imagePlan.slice(0, 32) : [];
  const focus = options.focus && typeof options.focus === 'object' ? options.focus : null;
  if (!focus || !imagePlan.length) return { options, restoreScene: (scene) => scene };
  const globalIndexes = attachedEntryIndexes(focus).filter((i) => imagePlan[i]);
  if (!globalIndexes.length) return { options, restoreScene: (scene) => scene };

  // Preserve the property-wide display number even when the caller's image
  // plan has no explicit index field: the filtered plan must never renumber
  // this clip's images from 1 again.
  const filtered = globalIndexes.map((i) => {
    const photo = imagePlan[i];
    return {
      ...photo,
      index: Number.isInteger(Number(photo?.index)) ? Number(photo.index) : i,
    };
  });
  const positionOf = new Map(globalIndexes.map((globalIndex, position) => [globalIndex, position]));
  const references = globalIndexes.map((i) => imageDescriptor(imagePlan, i)).filter(Boolean);
  const categories = entryCategories(focus, imagePlan);
  const allowedNumbers = globalIndexes
    .map((i) => imageDisplayNumber(imagePlan, i))
    .filter((value) => Number.isInteger(value));
  const labels = globalIndexes
    .map((i) => clean(imagePlan[i].label || imagePlan[i].category || imagePlan[i].room, 80))
    .filter(Boolean);

  const toPastEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return null;
    const carried = { ...entry };
    delete carried.photoIndexes;
    delete carried.photoIndex;
    carried.references = entryReferences(entry, imagePlan);
    carried.categories = entryCategories(entry, imagePlan);
    return carried;
  };
  const mapPast = (list) => (Array.isArray(list) ? list : []).map(toPastEntry).filter(Boolean);

  const mapAnchorIndex = (value) => {
    const n = Number(value);
    return Number.isInteger(n) && positionOf.has(n) ? positionOf.get(n) : null;
  };
  const scopedFocus = {
    ...focus,
    photoIndexes: globalIndexes.map((globalIndex) => positionOf.get(globalIndex)),
    photoIndex: positionOf.get(globalIndexes[0]),
    startPhotoIndex: mapAnchorIndex(focus.startPhotoIndex),
    endPhotoIndex: mapAnchorIndex(focus.endPhotoIndex),
    references,
    categories,
    labels,
    important: scopeDetailsToImages(focus.important, allowedNumbers),
    camera: cleanCamera(focus.camera),
    previous: toPastEntry(focus.previous),
    next: focus.next && typeof focus.next === 'object'
      ? {
          room: clean(focus.next.room, 80),
          categories: entryCategories(focus.next, imagePlan),
          narration: '',
        }
      : null,
    pastScenes: mapPast(focus.pastScenes),
  };
  const focusIsSubclip = isSubclipEntry(focus);
  const scopedRow = {
    id: clean(focus.id, 80) || undefined,
    sceneId: clean(focus.sceneId, 80) || undefined,
    subclipId: clean(focus.subclipId || focus.id, 80) || undefined,
    subclipIndex: Number.isFinite(Number(focus.subclipIndex)) ? Number(focus.subclipIndex) : 0,
    subclipTotal: Number.isFinite(Number(focus.subclipTotal)) ? Number(focus.subclipTotal) : 1,
    sceneIndex: Number.isFinite(Number(focus.sceneIndex)) ? Number(focus.sceneIndex) : 0,
    sceneTotal: Number.isFinite(Number(focus.sceneTotal)) ? Number(focus.sceneTotal) : 1,
    startPhotoIndex: scopedFocus.startPhotoIndex,
    endPhotoIndex: scopedFocus.endPhotoIndex,
    startReference: clean(focus.startReference, 160),
    endReference: clean(focus.endReference, 160),
    leadSeconds: Number(focus.leadSeconds ?? focus.lead) || 0,
    tailSeconds: Number(focus.tailSeconds ?? focus.tail) || 0,
    room: clean(focus.room, 120),
    photoIndexes: scopedFocus.photoIndexes,
    photoIndex: scopedFocus.photoIndex,
    categories,
    labels,
    references,
    important: scopeDetailsToImages(focus.important, allowedNumbers),
    negatives: cleanDetails(focus.negatives, 1200),
    camera: cleanCamera(focus.camera),
    presenter: focus.presenter,
    duration: focusIsSubclip
      ? wholeSubclipSeconds(focus.duration, options.duration)
      : wholeSeconds(focus.duration, options.duration),
    start: focus.start,
    end: focus.end,
    timestamp: clean(focus.timestamp, 40),
    role: clean(focus.role, 40),
    direction: clean(focus.direction, 300),
    position: focus.position,
    total: focus.total,
    clipLabel: clean(focus.clipLabel, 60),
    isStart: focus.isStart,
    isEnd: focus.isEnd,
  };

  return {
    options: {
      ...options,
      imagePlan: filtered,
      scenePlan: [scopedRow],
      pastScenes: mapPast(options.pastScenes),
      previousScenes: mapPast(options.previousScenes),
      focus: scopedFocus,
    },
    restoreScene(scene) {
      if (!scene || typeof scene !== 'object') return scene;
      const restored = (Array.isArray(scene.photoIndexes) ? scene.photoIndexes : [])
        .map((position) => globalIndexes[Number(position)])
        .filter((value) => Number.isInteger(value));
      if (restored.length) {
        scene.photoIndexes = restored;
        scene.photoIndex = restored[0];
      } else if (Number.isInteger(Number(scene.photoIndex)) && globalIndexes[Number(scene.photoIndex)] != null) {
        scene.photoIndex = globalIndexes[Number(scene.photoIndex)];
        scene.photoIndexes = [scene.photoIndex];
      }
      if (scene.photoIndex != null && imagePlan[scene.photoIndex]) {
        scene.photoLabel = clean(
          imagePlan[scene.photoIndex].label || imagePlan[scene.photoIndex].category || imagePlan[scene.photoIndex].room,
          80,
        ) || scene.photoLabel;
      }
      // Anchor indexes inside the model payload refer to the filtered image
      // array; restore them to full property numbering.
      for (const field of ['startPhotoIndex', 'endPhotoIndex']) {
        if (scene[field] == null) continue;
        const mapped = globalIndexes[Number(scene[field])];
        if (Number.isInteger(mapped)) scene[field] = mapped;
      }
      return scene;
    },
  };
}

async function generateScript({ property, agent, options = {} }) {
  // Dynamic image filtering: a focused clip is scoped to ONLY its own scene's
  // images before the payload reaches the script writer (see
  // scopeFocusOptions). Returned photo indexes are restored afterwards.
  const scoped = scopeFocusOptions(options);
  options = scoped.options;
  const models = store.getModels().script;
  const scriptModel = clean(options.model, 200) || models.model;
  const imagePlan = Array.isArray(options.imagePlan) ? options.imagePlan.slice(0, 32) : [];
  const focus = options.focus || null;
  const focusIsSubclip = isSubclipEntry(focus);
  const rawScenePlan = Array.isArray(options.scenePlan) ? options.scenePlan.slice(0, 12) : [];
  const approvedScenePlan = rawScenePlan.some((row) => Array.isArray(row?.subclips) && row.subclips.length)
    ? expandSubclipPlan(rawScenePlan, imagePlan)
    : rawScenePlan;
  const subclipMode = focusIsSubclip || approvedScenePlan.some((row) => isSubclipEntry(row));
  const duration = subclipMode
    ? wholeSubclipSeconds(options.duration, SUB_CLIP_DEFAULT_SECONDS)
    : wholeSeconds(options.duration, 8);
  // Default styles are disabled: generation always runs as the user's
  // custom style (options.styleGuide), never a built-in preset.
  const styleKey = 'custom';
  const timestamped = false;
  // The timestamped style always generates the fixed four-beat 30-second cut.
  // Regenerating one scene keeps that scene's approved timestamp from the focus.
  const timestampedPlan = timestamped && !focus ? buildTimestampedPlan(approvedScenePlan, imagePlan) : null;
  const scenePlan = timestampedPlan || approvedScenePlan;
  const sceneCount = scenePlan.length || Math.min(12, Math.max(1, Number(options.sceneCount) || 6));
  const focusDuration = focus
    ? (focusIsSubclip ? wholeSubclipSeconds(focus.duration, duration) : wholeSeconds(focus.duration, duration))
    : duration;

  // NO MOCK MODE for script generation: there is no local/fake fallback.
  // Every clip is written by the live script model, one clip at a time, and
  // any failure (no key, mock forced, model error, empty output) surfaces as
  // a real error instead of silently substituting invented scenes.
  if (String(process.env.MOCK_MODE || '').toLowerCase() === 'true') {
    throw new openrouter.LlmError('Script generation requires a live model — mock mode is disabled. Unset MOCK_MODE to generate real narration.', 503);
  }
  if (!openrouter.isConfigured()) {
    throw new openrouter.LlmError('Script generation requires a live OpenRouter model — mock mode is disabled. Add your OpenRouter API key in the admin console first.', 503);
  }

  try {
    const messages = buildMessages({
      property,
      agent,
      options: { ...options, scenePlan: approvedScenePlan, timestampedPlan },
    });
    const candidates = scriptModelCandidates(scriptModel);
    // Try every model in the fallback chain once, then give the final model
    // one short retry if it failed transiently (upstream rate limit/outage).
    const attemptModels = [...candidates];
    if (candidates.length) attemptModels.push(candidates[candidates.length - 1]);
    const attempts = [];
    let result = null;
    let parsed = null;
    for (let index = 0; index < attemptModels.length; index += 1) {
      const candidate = attemptModels[index];
      const previous = attempts[attempts.length - 1] || null;
      if (previous && previous.model === candidate) {
        if (!isTransientScriptModelError(previous.error)) break;
        await waitForRetry(SCRIPT_MODEL_RETRY_DELAY_MS);
      }
      try {
        const chatResult = await openrouter.chat({
          model: candidate,
          messages,
          temperature: Number(models.temperature) || 0.7,
          maxTokens: Number(models.maxTokens) || 4096,
          jsonMode: true,
        });
        const candidateParsed = openrouter.parseJsonLoose(chatResult.content);
        const usable = (Array.isArray(candidateParsed?.scenes) ? candidateParsed.scenes : [])
          .filter((s) => clean(s?.narration ?? s?.script ?? s?.voiceover, 2000));
        if (!usable.length) {
          throw new openrouter.LlmError('The script model returned no usable narration — no mock fallback is substituted. Please try generating again.', 502);
        }
        const fallbackAttempts = attempts.map(({ model, error }) => ({
          model,
          status: Number(error?.status) || null,
          message: error?.message || '',
        }));
        result = {
          ...chatResult,
          model: chatResult.model || candidate,
          ...(attempts.some((attempt) => attempt.model !== candidate)
            ? { fallbackFrom: scriptModel, fallbackAttempts }
            : attempts.length
              ? { retried: true }
              : {}),
        };
        parsed = candidateParsed;
        break;
      } catch (err) {
        attempts.push({ model: candidate, error: err });
        if (index === attemptModels.length - 1) throw aggregateScriptModelErrors(attempts);
        if (!shouldTryNextScriptModel(err)) throw aggregateScriptModelErrors(attempts);
      }
    }
    if (!result || !parsed) throw aggregateScriptModelErrors(attempts);
    let normalized = normalizeScenes(parsed, { sceneCount, duration, imagePlan, subclip: subclipMode });
    if (timestampedPlan) {
      normalized = applyTimestampedPlan(normalized, timestampedPlan, { property, imagePlan });
    }
    let fitted = applyFocus(normalized, focus, imagePlan).slice(0, focus ? 1 : undefined);
    // Carry the anchor-pair metadata from the approved plan onto each output
    // so the sequential pipeline and the studio can map every beat by id.
    fitted = fitted.map((scene, index) => {
      const row = focus || scenePlan[index] || {};
      if (!row || !isSubclipEntry(row)) return scene;
      scene.subclipId = clean(row.subclipId || row.id, 80) || scene.subclipId;
      scene.sceneId = clean(row.sceneId, 80) || scene.sceneId;
      scene.subclipIndex = Number.isFinite(Number(row.subclipIndex)) ? Number(row.subclipIndex) : scene.subclipIndex;
      scene.subclipTotal = Number.isFinite(Number(row.subclipTotal)) ? Number(row.subclipTotal) : scene.subclipTotal;
      scene.sceneIndex = Number.isFinite(Number(row.sceneIndex)) ? Number(row.sceneIndex) : scene.sceneIndex;
      scene.sceneTotal = Number.isFinite(Number(row.sceneTotal)) ? Number(row.sceneTotal) : scene.sceneTotal;
      scene.startPhotoIndex = Number.isInteger(Number(row.startPhotoIndex)) ? Number(row.startPhotoIndex) : scene.startPhotoIndex;
      scene.endPhotoIndex = Number.isInteger(Number(row.endPhotoIndex)) ? Number(row.endPhotoIndex) : scene.endPhotoIndex;
      scene.startReference = clean(row.startReference, 160) || scene.startReference;
      scene.endReference = clean(row.endReference, 160) || scene.endReference;
      return scene;
    });
    const locked = enforceReferenceLock(fitted, {
      scenePlan: focus ? [focus] : scenePlan,
      imagePlan,
      presenterVisible: options.presenterVisible !== false,
    });
    // Sequential generation sends one focused clip at a time; the final clip
    // (position == total) still lands the summary + call to action.
    const isFinalClip = Boolean(focus)
      && Number(focus.total) > 0
      && Number(focus.position) === Number(focus.total);
    const scenes = enforceNarrationLengths(locked, {
      property,
      style: styleKey,
      scenePlan: focus ? [focus] : scenePlan,
      duration: focus ? focusDuration : duration,
      closing: !focus || isFinalClip,
    });
    return {
      title: clean(parsed?.title, 200) || '',
      scenes: scenes.map((scene) => scoped.restoreScene(scene)),
      model: result.model,
      requestedModel: scriptModel,
      modelFallback: Boolean(result.fallbackFrom),
      mock: false,
      style: styleKey,
      sequential: Boolean(focus),
      usage: result.usage,
    };
  } catch (err) {
    // No mock fallback: surface the real failure so the user can retry.
    // In sequential generation the client keeps every clip already written
    // and reports exactly which clip stopped the run.
    if (err && typeof err === 'object' && 'status' in err) throw err;
    throw new openrouter.LlmError(`Script model failed: ${err?.message || 'unknown error'}`, 502);
  }
}

// Sequential backend pipeline: iterate scenes 1..N, awaiting each clip's
// generation (and its status event) before initiating the next. Each clip
// is sent to the writer with ONLY its own scene's images, and with clip
// N-1's trailing state (final camera vector + last narration line) as its
// initial state input. Status events are emitted per clip so the UI can
// display every clip the moment it is generated:
//   { type: 'clip-start',    position, total, message: 'Writing clip n of N...' }
//   { type: 'clip-complete', position, total, message: 'Clip n Complete', scene, state }
//   { type: 'error',         position, total, completed, scenes }
//   { type: 'done',          total, scenes }
async function generateScriptSequential({ property, agent, options = {}, onEvent } = {}) {
  const emit = (event) => {
    if (typeof onEvent === 'function') onEvent(event);
  };
  const shouldStop = typeof options.shouldStop === 'function' ? options.shouldStop : null;
  const imagePlanAll = Array.isArray(options.imagePlan) ? options.imagePlan.slice(0, 32) : [];
  const rows = sequentialPlanRows(options, imagePlanAll);
  if (!rows.length) {
    throw new openrouter.LlmError('Sequential script generation needs the approved scene plan with its image groups first.', 400);
  }
  const total = rows.length;
  const scenes = [];
  const states = [];
  let title = '';
  let model = '';

  for (let index = 0; index < total; index += 1) {
    if (shouldStop && shouldStop()) {
      throw new openrouter.LlmError('Sequential script generation was cancelled.', 499);
    }
    const row = rows[index];
    const position = index + 1;
    const isLast = position === total;
    const isSub = isSubclipEntry(row);
    const rowDuration = isSub
      ? wholeSubclipSeconds(row.duration, options.duration)
      : wholeSeconds(row.duration, options.duration);
    const rowPresenter = options.presenterVisible !== false && row.presenter === true;
    const rowLead = rowPresenter
      ? Math.min(5, Math.max(0, Number(row.leadSeconds ?? row.lead ?? options.walkLead) || 0))
      : 0;
    const rowTail = rowPresenter
      ? Math.min(5, Math.max(0, Number(row.tailSeconds ?? row.tail ?? options.walkTail) || 0))
      : 0;
    const rowSubclipId = clean(row.subclipId || row.id, 80) || null;
    const rowSceneId = clean(row.sceneId || row.id, 80) || null;
    const rowStart = Number.isInteger(Number(row.startPhotoIndex)) && row.startPhotoIndex !== null
      ? Number(row.startPhotoIndex)
      : null;
    const rowEnd = Number.isInteger(Number(row.endPhotoIndex)) && row.endPhotoIndex !== null
      ? Number(row.endPhotoIndex)
      : null;
    const rowStartRef = anchorReference(row, imagePlanAll, 'start');
    const rowEndRef = anchorReference(row, imagePlanAll, 'end');

    // Dynamic image filtering for THIS clip: for a sub-clip, only its two
    // anchor images (presenter portrait is added later by the renderer);
    // legacy scenes keep the old first-three/one room-photo budget.
    const globalIndexes = attachedEntryIndexes(row).filter((i) => imagePlanAll[i]);
    // Keep each photo's original property-wide number in the filtered plan.
    const filteredImagePlan = globalIndexes.map((i) => {
      const photo = imagePlanAll[i];
      return {
        ...photo,
        index: Number.isInteger(Number(photo?.index)) ? Number(photo.index) : i,
      };
    });
    const allowedNumbers = globalIndexes
      .map((i) => imageDisplayNumber(imagePlanAll, i))
      .filter((value) => Number.isInteger(value));
    const categories = entryCategories(row, imagePlanAll);
    const references = globalIndexes.map((i) => imageDescriptor(imagePlanAll, i)).filter(Boolean);
    const labels = globalIndexes
      .map((i) => clean(imagePlanAll[i].label || imagePlanAll[i].category || imagePlanAll[i].room, 80))
      .filter(Boolean);
    const clipLabel = clean(row.clipLabel, 60) || clipPositionLabel(index, total);

    emit({
      type: 'clip-start',
      position,
      total,
      message: `Writing clip ${position} of ${total}...`,
      clipLabel,
      room: clean(row.room, 80),
      sceneId: rowSceneId,
      subclipId: rowSubclipId,
      subclipIndex: isSub ? Number(row.subclipIndex) || 0 : 0,
      subclipTotal: isSub ? Number(row.subclipTotal) || 1 : 1,
      sceneIndex: Number(row.sceneIndex) || 0,
      sceneTotal: Number(row.sceneTotal) || rows.length,
      startPhotoIndex: rowStart,
      endPhotoIndex: rowEnd,
      startReference: rowStartRef,
      endReference: rowEndRef,
      duration: rowDuration,
    });

    // State continuity: clip N-1's trailing state (final camera vector +
    // last narration line) is clip N's initial state input.
    const previousState = states.length ? states[states.length - 1] : null;
    const pastScenes = states.map(stateToPastEntry);
    const pastSummary = pastSummaryTextFromStates(states);
    const nextRow = rows[index + 1] || null;

    const focus = {
      id: clean(row.id, 80) || undefined,
      room: clean(row.room, 120),
      narration: '',
      oldScriptDeleted: true,
      visualPrompt: '',
      important: scopeDetailsToImages(row.important, allowedNumbers),
      negatives: cleanDetails(row.negatives, 1200) || DEFAULT_NEGATIVE_PROMPT,
      camera: cleanCamera(row.camera),
      // Indexes into THIS clip's filtered image array only.
      photoIndex: globalIndexes.length ? 0 : null,
      photoIndexes: globalIndexes.map((_, filteredPosition) => filteredPosition),
      labels,
      categories,
      references,
      presenter: row.presenter,
      presenterVisible: options.presenterVisible !== false && row.presenterVisible !== false,
      duration: rowDuration,
      leadSeconds: rowLead,
      tailSeconds: rowTail,
      subclipId: rowSubclipId || undefined,
      sceneId: rowSceneId || undefined,
      subclipIndex: isSub ? Number(row.subclipIndex) || 0 : 0,
      subclipTotal: isSub ? Number(row.subclipTotal) || 1 : 1,
      sceneIndex: Number(row.sceneIndex) || 0,
      sceneTotal: Number(row.sceneTotal) || rows.length,
      startPhotoIndex: rowStart,
      endPhotoIndex: rowEnd,
      startReference: rowStartRef,
      endReference: rowEndRef,
      start: row.start,
      end: row.end,
      timestamp: clean(row.timestamp, 40),
      role: clean(row.role, 40),
      direction: clean(row.direction, 300),
      position,
      total,
      clipLabel,
      isStart: index === 0,
      isEnd: isLast,
      pastScenes,
      pastSummary,
      previous: previousState ? stateToPastEntry(previousState) : null,
      stateContinuity: previousState ? {
        fromPosition: previousState.position,
        room: previousState.room,
        lastLine: previousState.lastLine,
        finalCamera: previousState.finalCamera,
      } : null,
      // The next clip is named by room + categories only — none of its
      // images enter this clip's payload.
      next: nextRow ? {
        room: clean(nextRow.room, 80),
        categories: entryCategories(nextRow, imagePlanAll),
      } : null,
    };
    const scopedRow = {
      ...row,
      photoIndexes: focus.photoIndexes,
      photoIndex: focus.photoIndex,
      categories,
      labels,
      references,
      clipLabel,
      position,
      total,
      isStart: index === 0,
      isEnd: isLast,
      subclipId: rowSubclipId || undefined,
      sceneId: rowSceneId || undefined,
      subclipIndex: isSub ? Number(row.subclipIndex) || 0 : 0,
      subclipTotal: isSub ? Number(row.subclipTotal) || 1 : 1,
      sceneIndex: Number(row.sceneIndex) || 0,
      sceneTotal: Number(row.sceneTotal) || rows.length,
      startPhotoIndex: rowStart,
      endPhotoIndex: rowEnd,
      startReference: rowStartRef,
      endReference: rowEndRef,
    };

    let result;
    try {
      result = await generateScript({
        property,
        agent,
        options: {
          ...options,
          sceneCount: 1,
          duration: rowDuration,
          sequential: true,
          imagePlan: filteredImagePlan,
          scenePlan: [scopedRow],
          pastScenes,
          pastSummary,
          stateContinuity: focus.stateContinuity,
          focus,
        },
      });
    } catch (err) {
      emit({
        type: 'error',
        position,
        total,
        message: `Clip ${position} failed: ${err?.message || 'unknown error'}`,
        error: err?.message || 'Script generation failed',
        status: err?.status || 502,
        completed: scenes.length,
        scenes: scenes.slice(),
      });
      throw err;
    }

    const scene = (result.scenes || [])[0];
    if (!scene || !clean(scene.narration, 2000)) {
      const err = new openrouter.LlmError(`The script model returned no narration for clip ${position}.`, 502);
      emit({
        type: 'error',
        position,
        total,
        message: err.message,
        error: err.message,
        status: 502,
        completed: scenes.length,
        scenes: scenes.slice(),
      });
      throw err;
    }

    // Restore this scene's photo indexes to the full property numbering.
    if (globalIndexes.length) {
      const restored = (Array.isArray(scene.photoIndexes) ? scene.photoIndexes : [])
        .map((filteredPosition) => globalIndexes[Number(filteredPosition)])
        .filter((value) => Number.isInteger(value));
      if (restored.length) {
        scene.photoIndexes = restored;
        scene.photoIndex = restored[0];
        scene.photoLabel = clean(
          imagePlanAll[restored[0]]?.label || imagePlanAll[restored[0]]?.category || imagePlanAll[restored[0]]?.room,
          80,
        ) || scene.photoLabel;
      }
    }

    if (result.title && !title) title = result.title;
    if (result.model) model = result.model;
    scenes.push(scene);

    if (isSub) {
      scene.subclipId = clean(scene.subclipId || rowSubclipId, 80) || scene.subclipId;
      scene.sceneId = clean(scene.sceneId || rowSceneId, 80) || scene.sceneId;
      scene.subclipIndex = Number(scene.subclipIndex) || 0;
      scene.subclipTotal = Number(scene.subclipTotal) || (Number(row.subclipTotal) || 1);
      scene.sceneIndex = Number(row.sceneIndex) || 0;
      scene.sceneTotal = Number(row.sceneTotal) || rows.length;
      scene.startPhotoIndex = rowStart;
      scene.endPhotoIndex = rowEnd;
      scene.startReference = rowStartRef || scene.startReference || '';
      scene.endReference = rowEndRef || scene.endReference || '';
      scene.duration = rowDuration;
    }

    const state = trailingStateFor(scene, { position, total, categories, references, row });
    states.push(state);

    // The clip is fully generated and its status event is emitted BEFORE
    // the next iteration starts — the UI displays it as it lands.
    emit({
      type: 'clip-complete',
      position,
      total,
      message: `Clip ${position} Complete`,
      clipLabel,
      sceneId: rowSceneId,
      subclipId: rowSubclipId,
      subclipIndex: isSub ? Number(row.subclipIndex) || 0 : 0,
      subclipTotal: isSub ? Number(row.subclipTotal) || 1 : 1,
      startPhotoIndex: rowStart,
      endPhotoIndex: rowEnd,
      duration: rowDuration,
      scene,
      state: {
        position: state.position,
        room: state.room,
        lastLine: state.lastLine,
        finalCamera: state.finalCamera,
        categories: state.categories,
        references: state.references,
        ...(isSub ? {
          subclipId: state.subclipId,
          sceneId: state.sceneId,
          startPhotoIndex: state.startPhotoIndex,
          endPhotoIndex: state.endPhotoIndex,
        } : {}),
      },
    });
  }

  emit({
    type: 'done',
    total,
    message: `All ${total} clips written one after another.`,
    scenes: scenes.slice(),
  });

  return {
    title,
    scenes,
    model,
    mock: false,
    style: 'custom',
    sequential: true,
    usage: null,
  };
}

module.exports = {
  generateScript,
  generateScriptSequential,
  scriptModelCandidates,
  scopeFocusOptions,
  sequentialPlanRows,
  trailingStateFor,
  stateToPastEntry,
  lastSentence,
  mockScenes,
  normalizeScenes,
  buildMessages,
  propertyBrief,
  agentBrief,
  enforceNarrationLengths,
  enforceReferenceLock,
  wordBudget,
  countWords,
  pastSummaryLines,
  buildTimestampedPlan,
  TIMESTAMPED_SEGMENTS,
  CONTINUITY_DIRECTIVE,
  DEFAULT_SYSTEM_INSTRUCTION,
  MANDATORY_SYSTEM_GUARDRAILS,
  SUB_CLIP_MIN_SECONDS,
  SUB_CLIP_MAX_SECONDS,
  SUB_CLIP_DEFAULT_SECONDS,
  wholeSubclipSeconds,
  subclipSpeechSeconds,
  resolveSystemInstruction,
  expandSubclipPlan,
  exclusiveAnchorPairs,
  anchorReference,
  anchorPairLine,
  isSubclipEntry,
  DEFAULT_NEGATIVE_PROMPT,
  DEFAULT_ROOMS,
};
