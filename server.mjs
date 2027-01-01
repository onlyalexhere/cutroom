import { motionPresets, needsNext, motionFilter } from './public/motion.mjs';
import { captionDefaults, captionFonts, captionEntries, captionExits, captionLooks, characters, maxCaptions, maxCaptionSize } from './public/captions.mjs';
import { effectTypes, maxEffectTracks, maxEffects, minEffectDuration, maxEffectTime, resolveZoomHolds, exportEffectFilters } from './public/effects.mjs';
import { flattenVideo } from './public/video-layout.mjs';
import { musicTracks } from './public/timeline-edit.mjs';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { Transform } from 'node:stream';
import { hasGradeEffect, makeGradeLut, normalizeGrade } from './public/grade.mjs';
import { parseCube } from './public/cube.mjs';
import { maxLutBytes, openLutLibrary } from './lut-library.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const dataDir = resolve(process.env.CUTROOM_DATA_DIR || join(root, '.data'));
const libraryDir = join(dataDir, 'library');
const exportDir = join(dataDir, 'exports');
const captionData = resolve(process.env.CUTROOM_CAPTION_DATA_DIR || join(root, '.data'));
const captionPython = join(captionData, 'caption-venv', 'bin', 'python');
const whisperModel = join(captionData, 'captions', 'ggml-small.bin');
const whisper = process.env.CUTROOM_WHISPER || '/opt/homebrew/bin/whisper-cli';
let transcribing = false;
const port = Number(process.env.CUTROOM_PORT || 4177);
const maxBytes = 4 * 1024 ** 3;
const idPattern = '[0-9a-f-]{36}';
const jobs = new Map();
const assets = new Map();
const cleanupJobsFile = join(dataDir, 'cleanup-jobs.json');
const savedCleanupJobs = await readFile(cleanupJobsFile, 'utf8').then(JSON.parse).catch(() => []);
const cleanupJobs = new Map(savedCleanupJobs.filter(job => job.state === 'ready').map(job => [job.id, job]));
const aiData = resolve(process.env.CUTROOM_AI_DATA_DIR || dataDir);
const aiPython = join(aiData, 'ai-venv', 'bin', 'python');
const aiWeights = join(aiData, 'ai-weights');
const aiReady = Promise.all([
  aiPython, join(aiWeights, 'realesr-general-x4v3.pth'), join(aiWeights, 'realesr-general-wdn-x4v3.pth'),
].map(file => stat(file))).then(() => true, () => false);
const projectFile = join(dataDir, 'project.json');
const savedProjectsDir = join(dataDir, 'saved-projects');
const recentFile = join(dataDir, 'recent-edits.json');
let recentEdits = await readFile(recentFile, 'utf8').then(JSON.parse).catch(() => []);
let projectState = { revision: 0, project: null, library: {} };
let projectWrites = Promise.resolve();
const staticFiles = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/song-edit.mjs', ['song-edit.mjs', 'text/javascript; charset=utf-8']],
  ['/timeline-edit.mjs', ['timeline-edit.mjs', 'text/javascript; charset=utf-8']],
  ['/effects-preview.mjs', ['effects-preview.mjs', 'text/javascript; charset=utf-8']],
  ['/captions.mjs', ['captions.mjs', 'text/javascript; charset=utf-8']],
  ['/motion.mjs', ['motion.mjs', 'text/javascript; charset=utf-8']],
  ['/effects.mjs', ['effects.mjs', 'text/javascript; charset=utf-8']],
  ['/video-layout.mjs', ['video-layout.mjs', 'text/javascript; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
  ['/grade.mjs', ['grade.mjs', 'text/javascript; charset=utf-8']],
  ['/cube.mjs', ['cube.mjs', 'text/javascript; charset=utf-8']],
  ['/grade-preview.mjs', ['grade-preview.mjs', 'text/javascript; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
]);

const lutLibrary = await openLutLibrary(join(root, 'vendor', 'daedal-cinematic'), join(dataDir, 'luts'));
await Promise.all([mkdir(libraryDir, { recursive: true }), mkdir(exportDir, { recursive: true }), mkdir(savedProjectsDir, { recursive: true })]);
try {
  projectState = JSON.parse(await readFile(projectFile, 'utf8'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function run(program, args, onOutput, cwd, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    let errors = '';
    child.stdout.on('data', chunk => {
      if (onOutput) onOutput(chunk);
      else output += chunk;
    });
    child.stderr.on('data', chunk => { errors = (errors + chunk).slice(-3500); });
    const stop = () => child.kill('SIGTERM');
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
    child.once('error', reject);
    child.once('close', code => {
      signal?.removeEventListener('abort', stop);
      if (code === 0) resolve(output);
      else reject(new Error(errors.trim() || program + ' exited with code ' + code));
    });
  });
}

function ffmpeg(args, onOutput, cwd) {
  return run('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], onOutput, cwd);
}

async function probe(file) {
  const info = await run('ffprobe', ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', file]);
  return JSON.parse(info);
}

async function getAsset(id) {
  if (assets.has(id)) return assets.get(id);
  if (typeof id !== 'string' || !new RegExp('^' + idPattern + '$').test(id)) {
    throw new RequestError(400, 'The project contains an invalid media reference.');
  }
  try {
    const asset = JSON.parse(await readFile(join(libraryDir, id, 'info.json'), 'utf8'));
    assets.set(id, asset);
    return asset;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new RequestError(404, 'A source file is missing. Reimport it to continue.');
  }
}

async function waveform(file, duration) {
  const peaks = Array(240).fill(0);
  const samplesPerBin = Math.max(1, Math.ceil(duration * 1000 / peaks.length));
  let sampleIndex = 0;
  await ffmpeg(['-i', file, '-vn', '-ac', '1', '-ar', '1000', '-f', 'u8', 'pipe:1'], chunk => {
    for (const sample of chunk) {
      const bin = Math.min(peaks.length - 1, Math.floor(sampleIndex / samplesPerBin));
      peaks[bin] = Math.max(peaks[bin], Math.abs(sample - 128) / 128);
      sampleIndex++;
    }
  });
  return peaks.map(value => Math.round(value * 100));
}

async function importMedia(request) {
  if (Number(request.headers['content-length']) > maxBytes) {
    throw new RequestError(413, 'Each media file can be up to 4 GB.');
  }
  const id = randomUUID();
  const dir = join(libraryDir, id);
  const source = join(dir, 'source');
  const name = basename(decodeURIComponent(String(request.headers['x-file-name'] || 'Untitled'))).slice(0, 240);
  let bytes = 0;

  await mkdir(dir);
  try {
    const limit = new Transform({
      transform(chunk, encoding, done) {
        bytes += chunk.length;
        if (bytes > maxBytes) done(new RequestError(413, 'Each media file can be up to 4 GB.'));
        else done(null, chunk);
      },
    });
    await pipeline(request, limit, createWriteStream(source, { flags: 'wx' }));
    return await prepareMedia(id, name);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function renderMotion(payload) {
  const { type, amount, start, end } = payload;
  if (!Object.hasOwn(motionPresets, type)) throw new RequestError(400, 'Choose a motion preset.');
  numberIn(amount, .1, 1, 'Motion strength');
  const source = await getAsset(payload.assetId);
  if (source.kind !== 'video') throw new RequestError(400, 'Select a video clip.');
  numberIn(start, 0, source.duration, 'Clip start');
  numberIn(end, start + .1, source.duration + .00001, 'Clip end');
  const duration = end - start;
  const args = ['-ss', seconds(start), '-t', seconds(duration), '-i', original(source)];
  if (needsNext(type)) {
    const next = await getAsset(payload.next?.assetId);
    if (next.kind !== 'video') throw new RequestError(400, 'Choose a cut between video clips.');
    const cut = numberIn(payload.next.start, 0, next.duration, 'Next in point');
    const lead = Math.min(duration * .6, .36);
    // With no pre-roll, hold the first frame instead of playing the next shot twice.
    const handle = Math.min(cut, lead);
    args.push('-ss', seconds(cut - handle), '-t', seconds(Math.max(.04, handle)), '-i', original(next));
  }
  const id = randomUUID();
  const dir = join(libraryDir, id);
  const even = value => Math.max(2, Math.round(value / 2) * 2);
  const graph = motionFilter(type, duration, even(source.width), even(source.height), amount);
  await mkdir(dir);
  try {
    await ffmpeg([...args, '-filter_complex_threads', '2', '-filter_complex', graph,
      '-map', '[out]', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast',
      '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k',
      '-f', 'mp4', join(dir, 'source')]);
    return await prepareMedia(id, motionPresets[type][0] + ' – ' + source.name);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}

async function prepareMedia(id, name, extras = {}) {
  const dir = join(libraryDir, id);
  const source = join(dir, 'source');
  let info;
  try {
    info = await probe(source);
  } catch (error) {
    console.error('Could not read media:', error.message);
    throw new RequestError(422, 'This file could not be read as video or audio.');
  }
  const video = info.streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  const audio = info.streams.find(stream => stream.codec_type === 'audio');
  const stream = video || audio;
  const duration = Number(stream?.duration) || Number(info.format?.duration);
  if (!stream || !Number.isFinite(duration) || duration < 0.04) {
    throw new RequestError(422, 'Choose a video or audio file with a valid duration.');
  }

  const asset = { ...extras, id, name, kind: video ? 'video' : 'audio', duration, originalAudio: Boolean(audio) };
  if (video) {
    const rotation = Number(video.side_data_list?.find(side => Number.isFinite(side.rotation))?.rotation || video.tags?.rotate || 0);
    const [sarWidth, sarHeight] = String(video.sample_aspect_ratio || '1:1').split(':').map(Number);
    const displayWidth = Math.max(2, Math.round(video.width * ((sarWidth && sarHeight) ? sarWidth / sarHeight : 1)));
    const turns = Math.abs(rotation) % 180 > 45;
    asset.width = turns ? video.height : displayWidth;
    asset.height = turns ? displayWidth : video.height;
    const preview = join(dir, 'preview.mp4');
    await ffmpeg([
      '-i', source, '-map', '0:' + video.index, ...(audio ? ['-map', '0:' + audio.index] : []),
      '-t', String(duration), '-vf',
      "scale=w='min(1280,iw)':h='min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1",
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '160k', '-movflags', '+faststart', preview,
    ]);
    asset.videoStream = video.index;
    asset.audioStream = audio?.index;
    try {
      await ffmpeg([
        '-ss', String(Math.min(1, duration * 0.1)), '-i', preview, '-frames:v', '1',
        '-vf', 'scale=256:144:force_original_aspect_ratio=decrease', '-update', '1', join(dir, 'still.jpg'),
      ]);
      asset.hasStill = true;
    } catch {
      asset.hasStill = false;
    }
  } else {
    const preview = join(dir, 'preview.m4a');
    asset.audioStream = audio.index;
    await ffmpeg(['-i', source, '-map', '0:' + audio.index, '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', preview]);
    asset.peaks = await waveform(preview, duration).catch(() => []);
  }
  await writeFile(join(dir, 'info.json'), JSON.stringify(asset));
  assets.set(id, asset);
  return asset;
}

function numberIn(value, min, max, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new RequestError(400, label + ' is outside the available range.');
  }
  return value;
}

async function readJson(request) {
  let body = '';
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 2_000_000) throw new RequestError(413, 'The edit is too large.');
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new RequestError(400, 'The edit could not be read.');
  }
}

function cleanupStatus({ controller, ...status }) {
  return status;
}

async function runFilteredCleanup(source, job, output, frames, signal) {
  const filters = ['fps=30'];
  if (job.denoise && job.mode === 'balanced') {
    filters.push('bilateral=sigmaS=1.5:sigmaR=' + (0.01 + job.denoise * 0.0003) + ':planes=1');
    filters.push('hqdn3d=' + [0.007, 0.025, 0.02, 0.035].map(value => value * job.denoise).join(':'));
  } else if (job.denoise) {
    const luma = job.denoise * 0.04;
    filters.push('hqdn3d=' + [luma, luma * 0.75, luma * 1.5, luma * 1.125].join(':'));
  }
  if (job.sharpen) filters.push('unsharp=5:5:' + job.sharpen * 0.012 + ':5:5:0');
  filters.push('tpad=stop_mode=clone:stop_duration=0.15');
  const duration = job.end - job.start;
  const bitrate = Math.max(4000000, Math.round(source.width * source.height * 4.2));
  let partial = '';
  await run('ffmpeg', [
    '-hide_banner', '-loglevel', 'error', '-nostdin', '-y',
    '-ss', String(job.start), '-i', original(source), '-map', '0:' + source.videoStream,
    ...(source.originalAudio ? [
      '-map', '0:' + source.audioStream, '-af', 'atrim=duration=' + duration + ',asetpts=PTS-STARTPTS',
      '-c:a', 'aac', '-b:a', '192k',
    ] : []),
    '-vf', filters.join(','), '-frames:v', String(frames), '-t', String(frames / 30),
    '-c:v', 'h264_videotoolbox', '-b:v', String(bitrate), '-pix_fmt', 'yuv420p',
    '-movflags', '+faststart', '-progress', 'pipe:1', '-f', 'mp4', output,
  ], chunk => {
    partial += chunk;
    const lines = partial.split('\n');
    partial = lines.pop();
    for (const line of lines) {
      if (line.startsWith('frame=')) {
        const frame = Number(line.slice(6));
        if (Number.isFinite(frame)) job.progress = Math.min(0.97, frame / frames * 0.97);
      }
    }
  }, root, signal);
}

async function runCleanup(source, job) {
  const id = randomUUID();
  const dir = join(libraryDir, id);
  const even = size => Math.max(2, Math.round(size / 2) * 2);
  const duration = job.end - job.start;
  const frames = Math.ceil(duration * 30 - 0.000001);
  const signal = job.controller.signal;
  try {
    await mkdir(dir);
    let partial = '';
    if (job.mode !== 'ai') {
      await runFilteredCleanup(source, job, join(dir, 'source'), frames, signal);
    } else {
    await run(aiPython, [
      join(root, 'ai', 'restore.py'), original(source), join(dir, 'source'),
      '--weights', aiWeights, '--start', String(job.start), '--duration', String(duration),
      '--frames', String(frames), '--width', String(even(source.width)), '--height', String(even(source.height)),
      '--video-stream', String(source.videoStream),
      ...(source.originalAudio ? ['--audio-stream', String(source.audioStream)] : []),
      '--denoise', String(job.denoise), '--sharpen', String(job.sharpen),
    ], chunk => {
      partial += chunk;
      const lines = partial.split('\n');
      partial = lines.pop();
      for (const line of lines) {
        const frame = Number(line.trim());
        if (Number.isFinite(frame)) job.progress = Math.min(0.97, frame / frames * 0.97);
      }
    }, root, signal);
    }
    signal.throwIfAborted();
    const cleanName = source.name.replace(/\.[^.]+$/, '').slice(0, 220) + ' · Cleaned';
    job.asset = await prepareMedia(id, cleanName, {
      cleanup: { assetId: source.id, start: job.start, end: job.end, denoise: job.denoise, sharpen: job.sharpen, mode: job.mode },
    });
    signal.throwIfAborted();
    job.progress = 1;
    job.state = 'ready';
    job.elapsedSeconds = (Date.now() - job.startedAt) / 1000;
    await writeFile(cleanupJobsFile, JSON.stringify([...cleanupJobs.values()].filter(item => item.state === 'ready').map(cleanupStatus))).catch(error => console.warn('Could not save cleanup history:', error.message));
  } catch (error) {
    assets.delete(id);
    delete job.asset;
    if (signal.aborted) {
      job.state = 'cancelled';
    } else {
      console.error('AI cleanup failed:', error.message);
      job.error = 'The Mac could not finish cleaning this clip. Try a shorter section.';
      job.state = 'failed';
    }
    await rm(dir, { recursive: true, force: true }).catch(error => console.warn(error.message));
  } finally {
    delete job.controller;
  }
}

async function startCleanup(payload) {
  const mode = payload?.mode || 'fast';
  if (!['fast', 'balanced', 'ai'].includes(mode)) throw new RequestError(400, 'Choose Fast, Balanced, or AI cleanup.');
  if (mode === 'ai' && !await aiReady) throw new RequestError(503, 'The local AI cleanup engine is unavailable.');
  const source = await getAsset(payload?.assetId);
  if (source.kind !== 'video') throw new RequestError(400, 'Choose a video clip to clean.');
  if (typeof payload.clipId !== 'string' || !payload.clipId || payload.clipId.length > 80) {
    throw new RequestError(400, 'Select a clip before starting cleanup.');
  }
  const start = numberIn(payload.start, 0, source.duration, 'Clip in point');
  const end = numberIn(payload.end, start + 0.039, source.duration + 0.00001, 'Clip out point');
  const denoise = Math.round(numberIn(payload.denoise, 0, 100, 'Denoise strength'));
  const sharpen = Math.round(numberIn(payload.sharpen, 0, 100, 'Sharpen strength'));
  if ([...cleanupJobs.values()].some(job => job.controller)) {
    throw new RequestError(409, 'An AI cleanup is already running.');
  }
  for (const [id, job] of cleanupJobs) {
    if (job.clipId === payload.clipId || cleanupJobs.size >= 50) cleanupJobs.delete(id);
  }
  const job = {
    id: randomUUID(), mode, startedAt: Date.now(), clipId: payload.clipId, assetId: source.id, start, end, denoise, sharpen,
    sampleOnly: payload.sampleOnly === true,
    state: 'running', progress: 0, controller: new AbortController(),
  };
  cleanupJobs.set(job.id, job);
  void runCleanup(source, job);
  return cleanupStatus(job);
}

async function importLut(request) {
  const advertised = Number(request.headers['content-length']);
  if (advertised > maxLutBytes) throw new RequestError(413, 'Each CUBE file can be up to 24 MB.');

  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > maxLutBytes) throw new RequestError(413, 'Each CUBE file can be up to 24 MB.');
    chunks.push(chunk);
  }
  const contents = Buffer.concat(chunks);
  let parsed;
  try {
    parsed = parseCube(contents.toString('utf8'));
  } catch (error) {
    throw new RequestError(422, error.message);
  }
  let filename = 'Imported LUT';
  if (request.headers['x-file-name']) {
    try {
      filename = decodeURIComponent(request.headers['x-file-name']);
    } catch {
      throw new RequestError(400, 'The LUT filename could not be read.');
    }
  }
  return lutLibrary.add(contents, filename, parsed);
}

function checkCaptionStyle(style) {
  if (style === undefined) return;
  if (!style || typeof style !== 'object' || Array.isArray(style)) throw new RequestError(400, 'Invalid caption style.');
  for (const [key, value] of Object.entries(style)) {
    if (!Object.hasOwn(captionDefaults,key)
      || (key === 'font' && !captionFonts.includes(value))
      || (key === 'size' && !(Number.isFinite(value) && value >= 2 && value <= maxCaptionSize))
      || (key === 'stagger' && !(Number.isFinite(value) && value >= 0 && value <= .25))
      || (['color','accent'].includes(key) && !(typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value)))
      || (['bold','italic'].includes(key) && typeof value !== 'boolean')
      || (key === 'look' && !Object.hasOwn(captionLooks,value))
      || (key === 'enter' && !Object.hasOwn(captionEntries,value))
      || (key === 'exit' && !Object.hasOwn(captionExits,value))) {
      throw new RequestError(400, 'Invalid caption style.');
    }
  }
}

function validateCaptions(captions = []) {
  if (!Array.isArray(captions) || captions.length > maxCaptions) throw new RequestError(400, 'Too many captions.');
  const seen = new Set();
  for (const cue of captions) {
    if (!cue || typeof cue.id !== 'string' || !cue.id || seen.has(cue.id) || typeof cue.text !== 'string'
      || !cue.text.trim() || cue.text.length > 360) throw new RequestError(400, 'Invalid caption.');
    seen.add(cue.id);
    numberIn(cue.start, 0, 86400, 'Caption start');
    numberIn(cue.end, cue.start + .039, 86400, 'Caption end');
    numberIn(cue.x, 0, 1, 'Caption horizontal position');
    numberIn(cue.y, 0, 1, 'Caption vertical position');
    checkCaptionStyle(cue.style);
    if (cue.characters === undefined) continue;
    if (!cue.characters || typeof cue.characters !== 'object' || Array.isArray(cue.characters)) {
      throw new RequestError(400, 'Invalid caption characters.');
    }
    const length = characters(cue.text).length;
    for (const [key, style] of Object.entries(cue.characters)) {
      if (!/^\d+$/.test(key) || Number(key) >= length) throw new RequestError(400, 'Invalid caption character.');
      checkCaptionStyle(style);
    }
  }
  return captions;
}

async function generateCaptions(payload, response) {
  if (transcribing) throw new RequestError(409, 'Caption generation is already running.');
  transcribing = true;
  const controller = new AbortController();
  const cancel = () => { if (!response.writableEnded) controller.abort(); };
  response.once('close', cancel);
  let dir;
  try {
    const project = await validateProject(payload.project);
    const selected = payload.musicId == null ? null
      : musicTracks(payload.project).find(track => track.id === payload.musicId);
    if (payload.musicId != null && !selected) throw new RequestError(400, 'The selected music region is no longer on the timeline.');
    const transcriptionLength = selected ? selected.end - selected.start : project.duration;
    const timelineOffset = selected?.offset ?? 0;
    if (transcriptionLength > 1200) throw new RequestError(400, 'Auto captions support up to 20 minutes of audio.');
    await Promise.all([stat(whisper),stat(whisperModel)]).catch(() => { throw new RequestError(503,'The local transcription model is unavailable.'); });
    dir = await mkdtemp(join(dataDir,'transcribe-'));
    const audio = join(dir,'audio.wav');
    const inputs = [], filters = [], labels = [];
    if (selected) {
      const asset = await getAsset(selected.assetId);
      inputs.push('-ss', seconds(selected.start), '-t', seconds(transcriptionLength), '-i', original(asset));
      filters.push('[0:' + asset.audioStream + ']aresample=16000,aformat=channel_layouts=mono[out]');
    } else if (project.music.length) {
      for (const [index, track] of project.music.entries()) {
        inputs.push('-ss',seconds(track.start),'-t',seconds(track.duration),'-i',original(track.asset));
        const label = '[song' + index + ']';
        filters.push('['+index+':'+track.asset.audioStream+']aresample=16000,aformat=channel_layouts=mono,adelay='+Math.round(track.offset*1000)+':all=1'+label);
        labels.push(label);
      }
      filters.push(labels.join('')+'amix=inputs='+labels.length+':duration=longest[out]');
    } else {
      if (!project.clips.some(clip => clip.asset?.originalAudio)) throw new RequestError(400, 'There is no audio to transcribe.');
      for (const [index, clip] of project.clips.entries()) {
        const hasAudio = clip.asset?.originalAudio;
        if (hasAudio) inputs.push('-ss',seconds(clip.start),'-t',seconds(clip.duration),'-i',original(clip.asset));
        else inputs.push('-f','lavfi','-i','anullsrc=r=16000:cl=mono');
        const label = '[camera'+index+']';
        filters.push('['+index+':'+(hasAudio ? clip.asset.audioStream : 0)+']aresample=16000,aformat=channel_layouts=mono,apad,atrim=duration='+seconds(clip.duration)+',asetpts=PTS-STARTPTS'+label);
        labels.push(label);
      }
      filters.push(labels.join('')+'concat=n='+labels.length+':v=0:a=1[out]');
    }
    await run('ffmpeg',['-hide_banner','-v','error','-y',...inputs,'-filter_complex',filters.join(';'),'-map','[out]','-ac','1','-ar','16000',audio],undefined,dir,controller.signal);
    const out = join(dir,'lyrics');
    const language = ['en','auto','es','fr','de','pt','it'].includes(payload.language) ? payload.language : 'en';
    await run(whisper,['-m',whisperModel,'-f',audio,'-l',language,'-oj','-of',out,'-ml','42','-sow','-ng'],()=>{},dir,controller.signal);
    const transcript = JSON.parse(await readFile(out+'.json','utf8')).transcription || [];
    return transcript.flatMap(line => {
      const start = timelineOffset + Math.max(0, Number(line.offsets?.from)/1000);
      const end = timelineOffset + Math.min(transcriptionLength, Number(line.offsets?.to)/1000);
      const text = line.text.trim().replace(/\[[^\]]*\]|♪|♫/g,'').trim().slice(0,360);
      if (!(end-start >= .04) || !text) return [];
      return [{id:randomUUID(),start,end,text,x:.5,y:.83}];
    }).slice(0,maxCaptions);
  } finally {
    transcribing = false;
    response.removeListener('close', cancel);
    if (dir) await rm(dir,{recursive:true,force:true});
  }
}

async function validateProject(project, allowEmpty = false) {
  if (!Array.isArray(project?.clips) || (!allowEmpty && project.clips.length < 1) || project.clips.length > 120) {
    throw new RequestError(400, 'The timeline needs between 1 and 120 video clips to export.');
  }
  if (project.videoTracks !== undefined && (!Number.isInteger(project.videoTracks) || project.videoTracks < 1 || project.videoTracks > 6)) throw new RequestError(400, 'Choose one to six video tracks.');
  const sourceClips = await Promise.all(project.clips.map(async clip => {
    if (project.videoTracks) {
      numberIn(clip.offset, 0, 21600, 'Clip timeline position');
      if (!Number.isInteger(clip.track) || clip.track < 0 || clip.track >= project.videoTracks) throw new RequestError(400, 'Invalid video track.');
    }
    const asset = await getAsset(clip?.assetId);
    if (asset.kind !== 'video') throw new RequestError(400, 'The video track contains a non-video asset.');
    const start = numberIn(clip.start, 0, asset.duration, 'Clip in point');
    const end = numberIn(clip.end, start + 0.039, asset.duration + 0.00001, 'Clip out point');
    const grade = normalizeGrade(clip.grade);
    if (grade?.lut && !lutLibrary.path(grade.lut.id)) {
      throw new RequestError(400, 'A selected LUT is missing from the library.');
    }
    return { asset, start, end, duration: end - start, grade };
  }));
  const shots = flattenVideo({ ...project, hiddenVideoTracks: [] });
  const clips = shots.map(segment => ({ ...(segment.blank ? {asset: null, grade: null} : sourceClips[segment.index]), start: segment.start, end: segment.end, duration: segment.duration }));
  const duration = clips.reduce((total, clip) => total + clip.duration, 0);
  if (project.musicCopies !== undefined && (!Array.isArray(project.musicCopies) || project.musicCopies.length > 120)) throw new RequestError(400, 'Too many music sections.');
  const music = [];
  const musicIds = new Set(['music', ...project.clips.map(clip => clip.id)]);
  for (const copy of project.musicCopies || []) {
    if (!copy || typeof copy.id !== 'string' || !copy.id || musicIds.has(copy.id)) throw new RequestError(400, 'Invalid music section ID.');
    musicIds.add(copy.id);
  }
  if (musicTracks(project).length > 120) throw new RequestError(400, 'Too many music sections.');
  for (const track of musicTracks(project)) {
    const asset = await getAsset(track.assetId);
    if (asset.kind !== 'audio') throw new RequestError(400, 'Choose an audio file for the music track.');
    const start = numberIn(track.start, 0, asset.duration, 'Music in point');
    const end = numberIn(track.end, start + 0.039, asset.duration + 0.00001, 'Music out point');
    const offset = numberIn(track.offset, 0, Number.MAX_SAFE_INTEGER, 'Music start on timeline');
    if (offset < duration) music.push({ asset, start, offset, duration: Math.min(end - start, duration - offset) });
  }

  const effectTracks = project.effectTracks === undefined ? 0 : project.effectTracks;
  const effects = project.effects === undefined ? [] : project.effects;
  if (!Number.isInteger(effectTracks) || effectTracks < 0 || effectTracks > maxEffectTracks
    || !Array.isArray(effects) || effects.length > maxEffects) {
    throw new RequestError(400, 'Invalid effects tracks or regions.');
  }
  const effectIds = new Set(['music', ...project.clips.map(clip => clip.id), ...musicIds]);
  for (const effect of effects) {
    if (!effect || !Object.hasOwn(effectTypes, effect.type) || typeof effect.id !== 'string'
      || !effect.id || effectIds.has(effect.id) || !Number.isInteger(effect.track)
      || effect.track < 0 || effect.track >= effectTracks) {
      throw new RequestError(400, 'Invalid effect region.');
    }
    effectIds.add(effect.id);
    for (const key of ['focusX', 'focusY']) {
      if (effect[key] !== undefined) numberIn(effect[key], 0, 1, 'Zoom focal point');
    }
    const start = numberIn(effect.start, 0, maxEffectTime, 'Effect start');
    numberIn(effect.end, start + minEffectDuration - 1e-8, maxEffectTime, 'Effect end');
  }

  return {
    clips, duration, music, effects: resolveZoomHolds(effects, shots), captions: validateCaptions(project.captions),
    sourceVolume: numberIn(project.sourceVolume, 0, 1, 'Original sound volume'),
    musicVolume: numberIn(project.musicVolume, 0, 1, 'Music volume'),
  };
}

async function validateSavedEdit(project, assetIds) {
  if (typeof project?.name !== 'string' || project.name.length > 80
    || !Array.isArray(assetIds) || assetIds.length > 1500) {
    throw new RequestError(400, 'The saved project could not be read.');
  }
  await validateProject(project, true);
  const selectedAssets = await Promise.all([...new Set(assetIds)].map(getAsset));
  const library = Object.fromEntries(selectedAssets.map(asset => [asset.id, asset]));
  const clipIds = new Set();
  for (const clip of project.clips) {
    if (!library[clip.assetId] || typeof clip.id !== 'string' || !clip.id
      || clip.id === 'music' || clipIds.has(clip.id)) {
      throw new RequestError(400, 'The saved project has an invalid clip.');
    }
    clipIds.add(clip.id);
  }
  if (musicTracks(project).some(track => !library[track.assetId])) {
    throw new RequestError(400, 'The saved project is missing its soundtrack.');
  }

  return library;
}

function projectSummary(saved) {
  return {id:saved.id, name:saved.name, savedAt:saved.savedAt, clips:saved.project.clips.length,
    captions:saved.project.captions?.length || 0};
}

async function saveNamedProject(payload) {
  const name = typeof payload?.name === 'string' ? payload.name.trim() : '';
  if (!name || name.length > 80) throw new RequestError(400, 'Enter a name up to 80 characters.');
  const library = await validateSavedEdit(payload.project, payload.assetIds);
  const saved = {id:randomUUID(), name, savedAt:new Date().toISOString(), project:payload.project, library};
  const path = join(savedProjectsDir,saved.id + '.json');
  const temporary = path + '.tmp';
  await writeFile(temporary, JSON.stringify(saved,null,2)+'\n', {flag:'wx'});
  await rename(temporary,path);
  return projectSummary(saved);
}

async function listSavedProjects() {
  const files = (await readdir(savedProjectsDir)).filter(file => new RegExp('^'+idPattern+'\\.json$').test(file));
  const saved = await Promise.all(files.map(async file => {
    try { return projectSummary(JSON.parse(await readFile(join(savedProjectsDir,file),'utf8'))); }
    catch (error) { console.warn('Could not read saved project:',file,error.message); return null; }
  }));
  return saved.filter(Boolean).sort((a,b) => b.savedAt.localeCompare(a.savedAt));
}

async function loadNamedProject(id, revision) {
  let saved;
  try { saved = JSON.parse(await readFile(join(savedProjectsDir,id+'.json'),'utf8')); }
  catch (error) {
    if (error.code === 'ENOENT') throw new RequestError(404,'That saved project was not found.');
    throw error;
  }
  const assets = [...new Set([...Object.keys(saved.library),...Object.keys(projectState.library)])];
  return saveSharedProject({revision, project:saved.project, assetIds:assets});
}

async function saveSharedProject(payload) {
  const { revision, project, assetIds } = payload || {};
  if (!Number.isInteger(revision)) throw new RequestError(400,'The edit revision could not be read.');
  const library = await validateSavedEdit(project, assetIds);
  const write = projectWrites.then(async () => {
    if (revision !== projectState.revision) return { status: 409, state: projectState };
    if (projectState.project && projectState.project.clips?.length) {
      recentEdits = [{ savedAt: new Date().toISOString(), revision: projectState.revision, project: projectState.project, library: projectState.library }, ...recentEdits].slice(0, 30);
      const recentTmp = recentFile + '.tmp';
      await writeFile(recentTmp, JSON.stringify(recentEdits, null, 2) + '\n');
      await rename(recentTmp, recentFile);
    }
    const next = { revision: revision + 1, project, library };
    const temporary = projectFile + '.tmp';
    await writeFile(temporary, JSON.stringify(next, null, 2) + '\n');
    await rename(temporary, projectFile);
    projectState = next;
    return { status: 200, state: next };
  });
  projectWrites = write.catch(() => {});
  return write;
}

function outputSize(asset) {
  const scale = Math.min(1, 1920 / Math.max(asset.width, asset.height), 1080 / Math.min(asset.width, asset.height));
  return [asset.width, asset.height].map(size => Math.max(2, Math.round(size * scale / 2) * 2));
}

const seconds = value => value.toFixed(6);
const original = asset => join(libraryDir, asset.id, 'source');

async function writeGradeLuts(grades, directory) {
  const filenames = new Map();
  const imported = new Map();
  const levels = Array.from({ length: 256 }, (_, index) => (index / 255).toFixed(7));
  for (const grade of grades) {
    const key = JSON.stringify(grade);
    if (filenames.has(key)) continue;
    const filename = 'grade-' + filenames.size + '.cube';
    const lookId = grade.lut?.amount ? grade.lut.id : null;
    if (lookId && !imported.has(lookId)) imported.set(lookId, await lutLibrary.load(lookId));
    const { size, data } = makeGradeLut(grade, imported.get(lookId));
    const lines = ['LUT_3D_SIZE ' + size];
    for (let offset = 0; offset < data.length; offset += 3) {
      lines.push(levels[data[offset]] + ' ' + levels[data[offset + 1]] + ' ' + levels[data[offset + 2]]);
    }
    await writeFile(join(directory, filename), lines.join('\n') + '\n');
    filenames.set(key, filename);
  }
  return filenames;
}

async function render(project, job) {
  const output = join(exportDir, job.id + '.mp4');
  const grades = project.clips.map(clip => clip.grade).filter(hasGradeEffect);
  let directory;
  try {
    const captions = project.captions.filter(cue => cue.start < project.duration);
    if (grades.length || captions.length) directory = await mkdtemp(join(exportDir, '.render-'));
    const luts = grades.length ? await writeGradeLuts(grades, directory) : new Map();
    let captionLayer;
    if (captions.length) {
      const [fullWidth, fullHeight] = outputSize(project.clips.find(clip => clip.asset).asset);
      const scale = Math.min(1, 1280 / Math.max(fullWidth, fullHeight));
      const width = Math.max(2, Math.round(fullWidth * scale / 2) * 2);
      const height = Math.max(2, Math.round(fullHeight * scale / 2) * 2);
      const configuration = join(directory, 'captions.json');
      captionLayer = join(directory, 'captions.mov');
      const lastCaption = Math.min(project.duration, Math.max(...captions.map(cue=>cue.end)));
      await writeFile(configuration,JSON.stringify({captions, defaults:captionDefaults, width, height, fps:30, duration:lastCaption}));
      await run(captionPython,[join(root,'ai','render_captions.py'),configuration,captionLayer]);
    }
    await renderVideo(project, job, output, luts, directory, captionLayer);
    job.progress = 1;
    job.state = 'ready';
  } catch (error) {
    console.error('Export failed:', error.message);
    job.state = 'failed';
    job.error = 'FFmpeg could not render this edit. Check that the source files still play in the editor.';
    await rm(output, { force: true });
  } finally {
    if (directory) {
      await rm(directory, { recursive: true, force: true }).catch(error => console.warn(error.message));
    }
  }
}

async function renderVideo(project, job, output, luts, directory, captionLayer) {
  const { clips, duration, music, effects, sourceVolume, musicVolume } = project;
  const [width, height] = outputSize(clips.find(clip => clip.asset).asset);
  const inputs = [];
  const filters = [];
  const tracks = [];
  for (const [index, clip] of clips.entries()) {
    const length = seconds(clip.duration);
    const lut = hasGradeEffect(clip.grade) ? luts.get(JSON.stringify(clip.grade)) : null;
    if (clip.asset) inputs.push('-ss', seconds(clip.start), '-threads', '1', '-i', original(clip.asset));
    else inputs.push('-f', 'lavfi', '-i', 'color=c=black:s=' + width + 'x' + height + ':r=30:d=' + length);
    filters.push(
      '[' + index + ':' + (clip.asset?.videoStream ?? 0) + ']setpts=PTS-STARTPTS,fps=30,'
      + 'scale=' + width + ':' + height + ':force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,'
      + (lut ? 'format=rgb24,lut3d=file=' + lut + ':interp=trilinear,' : '')
      + 'pad=' + width + ':' + height + ':(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p,'
      + 'tpad=stop_mode=clone:stop_duration=0.12,trim=duration=' + length + '[v' + index + ']'
    );
    const audio = clip.asset?.originalAudio
      ? '[' + index + ':' + clip.asset.audioStream + ']aresample=48000:async=1:first_pts=0,'
        + 'aformat=sample_fmts=fltp:channel_layouts=stereo,apad'
      : 'anullsrc=r=48000:cl=stereo';
    filters.push(audio + ',atrim=duration=' + length + ',asetpts=PTS-STARTPTS[a' + index + ']');
    tracks.push('[v' + index + '][a' + index + ']');
  }

  const effectFilters = exportEffectFilters(effects, width, height);
  const picture = effectFilters.length ? '[picture]' : captionLayer ? '[caption_base]' : '[video]';
  filters.push(tracks.join('') + 'concat=n=' + clips.length + ':v=1:a=1' + picture + '[original]');
  if (effectFilters.length) filters.push(picture + effectFilters.join(',') + (captionLayer ? '[caption_base]' : '[video]'));
  filters.push('[original]volume=' + sourceVolume + '[source_audio]');
  const musicLabels = [];
  for (const track of music) {
    if (musicVolume <= 0 || track.duration <= .015) continue;
    const index = musicLabels.length;
    inputs.push('-ss', seconds(track.start), '-i', original(track.asset));
    const label = '[music' + index + ']';
    filters.push(
      '[' + (clips.length + index) + ':' + track.asset.audioStream + ']aresample=48000:async=1:first_pts=0,'
      + 'aformat=sample_fmts=fltp:channel_layouts=stereo,atrim=duration=' + seconds(track.duration)
      + ',asetpts=PTS-STARTPTS,adelay=' + Math.round(track.offset * 1000) + ':all=1,volume=' + musicVolume + label
    );
    musicLabels.push(label);
  }
  if (musicLabels.length) {
    filters.push('[source_audio]' + musicLabels.join('') + 'amix=inputs=' + (musicLabels.length+1) + ':duration=first:normalize=0,alimiter=limit=0.96:level=0:latency=1[audio]');
  } else filters.push('[source_audio]anull[audio]');

  if (captionLayer) {
    const index = inputs.filter(value => value === '-i').length;
    inputs.push('-i',captionLayer);
    filters.push('['+index+':v]scale='+width+':'+height+':flags=lanczos[caption_text]');
    filters.push('[caption_base][caption_text]overlay=eof_action=pass:repeatlast=0[video]');
  }
  let pending = '';
  await ffmpeg([
    ...inputs, '-filter_complex_threads', '2', '-filter_complex', filters.join(';'),
    '-map', '[video]', '-map', '[audio]', '-t', seconds(duration), '-c:v', 'libx264',
    '-preset', 'veryfast', '-threads', '4', '-crf', '19', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '192k',
    '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', output,
  ], chunk => {
    pending += chunk;
    const lines = pending.split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (line.startsWith('out_time_us=')) {
        const progress = Number(line.slice(12)) / 1_000_000 / duration;
        if (Number.isFinite(progress)) job.progress = Math.min(0.99, Math.max(job.progress, progress));
      }
    }
  }, directory);
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(value));
}

async function serveFile(request, response, file, type, attachment, immutable = false) {
  let size;
  try {
    ({ size } = await stat(file));
  } catch (error) {
    if (error.code === 'ENOENT') throw new RequestError(404, 'This file is no longer available.');
    throw error;
  }
  const headers = {
    'Content-Type': type, 'Accept-Ranges': 'bytes',
    'Cache-Control': immutable ? 'private, max-age=86400' : 'no-cache',
  };
  if (attachment) headers['Content-Disposition'] = 'attachment; filename="cutroom-edit.mp4"';

  let start = 0;
  let end = size - 1;
  let status = 200;
  if (request.headers.range) {
    const range = /^bytes=(\d*)-(\d*)$/.exec(request.headers.range);
    if (range && (range[1] || range[2])) {
      start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      end = range[1] && range[2] ? Math.min(end, Number(range[2])) : end;
    }
    if (!range || (!range[1] && !range[2]) || start >= size || end < start) {
      response.writeHead(416, { 'Content-Range': 'bytes */' + size });
      response.end();
      return;
    }
    status = 206;
    headers['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size;
  }
  headers['Content-Length'] = end - start + 1;
  response.writeHead(status, headers);
  if (request.method === 'HEAD' || size === 0) response.end();
  else await pipeline(createReadStream(file, { start, end }), response);
}

const server = createServer(async (request, response) => {
  try {
    const host = request.headers.host;
    if (host !== '127.0.0.1:' + port && host !== 'localhost:' + port) {
      throw new RequestError(403, 'Open Cutroom on localhost.');
    }
    const path = new URL(request.url, 'http://' + host).pathname;
    const read = request.method === 'GET' || request.method === 'HEAD';

    if (request.method === 'POST') {
      const origin = request.headers.origin;
      if (origin && origin !== 'http://' + host) throw new RequestError(403, 'This request did not come from Cutroom.');
      if (path === '/api/motion') return json(response, 201, await renderMotion(await readJson(request)));
      if (path === '/api/align') {
        const payload = await readJson(request);
        const song = await getAsset(payload.assetId);
        if (song.kind !== 'audio' || song.duration > 1200) throw new RequestError(400, 'Choose a soundtrack under 20 minutes.');
        const input = { song: original(song), duration: song.duration, mode: payload.mode };
        if (!['beats', 'match'].includes(input.mode)) throw new RequestError(400, 'Choose matching or beat cuts.');
        if (input.mode === 'match') {
          const clip = await getAsset(payload.clipAssetId);
          if (!clip.originalAudio) throw new RequestError(400, 'This clip has no recorded audio to match.');
          input.clip = original(clip);
          input.start = numberIn(payload.start, 0, clip.duration, 'Reference in point');
          input.length = numberIn(payload.length, 2, Math.min(15, clip.duration - input.start), 'Reference length');
          if (payload.span !== undefined) input.span = numberIn(payload.span, 2, clip.duration - input.start + .00001, 'Full clip length');
        }
        const dir = await mkdtemp(join(dataDir, 'alignment-'));
        try {
          const file = join(dir, 'request.json');
          await writeFile(file, JSON.stringify(input));
          let output = '';
          await run(aiPython, [join(root, 'ai', 'align.py'), file], chunk => { output += chunk; });
          return json(response, 200, JSON.parse(output));
        } finally { await rm(dir, { recursive: true, force: true }); }
      }
      if (path === '/api/luts') return json(response, 201, await importLut(request));
      if (path === '/api/captions/generate') return json(response, 200, {captions:await generateCaptions(await readJson(request),response)});
      if (path === '/api/cleanup') return json(response, 202, await startCleanup(await readJson(request)));
      if (path === '/api/import') return json(response, 201, await importMedia(request));
      if (path === '/api/export') {
        if ([...jobs.values()].some(job => job.state === 'rendering')) {
          throw new RequestError(409, 'An export is already rendering.');
        }
        const project = await validateProject(await readJson(request));
        if ([...jobs.values()].some(job => job.state === 'rendering')) {
          throw new RequestError(409, 'An export is already rendering.');
        }
        const job = { id: randomUUID(), state: 'rendering', progress: 0 };
        jobs.set(job.id, job);
        void render(project, job);
        return json(response, 202, job);
      }
    }

    if (read && path === '/api/cleanup') {
      return json(response, 200, { available: true, aiAvailable: await aiReady, jobs: [...cleanupJobs.values()].map(cleanupStatus) });
    }
    const cleanupId = path.match(new RegExp('^/api/cleanup/(' + idPattern + ')(/cancel)?$'));
    if (cleanupId) {
      const job = cleanupJobs.get(cleanupId[1]);
      if (!job) throw new RequestError(404, 'This cleanup is no longer in the job list.');
      if (read && !cleanupId[2]) return json(response, 200, cleanupStatus(job));
      if (request.method === 'POST' && cleanupId[2]) {
        if (job.controller) {
          job.state = 'cancelling';
          job.controller.abort();
        }
        return json(response, 200, cleanupStatus(job));
      }
    }

    if (path === '/api/saved-projects') {
      if (read) return json(response, 200, await listSavedProjects());
      if (request.method === 'POST') return json(response, 201, await saveNamedProject(await readJson(request)));
    }
    const savedProject = path.match(new RegExp('^/api/saved-projects/('+idPattern+')/load$'));
    if (savedProject && request.method === 'POST') {
      const {revision} = await readJson(request);
      const result = await loadNamedProject(savedProject[1],revision);
      if (result.status === 409) throw new RequestError(409,'The current edit changed. Close Saved projects and let the edit finish syncing before trying again.');
      return json(response,result.status,result.state);
    }

    if (read && path === '/api/recent') return json(response, 200, recentEdits.map(({project, library, ...item}) => ({...item, name: project.name, clips: project.clips.length, duration: project.clips.reduce((n,c)=>n+c.end-c.start,0)})));
    if (request.method === 'POST' && path === '/api/recent/load') {
      const { revision: expected, index } = await readJson(request);
      if (expected !== projectState.revision) throw new RequestError(409, 'The current edit changed; reload recent edits.');
      const item = recentEdits[index]; if (!item) throw new RequestError(404, 'Recent edit not found.');
      const restored = { revision: projectState.revision + 1, project: item.project, library: item.library };
      const tmp = projectFile + '.tmp'; await writeFile(tmp, JSON.stringify(restored,null,2)+'\n'); await rename(tmp,projectFile); projectState=restored;
      return json(response,200,restored);
    }
    if (read && path === '/api/luts') return json(response, 200, lutLibrary.list());
    const lutId = path.match(/^\/api\/luts\/([a-z0-9-]{1,80})$/);
    if (read && lutId) {
      const file = lutLibrary.path(lutId[1]);
      if (!file) throw new RequestError(404, 'This LUT is missing from the library.');
      await serveFile(request, response, file, 'text/plain; charset=utf-8', false, true);
      return;
    }

    if (path === '/api/project') {
      if (read) return json(response, 200, projectState);
      if (request.method === 'POST') {
        const result = await saveSharedProject(await readJson(request));
        return json(response, result.status, result.state);
      }
    }

    const media = path.match(new RegExp('^/media/(' + idPattern + ')/(preview|still)$'));
    if (read && media) {
      const asset = await getAsset(media[1]);
      const still = media[2] === 'still';
      if (still && !asset.hasStill) throw new RequestError(404, 'This file has no thumbnail.');
      const audio = asset.kind === 'audio';
      const filename = still ? 'still.jpg' : audio ? 'preview.m4a' : 'preview.mp4';
      const type = still ? 'image/jpeg' : audio ? 'audio/mp4' : 'video/mp4';
      await serveFile(request, response, join(libraryDir, asset.id, filename), type, false, true);
      return;
    }

    const exportId = path.match(new RegExp('^/api/export/(' + idPattern + ')(/download)?$'));
    if (read && exportId) {
      const job = jobs.get(exportId[1]);
      if (exportId[2]) {
        if (job && job.state !== 'ready') throw new RequestError(404, 'The export is still rendering.');
        await serveFile(request, response, join(exportDir, exportId[1] + '.mp4'), 'video/mp4', true);
        return;
      }
      if (!job) throw new RequestError(404, 'This export is no longer in the job list.');
      return json(response, 200, job);
    }

    if (read && staticFiles.has(path)) {
      const [name, type] = staticFiles.get(path);
      await serveFile(request, response, join(root, 'public', name), type);
      return;
    }
    throw new RequestError(404, 'This address is unavailable.');
  } catch (error) {
    if (response.destroyed || response.headersSent) return;
    if (!error.status) console.error(error);
    json(response, error.status || 500, { error: error.status ? error.message : 'The editor could not finish this operation.' });
  }
});

server.requestTimeout = 0;
server.listen(port, '127.0.0.1', () => console.log('Cutroom is open at http://127.0.0.1:' + port));
