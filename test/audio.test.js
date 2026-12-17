'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');

const audio = require('../server/audio');

// Build a minimal 16-bit PCM WAV with `seconds` of a quiet tone so the padding
// helper can be tested without any provider or uploaded file.
function wav(seconds, { sampleRate = 24000, channels = 1 } = {}) {
  const frames = Math.round(seconds * sampleRate);
  const blockAlign = channels * 2;
  const data = Buffer.alloc(frames * blockAlign);
  for (let i = 0; i < frames; i += 1) {
    const sample = Math.round(Math.sin((i / sampleRate) * 2 * Math.PI * 220) * 1200);
    for (let c = 0; c < channels; c += 1) data.writeInt16LE(sample, i * blockAlign + c * 2);
  }

  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

test('padNarration adds a silent walk-in and tail around the speech', () => {
  const input = wav(6);
  const result = audio.padNarration(input, { leadSeconds: 1, tailSeconds: 0.6 });

  assert.ok(result);
  assert.equal(result.duration, 7.6);
  assert.equal(result.sourceSeconds, 6);
  assert.equal(result.speechSeconds, 6);
  assert.equal(result.leadSeconds, 1);
  assert.equal(result.tailSeconds, 0.6);
  assert.equal(result.trimmed, false);

  const parsed = audio.parseWav(result.buffer);
  assert.equal(Math.round(parsed.duration * 10) / 10, 7.6);

  // The walk-in is silent, the original speech starts after it.
  const blockAlign = parsed.blockAlign;
  const leadFrames = Math.round(1 * parsed.sampleRate);
  const before = parsed.data.subarray(0, leadFrames * blockAlign);
  assert.ok(before.every((byte) => byte === 0), 'walk-in is silent');
  const speechStart = parsed.data.subarray(leadFrames * blockAlign, (leadFrames + 20) * blockAlign);
  assert.ok(speechStart.some((byte) => byte !== 0), 'speech follows the walk-in');
});

test('padNarration stretches to the requested clip length with extra tail', () => {
  const result = audio.padNarration(wav(5), { leadSeconds: 1, tailSeconds: 0.5, preferredSeconds: 9 });

  assert.ok(result);
  assert.equal(result.duration, 9);
  assert.equal(result.speechSeconds, 5);
  assert.equal(result.leadSeconds, 1);
  assert.equal(result.tailSeconds, 3);
});

test('padNarration never exceeds the provider clip window', () => {
  const result = audio.padNarration(wav(13), { leadSeconds: 1, tailSeconds: 1, maxSeconds: 12 });

  assert.ok(result);
  assert.equal(result.duration, 12);
  assert.equal(result.trimmed, true);
  assert.equal(result.speechSeconds, 12);
  assert.equal(result.leadSeconds, 0);
  assert.equal(result.tailSeconds, 0);
});

test('padNarration can round the padded clip to a whole second', () => {
  const result = audio.padNarration(wav(6), {
    leadSeconds: 1,
    tailSeconds: 0.6,
    integerSeconds: true,
  });
  assert.ok(result);
  assert.equal(result.duration, 8, 'clip length is rounded up to a whole second');
  assert.equal(result.speechSeconds, 6);
  assert.equal(result.leadSeconds, 1);
  assert.equal(result.tailSeconds, 1);
  assert.equal(Math.round(audio.parseWav(result.buffer).duration), 8);

  const preferred = audio.padNarration(wav(5), {
    leadSeconds: 1,
    tailSeconds: 0.5,
    preferredSeconds: 8,
    integerSeconds: true,
  });
  assert.ok(preferred);
  assert.equal(preferred.duration, 8);
});

test('padNarration preserves stereo audio and rejects non-WAV input', () => {
  const result = audio.padNarration(wav(4, { channels: 2 }), { leadSeconds: 0.5 });
  assert.ok(result);
  assert.equal(result.duration, 4.5);
  assert.equal(audio.parseWav(result.buffer).channels, 2);

  assert.equal(audio.padNarration(Buffer.from('not a wav file at all')), null);
  assert.equal(audio.padNarration(Buffer.alloc(0)), null);
});

test('padNarration caps sub-clip padding and speech at maxSeconds', () => {
  const fit = audio.padNarration(wav(5), {
    leadSeconds: 1,
    tailSeconds: 1,
    preferredSeconds: 8,
    maxSeconds: 8,
    integerSeconds: true,
  });
  assert.ok(fit);
  assert.equal(fit.duration, 8, 'sub-clip stays locked at the 8s ceiling');
  assert.equal(fit.speechSeconds, 5);
  assert.equal(fit.leadSeconds, 1);
  assert.equal(fit.tailSeconds, 2, 'spare time becomes tail inside maxSeconds');
  assert.equal(fit.trimmed, false);

  const exact = audio.padNarration(wav(6), {
    leadSeconds: 1,
    tailSeconds: 1,
    maxSeconds: 8,
    integerSeconds: true,
  });
  assert.ok(exact);
  assert.equal(exact.duration, 8);
  assert.equal(exact.speechSeconds, 6);
  assert.equal(exact.leadSeconds, 1);
  assert.equal(exact.tailSeconds, 1);

  const over = audio.padNarration(wav(8.4), {
    leadSeconds: 1,
    tailSeconds: 1,
    maxSeconds: 8,
    integerSeconds: true,
  });
  assert.ok(over);
  assert.equal(over.duration, 8, 'a sub-clip never exceeds 8 seconds');
  assert.equal(over.trimmed, true);
  assert.equal(over.speechSeconds, 8);
  assert.equal(over.leadSeconds, 0);
  assert.equal(over.tailSeconds, 0);
});
