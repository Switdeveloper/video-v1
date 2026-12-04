/* Reusable create/edit dialogs for properties and presenter profiles. */

import {
  api,
  openModal,
  dbPut,
  uid,
  esc,
  toast,
  fileToDataUrl,
  fmtBytes,
  fmtDuration,
  icon,
} from './core.js';
import { VoiceRecorder, audioDuration, microphoneStatus } from './voice.js';

function field({ label, name, value = '', type = 'text', placeholder = '', full = false, required = false, rows = 0, hint = '' }) {
  const input =
    rows > 0
      ? `<textarea class="textarea" data-field="${name}" rows="${rows}" placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
      : `<input class="input" data-field="${name}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" />`;
  return `<label class="field ${full ? 'full' : ''}">
    <span class="label">${esc(label)}${required ? ' <span class="req">*</span>' : ''}</span>
    ${input}
    ${hint ? `<span class="hint">${esc(hint)}</span>` : ''}
  </label>`;
}

function readField(root, name) {
  const el = root.querySelector(`[data-field="${name}"]`);
  return el ? el.value.trim() : '';
}

export function propertyModal(existing = null) {
  return new Promise((resolve) => {
    const value = existing
      ? { ...existing, photos: [...(existing.photos || [])] }
      : {
          id: uid(),
          title: '',
          address: '',
          price: '',
          beds: '',
          baths: '',
          sqft: '',
          year: '',
          description: '',
          features: [],
          notes: '',
          photos: [],
          createdAt: new Date().toISOString(),
        };

    const photoGrid = () =>
      value.photos.length
        ? value.photos
            .map(
              (src, index) => `<div class="photo-thumb">
                <img src="${src}" alt="Property photo ${index + 1}" />
                <button type="button" class="photo-remove" data-remove-photo="${index}" aria-label="Remove photo">${icon('x')}</button>
                ${index === 0 ? '<span class="photo-cover">Cover</span>' : ''}
              </div>`
            )
            .join('')
        : '<div class="hint">No photos yet. Upload all the property images you have — the first photo becomes the cover/reference image.</div>';

    const body = `
      <div class="form-grid">
        ${field({ label: 'Listing title', name: 'title', value: value.title, placeholder: 'e.g. Sunset Ridge Villa', full: true, required: true })}
        ${field({ label: 'Address', name: 'address', value: value.address, placeholder: 'Street, city, state', full: true })}
        ${field({ label: 'Price', name: 'price', value: value.price, placeholder: '$1,250,000' })}
        ${field({ label: 'Year built', name: 'year', value: value.year, placeholder: '2019' })}
        ${field({ label: 'Bedrooms', name: 'beds', value: value.beds, placeholder: '4' })}
        ${field({ label: 'Bathrooms', name: 'baths', value: value.baths, placeholder: '3' })}
        ${field({ label: 'Interior size (sq ft)', name: 'sqft', value: value.sqft, placeholder: '2800' })}
        ${field({ label: 'Key features', name: 'features', value: (value.features || []).join(', '), placeholder: 'Pool, smart home, chef’s kitchen' })}
        ${field({
          label: 'Property description',
          name: 'description',
          value: value.description,
          placeholder: 'Describe the layout, finishes, light, views and lifestyle. This is the source material for the AI script.',
          full: true,
          rows: 5,
          required: true,
        })}
        ${field({ label: 'Agent notes (optional)', name: 'notes', value: value.notes, placeholder: 'Neighbourhood highlights, recent upgrades, ideal buyer…', full: true, rows: 2 })}
        <div class="field full">
          <div class="between" style="gap:10px;align-items:flex-start">
            <div>
              <span class="label">Property images</span>
              <div class="hint" style="margin-top:2px">Select all the photos at once, or add more later.</div>
            </div>
            <button type="button" class="btn btn-sm" data-add-photos>${icon('upload')} <span data-photo-btn-label>${value.photos.length ? 'Add more images' : 'Upload images'}</span></button>
          </div>
          <input type="file" accept="image/*" multiple data-photo-input class="hidden" />
          <div class="photo-grid" data-photo-grid style="margin-top:10px">${photoGrid()}</div>
          <div class="tiny muted" data-photo-status style="margin-top:8px">${value.photos.length ? `${value.photos.length} image${value.photos.length === 1 ? '' : 's'} selected. The first image is the cover.` : ''}</div>
          <span class="hint">Used for scene reference images and the project cover. Images are resized and stored in the shared workspace.</span>
        </div>
      </div>`;

    const modal = openModal({
      title: existing ? 'Edit property' : 'New property',
      wide: true,
      body,
      footer: `<button class="btn" data-cancel>Cancel</button><button class="btn btn-accent" data-save>${icon('check')} Save property</button>`,
      onMount: (root, close) => {
        const grid = root.querySelector('[data-photo-grid]');
        const fileInput = root.querySelector('[data-photo-input]');

        const repaint = (status = '') => {
          grid.innerHTML = photoGrid();
          grid.querySelectorAll('[data-remove-photo]').forEach((btn) => {
            btn.addEventListener('click', () => {
              value.photos.splice(Number(btn.dataset.removePhoto), 1);
              repaint();
            });
          });
          const label = root.querySelector('[data-photo-btn-label]');
          if (label) label.textContent = value.photos.length ? 'Add more images' : 'Upload images';
          const count = root.querySelector('[data-photo-status]');
          if (count) {
            count.textContent =
              status ||
              (value.photos.length
                ? `${value.photos.length} image${value.photos.length === 1 ? '' : 's'} selected. The first image is the cover.`
                : 'No images selected yet.');
          }
        };
        repaint();

        root.querySelector('[data-add-photos]').addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', async () => {
          const files = [...(fileInput.files || [])];
          fileInput.value = '';
          if (!files.length) return;

          const addBtn = root.querySelector('[data-add-photos]');
          if (addBtn) {
            addBtn.disabled = true;
            addBtn.innerHTML = `<span class="spinner"></span> Adding images…`;
          }

          let added = 0;
          let failed = 0;
          for (let i = 0; i < files.length; i += 1) {
            const file = files[i];
            repaint(`Adding ${i + 1} of ${files.length} image${files.length === 1 ? '' : 's'}…`);
            try {
              if (!String(file.type || '').toLowerCase().startsWith('image/')) {
                throw new Error('not an image file');
              }
              const dataUrl = await fileToDataUrl(file, 1600, 0.85);
              value.photos.push(dataUrl);
              added += 1;
            } catch (err) {
              failed += 1;
              toast(`Could not read ${file.name}: ${err.message}`, 'err');
            }
          }

          if (addBtn) {
            addBtn.disabled = false;
            addBtn.innerHTML = `${icon('upload')} <span data-photo-btn-label">${value.photos.length ? 'Add more images' : 'Upload images'}</span>`;
          }
          repaint();

          if (added) {
            toast(
              `${added} image${added === 1 ? '' : 's'} added${failed ? ` (${failed} failed)` : ''}.`,
              failed ? 'info' : 'ok'
            );
          }
        });

        root.querySelector('[data-cancel]').addEventListener('click', () => {
          close();
          resolve(null);
        });

        root.querySelector('[data-save]').addEventListener('click', async () => {
          const title = readField(root, 'title');
          const description = readField(root, 'description');
          if (!title) return toast('Give the property a title', 'err');
          if (!description) return toast('Add a property description — the script is built from it', 'err');

          Object.assign(value, {
            title,
            address: readField(root, 'address'),
            price: readField(root, 'price'),
            beds: readField(root, 'beds'),
            baths: readField(root, 'baths'),
            sqft: readField(root, 'sqft'),
            year: readField(root, 'year'),
            description,
            notes: readField(root, 'notes'),
            features: readField(root, 'features')
              .split(',')
              .map((f) => f.trim())
              .filter(Boolean),
            updatedAt: new Date().toISOString(),
          });

          await dbPut('properties', value);
          close();
          toast(existing ? 'Property updated' : 'Property saved', 'ok');
          resolve(value);
        });
      },
      onClose: () => resolve(null),
    });
    void modal;
  });
}

const MAX_PRESENTER_SAMPLE_SECONDS = 60;
const MAX_PRESENTER_SAMPLE_BYTES = 25 * 1024 * 1024;
const DEFAULT_VOICE_TEST_TEXT = 'Welcome to this property tour. I’m delighted to show you around and highlight the details that make this home special.';

function voiceProfileBlock(value, cloned) {
  if (!cloned) return '';
  const profile = value.voiceProfile;
  const settings = value.voiceSettings;
  const ai = profile?.ai;
  const supported = profile?.supported;

  const metrics = supported
    ? `<div class="tiny muted" style="margin-top:4px">
        Pitch ${esc(String(profile.metrics.medianF0Hz))} Hz ·
        ${esc(String(profile.metrics.rangeSemitones))} semitone range ·
        ${esc(String(profile.metrics.syllableRate))} syllables/sec ·
        ${Math.round((profile.metrics.pauseRatio || 0) * 100)}% pauses
      </div>`
    : '';

  const match = profile?.match;
  const matchBlock = match
    ? `<div class="small" style="margin-top:7px">
        Test sample match: <strong>${esc(String(match.score))}/100</strong>
        <span class="badge ${match.score >= 80 ? 'completed' : match.score >= 65 ? 'processing' : 'failed'}">${esc(match.verdict)}</span>
        ${match.suggestions?.[0] ? `<div class="tiny muted" style="margin-top:3px">${esc(match.suggestions[0])}</div>` : ''}
      </div>`
    : '';

  const settingsLine = settings
    ? `<div class="tiny" style="margin-top:7px">
        Tuned settings: stability <span class="mono">${esc(String(settings.stability))}</span> ·
        similarity <span class="mono">${esc(String(settings.similarityBoost))}</span> ·
        style <span class="mono">${esc(String(settings.style ?? 0))}</span> ·
        speaker boost <span class="mono">${settings.speakerBoost === false ? 'off' : 'on'}</span>.
        These are used for this presenter's AI narration.
      </div>`
    : '';

  const notes = supported && profile.notes?.length
    ? `<ul class="tiny muted" style="margin:6px 0 0 16px;padding:0">${profile.notes.map((note) => `<li>${esc(note)}</li>`).join('')}</ul>`
    : '';

  const aiBlock = ai
    ? ai.available
      ? `<div class="voice-ai-receipt" style="margin-top:9px;padding-top:9px;border-top:1px dashed var(--line)">
          <div class="small"><strong>AI listening check:</strong> ${esc(ai.accent)}${ai.accentConfidence ? ` <span class="tiny muted">(${esc(ai.accentConfidence)} confidence)</span>` : ''}</div>
          <div class="tiny muted" style="margin-top:3px">
            Accent match: ${esc(ai.accentMatch || 'uncertain')} ·
            same speaker: ${esc(ai.sameSpeaker || 'uncertain')} ·
            ${ai.matchScore != null ? `match ${esc(String(ai.matchScore))}/100 · ` : ''}
            AI-style risk: ${esc(ai.aiStyleRisk || 'unknown')} ·
            <span class="mono">${esc(ai.model || '')}</span>
          </div>
          ${ai.whatDiffers?.length ? `<div class="tiny muted" style="margin-top:4px">Differs: ${ai.whatDiffers.map(esc).join('; ')}</div>` : ''}
          ${ai.recommendation ? `<div class="small" style="margin-top:4px">${esc(ai.recommendation)}</div>` : ''}
        </div>`
      : `<div class="tiny muted" style="margin-top:8px">AI accent check: ${esc(ai.message || 'unavailable right now')}</div>`
    : '';

  return `<div class="voice-match-block" style="margin-top:12px;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--surface-2,#f8f8f7)">
    <div class="between wrap" style="gap:8px">
      <div>
        <strong class="small">Accent &amp; delivery match</strong>
        <div class="tiny muted">Measured from your recording and used to steer the clone away from generic AI delivery.</div>
      </div>
      <div class="flex wrap" style="gap:6px">
        <button type="button" class="btn btn-sm" data-analyze-voice>${icon('refresh')} Re-check delivery</button>
        <button type="button" class="btn btn-sm btn-accent" data-ai-voice>${icon('sparkles')} AI accent check</button>
      </div>
    </div>
    ${
      supported
        ? `<div style="margin-top:8px">
            <div class="small"><strong>${esc(profile.style?.summary || 'Delivery measured')}</strong></div>
            ${metrics}
            ${matchBlock}
            ${settingsLine}
            ${notes}
          </div>`
        : `<div class="small muted" style="margin-top:8px">${esc(profile?.message || 'Clone the voice, then re-check to measure accent and delivery.')}</div>`
    }
    ${aiBlock}
  </div>`;
}

function voiceSampleStatus(value) {
  const sample = value.voiceSample;
  const clone = value.voiceClone;
  if (!sample) {
    return '<span class="hint">No voice sample yet. This presenter uses the studio default voice until you upload or record one.</span>';
  }

  const meta = [sample.duration ? fmtDuration(sample.duration) : '', sample.size ? fmtBytes(sample.size) : '']
    .filter(Boolean)
    .join(' · ');
  const cloned = clone?.status === 'cloned';
  const failed = clone?.status === 'failed';
  const badge = cloned
    ? '<span class="badge completed">Voice cloned</span>'
    : failed
      ? '<span class="badge failed">Clone failed</span>'
      : '<span class="badge processing">Sample received</span>';
  const detail = cloned
    ? `Cloned voice ID <span class="mono">${esc(clone.voiceId)}</span> is assigned to this presenter and will replace the default audio during rendering.`
    : failed
      ? esc(clone?.message || 'The sample is saved, but ElevenLabs could not clone it. Try again after checking the API key.')
      : esc(clone?.message || 'Add an ElevenLabs key in the admin console, then clone this sample.');

  const preview = value.voicePreview;
  const previewMatches = cloned && preview?.voiceId === clone.voiceId && preview?.url;
  const previewBlock = cloned
    ? `<div class="voice-test-block" style="margin-top:12px;padding-top:12px;border-top:1px solid var(--line)">
        <div class="between wrap" style="gap:8px;margin-bottom:8px">
          <div>
            <strong class="small">Test the cloned voice</strong>
            <div class="tiny muted">Generate a sample with ElevenLabs to confirm it sounds right before saving.</div>
          </div>
          <button type="button" class="btn btn-sm ${previewMatches ? '' : 'btn-accent'}" data-generate-voice-test>${icon(previewMatches ? 'refresh' : 'play')} ${previewMatches ? 'Regenerate sample' : 'Generate sample'}</button>
        </div>
        <label class="field full" style="margin:0">
          <span class="label">Sample text</span>
          <textarea class="textarea" rows="2" data-voice-test-text placeholder="Type a short sample for the cloned voice…">${esc(preview?.text || DEFAULT_VOICE_TEST_TEXT)}</textarea>
        </label>
        <div data-voice-test-status class="tiny muted" style="margin-top:8px">${
          previewMatches
            ? `Last sample generated ${esc(new Date(preview.generatedAt || Date.now()).toLocaleString())}${
                preview.model
                  ? ` with <span class="mono">${esc(preview.model)}</span>${
                      preview.fallback ? ` (fallback from <span class="mono">${esc(preview.requestedModel || 'selected model')}</span>)` : ''
                    }`
                  : ''
              }.`
            : 'No test sample generated yet.'
        }</div>
        <audio data-voice-test-audio controls preload="none" class="voice-sample-audio ${previewMatches ? '' : 'hidden'}" style="margin-top:8px" ${previewMatches ? `src="${esc(preview.url)}"` : ''}></audio>
      </div>`
    : '';

  return `<div class="voice-receipt">
    <div class="between wrap" style="gap:8px">
      <div><strong>${esc(sample.name)}</strong> <span class="tiny muted">received and saved on the server</span></div>
      ${badge}
    </div>
    ${meta ? `<div class="tiny faint">${esc(meta)}</div>` : ''}
    <div class="small" style="margin-top:5px">${detail}</div>
    <div class="flex wrap" style="gap:6px;margin-top:9px">
      ${cloned ? '' : `<button type="button" class="btn btn-sm" data-clone-voice>${icon('sparkles')} Clone voice</button>`}
      <button type="button" class="btn btn-sm btn-ghost" data-remove-voice>Remove sample</button>
    </div>
    ${voiceProfileBlock(value, cloned)}
    ${previewBlock}
  </div>`;
}

export async function agentModal(existing = null) {
  let voices = [];
  try {
    voices = (await api.voices())?.voices || [];
  } catch {
    voices = [];
  }
  const mic = microphoneStatus();
  const origin = typeof location !== 'undefined' ? location.origin : 'this address';

  return new Promise((resolve) => {
    const value = existing
      ? { ...existing, voiceSample: existing.voiceSample ? { ...existing.voiceSample } : null }
      : {
          id: uid(),
          name: '',
          role: 'Listing agent',
          bio: '',
          voiceStyle: '',
          voiceId: '',
          voiceSample: null,
          voiceClone: null,
          voiceProfile: null,
          voiceSettings: null,
          image: '',
          createdAt: new Date().toISOString(),
        };
    let settled = false;
    let recorder = null;
    let recordTimer = null;
    let voiceBusy = false;
    let cancelVoiceRecording = () => {};

    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const body = `
      <div class="form-grid">
        <div class="field full">
          <span class="label">Presenter image <span class="req">*</span></span>
          <div class="agent-image-row">
            <div class="agent-image-preview" data-agent-preview>
              ${value.image ? `<img src="${value.image}" alt="Presenter" />` : icon('user')}
            </div>
            <div class="stack" style="gap:8px">
              <button type="button" class="btn btn-sm" data-add-image>${icon('upload')} Upload portrait</button>
              <button type="button" class="btn btn-sm btn-ghost ${value.image ? '' : 'hidden'}" data-remove-image>Remove</button>
              <span class="hint">A clear front-facing portrait works best for lip-sync. Stored in the shared workspace.</span>
            </div>
          </div>
          <input type="file" accept="image/*" data-image-input class="hidden" />
        </div>
        ${field({ label: 'Presenter name', name: 'name', value: value.name, placeholder: 'e.g. Ava Bennett', required: true })}
        ${field({ label: 'Role / title', name: 'role', value: value.role, placeholder: 'e.g. Senior listing agent' })}
        ${field({
          label: 'Biography & context',
          name: 'bio',
          value: value.bio,
          placeholder: 'Background, market expertise, personality. The AI uses this to write in the presenter’s voice.',
          full: true,
          rows: 4,
          required: true,
        })}
        <div class="field full">
          <div class="between wrap" style="gap:8px">
            <span class="label">Voice input (optional)</span>
            <span class="tiny muted">ElevenLabs instant voice clone</span>
          </div>
          <div class="voice-source-grid">
            <button type="button" class="voice-source" data-voice-mode="upload">
              <span class="voice-source-icon">${icon('upload')}</span>
              <span class="voice-source-title">Upload audio</span>
              <span class="voice-source-sub">WAV, MP3, M4A or WebM</span>
            </button>
            <button type="button" class="voice-source ${mic.available ? '' : 'voice-source-limited'}" data-voice-mode="record">
              <span class="voice-source-icon">${icon('mic')}</span>
              <span class="voice-source-title">Record direct</span>
              <span class="voice-source-sub">${mic.available ? 'Use this device’s microphone' : 'Needs HTTPS or localhost'}</span>
            </button>
          </div>
          <input type="file" accept="audio/*" data-voice-file class="hidden" />
          <div class="voice-sample-panel hidden" data-voice-panel="upload">
            <button type="button" class="btn btn-sm" data-pick-voice>${icon('upload')} Choose audio file</button>
            <span class="hint">For the closest accent match, read naturally for 30–60 seconds with no music or background noise. The sample is cloned and measured for pitch, pace and tone.</span>
          </div>
          <div class="voice-sample-panel hidden" data-voice-panel="record">
            ${
              mic.available
                ? `<div class="record-row">
                    <span class="rec-dot hidden" data-record-dot></span>
                    <button type="button" class="btn btn-sm btn-accent" data-record-start>${icon('mic')} Start recording</button>
                    <button type="button" class="btn btn-sm btn-danger hidden" data-record-stop>${icon('stop')} Stop & save</button>
                    <span class="timer" data-record-timer>0:00</span>
                  </div>
                  <div class="level"><div class="level-fill" data-record-level></div></div>
                  <span class="hint">Speak for at least 30 seconds so the accent and rhythm are captured. Recording stops automatically at 60 seconds.</span>`
                : `<div class="callout warn voice-mic-warning">
                    ${icon('alert')}
                    <div>
                      <strong>Microphone blocked on this address.</strong>
                      <div class="small" style="margin-top:3px">Browsers only allow <code>getUserMedia</code> on HTTPS or localhost. This page is open at <span class="mono">${esc(origin)}</span> over plain HTTP, so direct recording is unavailable.</div>
                      <div class="flex wrap" style="gap:6px;margin-top:8px">
                        <button type="button" class="btn btn-sm btn-accent" data-use-upload>${icon('upload')} Upload audio instead</button>
                      </div>
                      <details class="mic-details">
                        <summary>How to enable in-browser recording</summary>
                        <div class="small" style="margin-top:5px">
                          Open <span class="mono">chrome://flags/#unsafely-treat-insecure-origin-as-secure</span>, add <span class="mono">${esc(origin)}</span>, set it to <strong>Enabled</strong>, then relaunch Chrome. Alternatively, open VITOUR via <span class="mono">http://127.0.0.1:8787</span> (localhost) or an HTTPS address.
                        </div>
                      </details>
                    </div>
                  </div>`
            }
          </div>
          <div class="voice-sample-status" data-voice-status>${voiceSampleStatus(value)}</div>
          <audio data-voice-audio controls preload="none" class="voice-sample-audio ${value.voiceSample?.url ? '' : 'hidden'}" ${value.voiceSample?.url ? `src="${esc(value.voiceSample.url)}"` : ''}></audio>
          <span class="hint">Optional. If a sample is submitted, the server routes it to ElevenLabs, clones the voice, and stores the resulting voice ID on this profile.</span>
        </div>
        ${field({
          label: 'Voice & delivery',
          name: 'voiceStyle',
          value: value.voiceStyle,
          placeholder: 'Warm, unhurried, confident; uses rhetorical questions.',
          full: true,
        })}
        <label class="field full">
          <span class="label">ElevenLabs voice (optional)</span>
          <input class="input mono" data-field="voiceId" list="presenter-voice-options" value="${esc(value.voiceId || '')}" placeholder="Voice ID — leave blank for the studio default" />
          <datalist id="presenter-voice-options">
            ${voices.map((voice) => `<option value="${esc(voice.id)}">${esc(voice.name)}</option>`).join('')}
          </datalist>
          <span class="hint">${voices.length ? `${voices.length} ElevenLabs voices available — start typing to pick one.` : 'Add an ElevenLabs key in the admin console to list voices, or paste a voice ID.'}</span>
        </label>
      </div>`;

    openModal({
      title: existing ? 'Edit presenter' : 'New presenter',
      wide: true,
      body,
      footer: `<button class="btn" data-cancel>Cancel</button><button class="btn btn-accent" data-save>${icon('check')} Save presenter</button>`,
      onMount: (root, close) => {
        const preview = root.querySelector('[data-agent-preview]');
        const imageInput = root.querySelector('[data-image-input]');
        const voiceFileInput = root.querySelector('[data-voice-file]');
        const voiceStatus = root.querySelector('[data-voice-status]');
        const voiceAudio = root.querySelector('[data-voice-audio]');
        const timerEl = root.querySelector('[data-record-timer]');
        const levelEl = root.querySelector('[data-record-level]');
        const recordDot = root.querySelector('[data-record-dot]');
        const startBtn = root.querySelector('[data-record-start]');
        const stopBtn = root.querySelector('[data-record-stop]');

        const repaint = () => {
          preview.innerHTML = value.image ? `<img src="${value.image}" alt="Presenter" />` : icon('user');
          const remove = root.querySelector('[data-remove-image]');
          if (remove) remove.classList.toggle('hidden', !value.image);
        };

        const repaintVoice = () => {
          voiceStatus.innerHTML = voiceBusy
            ? '<div class="voice-receipt"><span class="spinner"></span> Uploading the sample and requesting an ElevenLabs clone…</div>'
            : voiceSampleStatus(value);
          if (value.voiceSample?.url) {
            voiceAudio.src = value.voiceSample.url;
            voiceAudio.classList.remove('hidden');
          } else {
            voiceAudio.removeAttribute('src');
            voiceAudio.classList.add('hidden');
          }
        };
        repaintVoice();

        const setMode = (mode, { openPicker = false } = {}) => {
          root.querySelectorAll('[data-voice-mode]').forEach((btn) => {
            btn.classList.toggle('active', btn.dataset.voiceMode === mode);
          });
          root.querySelectorAll('[data-voice-panel]').forEach((panel) => {
            panel.classList.toggle('hidden', panel.dataset.voicePanel !== mode);
          });
          if (mode === 'upload' && openPicker) voiceFileInput.click();
        };

        const applyCloneResult = (result) => {
          if (result.profile) value.voiceProfile = result.profile;
          if (result.cloned && result.voiceId) {
            const previousId = value.voiceClone?.voiceId;
            value.voiceId = result.voiceId;
            const input = root.querySelector('[data-field="voiceId"]');
            if (input) input.value = result.voiceId;
            value.voiceClone = {
              status: 'cloned',
              provider: 'elevenlabs',
              voiceId: result.voiceId,
              voiceName: result.voiceName || '',
              sampleMediaId: value.voiceSample?.mediaId || null,
              clonedAt: new Date().toISOString(),
            };
            if (previousId !== result.voiceId) {
              value.voicePreview = null;
              if (!result.profile) value.voiceProfile = null;
            }
          } else {
            value.voiceClone = {
              status: result.reason === 'clone_failed' || result.reason === 'invalid_key' ? 'failed' : 'pending',
              provider: 'elevenlabs',
              reason: result.reason || '',
              message: result.message || '',
              sampleMediaId: value.voiceSample?.mediaId || null,
              checkedAt: new Date().toISOString(),
            };
            value.voicePreview = null;
            value.voiceProfile = result.profile || null;
          }
        };

        const applyVoiceAnalysis = (result) => {
          if (!result) return;
          const previous = value.voiceProfile || {};
          value.voiceProfile = {
            ...(result.profile || {}),
            ai: result.ai !== null && result.ai !== undefined ? result.ai : previous.ai || null,
            match: result.testMediaId ? result.comparison || null : previous.match || null,
          };
          if (result.profile?.recommended) {
            value.voiceSettings = { ...(value.voiceSettings || {}), ...result.profile.recommended };
          }
        };

        async function analyzeSample({ ai = false, testMediaId = null, announce = true } = {}) {
          const mediaId = value.voiceSample?.mediaId;
          if (!mediaId) {
            if (announce) toast('Upload or record a voice sample first.', 'err');
            repaintVoice();
            return null;
          }
          try {
            const result = await api.analyzeVoice({
              mediaId,
              testMediaId: testMediaId || value.voicePreview?.mediaId || null,
              ai,
            });
            applyVoiceAnalysis(result);
            repaintVoice();
            if (announce) {
              if (ai) {
                if (result.ai?.available) {
                  toast(
                    `AI listening check: ${result.ai.accent || 'accent analysed'} · AI-style risk ${result.ai.aiStyleRisk || 'unknown'}.`,
                    'ok',
                    9000
                  );
                } else {
                  toast(result.ai?.message || 'The AI accent check is unavailable right now.', 'info', 9000);
                }
              } else {
                toast(
                  result.profile?.supported
                    ? `Delivery measured: ${result.profile.style?.summary || 'your voice profile is ready.'}`
                    : result.profile?.message || 'Could not measure that sample.',
                  result.profile?.supported ? 'ok' : 'info',
                  8000
                );
              }
            }
            return result;
          } catch (err) {
            if (announce) toast(`Voice analysis failed: ${err.message}`, 'err', 7000);
            repaintVoice();
            return null;
          }
        }

        async function generateVoiceTest({ announce = true } = {}) {
          const voiceId = value.voiceClone?.status === 'cloned' ? value.voiceClone.voiceId : value.voiceId;
          if (!voiceId) {
            if (announce) toast('Clone the voice before generating a sample.', 'err');
            return null;
          }
          const text = root.querySelector('[data-voice-test-text]')?.value.trim() || DEFAULT_VOICE_TEST_TEXT;
          if (text.length < 8) {
            if (announce) toast('Enter a short sentence for the test sample.', 'err');
            return null;
          }

          const busyBtn = root.querySelector('[data-generate-voice-test]');
          if (busyBtn) {
            busyBtn.disabled = true;
            busyBtn.innerHTML = `${icon('refresh')} Generating…`;
          }
          const statusEl = root.querySelector('[data-voice-test-status]');
          if (statusEl) statusEl.textContent = 'Generating sample with ElevenLabs…';

          let ok = false;
          try {
            const voiceSettings = value.voiceSettings || {};
            const result = await api.tts({
              text,
              voiceId,
              stability: voiceSettings.stability,
              similarityBoost: voiceSettings.similarityBoost,
              style: voiceSettings.style,
              speakerBoost: voiceSettings.speakerBoost,
            });
            value.voicePreview = {
              mediaId: result.media?.id || null,
              url: result.media?.url || '',
              text,
              voiceId,
              model: result.model || '',
              requestedModel: result.requestedModel || '',
              fallback: Boolean(result.modelFallback),
              attemptedModels: result.attemptedModels || [],
              voiceSettings: { ...voiceSettings },
              generatedAt: new Date().toISOString(),
            };
            ok = true;
            if (value.voiceProfile?.supported && result.media?.id) {
              await analyzeSample({ testMediaId: result.media.id, announce: false });
            }
            repaintVoice();
            const audio = root.querySelector('[data-voice-test-audio]');
            if (audio?.src) {
              const played = audio.play();
              if (played && typeof played.catch === 'function') played.catch(() => {});
            }
            if (announce) {
              toast(
                result.modelFallback
                  ? `Selected model was blocked, so the sample used ${result.model}. Listen and regenerate if needed.`
                  : 'Voice sample generated with your tuned delivery settings. Listen and regenerate if needed.',
                'ok',
                result.modelFallback ? 8000 : 5000
              );
            }
            return result;
          } catch (err) {
            const el = root.querySelector('[data-voice-test-status]');
            if (el) el.textContent = `Could not generate sample: ${err.message}`;
            if (announce) toast(`Voice sample generation failed: ${err.message}`, 'err', 7000);
            return null;
          } finally {
            if (!ok) {
              const btn = root.querySelector('[data-generate-voice-test]');
              if (btn) {
                btn.disabled = false;
                btn.innerHTML = `${icon('play')} ${value.voicePreview?.url ? 'Regenerate sample' : 'Generate sample'}`;
              }
            }
          }
        }

        const submitVoiceSample = async (file, knownDuration = 0) => {
          if (voiceBusy) return;
          if (!file) return;
          if (!String(file.type || '').toLowerCase().startsWith('audio/')) {
            return toast('Choose an audio file (WAV, MP3, M4A or WebM).', 'err');
          }
          if (file.size > MAX_PRESENTER_SAMPLE_BYTES) {
            return toast('That voice sample is larger than 25 MB.', 'err');
          }

          const duration = knownDuration || (await audioDuration(file).catch(() => 0));
          if (duration && duration < 2) {
            return toast('Record or upload at least 2 seconds of clear speech.', 'err');
          }

          voiceBusy = true;
          repaintVoice();
          let cloned = false;
          try {
            const presenterName = readField(root, 'name') || 'Presenter';
            const result = await api.presenterVoice(file, presenterName, readField(root, 'bio').slice(0, 400));
            value.voiceSample = {
              mediaId: result.media.id,
              url: result.media.url,
              name: result.media.name || file.name || 'presenter-sample.wav',
              size: result.media.size,
              contentType: result.media.contentType,
              duration: result.duration || Math.round(duration * 10) / 10 || 0,
              receivedAt: result.media.createdAt || new Date().toISOString(),
            };
            applyCloneResult(result);
            cloned = Boolean(result.cloned && result.voiceId);
            if (!cloned) toast('Voice sample received and saved on the server.', 'info', 6000);
          } catch (err) {
            toast(`Voice sample upload failed: ${err.message}`, 'err', 7000);
          } finally {
            voiceBusy = false;
            repaintVoice();
          }
          if (cloned) {
            await analyzeSample({ announce: false });
            const preview = await generateVoiceTest({ announce: false });
            const score = value.voiceProfile?.match?.score;
            toast(
              preview
                ? `Voice cloned and tuned to your delivery${score != null ? ` (match ${score}/100)` : ''}. Listen and regenerate if needed.`
                : 'Voice cloned and delivery settings tuned. Generate a sample to confirm the match.',
              preview ? 'ok' : 'info',
              8000
            );
          }
        };

        const stopRecording = async () => {
          if (!recorder) return;
          const active = recorder;
          recorder = null;
          clearInterval(recordTimer);
          recordTimer = null;
          if (timerEl) timerEl.textContent = '0:00';
          if (levelEl) levelEl.style.width = '0%';
          recordDot?.classList.add('hidden');
          startBtn?.classList.remove('hidden');
          stopBtn?.classList.add('hidden');
          try {
            const result = await active.stop();
            if (result.duration < 2) {
              toast('Record at least 2 seconds of clear speech.', 'err');
              return;
            }
            const file = new File([result.blob], `presenter-${Date.now()}.wav`, { type: 'audio/wav' });
            await submitVoiceSample(file, result.duration);
          } catch (err) {
            toast(`Recording failed: ${err.message}`, 'err');
          }
        };

        const cancelRecording = () => {
          if (recordTimer) {
            clearInterval(recordTimer);
            recordTimer = null;
          }
          recorder?.cancel();
          recorder = null;
        };
        cancelVoiceRecording = cancelRecording;

        root.querySelector('[data-add-image]').addEventListener('click', () => imageInput.click());
        root.querySelector('[data-remove-image]')?.addEventListener('click', () => {
          value.image = '';
          repaint();
        });
        imageInput.addEventListener('change', async () => {
          const file = imageInput.files?.[0];
          imageInput.value = '';
          if (!file) return;
          try {
            value.image = await fileToDataUrl(file, 900, 0.88);
            repaint();
          } catch (err) {
            toast(`Could not read that image: ${err.message}`, 'err');
          }
        });

        root.querySelectorAll('[data-voice-mode]').forEach((btn) => {
          btn.addEventListener('click', () => setMode(btn.dataset.voiceMode, { openPicker: btn.dataset.voiceMode === 'upload' }));
        });
        root.querySelector('[data-pick-voice]').addEventListener('click', () => voiceFileInput.click());
        voiceFileInput.addEventListener('change', async () => {
          const file = voiceFileInput.files?.[0];
          voiceFileInput.value = '';
          await submitVoiceSample(file);
        });

        root.querySelector('[data-use-upload]')?.addEventListener('click', () => {
          setMode('upload', { openPicker: true });
        });

        if (mic.available && startBtn && stopBtn) {
          startBtn.addEventListener('click', async () => {
            if (voiceBusy || recorder) return;
            recorder = new VoiceRecorder({
              onLevel: (rms) => {
                if (levelEl) levelEl.style.width = `${Math.min(100, Math.round(rms * 320))}%`;
              },
            });
            try {
              await recorder.start();
            } catch (err) {
              recorder = null;
              return toast(err.message, 'err', 6000);
            }
            startBtn.classList.add('hidden');
            stopBtn.classList.remove('hidden');
            recordDot?.classList.remove('hidden');
            const startedAt = Date.now();
            recordTimer = setInterval(() => {
              const seconds = (Date.now() - startedAt) / 1000;
              if (timerEl) timerEl.textContent = fmtDuration(seconds);
              if (seconds >= MAX_PRESENTER_SAMPLE_SECONDS) void stopRecording();
            }, 250);
          });
          stopBtn.addEventListener('click', () => void stopRecording());
        }

        voiceStatus.addEventListener('click', async (e) => {
          const cloneBtn = e.target.closest('[data-clone-voice]');
          if (cloneBtn) {
            if (voiceBusy) return;
            if (!value.voiceSample?.mediaId) return toast('Upload or record a voice sample first.', 'err');
            voiceBusy = true;
            repaintVoice();
            let cloned = false;
            try {
              const result = await api.clonePresenterVoice(
                value.voiceSample.mediaId,
                readField(root, 'name') || 'Presenter'
              );
              applyCloneResult({ ...result, cloned: true });
              cloned = Boolean(result.voiceId);
            } catch (err) {
              value.voiceClone = {
                status: 'failed',
                provider: 'elevenlabs',
                message: err.message,
                sampleMediaId: value.voiceSample.mediaId,
                checkedAt: new Date().toISOString(),
              };
              value.voicePreview = null;
              toast(`Voice cloning failed: ${err.message}`, 'err', 7000);
            } finally {
              voiceBusy = false;
              repaintVoice();
            }
            if (cloned) {
              await analyzeSample({ announce: false });
              const preview = await generateVoiceTest({ announce: false });
              const score = value.voiceProfile?.match?.score;
              toast(
                preview
                  ? `Voice cloned and tuned to your delivery${score != null ? ` (match ${score}/100)` : ''}. Listen and regenerate if needed.`
                  : 'Voice cloned and delivery settings tuned. Generate a sample to confirm the match.',
                preview ? 'ok' : 'info',
                8000
              );
            }
            return;
          }

          const analyzeBtn = e.target.closest('[data-analyze-voice]');
          if (analyzeBtn) {
            if (voiceBusy || analyzeBtn.disabled) return;
            analyzeBtn.disabled = true;
            analyzeBtn.innerHTML = `${icon('refresh')} Measuring…`;
            await analyzeSample();
            return;
          }

          const aiBtn = e.target.closest('[data-ai-voice]');
          if (aiBtn) {
            if (voiceBusy || aiBtn.disabled) return;
            aiBtn.disabled = true;
            aiBtn.innerHTML = `${icon('sparkles')} Listening…`;
            await analyzeSample({ ai: true });
            return;
          }

          const testBtn = e.target.closest('[data-generate-voice-test]');
          if (testBtn) {
            if (voiceBusy || testBtn.disabled) return;
            await generateVoiceTest();
            return;
          }

          const removeBtn = e.target.closest('[data-remove-voice]');
          if (removeBtn) {
            const clonedId = value.voiceClone?.status === 'cloned' ? value.voiceClone.voiceId : '';
            value.voiceSample = null;
            value.voiceClone = null;
            value.voicePreview = null;
            value.voiceProfile = null;
            value.voiceSettings = null;
            if (clonedId && value.voiceId === clonedId) {
              value.voiceId = '';
              const input = root.querySelector('[data-field="voiceId"]');
              if (input) input.value = '';
            }
            repaintVoice();
          }
        });

        root.querySelector('[data-cancel]').addEventListener('click', () => close());

        root.querySelector('[data-save]').addEventListener('click', async () => {
          const name = readField(root, 'name');
          const bio = readField(root, 'bio');
          if (!name) return toast('Give the presenter a name', 'err');
          if (!value.image) return toast('Upload a presenter portrait', 'err');
          if (!bio) return toast('Add a short biography for context', 'err');
          if (recorder) await stopRecording();
          if (voiceBusy) return toast('Wait for the voice sample to finish uploading.', 'info');

          Object.assign(value, {
            name,
            role: readField(root, 'role'),
            bio,
            voiceStyle: readField(root, 'voiceStyle'),
            voiceId: readField(root, 'voiceId'),
            updatedAt: new Date().toISOString(),
          });
          await dbPut('agents', value);
          finish(value);
          close();
          toast(existing ? 'Presenter updated' : 'Presenter saved', 'ok');
        });

      },
      onClose: () => {
        cancelVoiceRecording();
        finish(null);
      },
    });
  });
}
