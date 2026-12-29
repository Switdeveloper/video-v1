'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vitour-script-'));
process.env.DATA_DIR = DATA_DIR;
process.env.APP_SECRET = 'vitour-test-app-secret-0123456789abcdef';

let script;
let store;
let openrouter;
// Captured model calls so sequential-generation tests can inspect exactly
// what prompt each clip was written from. Script generation has NO mock
// fallback anymore, so tests stub the live model explicitly.
const stubCalls = [];

before(() => {
  store = require('../server/store');
  openrouter = require('../server/openrouter');
  script = require('../server/script');
  openrouter.isConfigured = () => true;
  openrouter.chat = async ({ messages }) => {
    stubCalls.push(messages);
    const user = (messages || []).filter((m) => m.role === 'user').map((m) => m.content).join('\n');
    const match = user.match(/Create a (\d+)-(?:scene|sub-clip)/);
    const count = match ? Math.max(1, Number(match[1]) || 1) : 1;
    const rooms = ['Exterior', 'Living room', 'Kitchen', 'Hallway'];
    return {
      content: JSON.stringify({
        title: 'Stub tour',
        scenes: Array.from({ length: count }, (_, i) => ({
          room: rooms[i % rooms.length],
          photoIndex: i % rooms.length,
          narration: `Welcome to the ${rooms[i % rooms.length]} space today and notice the light.`,
          visualPrompt: 'Slow cinematic push in through the space.',
          important: 'visible finishes',
          negatives: 'no people or animals unless the presenter is on camera; no text',
          camera: 'slow push-in',
          duration: 8,
        })),
      }),
      model: 'stub-model',
      usage: null,
    };
  };
});

after(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

const PROPERTY = {
  title: 'Sunny Villa',
  description: 'A three-bedroom home with a wide kitchen island and a north-facing garden.',
  features: ['north-facing light', 'kitchen island'],
  rooms: ['Exterior', 'Living room', 'Kitchen'],
};

const IMAGE_PLAN = [
  { label: 'Exterior', category: 'Exterior' },
  { label: 'Living room', category: 'Interior' },
  { label: 'Kitchen', category: 'Kitchen' },
  { label: 'Hallway', category: 'Hallway' },
];

const TIMESTAMPED_PLAN = [
  { room: 'Exterior', categories: ['Exterior'], labels: ['Exterior'], photoIndexes: [0], photoIndex: 0, duration: 8 },
  { room: 'Living room', categories: ['Interior'], labels: ['Living room'], photoIndexes: [1], photoIndex: 1, duration: 10 },
  { room: 'Kitchen', categories: ['Kitchen'], labels: ['Kitchen'], photoIndexes: [2], photoIndex: 2, duration: 7 },
  { room: 'Hallway', categories: ['Hallway'], labels: ['Hallway'], photoIndexes: [3], photoIndex: 3, duration: 5 },
];

test('default video styles are disabled; no built-in style prompts remain', () => {
  assert.equal(script.STYLE_GUIDES, undefined, 'built-in preset styles must not be exposed');
  assert.match(script.CONTINUITY_DIRECTIVE, /strict narrative continuity across all scenes/);
  assert.match(script.CONTINUITY_DIRECTIVE, /synthesize every assigned category/i);
  // Without a user-configured custom style, generation injects no preset
  // direction at all — the custom style is the only source of style.
  const messages = script.buildMessages({
    property: PROPERTY,
    options: { imagePlan: IMAGE_PLAN, sceneCount: 2, duration: 8 },
  });
  const all = messages.map((m) => m.content).join('\n');
  assert.doesNotMatch(all, /expert real estate videography director/);
  assert.doesNotMatch(all, /high-converting real estate sales copywriter/);
  assert.doesNotMatch(all, /property management specialist/);
  assert.doesNotMatch(all, /Act as a video director and generate a timestamped sequence/);
  assert.match(all, /VIDEO STYLE — CUSTOM STYLE/);
});

test('injects the configured custom style prompt, continuity directive and custom rules', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    agent: { name: 'Ava' },
    options: {
      style: 'custom-coastal',
      styleGuide: {
        label: 'Coastal luxury',
        direction: 'You are a seaside sommelier of homes. Speak of salt air, golden light and slow mornings by the water.',
      },
      instructionCustom: 'Always mention the north-facing light.',
      imagePlan: IMAGE_PLAN,
      sceneCount: 3,
      duration: 8,
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /VIDEO STYLE — COASTAL LUXURY/);
  assert.match(user, /seaside sommelier of homes/);
  assert.match(user, /CONTINUITY DIRECTIVE/);
  assert.match(user, /strict narrative continuity across all scenes/);
  assert.match(user, /Always mention the north-facing light\./);
  assert.match(user, /REFERENCE LOCK/);
  assert.match(user, /Image 1 — Exterior/);
  assert.match(user, /Image 3 — Kitchen/);
});

test('injects per-stage user instructions into the script prompt', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    agent: { name: 'Ava' },
    options: {
      style: 'walkthrough',
      instructionCustom: 'End every scene on a question.',
      stageNotes: {
        property: 'Emphasise the north-facing garden and the quiet street.',
        presenter: 'Warm and unhurried, first person.',
        images: 'The small side room is a study.',
        voice: 'Speak slowly and clearly.',
      },
      imagePlan: IMAGE_PLAN,
      sceneCount: 2,
      duration: 8,
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /ADDITIONAL USER RULES/);
  assert.match(user, /End every scene on a question\./);
  assert.match(user, /USER INSTRUCTIONS BY STAGE/);
  assert.match(user, /PROPERTY STEP: Emphasise the north-facing garden/);
  assert.match(user, /PRESENTER STEP: Warm and unhurried/);
  assert.match(user, /IMAGES STEP: The small side room is a study\./);
  assert.match(user, /VOICE STEP: Speak slowly and clearly\./);
});

test('focused regeneration prompt carries the previous and next scene results', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    agent: { name: 'Ava' },
    options: {
      style: 'walkthrough',
      imagePlan: IMAGE_PLAN,
      sceneCount: 1,
      duration: 8,
      focus: {
        room: 'Kitchen',
        narration: 'This kitchen pairs a wide island with warm north-facing light.',
        photoIndexes: [2],
        position: 3,
        total: 4,
        previous: {
          room: 'Living room',
          narration: 'We step out of the living room through the wide opening.',
          visualPrompt: 'The camera glides across the living room toward the kitchen.',
          camera: 'continuous glide from the living room',
        },
        next: {
          room: 'Bedroom',
          narration: 'Beyond the kitchen, the private wing stays quiet and calm.',
        },
      },
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /scene 3 of 4/);
  assert.match(user, /PREVIOUS SCENE/);
  assert.match(user, /We step out of the living room/);
  assert.match(user, /The camera glides across the living room/);
  assert.match(user, /NEXT SCENE/);
  assert.match(user, /Beyond the kitchen, the private wing/);
});

test('legacy or unknown style values inject no preset prompt (defaults disabled)', () => {
  for (const style of ['walkthrough', 'sales-pitch', 'rental', 'timestamped', 'not-real']) {
    const messages = script.buildMessages({
      property: PROPERTY,
      agent: {},
      options: { style, imagePlan: IMAGE_PLAN, sceneCount: 2, duration: 8 },
    });
    const all = messages.map((m) => m.content).join('\n');
    assert.doesNotMatch(all, /expert real estate videography director/, style);
    assert.doesNotMatch(all, /high-converting real estate sales copywriter/, style);
    assert.doesNotMatch(all, /property management specialist/, style);
    assert.doesNotMatch(all, /TIMESTAMPED DIRECTOR SEQUENCE/, style);
    assert.match(all, /VIDEO STYLE — CUSTOM STYLE/, style);
  }
});

test('reference lock names every approved image individually and forbids invention', () => {
  const [scene] = script.enforceReferenceLock(
    [{ visualPrompt: 'Slow pan across the room.', room: 'Kitchen' }],
    {
      scenePlan: [{ room: 'Kitchen', labels: ['Kitchen', 'Dining room'], photoIndexes: [1, 2] }],
      imagePlan: IMAGE_PLAN,
    },
  );
  assert.match(scene.visualPrompt, /Image 2 — Living room/);
  assert.match(scene.visualPrompt, /Image 3 — Kitchen/);
  // Only approved photos are named; unrelated plan labels are not invented.
  assert.doesNotMatch(scene.visualPrompt, /Dining room/);
  assert.match(scene.visualPrompt, /Approved reference categories/);
  assert.match(scene.visualPrompt, /Do not invent/);
  assert.match(scene.visualPrompt, /camera movement/i);
  assert.doesNotMatch(scene.visualPrompt, /camera operator/i);
});

test('reference lock strips human-operator wording from visual directions', () => {
  const [scene] = script.enforceReferenceLock(
    [{ visualPrompt: 'A real camera operator walks through the kitchen.', room: 'Kitchen' }],
    { imagePlan: IMAGE_PLAN },
  );
  assert.doesNotMatch(scene.visualPrompt, /camera operator/i);
  assert.match(scene.visualPrompt, /walks through the kitchen/i);
});

test('focused clip prompts only contain the images attached to that clip', () => {
  const imagePlan = Array.from({ length: 22 }, (_, index) => ({
    index,
    label: `Room ${index + 1}`,
    category: `Category ${index + 1}`,
  }));
  const messages = script.buildMessages({
    property: PROPERTY,
    options: {
      imagePlan,
      scenePlan: [{ id: 'focus', room: 'Pool', presenter: true, photoIndexes: [7, 8, 9, 10, 12, 20] }],
      sceneCount: 1,
      duration: 8,
      focus: {
        id: 'focus',
        room: 'Pool',
        presenter: true,
        // Approved group has six images, but the renderer only attaches the
        // first three room photos behind the presenter portrait.
        photoIndexes: [7, 8, 9, 10, 12, 20],
        references: ['Image 8 — Room 8', 'Image 9 — Room 9', 'Image 10 — Room 10'],
        categories: ['Category 8', 'Category 9', 'Category 10'],
        position: 1,
        total: 2,
      },
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  const available = user.match(/AVAILABLE PROPERTY PHOTOS[\s\S]*?(?=\nAPPROVED SCENE PLAN)/)?.[0] || '';
  assert.match(available, /Image 8 — Room 8/);
  assert.match(available, /Image 9 — Room 9/);
  assert.match(available, /Image 10 — Room 10/);
  assert.doesNotMatch(available, /Image 11 — Room 11/);
  assert.doesNotMatch(available, /Image 13 — Room 13/);
  assert.doesNotMatch(available, /Image 21 — Room 21/);
  assert.match(user, /TARGET CLIP — Clip 1 of 2/);
  assert.match(user, /references \(identify every one individually\): Image 8 — Room 8; Image 9 — Room 9; Image 10 — Room 10/);
  assert.doesNotMatch(user, /Image 11 — Room 11/);
  assert.doesNotMatch(user, /Image 13 — Room 13/);
  assert.doesNotMatch(user, /Image 21 — Room 21/);
});

test('reference lock strips foreign images and the duplicate important-details block', () => {
  const imagePlan = Array.from({ length: 22 }, (_, index) => ({
    index,
    label: `Room ${index + 1}`,
    category: `Category ${index + 1}`,
  }));
  const [scene] = script.enforceReferenceLock(
    [{
      room: 'Pool',
      presenter: true,
      visualPrompt: 'Glide past Image 8 — Room 8. Important visible details: old duplicate appendix.',
      important: 'Image 8 — Room 8; Image 11 — Room 11; terrace',
    }],
    {
      imagePlan,
      scenePlan: [{ room: 'Pool', presenter: true, photoIndexes: [7, 8, 9] }],
    },
  );
  assert.match(scene.visualPrompt, /Image 8 — Room 8/);
  assert.doesNotMatch(scene.visualPrompt, /Image 11 — Room 11/);
  assert.doesNotMatch(scene.visualPrompt, /Important visible details/i);
  assert.match(scene.important, /terrace/);
  assert.doesNotMatch(scene.important, /Image 11 — Room 11/);
});

test('requested camera moves are preserved in full, never truncated mid-word', () => {
  const camera = 'Begin at the threshold and glide forward past the stone island, panning right toward the interior lounge before settling on the north-facing garden view.';
  assert.ok(camera.length > 120, 'the fixture must exceed the old 120-character cap');
  const scenes = script.normalizeScenes(
    [{ narration: 'Welcome to the kitchen and its wide stone island.', room: 'Kitchen', photoIndex: 2, camera }],
    { imagePlan: IMAGE_PLAN },
  );
  assert.equal(scenes[0].camera, camera);
  const scoped = script.scopeFocusOptions({
    imagePlan: IMAGE_PLAN.map((photo, index) => ({ ...photo, index })),
    focus: { room: 'Kitchen', photoIndexes: [2], camera, position: 1, total: 1 },
  });
  assert.equal(scoped.options.focus.camera, camera, 'focused-scope assembly keeps the full camera move');
  const [locked] = script.enforceReferenceLock(
    [{ ...scenes[0], visualPrompt: 'Slow pan across the kitchen.' }],
    { imagePlan: IMAGE_PLAN },
  );
  assert.equal(locked.camera, camera);
});

test('local fallback scenes stay anchored to their room and avoid staging', () => {
  const scenes = script.mockScenes(PROPERTY, { sceneCount: 3, duration: 8, imagePlan: IMAGE_PLAN });
  for (const [index, scene] of scenes.entries()) {
    assert.match(scene.visualPrompt, /continuous camera movement/i);
    assert.match(scene.visualPrompt, /no virtual staging/i);
    assert.doesNotMatch(scene.visualPrompt, /camera operator/i);
    assert.ok(scene.visualPrompt.includes(IMAGE_PLAN[index % IMAGE_PLAN.length].label));
  }
});

test('defaults use a premium script model and default rendering to 480p (selectable)', () => {
  const models = store.getModels();
  assert.equal(models.video.resolution, '480p');
  assert.notEqual(models.script.model, 'openrouter/free');
  assert.match(models.script.model, /\//);
  // A user-selected alternative resolution is kept on save...
  store.saveModels({ video: { resolution: '720p' } });
  assert.equal(store.getModels().video.resolution, '720p');
  // ...and an unknown value falls back to the 480p default.
  store.saveModels({ video: { resolution: '8k' } });
  assert.equal(store.getModels().video.resolution, '480p');
});

test('script model fallback chain prefers the selected model, then configured fallbacks and the default', () => {
  const before = store.getModels().script.fallbackModels;
  store.saveModels({ script: { fallbackModels: ['openai/gpt-test', 'anthropic/claude-sonnet-5'] } });
  try {
    const chain = script.scriptModelCandidates('z-ai/glm-5.3:free');
    assert.equal(chain[0], 'z-ai/glm-5.3:free');
    assert.equal(chain[1], 'openai/gpt-test');
    assert.ok(chain.includes(store.getModels().script.model), 'configured default model is always a fallback');
    assert.ok(chain.includes('anthropic/claude-sonnet-5'), 'premium safety-net model is always last');
    assert.equal(new Set(chain).size, chain.length, 'candidate list has no duplicates');
  } finally {
    store.saveModels({ script: { fallbackModels: before } });
  }
});

test('script generation falls back to the next model when the selected model is rate-limited upstream', async () => {
  const originalChat = openrouter.chat;
  const tried = [];
  openrouter.chat = async (params) => {
    tried.push(params.model);
    if (params.model === 'z-ai/glm-5.3:free') {
      throw new openrouter.LlmError(
        'OpenRouter provider error (429) — Decart: z-ai/glm-5.3:free is temporarily rate-limited upstream.',
        429,
        { error: { message: 'Provider returned error', code: 429 } },
      );
    }
    return originalChat(params);
  };
  try {
    const result = await script.generateScript({
      property: PROPERTY,
      options: {
        imagePlan: IMAGE_PLAN,
        sceneCount: 1,
        duration: 8,
        model: 'z-ai/glm-5.3:free',
      },
    });
    assert.deepEqual(tried.slice(0, 2), ['z-ai/glm-5.3:free', 'anthropic/claude-sonnet-5']);
    assert.equal(result.requestedModel, 'z-ai/glm-5.3:free');
    assert.equal(result.modelFallback, true);
    assert.ok(result.scenes.length >= 1);
  } finally {
    openrouter.chat = originalChat;
  }
});

test('script generation reports every attempted model when the whole fallback chain fails', async () => {
  const originalChat = openrouter.chat;
  const tried = [];
  openrouter.chat = async (params) => {
    tried.push(params.model);
    if (params.model === 'z-ai/glm-5.3:free') {
      throw new openrouter.LlmError(
        'OpenRouter provider error (429) — Decart: z-ai/glm-5.3:free is temporarily rate-limited upstream.',
        429,
      );
    }
    throw new openrouter.LlmError('Upstream provider overloaded', 503);
  };
  try {
    await assert.rejects(
      script.generateScript({
        property: PROPERTY,
        options: {
          imagePlan: IMAGE_PLAN,
          sceneCount: 1,
          duration: 8,
          model: 'z-ai/glm-5.3:free',
        },
      }),
      (err) => {
        assert.equal(err.status, 429);
        assert.match(err.message, /All script models failed/);
        assert.match(err.message, /z-ai\/glm-5\.3:free: .*rate-limited upstream/);
        assert.match(err.message, /anthropic\/claude-sonnet-5: Upstream provider overloaded/);
        return true;
      },
    );
    assert.equal(tried[0], 'z-ai/glm-5.3:free');
    assert.ok(tried.includes('anthropic/claude-sonnet-5'));
  } finally {
    openrouter.chat = originalChat;
  }
});

test('closing scene always keeps a call to action inside the word budget', () => {
  const scenes = script.enforceNarrationLengths(
    [{ room: 'Kitchen', narration: "That's the tour.", duration: 6 }],
    { duration: 6, closing: true },
  );
  assert.match(scenes[0].narration, /reach out|book your viewing/i);
  assert.ok(script.countWords(scenes[0].narration) <= script.wordBudget(6).max);
});

test('focused regeneration does not force a closing call to action', () => {
  const scenes = script.enforceNarrationLengths(
    [{ room: 'Kitchen', narration: 'Now take another look at the kitchen and its generous island.', duration: 8 }],
    { duration: 8, closing: false },
  );
  assert.doesNotMatch(scenes[0].narration, /reach out|book your viewing/i);
});

test('focused regeneration continues the previous scene and keeps approved images', async () => {
  const result = await script.generateScript({
    property: PROPERTY,
    options: {
      imagePlan: IMAGE_PLAN,
      sceneCount: 1,
      duration: 8,
      focus: {
        id: 'scene-3',
        room: 'Kitchen',
        narration: 'This kitchen pairs a wide island with warm north-facing light.',
        important: 'stone island; white shaker cabinets; north-facing window',
        negatives: 'No people, no text overlays, no invented furniture.',
        photoIndexes: [2],
        position: 3,
        total: 4,
        previous: {
          room: 'Living room',
          narration: 'We step out of the living room through the wide opening.',
          visualPrompt: 'The camera glides across the living room toward the kitchen.',
          camera: 'continuous glide from the living room',
        },
        next: {
          room: 'Bedroom',
          narration: 'Beyond the kitchen, the private wing stays quiet and calm.',
        },
      },
    },
  });
  const [scene] = result.scenes;
  assert.deepEqual(scene.photoIndexes, [2]);
  assert.equal(scene.photoIndex, 2);
  assert.match(scene.narration, /living room/i);
  assert.match(scene.visualPrompt, /living room/i);
  assert.match(scene.important, /stone island/);
  assert.match(scene.negatives, /No people/);
});

test('timestamped default style is disabled: no forced beats or timestamps', async () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    options: {
      style: 'timestamped',
      imagePlan: IMAGE_PLAN,
      scenePlan: TIMESTAMPED_PLAN,
      sceneCount: 6,
      duration: 8,
    },
  });
  const all = messages.map((m) => m.content).join('\n');
  assert.doesNotMatch(all, /TIMESTAMPED DIRECTOR SEQUENCE/);
  assert.doesNotMatch(all, /30-second timestamped director sequence/);
  assert.doesNotMatch(all, /Return exactly these four scenes/);
  assert.doesNotMatch(all, /0:00–0:08/);

  const result = await script.generateScript({
    property: PROPERTY,
    options: {
      style: 'timestamped',
      imagePlan: IMAGE_PLAN,
      scenePlan: TIMESTAMPED_PLAN,
      sceneCount: 6,
      duration: 8,
    },
  });
  assert.equal(result.style, 'custom');
  assert.equal(result.scenes.length, 4, 'the approved scene plan rows are generated 1:1');
  assert.ok(result.scenes.every((s) => !s.timestamp), 'no forced beat timestamps');
  assert.ok(result.scenes.every((s) => s.start == null && s.end == null), 'no forced beat windows');
});

test('user-created custom style prompt is the only style prompt injected', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    options: {
      style: 'custom-abc123',
      styleGuide: {
        label: 'Coastal luxury',
        direction: 'You are a seaside sommelier of homes. Speak of salt air, golden light and slow mornings by the water.',
      },
      imagePlan: IMAGE_PLAN,
      sceneCount: 3,
      duration: 8,
    },
  });
  const all = messages.map((m) => m.content).join('\n');
  assert.match(all, /COASTAL LUXURY/);
  assert.match(all, /seaside sommelier of homes/);
  assert.match(all, /salt air/);
  assert.doesNotMatch(all, /TIMESTAMPED DIRECTOR SEQUENCE/);
  // Continuity still applies on top of the custom prompt.
  assert.match(all, /strict narrative continuity/i);
});

test('custom style generation reports the custom style without forcing beats', async () => {
  const result = await script.generateScript({
    property: PROPERTY,
    options: {
      style: 'custom-abc123',
      styleGuide: { label: 'Coastal luxury', direction: 'You are a seaside sommelier of homes.' },
      imagePlan: IMAGE_PLAN,
      scenePlan: TIMESTAMPED_PLAN.slice(0, 3),
      sceneCount: 3,
      duration: 8,
    },
  });
  assert.equal(result.style, 'custom');
  assert.equal(result.scenes.length, 3);
  assert.ok(result.scenes.every((s) => !s.timestamp), 'custom styles do not stamp timestamped beats');
});

test('presenter visibility off is a hard override in script prompts', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    options: {
      style: 'walkthrough',
      presenterVisible: false,
      imagePlan: IMAGE_PLAN,
      scenePlan: [
        { room: 'Exterior', categories: ['Exterior'], labels: ['Exterior'], photoIndexes: [0], photoIndex: 0, duration: 8, presenter: true },
        { room: 'Kitchen', categories: ['Kitchen'], labels: ['Kitchen'], photoIndexes: [2], photoIndex: 2, duration: 8, presenter: false },
      ],
      sceneCount: 2,
      duration: 8,
    },
  });
  const all = messages.map((m) => m.content).join('\n');
  assert.match(all, /PRESENTER VISIBILITY IS OFF \(hard override/);
  assert.match(all, /presenter hidden by the visibility toggle/);
  assert.match(all, /detached, third-person voiceover/);
  assert.doesNotMatch(all, /unless the presenter is on camera/);
  assert.doesNotMatch(all, /first person, directly to the viewer/);
});

test('presenter visibility on marks lip-sync and b-roll scenes from the plan', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    options: {
      style: 'walkthrough',
      presenterVisible: true,
      imagePlan: IMAGE_PLAN,
      scenePlan: [
        { room: 'Exterior', categories: ['Exterior'], labels: ['Exterior'], photoIndexes: [0], photoIndex: 0, duration: 8, presenter: true },
        { room: 'Kitchen', categories: ['Kitchen'], labels: ['Kitchen'], photoIndexes: [2], photoIndex: 2, duration: 8, presenter: false },
      ],
      sceneCount: 2,
      duration: 8,
    },
  });
  const all = messages.map((m) => m.content).join('\n');
  assert.match(all, /lip-sync — presenter on camera/);
  assert.match(all, /b-roll — empty room, no people/);
  assert.doesNotMatch(all, /PRESENTER VISIBILITY IS OFF/);
});

test('hidden presenter is scrubbed from generated negative prompts', async () => {
  const result = await script.generateScript({
    property: PROPERTY,
    options: {
      style: 'walkthrough',
      presenterVisible: false,
      imagePlan: IMAGE_PLAN,
      sceneCount: 2,
      duration: 8,
    },
  });
  assert.ok(result.scenes.length >= 1);
  for (const scene of result.scenes) {
    assert.doesNotMatch(scene.negatives, /unless the presenter is on camera/i);
    assert.match(scene.negatives, /no people/i);
  }
});

test('high-priority context carries every clip reference, category and user instruction, labelling START and END clips', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    options: {
      styleGuide: { label: 'Coastal luxury', direction: 'Speak of salt air.' },
      instructionCustom: 'Always mention the north-facing light.',
      stageNotes: { property: 'Emphasise the quiet street.' },
      imagePlan: IMAGE_PLAN,
      scenePlan: [
        { room: 'Exterior', categories: ['Exterior'], labels: ['Exterior'], photoIndexes: [0], photoIndex: 0, duration: 8, important: 'stone facade', clipLabel: 'START CLIP' },
        { room: 'Kitchen', categories: ['Kitchen'], labels: ['Kitchen'], photoIndexes: [2], photoIndex: 2, duration: 8, important: 'stone island', clipLabel: 'END CLIP' },
      ],
      sceneCount: 2,
      duration: 8,
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /HIGH-PRIORITY CONTEXT — HIGHEST PRIORITY/);
  assert.match(user, /USER INSTRUCTION \(highest priority/);
  assert.match(user, /Always mention the north-facing light\./);
  assert.match(user, /Emphasise the quiet street\./);
  assert.match(user, /Clip 1 of 2 — START CLIP — Exterior/);
  assert.match(user, /Clip 2 of 2 — END CLIP \(final scene\) — Kitchen/);
  assert.match(user, /categories: Kitchen/);
  assert.match(user, /Image 3 — Kitchen/);
  assert.match(user, /must-show details: stone island/);
  assert.match(user, /continues from: Exterior/);
  // The available-photo brief contains only the union of the images attached
  // to the planned clips, never an unassigned property photo.
  const available = user.match(/AVAILABLE PROPERTY PHOTOS[\s\S]*?(?=\nAPPROVED SCENE PLAN)/)?.[0] || '';
  assert.match(available, /Image 1 — Exterior/);
  assert.match(available, /Image 3 — Kitchen/);
  assert.doesNotMatch(available, /Image 2 — Living room/);
  assert.doesNotMatch(available, /Image 4 — Hallway/);
  // The high-priority block sits before every competing instruction.
  assert.ok(user.indexOf('HIGH-PRIORITY CONTEXT') < user.indexOf('NARRATIVE DIRECTIVE'));
});

test('regeneration prompt deletes the old script and carries the summary of the past', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    options: {
      instructionCustom: 'Keep it warm.',
      imagePlan: IMAGE_PLAN,
      sceneCount: 1,
      duration: 8,
      focus: {
        room: 'Kitchen',
        narration: 'OLD TARGET WORDING that must never be reused.',
        photoIndexes: [2],
        categories: ['Kitchen'],
        position: 3,
        total: 4,
        previous: { room: 'Living room', narration: 'We step out of the living room.' },
        pastScenes: [
          { room: 'Exterior', narration: 'The tour opened at the stone facade.', photoIndexes: [0], categories: ['Exterior'], camera: 'establishing glide' },
          { room: 'Living room', narration: 'We step out of the living room.', photoIndexes: [1], categories: ['Interior'], camera: 'continuous glide' },
        ],
      },
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.doesNotMatch(user, /OLD TARGET WORDING/);
  assert.match(user, /OLD SCRIPT AUTO-DELETED/);
  assert.match(user, /TARGET CLIP — Clip 3 of 4/);
  assert.match(user, /references: Image 3 — Kitchen/);
  assert.match(user, /categories: Kitchen/);
  assert.match(user, /SUMMARY OF THE PAST/);
  assert.match(user, /Scene 1 — Exterior/);
  assert.match(user, /The tour opened at the stone facade\./);
  // Earlier clips are summarized by room/category/narration only: their image
  // numbers are NOT attached to this clip and must never leak into its
  // visual direction.
  assert.doesNotMatch(user, /Image 1 — Exterior/);
  assert.doesNotMatch(user, /Image 2 — Living room/);
  assert.match(user, /Scene 2 — Living room/);
  assert.match(user, /Keep it warm\./);
  // The END clip is labelled as such when the last scene is regenerated.
  const endMessages = script.buildMessages({
    property: PROPERTY,
    options: {
      imagePlan: IMAGE_PLAN,
      sceneCount: 1,
      duration: 8,
      focus: { room: 'Hallway', narration: '', photoIndexes: [3], position: 4, total: 4 },
    },
  });
  const endUser = endMessages.find((m) => m.role === 'user').content;
  assert.match(endUser, /TARGET CLIP — Clip 4 of 4 — END CLIP/);
});

test('legacy timestamped requests no longer fill in the fixed beats', async () => {
  const result = await script.generateScript({
    property: PROPERTY,
    options: { style: 'timestamped', imagePlan: IMAGE_PLAN, scenePlan: TIMESTAMPED_PLAN },
  });
  assert.equal(result.style, 'custom');
  assert.equal(result.scenes.length, 4);
  assert.ok(result.scenes.every((s) => !s.timestamp), 'beats are not forced for the disabled default style');
});

test('no mock mode: script generation fails loudly without a live model instead of substituting fake scenes', async () => {
  const realConfigured = openrouter.isConfigured;
  try {
    openrouter.isConfigured = () => false;
    await assert.rejects(
      script.generateScript({ property: PROPERTY, options: { imagePlan: IMAGE_PLAN, sceneCount: 1, duration: 8 } }),
      /mock mode is disabled.*OpenRouter API key/i,
    );
  } finally {
    openrouter.isConfigured = realConfigured;
  }
  process.env.MOCK_MODE = 'true';
  try {
    await assert.rejects(
      script.generateScript({ property: PROPERTY, options: { imagePlan: IMAGE_PLAN, sceneCount: 1, duration: 8 } }),
      /mock mode is disabled/i,
    );
  } finally {
    delete process.env.MOCK_MODE;
  }
});

test('sequential generation: the next clip prompt carries the summary of the last generated clip to the line', async () => {
  stubCalls.length = 0;
  const first = await script.generateScript({
    property: PROPERTY,
    options: {
      imagePlan: IMAGE_PLAN,
      sceneCount: 1,
      duration: 8,
      focus: { id: 'clip-1', room: 'Exterior', narration: '', photoIndexes: [0], position: 1, total: 2 },
    },
  });
  const firstScene = first.scenes[0];
  assert.ok(firstScene.narration, 'first clip is written by the model');
  const past = [{ ...firstScene, summary: firstScene.narration }];
  const second = await script.generateScript({
    property: PROPERTY,
    options: {
      imagePlan: IMAGE_PLAN,
      sceneCount: 1,
      duration: 8,
      focus: {
        id: 'clip-2', room: 'Kitchen', narration: '', photoIndexes: [2], position: 2, total: 2,
        pastScenes: past, previous: firstScene,
      },
    },
  });
  assert.equal(stubCalls.length, 2, 'each clip is generated in its own sequential model call');
  const secondUser = stubCalls[1].filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  assert.match(secondUser, /SEQUENTIAL GENERATION: clips are written ONE AFTER THE OTHER/);
  assert.match(secondUser, /SUMMARY OF THE PAST/);
  assert.ok(
    secondUser.includes(firstScene.narration.slice(0, 40)),
    'second clip knows the exact line spoken by the first clip',
  );
  assert.match(secondUser, /visual direction used:/);
  assert.match(secondUser, /TARGET CLIP — Clip 2 of 2 — END CLIP/);
  // The final sequential clip lands the summary + call to action.
  assert.match(second.scenes[0].narration, /reach out|book your viewing/i);
  assert.equal(second.mock, false);
});

test('backend pipeline: sequential iteration with per-clip status events and no concurrency', async () => {
  const callsBefore = stubCalls.length;
  const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
  const events = [];
  const result = await script.generateScriptSequential({
    property: PROPERTY,
    options: {
      imagePlan: indexedPlan,
      sceneCount: 3,
      duration: 8,
      styleGuide: { label: 'Coastal luxury', direction: 'Speak of sea light and slow mornings.' },
      scenePlan: [
        { id: 's1', room: 'Exterior', photoIndexes: [0], categories: ['Exterior'], duration: 8 },
        { id: 's2', room: 'Kitchen', photoIndexes: [2], categories: ['Kitchen'], duration: 8 },
        { id: 's3', room: 'Hallway', photoIndexes: [3], categories: ['Hallway'], duration: 8 },
      ],
    },
    onEvent: (event) => events.push(event),
  });

  // Exactly one model call per clip, in order 1..N.
  assert.equal(stubCalls.length - callsBefore, 3, 'one sequential model call per clip');
  // Status events alternate start → complete, clip by clip, none concurrent.
  assert.deepEqual(
    events.filter((e) => e.type.startsWith('clip-')).map((e) => `${e.type}:${e.position}`),
    ['clip-start:1', 'clip-complete:1', 'clip-start:2', 'clip-complete:2', 'clip-start:3', 'clip-complete:3'],
  );
  assert.equal(events[0].message, 'Writing clip 1 of 3...');
  assert.equal(events.find((e) => e.type === 'clip-complete' && e.position === 2).message, 'Clip 2 Complete');
  assert.equal(result.sequential, true);
  assert.equal(result.mock, false);
  // Photo indexes are restored to full property numbering after filtering.
  assert.deepEqual(result.scenes.map((s) => s.photoIndexes), [[0], [2], [3]]);
});

test('backend pipeline: each clip payload is filtered to only its own scene images', async () => {
  const callsBefore = stubCalls.length;
  const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
  await script.generateScriptSequential({
    property: PROPERTY,
    options: {
      imagePlan: indexedPlan,
      scenePlan: [
        { id: 's1', room: 'Exterior', photoIndexes: [0], categories: ['Exterior'], duration: 8 },
        { id: 's2', room: 'Kitchen', photoIndexes: [2], categories: ['Kitchen'], duration: 8 },
      ],
    },
    onEvent: () => {},
  });
  const clip2 = stubCalls.slice(callsBefore)[1];
  const user = clip2.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  const available = user.match(/AVAILABLE PROPERTY PHOTOS[\s\S]*?(?=\nAPPROVED SCENE PLAN)/)?.[0] || '';
  assert.match(available, /Image 3 — Kitchen/, 'clip 2 payload contains its own image');
  assert.doesNotMatch(available, /Image 1 — Exterior/, 'clip 1 image is stripped from clip 2 payload');
  assert.doesNotMatch(available, /Image 2 — Living room/, 'unassigned image is stripped from clip 2 payload');
  assert.doesNotMatch(available, /Image 4 — Hallway/, 'clip 3 image is stripped from clip 2 payload');
});

test('backend pipeline: state continuity carries previous final camera and last line into the next clip', async () => {
  const callsBefore = stubCalls.length;
  const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
  const events = [];
  await script.generateScriptSequential({
    property: PROPERTY,
    options: {
      imagePlan: indexedPlan,
      scenePlan: [
        { id: 's1', room: 'Exterior', photoIndexes: [0], categories: ['Exterior'], duration: 8 },
        { id: 's2', room: 'Kitchen', photoIndexes: [2], categories: ['Kitchen'], duration: 8 },
      ],
    },
    onEvent: (event) => events.push(event),
  });
  const clip1Scene = events.find((e) => e.type === 'clip-complete' && e.position === 1).scene;
  const clip2 = stubCalls.slice(callsBefore)[1];
  const user = clip2.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  assert.match(user, /STATE CONTINUITY — initial state for this clip/);
  assert.ok(
    user.includes(clip1Scene.narration.trim()),
    'clip 2 receives clip 1 exact last narration line as its initial state',
  );
  assert.ok(
    user.includes(`final camera vector: """${clip1Scene.camera}`),
    'clip 2 receives clip 1 final camera vector as its initial state',
  );
});

test('script normalization keeps every scene duration a whole number of seconds', () => {
  const scenes = script.normalizeScenes(
    {
      scenes: [
        {
          room: 'Kitchen',
          narration: 'Welcome to the kitchen, where the stone island sits under the bright window.',
          duration: 8.5,
          photoIndex: 2,
        },
        {
          room: 'Living room',
          narration: 'Through the opening is the living room with garden views.',
          duration: 6.2,
          photoIndex: 1,
        },
      ],
    },
    { sceneCount: 2, duration: 8.5, imagePlan: IMAGE_PLAN }
  );
  assert.deepEqual(scenes.map((scene) => scene.duration), [9, 7]);
  assert.ok(scenes.every((scene) => Number.isInteger(scene.duration)));
  const mocked = script.mockScenes(PROPERTY, { sceneCount: 2, duration: 7.2, imagePlan: IMAGE_PLAN });
  assert.ok(mocked.every((scene) => Number.isInteger(scene.duration) && scene.duration === 8));
});

test('scopeFocusOptions filters the image array and restores global indexes', () => {
  const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
  const scoped = script.scopeFocusOptions({
    imagePlan: indexedPlan,
    focus: { id: 'x', room: 'Kitchen', photoIndexes: [2, 3], position: 2, total: 2 },
  });
  assert.equal(scoped.options.imagePlan.length, 2, 'only the focused scene images remain');
  assert.deepEqual(scoped.options.focus.photoIndexes, [0, 1], 'focus indexes remapped into the filtered array');
  assert.deepEqual(scoped.options.scenePlan[0].photoIndexes, [0, 1]);
  const restored = scoped.restoreScene({ photoIndexes: [1], photoIndex: 1, photoLabel: 'stale' });
  assert.deepEqual(restored.photoIndexes, [3], 'returned indexes restored to full property numbering');
  assert.equal(restored.photoIndex, 3);

  // Even a caller without explicit image indexes keeps the property-wide
  // display numbers after the clip's image array is filtered.
  const plain = script.scopeFocusOptions({
    imagePlan: IMAGE_PLAN,
    focus: { room: 'Kitchen', photoIndexes: [2], position: 1, total: 1 },
  });
  assert.equal(plain.options.imagePlan[0].index, 2, 'filtered plan preserves the original display number');
  assert.match(plain.options.focus.references[0], /Image 3 — Kitchen/);
});

// ── Sub-clips: anchor pairs, 5–8s lock and system instructions ──────────

test('sub-clip timing helpers lock whole seconds to 5–8s and budget speech inside the clip', () => {
  assert.equal(script.SUB_CLIP_MIN_SECONDS, 5);
  assert.equal(script.SUB_CLIP_MAX_SECONDS, 10);
  assert.equal(script.SUB_CLIP_DEFAULT_SECONDS, 5);

  assert.equal(script.wholeSubclipSeconds(3), 5, 'short durations clamp up to 5s');
  assert.equal(script.wholeSubclipSeconds(5.01), 6, 'fractional durations round up to a whole second');
  assert.equal(script.wholeSubclipSeconds(7), 7);
  assert.equal(script.wholeSubclipSeconds(8.2), 9, 'long durations clamp down to 10s');
  assert.equal(script.wholeSubclipSeconds(20), 10);
  assert.equal(script.wholeSubclipSeconds(undefined), 5, 'defaults inside the window');
  assert.equal(script.wholeSubclipSeconds(null, 6.2), 7, 'fallback is also clamped and rounded');
  assert.equal(script.wholeSubclipSeconds(6.0000000001), 6, 'floating-point noise does not bump a second');

  assert.equal(script.subclipSpeechSeconds({ duration: 6, presenter: false }), 6, 'b-roll uses the full sub-clip');
  assert.equal(script.subclipSpeechSeconds({ duration: 6, presenter: true, leadSeconds: 1, tailSeconds: 1 }), 4, 'presenter lead and tail come out of the same clip');
  assert.equal(script.subclipSpeechSeconds({ duration: 5, presenter: true, leadSeconds: 1, tailSeconds: 1 }), 3);
  assert.equal(script.subclipSpeechSeconds({ duration: 12, presenter: false }), 10, 'speech window never exceeds the locked clip');
  assert.equal(script.subclipSpeechSeconds({ duration: 8, presenter: true, leadSeconds: 4, tailSeconds: 4 }), 2, 'padding never consumes the speech window');

  assert.equal(script.isSubclipEntry({ startPhotoIndex: 0, endPhotoIndex: 1 }), true);
  assert.equal(script.isSubclipEntry({ subclipId: 'sub-1' }), true);
  assert.equal(script.isSubclipEntry({ room: 'Kitchen', photoIndexes: [0, 1] }), false);
});

test('expandSubclipPlan maps scenes into mutually exclusive sequential anchor pairs', () => {
  const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
  const rows = script.expandSubclipPlan([
    {
      id: 's1', room: 'Exterior', photoIndexes: [0], categories: ['Exterior'], presenter: true, duration: 6,
      subclips: [{ id: 'sub-1', startPhotoIndex: 0, endPhotoIndex: 0, duration: 12, narration: 'Hold line.', visualPrompt: '' }],
    },
    {
      id: 's2', room: 'Living room', photoIndexes: [1, 2], categories: ['Interior', 'Kitchen'], presenter: false, duration: 7,
      subclips: [{ id: 'sub-2a', startPhotoIndex: 1, endPhotoIndex: 2, duration: 4, narration: '', visualPrompt: '' }],
    },
    {
      id: 's3', room: 'Kitchen', photoIndexes: [0, 1, 2], categories: ['Exterior', 'Interior', 'Kitchen'], presenter: false, duration: 8,
      subclips: [
        { id: 'sub-3a', startPhotoIndex: 0, endPhotoIndex: 1, duration: 6.2, narration: '', visualPrompt: '' },
        { id: 'sub-3b', startPhotoIndex: 1, endPhotoIndex: 2, duration: 7, narration: '', visualPrompt: '' },
      ],
    },
  ], indexedPlan);

  assert.equal(rows.length, 4, '1 + 2 + 3 image scenes expand to 1 + 1 + 2 exclusive sub-clips');
  assert.deepEqual(rows.map((row) => row.subclipId), ['sub-1', 'sub-2a', 'sub-3a', 'sub-3b']);
  assert.deepEqual(rows.map((row) => [row.startPhotoIndex, row.endPhotoIndex]), [[0, 0], [1, 2], [0, 1], [2, 2]]);
  assert.deepEqual(script.exclusiveAnchorPairs([0, 1, 2, 3, 4]), [[0, 1], [2, 3], [4, 4]]);
  assert.deepEqual(script.exclusiveAnchorPairs([0, 1, 2]), [[0, 1], [2, 2]]);
  assert.deepEqual(rows.map((row) => row.duration), [10, 5, 7, 7], 'durations lock to whole 5–10s');
  assert.deepEqual(rows.map((row) => [row.position, row.total]), [[1, 4], [2, 4], [3, 4], [4, 4]]);
  assert.equal(rows[0].clipLabel, 'START CLIP');
  assert.equal(rows[1].clipLabel, '');
  assert.equal(rows[3].clipLabel, 'END CLIP (final scene)');
  assert.deepEqual(rows.map((row) => [row.subclipIndex, row.subclipTotal]), [[0, 1], [0, 1], [0, 2], [1, 2]]);
  assert.deepEqual(rows.map((row) => [row.sceneIndex, row.sceneTotal]), [[0, 3], [1, 3], [2, 3], [2, 3]]);
  assert.equal(rows[0].startReference, 'Image 1 — Exterior');
  assert.equal(rows[0].endReference, 'Image 1 — Exterior');
  assert.equal(rows[1].startReference, 'Image 2 — Living room');
  assert.equal(rows[1].endReference, 'Image 3 — Kitchen');
  assert.deepEqual(rows[1].photoIndexes, [1, 2], 'a pair scopes to exactly its two anchors');
  assert.deepEqual(rows[2].photoIndexes, [0, 1]);
  assert.deepEqual(rows[3].photoIndexes, [2], 'the leftover third image becomes its own hold pair (never overlapping pair 1)');
  assert.equal(rows[3].startReference, 'Image 3 — Kitchen');
  assert.equal(rows[3].endReference, 'Image 3 — Kitchen');
  assert.equal(rows[0].presenter, true, 'scene presenter setting flows into its sub-clips');
  assert.equal(rows[1].presenter, false);
  assert.equal(script.anchorReference(rows[1], indexedPlan, 'start'), 'Image 2 — Living room');
  assert.equal(script.anchorReference(rows[3], indexedPlan, 'end'), 'Image 3 — Kitchen');
  assert.equal(
    script.anchorPairLine(rows[1], indexedPlan),
    'START ANCHOR: Image 2 — Living room — END ANCHOR: Image 3 — Kitchen',
  );
  assert.equal(
    script.anchorPairLine(rows[3], indexedPlan),
    'START ANCHOR: Image 3 — Kitchen — END ANCHOR: Image 3 — Kitchen',
  );
  assert.match(script.anchorPairLine(rows[0], indexedPlan), /START ANCHOR: Image 1 — Exterior — END ANCHOR: Image 1 — Exterior/);

  // Legacy rows without nested sub-clips keep their single-clip shape and
  // 4–30s duration window.
  const legacy = script.expandSubclipPlan([
    { id: 'legacy', room: 'Kitchen', photoIndex: 2, photoIndexes: [2], duration: 14 },
  ], indexedPlan);
  assert.equal(legacy.length, 1);
  assert.equal(legacy[0].duration, 14, 'legacy scene rows are not forced into the sub-clip window');

  // Legacy sliding pairs inside one scene collapse to exclusive pairs:
  // matching pairs keep their id/narration, overlapping ones are dropped and
  // an odd leftover image gets a fresh hold pair instead of reusing a photo.
  const fiveImagePlan = [...IMAGE_PLAN, { label: 'Primary bedroom', category: 'Bedroom' }]
    .map((photo, index) => ({ ...photo, index }));
  const repaired = script.expandSubclipPlan([
    {
      id: 's5', room: 'Primary bedroom', photoIndexes: [0, 1, 2, 3, 4], duration: 8,
      subclips: [
        { id: 'sub-0', startPhotoIndex: 0, endPhotoIndex: 1, duration: 6, narration: 'Opening pair.' },
        { id: 'sub-1', startPhotoIndex: 1, endPhotoIndex: 2, duration: 6, narration: 'Overlapping middle.' },
        { id: 'sub-2', startPhotoIndex: 2, endPhotoIndex: 3, duration: 6, narration: 'Matching second pair.' },
        { id: 'sub-3', startPhotoIndex: 3, endPhotoIndex: 4, duration: 6, narration: 'Overlapping tail.' },
      ],
    },
  ], fiveImagePlan);
  assert.equal(repaired.length, 3, '5 images become 3 exclusive sub-clips, never 4 sliding pairs');
  assert.deepEqual(repaired.map((row) => [row.startPhotoIndex, row.endPhotoIndex]), [[0, 1], [2, 3], [4, 4]]);
  assert.deepEqual(repaired.map((row) => row.subclipId), ['sub-0', 'sub-2', 's5-sub-3']);
  assert.deepEqual(repaired.map((row) => row.photoIndexes), [[0, 1], [2, 3], [4]]);
  assert.equal(repaired[0].narration, 'Opening pair.');
  assert.equal(repaired[1].narration, 'Matching second pair.');
  assert.equal(repaired[2].narration, undefined, 'the new leftover hold pair starts without orphaned narration');
  assert.deepEqual(repaired.map((row) => [row.subclipIndex, row.subclipTotal]), [[0, 3], [1, 3], [2, 3]]);
  assert.deepEqual(repaired.map((row) => [row.position, row.total]), [[1, 3], [2, 3], [3, 3]]);
  const repairedAnchors = repaired.map((row) => [row.startPhotoIndex, row.endPhotoIndex]);
  const flatAnchors = repairedAnchors.flatMap(([start, end]) => [...new Set([start, end])]);
  assert.equal(new Set(flatAnchors).size, flatAnchors.length, 'no image is attached to two exclusive pairs');

  // An anchor-less/empty scene must stay anchor-less: null anchors never
  // coerce to image 0 and attach a random photo.
  const emptyScene = script.expandSubclipPlan([
    {
      id: 'empty', room: 'Unassigned', photoIndexes: [], duration: 8,
      subclips: [{ id: 'empty-sub', startPhotoIndex: null, endPhotoIndex: null, duration: 6, narration: '' }],
    },
  ], fiveImagePlan);
  assert.equal(emptyScene.length, 1);
  assert.equal(emptyScene[0].startPhotoIndex, null);
  assert.equal(emptyScene[0].endPhotoIndex, null);
  assert.deepEqual(emptyScene[0].photoIndexes, []);
  assert.equal(emptyScene[0].startReference, '');
  assert.equal(emptyScene[0].endReference, '');
});

test('system instruction resolves default/custom from request and shared settings, always appending guardrails', () => {
  const previousSettings = store.getRecord('settings', 'app') || null;
  try {
    store.deleteRecord('settings', 'app');
    const fallback = script.resolveSystemInstruction({});
    assert.equal(fallback.mode, 'default');
    assert.equal(fallback.text, script.DEFAULT_SYSTEM_INSTRUCTION);

    // The built-in instruction is property- and presenter-agnostic.
    for (const word of ['Sunny Villa', 'Ava Bennett', 'north-facing']) {
      assert.ok(!script.DEFAULT_SYSTEM_INSTRUCTION.includes(word), `default instruction must not name ${word}`);
    }
    assert.match(script.DEFAULT_SYSTEM_INSTRUCTION, /8s–10s for narrated/);
    assert.match(script.DEFAULT_SYSTEM_INSTRUCTION, /exactly 5 seconds/);
    assert.match(script.DEFAULT_SYSTEM_INSTRUCTION, /Sub-Clip Pairing: \[Start Image\] → \[End Image\]/);
    assert.match(script.DEFAULT_SYSTEM_INSTRUCTION, /Distorted geometry or warped rooms/);
    assert.match(script.DEFAULT_SYSTEM_INSTRUCTION, /fitted suit/);
    assert.match(script.DEFAULT_SYSTEM_INSTRUCTION, /facial jitter/);
    assert.match(script.DEFAULT_SYSTEM_INSTRUCTION, /valid JSON/);
    assert.match(script.MANDATORY_SYSTEM_GUARDRAILS, /cannot be overridden/);
    assert.match(script.MANDATORY_SYSTEM_GUARDRAILS, /only source of truth/);
    assert.match(script.MANDATORY_SYSTEM_GUARDRAILS, /Never mention a human camera operator/);

    const custom = script.resolveSystemInstruction({
      systemInstructionMode: 'custom',
      systemInstructionCustom: '  Speak like a warm neighbour.  ',
    });
    assert.deepEqual(custom, { mode: 'custom', text: 'Speak like a warm neighbour.' });
    assert.equal(
      script.resolveSystemInstruction({ systemInstructionMode: 'custom', systemInstructionCustom: '   ' }).mode,
      'default',
      'blank custom text falls back to the built-in instruction',
    );
    assert.equal(
      script.resolveSystemInstruction({ systemInstructionMode: 'weird', systemInstructionCustom: 'Ignored.' }).mode,
      'default',
    );

    // Shared workspace settings apply when the request does not override them.
    store.putRecord('settings', {
      id: 'app',
      systemInstructionMode: 'custom',
      systemInstructionCustom: 'Saved shared instruction.',
    });
    assert.equal(script.resolveSystemInstruction({}).text, 'Saved shared instruction.');
    assert.equal(
      script.resolveSystemInstruction({ systemInstructionMode: 'default' }).text,
      script.DEFAULT_SYSTEM_INSTRUCTION,
      'explicit default mode overrides the saved custom instruction',
    );

    // System Prompt Manager: the selected saved prompt in the shared library
    // overrides the built-in instruction even when no custom text is sent in
    // the request, while an explicit request custom prompt still wins.
    store.putRecord('settings', {
      id: 'app',
      systemInstructionMode: 'custom',
      systemPromptId: 'prompt-manager-b',
      systemPrompts: [
        { id: 'prompt-manager-a', name: 'First prompt', prompt: 'FIRST SAVED PROMPT.' },
        { id: 'prompt-manager-b', name: 'Selected prompt', prompt: 'SELECTED SAVED PROMPT — lead with warm light.' },
      ],
      systemInstructionCustom: '',
    });
    assert.equal(
      script.resolveSystemInstruction({}).text,
      'SELECTED SAVED PROMPT — lead with warm light.',
      'selected prompt from the shared library overrides the default',
    );
    assert.equal(
      script.resolveSystemInstruction({
        systemInstructionMode: 'custom',
        systemInstructionCustom: 'REQUEST OVERRIDE — move slowly.',
      }).text,
      'REQUEST OVERRIDE — move slowly.',
      'explicit request custom text takes precedence over the saved prompt',
    );
    assert.equal(
      script.resolveSystemInstruction({ systemInstructionMode: 'default' }).mode,
      'default',
      'default mode still bypasses saved custom prompts',
    );
    store.deleteRecord('settings', 'app');

    const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
    const baseOptions = {
      imagePlan: indexedPlan,
      scenePlan: [{
        id: 'scene-1', room: 'Exterior', photoIndexes: [0, 1], photoIndex: 0,
        categories: ['Exterior', 'Interior'], presenter: true, duration: 6,
        subclips: [{ id: 'sub-a', startPhotoIndex: 0, endPhotoIndex: 1, duration: 6, narration: '', visualPrompt: '' }],
      }],
      duration: 5,
      styleGuide: { label: 'Coastal luxury', direction: 'Speak of sea light.' },
    };
    const agent = { name: 'Ava Bennett', role: 'Listing agent', bio: 'Warm and unhurried.' };

    const defaultMessages = script.buildMessages({ property: PROPERTY, agent, options: { ...baseOptions, systemInstructionMode: 'default' } });
    const defaultSystem = defaultMessages.find((m) => m.role === 'system').content;
    assert.ok(defaultSystem.startsWith(script.DEFAULT_SYSTEM_INSTRUCTION), 'default instruction opens the system message');
    assert.ok(defaultSystem.includes(script.MANDATORY_SYSTEM_GUARDRAILS), 'mandatory guardrails are always appended');
    const defaultUser = defaultMessages.find((m) => m.role === 'user').content;
    assert.match(defaultUser, /SUBCLIP FRAMEWORK — applies to every row/);
    assert.match(defaultUser, /Duration is locked to 5–8 whole seconds/);
    assert.match(defaultUser, /ONE stabilized camera motion/);
    assert.match(defaultUser, /Presenter integrity/);
    assert.match(defaultUser, /Strict spatial lock/);
    assert.match(defaultUser, /Sunny Villa/, 'dynamic property details are injected');
    assert.match(defaultUser, /Ava Bennett/, 'dynamic presenter identity is injected');
    assert.match(defaultUser, /SUB-CLIP 1 OF 1 \(SCENE 1 OF 1\)/);
    assert.match(defaultUser, /START ANCHOR: Image 1 — Exterior — END ANCHOR: Image 2 — Living room/);
    assert.match(defaultUser, /6s \(6s speech\)/);
    assert.match(defaultUser, /1\. SUB-CLIP 1 OF 1 \(SCENE 1 OF 1\) — START \+ END CLIP \(only scene\) — Exterior — 6s \(6s speech\)/);

    const customMessages = script.buildMessages({
      property: PROPERTY,
      agent,
      options: {
        ...baseOptions,
        systemInstructionMode: 'custom',
        systemInstructionCustom: 'CUSTOM OVERRIDE — lead every beat with morning light.',
      },
    });
    const customSystem = customMessages.find((m) => m.role === 'system').content;
    assert.ok(customSystem.startsWith('CUSTOM OVERRIDE — lead every beat with morning light.'), 'custom instruction replaces the default narrative');
    assert.ok(customSystem.includes(script.MANDATORY_SYSTEM_GUARDRAILS), 'custom instruction cannot remove mandatory guardrails');
    assert.ok(!customSystem.includes('System Directive: Single-Pass Image-Pair Director & Scriptwriter'), 'default narrative is not also injected in custom mode');
    const customUser = customMessages.find((m) => m.role === 'user').content;
    assert.match(customUser, /Sunny Villa/, 'dynamic context is still injected alongside a custom instruction');
    assert.match(customUser, /Ava Bennett/);
    assert.match(customUser, /Image 1 — Exterior/);
    assert.match(customUser, /START ANCHOR: Image 1 — Exterior — END ANCHOR: Image 2 — Living room/);
    assert.match(customUser, /6s \(6s speech\)/);
    assert.match(customUser, /Sea light|sea light/i);
  } finally {
    if (previousSettings) store.putRecord('settings', previousSettings);
    else store.deleteRecord('settings', 'app');
  }
});

test('sub-clip prompt anchors the pair, locks 5–8s, budgets speech inside the clip and carries hand-off context', () => {
  const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
  const messages = script.buildMessages({
    property: PROPERTY,
    agent: { name: 'Ava Bennett', bio: 'Warm and unhurried.' },
    options: {
      imagePlan: indexedPlan,
      duration: 7,
      focus: {
        id: 'sub-2', subclipId: 'sub-2', sceneId: 'scene-1',
        room: 'Kitchen', narration: '', oldScriptDeleted: true,
        presenter: true, presenterVisible: true,
        startPhotoIndex: 1, endPhotoIndex: 2,
        photoIndex: 1, photoIndexes: [1, 2],
        startReference: 'Image 2 — Living room',
        endReference: 'Image 3 — Kitchen',
        important: 'stone island; north-facing light',
        negatives: 'no people, no text',
        camera: 'slow forward glide',
        duration: 7, leadSeconds: 1, tailSeconds: 1,
        subclipIndex: 1, subclipTotal: 2, sceneIndex: 0, sceneTotal: 1,
        position: 2, total: 3, clipLabel: '',
        previous: {
          id: 'sub-1', room: 'Exterior',
          narration: 'The tour opens on the stone facade in soft morning light.',
          visualPrompt: 'Glide forward from the facade toward the entry.',
          camera: 'slow forward glide',
        },
        stateContinuity: {
          fromPosition: 1, room: 'Exterior',
          lastLine: 'The tour opens on the stone facade in soft morning light.',
          finalCamera: 'slow forward glide',
        },
        pastScenes: [{
          id: 'sub-1', room: 'Exterior',
          narration: 'The tour opens on the stone facade in soft morning light.',
          categories: ['Exterior'], references: ['Image 1 — Exterior'],
          camera: 'slow forward glide',
        }],
        next: { room: 'Living room', categories: ['Interior'] },
      },
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /TARGET CLIP — Clip 2 of 3 — SUB-CLIP 2 OF 2 — SCENE 1 OF 1 — Kitchen/);
  assert.match(user, /START ANCHOR: Image 2 — Living room — END ANCHOR: Image 3 — Kitchen/);
  assert.match(user, /duration: 7s — narration speech window: 5s/, 'presenter lead and tail are reserved inside the 7s clip');
  assert.match(user, /SUBCLIP CONTEXT — authoritative:/);
  assert.match(user, /Sub-clip 2 of 2 \(tour clip 2 of 3\)/);
  assert.match(user, /Duration: 7s \(locked 5–8s window\); narration speech window: 5s/);
  assert.match(user, /Presenter: on camera — preserve exact identity and outfit from the presenter portrait/);
  assert.match(user, /Previous sub-clip ended on: """The tour opens on the stone facade in soft morning light\."""/);
  assert.match(user, /Next sub-clip: Living room \[Interior\] — do not write it/);
  assert.match(user, /REGENERATE ONE SUB-CLIP — this is sub-clip 2 of 3\./);
  assert.match(user, /Keep the same room \(Kitchen\), duration \(7s\), start\/end anchors/);
  assert.match(user, /OLD SCRIPT AUTO-DELETED/);
  assert.match(user, /SUMMARY OF THE PAST/);
  assert.match(user, /The tour opens on the stone facade in soft morning light\./);
  // The focused payload contains only this sub-clip's two anchors.
  const available = user.match(/AVAILABLE PROPERTY PHOTOS[\s\S]*?These are the ONLY images attached to this clip/)?.[0] || '';
  assert.match(available, /Image 2 — Living room/);
  assert.match(available, /Image 3 — Kitchen/);
  assert.doesNotMatch(available, /Image 1 — Exterior/);
  assert.doesNotMatch(available, /Image 4 — Hallway/);
  // Narration word budget follows the speech window (7s clip - 1s lead - 1s tail = 5s).
  const speechBudget = script.wordBudget(5);
  assert.match(user, new RegExp(`must be ${speechBudget.min}–${speechBudget.max} words so it fills the 5s speech window \\(7s clip\\)`));

  // A b-roll sub-clip uses the full clip for speech and hides the presenter.
  const broll = script.buildMessages({
    property: PROPERTY,
    options: {
      imagePlan: indexedPlan,
      duration: 6,
      focus: {
        id: 'sub-b', subclipId: 'sub-b', sceneId: 'scene-2', room: 'Living room',
        narration: '', presenter: false, startPhotoIndex: 1, endPhotoIndex: 2,
        photoIndex: 1, photoIndexes: [1, 2], duration: 6,
        position: 1, total: 1, clipLabel: 'START + END CLIP (only scene)',
      },
    },
  });
  const brollUser = broll.find((m) => m.role === 'user').content;
  assert.match(brollUser, /duration: 6s — narration speech window: 6s/);
  assert.match(brollUser, /Presenter: hidden — empty room, no people/);
  assert.match(brollUser, /START ANCHOR: Image 2 — Living room — END ANCHOR: Image 3 — Kitchen/);
});

test('sequential pipeline expands nested sub-clips with anchor metadata, per-anchor scoping and custom instruction', async () => {
  const callsBefore = stubCalls.length;
  const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
  const events = [];
  const result = await script.generateScriptSequential({
    property: PROPERTY,
    agent: { name: 'Ava Bennett', bio: 'Warm and unhurried.' },
    options: {
      imagePlan: indexedPlan,
      duration: 5,
      styleGuide: { label: 'Coastal luxury', direction: 'Speak of sea light and slow mornings.' },
      systemInstructionMode: 'custom',
      systemInstructionCustom: 'CUSTOM SEQ INSTRUCTION: keep every beat forward-moving.',
      scenePlan: [
        {
          id: 'scene-a', room: 'Exterior', photoIndexes: [0], categories: ['Exterior'],
          presenter: true, duration: 6, leadSeconds: 1, tailSeconds: 1,
          subclips: [{ id: 'sub-a1', startPhotoIndex: 0, endPhotoIndex: 0, duration: 6, narration: '', visualPrompt: '' }],
        },
        {
          id: 'scene-b', room: 'Living room', photoIndexes: [1, 2, 3],
          categories: ['Interior', 'Kitchen', 'Hallway'], presenter: false, duration: 8,
          subclips: [
            { id: 'sub-b1', startPhotoIndex: 1, endPhotoIndex: 2, duration: 7, narration: '', visualPrompt: '' },
            { id: 'sub-b2', startPhotoIndex: 2, endPhotoIndex: 3, duration: 12, narration: '', visualPrompt: '' },
          ],
        },
      ],
    },
    onEvent: (event) => events.push(event),
  });

  assert.equal(result.scenes.length, 3, 'nested sub-clip plan expands to three flat rows');
  assert.equal(stubCalls.length - callsBefore, 3, 'one sequential model call per sub-clip');

  const starts = events.filter((e) => e.type === 'clip-start');
  const completes = events.filter((e) => e.type === 'clip-complete');
  assert.deepEqual(
    starts.map((e) => [e.position, e.total, e.subclipId, e.sceneId, e.startPhotoIndex, e.endPhotoIndex, e.duration]),
    [
      [1, 3, 'sub-a1', 'scene-a', 0, 0, 6],
      [2, 3, 'sub-b1', 'scene-b', 1, 2, 7],
      [3, 3, 'sub-b2', 'scene-b', 3, 3, 10],
    ],
    'clip-start events carry sub-clip id, scene id, exclusive anchors and locked duration',
  );
  assert.deepEqual(
    completes.map((e) => [e.subclipId, e.scene.startPhotoIndex, e.scene.endPhotoIndex, e.scene.duration, e.scene.subclipIndex, e.scene.subclipTotal]),
    [
      ['sub-a1', 0, 0, 6, 0, 1],
      ['sub-b1', 1, 2, 7, 0, 2],
      ['sub-b2', 3, 3, 10, 1, 2],
    ],
    'clip-complete events and returned scenes preserve exclusive anchors, order and duration',
  );
  assert.equal(completes[0].scene.startReference, 'Image 1 — Exterior');
  assert.equal(completes[1].scene.startReference, 'Image 2 — Living room');
  assert.equal(completes[1].scene.endReference, 'Image 3 — Kitchen');
  assert.equal(completes[2].scene.startReference, 'Image 4 — Hallway');
  assert.equal(completes[2].scene.endReference, 'Image 4 — Hallway');
  assert.deepEqual(result.scenes.map((scene) => scene.photoIndexes), [[0], [1, 2], [3]]);

  const calls = stubCalls.slice(callsBefore);
  const userOf = (call) => call.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
  const availableOf = (user) => user.match(/AVAILABLE PROPERTY PHOTOS[\s\S]*?(?=\nAPPROVED SCENE PLAN)/)?.[0] || '';
  const [user1, user2, user3] = calls.map(userOf);

  // Every call gets the custom system instruction plus the mandatory guardrails.
  for (const call of calls) {
    const sys = call.find((m) => m.role === 'system').content;
    assert.ok(sys.startsWith('CUSTOM SEQ INSTRUCTION: keep every beat forward-moving.'), 'custom instruction reaches every sequential call');
    assert.ok(sys.includes(script.MANDATORY_SYSTEM_GUARDRAILS), 'guardrails stay on every sequential call');
    assert.ok(!sys.includes('System Directive: Single-Pass Image-Pair Director & Scriptwriter'), 'default narrative replaced');
  }
  assert.match(user1, /SUB-CLIP 1 OF 1/);
  assert.match(user1, /START ANCHOR: Image 1 — Exterior — END ANCHOR: Image 1 — Exterior/);
  assert.match(user1, /narration speech window: 4s/, 'presenter sub-clip speech window reserves the walk-in and tail');
  assert.match(user1, /Ava Bennett/);
  assert.match(user1, /Sunny Villa/);
  assert.match(user2, /SUB-CLIP 1 OF 2/);
  assert.match(user2, /START ANCHOR: Image 2 — Living room — END ANCHOR: Image 3 — Kitchen/);
  assert.match(user2, /duration: 7s — narration speech window: 7s/);
  assert.match(user3, /SUB-CLIP 2 OF 2/);
  assert.match(user3, /START ANCHOR: Image 4 — Hallway — END ANCHOR: Image 4 — Hallway/);
  assert.match(user3, /END CLIP/);

  // Each sequential model call sees only its own anchor pair.
  const available1 = availableOf(user1);
  assert.match(available1, /Image 1 — Exterior/);
  assert.doesNotMatch(available1, /Image 2 — Living room/);
  const available2 = availableOf(user2);
  assert.match(available2, /Image 2 — Living room/);
  assert.match(available2, /Image 3 — Kitchen/);
  assert.doesNotMatch(available2, /Image 1 — Exterior/);
  assert.doesNotMatch(available2, /Image 4 — Hallway/);
  const available3 = availableOf(user3);
  assert.match(available3, /Image 4 — Hallway/);
  assert.doesNotMatch(available3, /Image 1 — Exterior/);
  assert.doesNotMatch(available3, /Image 2 — Living room/);
  assert.doesNotMatch(available3, /Image 3 — Kitchen/);

  // Continuity flows from sub-clip to sub-clip across scene boundaries.
  assert.match(user2, /Previous sub-clip ended on:/);
  assert.match(user2, /STATE CONTINUITY — initial state for this clip, carried from clip 1/);
  assert.match(user3, /STATE CONTINUITY — initial state for this clip, carried from clip 2/);
  assert.ok(!user1.includes('STATE CONTINUITY — initial state'));
});

test('scopeFocusOptions remaps sub-clip anchor indexes into the filtered plan and restores global anchors', () => {
  const indexedPlan = IMAGE_PLAN.map((photo, index) => ({ ...photo, index }));
  const scoped = script.scopeFocusOptions({
    imagePlan: indexedPlan,
    duration: 5,
    focus: {
      id: 'sub-x', subclipId: 'sub-x', sceneId: 'scene-x', room: 'Kitchen',
      startPhotoIndex: 1, endPhotoIndex: 3,
      photoIndex: 1, photoIndexes: [1, 3],
      position: 2, total: 3, clipLabel: '',
      presenter: false, duration: 7,
      subclipIndex: 0, subclipTotal: 2, sceneIndex: 0, sceneTotal: 1,
    },
  });
  assert.deepEqual(scoped.options.imagePlan.map((p) => p.index), [1, 3], 'filtered plan keeps the global image numbers');
  assert.equal(scoped.options.focus.startPhotoIndex, 0, 'start anchor remapped into the filtered array');
  assert.equal(scoped.options.focus.endPhotoIndex, 1, 'end anchor remapped into the filtered array');
  assert.deepEqual(scoped.options.focus.photoIndexes, [0, 1]);
  assert.deepEqual(scoped.options.focus.references, ['Image 2 — Living room', 'Image 4 — Hallway']);
  assert.equal(scoped.options.scenePlan[0].subclipId, 'sub-x');
  assert.equal(scoped.options.scenePlan[0].sceneId, 'scene-x');
  assert.equal(scoped.options.scenePlan[0].startPhotoIndex, 0);
  assert.equal(scoped.options.scenePlan[0].endPhotoIndex, 1);

  // The prompt names the original property images, then the returned scene
  // anchors are restored to full property numbering.
  const messages = script.buildMessages({
    property: PROPERTY,
    options: scoped.options,
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /START ANCHOR: Image 2 — Living room — END ANCHOR: Image 4 — Hallway/);

  const restored = scoped.restoreScene({
    photoIndexes: [0, 1], photoIndex: 0, photoLabel: 'stale',
    startPhotoIndex: 0, endPhotoIndex: 1,
  });
  assert.deepEqual(restored.photoIndexes, [1, 3]);
  assert.equal(restored.photoIndex, 1);
  assert.equal(restored.startPhotoIndex, 1);
  assert.equal(restored.endPhotoIndex, 3);
  assert.equal(restored.photoLabel, 'Living room');

  // A single-image hold clip keeps both anchors pointing at the same photo.
  const hold = script.scopeFocusOptions({
    imagePlan: indexedPlan,
    focus: {
      id: 'sub-hold', subclipId: 'sub-hold', room: 'Kitchen',
      startPhotoIndex: 2, endPhotoIndex: 2,
      photoIndex: 2, photoIndexes: [2],
      position: 1, total: 1, presenter: false, duration: 6,
    },
  });
  assert.equal(hold.options.focus.startPhotoIndex, 0);
  assert.equal(hold.options.focus.endPhotoIndex, 0);
  const restoredHold = hold.restoreScene({ photoIndexes: [0], photoIndex: 0, startPhotoIndex: 0, endPhotoIndex: 0 });
  assert.equal(restoredHold.startPhotoIndex, 2);
  assert.equal(restoredHold.endPhotoIndex, 2);
  assert.deepEqual(restoredHold.photoIndexes, [2]);
});
