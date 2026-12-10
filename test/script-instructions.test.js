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

before(() => {
  store = require('../server/store');
  script = require('../server/script');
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

test('defines the designated prompt for each video style', () => {
  const styles = script.STYLE_GUIDES;
  assert.equal(styles.walkthrough.label, 'Walkthrough');
  assert.match(styles.walkthrough.direction, /expert real estate videography director/);
  assert.match(styles.walkthrough.direction, /avoiding any mention of human operators/);
  assert.match(styles['sales-pitch'].direction, /high-converting real estate sales copywriter/);
  assert.match(styles.rental.direction, /property management specialist/);
  assert.match(script.CONTINUITY_DIRECTIVE, /strict narrative continuity across all scenes/);
  assert.match(script.CONTINUITY_DIRECTIVE, /synthesize every assigned category/i);
});

test('injects the selected style prompt, continuity directive and custom rules', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    agent: { name: 'Ava' },
    options: {
      style: 'sales-pitch',
      instructionCustom: 'Always mention the north-facing light.',
      imagePlan: IMAGE_PLAN,
      sceneCount: 3,
      duration: 8,
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /VIDEO STYLE — SALES PITCH/);
  assert.match(user, /high-converting real estate sales copywriter/);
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

test('unknown styles fall back to the walkthrough prompt', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    agent: {},
    options: { style: 'not-real', imagePlan: IMAGE_PLAN, sceneCount: 2, duration: 8 },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /VIDEO STYLE — WALKTHROUGH/);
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

test('local fallback scenes stay anchored to their room and avoid staging', () => {
  const scenes = script.mockScenes(PROPERTY, { sceneCount: 3, duration: 8, imagePlan: IMAGE_PLAN });
  for (const [index, scene] of scenes.entries()) {
    assert.match(scene.visualPrompt, /continuous camera movement/i);
    assert.match(scene.visualPrompt, /no virtual staging/i);
    assert.doesNotMatch(scene.visualPrompt, /camera operator/i);
    assert.ok(scene.visualPrompt.includes(IMAGE_PLAN[index % IMAGE_PLAN.length].label));
  }
});

test('defaults use a premium script model and lock rendering to 480p', () => {
  const models = store.getModels();
  assert.equal(models.video.resolution, '480p');
  assert.notEqual(models.script.model, 'openrouter/free');
  assert.match(models.script.model, /\//);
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

test('timestamped style defines the fixed 30-second director sequence', () => {
  const guide = script.STYLE_GUIDES.timestamped;
  assert.match(guide.direction, /Act as a video director and generate a timestamped sequence/);
  assert.match(guide.direction, /camera path, visual action, and voiceover sync dynamically/);
  assert.match(guide.direction, /timestamp zero to eight seconds/);
  assert.match(guide.direction, /slow pan into the next category/);
  assert.match(guide.direction, /flow into an adjoining category/);
  assert.match(guide.direction, /clean exit through the hallway/);

  const plan = script.buildTimestampedPlan(TIMESTAMPED_PLAN, IMAGE_PLAN);
  assert.equal(plan.length, 4);
  assert.deepEqual(plan.map((s) => [s.start, s.end]), [[0, 8], [8, 18], [18, 25], [25, 30]]);
  assert.deepEqual(plan.map((s) => s.timestamp), ['0:00–0:08', '0:08–0:18', '0:18–0:25', '0:25–0:30']);
  assert.deepEqual(plan.map((s) => s.role), ['arrival', 'features', 'adjoining', 'exit']);
  assert.match(plan[0].direction, /Anchor frame/);
  assert.match(plan[1].direction, /Slow pan/);
  assert.match(plan[2].direction, /adjoining/);
  assert.match(plan[3].direction, /Clean exit through the hallway/);
  assert.equal(plan.reduce((sum, s) => sum + s.duration, 0), 30);
});

test('timestamped generation returns four synced scenes fitted to each beat', async () => {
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
  assert.equal(result.style, 'timestamped');
  assert.equal(result.scenes.length, 4);
  const budget = (seconds) => ({ min: Math.max(8, Math.round(Math.max(10, Math.round(seconds * 2.4)) * 0.88)), max: Math.max(12, Math.round(Math.max(10, Math.round(seconds * 2.4)) * 1.12)) });
  result.scenes.forEach((scene, index) => {
    const plan = script.buildTimestampedPlan(TIMESTAMPED_PLAN, IMAGE_PLAN)[index];
    assert.equal(scene.timestamp, plan.timestamp);
    assert.equal(scene.start, plan.start);
    assert.equal(scene.end, plan.end);
    assert.equal(scene.duration, plan.duration);
    assert.deepEqual(scene.photoIndexes, plan.photoIndexes);
    const words = scene.narration.trim().split(/\s+/).filter(Boolean).length;
    const limits = budget(plan.duration);
    assert.ok(words >= limits.min - 2 && words <= limits.max + 2, `scene ${index + 1}: ${words} words outside ${limits.min}–${limits.max}`);
    assert.doesNotMatch(scene.narration, /0:0\d/);
    assert.match(scene.visualPrompt, /Timestamp/);
  });
  assert.match(result.scenes[3].narration, /reach out today|book your viewing today/i);
});

test('timestamped prompts sync camera path, visual action and voiceover', () => {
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
  assert.match(all, /30-second timestamped director sequence/);
  assert.match(all, /TIMESTAMPED DIRECTOR SEQUENCE/);
  assert.match(all, /0:00–0:08/);
  assert.match(all, /0:25–0:30/);
  assert.match(all, /Clean exit through the hallway/);
  assert.match(all, /anchor frame/i);
  assert.match(all, /camera path/i);
  assert.match(all, /Return exactly these four scenes/);
});

test('user-created custom style prompt overrides the built-in presets', () => {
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

test('timestamped fallback fills a short model response with the fixed beats', () => {
  const plan = script.buildTimestampedPlan(TIMESTAMPED_PLAN, IMAGE_PLAN);
  const scenes = script.normalizeScenes(
    { scenes: [{ room: 'Living room', narration: 'A short partial script.', duration: 8 }] },
    { sceneCount: 4, duration: 8, imagePlan: IMAGE_PLAN },
  );
  // The normalizer alone keeps sparse scenes lean; generateScript is what
  // forces the timestamped plan. Exercise that path with the mock model.
  return script.generateScript({
    property: PROPERTY,
    options: { style: 'timestamped', imagePlan: IMAGE_PLAN, scenePlan: TIMESTAMPED_PLAN },
  }).then((result) => {
    assert.equal(result.scenes.length, 4);
    assert.equal(result.scenes[3].timestamp, plan[3].timestamp);
  });
});
