'use strict';

// Optional AI listening pass. A local acoustic profile can tune delivery, but
// naming an accent/dialect and judging "does this sound like the same person or
// a generic narrator" needs an audio-language model. OpenRouter exposes several
// audio-input models; the studio sends the real sample and (when available) the
// cloned test sample, then asks for a strict JSON verdict.

const openrouter = require('./openrouter');
const voiceprofile = require('./voiceprofile');

const DEFAULT_MODELS = [
  process.env.VOICE_ANALYSIS_MODEL,
  'qwen/qwen3.8-omni-flash',
  'google/gemini-3.6-flash',
].filter(Boolean);

const MAX_AUDIO_BYTES = 8 * 1024 * 1024;
const MAX_AI_SECONDS = 25;

const SYSTEM_PROMPT =
  'You are a voice-match director for a real-estate video studio. Judge audio clips precisely and answer only with valid JSON.';

function formatFor(contentType) {
  const type = String(contentType || '').toLowerCase();
  if (type.includes('wav')) return 'wav';
  if (type.includes('mpeg') || type.includes('mp3')) return 'mp3';
  if (type.includes('mp4') || type.includes('m4a')) return 'm4a';
  if (type.includes('webm')) return 'webm';
  if (type.includes('ogg')) return 'ogg';
  if (type.includes('flac')) return 'flac';
  return 'wav';
}

function audioPart(buffer, contentType) {
  if (!buffer?.length || buffer.length > MAX_AUDIO_BYTES) return null;
  let data = buffer;
  if (formatFor(contentType) === 'wav') {
    const trimmed = voiceprofile.trimWavForAi(buffer, MAX_AI_SECONDS);
    if (trimmed) data = trimmed;
  }
  return {
    type: 'input_audio',
    input_audio: { data: data.toString('base64'), format: formatFor(contentType) },
  };
}

function list(value) {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item || '').trim()).filter(Boolean).slice(0, 6);
}

function normalise(raw, model) {
  const score = Number(raw?.match_score ?? raw?.matchScore);
  const styleRisk = String(raw?.ai_style_risk ?? raw?.aiStyleRisk ?? '').toLowerCase();
  return {
    available: true,
    model,
    accent: String(raw?.accent ?? raw?.dialect ?? '').slice(0, 200) || 'Not described',
    accentConfidence: String(raw?.accent_confidence ?? raw?.accentConfidence ?? 'medium').toLowerCase().slice(0, 20),
    sameSpeaker: String(raw?.same_speaker ?? raw?.sameSpeaker ?? 'uncertain').toLowerCase().slice(0, 20),
    matchScore: Number.isFinite(score) ? Math.max(0, Math.min(100, Math.round(score))) : null,
    accentMatch: String(raw?.accent_match ?? raw?.accentMatch ?? 'uncertain').toLowerCase().slice(0, 20),
    aiStyleRisk: ['low', 'medium', 'high'].includes(styleRisk) ? styleRisk : 'medium',
    whatMatches: list(raw?.what_matches ?? raw?.whatMatches),
    whatDiffers: list(raw?.what_differs ?? raw?.whatDiffers),
    recommendation: String(raw?.recommendation ?? '').slice(0, 600) || '',
  };
}

function buildPrompt({ sampleProfile, cloneProfile, comparison }) {
  const measured = sampleProfile?.supported
    ? {
        durationSeconds: sampleProfile.duration,
        medianPitchHz: sampleProfile.metrics.medianF0Hz,
        pitchRangeSemitones: sampleProfile.metrics.rangeSemitones,
        syllablesPerSecond: sampleProfile.metrics.syllableRate,
        pauseRatio: sampleProfile.metrics.pauseRatio,
        brightness: sampleProfile.metrics.brightness,
        measuredStyle: sampleProfile.style,
      }
    : null;

  const cloneState = cloneProfile?.supported
    ? {
        medianPitchHz: cloneProfile.metrics.medianF0Hz,
        pitchRangeSemitones: cloneProfile.metrics.rangeSemitones,
        syllablesPerSecond: cloneProfile.metrics.syllableRate,
        brightness: cloneProfile.metrics.brightness,
        localAcousticMatch: comparison?.score ?? null,
      }
    : null;

  return `The FIRST audio is the presenter's real recorded sample. ${
    cloneState ? 'The SECOND audio is a cloned ElevenLabs sample made from it.' : ''
  }

Goal: the clone must sound like the same real person with the same accent and delivery, not a generic AI narrator.

Judge speaker identity, accent/dialect, vowel colour, pronunciation, rhythm, pace, pitch/timbre, and naturalness. Be strict about "AI style": flat prosody, over-enunciated newsreader delivery, generic transatlantic accent, or theatrical acting.

Local acoustic measurements for context (do not just repeat them):
${JSON.stringify({ realSample: measured, clone: cloneState }, null, 2)}

Return JSON only with this shape:
{
  "accent": "short accent/dialect description",
  "accent_confidence": "high|medium|low",
  "same_speaker": "yes|no|uncertain",
  "match_score": 0-100,
  "accent_match": "yes|no|uncertain",
  "ai_style_risk": "low|medium|high",
  "what_matches": ["..."],
  "what_differs": ["..."],
  "recommendation": "one or two concrete actions to make the clone match the real accent and delivery"
}`;
}

function unavailable(reason, message, extra = {}) {
  return { available: false, reason, message, ...extra };
}

async function listen({ sample, sampleType, clone, cloneType, sampleProfile, cloneProfile, comparison }) {
  if (!openrouter.isConfigured()) {
    return unavailable(
      'not_configured',
      'The AI accent check needs an OpenRouter key. Add one in the admin console; the measured delivery profile still works without it.'
    );
  }
  if (!sample?.length) {
    return unavailable('missing_audio', 'No presenter sample audio was found on the server.');
  }

  const parts = [{ type: 'text', text: buildPrompt({ sampleProfile, cloneProfile, comparison }) }];
  const real = audioPart(sample, sampleType);
  if (!real) {
    return unavailable('too_large', 'The sample is too large for the AI listening check. Use a shorter recording.');
  }
  parts.push({ type: 'text', text: 'Real presenter sample:' }, real);

  if (clone?.length) {
    const generated = audioPart(clone, cloneType);
    if (generated) parts.push({ type: 'text', text: 'Cloned ElevenLabs sample:' }, generated);
  }

  const failures = [];
  for (const model of [...new Set(DEFAULT_MODELS)]) {
    try {
      const result = await openrouter.chat({
        model,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: parts },
        ],
        temperature: 0.1,
        maxTokens: 1400,
        jsonMode: false,
      });
      const parsed = openrouter.parseJsonLoose(result.content);
      return normalise(parsed, result.model || model);
    } catch (err) {
      const message = String(err?.message || '');
      if (err?.status === 401) {
        return unavailable('invalid_key', `OpenRouter rejected the key: ${message}`);
      }
      if (err?.status === 402 || /balance|credit|requires at least/i.test(message)) {
        return unavailable(
          'audio_credit',
          `${message} Audio listening needs a small OpenRouter balance (the key currently caps audio requests). The measured delivery profile below still applies; raise the key limit or add credit, then press AI accent check again.`,
          { model }
        );
      }
      failures.push({ model, status: err?.status || 0, message });
    }
  }

  return unavailable(
    'failed',
    `The AI accent check could not run. ${failures.map((failure) => `${failure.model}: ${failure.message}`).join(' | ')}`.slice(0, 800),
    { attempts: failures }
  );
}

module.exports = {
  DEFAULT_MODELS,
  listen,
};
