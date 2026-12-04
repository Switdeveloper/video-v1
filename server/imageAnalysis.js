'use strict';

const openrouter = require('./openrouter');
const store = require('./store');

const MAX_IMAGES = 32;
const CATEGORIES = [
  'Exterior',
  'Living Room',
  'Kitchen',
  'Dining Room',
  'Primary Bedroom',
  'Bedroom',
  'Bathroom',
  'Home Office',
  'Hallway / Entry',
  'Backyard / Patio',
  'Pool / Outdoor',
  'Garage / Parking',
  'View / Surroundings',
  'Detail / Feature',
  'Other',
];

function clean(value, max = 400) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function normaliseCategory(value) {
  const raw = clean(value, 60).toLowerCase();
  if (!raw) return 'Other';
  const exact = CATEGORIES.find((c) => c.toLowerCase() === raw);
  if (exact) return exact;
  const rules = [
    ['front exterior', 'Exterior'],
    ['exterior', 'Exterior'],
    ['facade', 'Exterior'],
    ['outside', 'Exterior'],
    ['living', 'Living Room'],
    ['lounge', 'Living Room'],
    ['family room', 'Living Room'],
    ['kitchen', 'Kitchen'],
    ['dining', 'Dining Room'],
    ['primary bedroom', 'Primary Bedroom'],
    ['master bedroom', 'Primary Bedroom'],
    ['bedroom', 'Bedroom'],
    ['bath', 'Bathroom'],
    ['ensuite', 'Bathroom'],
    ['office', 'Home Office'],
    ['study', 'Home Office'],
    ['hall', 'Hallway / Entry'],
    ['entry', 'Hallway / Entry'],
    ['foyer', 'Hallway / Entry'],
    ['backyard', 'Backyard / Patio'],
    ['patio', 'Backyard / Patio'],
    ['garden', 'Backyard / Patio'],
    ['terrace', 'Backyard / Patio'],
    ['pool', 'Pool / Outdoor'],
    ['deck', 'Pool / Outdoor'],
    ['garage', 'Garage / Parking'],
    ['parking', 'Garage / Parking'],
    ['view', 'View / Surroundings'],
    ['balcony', 'View / Surroundings'],
    ['detail', 'Detail / Feature'],
    ['feature', 'Detail / Feature'],
  ];
  for (const [needle, category] of rules) {
    if (raw.includes(needle)) return category;
  }
  return CATEGORIES.find((c) => raw.includes(c.toLowerCase().split(' / ')[0])) || 'Other';
}

function fallbackAnalyse(images = []) {
  const defaults = ['Exterior', 'Living Room', 'Kitchen', 'Primary Bedroom', 'Bathroom', 'Backyard / Patio'];
  return images.map((image, index) => {
    const name = clean(image.name || image.filename || '', 120).toLowerCase();
    let category = defaults[index % defaults.length];
    for (const candidate of CATEGORIES) {
      const key = candidate.toLowerCase().split(' / ')[0];
      if (name.includes(key)) {
        category = candidate;
        break;
      }
    }
    return {
      index,
      category,
      room: category,
      confidence: 'low',
      reason: name
        ? 'Guessed from the image filename. Please confirm or edit.'
        : 'Best guess based on common tour order. Please confirm or edit.',
      source: 'fallback',
    };
  });
}

function parseResult(content, images) {
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    const match = String(content || '').match(/\[[\s\S]*\]/);
    parsed = match ? JSON.parse(match[0]) : [];
  }
  const rows = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.images) ? parsed.images : [];
  return images.map((image, index) => {
    const row = rows.find((r) => Number(r?.index) === index) || rows[index] || {};
    const category = normaliseCategory(row.category || row.roomType || row.type || row.label);
    const room = clean(row.room || row.label || row.name || category, 80) || category;
    const confidence = clean(row.confidence, 20).toLowerCase();
    return {
      index,
      category,
      room,
      confidence: ['high', 'medium', 'low'].includes(confidence) ? confidence : 'medium',
      reason: clean(row.reason || row.notes || row.description, 220),
      source: 'ai',
    };
  });
}

function buildPrompt(property, images) {
  return [
    {
      type: 'text',
      text:
        `You are sorting real-estate listing photos for a video tour.\n` +
        `Property: ${clean(property?.title, 120) || 'Untitled property'}\n` +
        `Address: ${clean(property?.address, 180) || 'unknown'}\n` +
        `Description: ${clean(property?.description, 900) || 'none'}\n\n` +
        `For each image in order, decide what room/area it shows.\n` +
        `Allowed categories: ${CATEGORIES.join(', ')}.\n` +
        `Return ONLY a JSON array with one object per image in the same order:\n` +
        `[{"index":0,"category":"Kitchen","room":"Kitchen","confidence":"high","reason":"short reason"}]\n` +
        `Use confidence high|medium|low. Be practical; if unsure choose the closest category and say so in reason.`,
    },
    ...images.flatMap((image, index) => [
      { type: 'text', text: `Image ${index} (${image.name}):` },
      { type: 'image_url', image_url: { url: image.image } },
    ]),
    { type: 'text', text: 'Return only JSON, with no markdown or commentary.' },
  ];
}

function candidateModels(requestedModel = '') {
  const registry = store.getModels().imageAnalysis || {};
  const list = [
    clean(requestedModel, 200),
    clean(process.env.IMAGE_ANALYSIS_MODEL, 200),
    clean(registry.model, 200),
    ...((Array.isArray(registry.fallbackModels) ? registry.fallbackModels : []).map((m) => clean(m, 200))),
    'google/gemini-3.5-flash-lite',
    'inclusionai/lingsante-3.1-air-vl',
  ];
  return [...new Set(list.filter((model) => /^[A-Za-z0-9._:\/-]{1,200}$/.test(model)))].slice(0, 6);
}

async function analyzeImages({ images = [], property = {}, model = '' } = {}) {
  const safeImages = (Array.isArray(images) ? images : [])
    .slice(0, MAX_IMAGES)
    .map((image, index) => ({
      index,
      image: String(image?.image || image?.url || image?.dataUrl || ''),
      name: clean(image?.name || image?.filename || `Photo ${index + 1}`, 120),
    }))
    .filter((image) => image.image);

  if (!safeImages.length) return { images: [], model: 'none', mock: false };

  if (!openrouter.isConfigured()) {
    return {
      images: fallbackAnalyse(safeImages),
      model: 'fallback',
      mock: true,
      warning: 'AI image analysis is not configured. Edit the suggested labels before generating the script.',
    };
  }

  const content = buildPrompt(property, safeImages);
  const errors = [];
  for (const selectedModel of candidateModels(model)) {
    try {
      const result = await openrouter.chat({
        model: selectedModel,
        messages: [
          { role: 'system', content: 'You classify real-estate photos. Return only valid JSON.' },
          { role: 'user', content },
        ],
        temperature: 0.1,
        maxTokens: 1600,
        jsonMode: false,
      });
      return {
        images: parseResult(result.content, safeImages),
        model: result.model || selectedModel,
        mock: false,
      };
    } catch (err) {
      errors.push(`${selectedModel}: ${err.message}`);
    }
  }

  return {
    images: fallbackAnalyse(safeImages),
    model: 'fallback',
    mock: true,
    warning: `Image analysis unavailable (${errors[0] || 'no vision model responded'}). Edit the suggested labels before generating the script.`,
  };
}

module.exports = {
  MAX_IMAGES,
  CATEGORIES,
  analyzeImages,
};
