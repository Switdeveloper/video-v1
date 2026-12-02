import { api, currentRoute, esc, icon, toast } from './core.js';
import dashboard from './views/dashboard.js';
import properties from './views/properties.js';
import agents from './views/agents.js';
import settingsView from './views/settings.js';
import admin from './views/admin.js';
import project from './views/project.js';

const NAV = [
  { path: '/', label: 'Dashboard', icon: 'dashboard', view: dashboard, title: 'Dashboard' },
  { path: '/properties', label: 'Properties', icon: 'home', view: properties, title: 'Properties' },
  { path: '/agents', label: 'Presenters', icon: 'users', view: agents, title: 'Presenters' },
  { path: '/settings', label: 'Settings', icon: 'settings', view: settingsView, title: 'Settings' },
  { path: '/admin', label: 'Admin', icon: 'shield', view: admin, title: 'Admin console' },
];

const appRoot = document.getElementById('app');
let cleanup = null;
let renderToken = 0;

function shell() {
  appRoot.innerHTML = `
    <div class="topbar">
      <div class="flex" style="gap:9px">
        <div class="brand-mark" style="width:30px;height:30px;font-size:17px;border-radius:9px">V</div>
        <strong style="font-family:var(--serif);letter-spacing:.05em">VITOUR</strong>
      </div>
      <span class="grow"></span>
      <button class="btn btn-sm btn-icon" data-mobile-admin title="Admin">${icon('shield')}</button>
    </div>
    <aside class="sidebar">
      <div class="brand">
        <div class="brand-mark">V</div>
        <div>
          <div class="brand-name">VITOUR</div>
          <div class="brand-tag">AI Video Studio</div>
        </div>
      </div>
      <nav class="nav" aria-label="Main navigation">
        <div class="nav-label">Workspace</div>
        ${NAV.slice(0, 3)
          .map(
            (item) => `<button class="nav-item" data-nav="${item.path}">${icon(item.icon)}<span>${item.label}</span></button>`
          )
          .join('')}
        <div class="nav-label">System</div>
        ${NAV.slice(3)
          .map(
            (item) => `<button class="nav-item" data-nav="${item.path}">${icon(item.icon)}<span>${item.label}</span></button>`
          )
          .join('')}
      </nav>
      <div class="sidebar-foot">
        <div class="backend-card" data-health>
          <div class="backend-row"><span class="dot warn"></span> Checking backend…</div>
        </div>
      </div>
    </aside>
    <main class="main">
      <div class="view" id="view"></div>
    </main>
  `;

  appRoot.querySelectorAll('[data-nav]').forEach((btn) =>
    btn.addEventListener('click', () => {
      const path = btn.dataset.nav;
      if (currentRoute() === path) renderRoute();
      else window.location.hash = `#${path}`;
    })
  );
  appRoot.querySelector('[data-mobile-admin]')?.addEventListener('click', () => {
    window.location.hash = '#/admin';
  });
}

function setActiveNav(path) {
  appRoot.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.nav === path);
  });
}

function resolveRoute() {
  const path = currentRoute();
  if (path === '/') return { def: NAV[0], params: {} };
  const exact = NAV.find((item) => item.path === path);
  if (exact) return { def: exact, params: {} };

  const projectMatch = path.match(/^\/project\/([^/]+)$/);
  if (projectMatch) {
    return {
      def: { ...NAV[0], view: project, title: 'Tour', path: '/' },
      params: { id: decodeURIComponent(projectMatch[1]) },
    };
  }
  return { def: NAV[0], params: {} };
}

async function renderRoute() {
  const token = ++renderToken;
  const { def, params } = resolveRoute();

  setActiveNav(def.path);
  document.title = `${def.title} · VITOUR`;

  const oldView = document.getElementById('view');
  const viewEl = document.createElement('div');
  viewEl.className = 'view';
  viewEl.id = 'view';
  if (oldView) oldView.replaceWith(viewEl);
  else appRoot.querySelector('.main')?.appendChild(viewEl);

  if (typeof cleanup === 'function') {
    try {
      cleanup();
    } catch (err) {
      console.warn('[vitour] view cleanup failed', err);
    }
  }
  cleanup = null;

  viewEl.innerHTML = `<div class="loading-block"><span class="spinner"></span> Loading…</div>`;

  try {
    const result = await def.view(viewEl, params);
    if (token !== renderToken) {
      if (typeof result === 'function') result();
      return;
    }
    cleanup = typeof result === 'function' ? result : null;
  } catch (err) {
    if (token !== renderToken) return;
    console.error('[vitour] route failed', err);
    viewEl.innerHTML = `<div class="empty" style="margin-top:8vh">
      <div class="empty-icon">${icon('alert')}</div>
      <h3>Something went wrong</h3>
      <p>${esc(err.message || 'Unexpected error')}</p>
      <button class="btn btn-accent" data-retry>Reload the view</button>
    </div>`;
    viewEl.querySelector('[data-retry]')?.addEventListener('click', renderRoute);
  }

  window.scrollTo(0, 0);
}

async function refreshHealth() {
  const el = appRoot.querySelector('[data-health]');
  if (!el) return;
  try {
    const health = await api.health();
    const mode = health.mockMode ? 'Mock mode' : 'Live generation';
    el.innerHTML = `
      <div class="backend-row"><span class="dot ${health.ok ? 'ok' : 'err'}"></span> Server ${health.ok ? 'online' : 'offline'}</div>
      <div class="backend-row"><span class="dot ${health.mockMode ? 'warn' : 'ok'}"></span> ${mode}</div>
      <div class="backend-row"><span class="dot ${health.higgsfield ? 'ok' : 'err'}"></span> Higgsfield ${health.higgsfield ? 'ready' : 'keys missing'}</div>
      <div class="backend-row"><span class="dot ${health.ffmpeg ? 'ok' : 'warn'}"></span> ffmpeg ${health.ffmpeg ? 'available' : 'not installed'}</div>
    `;
  } catch {
    el.innerHTML = `<div class="backend-row"><span class="dot err"></span> Server unreachable</div>
      <div class="backend-row"><span class="dot"></span> Start it with <span class="mono">npm start</span></div>`;
  }
}

async function boot() {
  shell();
  await renderRoute();
  refreshHealth();
  setInterval(refreshHealth, 60000);

  window.addEventListener('hashchange', renderRoute);
  window.addEventListener('beforeunload', () => {
    try {
      cleanup?.();
    } catch {
      /* noop */
    }
  });

  window.addEventListener('unhandledrejection', (event) => {
    const message = event.reason?.message || 'Unexpected error';
    if (/Failed to fetch|NetworkError/i.test(message)) return;
    console.error('[vitour] unhandled rejection', event.reason);
    toast(message, 'err', 6000);
  });
}

boot();
