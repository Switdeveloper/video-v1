'use strict';

const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

let plan;

before(async () => {
  // Load the browser ESM helper source through Node's dynamic import so the
  // test suite exercises the exact module the studio imports.
  const source = fs.readFileSync(path.join(__dirname, '..', 'public', 'js', 'anchor-plan.js'), 'utf8');
  plan = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
});

test('subclipPairsForPhotos creates mutually exclusive pairs and hold clips without overlap', () => {
  assert.deepEqual(plan.subclipPairsForPhotos([]), [[null, null]]);
  assert.deepEqual(plan.subclipPairsForPhotos([0]), [[0, 0]]);
  assert.deepEqual(plan.subclipPairsForPhotos([0, 1]), [[0, 1]]);
  assert.deepEqual(plan.subclipPairsForPhotos([0, 1, 2]), [[0, 1], [2, 2]]);
  assert.deepEqual(plan.subclipPairsForPhotos([0, 1, 2, 3]), [[0, 1], [2, 3]]);
  assert.deepEqual(plan.subclipPairsForPhotos([0, 1, 2, 3, 4]), [[0, 1], [2, 3], [4, 4]]);
  assert.deepEqual(
    plan.subclipPairsForPhotos([3, '3', -1, 'x', null, 1, 2]),
    [[3, 1], [2, 2]],
    'invalid values are ignored, duplicates removed and original order kept',
  );

  for (let count = 0; count <= 10; count++) {
    const source = Array.from({ length: count }, (_, index) => index);
    const pairs = plan.subclipPairsForPhotos(source);
    assert.equal(plan.anchorPairsAreMutuallyExclusive(pairs), true, `pairs for ${count} images are exclusive`);
    const used = pairs.flatMap((pair) => [...new Set(pair.filter((index) => index != null))]);
    assert.equal(used.length, new Set(used).size, 'no image appears in two pairs');
    assert.deepEqual([...used].sort((a, b) => a - b), source, 'every assigned image is used exactly once');
    if (count) assert.equal(pairs.length, Math.ceil(count / 2));
  }
});

test('orderedScenePhotoGroups assigns sequential non-overlapping scene image arrays', () => {
  const all = Array.from({ length: 26 }, (_, index) => index);
  const groups = plan.orderedScenePhotoGroups(all, 12, { imagesPerScene: 2, autoCount: true });
  assert.equal(groups.length, 12);
  assert.deepEqual(groups.map((group) => group.length), [2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 3, 3]);

  // Scene 1 owns images 0 and 1, Scene 2 owns 2 and 3, etc. No image is
  // assigned twice and every scene array is contiguous in walkthrough order.
  assert.deepEqual(groups[0], [0, 1]);
  assert.deepEqual(groups[1], [2, 3]);
  assert.deepEqual(groups[9], [18, 19]);
  assert.deepEqual(groups[10], [20, 21, 22]);
  assert.deepEqual(groups[11], [23, 24, 25]);
  assert.deepEqual(groups.flat(), all, 'every property image is allocated exactly once in order');

  const allPairs = groups.flatMap((group) => {
    const pairs = plan.subclipPairsForPhotos(group);
    for (const [start, end] of pairs) {
      assert.ok(group.includes(start) && group.includes(end), 'a pair never crosses its scene image array');
    }
    return pairs;
  });
  assert.equal(plan.anchorPairsAreMutuallyExclusive(allPairs), true, 'pairs stay mutually exclusive across the whole tour');
  assert.deepEqual(allPairs.slice(0, 4), [[0, 1], [2, 3], [4, 5], [6, 7]]);
  assert.deepEqual(allPairs.slice(-2), [[23, 24], [25, 25]]);
  assert.deepEqual(allPairs[allPairs.length - 1], [25, 25], 'an odd leftover image becomes a one-image hold pair');

  // imagesPerScene chunking with a final partial scene.
  const chunks = plan.orderedScenePhotoGroups(Array.from({ length: 10 }, (_, i) => i), 4, {
    imagesPerScene: 3,
    autoCount: true,
  });
  assert.deepEqual(chunks.map((group) => group.length), [3, 3, 3, 1]);
  assert.deepEqual(chunks.map((group) => group[0]), [0, 3, 6, 9]);

  // Explicit scene count balances contiguous slices and still fills from the front.
  assert.deepEqual(
    plan.orderedScenePhotoGroups([0, 1, 2, 3, 4, 5], 3, { autoCount: false }).map((g) => g.length),
    [2, 2, 2],
  );
  assert.deepEqual(
    plan.orderedScenePhotoGroups([0, 1, 2, 3, 4], 2, { autoCount: false }).map((g) => g.length),
    [2, 3],
  );
  assert.deepEqual(
    plan.orderedScenePhotoGroups([0, 1], 6, { autoCount: false }).map((g) => g.length),
    [1, 1, 0, 0, 0, 0],
    'more scenes than images leaves empty scenes at the end, never before Scene 1',
  );
  assert.deepEqual(
    plan.orderedScenePhotoGroups([], 6, { autoCount: false }).map((g) => g.length),
    [0, 0, 0, 0, 0, 0],
  );

  // Custom ordered arrays (category + image order) are preserved verbatim.
  const custom = plan.orderedScenePhotoGroups([4, 2, 9, 1, 7], 3, { autoCount: false });
  assert.deepEqual(custom, [[4], [2, 9], [1, 7]]);
});
