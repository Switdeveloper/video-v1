'use strict';

// Small, dependency-free WAV helper used to align narration with the physical
// walkthrough. Narration arrives as 16-bit PCM WAV from ElevenLabs, the browser
// recorder and the upload converter, so padding is just zero samples around the
// existing speech. If a WAV cannot be parsed we return null and the caller keeps
// the original audio.

function parseWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') return null;

  let fmt = null;
  let data = null;
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    const available = Math.min(size, buffer.length - body);

    if (id === 'fmt ' && available >= 16) {
      fmt = {
        audioFormat: buffer.readUInt16LE(body),
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        byteRate: buffer.readUInt32LE(body + 8),
        blockAlign: buffer.readUInt16LE(body + 12),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      data = buffer.subarray(body, body + available);
      break;
    }

    // Chunks are word-aligned: skip the pad byte after an odd-sized body.
    offset = body + size + (size % 2);
  }

  if (!fmt || !data || !fmt.sampleRate || !fmt.channels) return null;
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) return null;
  const blockAlign = fmt.blockAlign || fmt.channels * 2;
  if (!blockAlign) return null;

  return {
    ...fmt,
    blockAlign,
    data,
    duration: data.length / (fmt.sampleRate * blockAlign),
  };
}

function encodeWav({ data, sampleRate, channels }) {
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * channels * 2, 28);
  header.writeUInt16LE(channels * 2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

const round = (value) => Math.round(value * 10) / 10;

// Pad a narration WAV with silence so the presenter can walk into the room
// before speaking and settle after the last word. The returned duration is the
// exact clip length the provider should render.
function padNarration(buffer, { leadSeconds = 0, tailSeconds = 0, preferredSeconds = 0, maxSeconds = 30, integerSeconds = false } = {}) {
  const parsed = parseWav(buffer);
  if (!parsed) return null;

  const { sampleRate, channels, blockAlign } = parsed;
  const audioFrames = Math.floor(parsed.data.length / blockAlign);
  const audioSeconds = audioFrames / sampleRate;
  if (!audioFrames || !sampleRate) return null;

  const lead = Math.max(0, Number(leadSeconds) || 0);
  const tail = Math.max(0, Number(tailSeconds) || 0);
  const preferred = Math.max(0, Number(preferredSeconds) || 0);
  const max = Math.max(4, Number(maxSeconds) || 30);

  // Never cut the spoken narration to make room for movement. If the requested
  // clip is longer than the narration, the remainder becomes extra tail.
  let targetSeconds = Math.max(preferred, audioSeconds + lead + tail, 4);
  // Provider clip durations are whole seconds. Ceil the padded target so the
  // audio and the requested provider duration always match an integer.
  if (integerSeconds) targetSeconds = Math.ceil(Math.round(targetSeconds * 100) / 100);
  targetSeconds = Math.min(max, targetSeconds);
  const targetFrames = Math.max(1, Math.round(targetSeconds * sampleRate));

  let leadFrames = Math.min(Math.round(lead * sampleRate), Math.max(0, targetFrames - audioFrames));
  let copyFrames = Math.min(audioFrames, targetFrames - leadFrames);
  const tailFrames = Math.max(0, targetFrames - leadFrames - copyFrames);

  const output = Buffer.alloc(targetFrames * blockAlign);
  parsed.data.copy(output, leadFrames * blockAlign, 0, copyFrames * blockAlign);

  return {
    buffer: encodeWav({ data: output, sampleRate, channels }),
    duration: round(targetFrames / sampleRate),
    speechSeconds: round(copyFrames / sampleRate),
    leadSeconds: round(leadFrames / sampleRate),
    tailSeconds: round(tailFrames / sampleRate),
    sourceSeconds: round(audioSeconds),
    trimmed: copyFrames < audioFrames,
  };
}

module.exports = {
  parseWav,
  padNarration,
};
