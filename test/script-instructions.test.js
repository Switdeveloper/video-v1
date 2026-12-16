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
    const match = user.match(/Create a (\d+)-scene/);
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
