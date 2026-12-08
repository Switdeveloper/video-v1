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

test('ships a default plus at least two instruction presets', () => {
  const presets = script.INSTRUCTION_PRESETS;
  assert.ok(presets.default, 'default preset exists');
  assert.ok(Object.keys(presets).length >= 3, 'there are at least three presets');
  for (const preset of Object.values(presets)) {
    assert.equal(typeof preset.label, 'string');
    assert.equal(typeof preset.direction, 'string');
  }
});

test('injects the chosen instruction preset and custom rules into the prompt', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    agent: { name: 'Ava' },
    options: {
      instructionPreset: 'documentary',
      instructionCustom: 'Always mention the north-facing light.',
      imagePlan: IMAGE_PLAN,
      sceneCount: 3,
      duration: 8,
    },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, /INSTRUCTION — DOCUMENTARY OPERATOR/);
  assert.match(user, /Always mention the north-facing light\./);
  assert.match(user, /REFERENCE LOCK/);
  assert.match(user, /camera operator physically moving/i);
});

test('unknown instruction values fall back to the default preset', () => {
  const messages = script.buildMessages({
    property: PROPERTY,
    agent: {},
    options: { instructionPreset: 'not-real', imagePlan: IMAGE_PLAN, sceneCount: 2, duration: 8 },
  });
  const user = messages.find((m) => m.role === 'user').content;
  assert.match(user, new RegExp(`INSTRUCTION — ${script.INSTRUCTION_PRESETS.default.label.toUpperCase()}`));
});

test('reference lock names every approved image and forbids invention', () => {
  const [scene] = script.enforceReferenceLock(
    [{ visualPrompt: 'Slow pan across the room.', room: 'Kitchen' }],
    {
      scenePlan: [{ room: 'Kitchen', labels: ['Kitchen', 'Dining room'], photoIndexes: [2] }],
      imagePlan: IMAGE_PLAN,
    },
  );
  assert.match(scene.visualPrompt, /Kitchen/);
  assert.match(scene.visualPrompt, /Dining room/);
  assert.match(scene.visualPrompt, /Do not invent/);
  assert.match(scene.visualPrompt, /camera operator/i);
});

test('local fallback scenes stay anchored to their room and avoid staging', () => {
  const scenes = script.mockScenes(PROPERTY, { sceneCount: 3, duration: 8, imagePlan: IMAGE_PLAN });
  for (const [index, scene] of scenes.entries()) {
    assert.match(scene.visualPrompt, /camera operator/i);
    assert.match(scene.visualPrompt, /no virtual staging/i);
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
