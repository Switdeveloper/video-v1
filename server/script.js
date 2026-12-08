'use strict';

const store = require('./store');
const openrouter = require('./openrouter');

const DEFAULT_ROOMS = ['Front Exterior', 'Living Room', 'Kitchen', 'Primary Bedroom', 'Bathroom', 'Backyard'];

// Preset video styles exposed in the Script Studio. The label is shown in the
// UI; the direction is injected into every generation prompt.
const STYLE_GUIDES = {
  walkthrough: {
    label: 'Walkthrough',
    direction:
      'An immersive, guided walkthrough. Sound like you are touring the home with the viewer beside you: describe what you see, point out flow and light, and build a progressive sense of discovery.',
  },
  'sales-pitch': {
    label: 'Sales pitch',
    direction:
      'A persuasive, high-energy sales pitch. Lead with the strongest lifestyle and investment benefits, use confident benefit-led phrasing, and close with an urgent, specific call to action.',
  },
  rental: {
    label: 'Rental',
    direction:
      'A practical rental and investment presentation. Emphasise move-in readiness, low-maintenance living, location convenience, transport, amenities and rental potential without inventing facts.',
  },
};

const WORDS_PER_SECOND = 2.4;

// Governing narrative brief for every generated tour. Keep this wording stable:
// it is the contract that makes separate scenes read as one continuous walkthrough.
const NARRATIVE_DIRECTIVE =
  'Analyze the provided property images and divide them into the specified number of sequential scenes. ' +
  'Structure the script as a continuous, progressive walkthrough starting from the exterior, moving logically through interior spaces, and concluding with a strong summary and call to action. ' +
  'Ensure each scene naturally transitions into the next, maintaining a consistent tone and avoiding fragmented or repetitive descriptions.';

function clean(value, max = 4000) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function cleanStyle(value) {
  const key = String(value || '').trim().toLowerCase();
  return STYLE_GUIDES[key] ? key : 'walkthrough';
}

function countWords(value) {
  return String(value == null ? '' : value).trim().split(/\s+/).filter(Boolean).length;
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
  (ctx) => `Picture your own furniture here — the proportions work beautifully.`,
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

function enforceNarrationLengths(scenes, { property = {}, style = 'walkthrough', scenePlan = [], duration = 8 } = {}) {
  const features = Array.isArray(property.features)
    ? property.features.map((feature) => clean(feature, 120)).filter(Boolean)
    : String(property.features || '').split(',').map((feature) => clean(feature, 120)).filter(Boolean);
  return scenes.map((scene, index) => {
    const planned = scenePlan[index] || {};
    // The approved scene plan is authoritative: every scene must fill the
    // duration the user assigned to it, not whatever the model echoed back.
    const plannedSeconds = Number(planned.duration);
    const seconds = Math.min(30, Math.max(4,
      (Number.isFinite(plannedSeconds) && plannedSeconds > 0 ? plannedSeconds : 0) ||
      Number(scene.duration) ||
      Number(duration) ||
      8));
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
    scene.narration = narration;
    scene.duration = Math.round(seconds);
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

function buildMessages({ property, agent, options = {} }) {
  const imagePlan = Array.isArray(options.imagePlan) ? options.imagePlan.slice(0, 32) : [];
  const focus = options.focus && typeof options.focus === 'object' ? options.focus : null;
  const scenePlan = Array.isArray(options.scenePlan) ? options.scenePlan.slice(0, 12) : [];
  const sceneCount = focus ? 1 : (scenePlan.length || Math.min(12, Math.max(1, Number(options.sceneCount) || 6)));
  const duration = Math.min(30, Math.max(4, Number(options.duration) || 8));
  const language = clean(options.language, 40) || 'English';
  const tone = clean(options.tone, 200) || 'warm, confident, conversational luxury real-estate host';
  const styleKey = cleanStyle(options.style);
  const styleGuide = STYLE_GUIDES[styleKey];
  const transcript = clean(options.transcript, 12000);
  const focusBudget = wordBudget(Number(options.focus?.duration) || duration);
  const globalBudget = wordBudget(duration);

  const system = [
    'You are a senior real-estate video director and scriptwriter.',
    'You write spoken walkthrough narration for a presenter who is physically touring the property.',
    'Every script is one continuous, progressive walkthrough — exterior first, then logically through the interior, ending with a strong summary and call to action.',
    'Scenes must flow into one another with natural transitions, one consistent tone, and no fragmented or repetitive descriptions.',
    'Each scene must meet its word budget. Never return an abbreviated summary when a full scene is requested.',
    'Return ONLY valid JSON. No markdown fences, no commentary.',
  ].join(' ');

  const imageBrief = imagePlan.length
    ? `AVAILABLE PROPERTY PHOTOS (already analysed):\n${imagePlan
        .map((photo, index) => `${index + 1}. ${clean(photo.label || photo.room || photo.category, 80) || 'Unlabelled photo'}${photo.category ? ` [${clean(photo.category, 60)}]` : ''}`)
        .join('\n')}\nUse these exact labelled photos across the scenes in a natural walkthrough order.`
    : '';

  const sceneBrief = scenePlan.length
    ? `APPROVED SCENE PLAN (follow this exactly — one output scene per row):\n${scenePlan
        .map((scene, index) => {
          const seconds = Math.min(30, Math.max(4, Number(scene.duration) || duration));
          const budget = wordBudget(seconds);
          const categories = (Array.isArray(scene.categories) ? scene.categories : scene.labels) || [];
          return `${index + 1}. ${clean(scene.room, 80) || `Scene ${index + 1}`} — ${seconds}s — ${budget.min}–${budget.max} words — approved categories: ${categories
            .map((label) => clean(label, 60))
            .filter(Boolean)
            .join(', ') || 'none'} — approved images: ${(Array.isArray(scene.labels) ? scene.labels : []).map((label) => clean(label, 60)).filter(Boolean).join(', ') || 'none'} (photo indexes: ${(Array.isArray(scene.photoIndexes) ? scene.photoIndexes : [scene.photoIndex]).filter((n) => Number.isInteger(Number(n))).join(', ') || 'none'})`;
        })
        .join('\n')}\nWrite each scene for the room shown and set photoIndex to that scene's first approved photo index. Keep the approved scenes, rooms, durations, categories and photo groups exactly as given. Do not merge unrelated room categories into one scene. If the approved order differs from a perfect exterior-to-interior flow, use the narration to bridge the spaces so the tour still feels continuous and progressive. The final scene must land the summary and call to action.`
    : '';

  const singleScene = focus ? ' — regenerate exactly one scene' : '';
  const lengthRule = focus
    ? `- This scene must be ${focusBudget.min}–${focusBudget.max} words so it fills ${Number(options.focus?.duration) || duration} seconds of narration. Do not return a one-line summary.`
    : `- Narration must be speakable in about ${duration} seconds at ~2.4 words per second: ${globalBudget.min}–${globalBudget.max} words per scene. This is a hard length requirement — never truncate a scene early and never write a short summary in place of a full scene.`;

  const user = `Create a ${sceneCount}-scene video tour script${singleScene}.

NARRATIVE DIRECTIVE — this governs the entire script
${NARRATIVE_DIRECTIVE}
The property images have already been analysed; their labels are listed under AVAILABLE PROPERTY PHOTOS. Use the approved scene plan as the canonical scene order and divide the narration across exactly ${sceneCount} sequential scenes.

VIDEO STYLE — ${styleGuide.label.toUpperCase()}
${styleGuide.direction}

PRESENTER
${agentBrief(agent)}

PROPERTY
${propertyBrief(property)}

REQUIREMENTS
- Language: ${language}. Tone: ${tone}.
- The presenter speaks in first person, directly to the viewer, like a live walkthrough — not a corporate ad read.
- Make it interactive and conversational: ask the viewer a question, point things out, use natural transitions ("Now, come with me…", "Notice how…", "Picture yourself…").
- Every scene must highlight at least one concrete selling point taken from the property description/specs. Never invent facts, prices, dimensions or amenities that are not provided.
- Follow the narrative directive for the walkthrough order: exterior first, then immersive interior spaces, then a closing summary with a clear call to action. Adapt to the rooms that actually exist in the photos and property description.
- Open with a welcoming exterior establishing shot and close on the strongest final impression — do not end on a random room.
- Use the analysed photo list below to choose each scene's room. Do not invent rooms that are not present in the photos or property description.
- Each scene must hand off naturally to the next (a doorway, a sightline, a shared material or a change in mood). Avoid repeating the same adjectives, phrases or selling points across scenes.
${imageBrief}
${sceneBrief}
${lengthRule}
- Each scene must fill its full word budget with useful detail, not filler. A 20-second scene needs roughly 48 words, a 10-second scene roughly 24, and a 4-second scene roughly 10.
- Do not include stage directions, emojis, scene labels or markdown inside narration.
- visualPrompt: a cinematic camera direction for an image-to-video model. Describe motion only (slow push-in, gentle pan, rack focus), the room, light and mood. Do not mention people unless the scene is the presenter speaking to camera. No on-screen text, captions, logos or watermarks.
- camera: a short shot label (e.g. "slow dolly-in", "handheld walk-through").
- duration: integer seconds between 4 and 30.

${transcript ? `The presenter already recorded this narration. Keep the script aligned to it and reuse its wording where possible:\n"""${transcript}"""` : ''}
${focus ? `REGENERATE ONE SCENE — keep the same room and photo. Current scene: ${clean(focus.room, 80)}. Current narration: ${clean(focus.narration, 800)}. Rewrite it fresh with a different, natural phrasing while keeping the same facts and the requested length.${focus.note ? ` Director note: ${clean(focus.note, 500)}` : ''}` : ''}

OUTPUT JSON SHAPE
{
  "title": "short tour title",
  "scenes": [
    {
      "room": "Kitchen",
      "photoIndex": 2,
      "narration": "spoken words only",
      "visualPrompt": "cinematic visual direction",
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
      return {
        id: store.id(),
        room,
        photoIndex,
        photoLabel: chosenPhoto ? clean(chosenPhoto.label || chosenPhoto.room || chosenPhoto.category, 80) : '',
        narration,
        visualPrompt:
          clean(scene?.visualPrompt ?? scene?.visual_prompt ?? scene?.prompt, 1500) ||
          `Cinematic real-estate shot of the ${room.toLowerCase()}, slow push-in, soft natural light, high-end listing photography, no people, no text.`,
        camera: clean(scene?.camera ?? scene?.shot ?? scene?.cameraMove, 120) || 'slow dolly-in',
        duration: Math.min(30, Math.max(4, Number(scene?.duration) || Number(duration) || 8)),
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

function mockScenes(property = {}, { sceneCount = 6, duration = 8, imagePlan = [], style = 'walkthrough' } = {}) {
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
  const styleKey = cleanStyle(style);

  const lines = [
    `This is the heart of the home. Notice how the light moves through the space — can you picture yourself here?`,
    `Now, take a closer look at ${feature}. This is the kind of detail that changes how a home feels day to day.`,
    `Follow me — the private spaces are just as considered. Every room has been styled to feel calm and open.`,
    `Here's the part buyers always ask about: space, storage and a layout that actually works for real life.`,
    `Step this way — even the smaller details have been thought through, from the finishes to the flow.`,
    `And out here, the property really opens up and the lifestyle comes together.`,
  ];

  const closing = styleKey === 'sales-pitch'
    ? `That's the tour of ${title}. This is the kind of home that does not wait around — call today and let's get you in front of it before someone else does.`
    : styleKey === 'rental'
      ? `That's the tour of ${title}. If you're looking for a home that's ready to move into, this is the one to see — reach out today and we'll set up your viewing.`
      : `That's the tour of ${title}. Picture yourself arriving here every day — reach out today and I'll arrange your private viewing.`;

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
      visualPrompt: `Cinematic real-estate shot of the ${room.toLowerCase()}, slow push-in with gentle parallax, soft natural light, elegant high-end listing photography, no people, no text overlays.`,
      camera: index === 0 ? 'slow establishing push-in' : index % 2 ? 'gentle pan' : 'slow push-in',
      duration: Math.min(30, Math.max(4, Number(duration) || 8)),
    };
  });
}

function applyFocus(scenes, focus, imagePlan) {
  if (!focus || !scenes.length) return scenes;
  const scene = scenes[0];
  scene.id = clean(focus.id, 80) || scene.id;
  scene.room = clean(focus.room, 120) || scene.room;
  const photoIndex = Number(focus.photoIndex);
  if (Number.isInteger(photoIndex) && photoIndex >= 0 && photoIndex < Math.max(1, imagePlan.length)) {
    scene.photoIndex = photoIndex;
    scene.photoLabel = clean(imagePlan[photoIndex]?.label || imagePlan[photoIndex]?.category, 80) || scene.photoLabel;
  }
  return scenes;
}

async function generateScript({ property, agent, options = {} }) {
  const models = store.getModels().script;
  const scriptModel = clean(options.model, 200) || models.model;
  const imagePlan = Array.isArray(options.imagePlan) ? options.imagePlan.slice(0, 32) : [];
  const focus = options.focus || null;
  const scenePlan = Array.isArray(options.scenePlan) ? options.scenePlan.slice(0, 12) : [];
  const sceneCount = scenePlan.length || Math.min(12, Math.max(1, Number(options.sceneCount) || 6));
  const duration = Math.min(30, Math.max(4, Number(options.duration) || 8));
  const styleKey = cleanStyle(options.style);
  const focusDuration = focus ? Math.min(30, Math.max(4, Number(focus.duration) || duration)) : duration;

  const localScenes = () => {
    const scenes = mockScenes(property, { sceneCount, duration, imagePlan, style: styleKey }).slice(0, focus ? 1 : undefined);
    if (!focus) {
      // Mirror the approved plan so the local fallback respects the exact
      // rooms, durations and image groups the user confirmed.
      scenes.forEach((scene, index) => {
        const planned = scenePlan[index];
        if (!planned) return;
        scene.room = clean(planned.room, 120) || scene.room;
        const indexes = (Array.isArray(planned.photoIndexes) && planned.photoIndexes.length
          ? planned.photoIndexes
          : planned.photoIndex != null
            ? [planned.photoIndex]
            : []
        ).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && imagePlan[n]);
        if (indexes.length) {
          scene.photoIndexes = indexes;
          scene.photoIndex = indexes[0];
          scene.photoLabel = clean(imagePlan[indexes[0]]?.label || imagePlan[indexes[0]]?.category, 80) || scene.room;
        }
        const plannedDuration = Number(planned.duration);
        scene.duration = Math.min(30, Math.max(4, (Number.isFinite(plannedDuration) && plannedDuration > 0 ? plannedDuration : 0) || scene.duration || duration));
      });
    }
    if (focus && scenes[0]) {
      const room = clean(focus.room, 80) || 'this space';
      scenes[0].narration = `Now, take another look at the ${room.toLowerCase()}. Notice how the light and finishes come together here — picture how this space would feel every day.`;
      scenes[0].duration = focusDuration;
    }
    const fitted = applyFocus(scenes, focus, imagePlan);
    return enforceNarrationLengths(fitted, {
      property,
      style: styleKey,
      scenePlan: focus ? [] : scenePlan,
      duration: focus ? focusDuration : duration,
    });
  };

  if (process.env.MOCK_MODE === 'true' || !openrouter.isConfigured()) {
    return {
      scenes: localScenes(),
      model: 'mock',
      mock: true,
      style: styleKey,
      usage: null,
    };
  }

  try {
    const result = await openrouter.chat({
      model: scriptModel,
      messages: buildMessages({ property, agent, options }),
      temperature: Number(models.temperature) || 0.7,
      maxTokens: Number(models.maxTokens) || 4096,
      jsonMode: true,
    });
    const parsed = openrouter.parseJsonLoose(result.content);
    const fitted = applyFocus(normalizeScenes(parsed, { sceneCount, duration, imagePlan }), focus, imagePlan).slice(0, focus ? 1 : undefined);
    const scenes = enforceNarrationLengths(fitted, {
      property,
      style: styleKey,
      scenePlan: focus ? [] : scenePlan,
      duration: focus ? focusDuration : duration,
    });
    return {
      title: clean(parsed?.title, 200) || '',
      scenes,
      model: result.model,
      mock: false,
      style: styleKey,
      usage: result.usage,
    };
  } catch (err) {
    // Fall back to a usable local script instead of blocking the wizard.
    return {
      scenes: localScenes(),
      model: 'mock',
      mock: true,
      style: styleKey,
      warning: `Script model failed (${err.message}); generated a local fallback script.`,
      usage: null,
    };
  }
}

module.exports = {
  generateScript,
  mockScenes,
  normalizeScenes,
  buildMessages,
  propertyBrief,
  agentBrief,
  enforceNarrationLengths,
  wordBudget,
  countWords,
  STYLE_GUIDES,
  DEFAULT_ROOMS,
};
