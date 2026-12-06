import {
  dbGetAll,
  dbDelete,
  newProject,
  saveProject,
  getAppSettings,
  projectStats,
  deriveStatus,
  statusBadge,
  fmtRelative,
  esc,
  icon,
  go,
  toast,
  confirmDialog,
  emptyState,
} from '../core.js';

export default async function render(root) {
  const [projects, properties, agents] = await Promise.all([
    dbGetAll('projects'),
    dbGetAll('properties'),
    dbGetAll('agents'),
  ]);

  const propertyMap = new Map(properties.map((p) => [p.id, p]));
  const sorted = [...projects].sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

  const counts = {
    total: projects.length,
    active: projects.filter((p) => ['generating', 'paused', 'ready'].includes(deriveStatus(p))).length,
    completed: projects.filter((p) => deriveStatus(p) === 'completed').length,
    assets: properties.length + agents.length,
  };

  root.innerHTML = `
    <div class="page-head">
      <div>
        <div class="page-kicker">Studio</div>
        <h1 class="page-title">Your tour dashboard</h1>
        <p class="page-sub">Every project, presenter and listing in one place. Pause a generation, close the tab, and pick it up exactly where you left off.</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-accent btn-lg" data-new-project>${icon('plus')} New tour</button>
      </div>
    </div>

    <div class="stats">
      <div class="stat accent">
        <div class="stat-label">Projects</div>
        <div class="stat-value">${counts.total}</div>
        <div class="stat-foot">${counts.active} in progress</div>
      </div>
      <div class="stat">
        <div class="stat-label">Completed</div>
        <div class="stat-value">${counts.completed}</div>
        <div class="stat-foot">ready to export</div>
      </div>
      <div class="stat">
        <div class="stat-label">Presenters</div>
        <div class="stat-value">${agents.length}</div>
        <div class="stat-foot">reusable profiles</div>
      </div>
      <div class="stat">
        <div class="stat-label">Properties</div>
        <div class="stat-value">${properties.length}</div>
        <div class="stat-foot">listing database</div>
      </div>
    </div>

    <div class="toolbar">
      <div class="search">
        ${icon('search')}
        <input class="input" placeholder="Search tours…" data-search />
      </div>
      <div class="flex wrap" data-filter-group>
        ${['all', 'draft', 'ready', 'generating', 'paused', 'completed']
          .map(
            (f, i) =>
              `<button class="btn btn-sm ${i === 0 ? 'btn-primary' : ''}" data-filter="${f}">${f[0].toUpperCase() + f.slice(1)}</button>`
          )
          .join('')}
      </div>
    </div>

    <div id="project-grid">
      ${
        sorted.length
          ? `<div class="projects">${sorted.map((p) => projectCard(p, propertyMap)).join('')}</div>`
          : emptyState({
              iconName: 'film',
              title: 'No tours yet',
              message: 'Create your first AI video tour. Add a property, choose a presenter, write the script and generate lip-synced clips.',
              action: `<button class="btn btn-accent" data-new-project>${icon('plus')} Create a tour</button>`,
            })
      }
    </div>
  `;

  root.querySelectorAll('[data-new-project]').forEach((btn) =>
    btn.addEventListener('click', async () => {
      const { id, ...settings } = await getAppSettings();
      const project = newProject({ script: { settings, scenes: [] } });
      await saveProject(project);
      go(`/project/${project.id}`);
    })
  );

  // Search + status filters.
  const grid = root.querySelector('#project-grid');
  let filter = 'all';
  let query = '';

  const apply = () => {
    const cards = [...grid.querySelectorAll('[data-project-card]')];
    let visible = 0;
    cards.forEach((card) => {
      const matchFilter = filter === 'all' || card.dataset.status === filter;
      const matchQuery = !query || card.dataset.search.includes(query);
      const show = matchFilter && matchQuery;
      card.classList.toggle('hidden', !show);
      if (show) visible += 1;
    });
    const empty = grid.querySelector('[data-filter-empty]');
    if (empty) empty.classList.toggle('hidden', visible > 0);
  };

  root.querySelector('[data-search]')?.addEventListener('input', (e) => {
    query = e.target.value.trim().toLowerCase();
    apply();
  });

  root.querySelectorAll('[data-filter]').forEach((btn) =>
    btn.addEventListener('click', () => {
      filter = btn.dataset.filter;
      root.querySelectorAll('[data-filter]').forEach((b) => b.classList.toggle('btn-primary', b === btn));
      apply();
    })
  );

  const ensureFilterEmpty = () => {
    if (grid.querySelector('[data-filter-empty]')) return;
    const div = document.createElement('div');
    div.dataset.filterEmpty = '1';
    div.className = 'empty hidden';
    div.innerHTML = `<div class="empty-icon">${icon('search')}</div><h3>No matching tours</h3><p>Try a different search or status filter.</p>`;
    grid.appendChild(div);
  };
  ensureFilterEmpty();

  // Card actions (delegated).
  grid.addEventListener('click', async (e) => {
    const openBtn = e.target.closest('[data-open-project]');
    if (openBtn) return go(`/project/${openBtn.dataset.openProject}`);

    const deleteBtn = e.target.closest('[data-delete-project]');
    if (deleteBtn) {
      const id = deleteBtn.dataset.deleteProject;
      const project = projects.find((p) => p.id === id);
      const ok = await confirmDialog({
        title: 'Delete this tour?',
        message: `“${project?.title || 'Untitled tour'}” and its clips will be removed from the shared workspace for every device. This cannot be undone.`,
        confirmLabel: 'Delete tour',
        danger: true,
      });
      if (!ok) return;
      await dbDelete('projects', id);
      toast('Tour deleted', 'ok');
      render(root);
    }
  });
}

function projectCard(project, propertyMap) {
  const property = propertyMap.get(project.propertyId);
  const status = deriveStatus(project);
  const stats = projectStats(project);
  const cover = property?.photos?.[0];
  const search = `${project.title || ''} ${property?.address || ''} ${property?.title || ''}`.toLowerCase();

  return `<article class="project-card" data-project-card data-status="${esc(status)}" data-search="${esc(search)}">
    <div class="project-cover">
      ${cover ? `<img src="${cover}" alt="" />` : `<div class="placeholder">${esc((project.title || 'T')[0].toUpperCase())}</div>`}
      ${statusBadge(status)}
      <div class="progress"><span style="width:${stats.percent}%"></span></div>
    </div>
    <div class="project-body">
      <div class="between" style="align-items:flex-start">
        <div class="grow">
          <div class="project-title truncate">${esc(project.title || 'Untitled tour')}</div>
          <div class="project-meta">
            ${property ? `${icon('home')} ${esc(property.address || property.title)}` : 'No property selected'}
          </div>
        </div>
      </div>
      <div class="project-meta">
        <span>${stats.total} scene${stats.total === 1 ? '' : 's'}</span>
        <span>&middot;</span>
        <span>${stats.done}/${stats.total} clips</span>
        <span>&middot;</span>
        <span>${esc(fmtRelative(project.updatedAt))}</span>
      </div>
      <div class="project-foot">
        <span class="date">Step ${(() => {
          const raw = Math.min(7, Math.max(1, Number(project.step) || 1));
          return project.uiVersion >= 2 ? raw : (raw >= 3 ? Math.min(7, raw + 1) : raw);
        })()} of 7</span>
        <div class="flex" style="gap:6px">
          <button class="btn btn-sm btn-danger btn-icon" data-delete-project="${project.id}" title="Delete tour">${icon('trash')}</button>
          <button class="btn btn-sm btn-primary" data-open-project="${project.id}">Open ${icon('right')}</button>
        </div>
      </div>
    </div>
  </article>`;
}
