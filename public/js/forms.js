/* Reusable create/edit dialogs for properties and presenter profiles. */

import {
  api,
  openModal,
  dbPut,
  uid,
  esc,
  toast,
  fileToDataUrl,
  icon,
} from './core.js';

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
        : '<div class="hint">No photos yet. The first photo becomes the cover/reference image.</div>';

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
          <div class="between">
            <span class="label">Photos</span>
            <button type="button" class="btn btn-sm" data-add-photos>${icon('upload')} Add photos</button>
          </div>
          <input type="file" accept="image/*" multiple data-photo-input class="hidden" />
          <div class="photo-grid" data-photo-grid>${photoGrid()}</div>
          <span class="hint">Used for scene reference images and the project cover. Images are resized and stored locally.</span>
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

        const repaint = () => {
          grid.innerHTML = photoGrid();
          grid.querySelectorAll('[data-remove-photo]').forEach((btn) => {
            btn.addEventListener('click', () => {
              value.photos.splice(Number(btn.dataset.removePhoto), 1);
              repaint();
            });
          });
        };
        repaint();

        root.querySelector('[data-add-photos]').addEventListener('click', () => fileInput.click());
        fileInput.addEventListener('change', async () => {
          const files = [...(fileInput.files || [])];
          fileInput.value = '';
          for (const file of files) {
            try {
              const dataUrl = await fileToDataUrl(file, 1600, 0.85);
              value.photos.push(dataUrl);
            } catch (err) {
              toast(`Could not read ${file.name}: ${err.message}`, 'err');
            }
          }
          repaint();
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

export async function agentModal(existing = null) {
  let voices = [];
  try {
    voices = (await api.voices())?.voices || [];
  } catch {
    voices = [];
  }

  return new Promise((resolve) => {
    const value = existing
      ? { ...existing }
      : {
          id: uid(),
          name: '',
          role: 'Listing agent',
          bio: '',
          voiceStyle: '',
          voiceId: '',
          image: '',
          createdAt: new Date().toISOString(),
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
              <span class="hint">A clear front-facing portrait works best for lip-sync. Stored locally.</span>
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
        const fileInput = root.querySelector('[data-image-input]');

        const repaint = () => {
          preview.innerHTML = value.image ? `<img src="${value.image}" alt="Presenter" />` : icon('user');
          const remove = root.querySelector('[data-remove-image]');
          if (remove) remove.classList.toggle('hidden', !value.image);
        };

        root.querySelector('[data-add-image]').addEventListener('click', () => fileInput.click());
        root.querySelector('[data-remove-image]')?.addEventListener('click', () => {
          value.image = '';
          repaint();
        });
        fileInput.addEventListener('change', async () => {
          const file = fileInput.files?.[0];
          fileInput.value = '';
          if (!file) return;
          try {
            value.image = await fileToDataUrl(file, 900, 0.88);
            repaint();
          } catch (err) {
            toast(`Could not read that image: ${err.message}`, 'err');
          }
        });

        root.querySelector('[data-cancel]').addEventListener('click', () => {
          close();
          resolve(null);
        });

        root.querySelector('[data-save]').addEventListener('click', async () => {
          const name = readField(root, 'name');
          const bio = readField(root, 'bio');
          if (!name) return toast('Give the presenter a name', 'err');
          if (!value.image) return toast('Upload a presenter portrait', 'err');
          if (!bio) return toast('Add a short biography for context', 'err');

          Object.assign(value, {
            name,
            role: readField(root, 'role'),
            bio,
            voiceStyle: readField(root, 'voiceStyle'),
            voiceId: readField(root, 'voiceId'),
            updatedAt: new Date().toISOString(),
          });
          await dbPut('agents', value);
          close();
          toast(existing ? 'Presenter updated' : 'Presenter saved', 'ok');
          resolve(value);
        });
      },
      onClose: () => resolve(null),
    });
  });
}
