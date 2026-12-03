/* Voice capture: records PCM and encodes a WAV file (the format Seedance accepts). */

const TARGET_RATE = 24000;

// getUserMedia is a "powerful feature": browsers only expose it on secure
// origins (HTTPS or localhost). Plain-HTTP origins such as a public LAN IP
// cannot record, even when the browser supports the Web Audio API.
export function microphoneStatus() {
  const insecure = typeof window !== 'undefined' && window.isSecureContext === false;
  if (insecure) {
    return {
      available: false,
      reason: 'insecure-context',
      message:
        'Microphone recording requires HTTPS or localhost. This page is open over plain HTTP, so the browser blocks microphone access. Upload an audio file, or open VITOUR through an HTTPS URL or an SSH tunnel to 127.0.0.1.',
    };
  }
  if (!navigator.mediaDevices?.getUserMedia) {
    return {
      available: false,
      reason: 'unsupported',
      message:
        'This browser does not expose microphone capture. Use a recent Chrome, Edge, Firefox or Safari, or upload an audio file instead.',
    };
  }
  return { available: true, reason: 'ok', message: '' };
}

export function encodeWav(samples, sampleRate) {
  const length = samples.length;
  const buffer = new ArrayBuffer(44 + length * 2);
  const view = new DataView(buffer);

  const writeString = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeString(0, 'RIFF');
  view.setUint32(4, 36 + length * 2, true);
  writeString(8, 'WAVE');
  writeString(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // byte rate
  view.setUint16(32, 2, true); // block align
  view.setUint16(34, 16, true); // bits per sample
  writeString(36, 'data');
  view.setUint32(40, length * 2, true);

  let offset = 44;
  for (let i = 0; i < length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    view.setInt16(offset, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
    offset += 2;
  }
  return new Blob([view], { type: 'audio/wav' });
}

function flatten(chunks) {
  const total = chunks.reduce((sum, chunk) => sum + chunk.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return merged;
}

function downmix(buffer) {
  if (buffer.numberOfChannels === 1) return buffer.getChannelData(0);
  const left = buffer.getChannelData(0);
  const right = buffer.getChannelData(1);
  const out = new Float32Array(left.length);
  for (let i = 0; i < left.length; i += 1) out[i] = (left[i] + right[i]) / 2;
  return out;
}

export class VoiceRecorder {
  constructor({ onLevel } = {}) {
    this.onLevel = onLevel;
    this.stream = null;
    this.ctx = null;
    this.source = null;
    this.processor = null;
    this.chunks = [];
    this.levels = [];
    this.recording = false;
    this.startedAt = 0;
  }

  get supported() {
    return microphoneStatus().available;
  }

  async start() {
    if (this.recording) return;
    const mic = microphoneStatus();
    if (!mic.available) throw new Error(mic.message);

    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AudioCtx();
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.sampleRate = this.ctx.sampleRate;

    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.processor = this.ctx.createScriptProcessor(4096, 1, 1);
    this.chunks = [];
    this.levels = [];
    this.recording = true;
    this.startedAt = performance.now();

    this.processor.onaudioprocess = (event) => {
      if (!this.recording) return;
      const data = event.inputBuffer.getChannelData(0);
      this.chunks.push(new Float32Array(data));
      let sum = 0;
      for (let i = 0; i < data.length; i += 1) sum += data[i] * data[i];
      const rms = Math.sqrt(sum / data.length);
      this.levels.push(rms);
      if (this.levels.length > 90) this.levels.shift();
      this.onLevel?.(rms, this.levels.slice());
    };

    this.source.connect(this.processor);
    this.processor.connect(this.ctx.destination);
  }

  elapsed() {
    return this.recording ? (performance.now() - this.startedAt) / 1000 : 0;
  }

  async stop() {
    if (!this.recording) return null;
    const duration = (performance.now() - this.startedAt) / 1000;
    this.recording = false;

    try {
      this.processor?.disconnect();
      this.source?.disconnect();
    } catch {
      /* noop */
    }
    this.stream?.getTracks().forEach((track) => track.stop());
    try {
      await this.ctx?.close();
    } catch {
      /* noop */
    }

    const samples = flatten(this.chunks);
    this.chunks = [];
    this.stream = null;
    this.ctx = null;

    if (!samples.length) throw new Error('Nothing was recorded — check your microphone permission.');
    const blob = encodeWav(samples, this.sampleRate || TARGET_RATE);
    return { blob, duration, sampleRate: this.sampleRate || TARGET_RATE };
  }

  cancel() {
    this.recording = false;
    try {
      this.processor?.disconnect();
      this.source?.disconnect();
    } catch {
      /* noop */
    }
    this.stream?.getTracks().forEach((track) => track.stop());
    this.ctx?.close?.();
    this.chunks = [];
    this.stream = null;
    this.ctx = null;
  }
}

export async function audioFileToWav(file, maxSeconds = 30) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) throw new Error('Audio decoding is not supported in this browser.');

  const arrayBuffer = await file.arrayBuffer();
  const ctx = new AudioCtx();
  let decoded;
  try {
    decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
  } catch {
    throw new Error('Could not decode that audio file. Try WAV, MP3, M4A or WebM.');
  } finally {
    try {
      await ctx.close();
    } catch {
      /* noop */
    }
  }

  const duration = Math.min(decoded.duration, maxSeconds);
  const frames = Math.max(1, Math.ceil(duration * TARGET_RATE));
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  if (!Offline) throw new Error('Audio processing is not supported in this browser.');
  const offline = new Offline(1, frames, TARGET_RATE);
  const source = offline.createBufferSource();
  source.buffer = decoded;
  source.connect(offline.destination);
  source.start(0);
  const rendered = await offline.startRendering();
  const samples = downmix(rendered);

  return {
    blob: encodeWav(samples, TARGET_RATE),
    duration: rendered.duration,
    sampleRate: TARGET_RATE,
    truncated: decoded.duration > maxSeconds,
  };
}

export async function audioDuration(blob) {
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return 0;
  const ctx = new AudioCtx();
  try {
    const decoded = await ctx.decodeAudioData(await blob.arrayBuffer());
    return decoded.duration;
  } catch {
    return 0;
  } finally {
    ctx.close?.();
  }
}
