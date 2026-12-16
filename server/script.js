'use strict';

const store = require('./store');
const openrouter = require('./openrouter');

const DEFAULT_ROOMS = ['Front Exterior', 'Living Room', 'Kitchen', 'Primary Bedroom', 'Bathroom', 'Backyard'];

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
  const cameraMotion = /(fluid|continuous|smooth|seamless|transition|moves? (?:from|through|into)|walk(?:ing|s)? (?:from|through|into))/i;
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
    if (!cameraMotion.test(prompt)) {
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
    // The approved scene plan is authoritative: every scene must fill the
    // duration the user assigned to it, not whatever the model echoed back.
    const plannedSeconds = Number(planned.duration);
    const seconds = wholeSeconds(
      (Number.isFinite(plannedSeconds) && plannedSeconds > 0 ? plannedSeconds : 0) ||
      Number(scene.duration) ||
      Number(duration) ||
      8,
      duration
    );
    const budget = wordBudget(seconds);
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
    scene.duration = wholeSeconds(seconds, duration);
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
  const approvedScenePlan = Array.isArray(options.scenePlan) ? options.scenePlan.slice(0, 12) : [];
  const duration = wholeSeconds(options.duration, 8);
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
  const focusBudget = wordBudget(Number(options.focus?.duration) || duration);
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
  const highPriorityClips = (() => {
    if (focus) {
      const total = Number(focus.total) || scenePlan.length || focusPosition;
      const label = clipPositionLabel(focusPosition - 1, total)
        || (focus.clipLabel ? clean(focus.clipLabel, 60) : '');
      const room = clean(focus.room, 80) || 'this space';
      return [
        `TARGET CLIP — Clip ${focusPosition || 1}${total ? ` of ${total}` : ''}${label ? ` — ${label}` : ''} — ${room} — categories: ${focusCategories.join(', ') || 'none'} — references (identify every one individually): ${focusRefs.join('; ') || 'none'}${focusImportant ? ` — must-show details: ${clean(focusImportant, 600)}` : ''}${cleanDetails(focus.negatives, 600) ? ` — negatives: ${cleanDetails(focus.negatives, 600)}` : ''} — duration: ${wholeSeconds(focus.duration, duration)}s`,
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
        const bits = [
          `Clip ${index + 1} of ${scenePlan.length}`,
          label || '',
          clean(scene.room, 80) || `Scene ${index + 1}`,
          `categories: ${cats.join(', ') || 'none'}`,
          `references: ${refs.join('; ') || 'none'}`,
          important ? `must-show details: ${clean(important, 400)}` : '',
          cleanDetails(scene.negatives, 400) ? `negatives: ${cleanDetails(scene.negatives, 400)}` : '',
          prevRoom ? `continues from: ${prevRoom}` : '',
          `duration: ${wholeSeconds(scene.duration, duration)}s`,
        ];
        return bits.filter(Boolean).join(' — ');
      });
    }
    if (imagePlan.length) {
      return imagePlan.map((photo, index) => `${imageDescriptor(imagePlan, index)} [${clean(photo.category, 60) || clean(photo.label, 60) || 'property photo'}]`);
    }
    return [];
  })();
  const highPriorityBlock = [
    'HIGH-PRIORITY CONTEXT — HIGHEST PRIORITY (apply this before anything else; if any later or default instruction conflicts with it, this block — and especially the USER INSTRUCTION — wins):',
    [
      'USER INSTRUCTION (highest priority — follow exactly):',
      styleGuide.direction ? `- Custom video style "${styleGuide.label}": ${styleGuide.direction}` : `- Custom video style "${styleGuide.label}": (no designated prompt supplied)`,
      customInstruction ? `- Additional user rules: ${customInstruction}` : '',
      stageInstruction ? `- User instructions by stage:\n${stageInstruction}` : '',
      !presenterVisible ? '- Presenter visibility is OFF (hard override): no presenter, host or person on camera in any scene.' : '',
    ].filter(Boolean).join('\n'),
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
    'You are a senior real-estate video director and scriptwriter.',
    'You write spoken walkthrough narration that guides the viewer seamlessly through the property with fluid, continuous camera movement.',
    'Every script is one continuous, progressive walkthrough — exterior first, then logically through the interior, ending with a strong summary and call to action.',
    'HIGHEST PRIORITY: the user instruction and every clip reference + category in the HIGH-PRIORITY CONTEXT block override all defaults. Use every reference of each clip (named individually) and every category, and continue the summary of the past scenes without restarting or repeating them. The last clip is the END clip and must land the summary and call to action.',
    'Clips are generated sequentially, one after the other: each clip is written knowing the exact narration line and camera movement of the clip before it (the summary of the past), and must hand off cleanly to the clip after it.',
    'Scenes must flow into one another with natural transitions, one consistent tone, and no fragmented or repetitive descriptions.',
    ...(timestamped
      ? ['This request is a 30-second timestamped director sequence: the camera path, visual action and voiceover must sync to the exact segment order and timestamps.']
      : []),
    ...(!presenterVisible
      ? ['PRESENTER VISIBILITY IS OFF (hard override from the user): the presenter must never appear on camera in any scene. Write detached voiceover narration that describes the spaces without a person walking or speaking on screen, and direct every visual prompt as an empty room with no people whatsoever.']
      : []),
    'Each scene must meet its word budget. Never return an abbreviated summary when a full scene is requested.',
    'The property photos are the only source of truth. Never invent rooms, furniture, fixtures, structures, views or finishes that are not visible in them.',
    'Never mention a human camera operator, videographer or crew in the narration.',
    presenterVisible
      ? REFERENCE_LOCK_RULES
      : REFERENCE_LOCK_RULES.replace(' unless the presenter is on camera', '').replace('no people or animals', 'no people, presenter, host or human figures whatsoever'),
    'Return ONLY valid JSON. No markdown fences, no commentary.',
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
    ? `APPROVED SCENE PLAN (follow this exactly — one output scene per row):\n${scenePlan
        .map((scene, index) => {
          const seconds = wholeSeconds(scene.duration, duration);
          const budget = wordBudget(seconds);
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
          return `${index + 1}. ${clipLabel ? `${clipLabel} — ` : ''}${stamp ? `${stamp} — ` : ''}${clean(scene.room, 80) || `Scene ${index + 1}`} — ${seconds}s — ${budget.min}–${budget.max} words${previousRoom ? ` — continues from ${previousRoom}` : ''}${beat ? ` — camera/action beat: ${beat}` : ''}${presenterMode ? ` — presenter: ${presenterMode}` : ''} — attached categories: ${categories
            .map((label) => clean(label, 60))
            .filter(Boolean)
            .join(', ') || 'none'} — attached reference images (identify every one individually): ${indexes.map((i) => imageDescriptor(imagePlan, i)).filter(Boolean).join('; ') || 'none'}`;
        })
        .join('\n')}\nWrite each scene for the room shown and set photoIndex to that scene's first attached photo index. Keep the attached scenes, rooms, durations, categories and photo groups exactly as given. Do not merge unrelated room categories into one scene. Name every attached reference image individually by its image number and label in that scene's visualPrompt, and never name an image number that is not listed for that scene. If the attached order differs from a perfect exterior-to-interior flow, use the narration to bridge the spaces so the tour still feels continuous and progressive. The first scene is the START clip: open the tour there. The last scene is the END clip: it must land the summary and call to action. Every scene after the first must continue the story accumulated by the scenes before it — the summary of the past — without restarting or repeating it.` +
      (timestamped ? '\nThe approved scene plan is the fixed 30-second timestamped sequence. Return exactly these four scenes in this order, keep each timestamp window, and write each scene\'s camera path and visual action to match its beat. Do not add, remove, merge or reorder segments.' : '')
    : '';

  const singleScene = focus ? ' — regenerate exactly one scene' : '';
  const timestampBudgets = scenePlan
    .map((scene, index) => {
      const budget = wordBudget(Number(scene.duration) || duration);
      return `scene ${index + 1}${scene.timestamp ? ` (${scene.timestamp})` : ''} ${budget.min}–${budget.max} words`;
    })
    .join('; ');
  const lengthRule = focus
    ? `- This scene must be ${focusBudget.min}–${focusBudget.max} words so it fills ${Number(options.focus?.duration) || duration} seconds of narration. Do not return a one-line summary.`
    : timestamped
      ? `- Match the timestamp windows exactly — ${timestampBudgets}. These are hard limits so the voiceover stays in sync with the 30-second camera walkthrough.`
      : `- Narration must be speakable in about ${duration} seconds at ~2.4 words per second: ${globalBudget.min}–${globalBudget.max} words per scene. This is a hard length requirement — never truncate a scene early and never write a short summary in place of a full scene.`;

  const timestampBlock = timestamped
    ? `TIMESTAMPED DIRECTOR SEQUENCE — 30-second window
${styleGuide.direction}
SEGMENT MAP — follow this exact order and sync the camera path, visual action and voiceover:
${scenePlan.map((scene, index) => `${index + 1}. ${scene.timestamp || timestampLabel(scene.start, scene.end)} (${scene.start}s–${scene.end}s) — ${scene.room}${scene.categories?.length ? ` [${scene.categories.join(', ')}]` : ''} — ${scene.direction}`).join('\n')}
Each scene is one timestamped beat. The narration must be written so its words fit inside that segment, and the visualPrompt must describe the camera path and visual action for that beat. Do not put timecodes, timestamps or stage directions inside the narration itself.`
    : '';

  const user = `Create a ${sceneCount}-scene video tour script${singleScene}.

${highPriorityBlock}

NARRATIVE DIRECTIVE — this governs the entire script
${NARRATIVE_DIRECTIVE}
The property images have already been analysed; their labels are listed under AVAILABLE PROPERTY PHOTOS. Use the approved scene plan as the canonical scene order and divide the narration across exactly ${sceneCount} sequential scenes.

VIDEO STYLE — ${styleGuide.label.toUpperCase()}
${styleGuide.direction}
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
- Every scene after the first must explicitly reference the previous space and describe a fluid, continuous camera movement from it into this one ("moving from the sitting room into the dining room through the wide doorway"), so the whole tour reads as one seamless walk. Never mention a human operator, videographer or crew.
- Every scene must highlight at least one concrete selling point taken from the property description/specs. Never invent facts, prices, dimensions or amenities that are not provided.
- Every narration must naturally reference each attached category assigned to that scene as the walkthrough reaches it. Do not list image numbers or filenames in spoken narration.
- Follow the narrative directive for the walkthrough order: exterior first, then immersive interior spaces, then a closing summary with a clear call to action. Adapt to the rooms that actually exist in the photos and property description.
- Open with a welcoming exterior establishing shot and close on the strongest final impression — do not end on a random room.
- Use the analysed photo list below to choose each scene's room. Do not invent rooms that are not present in the photos or property description.
- Each scene must hand off naturally to the next (a doorway, a sightline, a shared material or a change in mood). Avoid repeating the same adjectives, phrases or selling points across scenes.
- Strict anchoring: describe only furniture, fixtures, finishes, structures, views and amenities that are actually visible in the attached reference photos. No virtual staging, no imagined decor, no architectural changes, no "AI showroom" look.
${imageBrief}
${sceneBrief}
${lengthRule}
- Each scene must fill its full word budget with useful detail, not filler. A 20-second scene needs roughly 48 words, a 10-second scene roughly 24, and a 4-second scene roughly 10.
- Do not include stage directions, emojis, scene labels or markdown inside narration.
- visualPrompt: a cinematic camera direction for an image-to-video model. Name every attached reference image individually by its image number and label (for example, "Image 3 — Kitchen"), and explicitly reference every attached category in this scene. Never name an image number that is not attached to this scene. Describe fluid, continuous camera movement transitioning from the previous room, and keep the same light, layout and spatial continuity. ${presenterVisible ? 'Do not mention a human operator, crew or any people unless the scene is the presenter speaking to camera.' : 'PRESENTER VISIBILITY IS OFF: do not mention a presenter, host, person or people anywhere — every scene is an empty room. Never mention a human operator or crew either.'} Do not add furniture, fixtures, structures, views or finishes that are not visible in the attached reference photos. No virtual staging, on-screen text, captions, logos or watermarks.
- important: comma- or semicolon-separated must-show details taken only from the attached reference images (for example, "white shaker cabinets; stone island; north-facing window"). These are the concrete features the video agent must preserve. Do not name an image number that is not attached to this scene.
- negatives: concrete things the video agent must avoid for this scene. Start from the standard guardrail list (no invented furniture or structures, ${presenterVisible ? 'no people unless the presenter is on camera' : 'no people, presenter, host or human figures whatsoever'}, no text/logos/watermarks, no distorted geometry, flicker or morphing) and add any scene-specific exclusions.
- camera: a short fluid camera-move label (e.g. "continuous glide from hallway into living room").
- duration: integer seconds between 4 and 30.

${transcript ? `The presenter already recorded this narration. Keep the script aligned to it and reuse its wording where possible:\n"""${transcript}"""` : ''}
${focus ? `REGENERATE ONE SCENE — this is scene ${focusPosition || '?'}${Number(focus.total) ? ` of ${Number(focus.total)}` : ''}. Keep the same room (${clean(focus.room, 80)}), duration and attached reference images.
${clean(focus.timestamp, 40) ? `This scene is the ${clean(focus.timestamp, 40)} segment of the 30-second timestamped sequence. Keep its camera path and visual action beat${clean(focus.direction, 300) ? `: ${clean(focus.direction, 300)}` : '.'}` : ''}
OLD SCRIPT AUTO-DELETED: when Regenerate was clicked the previous narration for this scene was deleted in the studio and is intentionally NOT provided here — do not reproduce it. Write a completely fresh narration for this clip from its attached references, categories, must-show details and the summary of the past above, at the requested length.${focus.note ? ` Director note: ${clean(focus.note, 500)}` : ''}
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
      "duration": ${duration}
    }
  ]
}`;

  return [
    { role: 'system', content: system },
    { role: 'user', content: user },
  ];
}

function normalizeScenes(payload, { sceneCount = 6, duration = 8, imagePlan = [] } = {}) {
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
        duration: wholeSeconds(scene?.duration, duration),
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
  // when regenerating one scene.
  if (cleanDetails(focus.important, 1200)) scene.important = cleanDetails(focus.important, 1200);
  if (cleanDetails(focus.negatives, 1200)) scene.negatives = cleanDetails(focus.negatives, 1200);

  // The regenerated clip keeps the exact reference set attached to its
  // renderer payload (presenter: first three room photos; b-roll: one).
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
  if (Number.isFinite(focusSeconds) && focusSeconds > 0) scene.duration = wholeSeconds(focusSeconds, scene.duration);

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
function trailingStateFor(scene = {}, { position = 0, total = 0, categories = [], references = [] } = {}) {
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
  };
}

function pastSummaryTextFromStates(states = []) {
  return (Array.isArray(states) ? states : []).map((state, index) => [
    `Scene ${index + 1} — ${state.room || `Clip ${state.position || index + 1}`}`,
    state.categories?.length ? `categories: ${state.categories.join(', ')}` : '',
    state.references?.length ? `references: ${state.references.join('; ')}` : '',
    state.lastLine ? `last line spoken: """${state.lastLine}"""` : '',
    state.finalCamera ? `final camera: ${state.finalCamera}` : '',
  ].filter(Boolean).join(' — ')).join('\n');
}

// Approved scene rows for sequential generation. Falls back to grouping the
// analysed images by category when the client sent no explicit plan.
function sequentialPlanRows(options = {}, imagePlan = []) {
  const rows = (Array.isArray(options.scenePlan) ? options.scenePlan : [])
    .slice(0, 12)
    .filter((row) => row && typeof row === 'object');
  if (rows.length) return rows;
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
  return [...groups.values()].slice(0, count).map((group) => ({
    ...group,
    photoIndex: group.photoIndexes[0] ?? null,
    duration: wholeSeconds(options.duration, 8),
  }));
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

  const scopedFocus = {
    ...focus,
    photoIndexes: globalIndexes.map((globalIndex) => positionOf.get(globalIndex)),
    photoIndex: positionOf.get(globalIndexes[0]),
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
  const scopedRow = {
    id: clean(focus.id, 80) || undefined,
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
    duration: wholeSeconds(focus.duration, options.duration),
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
  const approvedScenePlan = Array.isArray(options.scenePlan) ? options.scenePlan.slice(0, 12) : [];
  const duration = wholeSeconds(options.duration, 8);
  // Default styles are disabled: generation always runs as the user's
  // custom style (options.styleGuide), never a built-in preset.
  const styleKey = 'custom';
  const timestamped = false;
  // The timestamped style always generates the fixed four-beat 30-second cut.
  // Regenerating one scene keeps that scene's approved timestamp from the focus.
  const timestampedPlan = timestamped && !focus ? buildTimestampedPlan(approvedScenePlan, imagePlan) : null;
  const scenePlan = timestampedPlan || approvedScenePlan;
  const sceneCount = scenePlan.length || Math.min(12, Math.max(1, Number(options.sceneCount) || 6));
  const focusDuration = focus ? wholeSeconds(focus.duration, duration) : duration;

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
    const result = await openrouter.chat({
      model: scriptModel,
      messages: buildMessages({
        property,
        agent,
        options: { ...options, scenePlan: approvedScenePlan, timestampedPlan },
      }),
      temperature: Number(models.temperature) || 0.7,
      maxTokens: Number(models.maxTokens) || 4096,
      jsonMode: true,
    });
    const parsed = openrouter.parseJsonLoose(result.content);
    const usableScenes = (Array.isArray(parsed?.scenes) ? parsed.scenes : [])
      .filter((s) => clean(s?.narration ?? s?.script ?? s?.voiceover, 2000));
    if (!usableScenes.length) {
      throw new openrouter.LlmError('The script model returned no usable narration — no mock fallback is substituted. Please try generating again.', 502);
    }
    let normalized = normalizeScenes(parsed, { sceneCount, duration, imagePlan });
    if (timestampedPlan) {
      normalized = applyTimestampedPlan(normalized, timestampedPlan, { property, imagePlan });
    }
    const fitted = applyFocus(normalized, focus, imagePlan).slice(0, focus ? 1 : undefined);
    const locked = enforceReferenceLock(fitted, {
      scenePlan: focus ? [] : scenePlan,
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
      scenePlan: focus ? [] : scenePlan,
      duration: focus ? focusDuration : duration,
      closing: !focus || isFinalClip,
    });
    return {
      title: clean(parsed?.title, 200) || '',
      scenes: scenes.map((scene) => scoped.restoreScene(scene)),
      model: result.model,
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

    // Dynamic image filtering for THIS clip: only the exact images attached
    // to its renderer payload (presenter: first three room photos; b-roll:
    // one). Every other image from the scene group is stripped here.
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
      sceneId: clean(row.id, 80) || null,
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
      duration: wholeSeconds(row.duration, options.duration),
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
    };

    let result;
    try {
      result = await generateScript({
        property,
        agent,
        options: {
          ...options,
          sceneCount: 1,
          duration: wholeSeconds(focus.duration, options.duration),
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

    const state = trailingStateFor(scene, { position, total, categories, references });
    states.push(state);

    // The clip is fully generated and its status event is emitted BEFORE
    // the next iteration starts — the UI displays it as it lands.
    emit({
      type: 'clip-complete',
      position,
      total,
      message: `Clip ${position} Complete`,
      clipLabel,
      scene,
      state: {
        position: state.position,
        room: state.room,
        lastLine: state.lastLine,
        finalCamera: state.finalCamera,
        categories: state.categories,
        references: state.references,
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
  DEFAULT_NEGATIVE_PROMPT,
  DEFAULT_ROOMS,
};
