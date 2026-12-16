'use strict';

const openrouter = require('./openrouter');
const store = require('./store');

const MAX_IMAGES = 32;
const MAX_CUSTOM_CATEGORIES = 40;
const MAX_CATEGORY_NAME_LENGTH = 60;
const CATEGORIES = [
  'Exterior',
  'Front',
  'Backyard',
  'Interior',
  'Living room',
  'Dining room',
  'Kitchen',
  'Bedroom',
  'Bathroom',
  'Toilet',
  'Staircase',
  'Hallway',
  'Balcony',
  'Garage',
  'Pool',
  'Office',
];

function clean(value, max = 400) {
  return String(value == null ? '' : value)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function nameKey(value) {
  return clean(value, 120)
    .toLowerCase()
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

// User-saved categories (e.g. Gym, Laundry room) are accepted by the
// analyser alongside the built-in room keywords. They are cleaned, capped and
// never duplicate a built-in label.
function normaliseCustomCategories(raw) {
  const seen = new Set(CATEGORIES.map((category) => category.toLowerCase()));
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const rawName = typeof item === 'string' ? item : item && typeof item === 'object' ? item.label || item.name || item.value : '';
    const label = clean(rawName, MAX_CATEGORY_NAME_LENGTH);
    if (!label) continue;
    const key = label.toLowerCase();
    if (key === '__custom__' || seen.has(key)) continue;
    seen.add(key);
    out.push(label);
    if (out.length >= MAX_CUSTOM_CATEGORIES) break;
  }
  return out;
}

function categoriesFor(customCategories = []) {
  return [...CATEGORIES, ...normaliseCustomCategories(customCategories)];
}

function normaliseCategory(value, customCategories = []) {
  const custom = normaliseCustomCategories(customCategories);
  const raw = clean(value, MAX_CATEGORY_NAME_LENGTH).toLowerCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return 'Interior';
  const exact = categoriesFor(custom).find((c) => c.toLowerCase() === raw);
  if (exact) return exact;

  const rules = [
    ['front exterior', 'Front'],
    ['front of', 'Front'],
    ['front', 'Front'],
    ['facade', 'Front'],
    ['back yard', 'Backyard'],
    ['backyard', 'Backyard'],
    ['garden', 'Backyard'],
    ['patio', 'Backyard'],
    ['terrace', 'Balcony'],
    ['balcony', 'Balcony'],
    ['pool', 'Pool'],
    ['living room', 'Living room'],
    ['living', 'Living room'],
    ['lounge', 'Living room'],
    ['family room', 'Living room'],
    ['dining room', 'Dining room'],
    ['dining', 'Dining room'],
    ['kitchen', 'Kitchen'],
    ['bedroom', 'Bedroom'],
    ['master', 'Bedroom'],
    ['primary', 'Bedroom'],
    ['bathroom', 'Bathroom'],
    ['bath', 'Bathroom'],
    ['ensuite', 'Bathroom'],
    ['shower', 'Bathroom'],
    ['toilet', 'Toilet'],
    ['powder room', 'Toilet'],
    ['wc', 'Toilet'],
    ['staircase', 'Staircase'],
    ['stairs', 'Staircase'],
    ['stair', 'Staircase'],
    ['hallway', 'Hallway'],
    ['hall', 'Hallway'],
    ['entry', 'Hallway'],
    ['foyer', 'Hallway'],
    ['corridor', 'Hallway'],
    ['garage', 'Garage'],
    ['parking', 'Garage'],
    ['office', 'Office'],
    ['study', 'Office'],
    ['workspace', 'Office'],
    ['interior', 'Interior'],
    ['inside', 'Interior'],
    ['exterior', 'Exterior'],
    ['outside', 'Exterior'],
    ['outdoor', 'Exterior'],
  ];
  for (const [needle, category] of rules) {
    if (raw.includes(needle)) return category;
  }
  // Saved custom categories catch descriptive variants such as "home gym".
  for (const category of custom) {
    const key = nameKey(category);
    if (key && raw.includes(key)) return category;
  }
  return 'Interior';
}

function fallbackAnalyse(images = [], customCategories = []) {
  const custom = normaliseCustomCategories(customCategories);
  const defaults = ['Front', 'Exterior', 'Living room', 'Kitchen', 'Dining room', 'Bedroom', 'Bathroom', 'Backyard'];
  return images.map((image, index) => {
    const name = clean(image.name || image.filename || '', 120).toLowerCase();
    const key = nameKey(name);
    const customMatch = custom.find((candidate) => {
      const candidateKey = nameKey(candidate);
      return candidateKey && key.includes(candidateKey);
    });
    let category;
    if (customMatch) {
      category = customMatch;
    } else {
      category = defaults[index % defaults.length];
      for (const candidate of CATEGORIES) {
        const candidateKey = nameKey(candidate);
        if (candidateKey && key.includes(candidateKey)) {
          category = candidate;
          break;
        }
      }
      // filename hints for common variants
      if (name.includes('front')) category = 'Front';
      else if (name.includes('back') || name.includes('yard') || name.includes('garden')) category = 'Backyard';
      else if (name.includes('living') || name.includes('lounge')) category = 'Living room';
      else if (name.includes('dining')) category = 'Dining room';
      else if (name.includes('kitchen')) category = 'Kitchen';
      else if (name.includes('bed')) category = 'Bedroom';
      else if (name.includes('bath')) category = 'Bathroom';
      else if (name.includes('toilet') || name.includes('wc') || name.includes('powder')) category = 'Toilet';
      else if (name.includes('stair')) category = 'Staircase';
      else if (name.includes('hall') || name.includes('entry') || name.includes('foyer')) category = 'Hallway';
      else if (name.includes('balcony') || name.includes('terrace')) category = 'Balcony';
      else if (name.includes('garage') || name.includes('parking')) category = 'Garage';
      else if (name.includes('pool')) category = 'Pool';
      else if (name.includes('office') || name.includes('study')) category = 'Office';
      else if (name.includes('interior') || name.includes('inside')) category = 'Interior';
      else if (name.includes('exterior') || name.includes('outside')) category = 'Exterior';
    }

    return {
      index,
      category,
      room: category,
      confidence: 'low',
      reason: name
        ? 'Suggested from the image filename. Please confirm or change.'
        : 'Suggested default label. Please confirm or change.',
      source: 'fallback',
    };
  });
}

function parseResult(content, images, customCategories = []) {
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
    const category = normaliseCategory(row.category || row.roomType || row.type || row.label || row.room, customCategories);
    const confidence = clean(row.confidence, 20).toLowerCase();
    return {
      index,
      category,
      room: category,
      confidence: ['high', 'medium', 'low'].includes(confidence) ? confidence : 'medium',
      reason: clean(row.reason || row.notes || row.description, 220),
      source: 'ai',
    };
  });
}

function buildPrompt(property, images, instruction = '', customCategories = []) {
  const custom = normaliseCustomCategories(customCategories);
  const allowed = categoriesFor(custom);
  return [
    {
      type: 'text',
      text:
        `You are sorting real-estate listing photos for a video tour.\n` +
        `Property: ${clean(property?.title, 120) || 'Untitled property'}\n` +
        `Address: ${clean(property?.address, 180) || 'unknown'}\n` +
        `Description: ${clean(property?.description, 900) || 'none'}\n` +
        (instruction ? `User instructions: ${clean(instruction, 1200)}\n` : '') +
        `\nFor each image in order, decide what room/area it shows.\n` +
        `You MUST classify each image into exactly ONE of these keywords (use the exact spelling):\n` +
        `${allowed.join(', ')}\n\n` +
        (custom.length
          ? `Saved custom categories from the user: ${custom.join(', ')}. Use these exact names whenever a photo matches one of them instead of forcing it into a generic category such as "Interior".\n\n`
          : '') +
        `Rules:\n` +
        `- Never use "Other". Pick the closest keyword from the list.\n` +
        `- Use "Front" for the front/main exterior view of the property.\n` +
        `- Use "Exterior" for general outside shots that are not clearly the front.\n` +
        `- Use "Backyard" for garden/patio/back outdoor areas.\n` +
        `- Use "Interior" only when it is clearly an indoor space but the specific room type cannot be identified.\n` +
        `- Only use "Interior" as a last resort when the image is truly unidentifiable as a specific room.\n\n` +
        `Return ONLY a JSON array with one object per image in the same order:\n` +
        `[{"index":0,"category":"Kitchen","confidence":"high","reason":"short reason"}]\n` +
        `Use confidence high|medium|low.`,
    },
    ...images.flatMap((image, index) => [
      { type: 'text', text: `Image ${index} (${image.name}):` },
      { type: 'image_url', image_url: { url: image.image } },
    ]),
    { type: 'text', text: 'Return only JSON. No markdown, no commentary.' },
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

async function analyzeImages({ images = [], property = {}, model = '', instruction = '', customCategories, categories } = {}) {
  const savedCategories = normaliseCustomCategories(customCategories != null ? customCategories : categories);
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
      images: fallbackAnalyse(safeImages, savedCategories),
      model: 'fallback',
      mock: true,
      warning: 'AI image analysis is not configured. Choose a room label for each photo before generating the script.',
    };
  }

  const content = buildPrompt(property, safeImages, instruction, savedCategories);
  const allowed = categoriesFor(savedCategories);
  const errors = [];
  for (const selectedModel of candidateModels(model)) {
    try {
      const result = await openrouter.chat({
        model: selectedModel,
        messages: [
          { role: 'system', content: `You classify real-estate photos. Return only valid JSON. Use only these categories: ${allowed.join(', ')}.` },
          { role: 'user', content },
        ],
        temperature: 0.1,
        maxTokens: 1600,
        jsonMode: false,
      });
      return {
        images: parseResult(result.content, safeImages, savedCategories),
        model: result.model || selectedModel,
        mock: false,
      };
    } catch (err) {
      errors.push(`${selectedModel}: ${err.message}`);
    }
  }

  return {
    images: fallbackAnalyse(safeImages, savedCategories),
    model: 'fallback',
    mock: true,
    warning: `Image analysis unavailable (${errors[0] || 'no vision model responded'}). Choose a room label for each photo before generating the script.`,
  };
}

module.exports = {
  MAX_IMAGES,
  CATEGORIES,
  normaliseCategory,
  normaliseCustomCategories,
  categoriesFor,
  analyzeImages,
};
