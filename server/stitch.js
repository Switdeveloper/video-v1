'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { promisify } = require('util');
const store = require('./store');

const execFileAsync = promisify(execFile);

class StitchError extends Error {
  constructor(message, status = 500, code = null) {
    super(message);
    this.name = 'StitchError';
    this.status = status;
    this.code = code;
  }
}

let ffmpegCache = null;

async function ffmpegAvailable() {
  if (ffmpegCache !== null) return ffmpegCache;
  try {
    await execFileAsync('ffmpeg', ['-version'], { timeout: 10000 });
    ffmpegCache = true;
  } catch {
    ffmpegCache = false;
  }
  return ffmpegCache;
}

function safeName(value) {
  return String(value || 'clip')
    .replace(/[^a-z0-9._-]+/gi, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80) || 'clip';
}

function extensionFor(contentType, url) {
  const type = String(contentType || '').toLowerCase();
  if (type.includes('webm')) return '.webm';
  if (type.includes('quicktime')) return '.mov';
  if (type.includes('matroska')) return '.mkv';
  if (type.includes('mpeg')) return '.mp4';
  const match = String(url || '').match(/\.(mp4|webm|mov|mkv)(?:[?#]|$)/i);
  return match ? `.${match[1].toLowerCase()}` : '.mp4';
}

async function download(url, destDir, index) {
  if (url.startsWith('/media/')) {
    const media = store.findMediaByPath(url);
    if (!media) throw new StitchError(`Unknown media reference: ${url}`, 400);
    const src = path.join(store.UPLOAD_DIR, media.filename);
    if (!fs.existsSync(src)) throw new StitchError(`Media file is missing: ${url}`, 404);
    const dest = path.join(destDir, `clip-${String(index).padStart(2, '0')}${extensionFor(media.contentType, media.filename)}`);
    fs.copyFileSync(src, dest);
    return dest;
  }

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new StitchError(`Invalid clip URL: ${url}`, 400);
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new StitchError('Only http(s) or /media clip URLs are supported', 400);
  }

  let res;
  try {
    res = await fetch(parsed, { signal: AbortSignal.timeout(120000) });
  } catch (err) {
    throw new StitchError(`Could not download clip ${index + 1}: ${err.message}`, 502);
  }
  if (!res.ok) throw new StitchError(`Could not download clip ${index + 1} (HTTP ${res.status})`, 502);

  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > 250 * 1024 * 1024) throw new StitchError('Clip exceeds the 250 MB limit', 413);

  const dest = path.join(destDir, `clip-${String(index).padStart(2, '0')}${extensionFor(res.headers.get('content-type'), parsed.pathname)}`);
  fs.writeFileSync(dest, buffer);
  return dest;
}

function concatList(files) {
  return files
    .map((file) => `file '${file.replace(/'/g, "'\\''")}'`)
    .join('\n');
}

async function stitch({ urls, title }) {
  if (!Array.isArray(urls) || urls.length < 2) {
    throw new StitchError('At least two clips are required to stitch a tour', 400);
  }
  if (urls.length > 30) throw new StitchError('A maximum of 30 clips can be stitched at once', 400);
  if (!(await ffmpegAvailable())) {
    throw new StitchError(
      'ffmpeg is not installed on the server. Install it with "sudo apt-get install -y ffmpeg" (or your platform equivalent), then retry.',
      501,
      'NO_FFMPEG'
    );
  }

  const jobId = store.id();
  const workDir = path.join(store.STITCH_DIR, jobId);
  fs.mkdirSync(workDir, { recursive: true });

  const files = [];
  for (let i = 0; i < urls.length; i += 1) {
    files.push(await download(String(urls[i]), workDir, i));
  }

  const listFile = path.join(workDir, 'clips.txt');
  fs.writeFileSync(listFile, concatList(files));

  const filename = `${safeName(title) || 'tour'}-${jobId.slice(0, 8)}.mp4`;
  const output = path.join(store.STITCH_DIR, filename);

  const baseArgs = ['-y', '-f', 'concat', '-safe', '0', '-i', listFile];

  try {
    await execFileAsync('ffmpeg', [...baseArgs, '-c', 'copy', '-movflags', '+faststart', output], {
      timeout: 10 * 60 * 1000,
      maxBuffer: 10 * 1024 * 1024,
    });
  } catch {
    // Codecs/resolutions differ — re-encode to a consistent 720p timeline.
    try {
      await execFileAsync(
        'ffmpeg',
        [
          ...baseArgs,
          '-vf',
          'scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
          '-r', '30',
          '-c:v', 'libx264',
          '-preset', 'veryfast',
          '-crf', '20',
          '-pix_fmt', 'yuv420p',
          '-c:a', 'aac',
          '-b:a', '128k',
          '-movflags', '+faststart',
          output,
        ],
        { timeout: 20 * 60 * 1000, maxBuffer: 10 * 1024 * 1024 }
      );
    } catch (err) {
      throw new StitchError(`ffmpeg could not assemble the tour: ${err.message}`, 500);
    }
  }

  if (!fs.existsSync(output)) throw new StitchError('ffmpeg produced no output', 500);

  return {
    id: jobId,
    filename,
    url: `/stitched/${filename}`,
    size: fs.statSync(output).size,
    clips: urls.length,
  };
}

module.exports = {
  StitchError,
  ffmpegAvailable,
  stitch,
};
