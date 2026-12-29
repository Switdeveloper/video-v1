import {
  api,
  esc,
  icon,
  toast,
  statusBadge,
  fmtDateTime,
} from '../core.js';

// Shown in the model picker even before the plan's catalogue is loaded.
const KNOWN_VOICE_MODELS = [
  'eleven_v4',
  'eleven_v4_turbo',
  'eleven_v3',
  'eleven_v3_conversational',
  'eleven_multilingual_v2',
  'eleven_turbo_v2_5',
  'eleven_flash_v2_5',
  'eleven_turbo_v2',
  'eleven_flash_v2',
  'eleven_monolingual_v1',
];

export default async function render(root) {
  let session;
  try {
    session = await api.session();
  } catch (err) {
    root.innerHTML = `<div class="empty"><div class="empty-icon">${icon('alert')}</div><h3>Server unreachable</h3><p>${esc(err.message)}</p></div>`;
    return;
  }

  if (!session.authenticated) {
    renderLogin(root);
    return;
  }

  let settings;
  try {
    settings = await api.adminSettings();
  } catch (err) {
    if (err.status === 401) return renderLogin(root);
    root.innerHTML = `<div class="empty"><div class="empty-icon">${icon('alert')}</div><h3>Could not load settings</h3><p>${esc(err.message)}</p></div>`;
    return;
  }

  const models = settings.models;
  const video = models.video;
  const voice = models.voice || {};
  const val = (sel) => root.querySelector(sel)?.value?.trim() ?? '';
  let modelList = [];

  // Pull the ElevenLabs voice and model catalogues once the key is configured.
  let voiceList = [];
  let elevenlabsModels = [];
  if (settings.elevenlabs?.configured) {
    try {
      voiceList = (await api.elevenlabsVoices())?.voices || [];
    } catch {
      voiceList = [];
    }
    try {
      elevenlabsModels = (await api.elevenlabsModels())?.models || [];
    } catch {
      elevenlabsModels = [];
    }
  }

  const voiceModelChoices = [
    ...new Set([
      ...elevenlabsModels.map((model) => model.id),
      ...KNOWN_VOICE_MODELS,
      voice.model,
      ...(Array.isArray(voice.fallbackModels) ? voice.fallbackModels : []),
    ]),
  ].filter(Boolean);

  root.innerHTML = `
    <div class="page-head">
      <div>
        <div class="page-kicker">Restricted</div>
        <h1 class="page-title">Admin console</h1>
        <p class="page-sub">Provider credentials are encrypted at rest on the server and never sent to the browser. Saved keys are shared by every device using this URL; update them here or switch model versions below.</p>
      </div>
      <div class="page-actions">
        <button class="btn" data-logout>${icon('logout')} Sign out</button>
      </div>
    </div>

    ${
      settings.vault?.locked
        ? `<div class="callout warn mt-2" style="margin-bottom:16px">${icon('alert')} <strong>Saved provider keys are locked.</strong> ${esc(
            settings.vault.error ||
              'The server could not decrypt the credential vault. Re-enter each provider key below to create a new vault.'
          )}</div>`
        : ''
    }

    <div class="grid grid-2" style="align-items:start">
      <div class="stack">
        <div class="card card-pad">
          <div class="admin-section" style="margin-bottom:0">
            <div class="between">
              <div>
                <h3>Higgsfield (video & lip-sync)</h3>
                <div class="sub">API key ID and secret used for Seedance 2.5 generation and file uploads.</div>
              </div>
              <span class="key-status ${settings.higgsfield.configured ? 'ok' : 'off'}">${settings.higgsfield.configured ? 'configured' : 'not set'}</span>
            </div>
            <div class="form-grid mt-2">
              <label class="field">
                <span class="label">API key ID</span>
                <input class="input" data-key="hf-id" autocomplete="off" placeholder="${esc(settings.higgsfield.keyIdMasked || 'key id')}" />
              </label>
              <label class="field">
                <span class="label">API key secret</span>
                <input class="input" type="password" data-key="hf-secret" autocomplete="new-password" placeholder="${settings.higgsfield.hasSecret ? '•••••••• (unchanged)' : 'key secret'}" />
              </label>
            </div>
            <div class="hint">Leave both blank to keep the current credentials. Saved secrets are masked when read back.</div>
            <div class="flex wrap mt-2">
              <button class="btn btn-sm" data-test="higgsfield">${icon('zap')} Test &amp; save</button>
              <button class="btn btn-sm btn-accent" data-save-key="higgsfield">${icon('check')} Save key</button>
              ${settings.higgsfield.configured ? '<button class="btn btn-sm btn-ghost" data-clear="higgsfield">Remove keys</button>' : ''}
            </div>
          </div>
        </div>

        <div class="card card-pad">
          <div class="admin-section" style="margin-bottom:0">
            <div class="between">
              <div>
                <h3>OpenRouter (scriptwriter)</h3>
                <div class="sub">Server-side key for narration scripts. Never exposed to the browser.</div>
              </div>
              <span class="key-status ${settings.openrouter.configured ? 'ok' : 'off'}">${settings.openrouter.configured ? 'configured' : 'not set'}</span>
            </div>
            <label class="field mt-2">
              <span class="label">API key</span>
              <input class="input" type="password" data-key="or-key" autocomplete="new-password" placeholder="${esc(settings.openrouter.keyMasked || 'sk-or-v1-…')}" />
            </label>
            <div class="flex wrap mt-2">
              <button class="btn btn-sm" data-test="openrouter">${icon('zap')} Test &amp; save</button>
              <button class="btn btn-sm btn-accent" data-save-key="openrouter">${icon('check')} Save key</button>
              ${settings.openrouter.configured ? '<button class="btn btn-sm btn-ghost" data-clear="openrouter">Remove key</button>' : ''}
            </div>
          </div>
        </div>

        <div class="card card-pad">
          <div class="admin-section" style="margin-bottom:0">
            <div class="between">
              <div>
                <h3>ElevenLabs (voiceover)</h3>
                <div class="sub">Turns each scene’s narration into a studio voice track for lip-sync. Keys stay server-side.</div>
              </div>
              <span class="key-status ${settings.elevenlabs?.configured ? 'ok' : 'off'}">${settings.elevenlabs?.configured ? 'configured' : 'not set'}</span>
            </div>
            <label class="field mt-2">
              <span class="label">API key</span>
              <input class="input" type="password" data-key="el-key" autocomplete="new-password" placeholder="${esc(settings.elevenlabs?.keyMasked || 'sk_…')}" />
            </label>
            <div class="form-grid">
              <label class="field">
                <span class="label">Default voice</span>
                ${
                  voiceList.length
                    ? `<select class="select" data-model="voice.voiceId">
                        ${voiceList
                          .map(
                            (v) => `<option value="${esc(v.id)}" ${voice.voiceId === v.id ? 'selected' : ''}>${esc(v.name)}${v.category ? ` · ${esc(v.category)}` : ''}</option>`
                          )
                          .join('')}
                        ${voiceList.some((v) => v.id === voice.voiceId) ? '' : `<option value="${esc(voice.voiceId)}" selected>${esc(voice.voiceId)}</option>`}
                      </select>`
                    : `<input class="input mono" data-model="voice.voiceId" value="${esc(voice.voiceId || '')}" placeholder="ElevenLabs voice ID" />`
                }
              </label>
              <label class="field">
                <span class="label">Model</span>
                <input class="input mono" list="el-model-options" data-model="voice.model" value="${esc(voice.model || 'eleven_multilingual_v2')}" placeholder="eleven_multilingual_v2" />
                <datalist id="el-model-options">
                  ${voiceModelChoices
                    .map((id) => {
                      const found = elevenlabsModels.find((model) => model.id === id);
                      return `<option value="${esc(id)}">${esc(found?.name || '')}</option>`;
                    })
                    .join('')}
                </datalist>
                <span class="hint" data-el-model-status>${elevenlabsModels.length ? `${elevenlabsModels.length} models available on this key.` : settings.elevenlabs?.configured ? 'Model list not loaded — use Check models.' : 'Save an API key to check which models your plan allows.'}</span>
              </label>
              <label class="field">
                <span class="label">Fallback models (in order)</span>
                <input class="input mono" data-model="voice.fallbackModels" value="${esc((Array.isArray(voice.fallbackModels) ? voice.fallbackModels : []).join(', '))}" placeholder="eleven_multilingual_v2, eleven_turbo_v2_5" />
                <span class="hint">Tried automatically when the selected model is blocked or not on your plan. <span class="mono">eleven_multilingual_v2</span> is always the final fallback.</span>
              </label>
              <label class="field">
                <span class="label">Stability (0–1)</span>
                <input class="input" type="number" min="0" max="1" step="0.05" data-model="voice.stability" value="${esc(voice.stability ?? 0.5)}" />
              </label>
              <label class="field">
                <span class="label">Similarity boost (0–1)</span>
                <input class="input" type="number" min="0" max="1" step="0.05" data-model="voice.similarityBoost" value="${esc(voice.similarityBoost ?? 0.75)}" />
              </label>
              <label class="field">
                <span class="label">Style (0–1)</span>
                <input class="input" type="number" min="0" max="1" step="0.05" data-model="voice.style" value="${esc(voice.style ?? 0)}" />
              </label>
              <label class="field">
                <span class="label">Speaker boost</span>
                <select class="select" data-model="voice.speakerBoost">
                  <option value="true" ${voice.speakerBoost !== false ? 'selected' : ''}>On</option>
                  <option value="false" ${voice.speakerBoost === false ? 'selected' : ''}>Off</option>
                </select>
              </label>
            </div>
            <div class="hint">Presenters can override the default voice with their own ElevenLabs voice ID. Without a key, the studio generates silent placeholder audio in mock mode.</div>
            <div class="flex wrap mt-2">
              <button class="btn btn-sm" data-test="elevenlabs">${icon('zap')} Test &amp; save</button>
              <button class="btn btn-sm btn-accent" data-save-key="elevenlabs">${icon('check')} Save key</button>
              <button class="btn btn-sm" data-load-voices>${icon('refresh')} Refresh voices</button>
              <button class="btn btn-sm" data-load-el-models>${icon('refresh')} Check models</button>
              ${settings.elevenlabs?.configured ? '<button class="btn btn-sm btn-ghost" data-clear="elevenlabs">Remove key</button>' : ''}
            </div>
          </div>
        </div>

        <div class="callout ${settings.mockMode ? 'mock' : 'info'}">
          ${icon('info')}
          ${settings.mockMode
            ? `Mock mode is ${settings.mockForced ? 'forced by <span class="code">MOCK_MODE=true</span>' : 'active because Higgsfield keys are missing'}. Jobs simulate progress and do not call the provider.`
            : 'Live generation is active. Each clip is billed by the provider, so test with one short scene first.'}
        </div>
      </div>

      <div class="stack">
        <div class="card card-pad">
          <div class="admin-section" style="margin-bottom:0">
            <h3>Script model</h3>
            <div class="sub">Any OpenRouter chat-completions model that returns JSON.</div>
            <div class="form-grid">
              <label class="field full">
                <span class="label">Model ID</span>
                <input class="input mono" list="or-models" data-model="script.model" value="${esc(models.script.model)}" />
                <datalist id="or-models">${modelList.map((m) => `<option value="${esc(m.id)}"></option>`).join('')}</datalist>
              </label>
              <label class="field full">
                <span class="label">Fallback models (in order)</span>
                <input class="input mono" data-model="script.fallbackModels" value="${esc((Array.isArray(models.script.fallbackModels) ? models.script.fallbackModels : []).join(', '))}" placeholder="anthropic/claude-sonnet-5" />
                <span class="hint">Tried automatically when the selected model is rate-limited, overloaded or unavailable. The default model and <span class="mono">anthropic/claude-sonnet-5</span> are always tried last.</span>
              </label>
              <label class="field">
                <span class="label">Temperature</span>
                <input class="input" type="number" step="0.1" min="0" max="2" data-model="script.temperature" value="${esc(models.script.temperature)}" />
              </label>
              <label class="field">
                <span class="label">Max tokens</span>
                <input class="input" type="number" min="256" max="32000" step="128" data-model="script.maxTokens" value="${esc(models.script.maxTokens)}" />
              </label>
            </div>
            <label class="field full mt-2">
              <span class="label">Image-analysis model (vision)</span>
              <input class="input mono" list="or-models" data-model="imageAnalysis.model" value="${esc(models.imageAnalysis?.model || 'google/gemini-3.5-flash-lite')}" placeholder="google/gemini-3.5-flash-lite" />
              <span class="hint">Labels property photos before the script is written. Must accept images.</span>
            </label>
            <div class="flex wrap mt-2">
              <button class="btn btn-sm" data-load-models>${icon('refresh')} Load OpenRouter models</button>
            </div>
          </div>
        </div>

        <div class="card card-pad">
          <div class="admin-section" style="margin-bottom:0">
            <h3>Seedance 2.5 video</h3>
            <div class="sub">Endpoint paths and render defaults. Reference-to-video is the lip-sync path: portrait + narration audio.</div>
            <div class="form-grid">
              <label class="field full">
                <span class="label">Reference (lip-sync) endpoint</span>
                <input class="input mono" data-model="video.referenceEndpoint" value="${esc(video.referenceEndpoint)}" />
              </label>
              <label class="field full">
                <span class="label">Image-to-video endpoint</span>
                <input class="input mono" data-model="video.imageEndpoint" value="${esc(video.imageEndpoint)}" />
              </label>
              <label class="field full">
                <span class="label">Text-to-video endpoint</span>
                <input class="input mono" data-model="video.textEndpoint" value="${esc(video.textEndpoint)}" />
              </label>
              <label class="field">
                <span class="label">Resolution</span>
                <div class="locked-field">${icon('lock')} <span class="mono">480p</span> <span class="tiny faint">locked</span></div>
                <span class="hint">Locked across VITOUR for faster, lower-cost renders.</span>
              </label>
              <label class="field">
                <span class="label">Bitrate</span>
                <select class="select" data-model="video.bitrateMode">
                  ${['standard', 'high'].map((r) => `<option ${video.bitrateMode === r ? 'selected' : ''}>${r}</option>`).join('')}
                </select>
              </label>
              <label class="field">
                <span class="label">Default duration (s)</span>
                <input class="input" type="number" min="4" max="30" data-model="video.duration" value="${esc(video.duration)}" />
              </label>
              <label class="field">
                <span class="label">Aspect ratio</span>
                <select class="select" data-model="video.aspectRatio">
                  ${['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'].map((r) => `<option ${video.aspectRatio === r ? 'selected' : ''}>${r}</option>`).join('')}
                </select>
              </label>
            </div>
          </div>
        </div>

        <button class="btn btn-accent btn-lg btn-block" data-save>${icon('check')} Save all settings</button>
      </div>
    </div>

    <div class="card card-pad mt-4">
      <div class="section-head">
        <h2 class="section-title">Recent provider jobs</h2>
        <button class="btn btn-sm" data-refresh-jobs>${icon('refresh')} Refresh</button>
      </div>
      <div data-jobs><div class="loading-block"><span class="spinner"></span> Loading jobs…</div></div>
    </div>
  `;

  root.querySelector('[data-logout]').addEventListener('click', async () => {
    await api.logout();
    toast('Signed out', 'ok');
    render(root);
  });

  root.querySelector('[data-save]').addEventListener('click', async () => {
    const body = {
      higgsfield: { keyId: val('[data-key="hf-id"]'), keySecret: val('[data-key="hf-secret"]') },
      openrouter: { apiKey: val('[data-key="or-key"]') },
      elevenlabs: { apiKey: val('[data-key="el-key"]') },
      models: {
        script: {
          model: val('[data-model="script.model"]'),
          fallbackModels: val('[data-model="script.fallbackModels"]')
            .split(',')
            .map((model) => model.trim())
            .filter(Boolean),
          temperature: Number(val('[data-model="script.temperature"]')),
          maxTokens: Number(val('[data-model="script.maxTokens"]')),
        },
        imageAnalysis: {
          model: val('[data-model="imageAnalysis.model"]'),
        },
        video: {
          referenceEndpoint: val('[data-model="video.referenceEndpoint"]'),
          imageEndpoint: val('[data-model="video.imageEndpoint"]'),
          textEndpoint: val('[data-model="video.textEndpoint"]'),
          resolution: '480p',
          bitrateMode: val('[data-model="video.bitrateMode"]'),
          duration: Number(val('[data-model="video.duration"]')),
          aspectRatio: val('[data-model="video.aspectRatio"]'),
        },
        voice: {
          model: val('[data-model="voice.model"]'),
          fallbackModels: val('[data-model="voice.fallbackModels"]')
            .split(',')
            .map((model) => model.trim())
            .filter(Boolean),
          voiceId: val('[data-model="voice.voiceId"]'),
          stability: Number(val('[data-model="voice.stability"]')),
          similarityBoost: Number(val('[data-model="voice.similarityBoost"]')),
          style: Number(val('[data-model="voice.style"]')),
          speakerBoost: val('[data-model="voice.speakerBoost"]') !== 'false',
        },
      },
    };
    if (!body.higgsfield.keyId && !body.higgsfield.keySecret) delete body.higgsfield;
    if (!body.openrouter.apiKey) delete body.openrouter;
    if (!body.elevenlabs.apiKey) delete body.elevenlabs;

    const btn = root.querySelector('[data-save]');
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner light"></span> Saving…';
    try {
      await api.saveAdminSettings(body);
      toast('Settings saved', 'ok');
      render(root);
    } catch (err) {
      toast(err.message, 'err');
      btn.disabled = false;
      btn.innerHTML = `${icon('check')} Save all settings`;
    }
  });

  root.querySelectorAll('[data-test]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const which = btn.dataset.test;
      const original = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner"></span> Testing…';
      try {
        const entered = {
          higgsfield: { keyId: val('[data-key="hf-id"]'), keySecret: val('[data-key="hf-secret"]') },
          elevenlabs: val('[data-key="el-key"]'),
          openrouter: val('[data-key="or-key"]'),
        };
        const hasEntered =
          (which === 'higgsfield' && (entered.higgsfield.keyId || entered.higgsfield.keySecret)) ||
          (which !== 'higgsfield' && entered[which]);

        const result =
          which === 'higgsfield'
            ? await api.testHiggsfield(entered.higgsfield)
            : which === 'elevenlabs'
              ? await api.testElevenlabs(entered.elevenlabs)
              : await api.testOpenrouter(entered.openrouter);
        const label = which === 'higgsfield' ? 'Higgsfield' : which === 'elevenlabs' ? 'ElevenLabs' : 'OpenRouter';
        if (result.ok) {
          if (hasEntered) {
            const payload =
              which === 'higgsfield'
                ? { higgsfield: entered.higgsfield }
                : { [which]: { apiKey: entered[which] } };
            try {
              await api.saveAdminSettings(payload);
              toast(`${label} key works and was saved to the server — available on all devices`, 'ok', 7000);
              render(root);
            } catch (saveErr) {
              toast(`${label} key works but could not be saved: ${saveErr.message}`, 'err', 7000);
            }
          } else {
            toast(`${label} saved key works${result.label ? ` (${result.label})` : ''}`, 'ok');
          }
        } else {
          const detail =
            result.reason === 'not_configured'
              ? 'no key is saved yet — enter one above, then test or save'
              : result.reason === 'invalid_key'
                ? 'the provider rejected the key'
                : result.reason === 'invalid_credentials'
                  ? result.message ||
                    'the provider rejected the key pair — check the key ID and secret, or paste the combined value'
                  : result.reason === 'vault_locked'
                    ? result.message || 'the server vault is locked — re-enter the key above'
                    : result.reason === 'incomplete'
                      ? 'provide both the key ID and key secret'
                      : result.message || result.reason || 'unknown error';
          toast(`${label} not working: ${detail}`, 'err', 7000);
        }
      } catch (err) {
        toast(err.message, 'err', 7000);
      } finally {
        btn.disabled = false;
        btn.innerHTML = original;
      }
    })
  );

  root.querySelectorAll('[data-save-key]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.saveKey;
      const label = provider === 'higgsfield' ? 'Higgsfield' : provider === 'elevenlabs' ? 'ElevenLabs' : 'OpenRouter';
      let payload;
      if (provider === 'higgsfield') {
        const keyId = val('[data-key="hf-id"]');
        const keySecret = val('[data-key="hf-secret"]');
        if (!keyId && !keySecret) return toast('Enter the Higgsfield key ID and secret first', 'err');
        if (!keyId || !keySecret) return toast('Higgsfield needs both the key ID and key secret', 'err');
        payload = { higgsfield: { keyId, keySecret } };
      } else {
        const apiKey = val(provider === 'elevenlabs' ? '[data-key="el-key"]' : '[data-key="or-key"]');
        if (!apiKey) return toast(`Enter the ${label} API key first`, 'err');
        payload = { [provider]: { apiKey } };
      }

      const original = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = '<span class="spinner light"></span> Saving…';
      try {
        await api.saveAdminSettings(payload);
        toast(`${label} key saved to the server — available on all devices`, 'ok', 6000);
        render(root);
      } catch (err) {
        toast(err.message, 'err', 7000);
        btn.disabled = false;
        btn.innerHTML = original;
      }
    })
  );

  root.querySelectorAll('[data-clear]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const provider = btn.dataset.clear;
      const label = provider === 'higgsfield' ? 'Higgsfield' : provider === 'elevenlabs' ? 'ElevenLabs' : 'OpenRouter';
      try {
        await api.saveAdminSettings({ clear: [provider] });
        toast(`${label} credentials removed`, 'ok');
        render(root);
      } catch (err) {
        toast(err.message, 'err');
      }
    })
  );

  root.querySelector('[data-load-models]').addEventListener('click', async (btnEvent) => {
    const btn = btnEvent.currentTarget;
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Loading…';
    try {
      const { models: list } = await api.openrouterModels();
      modelList = list;
      const datalist = root.querySelector('#or-models');
      datalist.innerHTML = list
        .filter((m) => !m.outputModalities?.length || m.outputModalities.includes('text'))
        .map((m) => `<option value="${esc(m.id)}">${esc(m.name || '')}</option>`)
        .join('');
      toast(`Loaded ${list.length} models`, 'ok');
    } catch (err) {
      toast(err.message, 'err', 7000);
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  });

  root.querySelector('[data-load-voices]')?.addEventListener('click', async (btnEvent) => {
    const btn = btnEvent.currentTarget;
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Loading…';
    try {
      const { configured, voices } = await api.elevenlabsVoices();
      if (!configured) toast('Save an ElevenLabs API key first, then refresh voices.', 'info', 6000);
      else toast(`Loaded ${voices.length} voice${voices.length === 1 ? '' : 's'}`, 'ok');
      render(root);
    } catch (err) {
      toast(err.message, 'err', 7000);
      btn.disabled = false;
      btn.innerHTML = original;
    }
  });

  root.querySelector('[data-load-el-models]')?.addEventListener('click', async (btnEvent) => {
    const btn = btnEvent.currentTarget;
    const original = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span> Checking…';
    try {
      const result = await api.elevenlabsModels(true);
      if (!result.configured) {
        toast('Save an ElevenLabs API key first, then check models.', 'info', 6000);
      } else {
        elevenlabsModels = result.models || [];
        const entered = val('[data-model="voice.model"]');
        const fallbacks = val('[data-model="voice.fallbackModels"]')
          .split(',')
          .map((model) => model.trim())
          .filter(Boolean);
        const choices = [...new Set([...elevenlabsModels.map((model) => model.id), ...KNOWN_VOICE_MODELS, entered, ...fallbacks])].filter(Boolean);
        const datalist = root.querySelector('#el-model-options');
        if (datalist) {
          datalist.innerHTML = choices
            .map((id) => {
              const found = elevenlabsModels.find((model) => model.id === id);
              return `<option value="${esc(id)}">${esc(found?.name || '')}</option>`;
            })
            .join('');
        }
        const status = root.querySelector('[data-el-model-status]');
        if (status) {
          status.textContent = elevenlabsModels.length
            ? `${elevenlabsModels.length} models available on this key.`
            : 'ElevenLabs returned no models for this key.';
        }
        toast(
          elevenlabsModels.length
            ? `Loaded ${elevenlabsModels.length} ElevenLabs model${elevenlabsModels.length === 1 ? '' : 's'}`
            : 'No ElevenLabs models returned for this key',
          elevenlabsModels.length ? 'ok' : 'err',
          6000
        );
      }
    } catch (err) {
      toast(`Could not load ElevenLabs models: ${err.message}`, 'err', 7000);
    } finally {
      btn.disabled = false;
      btn.innerHTML = original;
    }
  });

  const jobsEl = root.querySelector('[data-jobs]');
  const loadJobs = async () => {
    try {
      const { jobs } = await api.adminJobs();
      if (!jobs.length) {
        jobsEl.innerHTML = '<p class="small muted">No provider jobs recorded yet.</p>';
        return;
      }
      jobsEl.innerHTML = `<table class="table">
        <thead><tr><th>Job</th><th>Mode</th><th>Status</th><th>Model</th><th>Updated</th><th></th></tr></thead>
        <tbody>${jobs
          .slice(0, 25)
          .map(
            (job) => `<tr>
              <td class="mono tiny">${esc(job.id.slice(0, 8))}</td>
              <td class="small">${esc(job.mode)}</td>
              <td>${statusBadge(job.status, { mock: job.mock })}</td>
              <td class="tiny mono truncate" style="max-width:190px" title="${esc(job.endpoint)}">${esc(job.endpoint || '—')}</td>
              <td class="tiny muted">${esc(fmtDateTime(job.updatedAt))}</td>
              <td>${job.videoUrl ? `<a class="btn btn-sm" href="${esc(job.videoUrl)}" target="_blank" rel="noopener">${icon('external')}</a>` : ''}</td>
            </tr>`
          )
          .join('')}</tbody></table>`;
    } catch (err) {
      jobsEl.innerHTML = `<p class="small" style="color:var(--err)">${esc(err.message)}</p>`;
    }
  };
  root.querySelector('[data-refresh-jobs]').addEventListener('click', loadJobs);
  loadJobs();
}

function renderLogin(root) {
  root.innerHTML = `
    <div class="login-wrap">
      <div class="card login-card">
        <div class="login-mark">V</div>
        <h1 class="page-title" style="font-size:28px">Admin access</h1>
        <p class="page-sub" style="margin-top:6px">Sign in to manage provider keys and model versions.</p>
        <form class="stack mt-3" data-form>
          <label class="field">
            <span class="label">Password</span>
            <input class="input" type="password" data-password autocomplete="current-password" placeholder="Admin password" required />
          </label>
          <button class="btn btn-accent btn-block btn-lg" type="submit">${icon('key')} Sign in</button>
          <p class="hint">The password is set with <span class="code">ADMIN_PASSWORD</span> in the server’s <span class="code">.env</span> file. Sessions last 12 hours and are stored in memory.</p>
        </form>
      </div>
    </div>`;

  root.querySelector('[data-form]').addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = root.querySelector('[data-password]');
    const btn = root.querySelector('button[type="submit"]');
    btn.disabled = true;
    try {
      await api.login(input.value);
      toast('Welcome back', 'ok');
      render(root);
    } catch (err) {
      toast(err.message, 'err');
      input.select();
      btn.disabled = false;
    }
  });
}
