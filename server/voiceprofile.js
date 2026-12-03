'use strict';

// Local voice-match analyser.
//
// This module does not try to guess an accent label from nothing. Instead it
// measures the delivery cues that make a cloned voice sound like the actual
// presenter instead of a generic AI narrator: median pitch, pitch movement,
// syllable rate, pause ratio, brightness and dynamics. Those measurements are
// used to tune ElevenLabs voice settings, and they can be compared against the
// generated clone to show an objective acoustic match score.
//
// A true accent/dialect label needs an audio-language model; server/accent.js
// handles that optional AI listening pass.

const ANALYSIS_RATE = 8000;
const FRAME_SIZE = 512; // 64 ms at 8 kHz
const HOP = 256; // 32 ms
const PITCH_MIN_HZ = 70;
const PITCH_MAX_HZ = 350;
const MAX_ANALYZE_SECONDS = 120;

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function round(value, digits = 0) {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted, fraction) {
  if (!sorted.length) return 0;
  const index = clamp(Math.round((sorted.length - 1) * fraction), 0, sorted.length - 1);
  return sorted[index];
}

// ── WAV decoding ───────────────────────────────────────────────────────

function parseWav(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 44) return null;
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    return null;
  }

  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buffer.length) {
    const chunk = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(start + size, buffer.length);
    if (chunk === 'fmt ' && size >= 16) {
      fmt = {
        audioFormat: buffer.readUInt16LE(start),
        channels: buffer.readUInt16LE(start + 2),
        sampleRate: buffer.readUInt32LE(start + 4),
        blockAlign: buffer.readUInt16LE(start + 12),
        bitsPerSample: buffer.readUInt16LE(start + 14),
      };
    } else if (chunk === 'data') {
      data = buffer.subarray(start, end);
    }
    offset = start + size + (size % 2);
  }

  if (!fmt || !data || !fmt.channels || !fmt.sampleRate) return null;
  if (![1, 3].includes(fmt.audioFormat)) return null;
  if (![8, 16, 24, 32].includes(fmt.bitsPerSample)) return null;
  if (fmt.audioFormat === 3 && fmt.bitsPerSample !== 32) return null;

  const bytesPerSample = fmt.bitsPerSample / 8;
  const frameBytes = bytesPerSample * fmt.channels;
  const frames = Math.floor(data.length / frameBytes);
  if (!frames) return null;

  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < fmt.channels; channel += 1) {
      const at = frame * frameBytes + channel * bytesPerSample;
      let value = 0;
      if (fmt.audioFormat === 3) {
        value = data.readFloatLE(at);
      } else if (fmt.bitsPerSample === 8) {
        value = (data[at] - 128) / 128;
      } else if (fmt.bitsPerSample === 16) {
        value = data.readInt16LE(at) / 32768;
      } else if (fmt.bitsPerSample === 24) {
        value = data.readIntLE(at, 3) / 8388608;
      } else {
        value = data.readInt32LE(at) / 2147483648;
      }
      sum += Number.isFinite(value) ? value : 0;
    }
    samples[frame] = clamp(sum / fmt.channels, -1, 1);
  }

  return { sampleRate: fmt.sampleRate, channels: fmt.channels, samples };
}

function encodePcm16Wav(samples, sampleRate = 24000) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i += 1) {
    data.writeInt16LE(Math.round(clamp(samples[i], -1, 1) * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

// Leading/trailing room silence is not delivery. Trimming it keeps pause ratio
// and syllable rate focused on the presenter's actual speech, which otherwise
// makes short recordings look slow and under-matched.
function trimSilence(samples, sampleRate) {
  const block = Math.max(1, Math.round(sampleRate * 0.02));
  const count = Math.floor(samples.length / block);
  if (count < 3) return samples;

  const levels = new Float64Array(count);
  let peak = 0;
  for (let b = 0; b < count; b += 1) {
    let sum = 0;
    for (let i = 0; i < block; i += 1) {
      const value = samples[b * block + i] || 0;
      sum += value * value;
    }
    const rms = Math.sqrt(sum / block);
    levels[b] = rms;
    if (rms > peak) peak = rms;
  }
  if (peak < 0.004) return samples;

  const threshold = Math.max(0.002, peak * 0.04);
  let first = 0;
  while (first < count && levels[first] < threshold) first += 1;
  let last = count - 1;
  while (last > first && levels[last] < threshold) last -= 1;
  if (first === 0 && last === count - 1) return samples;

  const padding = Math.round(sampleRate * 0.12);
  const start = Math.max(0, first * block - padding);
  const end = Math.min(samples.length, (last + 1) * block + padding);
  return end - start >= sampleRate * 0.4 ? samples.subarray(start, end) : samples;
}

function flattenToMono(wav) {
  const { samples, sampleRate } = wav;
  const seconds = Math.min(MAX_ANALYZE_SECONDS, samples.length / sampleRate);
  const maxSamples = Math.floor(seconds * sampleRate);
  const trimmed = samples.length > maxSamples ? samples.subarray(0, maxSamples) : samples;
  if (sampleRate === ANALYSIS_RATE) return trimmed;
  const length = Math.max(1, Math.floor(trimmed.length / (sampleRate / ANALYSIS_RATE)));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) {
    const position = i * (sampleRate / ANALYSIS_RATE);
    const base = Math.floor(position);
    const frac = position - base;
    const a = trimmed[base] || 0;
    const b = trimmed[Math.min(base + 1, trimmed.length - 1)] || 0;
    out[i] = a + (b - a) * frac;
  }
  return out;
}

// Return a short mono WAV that an audio model can listen to cheaply.
function trimWavForAi(buffer, seconds = 25) {
  const wav = parseWav(buffer);
  if (!wav) return null;
  const count = Math.max(1, Math.floor(Math.min(seconds, wav.samples.length / wav.sampleRate) * wav.sampleRate));
  return encodePcm16Wav(wav.samples.subarray(0, count), wav.sampleRate);
}

// ── Pitch detection ────────────────────────────────────────────────────

function estimatePitch(frame, sampleRate) {
  let mean = 0;
  for (let i = 0; i < frame.length; i += 1) mean += frame[i];
  mean /= frame.length;

  const minLag = Math.max(2, Math.floor(sampleRate / PITCH_MAX_HZ));
  const maxLag = Math.min(frame.length - 2, Math.ceil(sampleRate / PITCH_MIN_HZ));
  if (maxLag <= minLag) return 0;

  // YIN difference function. It is far less prone to locking onto a strong
  // second harmonic than raw autocorrelation, which matters for deep voices.
  const difference = new Float64Array(maxLag + 1);
  for (let lag = 1; lag <= maxLag; lag += 1) {
    let sum = 0;
    const count = frame.length - lag;
    for (let i = 0; i < count; i += 1) {
      const delta = frame[i] - mean - (frame[i + lag] - mean);
      sum += delta * delta;
    }
    difference[lag] = sum;
  }

  const normalised = new Float64Array(maxLag + 1);
  let running = 0;
  for (let lag = 1; lag <= maxLag; lag += 1) {
    running += difference[lag];
    normalised[lag] = running > 0 ? (difference[lag] * lag) / running : 1;
  }

  let bestLag = -1;
  for (let lag = minLag; lag < maxLag; lag += 1) {
    if (normalised[lag] < 0.18 && normalised[lag] <= normalised[lag - 1] && normalised[lag] <= normalised[lag + 1]) {
      bestLag = lag;
      break;
    }
  }
  if (bestLag < 0) {
    let best = Infinity;
    for (let lag = minLag; lag <= maxLag; lag += 1) {
      if (normalised[lag] < best) {
        best = normalised[lag];
        bestLag = lag;
      }
    }
    if (best > 0.45) return 0;
  } else if (normalised[bestLag] > 0.45) {
    return 0;
  }

  let refined = bestLag;
  if (bestLag > minLag && bestLag < maxLag) {
    const left = normalised[bestLag - 1];
    const center = normalised[bestLag];
    const right = normalised[bestLag + 1];
    const denominator = 2 * (2 * center - left - right);
    if (Math.abs(denominator) > 1e-9) refined = bestLag + (left - right) / denominator;
  }

  const hz = sampleRate / refined;
  return hz >= PITCH_MIN_HZ && hz <= PITCH_MAX_HZ ? hz : 0;
}

// ── Analysis ───────────────────────────────────────────────────────────

function analyseSamples(samples, sampleRate) {
  const frameCount = Math.max(1, Math.floor((samples.length - FRAME_SIZE) / HOP) + 1);
  const rms = new Float64Array(frameCount);
  const zcr = new Float64Array(frameCount);

  for (let f = 0; f < frameCount; f += 1) {
    const start = f * HOP;
    let energy = 0;
    let crossings = 0;
    let previous = samples[start] || 0;
    for (let i = 0; i < FRAME_SIZE; i += 1) {
      const value = samples[start + i] || 0;
      energy += value * value;
      if ((value >= 0) !== (previous >= 0)) crossings += 1;
      previous = value;
    }
    rms[f] = Math.sqrt(energy / FRAME_SIZE);
    zcr[f] = crossings / FRAME_SIZE;
  }

  const sortedRms = Array.from(rms).sort((a, b) => a - b);
  const noise = percentile(sortedRms, 0.2);
  const loud = percentile(sortedRms, 0.9);
  const threshold = Math.max(0.0035, noise + (loud - noise) * 0.16);
  // Pitch is only trusted on frames with real energy; quiet tails and breaths
  // otherwise produce octave errors that would skew the accent profile.
  const pitchFloor = Math.max(threshold, loud * 0.3);

  const pitches = [];
  const speechRms = [];
  const speechZcr = [];
  const voiced = [];
  for (let f = 0; f < frameCount; f += 1) {
    const isSpeech = rms[f] >= threshold;
    voiced.push(isSpeech);
    if (!isSpeech) continue;
    speechRms.push(rms[f]);
    speechZcr.push(zcr[f]);
    if (rms[f] < pitchFloor) continue;
    const frame = samples.subarray(f * HOP, f * HOP + FRAME_SIZE);
    const hz = estimatePitch(frame, sampleRate);
    if (hz) pitches.push({ hz, weight: rms[f] });
  }
  pitches.sort((a, b) => a.hz - b.hz);
  speechRms.sort((a, b) => a - b);
  speechZcr.sort((a, b) => a - b);

  // Reject octave/subharmonic outliers before summarising. A smoothed pitch
  // histogram finds the speaker's centre; estimates more than eight semitones
  // away are almost always detector errors, not real delivery.
  let trusted = pitches;
  if (pitches.length >= 4) {
    const bins = new Map();
    for (const pitch of pitches) {
      const bin = Math.round(12 * Math.log2(pitch.hz / 70));
      bins.set(bin, (bins.get(bin) || 0) + pitch.weight);
    }
    let bestBin = 0;
    let bestWeight = -1;
    for (const [bin] of bins) {
      const weight = (bins.get(bin - 1) || 0) + (bins.get(bin) || 0) + (bins.get(bin + 1) || 0);
      if (weight > bestWeight) {
        bestWeight = weight;
        bestBin = bin;
      }
    }
    const centre = 70 * 2 ** (bestBin / 12);
    const filtered = pitches.filter((pitch) => Math.abs(12 * Math.log2(pitch.hz / centre)) <= 8);
    if (filtered.length >= 3) trusted = filtered;
  }

  const weightedPercentile = (fraction) => {
    if (!trusted.length) return 0;
    const total = trusted.reduce((sum, pitch) => sum + pitch.weight, 0);
    let target = total * fraction;
    for (const pitch of trusted) {
      target -= pitch.weight;
      if (target <= 0) return pitch.hz;
    }
    return trusted[trusted.length - 1].hz;
  };


  const speechFrames = voiced.filter(Boolean).length;
  const speechRatio = frameCount ? speechFrames / frameCount : 0;

  // Pauses are silence runs of at least 250 ms.
  const minPauseFrames = Math.max(3, Math.round(0.25 * sampleRate / HOP));
  let silenceRun = 0;
  let pauseFrames = 0;
  for (let f = 0; f < frameCount; f += 1) {
    if (!voiced[f]) {
      silenceRun += 1;
    } else {
      if (silenceRun >= minPauseFrames) pauseFrames += silenceRun;
      silenceRun = 0;
    }
  }
  if (silenceRun >= minPauseFrames) pauseFrames += silenceRun;
  const pauseRatio = frameCount ? pauseFrames / frameCount : 0;

  // Syllable peaks in the energy envelope.
  const smooth = new Float64Array(frameCount);
  for (let f = 0; f < frameCount; f += 1) {
    const a = rms[f - 1] ?? rms[f];
    const b = rms[f];
    const c = rms[f + 1] ?? rms[f];
    smooth[f] = (a + b + c) / 3;
  }
  const minGap = Math.max(2, Math.round(0.12 * sampleRate / HOP));
  let peaks = 0;
  let lastPeak = -minGap;
  for (let f = 1; f < frameCount - 1; f += 1) {
    if (smooth[f] < threshold) continue;
    if (smooth[f] < smooth[f - 1] || smooth[f] < smooth[f + 1]) continue;
    if (f - lastPeak < minGap) continue;
    peaks += 1;
    lastPeak = f;
  }

  const duration = samples.length / sampleRate;
  const pauseSeconds = pauseRatio * duration;
  const speechSeconds = Math.max(0.4, duration - pauseSeconds);
  const syllableRate = peaks / speechSeconds;

  const medianF0 = weightedPercentile(0.5);
  const lowF0 = weightedPercentile(0.1);
  const highF0 = weightedPercentile(0.9);
  const rangeSemitones = lowF0 > 0 && highF0 > 0 ? 12 * Math.log2(highF0 / lowF0) : 0;
  const brightness = percentile(speechZcr, 0.5);
  const dynamicsDb =
    speechRms.length && percentile(speechRms, 0.1) > 0
      ? 20 * Math.log10(percentile(speechRms, 0.9) / percentile(speechRms, 0.1))
      : 0;

  return {
    duration: round(duration, 2),
    speechSeconds: round(speechSeconds, 2),
    metrics: {
      medianF0Hz: round(medianF0, 1),
      f0LowHz: round(lowF0, 1),
      f0HighHz: round(highF0, 1),
      rangeSemitones: round(rangeSemitones, 2),
      syllableRate: round(syllableRate, 2),
      speechRatio: round(speechRatio, 3),
      pauseRatio: round(pauseRatio, 3),
      brightness: round(brightness, 4),
      dynamicsDb: round(dynamicsDb, 1),
    },
  };
}

function describe(metrics) {
  const pitch =
    metrics.medianF0Hz > 0 && metrics.medianF0Hz < 100
      ? 'deep'
      : metrics.medianF0Hz < 130
        ? 'low'
        : metrics.medianF0Hz < 175
          ? 'mid-range'
          : 'bright';

  const movement =
    metrics.rangeSemitones < 3 ? 'steady' : metrics.rangeSemitones < 7 ? 'naturally varied' : 'expressive';

  const pace =
    metrics.syllableRate < 3.2 ? 'unhurried' : metrics.syllableRate < 4.8 ? 'measured' : 'brisk';

  const tone = metrics.brightness < 0.055 ? 'warm' : metrics.brightness < 0.11 ? 'balanced' : 'crisp';

  const summary = `${pitch} ${tone} voice, ${movement} pitch movement, ${pace} pace.`;

  return { pitch, movement, pace, tone, summary };
}

function recommend(metrics, duration) {
  let stability = metrics.rangeSemitones < 3 ? 0.6 : metrics.rangeSemitones < 7 ? 0.45 : 0.3;
  if (metrics.pauseRatio > 0.35) stability += 0.05;
  if (metrics.syllableRate > 5.4) stability += 0.04;
  stability = clamp(stability, 0.25, 0.7);

  const similarityBoost = duration >= 10 ? 0.9 : 0.85;

  return {
    stability: round(stability, 2),
    similarityBoost,
    style: 0,
    speakerBoost: true,
  };
}

function buildNotes(metrics, duration, recommended) {
  const notes = [];
  if (duration < 10) {
    notes.push('For accent fidelity, clone with a 30–60 second recording. Short samples lose accent detail.');
  }
  notes.push(
    `Similarity set to ${recommended.similarityBoost.toFixed(2)} and style to 0.00 so the clone follows your sample instead of inventing an acting voice.`
  );
  notes.push(
    `Stability set to ${recommended.stability.toFixed(2)} to keep your ${describe(metrics).movement} delivery.`
  );
  if (metrics.pauseRatio > 0.35) {
    notes.push('Your sample has deliberate pauses; the tuned settings keep that pacing instead of rushing lines.');
  }
  if (metrics.brightness > 0.11) {
    notes.push('Your voice is crisp/bright, so speaker boost stays on to preserve consonants.');
  }
  return notes;
}

function analyzeBuffer(buffer, options = {}) {
  const contentType = String(options.contentType || '').toLowerCase();
  const wav = parseWav(buffer);
  if (!wav) {
    return {
      supported: false,
      reason: 'format',
      analyzedAt: new Date().toISOString(),
      message:
        contentType.includes('wav') || !contentType
          ? 'This WAV could not be decoded. Record directly in the presenter form for the most accurate match.'
          : 'Accent measurements need a WAV recording. Record directly in the presenter form, or upload a WAV. Keep the original upload — the AI listening check can still use other formats.',
    };
  }

  const mono = trimSilence(flattenToMono(wav), ANALYSIS_RATE);
  if (mono.length < ANALYSIS_RATE * 1.5) {
    return {
      supported: false,
      reason: 'too_short',
      analyzedAt: new Date().toISOString(),
      message: 'Record at least a few seconds of clear speech so the delivery can be measured.',
    };
  }

  const result = analyseSamples(mono, ANALYSIS_RATE);
  const metrics = result.metrics;
  if (!metrics.medianF0Hz || metrics.speechRatio < 0.05) {
    return {
      supported: false,
      reason: 'no_speech',
      analyzedAt: new Date().toISOString(),
      message: 'No clear speech was detected. Record again with the microphone close and no background music.',
    };
  }
  const recommended = recommend(metrics, result.duration);
  return {
    supported: true,
    version: 1,
    analyzedAt: new Date().toISOString(),
    duration: result.duration,
    speechSeconds: result.speechSeconds,
    metrics,
    style: describe(metrics),
    recommended,
    notes: buildNotes(metrics, result.duration, recommended),
  };
}

function closeness(a, b, tolerance) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || a <= 0 || b <= 0) return 0;
  return 1 - Math.min(1, Math.abs(a - b) / tolerance);
}

function compareProfiles(sample, clone) {
  if (!sample?.supported || !clone?.supported) return null;

  const a = sample.metrics;
  const b = clone.metrics;
  const pitchDiffSt =
    a.medianF0Hz > 0 && b.medianF0Hz > 0 ? Math.abs(12 * Math.log2(b.medianF0Hz / a.medianF0Hz)) : 99;

  const parts = [
    { key: 'pitch', weight: 0.35, value: 1 - Math.min(1, pitchDiffSt / 3.5) },
    { key: 'movement', weight: 0.15, value: closeness(a.rangeSemitones, b.rangeSemitones, 6) },
    { key: 'pace', weight: 0.25, value: closeness(a.syllableRate, b.syllableRate, 2.2) },
    { key: 'brightness', weight: 0.15, value: closeness(a.brightness, b.brightness, 0.08) },
    { key: 'pauses', weight: 0.1, value: closeness(a.speechRatio, b.speechRatio, 0.35) },
  ];

  const weight = parts.reduce((sum, part) => sum + part.weight, 0);
  const score = Math.round((parts.reduce((sum, part) => sum + part.value * part.weight, 0) / weight) * 100);

  const suggestions = [];
  if (pitchDiffSt > 2) {
    suggestions.push('Pitch is drifting away from your sample. Try regenerating, or reclone from a longer, cleaner recording.');
  }
  if (a.rangeSemitones - b.rangeSemitones > 2) {
    suggestions.push('The clone sounds flatter than you. Lower stability by 0.05–0.10 and regenerate.');
  } else if (b.rangeSemitones - a.rangeSemitones > 3) {
    suggestions.push('The clone is over-acting. Raise stability slightly and regenerate.');
  }
  if (Math.abs(a.syllableRate - b.syllableRate) > 1.2) {
    suggestions.push('The clone pace differs from your sample. Change the punctuation in the test line or regenerate with the same script length.');
  }
  if (!suggestions.length) {
    suggestions.push(
      score >= 80
        ? 'The clone tracks your pitch, pace and tone closely. Keep these tuned settings for narration.'
        : 'The clone is close, but not a tight match. Reclone from a longer 30–60 second sample, then regenerate the test line.'
    );
  }

  return {
    score,
    verdict: score >= 80 ? 'Close match' : score >= 65 ? 'Fair match' : 'Needs retuning',
    pitchDiffSemitones: round(pitchDiffSt, 2),
    parts,
    suggestions,
    comparedAt: new Date().toISOString(),
  };
}

module.exports = {
  ANALYSIS_RATE,
  parseWav,
  encodePcm16Wav,
  trimWavForAi,
  analyzeBuffer,
  compareProfiles,
  estimatePitch,
};
