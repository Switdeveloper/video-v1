import {
  dbGetAll,
  dbDelete,
  esc,
  icon,
  toast,
  confirmDialog,
  emptyState,
  fmtDate,
} from '../core.js';
import { agentModal } from '../forms.js';

export default async function render(root) {
  const agents = (await dbGetAll('agents')).sort((a, b) =>
    String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt))
  );

  root.innerHTML = `
    <div class="page-head">
      <div>
        <div class="page-kicker">Database</div>
        <h1 class="page-title">Presenters</h1>
        <p class="page-sub">Presenter portraits drive the lip-synced shots. Their bio and delivery notes teach the scriptwriter how each host actually speaks.</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-accent btn-lg" data-add>${icon('plus')} Add presenter</button>
      </div>
    </div>
    <div class="toolbar">
      <div class="search">
        ${icon('search')}
        <input class="input" placeholder="Search presenters…" data-search />
      </div>
      <span class="small muted" data-count>${agents.length} presenter${agents.length === 1 ? '' : 's'}</span>
    </div>
    <div id="agent-grid">
      ${
        agents.length
          ? `<div class="grid grid-3" data-cards>${agents.map(card).join('')}</div>`
          : emptyState({
              iconName: 'users',
              title: 'No presenters yet',
              message: 'Create a presenter profile with a clear front-facing portrait, a short biography and delivery notes. Use it across your whole portfolio.',
              action: `<button class="btn btn-accent" data-add>${icon('plus')} Add presenter</button>`,
            })
      }
    </div>
  `;

  const add = async () => {
    const created = await agentModal();
    if (created) render(root);
  };
  root.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', add));

  const search = root.querySelector('[data-search]');
  search?.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    root.querySelectorAll('[data-agent-card]').forEach((el) => {
      const show = !query || el.dataset.search.includes(query);
      el.classList.toggle('hidden', !show);
      if (show) visible += 1;
    });
    const count = root.querySelector('[data-count]');
    if (count) count.textContent = `${visible} presenter${visible === 1 ? '' : 's'}`;
  });

  root.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) {
      const agent = agents.find((a) => a.id === editBtn.dataset.edit);
      if (!agent) return;
      const updated = await agentModal(agent);
      if (updated) render(root);
      return;
    }

    const deleteBtn = e.target.closest('[data-delete]');
    if (deleteBtn) {
      const agent = agents.find((a) => a.id === deleteBtn.dataset.delete);
      if (!agent) return;
      const ok = await confirmDialog({
        title: 'Delete this presenter?',
        message: `“${agent.name}” will be removed from the shared workspace. Existing tours keep their saved scripts and clips.`,
        confirmLabel: 'Delete presenter',
        danger: true,
      });
      if (!ok) return;
      await dbDelete('agents', agent.id);
      toast('Presenter deleted', 'ok');
      render(root);
    }
  });
}

function card(agent) {
  return `<article class="card card-pad" data-agent-card data-search="${esc(
    `${agent.name} ${agent.role} ${agent.bio}`.toLowerCase()
  )}" style="display:flex;flex-direction:column;gap:12px">
    <div class="flex" style="gap:13px;align-items:flex-start">
      ${agent.image ? `<img class="avatar xl" src="${agent.image}" alt="${esc(agent.name)}" />` : `<div class="avatar xl" style="display:grid;place-content:center;color:var(--faint)">${icon('user')}</div>`}
      <div class="grow">
        <div style="font-family:var(--serif);font-size:19px;line-height:1.2">${esc(agent.name)}</div>
        <div class="small" style="color:var(--brand);font-weight:650">${esc(agent.role || 'Presenter')}</div>
        ${agent.voiceStyle ? `<div class="tiny muted mt-1">${esc(agent.voiceStyle)}</div>` : ''}
        <div class="mt-1">
          ${
            agent.voiceClone?.status === 'cloned'
              ? '<span class="badge completed">Cloned voice</span>'
              : agent.voiceSample
                ? '<span class="badge processing">Voice sample saved</span>'
                : agent.voiceId
                  ? '<span class="badge ready">Custom voice</span>'
                  : '<span class="badge draft">Default voice</span>'
          }
        </div>
      </div>
    </div>
    <p class="small muted" style="display:-webkit-box;-webkit-line-clamp:4;-webkit-box-orient:vertical;overflow:hidden">${esc(agent.bio || '')}</p>
    <div class="between" style="margin-top:auto;padding-top:10px;border-top:1px solid var(--line)">
      <span class="tiny faint">${esc(fmtDate(agent.updatedAt || agent.createdAt))}</span>
      <div class="flex" style="gap:5px">
        <button class="btn btn-sm btn-icon btn-danger" data-delete="${agent.id}" title="Delete">${icon('trash')}</button>
        <button class="btn btn-sm" data-edit="${agent.id}">${icon('edit')} Edit</button>
      </div>
    </div>
  </article>`;
}
