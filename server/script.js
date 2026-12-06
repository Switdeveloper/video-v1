'use strict';

const store = require('./store');
const openrouter = require('./openrouter');

const DEFAULT_ROOMS = ['Front Exterior', 'Living Room', 'Kitchen', 'Primary Bedroom', 'Bathroom', 'Backyard'];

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
  const transcript = clean(options.transcript, 12000);

  const system = [
    'You are a senior real-estate video director and scriptwriter.',
    'You write spoken walkthrough narration for a presenter who is physically touring the property.',
    'Every script is one continuous, progressive walkthrough — exterior first, then logically through the interior, ending with a strong summary and call to action.',
    'Scenes must flow into one another with natural transitions, one consistent tone, and no fragmented or repetitive descriptions.',
    'Return ONLY valid JSON. No markdown fences, no commentary.',
  ].join(' ');

  const imageBrief = imagePlan.length
    ? `AVAILABLE PROPERTY PHOTOS (already analysed):\n${imagePlan
        .map((photo, index) => `${index + 1}. ${clean(photo.label || photo.room || photo.category, 80) || 'Unlabelled photo'}${photo.category ? ` [${clean(photo.category, 60)}]` : ''}`)
        .join('\n')}\nUse these exact labelled photos across the scenes in a natural walkthrough order.`
    : '';

  const sceneBrief = scenePlan.length
    ? `APPROVED SCENE PLAN (follow this exactly — one output scene per row):\n${scenePlan
        .map((scene, index) => `${index + 1}. ${clean(scene.room, 80) || `Scene ${index + 1}`} — approved images: ${(Array.isArray(scene.labels) ? scene.labels : []).map((label) => clean(label, 60)).filter(Boolean).join(', ') || 'none'} (photo indexes: ${(Array.isArray(scene.photoIndexes) ? scene.photoIndexes : [scene.photoIndex]).filter((n) => Number.isInteger(Number(n))).join(', ') || 'none'})`)
        .join('\n')}\nWrite each scene for the room shown and set photoIndex to that scene's first approved photo index. Keep the approved scenes, rooms and photo groups exactly as given. If the approved order differs from a perfect exterior-to-interior flow, use the narration to bridge the spaces so the tour still feels continuous and progressive. The final scene must land the summary and call to action.`
    : '';

  const singleScene = focus ? ' — regenerate exactly one scene' : '';

  const user = `Create a ${sceneCount}-scene video tour script${singleScene}.

NARRATIVE DIRECTIVE — this governs the entire script
${NARRATIVE_DIRECTIVE}
The property images have already been analysed; their labels are listed under AVAILABLE PROPERTY PHOTOS. Use the approved scene plan as the canonical scene order and divide the narration across exactly ${sceneCount} sequential scenes.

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
- Narration must be speakable in about ${duration} seconds at ~2.4 words per second (roughly ${Math.round(duration * 2.4)} words). Do not include stage directions, emojis, scene labels or markdown inside narration.
- visualPrompt: a cinematic camera direction for an image-to-video model. Describe motion only (slow push-in, gentle pan, rack focus), the room, light and mood. Do not mention people unless the scene is the presenter speaking to camera. No on-screen text, captions, logos or watermarks.
- camera: a short shot label (e.g. "slow dolly-in", "handheld walk-through").
- duration: integer seconds between 4 and 30.

${transcript ? `The presenter already recorded this narration. Keep the script aligned to it and reuse its wording where possible:\n"""${transcript}"""` : ''}
${focus ? `REGENERATE ONE SCENE — keep the same room and photo. Current scene: ${clean(focus.room, 80)}. Current narration: ${clean(focus.narration, 800)}. Rewrite it fresh with a different, natural phrasing while keeping the same facts.${focus.note ? ` Director note: ${clean(focus.note, 500)}` : ''}` : ''}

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

function mockScenes(property = {}, { sceneCount = 6, duration = 8, imagePlan = [] } = {}) {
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

  const lines = [
    `This is the heart of the home. Notice how the light moves through the space — can you picture yourself here?`,
    `Now, take a closer look at ${feature}. This is the kind of detail that changes how a home feels day to day.`,
    `Follow me — the private spaces are just as considered. Every room has been styled to feel calm and open.`,
    `Here's the part buyers always ask about: space, storage and a layout that actually works for real life.`,
    `Step this way — even the smaller details have been thought through, from the finishes to the flow.`,
    `And out here, the property really opens up and the lifestyle comes together.`,
  ];

  return Array.from({ length: count }, (_, index) => {
    const room = clean(labels[index % Math.max(1, labels.length)], 120) || DEFAULT_ROOMS[index % DEFAULT_ROOMS.length];
    let narration;
    if (count === 1) {
      narration = `Welcome to ${title}. ${lines[0]} That's the tour — picture yourself arriving here every day; reach out today and I'll arrange your private viewing.`;
    } else if (index === 0) {
      narration = `Welcome — I'm excited to show you ${title}. Come inside and see what makes this home different.`;
    } else if (index === count - 1) {
      narration = `That's the tour of ${title}. Picture yourself arriving here every day — reach out today and I'll arrange your private viewing.`;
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

  const localScenes = () => {
    const scenes = mockScenes(property, { sceneCount, duration, imagePlan }).slice(0, focus ? 1 : undefined);
    if (focus && scenes[0]) {
      const room = clean(focus.room, 80) || 'this space';
      scenes[0].narration = `Now, take another look at the ${room.toLowerCase()}. Notice how the light and finishes come together here — picture how this space would feel every day.`;
    }
    return applyFocus(scenes, focus, imagePlan);
  };

  if (process.env.MOCK_MODE === 'true' || !openrouter.isConfigured()) {
    return {
      scenes: localScenes(),
      model: 'mock',
      mock: true,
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
    const scenes = applyFocus(normalizeScenes(parsed, { sceneCount, duration, imagePlan }), focus, imagePlan).slice(0, focus ? 1 : undefined);
    return {
      title: clean(parsed?.title, 200) || '',
      scenes,
      model: result.model,
      mock: false,
      usage: result.usage,
    };
  } catch (err) {
    // Fall back to a usable local script instead of blocking the wizard.
    return {
      scenes: localScenes(),
      model: 'mock',
      mock: true,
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
  DEFAULT_ROOMS,
};
