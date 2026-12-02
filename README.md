# VITOUR — AI real-estate video studio

VITOUR turns a property listing and a presenter profile into a narrated, lip-synced walkthrough video. It is a self-hosted Node/Express app with a vanilla-JS front end — no build step, no CDN, and no API keys in the browser.

> **Local-only project.** This repository is prepared for local review. Nothing has been pushed.

---

## What it does

| Requirement | How VITOUR handles it |
| --- | --- |
| Voice input | Record narration in the browser (PCM → WAV) or upload WAV/MP3/M4A/WebM. Audio is normalised to 24 kHz mono WAV and trimmed to 30 s. |
| Model management | Admin console switches the OpenRouter script model and the Seedance video endpoints/render defaults. Provider keys are encrypted at rest in `data/vault.json` (AES-256-GCM) and never leave the server. |
| HD lip-synced video | Higgsfield **Seedance 2.5 reference-to-video** receives the presenter portrait + narration audio. Scenes can be toggled between lip-sync and property b-roll. |
| Automatic stitching | Completed clips are concatenated server-side with ffmpeg (stream-copy first, 720p re-encode fallback). |
| History + pause/resume | Tours are saved in IndexedDB. Generation runs as a resumable queue — pause closes the polling loop, running provider jobs continue, and resume picks them up. |
| Presenter profiles | Portrait, name, role, biography and delivery notes; reused across tours and used to write the script. |
| Property database | Detailed description, specs, price, features, notes and photos; the description is the script source material. |
| Interactive narration | Scriptwriter produces room-by-room first-person walkthroughs with questions, transitions and concrete selling points from the listing. |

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
2. Paste your Higgsfield **key ID** and **key secret** (from the Higgsfield console).
3. Optionally add an **OpenRouter** key for AI-written scripts.
4. Test both connections, save, and reload.

Keys can also be supplied through `.env` on first run; the admin console is the preferred way to rotate them.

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
| `OPENROUTER_API_KEY` | Optional first-run script key. |
| `MOCK_MODE` | `true` forces simulated generation even with provider keys. |
| `DATA_DIR` | Storage root for uploads, stitched files, jobs, media metadata and the vault (default `./data`). |
| `OPENROUTER_BASE` | Override the OpenRouter API base (default `https://openrouter.ai/api/v1`). |
| `HIGGSFIELD_BASE` | Override the Higgsfield API base (default `https://api.higgsfield.ai`). |

`data/` contains private uploads and encrypted credentials and is git-ignored.

---

## The tour workflow

1. **Property** — pick or create a listing. Detailed description and specs are required; photos become reference images.
2. **Presenter** — pick a presenter profile or render b-roll only. Lip-sync needs a clear front-facing portrait.
3. **Script** — generate room-by-room narration, then edit every scene. Each scene carries narration, visual direction, camera move and duration. Per-scene lip-sync/b-roll toggle.
4. **Voice** — record or upload one audio take per scene. Recordings auto-stop at 30 s; uploads are trimmed.
5. **Generate** — run the queue with pause/resume and per-scene retry/cancel. Mock jobs finish without a video file.
6. **Export** — stitch clips into one MP4, download individual clips, export the script or the full project JSON.

Project history, properties, presenters and preferences are stored in the browser (`vitour-db` IndexedDB). Use **Settings → Export backup** before clearing site data.

---

## How lip-sync works

For a presenter scene the server submits:

```
POST /bytedance/seedance-2.5/reference-to-video
{
  "image_urls": ["<presenter portrait>"],
  "audio_urls": ["<narration wav>"],
  "prompt": "<visual direction>",
  "duration": 8,
  "resolution": "720p",
  "aspect_ratio": "16:9",
  "bitrate_mode": "high",
  "generate_audio": true
}
```

Local uploads are first pushed to Higgsfield's presigned storage (`/files/generate-upload-url` then `PUT`), and the returned public URLs are used for generation. The app polls the provider's `status_url`; terminal states are `completed`, `failed`, `nsfw` and `canceled`.

Notes:

- Accepted source types include JPEG/PNG/WebP for images and WAV for audio. The browser converts recordings/uploads to WAV before uploading.
- Seedance accepts short audio references; VITOUR enforces **2–30 seconds** per clip and a **4–30 second** duration window.
- Lip-sync quality depends heavily on a sharp, front-facing portrait with an unobstructed mouth and a clean narration track.
- Provider errors and moderation results are surfaced per scene so one failure does not abort the tour.

---

## Architecture

```
server/
  index.js       Express app, auth, media, jobs, routes, static SPA
  store.js       encrypted vault, model registry, jobs, media metadata
  higgsfield.js  Seedance submit/status/cancel/upload adapter
  openrouter.js  chat-completions proxy
  script.js      prompt construction, JSON normalisation, mock scripts
  stitch.js      ffmpeg concat + re-encode fallback
public/
  index.html     app shell
  css/app.css    design system
  js/app.js      hash router + shell
  js/core.js     API client, IndexedDB, UI primitives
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
| `POST` | `/api/media` | Multipart media upload (60 MB limit). |
| `POST` | `/api/script` | Generate a script (falls back to a local script). |
| `POST` | `/api/video` | Submit a generation job. |
| `GET` | `/api/jobs/:id` | Poll a job (also advances provider status). |
| `POST` | `/api/jobs/:id/cancel` | Cancel a provider job. |
| `POST` | `/api/stitch` | Concatenate clip URLs with ffmpeg. |
| `POST` | `/api/admin/login` · `logout` · `GET session` | Admin session (HttpOnly, SameSite=Strict, 12 h). |
| `GET`/`PUT` | `/api/admin/settings` | Masked key status, model registry, key updates. |
| `POST` | `/api/admin/test/higgsfield` · `/test/openrouter` | Credential checks. |
| `GET` | `/api/admin/openrouter/models` | Model catalogue for the admin datalist. |
| `GET` | `/api/admin/jobs` | Recent jobs. |

Admin credentials are never included in any response — only masked suffixes and booleans.

---

## Security notes

- API keys are encrypted at rest with AES-256-GCM. The key is derived from `APP_SECRET` (or a generated `data/.appsecret`).
- The browser talks only to the local server. There are no third-party scripts, fonts or CDNs.
- CSP, `X-Frame-Options: DENY`, `nosniff` and a restrictive permissions policy are set on every response.
- Uploads are type-checked against an allow-list and size-capped.
- Admin login is rate-limited (10 attempts / 15 minutes per IP), uses timing-safe comparison, and issues an in-memory session cookie.
- This is a single-user local tool. If you expose it beyond localhost, put it behind HTTPS and a reverse proxy with its own access control.

---

## Troubleshooting

**Microphone doesn’t work** — browsers only expose `getUserMedia` on `localhost` or HTTPS. Use `http://127.0.0.1:8787` rather than a LAN IP, or serve over HTTPS.

**Scripts are generic** — mock mode is active. Add an OpenRouter key in the admin console and test it.

**“ffmpeg is not installed” (HTTP 501)** — install ffmpeg and restart the server:

```bash
sudo apt-get install -y ffmpeg     # Debian/Ubuntu
brew install ffmpeg                # macOS
```

Individual clips can still be downloaded.

**A clip fails immediately** — open the scene card error. Common causes: no presenter portrait, missing narration for a lip-sync scene, unsupported audio, provider moderation, or an out-of-range duration.

**Stitching fails on mixed clips** — VITOUR retries with a 720p re-encode, which requires `libx264`/`aac` in your ffmpeg build.

**Admin password lost** — update `ADMIN_PASSWORD` in `.env` and restart. Sessions are in memory, so everyone is logged out.

**Vault cannot be decrypted** — `APP_SECRET` changed or `data/.appsecret` was removed. Restore the previous secret or clear `data/vault.json` and re-enter keys.

---

## Development

```bash
npm run dev     # node --watch
npm run check   # syntax check the server modules
```

There is no bundler. The front end is native ES modules served from `public/`.

---

## Known limits

- IndexedDB is per-browser and can be cleared by the user; export backups for anything important.
- Stitched videos and uploaded media live under `data/` on the server and are not automatically garbage-collected.
- Mock mode intentionally produces jobs without video files, so stitching is unavailable until real generation is configured.
- Provider pricing, content moderation and model availability are controlled by Higgsfield/OpenRouter.
