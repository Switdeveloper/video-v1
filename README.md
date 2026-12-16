# VITOUR — AI real-estate video studio

VITOUR turns a property listing and a presenter profile into a narrated, lip-synced walkthrough video. It is a self-hosted Node/Express app with a vanilla-JS front end — no build step, no CDN, and no API keys in the browser.

> **Local-only project.** This repository is prepared for local review. Nothing has been pushed.

---

## What it does

| Requirement | How VITOUR handles it |
| --- | --- |
| Voice input | Generate narration from the script with **ElevenLabs**, record it in the browser (PCM → WAV), or upload WAV/MP3/M4A/WebM. Audio is normalised to 24 kHz mono WAV and trimmed to 30 s. |
| Accent matching | The presenter’s own recording is measured for pitch, pace, pauses and tone; ElevenLabs settings are tuned per presenter so the clone keeps their accent and rhythm instead of a generic AI narrator voice. An optional AI listening pass compares the clone back to the real sample. |
| Model management | Admin console switches the OpenRouter script model, the ElevenLabs voice/model, and the Seedance video endpoints/render defaults. Provider keys are encrypted at rest in `data/vault.json` (AES-256-GCM) and never leave the server. |
| HD lip-synced video | Higgsfield **Seedance 2.5 reference-to-video** receives the presenter portrait + narration audio. Scenes can be toggled between lip-sync and property b-roll. |
| Automatic stitching | Completed clips are concatenated server-side with ffmpeg (stream-copy first, 720p re-encode fallback). |
| History + pause/resume | Tours are saved in the shared server workspace, so every device sees the same history. Generation runs as a resumable queue — pause closes the polling loop, running provider jobs continue, and resume picks them up. |
| Presenter profiles | Portrait, name, role, biography, delivery notes and an optional voice input. Upload an audio sample or record directly in the browser; the server routes it to ElevenLabs instant voice cloning and assigns the returned voice ID to the presenter. |
| Property database | Detailed description, specs, price, features, notes and photos; the description is the script source material. |
| Interactive narration | Scriptwriter produces room-by-room first-person walkthroughs with questions, transitions and concrete selling points from the listing. |
| Image-aware script planning | Before writing the script, VITOUR can analyze property photos, suggest which room/area each image shows, let you correct the labels, and then assign the right image to each scene. |

---

## Quick start

Requirements:

- **Node.js 18.17+** (tested on Node 22)
- **ffmpeg** for final stitching (optional — everything else works without it)
- A modern Chromium/Firefox/Safari browser

```bash
npm install
cp .env.example .env
# edit .env: set ADMIN_PASSWORD and APP_SECRET
npm start
```

Open <http://127.0.0.1:8787>. The app boots in **mock mode** when no Higgsfield keys are present, so you can build a tour, record narration and exercise the queue without spending credits.

### Enable real generation

1. Sign in at `/#/admin` with `ADMIN_PASSWORD`.
2. Paste your Higgsfield **key ID** and **key secret** (from the Higgsfield console). You can also paste the combined `key-id:secret` value into either field; VITOUR splits and validates the pair before saving.
3. Add an **ElevenLabs** key for AI narration, choose a default voice, and optionally add an **OpenRouter** key for AI-written scripts. The default script model is `anthropic/claude-sonnet-5`, a premium high-capability model chosen for complex spatial reasoning; change it in the admin console if you want a different model.
4. Test each connection, save, and reload.

Keys can also be supplied through `.env` on first run; the admin console is the preferred way to rotate them.

**Keys are server-wide, not browser-local.** Saving a key (with **Save key**, **Test & save**, or **Save all settings**) writes it to the encrypted vault at `data/vault.json` on the server. Every device that opens the same VITOUR URL loads those masked key statuses from the server and can edit them in `/#/admin`. Tours, properties, presenters and workspace defaults are stored on the server too (`data/appdata.json`), so the same workspace appears on every device — no per-browser copy to sync.

### ElevenLabs model selection and fallback

In **Admin → ElevenLabs**, the **Model** field accepts any model ID your plan allows, such as `eleven_v4`, `eleven_v3` or `eleven_multilingual_v2`. Press **Check models** to load the catalogue from `GET /v1/models` for the saved key; the picker shows what is actually available.

If the selected model is blocked, retired or not included in the plan, VITOUR reads the provider error and retries automatically. It tries the comma-separated **Fallback models** list, then its built-in chain, and always ends with `eleven_multilingual_v2` (the default). The generated sample and every AI voiceover report which model was used and when a fallback happened, so the choice is visible instead of silent. Keep `eleven_multilingual_v2` at the end of the list for the widest compatibility.

### Opening the app from another device

`127.0.0.1` means "this machine". On a phone or laptop it points at the phone/laptop, not at the server. The app also binds to `127.0.0.1` by default (`HOST`), so it only accepts local connections.

**Recommended — SSH tunnel.** Keeps the app private and gives the browser a secure `localhost` origin, so microphone recording works:

```bash
# Run on your own device, keep the session open
ssh -N -L 8787:127.0.0.1:8787 <server-user>@<server-ip>
```

Then open <http://127.0.0.1:8787> on your device.

**Same-LAN access.** Set `HOST=0.0.0.0` in `.env`, restart, allow TCP 8787 in the host firewall, and browse to `http://<server-lan-ip>:8787`. A cloud VM also needs the port opened in its security group.

> Exposing the app directly is risky: the main API has no user login, so anyone who can reach it can spend your provider credits. Prefer the SSH tunnel, or put the app behind HTTPS and authentication (Caddy/nginx) before opening a port.

Browsers only allow microphone capture on `localhost` or HTTPS. Over plain `http://<lan-ip>` narration recording is blocked — upload an audio file instead, or use the tunnel/HTTPS.

---

## Environment variables

| Variable | Purpose |
| --- | --- |
| `PORT` | HTTP port (default `8787`). |
| `HOST` | Bind address (default `127.0.0.1`). Keep local unless you put auth/TLS in front. |
| `ADMIN_PASSWORD` | Admin console password. **Change the default.** |
| `APP_SECRET` | 32+ random characters used to derive the vault encryption key. If omitted, one is generated into `data/.appsecret`. |
| `HF_API_KEY_ID` / `HF_API_KEY_SECRET` | Optional first-run Higgsfield credentials. |
| `ELEVENLABS_API_KEY` | Optional first-run ElevenLabs key for AI narration. |
| `OPENROUTER_API_KEY` | Optional first-run script key. |
| `MOCK_MODE` | `true` forces simulated generation even with provider keys. |
| `IMAGE_ANALYSIS_MODEL` | Optional OpenRouter vision model for property-photo labeling (default from admin/model registry, fallback to a Gemini flash vision model). |
| `DATA_DIR` | Storage root for uploads, stitched files, jobs, media metadata, shared workspace data (`appdata.json`) and the vault (default `./data`). |
| `OPENROUTER_BASE` | Override the OpenRouter API base (default `https://openrouter.ai/api/v1`). |
| `HIGGSFIELD_BASE` | Override the Higgsfield API base (default `https://api.higgsfield.ai`). |
| `ELEVENLABS_BASE` | Override the ElevenLabs API base (default `https://api.elevenlabs.io`). |
| `VOICE_ANALYSIS_MODEL` | Optional OpenRouter audio model for **AI accent check** (default `qwen/qwen3.8-omni-flash`). |

`data/` contains private uploads and encrypted credentials and is git-ignored.

---

## The tour workflow

1. **Property** — pick or create a listing. Detailed description and specs are required; photos become reference images. The new-property dialog accepts all of the listing photos in one picker action.
2. **Presenter** — pick a presenter profile or render b-roll only. Lip-sync needs a clear front-facing portrait.
3. **Images** — entering the step automatically analyzes every property photo and sorts it into horizontal category rows such as Kitchen, Living room, Dining room, Interior, Exterior, Garage, Pool and Office. Rows are ordered by **scene priority** (exterior → living spaces → private rooms → outdoor areas), and the numbered priority list at the top shows the exact order used to pre-assign scene image references. Every thumbnail has a label dropdown with the built-in keyword list, your saved custom categories and **Custom…** for a one-off tag; labels never fall back to “Other.” The **Saved image categories** panel lets you save custom categories such as **Gym**, **Laundry room** or **Rooftop** once in the shared workspace settings: each saved category appears in every image’s label menu across all projects, can be removed with its × chip (photos already using it keep their label), and is sent to image analysis so the vision model can classify matching photos by that exact name instead of forcing them into Interior. A custom label typed on a thumbnail also has a **Save category** button to reuse it. **Save and continue** locks the segmentation and pre-assigns scene groups for the script.
4. **Script** — set the global configuration at the top: video style (**your custom styles only**), render resolution (**480p by default**, with a user-selectable menu for 720p, 1080p and 4K), scene count, seconds per scene, language, tone and the premium script model. Default video styles (Walkthrough, Sales pitch, Rental and Timestamped sequence) are **disabled**: the system executes exclusively using your configured custom style and its designated prompt, generation is blocked until a custom style is created and selected, and no built-in style prompt is ever injected. Rendering defaults to 480p for faster, lower-cost output; pick a higher resolution in the menu when you want it (it renders slower and costs more). The **Presenter visibility** toggle is a hard override: when off, the presenter face never appears in any output — every scene renders as empty-room b-roll, no portrait reference is sent, per-scene lip-sync switches are disabled, the negative prompt’s “unless the presenter is on camera” exception is stripped, and script generation writes detached third-person voiceover with the presenter explicitly forbidden. When on, the presenter appears in lip-sync scenes (per-scene switches still refine individual scenes); the Presenter step’s lip-sync switch stays in sync. The config card’s **Instruction prompt** panel displays the designated prompt of the selected custom style. Choosing **+ New custom style…** adds your own video style with a name and a custom instruction prompt; custom styles are saved in the shared workspace settings, are the only entries in the style picker, and their designated prompt stays editable (and deletable) in the Instruction prompt panel. That prompt — and only that prompt — is sent with every script generation, and the response is reported under the `custom` style. Every prompt is combined with a fixed continuity directive: strict narrative continuity across all scenes, synthesising every assigned category from exterior to interior into one cohesive tour, with each segment explicitly referencing the previous space and describing fluid, continuous camera movements. Optional additional behavioral rules can be layered on top via the **How you want the script written** field. VITOUR aggregates the labelled images into scene groups by **balanced category allocation**: the distinct categories are divided evenly across the configured scenes (per-scene categories = available categories ÷ total scenes, differing by at most one, with remainder categories going to the last scenes so the first scene is never front-loaded), and each scene receives exactly that subset — every clip gets equal visual coverage. Categories keep walkthrough order within the division (exterior → living spaces → private rooms → outdoor living), and each scene group lists its categories as chips. Every photo is identified individually as **Image N — Label** in the plan, review, scene galleries and clip cards, so duplicate room labels stay distinguishable. Each scene has a **Reference categories** row: toggle a category to move all of its photos into that scene and out of every other scene, so unrelated rooms are never grouped together. The assignment matrix also supports drag/drop, add, move and remove. **Review plan** shows the final grouping before **Generate script**; after a script exists the review/regenerate shortcut is omitted, and a **Generate all script** button right after the Scene image groups regenerates the whole tour narration in one click (each scene also keeps its own regenerate action). Generation is a **backend-controlled sequential pipeline — one clip after another, with no mock mode**: pressing **Generate all script** sends the approved plan once to `POST /api/script/sequence`, and the server alone iterates clips 1 through N, awaiting each clip's generation before initiating the next (no concurrent calls). Before every payload reaches the script writer, the server **dynamically filters the image array to exclusively contain the exact images attached to that clip** — the presenter portrait plus the first three room photos for a presenter clip, or one room photo for b-roll — stripping every other scene's images, extra images from the same scene group, and their indexes. **State continuity** is maintained server-side: clip N−1's trailing state — its final camera vector and its exact last narration line — is passed as clip N's initial state input, so each clip opens from precisely where the previous one ended. The server streams a **per-clip status event** for every transition (“Writing clip 2 of 4…” → “Clip 2 Complete”), and the studio saves and displays each clip the moment its completion event arrives: the scene list is visible for the whole run, the clip being written shows a live **Writing clip n of N…** state, queued clips show **Queued**, and each finished clip’s narration and approved images appear in place before the next clip starts. Clicking **Generate all script** on an existing script immediately switches to the Script section with a live progress banner, disables the button with its current stage, and then regenerates every clip in the same one-after-another order. References are strict end to end: a clip displays its assigned group, but the script writer and video agent are scoped to **only the exact images attached to that clip** — the portrait plus the first three room photos for a presenter clip, or the first room photo for b-roll. Extra approved photos from the same scene group are never named in the script or video prompt and are never sent to the renderer. There is no positional fallback, so an unreferenced photo is never shown in its gallery, preview, timeline or renderer payload, and a clip with no approved references shows a placeholder and refuses to render instead of substituting a random photo. If a later clip fails, the clips already written are kept and the error is reported with the clip number to resume from. There is no local/mock script fallback: without a configured OpenRouter key (or with `MOCK_MODE=true`) generation fails loudly instead of substituting invented scenes. Generation is governed by the designated style prompt plus the continuity directive: one progressive tour from the exterior through the interior to a strong summary and call to action, with consistent tone and no fragmented or repetitive descriptions. Every scene’s visual direction must explicitly name every attached reference image individually, must never name an image that is not attached to that clip, and must never invent furniture, fixtures, structures, views or finishes that are not in the photos — this is what removes the “AI look.” Narration is fitted to each scene’s duration at roughly 2.4 spoken words per second, and short model output is expanded rather than truncated. Each generated scene shows its narration with the approved reference images in a single row directly underneath, plus **Important details** (must-show features taken from the photos), **Visual direction**, a **Negative prompt** guardrail list, camera move, duration, a per-clip script model, and its own **Regenerate script** action on every scene. The full prompt handed to the video agent is previewable per scene and carries only the exact attached images by **Image N — Label** (the portrait plus first three room photos for presenter clips, one room photo for b-roll), their categories, the important details once, the camera hand-off from the previous space without truncation, the negative constraints, and — on presenter scenes — the presenter portrait as the identity reference, explicit subject direction (walking naturally, entering from the previous space, continuing toward the next), a continuous eye-level gimbal follow camera, and the walk-in/speech/tail timing — so the renderer receives a strictly scoped, complete brief. Regenerating a scene after the first one receives the current previous and next scene results, preserves the approved image group, the important details and the negative guardrails, explicitly references the previous space, and continues that exact camera path. Every script call (full generation and per-clip regeneration) also opens with a **HIGH-PRIORITY CONTEXT** block that the writer must apply before anything else: your instruction (custom style prompt, additional rules, and per-stage instructions) at the highest priority, then **every attached reference of every clip** identified individually as Image N — Label together with its categories, must-show details and negatives, then a **summary of the past** — every earlier scene's room, narration summary, categories, details and camera, deliberately without earlier image numbers so they cannot leak into the next clip — so the walkthrough continues the accumulated story without restarting or repeating it. Scene image groups, the final review, script cards and clip cards label the first group **START CLIP** and the last **END CLIP** (a single-scene tour is labelled START + END CLIP), and the same labels are sent to the writer, who opens the tour on the START clip and lands the summary and call to action on the END clip. Clicking **Regenerate script** on any clip (or **Generate all script**) **auto-deletes the old script first** — the clip's narration and visual direction are cleared in the UI and storage, any rendered clip is marked stale, and the old words are never sent to the writer — then a completely fresh narration is written from the approved references, categories, your instructions and the summary of the past; approved photo groups, categories, important details and negatives are preserved.
5. **Voice** — generate AI narration with ElevenLabs, record in the browser, or upload one take per scene. Recordings auto-stop at 30 s; uploads are trimmed. The presenter clone is used automatically when available, otherwise the studio voice, so no provider choice is needed in the script step. A **Walkthrough timing** card sets the silent **walk-in before speech** and **walk-out after speech** used for presenter scenes. The voiceover is padded with that silence server-side and the clip is timed to the padded track, so the presenter can enter the room, speak while walking, and settle before the cut. B-roll scenes keep the narration length only. Bulk generation only fills scenes that are still missing audio.
6. **Generate** — clips render **strictly one after another**: the queue submits the next clip only after the previous one has finished, each clip card displays the moment its render completes (tagged *Generating now*, *Up next · Clip n of N*, then *Generated · Clip n of N*), and a per-card **Generate clip** waits its turn behind any clip already rendering instead of running in parallel. Run the queue with pause/resume and per-scene retry/cancel. Every clip card also has its own **Generate clip** / **Regenerate clip** button for an independent render. Clip cards list the scene’s reference categories and every approved image by **Image N — Label**, plus the selected voice provider and the effective clip length as a whole number of seconds (rounded up so narration is never shortened); presenter cards also show the walk-in and tail breakdown, and the presenter portrait appears as the first labeled reference (**Presenter ref — name**) in both the Script-step scene galleries and the clip-card reference row, mirroring the order sent to the renderer. Presenter scenes send the portrait plus the scene’s first three approved room photos (the four-reference limit) to Seedance reference mode so the presenter walks through the actual space: the prompt sets a continuous eye-level gimbal follow shot, names the previous space they enter from and the next space they move toward, keeps the presenter centred in frame, and forbids cuts, orbits and visible crew. B-roll scenes stay empty of people and use the property photo only. The edit button opens inline controls for room, narration, important details, visual direction, negative prompt, camera, whole-second duration and primary reference image. Editing marks the clip stale until you regenerate just that clip. Mock jobs finish without a video file.
7. **Export** — stitch clips into one MP4, download individual clips, export the script or the full project JSON.

### Per-stage instructions

Every step accepts its own free-form instruction card, saved with the project:

- **Property** — what to emphasise or avoid about the listing; applied to script generation.
- **Presenter** — delivery, pace, energy and point of view; applied to script generation.
- **Images** — extra context for ambiguous photos; sent to the image analyser.
- **Script** — the **How you want the script written** field, combined with the designated style prompt and continuity directive.
- **Voice** — delivery and pronunciation notes; applied to script generation and carried into narration.
- **Generate** — director notes appended to every clip’s video-agent prompt.
- **Export** — production notes saved with the project and included in the downloaded script.

The script call also receives every prior-stage note under **USER INSTRUCTIONS BY STAGE**, so the AI respects the instructions given throughout the flow rather than only in the Script step.

Project history, properties, presenters and preferences are stored on the server in `data/appdata.json`, so every device opening the same URL shares them. Use **Settings → Export backup** for an offline copy. If the browser still holds data from the old browser-only build, **Settings → Old browser data found → Move to server** imports it once and removes the local copy.

### Presenter voice cloning

In **Presenters → Add presenter** (or **Edit**), the optional **Voice input** field sits directly below the biography. Two capture options are available:

- **Upload audio** — WAV, MP3, M4A or WebM up to 25 MB. Read 10–60 seconds of natural speech.
- **Record direct** — records from the device microphone and converts the take to 24 kHz mono WAV. Recording auto-stops at 60 seconds. Browsers only expose the microphone on secure origins, so this option requires HTTPS or `localhost`. On a plain-HTTP address such as `http://179.236.79.200:8787` the modal explains the restriction and points to **Upload audio** instead.

As soon as the sample is submitted the modal shows an explicit receipt with the file name, duration/size and a **Sample received** badge. The server saves the audio under `data/uploads/` and sends it to `POST /v1/voices/add` on ElevenLabs (instant voice cloning). The returned voice ID is written to `presenter.voiceId`, and the presenter card shows **Cloned voice**. That ID is used automatically on every `/api/tts` call and therefore on the Seedance lip-sync render; no manual voice selection is needed.

Once cloning succeeds, VITOUR automatically synthesizes a short test line with the cloned voice through ElevenLabs and shows an inline player in the receipt. Edit the sample text if needed, listen to the result, and press **Regenerate sample** as many times as you like before saving. If the voice does not match, re-record or upload a cleaner sample and clone it again; the old test sample is cleared when the voice ID changes.

If no ElevenLabs key is configured, or cloning fails, the sample and receipt are still kept. Add/fix the key in the admin console and use **Clone voice** on the presenter to retry without re-recording. The manual **ElevenLabs voice** field remains as an override and fallback.

### Accent and delivery matching

A clone can copy the timbre and still sound like a generic AI narrator. VITOUR therefore measures the presenter’s real recording and tunes the clone to it. For the best result, record **30–60 seconds** of natural speech with no music or background noise; short samples lose accent detail.

After cloning, the receipt shows **Accent & delivery match** with:

- measured pitch (median and range), syllables per second, pause ratio, brightness and dynamics;
- a short delivery description such as “low crisp voice, naturally varied pitch movement, measured pace”;
- the tuned ElevenLabs settings (`stability`, `similarity boost`, `style`, speaker boost), which are saved on the presenter and used for the test sample and every later AI voiceover for that presenter.

**Re-check delivery** re-measures the saved sample. **AI accent check** is the optional listening pass: it sends the real recording and the generated clone to an OpenRouter audio model, which reports the accent/dialect, whether it sounds like the same speaker, accent match, an AI-style risk score, what differs and what to change. The AI check needs an OpenRouter key with audio credit; the measured delivery profile still works without it.

The **test sample match** score compares the clone back to the real recording on pitch, pitch movement, pace, brightness and pauses. It is an acoustic similarity check, not a biometric identity verification. If the score is low, regenerate after editing the sample text or reclone from a longer, cleaner recording; the tuned settings are already applied.

The AI listening model defaults to `qwen/qwen3.8-omni-flash` and falls back to `google/gemini-3.6-flash`. Override it with `VOICE_ANALYSIS_MODEL` if needed.

---

## How lip-sync works

For a presenter scene the server submits:

```
POST /bytedance/seedance-2.5/reference-to-video
{
  "image_urls": ["<presenter portrait>", "<room photo>"],
  "audio_urls": ["<padded narration wav>"],
  "prompt": "<subject, camera and walkthrough direction>",
  "duration": 10,
  "resolution": "480p",
  "aspect_ratio": "16:9",
  "bitrate_mode": "high",
  "generate_audio": true
}
```

The first image is the presenter portrait (identity reference); the room photo supplies the real architecture, furniture, finishes and view. Local uploads are first pushed to Higgsfield's presigned storage (`/files/generate-upload-url` then `PUT`), and the returned public URLs are used for generation. The app polls the provider's `status_url`; terminal states are `completed`, `failed`, `nsfw` and `canceled`.

Notes:

- The narration track can come from ElevenLabs (`POST /api/tts`), a browser recording, or an uploaded file. ElevenLabs returns mono 24 kHz PCM, which the server wraps as a WAV before generation.
- Before upload, the server pads the narration with silence for the walk-in and tail and trims it to the requested clip length, so lip movement starts when the presenter enters and the last word is never cut. Every clip duration is a **whole number of seconds**: the effective length (narration plus walk-in plus tail, or the narration length for b-roll) is rounded up to the next integer inside the 4–30 second window on the scene, Voice step, Generate clips cards and provider payload, and `/api/video` enforces the same whole-second rule server-side.
- Accepted source types include JPEG/PNG/WebP for images and WAV for audio. The browser converts recordings/uploads to WAV before uploading.
- Seedance accepts short audio references; VITOUR enforces **2–30 seconds** per clip and a **4–30 second** duration window.
- Lip-sync quality depends heavily on a sharp, front-facing portrait with an unobstructed mouth and a clean narration track.
- Provider errors and moderation results are surfaced per scene so one failure does not abort the tour.

---

## Architecture

```
server/
  index.js       Express app, auth, media, jobs, routes, static SPA
  store.js       encrypted vault, model registry, jobs, media, shared workspace data
  higgsfield.js  Seedance submit/status/cancel/upload adapter
  elevenlabs.js  TTS + instant voice cloning adapter
  voiceprofile.js local accent/delivery measurement and clone comparison
  accent.js      optional AI audio listening check via OpenRouter
  openrouter.js  chat-completions proxy
  script.js      prompt construction, JSON normalisation, mock scripts
  stitch.js      ffmpeg concat + re-encode fallback
public/
  index.html     app shell
  css/app.css    design system
  js/app.js      hash router + shell
  js/core.js     API client, shared storage, UI primitives
  js/voice.js    WAV recorder and audio conversion
  js/forms.js    property/presenter dialogs
  js/views/      dashboard, properties, agents, project wizard, settings, admin
data/            runtime storage (git-ignored)
```

### API routes

| Method | Route | Purpose |
| --- | --- | --- |
| `GET` | `/api/health` | Server, provider and ffmpeg status. |
| `GET` | `/api/config` | Public render defaults and feature flags. |
| `GET` | `/api/data` | Export every shared workspace collection. |
| `GET`/`DELETE` | `/api/data/:collection` | List or clear projects, properties, agents or settings. |
| `GET`/`PUT`/`DELETE` | `/api/data/:collection/:id` | Read, upsert or delete one workspace record. |
| `POST` | `/api/data/:collection/bulk` | Upsert many records (backup import). |
| `POST` | `/api/media` | Multipart media upload (60 MB limit). |
| `POST` | `/api/presenter-voice` | Upload a presenter sample; saves it and, when configured, clones it with ElevenLabs. |
| `POST` | `/api/presenter-voice/:mediaId/clone` | Retry cloning a previously saved presenter sample. |
| `POST` | `/api/voice/analyze` | Measure a presenter sample (pitch, pace, pauses, tone), compare it with a generated clone, and optionally run the AI accent check (`ai: true`). |
| `GET` | `/api/script/models` | OpenRouter text-model catalogue for script/model pickers (no admin login). |
| `POST` | `/api/analyze-images` | Analyze property photos and suggest room/area labels (vision model; falls back to editable suggestions). Accepts `customCategories` (e.g. `["Gym"]`) so saved custom categories are included in the vision prompt, filename fallback and returned labels alongside the built-in room keywords. |
| `POST` | `/api/script` | Generate one clip with the live model (no mock fallback — errors are returned instead). Focused calls (`options.focus`) are server-side scoped to exactly the images attached to that clip (presenter: portrait + first three room photos; b-roll: the first room photo) before reaching the writer. Supports `options.model`, `options.imagePlan`, the approved `options.scenePlan` (every clip's references + categories, labelled START/END), `options.pastScenes`/`options.pastSummary` (summary of the clips already generated) and `options.focus` for single-clip regeneration (the old narration is treated as auto-deleted and never reused). |
| `POST` | `/api/script/sequence` | **Backend sequential pipeline** (Server-Sent Events). The server iterates the approved `options.scenePlan` clips 1..N strictly one at a time, dynamically filtering each payload's image array to only that clip's attached images (presenter: portrait + first three room photos; b-roll: the first room photo), passing clip N−1's trailing state (final camera vector + last narration line) as clip N's initial state, and streaming `{type:'clip-start',message:'Writing clip n of N...'}` → `{type:'clip-complete',message:'Clip n Complete',scene}` events so the UI displays each clip as it is generated. Errors stream as `{type:'error',completed,scenes}` keeping already-written clips. |
| `POST` | `/api/tts` | Synthesize narration with ElevenLabs (mock silence when unconfigured). |
| `GET` | `/api/voices` | ElevenLabs voice catalogue (empty when unconfigured). |
| `POST` | `/api/video` | Submit a generation job. |
| `GET` | `/api/jobs/:id` | Poll a job (also advances provider status). |
| `POST` | `/api/jobs/:id/cancel` | Cancel a provider job. |
| `POST` | `/api/stitch` | Concatenate clip URLs with ffmpeg. |
| `POST` | `/api/admin/login` · `logout` · `GET session` | Admin session (HttpOnly, SameSite=Strict, 12 h). |
| `GET`/`PUT` | `/api/admin/settings` | Masked key status, model registry, key updates. |
| `POST` | `/api/admin/test/higgsfield` · `/test/openrouter` · `/test/elevenlabs` | Credential checks. |
| `GET` | `/api/admin/openrouter/models` | Model catalogue for the admin datalist. |
| `GET` | `/api/admin/elevenlabs/voices` | Voice catalogue for the admin picker. |
| `GET` | `/api/admin/elevenlabs/models` | Models available to the saved ElevenLabs key (plan-aware). |
| `GET` | `/api/admin/jobs` | Recent jobs. |

Admin credentials are never included in any response — only masked suffixes and booleans.

---

## Security notes

- API keys are encrypted at rest with AES-256-GCM. The key is derived from `APP_SECRET` (or a generated `data/.appsecret`).
- The browser talks only to the local server. There are no third-party scripts, fonts or CDNs.
- CSP, `X-Frame-Options: DENY`, `nosniff` and a restrictive permissions policy are set on every response.
- Uploads are type-checked against an allow-list and size-capped.
- Admin login is rate-limited (10 attempts / 15 minutes per IP), uses timing-safe comparison, and issues an in-memory session cookie.
- This is a single-user local tool. If you expose it beyond localhost, put it behind HTTPS and a reverse proxy with its own access control. Workspace data (`projects`, `properties`, `agents`, `settings`) is shared by everyone who can reach the URL; the admin password protects provider keys and model settings, not the workspace itself.

---

## Troubleshooting

**Microphone doesn’t work / “Microphone blocked on this address”** — browsers only expose `getUserMedia` on secure origins: HTTPS, `http://localhost` or `http://127.0.0.1`. A public address such as `http://179.236.79.200:8787` is not a secure origin, even though the server is reachable. Options:

1. **Upload audio** (recommended, no setup). Record a voice memo with the phone or computer’s native recorder and upload the file; it follows the same ElevenLabs cloning path.
2. **Chrome/Edge flag** (keeps the same origin and browser data). Open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, add `http://179.236.79.200:8787`, set it to **Enabled**, relaunch the browser, then reload the page.
3. **Use localhost** through an SSH tunnel from your computer: `ssh -L 8787:127.0.0.1:8787 newuser@179.236.79.200`, then open `http://127.0.0.1:8787`.
4. **Serve the app over HTTPS** behind a reverse proxy with a trusted certificate.

Projects, presenters, properties and settings now live on the server, so switching between `http://179.236.79.200:8787`, `http://127.0.0.1:8787` and an HTTPS tunnel no longer changes which data you see. If a browser still has records from the old browser-only version, open **Settings → Old browser data found → Move to server** once.

**Scripts are generic** — mock mode is active. Add an OpenRouter key in the admin console and test it.

**AI voice creates silence or is disabled** — without an ElevenLabs key the studio writes silent placeholder WAVs in mock mode. Once live video is configured, add an ElevenLabs key in the admin console (or set `ELEVENLABS_API_KEY`) so the AI voice buttons are enabled. Check that the presenter’s optional voice ID belongs to the same ElevenLabs account.

**The selected ElevenLabs model is blocked** — models such as `eleven_v4` may not be enabled on every plan. Press **Check models** in the admin console to see the catalogue for your key, or leave the model field on `eleven_multilingual_v2`. If a model is rejected, VITOUR automatically retries the fallback list and reports the model actually used in the sample status/toast.

**The clone still sounds like generic AI instead of the presenter** — use a 30–60 second clean recording, then press **Re-check delivery** so the presenter’s pitch/pace settings are applied, and regenerate the test sample. Keep `style` at `0` and similarity high; the tuned values are stored on the presenter. **AI accent check** needs OpenRouter audio credit and will say so instead of failing silently.

**AI accent check says it needs audio credit** — OpenRouter audio models require a small balance/limit (the API may require at least $0.50 available for audio). Raise the key limit or add credit, then press **AI accent check** again. The measured delivery profile and tuned ElevenLabs settings continue to work without it.

**Presenter voice sample says “Sample received” but not “Voice cloned”** — the audio was saved but ElevenLabs was unavailable or rejected the sample. Add a valid key and press **Clone voice** in the presenter editor. Use a clean, single-speaker recording of at least a few seconds; instant cloning works best with 30–60 seconds of speech.

**“ffmpeg is not installed” (HTTP 501)** — install ffmpeg and restart the server:

```bash
sudo apt-get install -y ffmpeg     # Debian/Ubuntu
brew install ffmpeg                # macOS
```

No sudo? Install a static build into a directory on `PATH` (for example `~/.local/bin`):

```bash
cd /tmp && curl -fLO https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz
tar -xJf ffmpeg-release-amd64-static.tar.xz
install -m 755 ffmpeg-*-amd64-static/{ffmpeg,ffprobe} ~/.local/bin/
```

Restart the server after installing so the availability check runs again.

Individual clips can still be downloaded.

**A clip fails immediately** — open the scene card error. Common causes: no presenter portrait, missing narration for a lip-sync scene, unsupported audio, provider moderation, or an out-of-range duration.

**Stitching fails on mixed clips** — VITOUR retries with a 720p re-encode, which requires `libx264`/`aac` in your ffmpeg build.

**Admin password lost** — update `ADMIN_PASSWORD` in `.env` and restart. Sessions are in memory, so everyone is logged out.

**Vault cannot be decrypted** — `APP_SECRET` changed or `data/.appsecret` was removed. The admin console shows a “Saved provider keys are locked” banner instead of silently dropping them. Restore the previous secret, or re-enter each provider key in `/#/admin` to create a fresh vault. Back up `data/.appsecret` with `data/vault.json`; either one alone cannot recover the keys.

---

## Development

```bash
npm run dev     # node --watch
npm run check   # syntax check the server modules
npm test        # credential/vault regression tests
```

There is no bundler. The front end is native ES modules served from `public/`.

---

## Known limits

- Workspace data is stored in `data/appdata.json` on the server. Back up `data/` and use **Settings → Export backup** for a portable copy.
- The workspace has no per-user accounts. Anyone who can open the VITOUR URL can read and edit tours, properties and presenters. The admin password only protects provider keys and model settings.
- Stitched videos and uploaded media live under `data/` on the server and are not automatically garbage-collected.
- Mock mode intentionally produces jobs without video files, so stitching is unavailable until real generation is configured.
- Provider pricing, content moderation and model availability are controlled by Higgsfield, ElevenLabs and OpenRouter. AI narration is billed per character by ElevenLabs; bulk generation only fills scenes that lack audio.
