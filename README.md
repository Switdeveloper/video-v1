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
| HD lip-synced video | Higgsfield **Seedance 2.5 reference-to-video** receives the presenter portrait, the sub-clip's START/END anchor photos and the narration audio. Scenes can be toggled between lip-sync and property b-roll. |
| Anchor-paired sub-clips | Multi-image scenes split into sequential 5–8s sub-clips, each with explicit START/END image anchors, one stabilized camera motion, a concise visual write-up and a short narration beat timed to close as the transition finishes. |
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

### OpenRouter script model fallback

In **Admin → Script model**, the **Fallback models (in order)** field accepts comma-separated OpenRouter model IDs. Script generation and per-sub-clip **Regenerate** try the selected model first, then that fallback list, then the server default model, and finally `anthropic/claude-sonnet-5`. The last model is retried once after a short delay if it fails transiently.

This matters most with `:free` OpenRouter models, whose shared upstream pool can return HTTP 429 `Provider returned error` / “temporarily rate-limited upstream” even when your key has quota. VITOUR now includes the provider’s real explanation in the error message, automatically falls back to the next model when a model is rate-limited, overloaded or unavailable, and reports which model wrote the clip. If every model fails, the sub-clip’s previous script is restored instead of being lost.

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
4. **Script** — set the global configuration at the top: video style (**your custom styles only**), render resolution (**480p by default**, with a user-selectable menu for 720p, 1080p and 4K), scene count, sub-clip duration (**5–8 whole seconds**, default **5s**), language, tone and the premium script model. Default video styles (Walkthrough, Sales pitch, Rental and Timestamped sequence) are **disabled**: the system executes exclusively using your configured custom style and its designated prompt, generation is blocked until a custom style is created and selected, and no built-in style prompt is ever injected. Rendering defaults to 480p for faster, lower-cost output; pick a higher resolution in the menu when you want it (it renders slower and costs more). The **Presenter visibility** toggle is a hard override: when off, the presenter face never appears in any output — every sub-clip renders as empty-room b-roll, no portrait reference is sent, per-scene lip-sync switches are disabled, the negative prompt’s “unless the presenter is on camera” exception is stripped, and script generation writes detached third-person voiceover with the presenter explicitly forbidden. When on, the presenter appears in lip-sync scenes (per-scene switches still refine individual scenes); the Presenter step’s lip-sync switch stays in sync. The config card’s **Instruction prompt** panel displays the designated prompt of the selected custom style. Choosing **+ New custom style…** adds your own video style with a name and a custom instruction prompt; custom styles are saved in the shared workspace settings, are the only entries in the style picker, and their designated prompt stays editable (and deletable) in the Instruction prompt panel. That prompt — and only that prompt — is sent with every script generation, and the response is reported under the `custom` style. Every prompt is combined with a fixed continuity directive: strict narrative continuity across all sub-clips, synthesising every assigned category from exterior to interior into one cohesive tour, with each segment explicitly referencing the previous space and describing fluid, continuous camera movements. Optional additional behavioral rules can be layered on top via the **How you want the script written** field.

   **System instruction.** Script generation runs on a built-in **Default** system instruction that is property- and presenter-agnostic: it defines sub-clip pacing (5–8s beats), explicit START/END anchor pairs, one stabilized motion per sub-clip, spatial lock, presenter integrity (exact appearance and fitted suit/outfit from the portrait), motion continuity and anti-warp constraints. Use the selector to switch between the built-in **Default** instruction (shown read-only) and **Custom**: a custom instruction replaces only the narrative/persona text and is saved to the project and shared workspace settings with **Save instruction**; **Reset to default** clears it and restores the read-only built-in instruction. Mandatory guardrails (valid JSON only, anchored photos are the only source of truth, no invented furniture or images, no spatial warping, presenter consistency, no on-screen text, narration word budget, sequential continuity, no camera crew) are always appended after either instruction and cannot be overridden. Every script call also injects dynamic context alongside the active instruction: the property brief, presenter identity/delivery, room/scene images and categories, sub-clip index of total, START/END anchor references and duration.

   **Anchor-paired sub-clips.** VITOUR assigns scene groups by **sequential image allocation**: the ordered image list (category priority order, then image order inside each category) is split into contiguous, non-overlapping slices across the configured scenes. When **Number of Images per Scene** is set, scenes are chunked at that size (the final scene takes any remainder; when the 12-scene cap forces fewer scenes, the extra images spread across the scene slices with any uneven remainder in the last scenes), and otherwise all images are balanced across the scene count. With two images per scene, Scene 1 owns images 0 and 1, Scene 2 owns images 2 and 3, and so on — every image belongs to exactly one scene and no pair crosses a scene boundary. Categories keep walkthrough order and each scene group lists its categories as chips. Every photo is identified individually as **Image N — Label** in the plan, review, scene galleries and clip cards, so duplicate room labels stay distinguishable. Each scene has a **Reference categories** row: toggle a category to move all of its photos into that scene and out of every other scene, so unrelated rooms are never grouped together. The assignment matrix lets you rearrange images freely before generating the script: drag a thumbnail onto another image to insert it before/after (or into another scene), use the **← / →** position buttons on each thumbnail, or add, move and remove images from the menus. The final plan review and the scene galleries after generation expose the same reorder controls, and every reorder rebuilds the scene’s sub-clips in the new image order (position 1 opens the scene and seeds the first anchor pair). Every scene group splits into mutually exclusive anchor-paired sub-clips: a one-image scene becomes one hold sub-clip (img1 → img1), a two-image scene one pair (img1 → img2), a three-image scene one pair plus a hold (img1 → img2, img3 → img3), and a four-image scene two pairs (img1 → img2, img3 → img4) — the sub-clip count is `ceil(images.length / 2)` and no image is reused by two pairs. Each sub-clip has an explicit **START anchor** and **END anchor**, a whole-second duration locked to **5–8s** (rounded up then clamped), a brief **Visual write-up** focused strictly on that anchor pair, and its own short **Narration** line with a live word-budget badge timed to close as the camera finishes the transition. Scene-wide settings (room, presenter switch, important details, negative prompt, camera move, script model) stay on the scene and apply to all of its sub-clips. **Review plan** shows the final groups and every START → END anchor pair before **Generate script**. Each sub-clip editor can change its anchors, duration (clamped 5–8s), visual write-up and narration in place, and every sub-clip has its own copy action and **Regenerate sub-clip** button. Regenerating one sub-clip rewrites only that sub-clip and preserves the rest of the tour; **Generate all script** regenerates every sub-clip of the tour in one click.

   Generation is a **backend-controlled sequential pipeline — one sub-clip after another, with no mock mode**: pressing **Generate script** / **Generate all script** sends the approved nested plan once to `POST /api/script/sequence`, and the server expands it into flat sub-clip rows and alone iterates them 1 through N, awaiting each sub-clip's generation before initiating the next (no concurrent calls). Before every payload reaches the script writer, the server **dynamically filters the image array to exclusively contain the exact anchor images attached to that sub-clip** — its START and END anchor photos (at most two, deduplicated for a hold clip), plus the presenter portrait for lip-sync sub-clips — stripping every other scene's images, other approved photos from the same scene, and their indexes. **Every sub-clip is a focused call** (`options.focus` with `subclipId`, `sceneId`, `startPhotoIndex`, `endPhotoIndex`, `duration`): the old narration is auto-deleted and never sent. **State continuity** is maintained server-side: sub-clip N−1's trailing state — its final camera vector, exact last narration line and anchor metadata — is passed as sub-clip N's initial state input, so each sub-clip opens from precisely where the previous one ended. The server streams a **per-sub-clip status event** for every transition (“Writing clip 2 of 4…” → “Clip 2 Complete”, carrying `subclipId`, `sceneId`, anchors and state), and the studio saves and displays each sub-clip the moment its completion event arrives: the list is visible for the whole run, the sub-clip being written shows a live **Writing** state, queued sub-clips show **Queued**, and each finished sub-clip's narration and anchors appear in place before the next one starts. Clicking **Generate all script** on an existing script immediately switches to the Script section with a live progress banner, disables the button with its current stage, and then regenerates every sub-clip in the same one-after-another order. References are strict end to end: a sub-clip displays and sends only its approved anchors (plus the presenter portrait on lip-sync sub-clips); an anchor-less sub-clip shows a placeholder and refuses to render instead of substituting a random photo. If a later sub-clip fails, the ones already written are kept and the error is reported with the sub-clip number to resume from. There is no local/mock script fallback: without a configured OpenRouter key (or with `MOCK_MODE=true`) generation fails loudly instead of substituting invented scenes. Generation is governed by the active system instruction, your designated style prompt and the continuity directive: one progressive tour from the exterior through the interior to a strong summary and call to action, with consistent tone and no fragmented or repetitive descriptions. Every sub-clip's visual direction must name its START and END anchor images individually, keep geometry/furniture/lighting strictly aligned with them, never name an image that is not attached, never invent unmentioned elements, and direct **one stabilized motion only** — a slow forward glide or gentle pan tracking from the start image's geometry into the end image's perspective — with no cuts, orbits, reversals or retracing. Narration is fitted to each sub-clip's speech window at roughly 2.4 spoken words per second (sub-clip duration minus the presenter's silent lead/tail inside the same 5–8s clip), and short model output is expanded rather than truncated. Each sub-clip card shows its START/END anchors, duration, visual write-up, narration with word badge, the scene-wide **Important details** (exactly once), **Negative prompt**, camera move, per-scene script model, and its own **Regenerate sub-clip** action; scene cards also show their room, important details, negatives, camera and model. The full prompt handed to the video agent is previewable per sub-clip and carries only its anchor pair by **Image N — Label**, the reference order (presenter portrait slot 1, then START/END anchors), the anchor pair line, spatial lock, single stabilized motion, presenter integrity, timing line, continuity hand-off from the previous sub-clip to the next without reversing, important details once, the untruncated camera move, negative constraints, and — on presenter sub-clips — the presenter's exact identity/outfit reference — so the renderer receives a strictly scoped, complete brief. Regenerating a sub-clip sends the current previous and next sub-clip results, preserves its anchors, room, important details and negative guardrails, references the previous space, and continues that exact camera path. Every script call (full generation and per-sub-clip regeneration) also opens with a **HIGH-PRIORITY CONTEXT** block that the writer must apply before anything else: your instruction (custom style prompt, additional rules, and per-stage instructions) at the highest priority, then **every attached reference of every sub-clip** identified individually as Image N — Label together with its categories, must-show details and negatives, then a **summary of the past** — every earlier sub-clip's room, narration summary, categories, details and camera, deliberately without earlier image numbers so they cannot leak into the next sub-clip — so the walkthrough continues the accumulated story without restarting or repeating it. Scene image groups, the final review, script cards and clip cards label the first sub-clip **START CLIP** and the last **END CLIP** (a single-sub-clip tour is labelled START + END CLIP), and the same labels are sent to the writer, who opens the tour on the START clip and lands the summary and call to action on the END clip. Clicking **Regenerate sub-clip** on any sub-clip (or **Generate all script**) **auto-deletes the old script first** — that sub-clip's narration and visual direction are cleared in the UI and storage, any rendered clip for it is marked stale, and the old words are never sent to the writer — then a completely fresh narration is written from the anchors, categories, your instructions and the summary of the past; approved photo groups, categories, anchors, important details and negatives are preserved.
5. **Voice** — generate AI narration with ElevenLabs, record in the browser, or upload one take per sub-clip. Recordings auto-stop at 30 s; uploads are trimmed. The presenter clone is used automatically when available, otherwise the studio voice, so no provider choice is needed in the script step. A **Walkthrough timing** card sets the silent **walk-in before speech** and **walk-out after speech** used for presenter sub-clips; both sit inside the sub-clip's locked 5–8s render window. The voiceover is padded with that silence server-side (capped at 8s) and the sub-clip is timed to the padded track, so the presenter can enter the room, speak while walking, and settle before the cut. B-roll sub-clips keep the narration length only. Bulk generation only fills sub-clips that are still missing audio.
6. **Generate** — sub-clips render **strictly one after another**: the queue submits the next sub-clip only after the previous one has finished, each sub-clip card displays the moment its render completes (tagged *Generating now*, *Up next · Clip n of N*, then *Generated · Clip n of N*), and a per-card **Generate sub-clip** waits its turn behind any sub-clip already rendering instead of running in parallel. Run the queue with pause/resume and per-sub-clip retry/cancel. Every sub-clip card also has its own **Generate sub-clip** / **Regenerate sub-clip** button for an independent render. Sub-clip cards list their reference categories, START/END anchors labelled by **Image N — Label**, the selected voice provider and the effective sub-clip length as a whole number of seconds locked to 5–8s; presenter cards also show the walk-in and tail breakdown, and the presenter portrait appears as the first labeled reference (**Presenter ref — name**) in both the Script-step sub-clip editors and the clip-card reference row, mirroring the order sent to the renderer. Presenter sub-clips send the portrait plus the START and END anchor photos (at most three references) to Seedance reference mode with the narration audio so the presenter walks through the actual space: the prompt sets one stabilized motion from the start anchor's geometry into the end anchor's perspective, keeps the presenter's face and fitted suit/outfit identical across every sub-clip, and forbids cuts, orbits, reversals and visible crew. Two-anchor b-roll sub-clips send the START and END photos to reference-to-video without audio and stay empty of people; a one-image b-roll hold sub-clip uses image-to-video with its single anchor. The edit button opens inline controls for START/END anchors, narration, visual direction, whole-second duration (clamped 5–8s), room, important details, negative prompt, camera and scene-wide presenter setting. Editing marks that sub-clip stale until you regenerate just that sub-clip. Mock jobs finish without a video file.
7. **Export** — stitch sub-clips into one MP4, download individual sub-clips, or export the full project JSON. Narration stays per sub-clip; there is no combined full-script export.
### Per-stage instructions

Every step accepts its own free-form instruction card, saved with the project:

- **Property** — what to emphasise or avoid about the listing; applied to script generation.
- **Presenter** — delivery, pace, energy and point of view; applied to script generation.
- **Images** — extra context for ambiguous photos; sent to the image analyser.
- **Script** — the **How you want the script written** field, the system instruction mode (built-in default or custom override), the designated style prompt and continuity directive.
- **Voice** — delivery and pronunciation notes; applied to script generation and carried into narration.
- **Generate** — director notes appended to every sub-clip’s video-agent prompt.
- **Export** — production notes saved with the project.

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

For a presenter sub-clip the server submits:

```
POST /bytedance/seedance-2.5/reference-to-video
{
  "image_urls": ["<presenter portrait>", "<START anchor photo>", "<END anchor photo>"],
  "audio_urls": ["<padded narration wav>"],
  "prompt": "<anchor pair, single stabilized motion, spatial lock, presenter integrity and sub-clip timing>",
  "duration": 6,
  "resolution": "480p",
  "aspect_ratio": "16:9",
  "bitrate_mode": "high",
  "generate_audio": true
}
```

The first image is the presenter portrait (identity and outfit reference); the START and END anchor photos supply the real architecture, furniture, finishes and view the camera travels between. A one-image hold sub-clip sends the portrait plus that single anchor. Two-anchor b-roll sub-clips use reference-to-video with both anchor photos and no audio; a single-anchor b-roll hold sub-clip uses image-to-video. Local uploads are first pushed to Higgsfield's presigned storage (`/files/generate-upload-url` then `PUT`), and the returned public URLs are used for generation. The app polls the provider's `status_url`; terminal states are `completed`, `failed`, `nsfw` and `canceled`.

Notes:

- The narration track can come from ElevenLabs (`POST /api/tts`), a browser recording, or an uploaded file. ElevenLabs returns mono 24 kHz PCM, which the server wraps as a WAV before generation.
- Before upload, the server pads the narration with silence for the walk-in and tail and trims it to the requested clip length, so lip movement starts when the presenter enters and the last word is never cut. Every clip duration is a **whole number of seconds**: sub-clips are locked to **5–8s** (narration plus walk-in/tail is capped at 8s via `maxSeconds`), while legacy scene-only clips keep the 4–30s window. The whole-second and sub-clip lock is enforced on the scene/sub-clip editor, Voice step, Generate cards and provider payload, and `/api/video` enforces the same rules server-side.
- `/api/video` accepts `subclip: true` to activate the 5–8s lock and anchor-pair routing; `presenter: true` signals that lip-sync audio is required. A b-roll request with `subclip: true`, `presenter: false` and two distinct anchor images routes to reference-to-video with both anchors and renders silently without audio; a single anchor stays on image-to-video. Legacy requests without `subclip: true` keep 4–30s and the previous routing.
- Accepted source types include JPEG/PNG/WebP for images and WAV for audio. The browser converts recordings/uploads to WAV before uploading.
- Seedance accepts short audio references; VITOUR enforces **2–30 seconds** per clip and supports sub-clip durations of **5–8 seconds** (legacy scene-only clips 4–30 seconds).
- Lip-sync quality depends heavily on a sharp, front-facing portrait with an unobstructed mouth and a clean narration track.
- Provider errors and moderation results are surfaced per sub-clip so one failure does not abort the tour.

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
  script.js      prompt construction, sub-clip expansion, system instructions, JSON normalisation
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
| `GET` | `/api/config` | Public render defaults, feature flags, the built-in system instruction + mandatory guardrails, and sub-clip limits (5–8s, default 5s, two-anchor room reference limit). |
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
| `POST` | `/api/script` | Generate one sub-clip with the live model (no mock fallback — errors are returned instead). Focused calls (`options.focus`) are server-side scoped to exactly the images attached to that sub-clip — the START and END anchor photos (at most two, deduplicated for a hold clip) plus the presenter portrait on lip-sync sub-clips — and remap/restore global anchor indexes. Supports `options.model`, `options.imagePlan`, the approved nested `options.scenePlan` (with `subclips[]` anchors/references/categories, labelled START/END), `options.pastScenes`/`options.pastSummary`, `options.focus` for single-sub-clip regeneration (old narration auto-deleted, never reused), `options.systemInstructionMode` (`default` or `custom`) and `options.systemInstructionCustom`. |
| `POST` | `/api/script/sequence` | **Backend sequential pipeline** (Server-Sent Events). The server expands nested `scenePlan[].subclips[]` into one flat row per mutually exclusive anchor pair derived from each scene's assigned image array (contiguous pairs, with a hold pair for an odd leftover image) and iterates rows 1..N strictly one at a time. Each payload is filtered to only that sub-clip's START/END anchor photos (max 2, deduplicated for holds; legacy scene rows keep 3 room photos for presenter / 1 for b-roll), passing row N−1's trailing state (final camera vector, last narration line, anchor metadata) as row N's initial state. Streams `clip-start` (`position`, `total`, `subclipId`, `sceneId`, `subclipIndex/Total`, `sceneIndex/Total`, `startPhotoIndex`, `endPhotoIndex`, `startReference`, `endReference`, `duration`) → `clip-complete` (`scene` with anchors/subclip metadata, `state`) and `done`, so the UI displays each sub-clip as it is generated. Errors stream as `{type:'error',completed,scenes}` keeping already-written sub-clips. |
| `POST` | `/api/tts` | Synthesize narration with ElevenLabs (mock silence when unconfigured). |
| `GET` | `/api/voices` | ElevenLabs voice catalogue (empty when unconfigured). |
| `POST` | `/api/video` | Submit a generation job. Sub-clip requests (`subclip: true`) lock duration to whole seconds inside **5–8s** (audio padding capped at 8s), route presenter or two-anchor requests to reference-to-video with both anchors (b-roll anchor pairs render silently without audio), and keep single-anchor b-roll on image-to-video. Legacy clips keep 4–30s and the previous audio/routing rules. |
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

**A clip fails immediately** — open the sub-clip card error. Common causes: no approved START/END anchor images for the sub-clip, no presenter portrait, missing narration for a lip-sync sub-clip, unsupported audio, provider moderation, or an out-of-range duration.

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
- Provider pricing, content moderation and model availability are controlled by Higgsfield, ElevenLabs and OpenRouter. AI narration is billed per character by ElevenLabs; bulk generation only fills sub-clips that lack audio.
- Every generated sub-clip is locked to 5–8 whole seconds, and each scene splits into `ceil(images.length / 2)` mutually exclusive anchor-paired sub-clips (contiguous pairs plus a hold pair for an odd leftover image). A scene with a single image produces one hold sub-clip; overlapping legacy pairs and saved scenes are migrated to mutually exclusive sub-clips automatically on load.
