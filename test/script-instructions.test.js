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
