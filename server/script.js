'use strict';

const store = require('./store');
const openrouter = require('./openrouter');

const DEFAULT_ROOMS = ['Front Exterior', 'Living Room', 'Kitchen', 'Primary Bedroom', 'Bathroom', 'Backyard'];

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
  const sceneCount = Math.min(12, Math.max(3, Number(options.sceneCount) || 6));
  const duration = Math.min(30, Math.max(4, Number(options.duration) || 8));
  const language = clean(options.language, 40) || 'English';
  const tone = clean(options.tone, 200) || 'warm, confident, conversational luxury real-estate host';
  const transcript = clean(options.transcript, 12000);

  const system = [
    'You are a senior real-estate video director and scriptwriter.',
    'You write spoken walkthrough narration for a presenter who is physically touring the property.',
    'Return ONLY valid JSON. No markdown fences, no commentary.',
  ].join(' ');

  const user = `Create a ${sceneCount}-scene video tour script.

PRESENTER
${agentBrief(agent)}

PROPERTY
${propertyBrief(property)}

REQUIREMENTS
- Language: ${language}. Tone: ${tone}.
- The presenter speaks in first person, directly to the viewer, like a live walkthrough — not a corporate ad read.
- Make it interactive and conversational: ask the viewer a question, point things out, use natural transitions ("Now, come with me…", "Notice how…", "Picture yourself…").
- Every scene must highlight at least one concrete selling point taken from the property description/specs. Never invent facts, prices, dimensions or amenities that are not provided.
- Walk through the home in a logical order: exterior → main living spaces → kitchen → bedrooms → bathrooms → outdoor space, adapting to the property.
- Narration must be speakable in about ${duration} seconds at ~2.4 words per second (roughly ${Math.round(duration * 2.4)} words). Do not include stage directions, emojis, scene labels or markdown inside narration.
- visualPrompt: a cinematic camera direction for an image-to-video model. Describe motion only (slow push-in, gentle pan, rack focus), the room, light and mood. Do not mention people unless the scene is the presenter speaking to camera. No on-screen text, captions, logos or watermarks.
- camera: a short shot label (e.g. "slow dolly-in", "handheld walk-through").
- duration: integer seconds between 4 and 30.

${transcript ? `The presenter already recorded this narration. Keep the script aligned to it and reuse its wording where possible:\n"""${transcript}"""` : ''}

OUTPUT JSON SHAPE
{
  "title": "short tour title",
  "scenes": [
    {
      "room": "Kitchen",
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

function normalizeScenes(payload, { sceneCount = 6, duration = 8 } = {}) {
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
      return {
        id: store.id(),
        room,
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

function mockScenes(property = {}, { sceneCount = 6, duration = 8 } = {}) {
  const providedRooms = Array.isArray(property.rooms) && property.rooms.length
    ? property.rooms
    : DEFAULT_ROOMS;
  const count = Math.min(12, Math.max(3, Number(sceneCount) || 6));
  const title = clean(property.title, 200) || 'Property tour';
  const features = Array.isArray(property.features) ? property.features.filter(Boolean) : [];
  const feature = features[0] || 'the thoughtful layout';

  const lines = [
    `Welcome — I'm excited to show you ${title}. Come inside and see what makes this home different.`,
    `This is the heart of the home. Notice how the light moves through the space — can you picture yourself here?`,
    `Now, take a closer look at ${feature}. This is the kind of detail that changes how a home feels day to day.`,
    `Follow me — the private spaces are just as considered. Every room has been styled to feel calm and open.`,
    `Here's the part buyers always ask about: space, storage and a layout that actually works for real life.`,
    `And finally, step outside. This is where the property really opens up and the lifestyle comes together.`,
    `That's the tour — imagine arriving here every day. Reach out and I'll show you the rest in person.`,
  ];

  return Array.from({ length: count }, (_, index) => {
    const room = clean(providedRooms[index % providedRooms.length], 120) || DEFAULT_ROOMS[index % DEFAULT_ROOMS.length];
    return {
      id: store.id(),
      room,
      narration: lines[index % lines.length],
      visualPrompt: `Cinematic real-estate shot of the ${room.toLowerCase()}, slow push-in with gentle parallax, soft natural light, elegant high-end listing photography, no people, no text overlays.`,
      camera: index % 2 ? 'gentle pan' : 'slow push-in',
      duration: Math.min(30, Math.max(4, Number(duration) || 8)),
    };
  });
}

async function generateScript({ property, agent, options = {} }) {
  const models = store.getModels().script;
  const sceneCount = Math.min(12, Math.max(3, Number(options.sceneCount) || 6));
  const duration = Math.min(30, Math.max(4, Number(options.duration) || 8));

  if (process.env.MOCK_MODE === 'true' || !openrouter.isConfigured()) {
    return {
      scenes: mockScenes(property, { sceneCount, duration }),
      model: 'mock',
      mock: true,
      usage: null,
    };
  }

  try {
    const result = await openrouter.chat({
      model: models.model,
      messages: buildMessages({ property, agent, options }),
      temperature: Number(models.temperature) || 0.7,
      maxTokens: Number(models.maxTokens) || 4096,
      jsonMode: true,
    });
    const parsed = openrouter.parseJsonLoose(result.content);
    const scenes = normalizeScenes(parsed, { sceneCount, duration });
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
      scenes: mockScenes(property, { sceneCount, duration }),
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
