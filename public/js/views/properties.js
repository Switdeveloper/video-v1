import {
  dbGetAll,
  dbDelete,
  fmtDate,
  esc,
  icon,
  toast,
  confirmDialog,
  emptyState,
} from '../core.js';
import { propertyModal } from '../forms.js';

export default async function render(root) {
  const properties = (await dbGetAll('properties')).sort((a, b) =>
    String(b.updatedAt || b.createdAt).localeCompare(String(a.updatedAt || a.createdAt))
  );

  root.innerHTML = `
    <div class="page-head">
      <div>
        <div class="page-kicker">Database</div>
        <h1 class="page-title">Properties</h1>
        <p class="page-sub">Every listing needs a detailed description and specs — this is the source material the scriptwriter uses. Photos double as scene reference images.</p>
      </div>
      <div class="page-actions">
        <button class="btn btn-accent btn-lg" data-add>${icon('plus')} Add property</button>
      </div>
    </div>
    <div class="toolbar">
      <div class="search">
        ${icon('search')}
        <input class="input" placeholder="Search listings…" data-search />
      </div>
      <span class="small muted" data-count>${properties.length} listing${properties.length === 1 ? '' : 's'}</span>
    </div>
    <div id="property-grid">
      ${
        properties.length
          ? `<div class="grid grid-3" data-cards>${properties.map(card).join('')}</div>`
          : emptyState({
              iconName: 'home',
              title: 'No properties yet',
              message: 'Add your first listing with a rich description, specs and photos. You can reuse it across as many tours as you like.',
              action: `<button class="btn btn-accent" data-add>${icon('plus')} Add property</button>`,
            })
      }
    </div>
  `;

  const add = async () => {
    const created = await propertyModal();
    if (created) render(root);
  };
  root.querySelectorAll('[data-add]').forEach((btn) => btn.addEventListener('click', add));

  const search = root.querySelector('[data-search]');
  search?.addEventListener('input', () => {
    const query = search.value.trim().toLowerCase();
    let visible = 0;
    root.querySelectorAll('[data-property-card]').forEach((el) => {
      const show = !query || el.dataset.search.includes(query);
      el.classList.toggle('hidden', !show);
      if (show) visible += 1;
    });
    const count = root.querySelector('[data-count]');
    if (count) count.textContent = `${visible} listing${visible === 1 ? '' : 's'}`;
  });

  root.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit]');
    if (editBtn) {
      const property = properties.find((p) => p.id === editBtn.dataset.edit);
      if (!property) return;
      const updated = await propertyModal(property);
      if (updated) render(root);
      return;
    }

    const deleteBtn = e.target.closest('[data-delete]');
    if (deleteBtn) {
      const property = properties.find((p) => p.id === deleteBtn.dataset.delete);
      if (!property) return;
      const ok = await confirmDialog({
        title: 'Delete this property?',
        message: `“${property.title}” will be removed from the shared workspace. Tours that already reference it keep their saved script.`,
        confirmLabel: 'Delete property',
        danger: true,
      });
      if (!ok) return;
      await dbDelete('properties', property.id);
      toast('Property deleted', 'ok');
      render(root);
    }
  });
}

function card(property) {
  const cover = property.photos?.[0];
  const specs = [
    property.beds ? `${esc(property.beds)} bd` : '',
    property.baths ? `${esc(property.baths)} ba` : '',
    property.sqft ? `${esc(property.sqft)} sq ft` : '',
    property.year ? `Built ${esc(property.year)}` : '',
  ].filter(Boolean);

  return `<article class="card" data-property-card data-search="${esc(
    `${property.title} ${property.address} ${property.description} ${(property.features || []).join(' ')}`.toLowerCase()
  )}">
    <div class="project-cover">
      ${cover ? `<img src="${cover}" alt="" />` : `<div class="placeholder">${icon('home')}</div>`}
      ${property.price ? `<span class="badge" style="background:rgba(20,16,14,.72);color:#fff;border:0">${esc(property.price)}</span>` : ''}
    </div>
    <div class="card-pad" style="padding:16px;display:flex;flex-direction:column;gap:9px">
      <div class="between" style="align-items:flex-start">
        <div class="grow">
          <div style="font-family:var(--serif);font-size:18px;line-height:1.25">${esc(property.title)}</div>
          <div class="small muted truncate">${esc(property.address || 'No address')}</div>
        </div>
      </div>
      ${specs.length ? `<div class="flex wrap" style="gap:5px">${specs.map((s) => `<span class="chip">${s}</span>`).join('')}</div>` : ''}
      <p class="small muted" style="display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden">${esc(property.description || '')}</p>
      <div class="between" style="margin-top:auto;padding-top:10px;border-top:1px solid var(--line)">
        <span class="tiny faint">${esc(fmtDate(property.updatedAt || property.createdAt))}</span>
        <div class="flex" style="gap:5px">
          <button class="btn btn-sm btn-icon btn-danger" data-delete="${property.id}" title="Delete">${icon('trash')}</button>
          <button class="btn btn-sm" data-edit="${property.id}">${icon('edit')} Edit</button>
        </div>
      </div>
    </div>
  </article>`;
}
