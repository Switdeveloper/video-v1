// Shared anchor-pair sequencing helpers. Pure functions so the studio and the
// test suite use the exact same rules.
//
// Each scene owns a contiguous slice of the ordered image list. Inside that
// slice, anchor pairs are mutually exclusive: [a, b], [c, d], ... A leftover
// single image becomes a one-image hold pair [e, e]. No image is ever used by
// two pairs, and a pair never reaches outside its own scene's image array.

export function uniquePhotoIndexes(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    if (raw == null || raw === '') continue;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || seen.has(n)) continue;
    seen.add(n);
    out.push(n);
  }
  return out;
}

export function subclipPairsForPhotos(list) {
  const unique = uniquePhotoIndexes(list);
  if (!unique.length) return [[null, null]];
  const pairs = [];
  for (let i = 0; i < unique.length; i += 2) {
    const start = unique[i];
    const end = i + 1 < unique.length ? unique[i + 1] : start;
    pairs.push([start, end]);
  }
  return pairs;
}

export function anchorPairsAreMutuallyExclusive(pairs = []) {
  const used = new Set();
  for (const pair of Array.isArray(pairs) ? pairs : []) {
    const anchors = uniquePhotoIndexes(Array.isArray(pair) ? pair : []);
    for (const index of anchors) {
      if (used.has(index)) return false;
      used.add(index);
    }
  }
  return true;
}

// Split the ordered image list into contiguous, non-overlapping scene groups.
// Every image is assigned to exactly one scene, in order, so each scene's
// anchor pairs stay strictly inside its own array.
export function orderedScenePhotoGroups(orderedIndexes, sceneCount, options = {}) {
  const ordered = uniquePhotoIndexes(orderedIndexes);
  const total = Math.min(12, Math.max(1, Math.round(Number(sceneCount) || 1)));
  const rawPer = options.imagesPerScene;
  const perScene = rawPer != null && rawPer !== '' && Number.isFinite(Number(rawPer)) && Number(rawPer) > 0
    ? Math.min(20, Math.max(1, Math.round(Number(rawPer))))
    : null;
  const n = ordered.length;
  const sizes = new Array(total).fill(0);

  if (n > 0 && options.autoCount && perScene) {
    const natural = Math.ceil(n / perScene);
    if (total >= natural) {
      // Scene count is derived from imagesPerScene: fill each scene up to
      // that size and leave the remainder in the final scene.
      for (let i = 0; i < total; i++) {
        sizes[i] = Math.max(0, Math.min(perScene, n - perScene * i));
      }
    } else {
      // The 12-scene cap forces fewer scenes than imagesPerScene implies:
      // spread the extra images evenly over the last scenes so earlier
      // scenes stay at imagesPerScene and order stays contiguous.
      const extra = n - perScene * total;
      const each = Math.floor(extra / total);
      const rem = extra % total;
      for (let i = 0; i < total; i++) {
        sizes[i] = perScene + each + (i >= total - rem ? 1 : 0);
      }
    }
  } else if (n > 0) {
    if (n >= total) {
      const base = Math.floor(n / total);
      const rem = n % total;
      for (let i = 0; i < total; i++) {
        sizes[i] = base + (i >= total - rem ? 1 : 0);
      }
    } else {
      // More scenes than images: fill scenes from the first one so the
      // tour never opens with an empty scene.
      for (let i = 0; i < n; i++) sizes[i] = 1;
    }
  }

  let cursor = 0;
  return sizes.map((size) => {
    const group = ordered.slice(cursor, cursor + size);
    cursor += size;
    return group;
  });
}
