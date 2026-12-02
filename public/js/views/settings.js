import {
  api,
  getAppSettings,
  saveAppSettings,
  dbGetAll,
  dbClear,
  toast,
  icon,
  esc,
  downloadText,
  fmtBytes,
  confirmDialog,
  go,
} from '../core.js';

export default async function render(root) {
  const prefs = await getAppSettings();
  let health = null;
  try {
    health = await api.health();
  } catch {
    health = null;
  }

  root.innerHTML = `
    <div class="page-head">
      <div>
        <div class="page-kicker">Workspace</div>
        <h1 class="page-title">Settings</h1>
        <p class="page-sub">Defaults for new tours and the data stored in this browser. Provider keys and model versions live in the admin console so they never touch the client.</p>
      </div>
      <div class="page-actions">
        <button class="btn" data-admin>${icon('shield')} Admin console</button>
      </div>
    </div>

    <div class="grid grid-2">
      <div class="card card-pad">
        <div class="section-head"><h2 class="section-title">Tour defaults</h2></div>
        <div class="form-grid">
          <label class="field">
            <span class="label">Narration language</span>
            <input class="input" data-pref="language" value="${esc(prefs.language)}" />
          </label>
          <label class="field">
            <span class="label">Default scene count</span>
            <input class="input" type="number" min="3" max="12" data-pref="sceneCount" value="${esc(prefs.sceneCount)}" />
          </label>
          <label class="field">
            <span class="label">Seconds per scene</span>
            <input class="input" type="number" min="4" max="30" data-pref="duration" value="${esc(prefs.duration)}" />
          </label>
          <label class="field">
            <span class="label">Video resolution</span>
            <select class="select" data-pref="resolution">
              ${['480p', '720p', '1080p'].map((r) => `<option ${prefs.resolution === r ? 'selected' : ''}>${r}</option>`).join('')}
            </select>
          </label>
          <label class="field full">
            <span class="label">Narration tone</span>
            <input class="input" data-pref="tone" value="${esc(prefs.tone)}" />
          </label>
          <label class="field">
            <span class="label">Aspect ratio</span>
            <select class="select" data-pref="aspectRatio">
              ${['16:9', '9:16', '1:1', '4:3', '3:4', '21:9'].map((r) => `<option ${prefs.aspectRatio === r ? 'selected' : ''}>${r}</option>`).join('')}
            </select>
          </label>
          <label class="field">
            <span class="label">Parallel clip jobs</span>
            <select class="select" data-pref="concurrency">
              <option value="1" ${Number(prefs.concurrency) === 1 ? 'selected' : ''}>1 — safest</option>
              <option value="2" ${Number(prefs.concurrency) === 2 ? 'selected' : ''}>2 — faster</option>
            </select>
          </label>
        </div>
        <div class="flex mt-3">
          <button class="btn btn-accent" data-save-prefs>${icon('check')} Save defaults</button>
          <span class="hint">Applied to new tours. Existing tours keep their own settings.</span>
        </div>
      </div>

      <div class="stack">
        <div class="card card-pad">
          <div class="section-head"><h2 class="section-title">Backend status</h2></div>
          <table class="table">
            <tbody>
              <tr><td>Server</td><td style="text-align:right">${health ? '<span class="key-status ok">online</span>' : '<span class="key-status off">unreachable</span>'}</td></tr>
              <tr><td>Generation mode</td><td style="text-align:right">${health?.mockMode ? '<span class="key-status off">mock</span>' : '<span class="key-status ok">live</span>'}</td></tr>
              <tr><td>Higgsfield keys</td><td style="text-align:right">${health?.higgsfield ? '<span class="key-status ok">configured</span>' : '<span class="key-status off">missing</span>'}</td></tr>
              <tr><td>OpenRouter key</td><td style="text-align:right">${health?.openrouter ? '<span class="key-status ok">configured</span>' : '<span class="key-status off">missing</span>'}</td></tr>
              <tr><td>ElevenLabs voice</td><td style="text-align:right">${health?.elevenlabs ? '<span class="key-status ok">configured</span>' : '<span class="key-status off">mock silence</span>'}</td></tr>
              <tr><td>ffmpeg stitching</td><td style="text-align:right">${health?.ffmpeg ? '<span class="key-status ok">available</span>' : '<span class="key-status off">not installed</span>'}</td></tr>
            </tbody>
          </table>
          ${health?.mockMode ? '<div class="callout mock mt-2">Mock mode is active, so video generation returns simulated jobs and no provider is billed. Add keys in the admin console to go live.</div>' : ''}
        </div>

        <div class="card card-pad">
          <div class="section-head"><h2 class="section-title">Local data</h2></div>
          <p class="small muted mb-2">Tours, properties, presenters and uploads are stored in this browser (IndexedDB). Export a backup before clearing site data.</p>
          <div class="stack" style="gap:8px">
            <div class="export-actions">
              <button class="btn" data-export>${icon('download')} Export backup</button>
              <button class="btn" data-import>${icon('upload')} Import backup</button>
              <button class="btn btn-danger" data-reset>${icon('trash')} Clear all data</button>
            </div>
            <input type="file" accept="application/json" data-import-file class="hidden" />
            <span class="hint" data-storage>Calculating local storage…</span>
          </div>
        </div>
      </div>
    </div>
  `;

  root.querySelector('[data-admin]').addEventListener('click', () => go('/admin'));

  const saveBtn = root.querySelector('[data-save-prefs]');
  const collectPrefs = () => ({
    language: root.querySelector('[data-pref="language"]').value.trim() || 'English',
    sceneCount: Number(root.querySelector('[data-pref="sceneCount"]').value) || 6,
    duration: Number(root.querySelector('[data-pref="duration"]').value) || 8,
    tone: root.querySelector('[data-pref="tone"]').value.trim() || 'warm, confident, conversational host',
    resolution: root.querySelector('[data-pref="resolution"]').value,
    aspectRatio: root.querySelector('[data-pref="aspectRatio"]').value,
    concurrency: Number(root.querySelector('[data-pref="concurrency"]').value) || 1,
  });

  saveBtn.addEventListener('click', async () => {
    const next = collectPrefs();
    next.sceneCount = Math.min(12, Math.max(3, next.sceneCount));
    next.duration = Math.min(30, Math.max(4, next.duration));
    await saveAppSettings(next);
    toast('Defaults saved', 'ok');
  });

  // Storage estimate + counts.
  (async () => {
    const el = root.querySelector('[data-storage]');
    const [projects, properties, agents] = await Promise.all([
      dbGetAll('projects'),
      dbGetAll('properties'),
      dbGetAll('agents'),
    ]);
    let estimate = '';
    if (navigator.storage?.estimate) {
      const { usage } = await navigator.storage.estimate();
      estimate = usage ? ` Using ${fmtBytes(usage)}.` : '';
    }
    el.textContent = `${projects.length} tours · ${properties.length} properties · ${agents.length} presenters.${estimate}`;
  })();

  root.querySelector('[data-export]').addEventListener('click', async () => {
    const [projects, properties, agents, settings] = await Promise.all([
      dbGetAll('projects'),
      dbGetAll('properties'),
      dbGetAll('agents'),
      dbGetAll('settings'),
    ]);
    const backup = {
      app: 'vitour',
      version: 1,
      exportedAt: new Date().toISOString(),
      projects,
      properties,
      agents,
      settings,
    };
    downloadText(`vitour-backup-${new Date().toISOString().slice(0, 10)}.json`, JSON.stringify(backup, null, 2), 'application/json');
  });

  const fileInput = root.querySelector('[data-import-file]');
  root.querySelector('[data-import]').addEventListener('click', () => fileInput.click());
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files?.[0];
    fileInput.value = '';
    if (!file) return;
    try {
      const data = JSON.parse(await file.text());
      if (!data || data.app !== 'vitour') throw new Error('This is not a VITOUR backup file');
      const ok = await confirmDialog({
        title: 'Import this backup?',
        message: 'Matching records are overwritten and new ones are added. Existing records not in the backup are kept.',
        confirmLabel: 'Import',
      });
      if (!ok) return;
      const { dbPut } = await import('../core.js');
      let count = 0;
      for (const store of ['projects', 'properties', 'agents', 'settings']) {
        for (const item of data[store] || []) {
          if (item && item.id) {
            await dbPut(store, item);
            count += 1;
          }
        }
      }
      toast(`Imported ${count} records`, 'ok');
      render(root);
    } catch (err) {
      toast(`Import failed: ${err.message}`, 'err');
    }
  });

  root.querySelector('[data-reset]').addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: 'Clear all local data?',
      message: 'Every tour, property, presenter and setting in this browser will be deleted. Export a backup first if you need it.',
      confirmLabel: 'Clear everything',
      danger: true,
    });
    if (!ok) return;
    for (const store of ['projects', 'properties', 'agents', 'settings', 'media']) {
      await dbClear(store);
    }
    toast('Local data cleared', 'ok');
    render(root);
  });
}
