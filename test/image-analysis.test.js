'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'vitour-image-analysis-'));
process.env.DATA_DIR = DATA_DIR;
process.env.APP_SECRET = 'vitour-test-app-secret-0123456789abcdef';

let imageAnalysis;
let openrouter;

before(() => {
  openrouter = require('../server/openrouter');
  imageAnalysis = require('../server/imageAnalysis');
});

after(() => {
  fs.rmSync(DATA_DIR, { recursive: true, force: true });
});

test('saved custom categories are cleaned, deduplicated and accepted as labels', () => {
  assert.deepEqual(
    imageAnalysis.normaliseCustomCategories(['Gym', ' gym ', 'Interior', '__custom__', 'Laundry room', 'Laundry room']),
    ['Gym', 'Laundry room']
  );
  assert.equal(imageAnalysis.normaliseCategory('Gym', ['Gym']), 'Gym');
  assert.equal(imageAnalysis.normaliseCategory('gym', ['Gym']), 'Gym');
  assert.equal(imageAnalysis.normaliseCategory('home gym', ['Gym']), 'Gym');
  assert.equal(imageAnalysis.normaliseCategory('kitchen', ['Gym']), 'Kitchen');
});

test('fallback analysis uses a saved custom category from the filename', async () => {
  openrouter.isConfigured = () => false;
  const result = await imageAnalysis.analyzeImages({
    images: [
      { name: 'gym-1.jpg', image: 'data:image/jpeg;base64,AA' },
      { name: 'kitchen.jpg', image: 'data:image/jpeg;base64,AA' },
    ],
    customCategories: ['Gym'],
  });
  assert.equal(result.mock, true);
  assert.equal(result.images[0].category, 'Gym');
  assert.equal(result.images[1].category, 'Kitchen');
});

test('vision analysis prompt includes saved custom categories and preserves them in results', async () => {
  let captured = [];
  openrouter.isConfigured = () => true;
  openrouter.chat = async ({ messages }) => {
    captured = messages;
    return {
      content: JSON.stringify([{ index: 0, category: 'Gym', confidence: 'high', reason: 'fitness equipment visible' }]),
      model: 'stub-vision',
    };
  };

  const result = await imageAnalysis.analyzeImages({
    images: [{ name: 'photo-1.jpg', image: 'data:image/jpeg;base64,AA' }],
    customCategories: ['Gym', 'Laundry room'],
  });

  assert.equal(result.model, 'stub-vision');
  assert.equal(result.images[0].category, 'Gym');
  const system = captured.find((message) => message.role === 'system').content;
  assert.match(system, /Gym/);
  assert.match(system, /Laundry room/);
  const user = captured.find((message) => message.role === 'user').content;
  const promptText = Array.isArray(user) ? user.map((part) => part.text || '').join('\n') : String(user);
  assert.match(promptText, /Saved custom categories from the user: Gym, Laundry room/);
});
