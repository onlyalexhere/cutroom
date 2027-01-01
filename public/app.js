import { captionFonts, captionEntries, captionExits, captionLooks, captionDefaults, maxCaptions, maxCaptionSize, characters, captionAppearance, captionStyleAt, electricPath } from './captions.mjs';
import { createEffectsPreview } from './effects-preview.mjs';
import { motionPresets, needsNext, transitionRegions, restoreMotionSource } from './motion.mjs';
import { effectTypes, maxEffectTracks, maxEffects, minEffectDuration, maxEffectTime, orderedEffects, resolveZoomHolds, effectDefaults, impactEffects } from './effects.mjs';
import { videoLayout, visibleClip, addVideoTrack, flattenVideo } from './video-layout.mjs';
import { musicTracks, findMusic, duplicateItem, syncGroup, lockSync, syncLockViolation } from './timeline-edit.mjs';
import { beatCuts, alignMusic, alignAllMusic } from './song-edit.mjs';
import { gradeControls, hasGradeEffect, normalizeGrade } from './grade.mjs';
import { createGradePreview } from './grade-preview.mjs';
import { parseCube } from './cube.mjs';

const $ = id => document.getElementById(id);
let video = $('video');
let standbyVideo = document.createElement('video');
standbyVideo.preload = 'auto'; standbyVideo.playsInline = true; standbyVideo.hidden = true;
$('preview-picture').append(standbyVideo);
let preparedKey = '';
let preparedTime = 0;
const audio = $('music-preview');
const previewSurface = $('preview-surface');
const drawEffects = createEffectsPreview(previewSurface);
let focusEffectId = null;
const detectedHits = new Map();
const compareGrade = $('compare-grade');
const showGrade = createGradePreview(video, $('grade-preview'), () => {
  notify('Live light and color adjustments need WebGL. Your export will still include them.');
});
const rail = $('rail');
const ruler = $('ruler');
const timelineScroll = $('timeline-scroll');
const fileInput = $('file-input');
const storageKey = 'cutroom-edit-v1';
const minClip = 0.04;
const effectRowHeight = 40;
let captionDraft = null;
let captionMusicId = null;
const captionApplyTargets = new Set();
let generatedCaptions = [];
let captionRequest = null;
let captionOverlayKey = '';
let captionNodes = [];
let captionElectricCanvas;
let sampleElectricFrame = null;
const captionStyleInputs = new Map();
let captionSizeSlider;

function emptyProject() {
  return { name: 'Untitled edit', clips: [], captions: [], effectTracks: 0, effects: [], music: null, sourceVolume: 1, musicVolume: 0.35 };
}

let project = emptyProject();
let library = {};
try {
  const saved = JSON.parse(localStorage.getItem(storageKey));
  if (saved?.project?.clips && saved.library) {
    project = { ...project, ...saved.project };
    library = saved.library;
  }
} catch (error) {
  console.warn('Could not load the previous edit.', error);
}

let inspectorView = 'edit';
let cleanupAvailable = false;
let aiCleanupAvailable = false;
let cleanupStarting = false;
let refreshCleanupPanel = null;
let cleanupComparison = null;
const cleanupJobs = new Map();
const cleanupRates = new Map();
const cleanupSettings = new Map();
const cleanupVideo = $('cleanup-video');
const showCleanupGrade = createGradePreview(cleanupVideo, $('cleanup-grade'), () => {
  notify('The cleanup comparison could not display your color adjustments.');
});
let gradeDraft = null;
let copiedGrade;
let lookCatalog = [];
const previewLooks = new Map();
const pendingLooks = new Set();
let originalView = false;
let selection = project.clips[0]?.id || (project.music ? 'music' : null);
let timeline = [];
let previewEffects = [];
let playbackEffects = [];
let duration = 0;
let playhead = 0;
let extent = 10;
let zoom = 1;
const maxZoom = 256;
let playing = false;
let lastTick = 0;
let frameRequest = 0;
let videoAsset = null;
let videoSegment = null;
let pendingVideoSeek = null;
let requestedVideoPlay = false;
const musicPlayers = new Map();
let requestedAudioPlay = false;
let drag = null;
let importKind = null;
let importing = false;
let exportJob = null;
let noticeTimer;
const undoStack = [];
const redoStack = [];
let revision = 0;
let syncReady = false;
let savingShared = false;
let pendingSave = null;
let sharedConflict = null;

const clamp = (value, min, max) => Math.min(Math.max(value, min), max);
const round = value => Math.round(value * 1000) / 1000;
const mediaUrl = (asset, variant = 'preview') => '/media/' + asset.id + '/' + variant;
const clone = value => structuredClone(value);

function timecode(value, decimals = true) {
  const centis = Math.round(Math.max(0, value) * 100);
  const minutes = Math.floor(centis / 6000);
  const seconds = Math.floor(centis / 100) % 60;
  const pad = number => String(number).padStart(2, '0');
  return pad(minutes) + ':' + pad(seconds) + (decimals ? '.' + pad(centis % 100) : '');
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label, className, action, accessibleName = label) {
  const node = element('button', className, label);
  node.type = 'button';
  node.setAttribute('aria-label', accessibleName);
  node.addEventListener('click', action);
  return node;
}

function saveInBrowser() {
  try {
    localStorage.setItem(storageKey, JSON.stringify({ project, library }));
    return true;
  } catch (error) {
    console.warn('Could not save the edit.', error);
    return false;
  }
}

function save() {
  const savedInBrowser = saveInBrowser();
  $('save-status').textContent = savedInBrowser ? 'Saving edit…' : 'Saving to disk…';
  pendingSave = { project: clone(project), assetIds: Object.keys(library) };
  void flushSave();
}

async function flushSave() {
  if (!syncReady || savingShared || !pendingSave || sharedConflict) return;
  savingShared = true;
  const snapshot = pendingSave;
  pendingSave = null;
  try {
    const response = await fetch('/api/project', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revision, ...snapshot }),
    });
    if (response.status === 409) {
      pendingSave ||= snapshot;
      sharedConflict = await response.json();
      if (!$('sync-dialog').open) $('sync-dialog').showModal();
      $('save-status').textContent = 'Review shared changes';
      return;
    }
    revision = (await responseJson(response)).revision;
    $('save-status').textContent = 'Saved on this Mac';
  } catch (error) {
    pendingSave ||= snapshot;
    $('save-status').textContent = saveInBrowser() ? 'Saved in this browser' : 'Local save unavailable';
    return;
  } finally {
    savingShared = false;
  }
  if (pendingSave) void flushSave();
}

function applyShared(state, initial = false) {
  revision = state.revision;
  if (!state.project) return;
  if (!initial) {
    pause();
    rememberEdit();
  }
  gradeDraft = null;
  project = state.project;
  library = state.library;
  if (initial) selection = project.clips[0]?.id || (project.music ? 'music' : null);
  saveInBrowser();
  $('save-status').textContent = 'Saved on this Mac';
  render();
}

async function checkShared() {
  if (pendingSave && syncReady) {
    void flushSave();
    return;
  }
  if (document.hidden || playing || savingShared || sharedConflict || drag || importing
    || document.querySelector('dialog[open]') || document.activeElement?.matches('input')) return;
  try {
    const state = await responseJson(await fetch('/api/project'));
    syncReady = true;
    if (pendingSave) void flushSave();
    else if (!project.clips.length && state.project?.clips?.length) {
      applyShared(state, true);
      notify('Recovered your saved edit.');
    } else if (state.revision > revision && !savingShared) {
      applyShared(state);
      notify('The shared edit was updated.');
    }
  } catch (error) {
    console.warn('Could not check for saved edits.', error);
  }
}

function notify(text) {
  window.clearTimeout(noticeTimer);
  $('notice').textContent = text;
  $('notice').hidden = false;
  noticeTimer = window.setTimeout(() => { $('notice').hidden = true; }, 4500);
}

function rememberEdit() {
  undoStack.push(clone(project));
  if (undoStack.length > 75) undoStack.shift();
  redoStack.length = 0;
}

function commit(change, options = {}) {
  pause();
  const next = clone(project);
  change(next);
  const violation = syncLockViolation(project, next);
  if (violation) { render(); notify(violation); return false; }
  rememberEdit();
  project = next;
  if ('selection' in options) selection = options.selection;
  if ('time' in options) playhead = options.time;
  render();
  save();
  return true;
}

function navigateHistory(from, to) {
  if (!from.length) return;
  pause();
  to.push(project);
  gradeDraft = null;
  project = from.pop();
  render();
  save();
}

let transitions = [];
const selectedTransition = () => transitions.find(item => item.id === selection);

function rebuildTimeline() {
  timeline = videoLayout(project).map(clip => ({ ...clip, grade: normalizeGrade(clip.grade) }));
  duration = Math.max(0, ...timeline.map(clip => clip.finish));
  previewEffects = orderedEffects(project.effects);
  playbackEffects = previewEffects.some(effect => effect.type === 'zoom')
    ? resolveZoomHolds(previewEffects, flattenVideo(project)) : previewEffects;
  playhead = clamp(playhead, 0, duration);
  extent = Math.max(10, duration * 1.035, ...previewEffects.map(effect => effect.end * 1.035), ...(project.captions || []).map(cue => cue.end * 1.035), ...musicTracks(project).map(track => (track.offset + track.end - track.start) * 1.035));
  transitions = transitionRegions(timeline, appliedMotion);
  if (selection && !selectedTransition() && !selectedCaption() && !selectedEffect() && !findMusic(project, selection) && !timeline.some(clip => clip.id === selection)) selection = null;
}

function segmentAt(time) {
  return visibleClip(timeline, time >= duration && duration > 0 ? duration - .000001 : time);
}

function splitCandidate() {
  const selected = timeline.find(clip => clip.id === selection && clip.position <= playhead && clip.finish > playhead);
  const segment = selected || segmentAt(playhead);
  if (!segment) return null;
  const sourceTime = round(segment.start + playhead - segment.position);
  if (sourceTime - segment.start < minClip - 0.000001 || segment.end - sourceTime < minClip - 0.000001) return null;
  return { segment, sourceTime };
}

function joinCandidate() {
  const index = timeline.findIndex(clip => clip.id === selection);
  if (index < 1) return null;
  const current = timeline[index], previous = timeline[index - 1];
  if (current.assetId !== previous.assetId || current.track !== previous.track
      || Math.abs(current.end - previous.start) > .002
      || Math.abs(current.position - previous.finish) > .002) return null;
  return { currentId: current.id, previousId: previous.id, time: previous.position };
}

function joinClips() {
  const pair = joinCandidate();
  if (!pair) return;
  commit(edit => {
    const previous = edit.clips.find(item => item.id === pair.previousId);
    const index = edit.clips.findIndex(item => item.id === pair.currentId);
    const current = edit.clips[index];
    previous.end = current.end;
    edit.clips.splice(index, 1);
  }, { selection: pair.previousId, time: pair.time });
  notify('Clips joined. The previous clip’s settings are kept.');
}

function split() {
  const candidate = splitCandidate();
  if (!candidate) return;
  const { segment, sourceTime } = candidate;
  const index = project.clips.findIndex(clip => clip.id === segment.id);
  const secondId = crypto.randomUUID();
  commit(edit => {
    const clip = edit.clips[index];
    edit.clips.splice(index, 1, { ...clip, end: sourceTime }, { ...clip, id: secondId, start: sourceTime, ...(edit.videoTracks ? {offset: segment.position + sourceTime - segment.start} : {}) });
  }, { selection: secondId, time: segment.position + sourceTime - segment.start });
}

function removeSelected() {
  const transition = selectedTransition();
  if (transition) return restoreClipMotion(transition.clip);
  if (!selection) return;
  if (selectedCaption()) {
    commit(edit => { edit.captions = edit.captions.filter(cue => cue.id !== selection); }, {selection: null});
    return;
  }
  if (selectedEffect()) {
    commit(edit => { edit.effects = edit.effects.filter(effect => effect.id !== selection); }, {selection: null});
    return;
  }
  if (findMusic(project, selection)) {
    commit(edit => { if (selection === 'music') edit.music = null; else edit.musicCopies = edit.musicCopies.filter(track => track.id !== selection); }, { selection: null });
    return;
  }
  const index = project.clips.findIndex(clip => clip.id === selection);
  if (index < 0) return;
  const next = project.clips[index + 1] || project.clips[index - 1];
  commit(edit => { edit.clips.splice(index, 1); }, { selection: next?.id || null });
}

function addVideo(asset) {
  if (timeline.length >= 120) {
    renderLibrary();
    save();
    notify('The timeline already has 120 clips. Remove one to add another.');
    return;
  }
  const id = crypto.randomUUID();
  commit(edit => { edit.clips.push({ id, assetId: asset.id, start: 0, end: asset.duration, ...(edit.videoTracks ? { offset: duration, track: 0 } : {}) }); }, { selection: id, time: duration });
}

function useMusic(asset) {
  if (project.music?.assetId === asset.id) {
    select('music');
    return;
  }
  const offset = project.music?.offset || 0;
  commit(edit => { edit.music = { assetId: asset.id, start: 0, end: asset.duration, offset }; }, { selection: 'music' });
}

function select(id) {
  if (id === selection) return;
  gradeDraft = null;
  selection = id;
  for (const block of $('transition-lane').children) {
    block.setAttribute('aria-pressed', String(block.dataset.transition === id));
  }
  syncGradePreview();
  document.querySelectorAll('.clip').forEach(node => {
    const selected = node.dataset.clip === id;
    node.classList.toggle('selected', selected);
    node.querySelector('button').setAttribute('aria-pressed', selected);
  });
  renderInspector();
  refreshControls();
}

function render() {
  rebuildTimeline();
  $('project-name').value = project.name;
  const first = library[timeline[0]?.assetId];
  $('preview-surface').style.setProperty('--aspect', first ? first.width / first.height : 16 / 9);
  $('preview-format').hidden = !first;
  $('preview-format').textContent = first ? first.width + ' × ' + first.height : '';
  $('preview-empty').hidden = Boolean(first);
  video.hidden = !first;
  video.volume = project.sourceVolume;
  audio.volume = project.musicVolume;
  renderLibrary();
  renderTimeline();
  renderInspector();
  syncPreview(true);
  refreshControls();
}

function renderLibrary() {
  const cards = Object.values(library).map(asset => {
    const card = element('div', 'asset-card');
    const thumb = element('span', 'asset-thumb' + (asset.kind === 'audio' ? ' audio' : ''));
    if (asset.hasStill) {
      const image = element('img');
      image.src = mediaUrl(asset, 'still');
      image.alt = '';
      thumb.append(image);
    } else {
      thumb.textContent = asset.kind === 'audio' ? '♫' : '▸';
    }
    const details = element('div');
    const name = element('span', 'asset-name', asset.name);
    name.title = asset.name;
    details.append(name, element('span', 'asset-duration', timecode(asset.duration)));
    const label = (asset.kind === 'audio' ? 'Use soundtrack ' : 'Add clip ') + asset.name;
    const add = button('+', 'icon-button', () => asset.kind === 'audio' ? useMusic(asset) : addVideo(asset), label);
    add.title = label;
    card.append(thumb, details, add);
    return card;
  });
  $('media-list').replaceChildren(...cards);
}

const percent = seconds => 100 * seconds / extent + '%';

function formatTick(value, step) {
  if (step < .01) {
    const millis = Math.round(value * 1000);
    return String(Math.floor(millis / 60000)).padStart(2, '0') + ':' + ((millis % 60000) / 1000).toFixed(3).padStart(6, '0');
  }
  if (step >= 1) return timecode(value, false);
  return step < .1 ? timecode(value) : timecode(value).slice(0, -1);
}

function renderRuler() {
  rail.style.width = (zoom * 100) + '%';
  const width = Math.max(1, rail.clientWidth);
  const target = extent * 84 / width;
  const decade = 10 ** Math.floor(Math.log10(target));
  const step = ([1, 2, 5, 10].find(value => value * decade >= target) || 10) * decade;
  const ticks = [];
  const substep = step / 4;
  const first = Math.max(0, Math.floor(timelineScroll.scrollLeft / width * extent / substep) - 4);
  const last = Math.ceil((timelineScroll.scrollLeft + timelineScroll.clientWidth) / width * extent / substep) + 4;
  for (let index = first; index * substep < extent && index <= last; index++) {
    const major = index % 4 === 0;
    const value = index * substep;
    const tick = element('div', 'tick' + (major ? ' major' : ''));
    tick.style.left = percent(value);
    if (major) tick.append(element('span', '', formatTick(value, step)));
    ticks.push(tick);
  }
  ruler.replaceChildren(...ticks);
  refreshControls();
}

function positionBlock(node, start, length) {
  node.style.left = percent(start);
  node.style.width = percent(length);
}

function createClipNode(id, asset, start, length, audioClip = false) {
  const block = element('div', 'clip' + (audioClip ? ' music-clip' : '') + (selection === id ? ' selected' : ''));
  block.dataset.clip = id;
  if (syncGroup(project, id)) block.classList.add('sync-locked');
  positionBlock(block, start, length);
  const body = button('', 'clip-body', () => {
    select(id);
    if (!audioClip && segmentAt(playhead)?.id !== id) {
      pause();
      setTime(start);
    }
  }, (audioClip ? 'Soundtrack ' : 'Clip ') + asset.name + ', starts at ' + timecode(start));
  body.setAttribute('aria-pressed', selection === id);
  body.title = asset.name + (audioClip ? '' : ' · Drag to rearrange');
  body.append(element('span', 'clip-name', (syncGroup(project, id) ? '🔒 ' : '') + asset.name));
  if (!audioClip) {
    const clip = timeline.find(item => item.id === id);
    const names = clip && [appliedMotion(clip), ...clipEffects(clip).map(fx => effectTypes[fx.type])].filter(Boolean);
    if (names?.length) {
      body.append(element('span', 'clip-fx-badge', 'FX'));
      body.title = names.join(' · ') + ' — Select to manage in Inspector';
      body.setAttribute('aria-label', body.getAttribute('aria-label') + ', effects: ' + names.join(', '));
    }
    body.append(element('span', 'clip-length', timecode(length)));
    if (asset.hasStill) body.style.setProperty('--still', 'url(' + mediaUrl(asset, 'still') + ')');
  }
  block.append(body);
  return block;
}

function musicLength(music) {
  return Math.max(0, music.end - music.start);
}

function drawWaveform(canvas, asset, music, length) {
  const context = canvas.getContext('2d');
  if (!context || !asset.peaks?.length) return;
  const block = canvas.parentElement;
  const blockWidth = block.clientWidth;
  const view = timelineScroll.getBoundingClientRect();
  const bounds = block.getBoundingClientRect();
  const left = Math.max(0, view.left - bounds.left - 40);
  const right = Math.min(blockWidth, view.right - bounds.left + 40);
  const visibleWidth = Math.max(0, right - left);
  canvas.style.left = left + 'px';
  canvas.style.right = 'auto';
  canvas.style.width = visibleWidth + 'px';
  const bars = Math.max(1, Math.ceil(visibleWidth / 3));
  canvas.width = bars * 3;
  canvas.height = 20;
  context.fillStyle = '#a3d9bf';
  for (let index = 0; index < bars; index++) {
    const sourceTime = music.start + (left + (index + .5) * 3) / Math.max(1, blockWidth) * length;
    const bin = clamp(Math.floor(sourceTime / asset.duration * asset.peaks.length), 0, asset.peaks.length - 1);
    const height = Math.min(20, 2 + asset.peaks[bin] * 0.20);
    context.fillRect(index * 3, (20 - height) / 2, 2, height);
  }
}

function renderTransitions() {
  const lane = $('transition-lane');
  const label = $('transition-label');
  lane.hidden = label.hidden = !transitions.length;
  const scale = rail.clientWidth / extent || 1;
  const rows = [];
  lane.replaceChildren(...transitions.map(item => {
    const title = item.label + ' · ' + timecode(item.start) + '–' + timecode(item.end);
    const block = button('', 'transition-block', () => {
      pause();
      select(item.id);
      setTime((item.start + item.end) / 2);
    }, title);
    block.title = title;
    block.dataset.transition = item.id;
    block.setAttribute('aria-pressed', String(selection === item.id));
    // Keep short cuts clickable at overview zoom, anchored to their cut.
    const width = Math.max(18, (item.end - item.start) * scale);
    const extra = width - (item.end - item.start) * scale;
    const left = Math.max(0, item.start * scale - extra * (item.joined ? .5 : item.incoming ? 0 : 1));
    let row = rows.findIndex(end => end <= left + .01);
    if (row < 0) row = rows.length;
    rows[row] = left + width;
    block.style.left = left + 'px';
    block.style.width = width + 'px';
    block.style.top = (row * 32 + 4) + 'px';
    block.textContent = width < 52 ? '⋈' : item.label;
    return block;
  }));
  lane.style.height = label.style.height = rows.length * 32 + 'px';
}

function renderTimeline() {
  renderRuler();
  renderCaptionLane();
  renderEffectTracks();
  renderTransitions();
  const videoLane = $('video-lane');
  const musicLane = $('music-lane');
  const clips = timeline.map(segment => {
    const block = createClipNode(segment.id, library[segment.assetId], segment.position, segment.length);
    block.style.top = (((project.videoTracks || 1) - 1 - segment.track) * 76 + 8) + 'px';
    block.style.bottom = 'auto'; block.style.height = '60px';
    if (segment.hidden) block.classList.add('track-hidden');
    if (segment.hidden) block.classList.add('track-hidden');
    for (const edge of ['start', 'end']) {
      const handle = element('span', 'trim-handle trim-' + edge);
      handle.dataset.trim = edge;
      handle.title = 'Drag to trim ' + edge;
      block.append(handle);
    }
    return block;
  });
  videoLane.style.height = ((project.videoTracks || 1) * 76) + 'px';
  $('video-track-labels').replaceChildren(...Array.from({length: project.videoTracks || 1}, (_,index) => { const track=(project.videoTracks||1)-1-index; const hidden=project.hiddenVideoTracks?.includes(track); const row=element('div','track-label','Video '+(track+1)); const toggle=button(hidden?'Show':'Hide','button track-visibility',()=>commit(edit=>{const set=new Set(edit.hiddenVideoTracks||[]);set.has(track)?set.delete(track):set.add(track);edit.hiddenVideoTracks=[...set];}),'Toggle preview visibility for video track '+(track+1)); toggle.setAttribute('aria-pressed',String(!hidden)); row.append(toggle); return row; }));
  $('add-video-track').disabled = (project.videoTracks || 1) >= 6;
  videoLane.replaceChildren(...(clips.length ? clips : [element('span', 'lane-empty', 'Import footage to add video')]));

  const tracks = musicTracks(project);
  musicLane.replaceChildren();
  if (!tracks.length) musicLane.append(button('+ Add soundtrack', 'lane-empty', () => openPicker('audio'), 'Add soundtrack'));
  // Overlaps occupy separate rows so every copy remains selectable.
  const rowEnds = [];
  for (const music of tracks.sort((a,b) => a.offset - b.offset)) {
    let row = rowEnds.findIndex(end => end <= music.offset + .001);
    if (row < 0) row = rowEnds.length;
    rowEnds[row] = music.offset + musicLength(music);
    const asset = library[music.assetId];
    const length = musicLength(music);
    const block = createClipNode(music.id, asset, music.offset, length, true);
    block.style.top = (row * 58 + 5) + 'px';
    block.style.bottom = 'auto';
    block.style.height = '48px';
    const canvas = element('canvas', 'waveform');
    canvas.setAttribute('aria-hidden', 'true');
    block.prepend(canvas);
    musicLane.append(block);
    drawWaveform(canvas, asset, music, length);
  }
  musicLane.style.height = Math.max(68, rowEnds.length * 58 + 10) + 'px';
  $('timeline-summary').textContent = timeline.length
    ? timeline.length + (timeline.length === 1 ? ' clip' : ' clips') + ' · ' + timecode(duration)
    : 'No clips';
}

function inspectorSection(title) {
  const section = element('section', 'inspector-section');
  section.append(element('h3', '', title));
  return section;
}

function numericField(label, value, min, max, change) {
  const field = element('label', 'number-field');
  const input = element('input');
  input.type = 'number';
  input.step = 'any';
  input.min = String(min);
  input.max = String(max);
  input.value = String(round(value));
  input.addEventListener('change', () => {
    if (!Number.isFinite(input.valueAsNumber)) {
      input.value = String(round(value));
      return;
    }
    const next = clamp(round(input.valueAsNumber), min, max);
    if (Math.abs(next - value) <= 0.00001) input.value = String(round(value));
    else change(next);
  });
  field.append(element('span', '', label), input);
  return field;
}

function volumeField(label, property, target, disabled) {
  const field = element('label', 'volume-field');
  const row = element('span', 'volume-label');
  const value = Math.round(project[property] * 100);
  const display = element('output', '', value + '%');
  const input = element('input');
  input.type = 'range';
  input.setAttribute('aria-label', label);
  input.min = '0';
  input.max = '100';
  input.value = String(value);
  input.disabled = disabled;
  input.addEventListener('input', () => {
    display.textContent = input.value + '%';
    target.volume = input.valueAsNumber / 100;
  });
  input.addEventListener('change', () => {
    const next = input.valueAsNumber / 100;
    if (next !== project[property]) {
      rememberEdit();
      project[property] = next;
      save();
      refreshControls();
    }
  });
  row.append(element('span', '', label), display);
  field.append(row, input);
  return field;
}

function updateClip(id, updates, time) {
  const options = time === undefined ? {} : { time };
  commit(edit => { Object.assign(edit.clips.find(clip => clip.id === id), updates); }, options);
}

function moveClip(id, direction) {
  const index = timeline.findIndex(clip => clip.id === id);
  const destination = timeline[index + direction];
  const clip = timeline[index];
  if (!destination) return;
  const position = direction < 0 ? destination.position : clip.position + destination.length;
  commit(edit => {
    const [moved] = edit.clips.splice(index, 1);
    edit.clips.splice(index + direction, 0, moved);
  }, { time: position });
}

function inspectorTabs() {
  const tabs = element('div', 'inspector-tabs');
  tabs.setAttribute('role', 'group');
  tabs.setAttribute('aria-label', 'Clip inspector view');
  for (const [view, label] of [['edit', 'Edit'], ['adjust', 'Adjust'], ['cleanup', 'Cleanup']]) {
    const tab = button(label, 'button inspector-tab', () => {
      if (view === inspectorView) return;
      inspectorView = view;
      renderInspector();
      $('inspector-content').querySelector('[aria-pressed="true"]')?.focus();
    });
    tab.setAttribute('aria-pressed', String(inspectorView === view));
    tabs.append(tab);
  }
  return tabs;
}

async function loadPreviewLook(id) {
  pendingLooks.add(id);
  try {
    const response = await fetch('/api/luts/' + id);
    if (!response.ok) throw new Error('The LUT file could not be loaded.');
    previewLooks.set(id, parseCube(await response.text()));
  } catch (error) {
    previewLooks.set(id, null);
    notify(error.message);
  } finally {
    pendingLooks.delete(id);
    syncGradePreview();
    syncCleanupGrade();
  }
}

function syncGradePreview(segment = segmentAt(playhead)) {
  const grade = gradeDraft && gradeDraft.id === segment?.id ? gradeDraft.values : segment?.grade;
  const active = hasGradeEffect(grade);
  compareGrade.hidden = !active;
  if (!active) originalView = false;
  compareGrade.setAttribute('aria-pressed', String(originalView));
  const lookId = grade?.lut?.amount ? grade.lut.id : null;
  const cube = lookId ? previewLooks.get(lookId) : null;
  if (lookId && !previewLooks.has(lookId) && !pendingLooks.has(lookId)) void loadPreviewLook(lookId);
  const hasManual = grade && Object.keys(grade).some(key => key !== 'lut');
  showGrade(!originalView && active && (hasManual || cube) ? grade : null, cube);
  if (!playing) drawEffects(playbackEffects, playhead, video, Boolean(segment), true);
}

function previewSelectedClip(segment) {
  if (segmentAt(playhead)?.id !== segment.id) {
    pause();
    setTime(segment.position);
    keepPlayheadVisible();
  }
  originalView = false;
}

function changeGrades(values, ids) {
  gradeDraft = null;
  const targets = new Set(ids);
  const next = normalizeGrade(values);
  const signature = JSON.stringify(next);
  const changed = project.clips.filter(clip =>
    targets.has(clip.id) && JSON.stringify(normalizeGrade(clip.grade)) !== signature
  );
  if (changed.length) {
    rememberEdit();
    for (const clip of changed) {
      if (next) clip.grade = next;
      else delete clip.grade;
    }
    const changedIds = new Set(changed.map(clip => clip.id));
    for (const segment of timeline) {
      if (changedIds.has(segment.id)) segment.grade = next;
    }
    save();
    refreshControls();
  }
  syncGradePreview();
  return changed.length;
}

function gradeReadout(value, control) {
  const number = control.step === 1 ? String(value) : value.toFixed(1);
  return (value > 0 ? '+' : '') + number + (control.unit || '');
}

function renderLutSection(segment, onUpdate) {
  const section = inspectorSection('LUT');
  section.classList.add('lut-section');
  const selectLook = element('select', 'lut-select');
  selectLook.setAttribute('aria-label', 'Cinematic LUT');
  const fileInput = element('input');
  fileInput.type = 'file';
  fileInput.accept = '.cube';
  fileInput.hidden = true;
  const importButton = button('Import .cube', 'button secondary lut-import', () => fileInput.click());
  const field = element('label', 'grade-field');
  const row = element('span', 'grade-label');
  const output = element('output');
  const intensity = element('input');
  intensity.type = 'range';
  intensity.min = '0';
  intensity.max = '100';
  intensity.setAttribute('aria-label', 'LUT intensity');
  row.append(element('span', '', 'Intensity'), output);
  field.append(row, intensity);

  function refresh() {
    const current = timeline.find(item => item.id === segment.id);
    const selected = current?.grade?.lut;
    const options = [element('option', '', 'No LUT')];
    options[0].value = '';
    for (const source of ['DAEDAL', 'Imported']) {
      const entries = lookCatalog.filter(look => (look.source || 'Imported') === source);
      if (!entries.length) continue;
      const group = element('optgroup');
      group.label = source === 'DAEDAL' ? 'DAEDAL · Rec.709' : 'Imported';
      for (const look of entries) {
        const option = element('option', '', look.name);
        option.value = look.id;
        group.append(option);
      }
      options.push(group);
    }
    if (selected && !lookCatalog.some(look => look.id === selected.id)) {
      const missing = element('option', '', 'Saved LUT');
      missing.value = selected.id;
      options.push(missing);
    }
    selectLook.replaceChildren(...options);
    selectLook.value = selected?.id || '';
    field.hidden = !selected;
    intensity.value = String(selected?.amount ?? 100);
    output.textContent = intensity.value + '%';
  }

  function use(id) {
    const current = timeline.find(item => item.id === segment.id);
    if (!current) return;
    if (selection === segment.id) previewSelectedClip(current);
    changeGrades({
      ...current.grade,
      lut: id ? { id, amount: current.grade?.lut?.amount ?? 100 } : null,
    }, [current.id]);
    refresh();
    onUpdate();
  }

  selectLook.addEventListener('change', () => use(selectLook.value));
  intensity.addEventListener('input', () => {
    if (!segment.grade?.lut) return;
    previewSelectedClip(segment);
    gradeDraft = { id: segment.id, values: normalizeGrade({
      ...segment.grade, lut: { ...segment.grade.lut, amount: intensity.valueAsNumber },
    }) };
    output.textContent = intensity.value + '%';
    syncGradePreview();
  });
  intensity.addEventListener('change', () => {
    if (!segment.grade?.lut) return;
    changeGrades({
      ...segment.grade, lut: { ...segment.grade.lut, amount: intensity.valueAsNumber },
    }, [segment.id]);
    onUpdate();
  });
  intensity.addEventListener('pointercancel', () => {
    gradeDraft = null;
    refresh();
    syncGradePreview();
  });
  fileInput.addEventListener('change', async () => {
    const file = fileInput.files[0];
    fileInput.value = '';
    if (!file) return;
    if (!file.name.toLowerCase().endsWith('.cube')) {
      notify('Choose a .cube file from an extracted LUT pack.');
      return;
    }
    importButton.disabled = true;
    importButton.textContent = 'Importing…';
    try {
      const look = await responseJson(await fetch('/api/luts', {
        method: 'POST',
        headers: { 'X-File-Name': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' },
        body: file,
      }));
      if (!lookCatalog.some(entry => entry.id === look.id)) lookCatalog.push(look);
      use(look.id);
    } catch (error) {
      notify(error.message);
    } finally {
      importButton.disabled = false;
      importButton.textContent = 'Import .cube';
    }
  });

  section.append(selectLook, importButton, fileInput, field);
  refresh();
  return { section, refresh };
}

function renderAdjustments(segment) {
  const asset = library[segment.assetId];
  const heading = element('div', 'adjust-heading');
  const name = element('p', 'inspector-asset', asset.name);
  const fields = [];
  const reset = button('Reset', 'button secondary reset-grade', () => {
    changeGrades(null, [segment.id]);
    refreshFields();
  }, 'Reset adjustments');
  reset.disabled = !segment.grade;
  heading.append(name, reset);
  const lut = renderLutSection(segment, () => { reset.disabled = !segment.grade; });

  function refreshFields() {
    for (const { input, output, control } of fields) {
      const value = segment.grade?.[control.key] || 0;
      input.value = String(value);
      output.textContent = gradeReadout(value, control);
    }
    reset.disabled = !segment.grade;
    lut.refresh();
  }

  const actions = element('div', 'grade-actions');
  actions.setAttribute('role', 'group');
  actions.setAttribute('aria-label', 'Copy and apply adjustments');

  const copy = button('Copy', 'button secondary', () => {
    copiedGrade = normalizeGrade(segment.grade);
    paste.disabled = false;
    notify('Adjustment settings copied.');
  }, 'Copy settings');
  copy.title = 'Copy this clip’s light, color, and LUT settings';

  const paste = button('Paste', 'button secondary', () => {
    if (copiedGrade === undefined) return;
    previewSelectedClip(segment);
    const changed = changeGrades(copiedGrade, [segment.id]);
    refreshFields();
    notify(changed ? 'Settings applied to the selected clip.' : 'This clip already has those settings.');
  }, 'Paste settings');
  paste.title = 'Replace this clip’s adjustments with the copied settings';
  paste.disabled = copiedGrade === undefined;

  const apply = button('Apply to all', 'button secondary', () => {
    originalView = false;
    const changed = changeGrades(segment.grade, timeline.map(clip => clip.id));
    notify(changed ? 'Settings applied to all ' + timeline.length + ' clips.' : 'All clips already have these settings.');
  }, 'Apply settings to all clips');
  apply.title = 'Replace the adjustments on every video clip with this clip’s settings';
  apply.disabled = timeline.length < 2;
  actions.append(copy, paste, apply);

  function group(title, controls) {
    const section = element('details', 'grade-group');
    section.open = title === 'Light';
    const summary = element('summary', '', title);
    const sliders = element('div', 'grade-sliders');
    for (const control of controls) {
      const { key, label, min, max, step } = control;
      const value = segment.grade?.[key] || 0;
      const field = element('label', 'grade-field');
      const row = element('span', 'grade-label');
      const output = element('output', '', gradeReadout(value, control));
      const input = element('input');
      input.type = 'range';
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(value);
      input.setAttribute('aria-label', label);

      input.addEventListener('input', () => {
        previewSelectedClip(segment);
        const values = normalizeGrade({ ...segment.grade, [key]: input.valueAsNumber });
        gradeDraft = { id: segment.id, values };
        output.textContent = gradeReadout(input.valueAsNumber, control);
        reset.disabled = !values;
        syncGradePreview();
      });
      input.addEventListener('change', () => {
        changeGrades({ ...segment.grade, [key]: input.valueAsNumber }, [segment.id]);
        reset.disabled = !segment.grade;
      });
      input.addEventListener('pointercancel', () => {
        gradeDraft = null;
        input.value = String(segment.grade?.[key] || 0);
        output.textContent = gradeReadout(input.valueAsNumber, control);
        reset.disabled = !segment.grade;
        syncGradePreview();
      });
      fields.push({ input, output, control });
      row.append(element('span', '', label), output);
      field.append(row, input);
      sliders.append(field);
    }
    section.append(summary, sliders);
    return section;
  }

  return [heading, actions, lut.section, group('Light', gradeControls.light), group('Color', gradeControls.color)];
}

function cleanupRunning(job) {
  return job?.state === 'running' || job?.state === 'cancelling';
}

function canUseCleanup(clip, job) {
  return clip && clip.assetId === job.assetId
    && Math.abs(clip.start - job.start) < 0.000001 && Math.abs(clip.end - job.end) < 0.000001;
}

function cleanupFrames(job) {
  const total = Math.max(1, Math.ceil((job.end - job.start) * 30 - 0.000001));
  const done = clamp(Math.round(job.progress * total / 0.97), 0, total);
  return { total, done };
}

function trackCleanupRate(job) {
  if (job.state !== 'running') {
    cleanupRates.delete(job.id);
    return;
  }
  const { total, done } = cleanupFrames(job);
  if (!done || done === total) return;
  const now = performance.now();
  const rate = cleanupRates.get(job.id);
  if (!rate) {
    cleanupRates.set(job.id, { start: now, first: done, latest: done, end: now });
  } else if (done > rate.latest) {
    rate.latest = done;
    rate.end = now;
  }
}

function cleanupProgressText(job) {
  if (job.state === 'cancelling') return 'Cancelling cleanup…';
  const { total, done } = cleanupFrames(job);
  if (done === 0) return job.mode !== 'ai' ? 'Preparing cleanup…' : 'Preparing the model and cleaning the first frame…';
  if (done === total) return 'Preparing the cleaned preview…';
  const percentage = (done * 100 / total).toFixed(1);
  const text = done.toLocaleString() + ' of ' + total.toLocaleString() + ' frames · ' + percentage + '%';
  const rate = cleanupRates.get(job.id);
  if (!rate || rate.latest - rate.first < 3 || rate.end - rate.start < 3000) return text;
  const remaining = (total - done) * (rate.end - rate.start) / (rate.latest - rate.first) / 1000;
  if (remaining < 60) return text + ' · under a minute left';
  const minutes = Math.ceil(remaining / 60);
  const hours = Math.floor(minutes / 60);
  const duration = hours ? hours + 'h ' + minutes % 60 + 'm' : minutes + 'm';
  return text + ' · about ' + duration + ' left';
}

async function pollCleanup(job) {
  try {
    const status = await responseJson(await fetch('/api/cleanup/' + job.id));
    if (cleanupJobs.get(job.clipId)?.id !== status.id) return;
    cleanupJobs.set(status.clipId, status);
    trackCleanupRate(status);
    refreshCleanupPanel?.();
    if (cleanupRunning(status)) {
      window.setTimeout(() => { void pollCleanup(status); }, 800);
    } else if (status.state === 'ready') {
      notify(status.sampleOnly ? 'Cleanup sample ready to compare.' : 'Cleaned clip ready to review.');
    }
  } catch (error) {
    if (cleanupJobs.get(job.clipId)?.id !== job.id) return;
    cleanupJobs.set(job.clipId, { ...job, state: 'failed', error: error.message });
    refreshCleanupPanel?.();
  }
}

async function beginCleanup(segment, settings, sample = false) {
  if (!cleanupAvailable || cleanupStarting || [...cleanupJobs.values()].some(cleanupRunning)) return;
  cleanupStarting = true;
  refreshCleanupPanel?.();
  const current = segmentAt(playhead);
  const sourceTime = current?.id === segment.id ? segment.start + playhead - segment.position : segment.start;
  const start = sample ? clamp(sourceTime, segment.start, Math.max(segment.start, segment.end - 1)) : segment.start;
  const end = sample ? Math.min(start + 1, segment.end) : segment.end;
  try {
    const job = await responseJson(await fetch('/api/cleanup', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clipId: segment.id, assetId: segment.assetId, start, end, ...settings,
        sampleOnly: start !== segment.start || end !== segment.end,
      }),
    }));
    cleanupJobs.set(segment.id, job);
    void pollCleanup(job);
  } catch (error) {
    notify(error.message);
  } finally {
    cleanupStarting = false;
    refreshCleanupPanel?.();
  }
}

async function cancelCleanup(job) {
  try {
    const status = await responseJson(await fetch('/api/cleanup/' + job.id + '/cancel', { method: 'POST' }));
    if (cleanupRunning(cleanupJobs.get(job.clipId))) cleanupJobs.set(status.clipId, status);
    refreshCleanupPanel?.();
  } catch (error) {
    notify(error.message);
  }
}

function renderCleanup(segment) {
  const asset = library[segment.assetId];
  const section = inspectorSection('Cleanup');
  const intro = element('p', 'inspector-empty');
  const method = element('select', 'lut-select');
  method.setAttribute('aria-label', 'Cleanup method');
  for (const [value, label] of [['fast', 'Fast · denoise & sharpen'], ['balanced', 'Balanced · preserve detail'], ['ai', 'AI · detail restoration']]) {
    const option = element('option', '', label);
    option.value = value;
    option.disabled = value === 'ai' && !aiCleanupAvailable;
    method.append(option);
  }
  const saved = cleanupSettings.get(segment.id) || { denoise: 45, sharpen: 15, mode: 'balanced' };
  cleanupSettings.set(segment.id, saved);
  method.value = saved.mode || 'balanced';
  const updateMethod = () => {
    saved.mode = method.value;
    intro.textContent = saved.mode === 'fast'
      ? 'Fast temporal denoising and sharpening at the source resolution.'
      : saved.mode === 'balanced'
      ? 'Preserves edges with gentle spatial and temporal denoising. Start at 45% to retain texture.'
      : 'Neural detail restoration. A 50-second 4K clip can take around two hours.';
  };
  method.addEventListener('change', updateMethod);
  updateMethod();
  const sliders = [];
  for (const [key, name] of [['denoise', 'Denoise'], ['sharpen', 'Sharpen']]) {
    const field = element('label', 'grade-field');
    const row = element('span', 'grade-label');
    const value = element('output', '', saved[key] + '%');
    const input = element('input');
    input.type = 'range';
    input.min = '0';
    input.max = '100';
    input.value = String(saved[key]);
    input.setAttribute('aria-label', name);
    input.addEventListener('input', () => {
      saved[key] = input.valueAsNumber;
      value.textContent = input.value + '%';
    });
    row.append(element('span', '', name), value);
    field.append(row, input);
    sliders.push(input);
    section.append(field);
  }

  const note = element('p', 'inspector-empty cleanup-note', 'Test a second before processing a long clip.');
  const status = element('p', 'inspector-empty cleanup-status');
  status.setAttribute('role', 'status');
  const progress = element('progress', 'cleanup-progress');
  progress.max = 100;
  progress.setAttribute('aria-label', 'Cleanup progress');
  const actions = element('div', 'grade-actions cleanup-actions');
  const sample = button('Test 1 second', 'button secondary', () => { void beginCleanup(segment, saved, true); });
  const run = button('Clean clip', 'button primary', () => { void beginCleanup(segment, saved); });
  const cancel = button('Cancel', 'button secondary', () => {
    const job = cleanupJobs.get(segment.id);
    if (job) void cancelCleanup(job);
  });
  const review = button('Compare result', 'button secondary', () => {
    const result = reviewable();
    if (result) openCleanupReview(result);
  });
  actions.append(sample, run, cancel, review);

  function reviewable() {
    const job = cleanupJobs.get(segment.id);
    if (job?.state === 'ready' && (job.assetId === segment.assetId || job.asset.id === segment.assetId)) return job;
    if (asset.cleanup) return { state: 'ready', clipId: segment.id, ...asset.cleanup, asset };
    return null;
  }

  refreshCleanupPanel = () => {
    const job = cleanupJobs.get(segment.id);
    const busy = cleanupRunning(job);
    const engineBusy = cleanupStarting || [...cleanupJobs.values()].some(cleanupRunning);
    for (const input of sliders) input.disabled = busy || !cleanupAvailable;
    run.disabled = sample.disabled = engineBusy || !cleanupAvailable;
    method.disabled = busy;
    cancel.hidden = !busy;
    cancel.disabled = job?.state === 'cancelling';
    const result = reviewable();
    review.hidden = !result;
    note.hidden = busy || !cleanupAvailable;
    progress.hidden = !busy;
    progress.value = (job?.progress || 0) * 100;
    status.textContent = !cleanupAvailable ? 'Local cleanup is unavailable.'
      : busy ? cleanupProgressText(job)
      : result?.asset.id === segment.assetId ? 'This clip is using the cleaned copy.'
      : result ? 'Cleaned copy ready to compare.'
      : job?.state === 'failed' ? job.error
      : job?.state === 'cancelled' ? 'Cleanup cancelled.' : '';
    status.hidden = !status.textContent;
  };
  section.prepend(method, intro);
  section.append(note, status, progress, actions);
  refreshCleanupPanel();
  return [element('p', 'inspector-asset', asset.name), section];
}

function updateCleanupTransport() {
  if (!cleanupComparison) return;
  const { job, cleaned, pending } = cleanupComparison;
  const offset = cleaned ? 0 : job.start;
  const max = job.end - job.start;
  const elapsed = pending ? Number($('cleanup-scrub').value) : clamp(cleanupVideo.currentTime - offset, 0, max);
  $('cleanup-scrub').value = String(elapsed);
  $('cleanup-time').textContent = timecode(elapsed);
  $('play-cleanup-preview').textContent = cleanupVideo.paused ? 'Play' : 'Pause';
  if (!pending && cleanupVideo.currentTime >= offset + max && !cleanupVideo.paused) {
    cleanupVideo.pause();
    cleanupVideo.currentTime = offset + max;
  }
}

function syncCleanupGrade() {
  const grade = cleanupComparison?.grade;
  const lookId = grade?.lut?.amount ? grade.lut.id : null;
  const cube = lookId ? previewLooks.get(lookId) : null;
  if (lookId && !previewLooks.has(lookId) && !pendingLooks.has(lookId)) void loadPreviewLook(lookId);
  showCleanupGrade(hasGradeEffect(grade) ? grade : null, cube);
}

function showCleanupVersion(cleaned, elapsed = 0, resume = false) {
  const context = cleanupComparison;
  if (!context) return;
  const { job } = context;
  context.cleaned = cleaned;
  context.pending = true;
  $('cleanup-original').setAttribute('aria-pressed', String(!cleaned));
  $('cleanup-cleaned').setAttribute('aria-pressed', String(cleaned));
  $('cleanup-scrub').value = String(elapsed);
  cleanupVideo.pause();
  showCleanupGrade(null);
  $('play-cleanup-preview').disabled = true;
  $('cleanup-scrub').disabled = true;
  cleanupVideo.onloadedmetadata = () => {
    if (cleanupComparison !== context) return;
    const offset = cleaned ? 0 : job.start;
    cleanupVideo.currentTime = clamp(offset + elapsed, 0, cleanupVideo.duration);
    context.pending = false;
    syncCleanupGrade();
    $('play-cleanup-preview').disabled = false;
    $('cleanup-scrub').disabled = false;
    updateCleanupTransport();
    if (resume) void cleanupVideo.play().catch(() => {});
  };
  cleanupVideo.src = '/media/' + (cleaned ? job.asset.id : job.assetId) + '/preview';
  updateCleanupTransport();
}

function openCleanupReview(job) {
  pause();
  cleanupComparison = { job, cleaned: true, pending: true };
  $('cleanup-scrub').max = String(job.end - job.start);
  const use = $('accept-cleanup');
  use.textContent = job.sampleOnly ? 'Clean full clip' : 'Use cleaned clip';
  const clip = timeline.find(item => item.id === job.clipId);
  cleanupComparison.grade = normalizeGrade(clip?.grade);
  $('cleanup-grade-note').hidden = !hasGradeEffect(cleanupComparison.grade);
  use.hidden = job.sampleOnly ? clip?.assetId !== job.assetId : !canUseCleanup(clip, job);
  $('cleanup-review').showModal();
  showCleanupVersion(true);
}

function acceptCleanup() {
  const job = cleanupComparison?.job;
  if (!job) return;
  const segment = timeline.find(clip => clip.id === job.clipId);
  if (job.sampleOnly && segment?.assetId === job.assetId) {
    $('cleanup-review').close();
    void beginCleanup(segment, { denoise: job.denoise, sharpen: job.sharpen, mode: job.mode || 'ai' });
    return;
  }
  if (!canUseCleanup(segment, job)) {
    notify('The clip changed. Run cleanup on the current selection.');
    return;
  }
  if (segment.length > job.asset.duration + 0.000001) {
    notify('The cleaned copy is shorter than the selected clip.');
    return;
  }
  library[job.asset.id] = job.asset;
  $('cleanup-review').close();
  const time = segmentAt(playhead)?.id === segment.id ? playhead : segment.position;
  if (!commit(edit => {
    Object.assign(edit.clips.find(clip => clip.id === segment.id), {
      assetId: job.asset.id, start: 0, end: Math.min(segment.length, job.asset.duration),
    });
  }, { selection: segment.id, time })) return;
  notify('Cleaned copy applied to the selected clip.');
}

function appliedMotion(clip) {
  if (!clip?.motionOriginal) return '';
  return clip.motionLabel || library[clip.assetId]?.name.split(' – ')[0].replace(/^\d+ - |\.mp4$/gi, '') || 'Motion';
}

function clipEffects(clip) {
  return previewEffects.filter(fx => fx.start < clip.finish - 1e-6 && fx.end > clip.position + 1e-6);
}

function restoreClipMotion(clip) {
  const targets = timeline.filter(item => item.id === clip.id ||
    (clip.motionPair === item.id && item.motionPair === clip.id));
  if (targets.some(item => !library[item.motionOriginal?.assetId])) {
    notify('The original media is missing from this project.');
    return false;
  }
  const restored = commit(edit => {
    for (const item of targets) {
      const target = edit.clips.find(c => c.id === item.id);
      restoreMotionSource(target);
    }
  }, {time:clip.position, selection:clip.id});
  if (restored) notify('Motion removed. Undo to bring it back.');
  return restored;
}

function appliedPanel(clip) {
  const label = appliedMotion(clip);
  const effects = clipEffects(clip);
  if (!label && !effects.length) return null;
  const panel = inspectorSection('Applied effects');
  if (label) {
    panel.append(button('Remove ' + label, 'button secondary', () => restoreClipMotion(clip)));
    if (clip.motionPair) panel.append(element('small', 'inspector-empty', 'Removes both halves of the transition.'));
  }
  for (const fx of effects) {
    const row = element('div', 'applied-row');
    const name = effectTypes[fx.type];
    row.append(button(name + ' · ' + timecode(fx.start), 'button secondary', () => select(fx.id)),
      button('Remove', 'button secondary', () => {
        commit(edit => { edit.effects = edit.effects.filter(item => item.id !== fx.id); });
      }, 'Remove ' + name + ' at ' + timecode(fx.start)));
    panel.append(row);
  }
  return panel;
}

function renderInspector() {
  const segment = timeline.find(clip => clip.id === selection);
  const tabs = segment ? [inspectorTabs(), appliedPanel(segment)].filter(Boolean) : [];
  const inspector = $('inspector-content');
  refreshCleanupPanel = null;
  const effect = selectedEffect();
  if (focusEffectId !== effect?.id) {
    focusEffectId = null;
    previewSurface.classList.remove('pick-focus');
  }
  const transition = selectedTransition();
  if (transition) {
    const {clip, label, start, end} = transition;
    const section = inspectorSection('Transition');
    section.append(element('p', 'inspector-asset', label),
      element('p', 'inspector-empty', timecode(start) + '–' + timecode(end)));
    if (clip.motionPair) section.append(element('p', 'inspector-empty', 'Removing this restores both sides of the cut.'));
    if (label.includes(' + ')) section.append(element('p', 'inspector-empty', 'These moves were rendered together. Removing restores the original shot.'));
    section.append(button('Remove transition', 'button secondary', () => restoreClipMotion(clip)),
      button('Select clip', 'button secondary', () => select(clip.id)));
    inspector.replaceChildren(section);
    inspector.scrollTop = 0;
    return;
  }
  const caption = selectedCaption();
  if (caption) {
    const section = inspectorSection('Caption');
    section.append(element('p', 'inspector-asset', caption.text),
      element('p', 'inspector-empty', timecode(caption.start) + '–' + timecode(caption.end)));
    inspector.replaceChildren(section);
    inspector.scrollTop = 0;
    return;
  }
  if (effect) {
    inspector.replaceChildren(effectInspector(effect));
    inspector.scrollTop = 0;
    return;
  }
  if (segment && inspectorView === 'cleanup') {
    inspector.replaceChildren(...tabs, ...renderCleanup(segment));
    inspector.scrollTop = 0;
    return;
  }
  if (segment && inspectorView === 'adjust') {
    inspector.replaceChildren(...tabs, ...renderAdjustments(segment));
    inspector.scrollTop = 0;
    return;
  }
  const music = findMusic(project, selection);
  const detail = inspectorSection(music ? 'Soundtrack' : 'Clip');
  if (music) {
    const asset = library[music.assetId];
    detail.append(
      element('p', 'inspector-asset', asset.name),
      element('p', 'inspector-empty', 'Duplicate repeats this source range. Music beyond the video’s end is kept here but is not played or exported.'),
      numericField('Starts at (s)', music.offset, 0, Math.max(extent, music.offset, minClip), value => {
        commit(edit => { findMusic(edit, selection).offset = value; });
      }),
      numericField('Source in (s)', music.start, 0, music.end - minClip, value => {
        commit(edit => { findMusic(edit, selection).start = value; });
      }),
      numericField('Source out (s)', music.end, music.start + minClip, asset.duration, value => {
        commit(edit => { findMusic(edit, selection).end = value; });
      }),
    );
  } else if (segment) {
    const asset = library[segment.assetId];
    detail.append(
      element('p', 'inspector-asset', asset.name),
      numericField('Source in (s)', segment.start, 0, segment.end - minClip, value => {
        updateClip(segment.id, { start: value }, segment.position);
      }),
      numericField('Source out (s)', segment.end, segment.start + minClip, asset.duration, value => {
        updateClip(segment.id, { end: value }, Math.min(playhead, segment.position + value - segment.start));
      }),
    );
    const controls = element('div', 'inspector-buttons');
    const earlier = button('← Move earlier', 'button secondary', () => moveClip(segment.id, -1));
    const later = button('Move later →', 'button secondary', () => moveClip(segment.id, 1));
    earlier.disabled = timeline[0].id === segment.id;
    later.disabled = timeline.at(-1).id === segment.id;
    controls.append(earlier, later);
    if (!project.videoTracks) detail.append(controls);
    else {
      const field = element('label', 'number-field');
      field.append(element('span', '', 'Video track'));
      const trackPicker = element('select');
      for (let track=0;track<project.videoTracks;track++) {
        const option = element('option', '', 'Video ' + (track+1)); option.value=track; trackPicker.append(option);
      }
      trackPicker.value = String(segment.track);
      trackPicker.addEventListener('change', () => updateClip(segment.id, { track: Number(trackPicker.value) }));
      field.append(trackPicker);
      detail.append(field, numericField('Timeline start (s)', segment.position, 0, 21600, value => updateClip(segment.id, { offset: value }, value)), element('p', 'inspector-empty', 'Higher tracks cover lower tracks. Drag horizontally to align, or vertically to change tracks. Empty sections show black.'));
    }
  } else {
    detail.append(element('p', 'inspector-empty', 'Select a clip to trim it or change its position.'));
  }

  if (syncGroup(project, selection)) {
    detail.append(element('p', 'inspector-empty', 'Sync locked: video position, trims, and the music below are protected. Edits before this clip are blocked if they would shift it. Unlock sync to change timing.'));
    detail.querySelectorAll('input, button, select').forEach(control => { control.disabled = true; });
  }
  const mix = inspectorSection('Audio mix');
  mix.append(
    volumeField('Original sound', 'sourceVolume', video, !timeline.length),
    volumeField('Music', 'musicVolume', audio, !musicTracks(project).length),
  );
  inspector.replaceChildren(...tabs, detail, mix);
  inspector.scrollTop = 0;
}

function refreshControls() {
  $('preview-time').textContent = timecode(playhead);
  $('preview-duration').textContent = timecode(duration);
  $('playhead').style.left = percent(playhead);
  ruler.setAttribute('aria-valuenow', String(round(playhead)));
  ruler.setAttribute('aria-valuemax', String(round(duration)));
  ruler.setAttribute('aria-valuetext', timecode(playhead));
  $('split').disabled = !splitCandidate() || timeline.length >= 120;
  $('join-clips').disabled = !joinCandidate();
  $('delete').disabled = !selection;
  $('duplicate').disabled = !selection || !!selectedTransition() || (selectedEffect() && previewEffects.length >= maxEffects)
    || (selectedCaption() && project.captions.length >= maxCaptions);
  $('motion-open').disabled = !motionSelection();
  $('add-effect').disabled = !duration || previewEffects.length >= maxEffects;
  $('add-effect-track').disabled = (project.effectTracks || 0) >= maxEffectTracks;
  const group = syncGroup(project, selection);
  $('lock-sync').disabled = !group && !timeline.some(clip => clip.id === selection);
  $('lock-sync').textContent = group ? '🔓 Unlock sync' : '🔒 Lock sync';
  $('lock-sync').setAttribute('aria-pressed', String(Boolean(group)));
  $('play').disabled = !timeline.length;
  $('play').classList.toggle('playing', playing);
  $('play').setAttribute('aria-label', playing ? 'Pause' : 'Play');
  $('play').title = playing ? 'Pause (Space)' : 'Play (Space)';
  $('jump-start').disabled = !timeline.length;
  $('jump-end').disabled = !timeline.length;
  $('undo').disabled = !undoStack.length;
  $('header-undo').disabled = !undoStack.length;
  $('redo').disabled = !redoStack.length;
  $('export').disabled = !timeline.length;
  $('zoom-out').disabled = zoom <= 1;
  $('zoom-in').disabled = zoom >= maxZoom;
  $('zoom').setAttribute('aria-valuetext', zoom.toFixed(1) + '× zoom');
  $('zoom').title = zoom.toFixed(1) + '× zoom';
}

function seekVideo(position) {
  pendingVideoSeek = position;
  if (video.readyState < 1) return;
  pendingVideoSeek = null;
  const seekTo = clamp(position, 0, Number.isFinite(video.duration) ? Math.max(0, video.duration - 0.001) : position);
  if (Math.abs(video.currentTime - seekTo) > 0.008) video.currentTime = seekTo;
}

function syncMusic(hardSeek = false) {
  const tracks = musicTracks(project);
  for (const [id, player] of musicPlayers) {
    if (!tracks.some(track => track.id === id)) { player.audio.pause(); player.audio.removeAttribute('src'); player.audio.load(); musicPlayers.delete(id); }
  }
  for (const track of tracks) {
    let player = musicPlayers.get(track.id);
    if (!player) {
      player = { audio: new Audio(), assetId: null, pending: false };
      player.audio.preload = 'auto';
      player.audio.addEventListener('loadedmetadata', () => syncMusic(true));
      musicPlayers.set(track.id, player);
    }
    const sound = player.audio;
    sound.volume = project.musicVolume;
    if (player.assetId !== track.assetId) { sound.pause(); sound.src = mediaUrl(library[track.assetId]); player.assetId = track.assetId; }
    if (!duration || playhead < track.offset || playhead >= duration || playhead >= track.offset + track.end - track.start) { sound.pause(); continue; }
    const position = track.start + playhead - track.offset;
    if (sound.readyState >= 1 && (hardSeek || (!playing && Math.abs(sound.currentTime - position) > .15))) sound.currentTime = Math.min(position, sound.duration);
    if (playing) {
      if (sound.paused && !player.pending) {
        player.pending = true;
        sound.play().catch(error => { if (error.name === 'NotAllowedError') notify('Press Play again to hear the soundtrack.'); }).finally(() => { player.pending = false; });
      }
    } else sound.pause();
  }
}

function syncPreview(hardSeek = false) {
  const segment = segmentAt(playhead);
  const asset = library[segment?.assetId];
  const changedAsset = videoAsset !== asset?.id;
  const changedSegment = videoSegment !== segment?.id;
  if (changedSegment) originalView = false;
  if (changedSegment && asset && preparedKey === segment.id && standbyVideo.readyState >= 2 && !standbyVideo.seeking && Math.abs(standbyVideo.currentTime - preparedTime) < .08) {
    const old = video;
    old.pause(); old.hidden = true;
    video = standbyVideo; standbyVideo = old;
    standbyVideo.dataset.prepared = '';
    video.muted = false;
    video.volume = project.sourceVolume;
    preparedKey = '';
    bindPreviewVideo(video);
    showGrade.setVideo(video);
    videoAsset = asset.id;
  }
  if (changedAsset && videoAsset !== asset?.id) {
    videoAsset = asset?.id;
    if (asset) video.src = mediaUrl(asset);
    else if (video.hasAttribute('src')) {
      video.removeAttribute('src');
      video.load();
    }
  }
  videoSegment = segment?.id;
  if (asset) {
    const sourceTime = clamp(segment.start + playhead - segment.position, segment.start, Math.max(segment.start, segment.end - 0.012));
    if (hardSeek || (changedSegment && Math.abs(video.currentTime - sourceTime) > .05) || (playing && !video.seeking && Math.abs(video.currentTime - sourceTime) > 0.22)) {
      seekVideo(sourceTime);
    }
    if (playing && video.readyState >= 2 && !video.seeking && video.paused && !video.ended && !requestedVideoPlay) {
      requestedVideoPlay = true;
      video.play().catch(error => {
        if (error.name !== 'AbortError' && playing) {
          pause();
          notify('The preview could not start. Try pressing Play again.');
        }
      }).finally(() => { requestedVideoPlay = false; });
    }
  }
  video.hidden = !asset;
  if (!asset) showGrade(null);
  $('preview-loading').hidden = true;
  if (changedSegment || hardSeek) syncGradePreview(segment);
  preloadNextVideo(segment);
  syncMusic(hardSeek);
  drawEffects(playbackEffects, playhead, video, Boolean(segmentAt(playhead)), hardSeek);
  drawCaptions();
}

function preloadNextVideo(current) {
  if (!current) return;
  const times = [...new Set(timeline.flatMap(item => [item.position, item.finish]))].filter(time => time > playhead + .01).sort((a,b) => a-b);
  let next, boundary;
  for (const time of times) {
    const candidate = segmentAt(time + .001);
    if (candidate && candidate.id !== current.id) { next = candidate; boundary = time; break; }
  }
  if (!next || !library[next.assetId]) { preparedKey = ''; standbyVideo.dataset.prepared = ''; return; }
  const target = next.start + boundary - next.position;
  const key = next.id + ':' + target;
  if (standbyVideo.dataset.prepared === key) return;
  preparedKey = ''; standbyVideo.dataset.prepared = key;
  standbyVideo.pause(); standbyVideo.muted = true;
  const url = mediaUrl(library[next.assetId]);
  const prepare = () => {
    if (standbyVideo.dataset.prepared !== key) return;
    preparedTime = target;
    if (Math.abs(standbyVideo.currentTime - target) > .015) {
      const player = standbyVideo;
      player.addEventListener('seeked', () => { if (player === standbyVideo && player.dataset.prepared === key) preparedKey = next.id; }, {once:true});
      player.currentTime = target;
    } else preparedKey = next.id;
  };
  if (standbyVideo.getAttribute('src') !== url) { standbyVideo.src = url; standbyVideo.addEventListener('loadedmetadata', prepare, {once:true}); }
  else if (standbyVideo.readyState >= 1) prepare();
  else standbyVideo.addEventListener('loadedmetadata', prepare, {once:true});
}

function setTime(value) {
  playhead = clamp(value, 0, duration);
  syncPreview(true);
  refreshControls();
}

function pause() {
  playing = false;
  cancelAnimationFrame(frameRequest);
  video.pause();
  audio.pause();
  for (const player of musicPlayers.values()) player.audio.pause();
  refreshControls();
}

function keepPlayheadVisible() {
  const x = playhead / extent * rail.clientWidth;
  const left = timelineScroll.scrollLeft;
  if (x > left + timelineScroll.clientWidth - 18 || x < left) {
    timelineScroll.scrollLeft = Math.max(0, x - 24);
  }
}

function tick(now) {
  if (!playing) return;
  const elapsed = Math.min(0.12, (now - lastTick) / 1000);
  lastTick = now;
  const track = musicTracks(project).find(item => playhead >= item.offset && playhead < item.offset + item.end - item.start);
  const clock = track && musicPlayers.get(track.id)?.audio;
  if (clock && !clock.paused && clock.readyState >= 2 && !clock.seeking) {
    playhead = clamp(track.offset + clock.currentTime - track.start, 0, duration);
  } else if (video.readyState >= 2 && !video.seeking && !video.paused) {
    const segment = segmentAt(playhead);
    if (segment) playhead = Math.max(playhead, Math.min(duration, segment.position + video.currentTime - segment.start));
    else playhead = Math.min(duration, playhead + elapsed);
  } else if (!segmentAt(playhead)) playhead = Math.min(duration, playhead + elapsed);
  if (playhead >= duration - 0.00001) {
    pause();
    setTime(duration);
    return;
  }
  syncPreview();
  refreshControls();
  keepPlayheadVisible();
  frameRequest = requestAnimationFrame(tick);
}

function togglePlayback() {
  if (!duration) return;
  if (playing) {
    pause();
    return;
  }
  if (playhead >= duration - 0.001) setTime(0);
  playing = true;
  lastTick = performance.now();
  syncPreview(true);
  refreshControls();
  frameRequest = requestAnimationFrame(tick);
}

function pointerTime(event) {
  const bounds = rail.getBoundingClientRect();
  return (event.clientX - bounds.left) / bounds.width * extent;
}

rail.addEventListener('pointerdown', event => {
  if (event.button !== 0 || event.target.closest('[data-effect]') || !duration) return;
  const handle = event.target.closest('[data-trim]');
  const clip = event.target.closest('.clip');
  if (clip && syncGroup(project, clip.dataset.clip)) { select(clip.dataset.clip); event.preventDefault(); return; }
  const caption = clip?.dataset.caption && project.captions?.find(cue => cue.id === clip.dataset.caption);
  if (caption) {
    select(caption.id);
    drag = {type:'caption', clip, caption, origin:pointerTime(event), x:event.clientX, id:event.pointerId};
  } else if (handle && clip) {
    const segment = timeline.find(item => item.id === clip.dataset.clip);
    drag = { type: 'trim', edge: handle.dataset.trim, clip, segment, origin: pointerTime(event), id: event.pointerId };
  } else if (clip && findMusic(project, clip.dataset.clip)) {
    const track = findMusic(project, clip.dataset.clip);
    drag = { type: 'music', track, clipId: clip.dataset.clip, clip, origin: pointerTime(event), offset: track.offset, x: event.clientX, id: event.pointerId };
  } else if (clip && project.videoTracks) {
    const segment = timeline.find(item => item.id === clip.dataset.clip);
    drag = { type: 'layer', clip, segment, origin: pointerTime(event), x: event.clientX, y: event.clientY, id: event.pointerId };
  } else if (clip) {
    drag = { type: 'reorder', clip, clipId: clip.dataset.clip, x: event.clientX, id: event.pointerId };
  } else if (!clip && !event.target.closest('button')) {
    drag = { type: 'seek', id: event.pointerId };
  } else {
    return;
  }
  event.preventDefault();
  pause();
  rail.setPointerCapture(event.pointerId);
  if (drag.type === 'seek') {
    ruler.focus({ preventScroll: true });
    setTime(pointerTime(event));
  }
});

rail.addEventListener('pointermove', event => {
  if (drag?.id !== event.pointerId) return;
  const time = pointerTime(event);
  if (drag.type === 'caption') {
    if (drag.next === undefined && Math.abs(event.clientX - drag.x) < 3) return;
    const {caption} = drag;
    const length = caption.end - caption.start;
    drag.next = clamp(round(caption.start + time - drag.origin), 0, 86400 - length);
    positionBlock(drag.clip, drag.next, length);
  } else if (drag.type === 'layer') {
    if (Math.abs(event.clientX-drag.x) + Math.abs(event.clientY-drag.y) < 4 && drag.next === undefined) return;
    const row = Math.floor((event.clientY - $('video-lane').getBoundingClientRect().top) / 76);
    drag.track = clamp(project.videoTracks - 1 - row, 0, project.videoTracks-1);
    if (Math.abs(event.clientY - drag.y) > Math.abs(event.clientX - drag.x)) drag.next = drag.segment.position;
    else drag.next = round(clamp(drag.segment.position + time - drag.origin, 0, 21600));
    positionBlock(drag.clip, drag.next, drag.segment.length);
    drag.clip.style.top = ((project.videoTracks-1-drag.track)*76+8)+'px';
  } else if (drag.type === 'reorder') {
    if (Math.abs(event.clientX - drag.x) < 5 && drag.next === undefined) return;
    drag.clip.classList.add('reordering');
    const bounds = timelineScroll.getBoundingClientRect();
    if (event.clientX > bounds.right - 40) timelineScroll.scrollLeft += 18;
    if (event.clientX < bounds.left + 40) timelineScroll.scrollLeft -= 18;
    const others = timeline.filter(item => item.id !== drag.clipId);
    const cursor = pointerTime(event);
    drag.next = others.filter(item => cursor > item.position + item.length / 2).length;
    let marker = $('reorder-marker');
    if (!marker) { marker = element('div', 'reorder-marker'); marker.id = 'reorder-marker'; $('video-lane').append(marker); }
    marker.style.left = percent(others[drag.next]?.position ?? duration);
  } else if (drag.type === 'seek') {
    setTime(time);
  } else if (drag.type === 'music') {
    if (Math.abs(event.clientX - drag.x) < 3 && drag.next === undefined) return;
    drag.next = round(clamp(drag.offset + time - drag.origin, 0, Math.max(0, extent - minClip)));
    positionBlock(drag.clip, drag.next, drag.track.end - drag.track.start);
  } else {
    const { segment, edge } = drag;
    const next = round(segment[edge] + time - drag.origin);
    if (edge === 'start') {
      drag.next = clamp(next, 0, segment.end - minClip);
      positionBlock(drag.clip, segment.position + drag.next - segment.start, segment.end - drag.next);
    } else {
      drag.next = clamp(next, segment.start + minClip, library[segment.assetId].duration);
      positionBlock(drag.clip, segment.position, drag.next - segment.start);
    }
  }
});

rail.addEventListener('pointerup', event => {
  if (drag?.id !== event.pointerId) return;
  const gesture = drag;
  drag = null;
  if (gesture.type === 'caption') {
    const {caption, next} = gesture;
    if (next !== undefined && next !== caption.start) {
      commit(edit => {
        const cue = edit.captions.find(cue => cue.id === caption.id);
        cue.start = next;
        cue.end = next + (caption.end - caption.start);
      }, {selection:caption.id});
    }
  } else if (gesture.type === 'layer') {
    if (gesture.next !== undefined) updateClip(gesture.segment.id, {offset: gesture.next, track: gesture.track}, gesture.track !== gesture.segment.track && Math.abs(event.clientY-gesture.y)>Math.abs(event.clientX-gesture.x) ? undefined : gesture.next);
    else select(gesture.segment.id);
  } else if (gesture.type === 'reorder') {
    const from = project.clips.findIndex(item => item.id === gesture.clipId);
    if (gesture.next !== undefined && gesture.next !== from) {
      const others = timeline.filter(item => item.id !== gesture.clipId);
      const time = others.slice(0, gesture.next).reduce((sum, item) => sum + item.length, 0);
      commit(edit => {
        const [moved] = edit.clips.splice(from, 1);
        edit.clips.splice(gesture.next, 0, moved);
      }, { selection: gesture.clipId, time });
    } else { renderTimeline(); select(gesture.clipId); }
  } else if (gesture.type === 'music') {
    if (gesture.next !== undefined && gesture.next !== gesture.offset) {
      commit(edit => { findMusic(edit, gesture.clipId).offset = gesture.next; }, { selection: gesture.clipId });
    } else {
      select(gesture.clipId);
    }
  } else if (gesture.type === 'trim' && gesture.next !== undefined && gesture.segment[gesture.edge] !== gesture.next) {
    const { segment, edge, next } = gesture;
    updateClip(segment.id, { [edge]: next, ...(project.videoTracks && edge === 'start' ? {offset: Math.max(0, segment.position + next - segment.start)} : {}) }, edge === 'start' ? segment.position : Math.min(playhead, segment.position + next - segment.start));
  }
});

rail.addEventListener('pointercancel', () => {
  drag = null;
  renderTimeline();
});

function changeZoom(value) {
  const relative = clamp(playhead / extent * rail.clientWidth - timelineScroll.scrollLeft, 0, timelineScroll.clientWidth);
  zoom = clamp(value, 1, maxZoom);
  $('zoom').value = String(Math.log2(zoom));
  renderTimeline();
  timelineScroll.scrollLeft = Math.max(0, playhead / extent * rail.clientWidth - relative);
}

function openPicker(kind = null) {
  if (importing) {
    notify('Wait for the current import to finish.');
    return;
  }
  importKind = kind;
  fileInput.accept = kind === 'audio' ? 'audio/*,.aac,.flac,.m4a,.ogg' : kind === 'video'
    ? 'video/*,.mkv,.avi,.mts,.m2ts,.mpg' : 'video/*,audio/*,.mkv,.avi,.mts,.m2ts,.mpg,.aac,.flac,.m4a,.ogg';
  fileInput.multiple = kind !== 'audio';
  fileInput.click();
}

async function responseJson(response) {
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || 'The editor could not finish this operation.');
  return result;
}

async function importFiles(files) {
  if (!files.length || importing) return;
  importing = true;
  const status = $('import-status');
  const failures = [];
  status.hidden = false;
  try {
    for (const file of files) {
      status.textContent = 'Preparing ' + file.name + '…';
      try {
        const asset = await responseJson(await fetch('/api/import', {
          method: 'POST',
          headers: { 'X-File-Name': encodeURIComponent(file.name), 'Content-Type': 'application/octet-stream' },
          body: file,
        }));
        library[asset.id] = asset;
        if (asset.kind === 'video') addVideo(asset);
        else useMusic(asset);
      } catch (error) {
        failures.push(file.name + ' — ' + error.message);
      }
    }
  } finally {
    importing = false;
    status.hidden = !failures.length;
    status.textContent = failures.join(' ');
  }
}

fileInput.addEventListener('change', () => {
  const files = [...fileInput.files];
  const requestedKind = importKind;
  fileInput.value = '';
  importKind = null;
  if (requestedKind === 'audio' && files.some(file => file.type.startsWith('video/'))) {
    notify('Choose an audio file for the soundtrack.');
    return;
  }
  void importFiles(files);
});

document.addEventListener('dragover', event => {
  if (event.dataTransfer.types.includes('Files')) {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
    $('editor').classList.add('drag-over');
  }
});
document.addEventListener('dragleave', event => {
  if (!event.relatedTarget) $('editor').classList.remove('drag-over');
});
document.addEventListener('drop', event => {
  if (!event.dataTransfer.files.length) return;
  event.preventDefault();
  $('editor').classList.remove('drag-over');
  void importFiles([...event.dataTransfer.files]);
});

async function pollExport(id) {
  try {
    const job = await responseJson(await fetch('/api/export/' + id));
    if (job.state === 'rendering') {
      const progress = Math.round(job.progress * 100);
      $('export-progress').value = progress;
      $('export-message').textContent = 'Rendering your edit… ' + progress + '%';
      window.setTimeout(() => { void pollExport(id); }, 650);
    } else if (job.state === 'ready') {
      exportJob = job;
      $('export-progress').value = 100;
      $('export-message').textContent = 'Your video is ready.';
      $('download').href = '/api/export/' + id + '/download';
      $('export-actions').hidden = false;
      if (!$('export-dialog').open) notify('Your MP4 is ready. Open Export MP4 to download it.');
    } else {
      exportJob = null;
      $('export-progress').hidden = true;
      $('export-message').textContent = job.error;
    }
  } catch (error) {
    exportJob = null;
    $('export-progress').hidden = true;
    $('export-message').textContent = error.message;
  }
}

function editSignature() {
  return JSON.stringify(project);
}

let exportedEdit = null;
async function openExport() {
  if (!duration) return;
  pause();
  if (!$('export-dialog').open) $('export-dialog').showModal();
  if (exportJob?.state === 'rendering' || (exportJob?.state === 'ready' && exportedEdit === editSignature())) return;
  exportJob = { state: 'rendering' };
  exportedEdit = editSignature();
  $('export-progress').hidden = false;
  $('export-progress').value = 0;
  $('export-message').textContent = 'Rendering your edit…';
  $('export-actions').hidden = true;
  try {
    const job = await responseJson(await fetch('/api/export', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: exportedEdit,
    }));
    void pollExport(job.id);
  } catch (error) {
    exportJob = null;
    $('export-progress').hidden = true;
    $('export-message').textContent = error.message;
  }
}

$('import-button').addEventListener('click', () => openPicker());
$('library-drop').addEventListener('click', () => openPicker());
$('choose-video').addEventListener('click', () => openPicker('video'));
$('play').addEventListener('click', togglePlayback);
compareGrade.addEventListener('click', () => {
  originalView = !originalView;
  syncGradePreview();
});
$('close-cleanup-review').addEventListener('click', () => $('cleanup-review').close());
$('cleanup-review').addEventListener('close', () => {
  cleanupComparison = null;
  showCleanupGrade(null);
  cleanupVideo.pause();
  cleanupVideo.onloadedmetadata = null;
  cleanupVideo.removeAttribute('src');
  cleanupVideo.load();
});
for (const [id, cleaned] of [['cleanup-original', false], ['cleanup-cleaned', true]]) {
  $(id).addEventListener('click', () => {
    if (cleanupComparison?.cleaned === cleaned) return;
    showCleanupVersion(cleaned, $('cleanup-scrub').valueAsNumber, !cleanupVideo.paused);
  });
}
$('accept-cleanup').addEventListener('click', acceptCleanup);
$('play-cleanup-preview').addEventListener('click', () => {
  if (!cleanupComparison || cleanupComparison.pending) return;
  if (cleanupVideo.paused) {
    const { job, cleaned } = cleanupComparison;
    const elapsed = $('cleanup-scrub').valueAsNumber;
    if (elapsed >= job.end - job.start - 0.02) cleanupVideo.currentTime = cleaned ? 0 : job.start;
    void cleanupVideo.play().catch(() => {});
  } else {
    cleanupVideo.pause();
  }
});
$('cleanup-scrub').addEventListener('input', event => {
  if (!cleanupComparison || cleanupComparison.pending) return;
  const offset = cleanupComparison.cleaned ? 0 : cleanupComparison.job.start;
  cleanupVideo.currentTime = offset + event.target.valueAsNumber;
  updateCleanupTransport();
});
for (const event of ['timeupdate', 'seeked', 'play', 'pause', 'ended']) {
  cleanupVideo.addEventListener(event, updateCleanupTransport);
}
$('jump-start').addEventListener('click', () => { pause(); setTime(0); keepPlayheadVisible(); });
$('jump-end').addEventListener('click', () => { pause(); setTime(duration); keepPlayheadVisible(); });
$('split').addEventListener('click', split);
$('join-clips').addEventListener('click', joinClips);
$('delete').addEventListener('click', removeSelected);
$('undo').addEventListener('click', () => navigateHistory(undoStack, redoStack));
$('header-undo').addEventListener('click', () => navigateHistory(undoStack, redoStack));
$('redo').addEventListener('click', () => navigateHistory(redoStack, undoStack));
$('zoom').addEventListener('input', event => changeZoom(2 ** event.target.valueAsNumber));
$('zoom-out').addEventListener('click', () => changeZoom(zoom / Math.SQRT2));
$('zoom-in').addEventListener('click', () => changeZoom(zoom * Math.SQRT2));
$('export').addEventListener('click', () => { void openExport(); });
$('new-edit').addEventListener('click', () => {
  $('reset-dialog').returnValue = '';
  $('reset-dialog').showModal();
});
$('reset-dialog').addEventListener('close', () => {
  if ($('reset-dialog').returnValue !== 'reset') return;
  commit(edit => { delete edit.videoTracks; delete edit.hiddenVideoTracks; delete edit.musicCopies; delete edit.syncLocks; Object.assign(edit, emptyProject()); }, { selection: null, time: 0 });
});
$('sync-dialog').addEventListener('cancel', event => event.preventDefault());
$('sync-dialog').addEventListener('close', () => {
  const state = sharedConflict;
  sharedConflict = null;
  if ($('sync-dialog').returnValue === 'mine') {
    revision = state.revision;
    void flushSave();
  } else {
    pendingSave = null;
    applyShared(state);
  }
});
$('project-name').addEventListener('change', event => {
  const name = event.target.value.trim() || 'Untitled edit';
  if (name !== project.name) commit(edit => { edit.name = name; });
  else event.target.value = name;
});
$('project-name').addEventListener('keydown', event => {
  if (event.key === 'Enter') event.target.blur();
});
function bindPreviewVideo(player) {
  if (player.dataset.bound) return;
  player.dataset.bound = '1';
  player.addEventListener('loadedmetadata', () => { if (player === video && pendingVideoSeek !== null) seekVideo(pendingVideoSeek); });
  for (const event of ['loadeddata', 'seeked']) player.addEventListener(event, () => {
    if (player !== video) return;
    syncPreview();
    if (!playing) queueMicrotask(() => {
      if (!playing && player === video) drawEffects(playbackEffects, playhead, player, Boolean(segmentAt(playhead)), true);
    });
  });
  player.addEventListener('error', () => { if (player === video && videoAsset) { pause(); notify('This preview could not be loaded.'); } });
}
bindPreviewVideo(video);
audio.addEventListener('loadedmetadata', () => syncMusic(true));

document.addEventListener('keydown', event => {
  if (event.target.closest('input, textarea, select, [contenteditable], dialog')) return;
  if (event.metaKey || event.ctrlKey) {
    if (event.key.toLowerCase() === 'd') { event.preventDefault(); duplicateSelected(); return; }
    if (event.key.toLowerCase() === 'z') {
      event.preventDefault();
      if (event.shiftKey) navigateHistory(redoStack, undoStack);
      else navigateHistory(undoStack, redoStack);
    }
    return;
  }
  if (event.altKey) return;
  switch (event.key) {
    case ' ':
      if (!duration || event.target.closest('.inspector-tab, .reset-grade, .grade-actions button, .cleanup-compare button, .lut-import, .compare-grade, summary')) return;
      event.preventDefault();
      togglePlayback();
      break;
    case 's':
    case 'S':
      if (timeline.length < 120) split();
      break;
    case 'Delete':
    case 'Backspace':
      if (!selection) return;
      event.preventDefault();
      removeSelected();
      break;
    case 'ArrowLeft':
    case 'ArrowRight':
    case 'Home':
    case 'End': {
      if (!duration) return;
      event.preventDefault();
      pause();
      const step = (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1 : 1 / 30);
      setTime(event.key === 'Home' ? 0 : event.key === 'End' ? duration : playhead + step);
      keepPlayheadVisible();
      break;
    }
  }
});

try {
  const cleanup = await responseJson(await fetch('/api/cleanup'));
  cleanupAvailable = cleanup.available;
  aiCleanupAvailable = cleanup.aiAvailable ?? cleanup.available;
  for (const job of cleanup.jobs) {
    cleanupJobs.set(job.clipId, job);
    if (cleanupRunning(job)) void pollCleanup(job);
  }
} catch (error) {
  console.warn('Could not connect to AI cleanup.', error);
}

try {
  lookCatalog = await responseJson(await fetch('/api/luts'));
} catch (error) {
  console.warn('Could not open the LUT library.', error);
}

try {
  const state = await responseJson(await fetch('/api/project'));
  syncReady = true;
  if (state.project) applyShared(state, true);
  else if (Object.keys(library).length || project.name !== 'Untitled edit') save();
} catch (error) {
  $('save-status').textContent = 'Saved in this browser';
  console.warn('Could not open the shared edit.', error);
}

new ResizeObserver(() => renderTimeline()).observe(timelineScroll);
window.setInterval(() => { void checkShared(); }, 1800);
window.addEventListener('focus', () => { void checkShared(); });
render();

let songProposal = null;
let songBusy = false;
let songSnapshot = null;
let songAnalysisController = null;
$('song-tools').addEventListener('click', () => {
  pause();
  if (!songBusy) {
    songProposal = null;
    $('song-results').replaceChildren();
    $('song-apply').disabled = true;
    $('song-status').textContent = project.music ? 'Match a selected clip, or choose Align all clips to check the whole edit.' : 'Add a soundtrack first.';
  }
  $('song-dialog').showModal();
});
$('song-close').addEventListener('click', () => $('song-dialog').close());
async function analyseSong(mode) {
  if (songBusy) return;
  if (!project.music || !timeline.length) { $('song-status').textContent = 'Add video clips and a soundtrack first.'; return; }
  const clip = timeline.find(item => item.id === selection);
  if (mode === 'match' && (!clip || clip.length < 2)) {
    $('song-status').textContent = 'Select a video clip at least two seconds long, then open Align / Auto cut again.'; return;
  }
  songSnapshot = JSON.stringify(project);
  const snapshot = clone(project);
  songBusy = true; songProposal = null;
  $('song-match').disabled = $('song-beats').disabled = $('song-all').disabled = true;
  $('song-apply').disabled = true;
  $('song-status').textContent = 'Listening to the audio…';
  try {
    const response = await fetch('/api/align', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({
      mode, assetId: snapshot.music.assetId, clipAssetId: clip?.assetId, start: clip?.start, length: Math.min(15, clip?.length || 0)
    }) });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Audio analysis failed.');
    if (JSON.stringify(project) !== songSnapshot) throw new Error('The edit changed while analysing. Please try again.');
    if (mode === 'match') {
      if (!result.reliable) throw new Error('No confident match found. Try a longer clip with the song clearly audible. No edits made.');
      const music = alignMusic(snapshot.music, result.songTime, clip.position, library[snapshot.music.assetId].duration);
      songProposal = { ...snapshot, music };
      $('song-status').textContent = 'Found a possible match at ' + timecode(result.songTime) + ' in the song. Music will start at timeline ' + timecode(music.offset) + ', using song in-point ' + timecode(music.start) + '. Check lip sync after applying. Other clips may show different parts of the song.';
    } else {
      const suggestion = beatCuts(snapshot, result.beats);
      if (!suggestion.changed) throw new Error('No nearby strong hits found within 0.6 seconds of your cuts. No edits made.');
      songProposal = suggestion.project;
      $('song-status').textContent = 'Suggested trims for ' + suggestion.changed + ' clip ends. Clip order and source in-points stay the same. Apply, then play to review.';
    }
    $('song-apply').disabled = false;
  } catch (error) { $('song-status').textContent = error.message; }
  finally { songBusy = false; $('song-match').disabled = $('song-beats').disabled = $('song-all').disabled = false; }
}
$('song-match').addEventListener('click', () => analyseSong('match'));
$('song-beats').addEventListener('click', () => analyseSong('beats'));
$('song-apply').addEventListener('click', () => {
  if (!songProposal) return;
  if (JSON.stringify(project) !== songSnapshot) { $('song-status').textContent = 'The edit changed. Analyse again before applying.'; $('song-apply').disabled = true; return; }
  const proposal = songProposal;
  if (!commit(edit => { edit.clips = clone(proposal.clips); edit.music = clone(proposal.music); edit.musicCopies = clone(proposal.musicCopies || []); })) return;
  songProposal = null;
  $('song-dialog').close();
  notify('Song suggestion applied. Play to review; Undo restores the previous edit.');
});

function duplicateSelected() {
  if (selectedTransition()) return;
  const caption = selectedCaption();
  if (caption) {
    if (project.captions.length >= maxCaptions) return;
    const length = caption.end - caption.start;
    const start = Math.min(caption.end, 86400 - length);
    const id = crypto.randomUUID();
    commit(edit => edit.captions.push({...clone(caption), id, start, end:start+length}), {selection:id});
    return;
  }
  const effect = selectedEffect();
  if (effect) {
    if (previewEffects.length >= maxEffects) return;
    const id = crypto.randomUUID();
    const length = effect.end - effect.start;
    const start = Math.min(effect.end, maxEffectTime - length);
    commit(edit => edit.effects.push({ ...effect, id, start, end: start + length }), {selection: id});
    return;
  }
  try {
    const next = clone(project);
    const options = duplicateItem(next, selection, crypto.randomUUID());
    if (!commit(edit => { edit.clips = next.clips; edit.musicCopies = next.musicCopies; }, options)) return;
    notify('Duplicated after the original. Drag the copy to move it.');
  } catch (error) { notify(error.message); }
}
$('duplicate').addEventListener('click', duplicateSelected);

$('song-cancel').addEventListener('click', () => songAnalysisController?.abort());
$('song-dialog').addEventListener('close', () => songAnalysisController?.abort());
$('song-all').addEventListener('click', async () => {
  if (songBusy) return;
  if (!project.music || !project.clips.length) { $('song-status').textContent = 'Add a soundtrack and video clips first.'; return; }
  const snapshot = clone(project);
  songSnapshot = JSON.stringify(snapshot);
  songProposal = null; songBusy = true;
  const controller = new AbortController(); songAnalysisController = controller;
  $('song-apply').disabled = true;
  $('song-match').disabled = $('song-beats').disabled = $('song-all').disabled = true;
  $('song-cancel').hidden = false;
  $('song-results').replaceChildren();
  const matches = [];
  try {
    for (const [index, clip] of snapshot.clips.entries()) {
      controller.signal.throwIfAborted();
      $('song-status').textContent = 'Checking clip ' + (index+1) + ' of ' + snapshot.clips.length + '…';
      const length = clip.end - clip.start;
      let result;
      if (length < 2 || !library[clip.assetId]?.originalAudio) result = { reliable: false, reason: length < 2 ? 'Under two seconds.' : 'No recorded audio.' };
      else {
        const response = await fetch('/api/align', { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode: 'match', assetId: snapshot.music.assetId, clipAssetId: clip.assetId, start: clip.start, length: Math.min(15, length), span: length }) });
        result = await response.json();
        if (!response.ok) throw new Error(result.error || 'Audio analysis failed.');
      }
      matches.push({ ...result, clipId: clip.id });
      $('song-results').append(element('p', '', 'Clip ' + (index+1) + ' · ' + library[clip.assetId].name + ': ' + (result.reliable ? 'Matched song ' + timecode(result.songTime) : 'Skipped — ' + (result.reason || 'Uncertain match.'))));
    }
    if (JSON.stringify(project) !== songSnapshot) throw new Error('The edit changed. Analyse again before applying.');
    const suggestion = alignAllMusic(snapshot, matches, library[snapshot.music.assetId].duration, () => crypto.randomUUID());
    songProposal = suggestion.project;
    $('song-status').textContent = suggestion.changed + ' of ' + snapshot.clips.length + ' clips matched. Apply to replace music only beneath these clips. Other music stays as it is. The song may jump at cuts; play to check lip sync. Undo restores everything.';
    $('song-apply').disabled = false;
  } catch (error) {
    songProposal = null;
    $('song-status').textContent = controller.signal.aborted ? 'Analysis cancelled. No edits made.' : error.message;
  } finally {
    songBusy = false; songAnalysisController = null;
    $('song-cancel').hidden = true;
    $('song-match').disabled = $('song-beats').disabled = $('song-all').disabled = false;
  }
});

$('lock-sync').addEventListener('click', () => {
  const group = syncGroup(project, selection);
  try {
    commit(edit => {
      if (group) edit.syncLocks = (edit.syncLocks || []).filter(item => item.clipId !== group.clipId);
      else lockSync(edit, selection);
    });
    notify(group ? 'Sync unlocked.' : 'Video timing and the music beneath it are locked.');
  } catch (error) { notify(error.message); }
});

let timelineDetailFrame = 0;
timelineScroll.addEventListener('scroll', () => {
  if (timelineDetailFrame) return;
  timelineDetailFrame = requestAnimationFrame(() => {
    timelineDetailFrame = 0;
    renderRuler();
    for (const block of $('music-lane').querySelectorAll('[data-clip]')) {
      const track = findMusic(project, block.dataset.clip);
      const canvas = block.querySelector('canvas');
      if (track && canvas) drawWaveform(canvas, library[track.assetId], track, musicLength(track));
    }
  });
});

$('add-video-track').addEventListener('click', () => {
  try {
    if (commit(edit => addVideoTrack(edit))) notify('Video track added. Drag a clip into it or choose Video track in the inspector. Existing timing is preserved.');
  } catch (error) { notify(error.message); }
});

$('recent-edits').addEventListener('click', async () => {
  const list = $('recent-list'); list.replaceChildren(element('p','','Loading saved edits…'));
  $('recent-dialog').showModal();
  try {
    const recent = await responseJson(await fetch('/api/recent'));
    list.replaceChildren(...(recent.length ? recent.map((item,index) => {
      const row=element('div','recent-row');
      row.append(element('strong','',item.name+' · '+item.clips+' clips'),element('span','',new Date(item.savedAt).toLocaleString()));
      row.append(button('Load','button secondary',async()=>{
        const state=await responseJson(await fetch('/api/recent/load',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision,index})}));
        pendingSave=null;sharedConflict=null;applyShared(state);revision=state.revision;$('recent-dialog').close();notify('Recent edit loaded.');
      })); return row;
    }) : [element('p','','No earlier saved edits yet.') ]));
  } catch(error){list.replaceChildren(element('p','',error.message));}
});
$('close-recent').addEventListener('click',()=> $('recent-dialog').close());

function selectedEffect() {
  return previewEffects.find(effect => effect.id === selection);
}

function nearestVideoCut() {
  const boundaries = [...new Set(timeline.flatMap(clip => [clip.position, clip.finish]))];
  return boundaries.filter(time => {
    const before = segmentAt(time - .00001);
    const after = segmentAt(time + .00001);
    return time > 0 && time < duration && before && after && before.id !== after.id;
  }).sort((a, b) => Math.abs(a - playhead) - Math.abs(b - playhead))[0];
}

function transitionRange(length, cut) {
  const half = Math.min(length / 2, cut, maxEffectTime - cut);
  return half * 2 >= minEffectDuration ? {start: cut - half, end: cut + half} : null;
}

function updateEffect(id, fields) {
  commit(edit => Object.assign(edit.effects.find(effect => effect.id === id), fields), {selection: id});
}

function effectInspector(effect) {
  const details = inspectorSection(effectTypes[effect.type]);
  const trackField = element('label', 'number-field', 'FX track');
  const track = element('select');
  fillEffectTracks(track, project.effectTracks);
  track.value = String(effect.track);
  track.addEventListener('change', () => updateEffect(effect.id, {track: Number(track.value)}));
  trackField.append(track);
  details.append(trackField,
    numericField('Start (s)', effect.start, 0, effect.end - minEffectDuration, start => updateEffect(effect.id, {start})),
    numericField('End (s)', effect.end, effect.start + minEffectDuration, maxEffectTime, end => updateEffect(effect.id, {end})),
    button('Fit clip at playhead', 'button secondary', () => {
      const clip = segmentAt(playhead);
      if (!clip) { notify('Move the playhead onto a video clip first.'); return; }
      updateEffect(effect.id, {start: clip.position, end: clip.finish});
    }));
  if (effect.type === 'zoom') {
    details.append(
      element('p', 'inspector-empty', 'Eases toward 1.5× over 10 seconds, then holds its framing to the cut.'),
      button('Pick zoom point', 'button secondary', () => startFocusPick(effect)),
      button('Reset to center', 'button secondary', () => updateEffect(effect.id, {focusX: .5, focusY: .5}))
    );
  }
  if (effect.type === 'stutter') details.append(element('p', 'inspector-empty', 'Repeats a burst of four frames three times. Drag the edges to change the affected range.'));
  if (impactEffects.has(effect.type)) details.append(button('Snap to nearest music hit', 'button secondary', () => void snapImpact(effect)));
  if (['dip', 'flash'].includes(effect.type)) details.append(button('Snap to nearest cut', 'button secondary', () => {
    const cut = nearestVideoCut();
    const range = cut === undefined ? null : transitionRange(effect.end - effect.start, cut);
    if (range) updateEffect(effect.id, range);
    else notify('No nearby cut between visible clips.');
  }));
  details.append(button('Remove effect', 'button secondary', removeSelected));
  return details;
}

function fillEffectTracks(select, count) {
  select.replaceChildren(...Array.from({length: count}, (_, track) => {
    const option = element('option', '', 'FX ' + (track + 1));
    option.value = String(track);
    return option;
  }));
}

function effectTop(track) {
  return (project.effectTracks - 1 - track) * effectRowHeight + 4;
}

function renderEffectTracks() {
  const count = project.effectTracks || 0;
  const lane = $('effect-lane');
  lane.hidden = !count;
  lane.style.height = count * effectRowHeight + 'px';
  $('effect-track-labels').replaceChildren(...Array.from({length: count}, (_, row) =>
    element('div', 'track-label', 'FX ' + (count - row))));
  lane.replaceChildren(...previewEffects.map(effect => {
    const block = element('div', 'clip effect-region' + (effect.id === selection ? ' selected' : ''));
    block.dataset.clip = effect.id;
    block.dataset.effect = effect.id;
    block.style.top = effectTop(effect.track) + 'px';
    positionBlock(block, effect.start, effect.end - effect.start);
    const body = button('', 'clip-body', () => select(effect.id), effectTypes[effect.type] + ', FX ' + (effect.track + 1) + ', ' + timecode(effect.start));
    body.append(element('span', 'clip-name', effectTypes[effect.type]));
    body.setAttribute('aria-pressed', String(effect.id === selection));
    block.append(body);
    for (const edge of ['start', 'end']) {
      const grip = element('span', 'trim-handle trim-' + edge);
      grip.dataset.effectEdge = edge;
      grip.title = 'Drag to resize';
      block.append(grip);
    }
    return block;
  }));
}

$('add-effect-track').addEventListener('click', () => {
  if ((project.effectTracks || 0) < maxEffectTracks) {
    commit(edit => { edit.effectTracks = (edit.effectTracks || 0) + 1; });
    $('effect-lane').closest('.track-area').scrollTop = 0;
  }
});

const motionDialog = $('motion-dialog');
const motionPicker = $('motion-type');
for (const [key, [title]] of Object.entries(motionPresets)) {
  motionPicker.add(new Option(title, key));
}

function motionSelection() {
  return timeline.find(clip => clip.id === selection);
}

function describeMotion() {
  const clip = motionSelection();
  const cut = needsNext(motionPicker.value);
  const next = clip && visibleClip(timeline, clip.finish);
  const missing = cut && (!next || Math.abs(next.position - clip.finish) > .00001);
  $('motion-apply').disabled = !clip || missing || clip.length < .1;
  $('motion-help').textContent = !clip ? 'Select a video clip.' : clip.length < .1
    ? 'Choose a clip at least 0.1 seconds long.' : missing
    ? 'Select the clip immediately before a cut.' : motionPresets[motionPicker.value][1];
}

motionPicker.onchange = describeMotion;
$('motion-strength').oninput = event => { $('motion-value').textContent = event.target.value + '%'; };
$('motion-open').onclick = () => {
  pause();
  const clip = motionSelection();
  if (!clip) return notify('Select a video clip first.');
  $('motion-restore').hidden = !library[clip.motionOriginal?.assetId];
  $('motion-status').textContent = '';
  describeMotion();
  motionDialog.showModal();
};

$('motion-restore').onclick = () => {
  const clip = motionSelection();
  if (clip && restoreClipMotion(clip)) motionDialog.close();
};

$('motion-apply').onclick = async () => {
  const clip = motionSelection();
  if (!clip) return;
  const snapshot = JSON.stringify(project);
  const type = motionPicker.value;
  const next = visibleClip(timeline, clip.finish);
  const input = {assetId:clip.assetId, start:clip.start, end:clip.end};
  const controls = motionDialog.querySelectorAll('button, input, select');
  controls.forEach(control => { control.disabled = true; });
  motionDialog.oncancel = event => event.preventDefault();
  $('motion-status').textContent = 'Rendering a copy…';
  try {
    const asset = await responseJson(await fetch('/api/motion', {
      method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...input, type, amount:Number($('motion-strength').value)/100,
        next:next && {assetId:next.assetId,start:next.start}}),
    }));
    if (snapshot !== JSON.stringify(project)) throw new Error('Edit changed. Select the clip again.');
    if (asset.duration + .00001 < clip.length) throw new Error('Rendered clip is too short.');
    library[asset.id] = asset;
    if (commit(edit => {
      const target = edit.clips.find(item => item.id === clip.id);
      if (target.motionOriginal) {
        restoreMotionSource(target);
        target.motionOriginal = {assetId:target.assetId, start:target.start, end:target.end};
        target.motionPair = clip.motionPair;
      } else target.motionOriginal = input;
      target.motionLabel = [appliedMotion(clip), motionPresets[type][0]].filter(Boolean).join(' + ');
      target.motionRange = {start:0, end:clip.length};
      Object.assign(target, {assetId:asset.id, start:0, end:clip.length});
    }, {time:clip.position, selection:clip.id})) {
      motionDialog.close();
      notify(motionPresets[type][0] + ' applied. Use Motion to restore the source.');
    }
  } catch (error) {
    $('motion-status').textContent = error.message;
  } finally {
    controls.forEach(control => { control.disabled = false; });
    motionDialog.oncancel = null;
  }
};

$('add-effect').addEventListener('click', () => {
  pause();
  const typePicker = $('effect-type');
  if (!typePicker.options.length) {
    for (const [type, name] of Object.entries(effectTypes)) {
      const option = element('option', '', name);
      option.value = type;
      typePicker.append(option);
    }
  }
  fillEffectTracks($('effect-target'), project.effectTracks || 1);
  $('effect-target').value = String(selectedEffect()?.track ?? 0);
  $('effect-fit').checked = false;
  $('effect-fit').disabled = !timeline.some(clip => clip.id === selection);
  $('effect-length').value = String(effectDefaults[typePicker.value] ?? 1);
  $('effect-dialog').returnValue = '';
  $('effect-dialog').showModal();
});

$('effect-type').addEventListener('change', event => {
  $('effect-length').value = String(effectDefaults[event.target.value] ?? 1);
});

$('effect-dialog').addEventListener('close', event => {
  if (event.target.returnValue !== 'add' || previewEffects.length >= maxEffects) return;
  const type = $('effect-type').value;
  const track = Number($('effect-target').value);
  const length = $('effect-length').valueAsNumber;
  if (!Object.hasOwn(effectTypes, type) || !(length >= minEffectDuration && length <= maxEffectTime)) return;
  const clip = $('effect-fit').checked && timeline.find(item => item.id === selection);
  const dip = ['dip', 'flash'].includes(type);
  const cut = dip && !clip ? nearestVideoCut() : undefined;
  if (dip && !clip && cut === undefined) {
    notify('A dip transition needs a cut between two visible clips. Use Fade in or Fade out for a single clip.');
    return;
  }
  const start = Math.min(playhead, maxEffectTime - length);
  const range = clip ? {start: clip.position, end: clip.finish}
    : cut !== undefined ? transitionRange(length, cut) : {start, end: start + length};
  if (!range) return;
  const id = crypto.randomUUID();
  commit(edit => {
    edit.effectTracks ||= 1;
    (edit.effects ||= []).push({id, type, track, ...range});
  }, {selection: id, time: Math.min(range.start, duration)});
  $('effect-lane').closest('.track-area').scrollTop = 0;
  keepPlayheadVisible();
  if (type === 'zoom') startFocusPick(selectedEffect());
});

const effectLane = $('effect-lane');
let effectDrag = null;
effectLane.addEventListener('pointerdown', event => {
  const block = event.target.closest('[data-effect], [data-caption]');
  if (event.button !== 0 || !block) return;
  const effect = previewEffects.find(item => item.id === block.dataset.effect);
  if (!effect) return;
  event.preventDefault();
  pause();
  select(effect.id);
  effectDrag = {pointer: event.pointerId, block, effect, edge: event.target.dataset.effectEdge, time: pointerTime(event), x: event.clientX, y: event.clientY};
  effectLane.setPointerCapture(event.pointerId);
});
effectLane.addEventListener('pointermove', event => {
  const gesture = effectDrag;
  if (!gesture || event.pointerId !== gesture.pointer) return;
  if (!gesture.range && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 3) return;
  const {effect, edge, block} = gesture;
  const delta = pointerTime(event) - gesture.time;
  const length = effect.end - effect.start;
  let {start, end, track} = effect;
  if (edge === 'start') start = clamp(round(start + delta), 0, end - minEffectDuration);
  else if (edge === 'end') end = clamp(round(end + delta), start + minEffectDuration, maxEffectTime);
  else {
    const row = Math.floor((event.clientY - effectLane.getBoundingClientRect().top) / effectRowHeight);
    track = clamp(project.effectTracks - 1 - row, 0, project.effectTracks - 1);
    if (track === effect.track || Math.abs(event.clientX - gesture.x) > Math.abs(event.clientY - gesture.y)) {
      start = clamp(round(start + delta), 0, maxEffectTime - length);
      end = start + length;
    }
  }
  gesture.range = {start, end, track};
  positionBlock(block, start, end - start);
  block.style.top = effectTop(track) + 'px';
});
effectLane.addEventListener('pointerup', event => {
  if (effectDrag?.pointer !== event.pointerId) return;
  const {effect, range} = effectDrag;
  effectDrag = null;
  if (range) updateEffect(effect.id, range);
});
effectLane.addEventListener('lostpointercapture', () => {
  if (!effectDrag) return;
  effectDrag = null;
  renderTimeline();
});

const previewDivider = $('preview-divider');
const editor = $('editor');
const workspace = document.querySelector('.workspace');
let previewResize = null;
function sizePreview(percent) {
  percent = clamp(Math.round(percent), 18, 85);
  editor.style.setProperty('--preview-share', percent + 'dvh');
  editor.classList.add('preview-resized');
  previewDivider.setAttribute('aria-valuenow', String(percent));
  syncPreview();
}
previewDivider.addEventListener('pointerdown', event => {
  if (event.button !== 0) return;
  event.preventDefault();
  previewDivider.focus();
  const panel = document.querySelector('.preview-panel');
  const box = matchMedia('(max-width: 650px)').matches ? panel : workspace;
  previewResize = {pointer: event.pointerId, y: event.clientY, height: box.getBoundingClientRect().height};
  previewDivider.setPointerCapture(event.pointerId);
});
previewDivider.addEventListener('pointermove', event => {
  if (previewResize?.pointer === event.pointerId) sizePreview(100 * (previewResize.height + event.clientY - previewResize.y) / innerHeight);
});
previewDivider.addEventListener('lostpointercapture', () => { previewResize = null; });
previewDivider.addEventListener('keydown', event => {
  if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) return;
  event.preventDefault();
  const current = Number(previewDivider.getAttribute('aria-valuenow'));
  sizePreview(event.key === 'Home' ? 18 : event.key === 'End' ? 85 : current + (event.key === 'ArrowDown' ? 4 : -4));
});
new ResizeObserver(() => drawEffects(playbackEffects, playhead, video, Boolean(segmentAt(playhead)), true)).observe(previewSurface);

function startFocusPick(effect) {
  if (!effect) return;
  pause();
  setTime(effect.start);
  focusEffectId = effect.id;
  previewSurface.classList.add('pick-focus');
  notify('Click the point you want Slow Zoom to focus on.');
}

previewSurface.addEventListener('click', event => {
  if (!focusEffectId || selectedEffect()?.id !== focusEffectId) return;
  const bounds = previewSurface.getBoundingClientRect();
  const id = focusEffectId;
  focusEffectId = null;
  previewSurface.classList.remove('pick-focus');
  const focusX = clamp((event.clientX - bounds.left) / bounds.width, 0, 1);
  const focusY = clamp((event.clientY - bounds.top) / bounds.height, 0, 1);
  updateEffect(id, {focusX, focusY});
  notify('Zoom point set.');
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && focusEffectId) {
    focusEffectId = null;
    previewSurface.classList.remove('pick-focus');
  }
});

async function snapImpact(effect) {
  const tracks = musicTracks(project);
  if (!tracks.length) { notify('Add music to snap an effect to a hit.'); return; }
  try {
    notify('Finding nearby music hits…');
    const assets = [...new Set(tracks.map(track => track.assetId))];
    await Promise.all(assets.map(async assetId => {
      if (detectedHits.has(assetId)) return;
      const response = await fetch('/api/align', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({mode: 'beats', assetId})});
      const data = await responseJson(response);
      detectedHits.set(assetId, data.beats);
    }));
    const current = selectedEffect();
    if (current !== effect) return;
    const hits = tracks.flatMap(track => detectedHits.get(track.assetId)
      .filter(hit => hit >= track.start && hit < track.end)
      .map(hit => track.offset + hit - track.start))
      .filter(hit => hit >= 0 && hit < duration);
    if (!hits.length) { notify('No clear music hits found in the edit.'); return; }
    const start = hits.reduce((best, hit) => Math.abs(hit-effect.start) < Math.abs(best-effect.start) ? hit : best);
    updateEffect(effect.id, {start, end: start + effect.end - effect.start});
    notify('Effect starts at ' + timecode(start) + '.');
  } catch (error) { notify(error.message); }
}

function selectedCaption() {
  return project.captions?.find(cue => cue.id === selection);
}

function renderCaptionLane() {
  const captions = project.captions || [];
  const lane = $('caption-lane');
  let occupied = [];
  const blocks = [...captions].sort((a,b) => a.start - b.start).map(cue => {
    let row = occupied.findIndex(end => end <= cue.start);
    if (row < 0) row = occupied.length;
    occupied[row] = cue.end;
    const block = element('div', 'clip caption-region' + (cue.id === selection ? ' selected' : ''));
    block.dataset.caption = cue.id;
    block.dataset.clip = cue.id;
    block.style.top = (4 + row * 34) + 'px';
    positionBlock(block, cue.start, cue.end-cue.start);
    const label = button(cue.text.replaceAll('\n', ' '), 'clip-body', () => select(cue.id),
      'Select caption ' + cue.text + ' at ' + timecode(cue.start));
    label.setAttribute('aria-pressed', String(cue.id === selection));
    label.title = 'Drag to move caption';
    block.append(label);
    return block;
  });
  lane.hidden = !blocks.length;
  lane.style.height = (8 + occupied.length * 34) + 'px';
  $('caption-track-label').hidden = lane.hidden;
  $('caption-track-label').style.height = lane.style.height;
  lane.replaceChildren(...blocks);
}

function renderCaptionGlyphs(container, cue, sample = false) {
  const glyphs = [];
  const parts = characters(cue.text);
  let word = null;
  container.replaceChildren();
  for (const [index, text] of parts.entries()) {
    if (text === '\n') {
      container.append(document.createElement('br'));
      word = null;
      continue;
    }
    if (!word || /^\s+$/.test(text)) {
      word = element('span', 'caption-word');
      container.append(word);
    }
    const style = captionStyleAt(cue,index);
    const glyph = element('span', 'caption-glyph caption-look-' + style.look, text);
    glyph.style.fontFamily = '"' + style.font + '", sans-serif';
    glyph.style.fontSize = sample ? (style.size * 4) + 'px' : style.size + 'cqmin';
    glyph.style.fontWeight = style.bold ? '700' : '400';
    glyph.style.fontStyle = style.italic || style.look === 'retro' ? 'italic' : 'normal';
    glyph.style.color = style.color;
    glyph.style.setProperty('--caption-accent', style.accent);
    if (style.look === 'balloon') glyph.dataset.balloon = text;
    word.append(glyph);
    glyphs.push({glyph, style, index});
    if (/^\s+$/.test(text)) word = null;
  }
  return {cue, glyphs, length:parts.length};
}

function drawElectricity(canvas, captionLines, clock) {
  const parent = canvas.parentElement;
  if (!parent) return;
  const origin = parent.getBoundingClientRect();
  if (!origin.width || !origin.height) return;
  const width = Math.ceil(origin.width), height = Math.ceil(origin.height);
  if (canvas.width !== width || canvas.height !== height) { canvas.width = width; canvas.height = height; }
  const context = canvas.getContext('2d');
  context.clearRect(0,0,width,height);
  context.lineJoin = 'round';
  context.lineCap = 'round';
  for (const {cue, glyphs} of captionLines) {
    let group = null;
    const paint = () => {
      if (!group) return;
      const time = clock - cue.start;
      const path = electricPath(group,time);
      const thick = Math.max(1.3, (group.bottom-group.top) * .065);
      context.beginPath();
      path.forEach(([x,y],i) => i ? context.lineTo(x,y) : context.moveTo(x,y));
      context.shadowColor = group.accent;
      context.shadowBlur = thick * 4;
      context.strokeStyle = group.accent;
      context.globalAlpha = group.opacity * .82;
      context.lineWidth = thick * 2;
      context.stroke();
      context.shadowBlur = 0;
      context.strokeStyle = '#ffffff';
      context.lineWidth = Math.max(.7,thick * .68);
      context.stroke();
      const [x,y] = path[0];
      context.beginPath();
      context.arc(x,y,thick * 1.35,0,Math.PI*2);
      context.fillStyle = '#ffffff';
      context.fill();
      context.globalAlpha = 1;
      group = null;
    };
    for (const {glyph,style} of glyphs) {
      const opacity = Number(glyph.style.opacity || 1);
      if (style.look !== 'electric' || opacity < .15) { paint(); continue; }
      const rect = glyph.getBoundingClientRect();
      const top = rect.top-origin.top, bottom = rect.bottom-origin.top;
      const center = (top+bottom)/2;
      if (group && (group.accent !== style.accent || Math.abs(group.center-center) > rect.height*.55)) paint();
      if (group) {
        group.right = rect.right-origin.left;
        group.top = Math.min(group.top,top);
        group.bottom = Math.max(group.bottom,bottom);
        group.opacity = Math.max(group.opacity,opacity);
      } else group = {left:rect.left-origin.left,right:rect.right-origin.left,top,bottom,center,accent:style.accent,opacity};
    }
    paint();
  }
}
function drawCaptions() {
  const active = (project.captions || []).filter(cue => playhead >= cue.start && playhead < cue.end);
  const key = JSON.stringify(active);
  if (key !== captionOverlayKey) {
    captionOverlayKey = key;
    const overlay = $('caption-overlay');
    overlay.replaceChildren();
    captionNodes = active.map(cue => {
      const line = element('div', 'caption-line');
      line.style.left = cue.x * 100 + '%';
      line.style.top = cue.y * 100 + '%';
      overlay.append(line);
      return renderCaptionGlyphs(line, cue);
    });
    captionElectricCanvas = null;
    if (captionNodes.some(line => line.glyphs.some(item => item.style.look === 'electric'))) {
      captionElectricCanvas = element('canvas','caption-electricity');
      overlay.append(captionElectricCanvas);
    }
  }
  for (const {cue, glyphs, length} of captionNodes) {
    for (const {glyph,style,index} of glyphs) {
      if (style.enter === 'none' && style.exit === 'none') continue;
      const {opacity, offset, scale} = captionAppearance(style,index,length,playhead-cue.start,cue.end-cue.start);
      glyph.style.opacity = String(opacity);
      glyph.style.transform = 'translateY(' + offset + 'em) scale(' + scale + ')';
    }
  }
  if (captionElectricCanvas) drawElectricity(captionElectricCanvas, captionNodes, playhead);
}

function newCaption() {
  const start = Math.min(playhead, Math.max(0,duration-.04));
  return {id:crypto.randomUUID(), start, end:duration ? Math.min(duration,start+2) : start+2, x:.5, y:.83, text:'', style:{}, characters:{}};
}

function showCaptionEditor(cue) {
  pause();
  if ($('caption-dialog').open) return;
  if (cue) setTime(cue.start);
  const track = findMusic(project, selection);
  captionMusicId = track ? selection : null;
  $('caption-fit-music').hidden = !track;
  $('caption-audio-scope').textContent = track
    ? 'Selected music: ' + library[track.assetId].name + ' (' + timecode(track.offset) + '–' + timecode(track.offset + track.end - track.start) + ')'
    : 'Auto-generate uses the full edit. Select a music region first to use only that section.';
  $('caption-status').textContent = '';
  loadCaptionDraft(cue || newCaption());
  $('caption-dialog').showModal();
}

function loadCaptionDraft(cue) {
  captionDraft = clone(cue);
  captionApplyTargets.clear();
  $('caption-apply-status').textContent = '';
  captionDraft.style ||= {};
  captionDraft.characters ||= {};
  $('caption-text').value = cue.text;
  $('caption-start').value = round(cue.start);
  $('caption-end').value = round(cue.end);
  $('caption-x').value = round(cue.x*100);
  $('caption-y').value = round(cue.y*100);
  $('caption-scope').value = 'all';
  $('caption-delete').disabled = !(project.captions || []).some(item => item.id === cue.id);
  updateCaptionFields();
  renderCaptionList();
}

function renderCaptionList() {
  const entries = [...(project.captions || [])].sort((a,b) => a.start-b.start);
  $('caption-list').replaceChildren(...entries.map(cue => {
    const item = button(timecode(cue.start) + '  ' + cue.text.replaceAll('\n',' '), 'button secondary', () => {
      setTime(cue.start);
      loadCaptionDraft(cue);
    });
    item.setAttribute('aria-pressed', String(cue.id === captionDraft?.id));
    return item;
  }));
  $('caption-apply-targets').replaceChildren(...entries.filter(cue => cue.id !== captionDraft?.id).map(cue => {
    const label = element('label', 'caption-target');
    const input = element('input');
    input.type = 'checkbox';
    input.checked = captionApplyTargets.has(cue.id);
    input.addEventListener('change', () => {
      if (input.checked) captionApplyTargets.add(cue.id);
      else captionApplyTargets.delete(cue.id);
      updateCaptionApplyButtons();
    });
    label.append(input, element('span', '', timecode(cue.start) + '  ' + cue.text.replaceAll('\n',' ')));
    return label;
  }));
  $('caption-apply-panel').hidden = !entries.some(cue => cue.id !== captionDraft?.id);
  updateCaptionApplyButtons();
}

function updateCaptionApplyButtons() {
  $('caption-apply-selected').disabled = !captionApplyTargets.size;
  $('caption-apply-all').disabled = !(project.captions || []).length;
}

function copyCaptionSettings(all) {
  if (!captionDraft) return;
  const x = $('caption-x').valueAsNumber / 100;
  const y = $('caption-y').valueAsNumber / 100;
  if (!(x >= 0 && x <= 1 && y >= 0 && y <= 1)) {
    $('caption-apply-status').textContent = 'Enter a position from 0% to 100% before copying.';
    return;
  }
  const sourceStyle = clone(captionDraft.style);
  const sourceOverrides = Object.entries(captionDraft.characters);
  const targets = (project.captions || []).filter(cue => all || captionApplyTargets.has(cue.id));
  const replacements = new Map();
  for (const cue of targets) {
    const count = characters(cue.text).length;
    const overrides = Object.fromEntries(sourceOverrides.filter(([index]) => Number(index) < count));
    const next = {...cue, x, y, style:sourceStyle, characters:overrides};
    if (JSON.stringify(cue) !== JSON.stringify(next)) replacements.set(cue.id, next);
  }
  const status = $('caption-apply-status');
  if (!replacements.size) {
    status.textContent = targets.length ? 'These captions already use the same settings.' : 'Select at least one caption.';
    return;
  }
  if (commit(edit => { edit.captions = edit.captions.map(cue => replacements.get(cue.id) || cue); })) {
    status.textContent = 'Settings copied to ' + replacements.size + (replacements.size === 1 ? ' caption.' : ' captions.');
  }
}

$('caption-apply-selected').addEventListener('click', () => copyCaptionSettings(false));
$('caption-apply-all').addEventListener('click', () => copyCaptionSettings(true));

function selectedCaptionRange() {
  const input = $('caption-text');
  if (input.selectionStart === input.selectionEnd) return [];
  let offset = 0;
  const indexes = [];
  for (const [index, text] of characters(input.value).entries()) {
    const next = offset + text.length;
    if (input.selectionStart < next && input.selectionEnd > offset) indexes.push(index);
    offset = next;
  }
  return indexes;
}

function updateCaptionFields() {
  if (!captionDraft) return;
  const indexes = selectedCaptionRange();
  const selective = $('caption-scope').value === 'selection';
  $('caption-selection').textContent = selective ? (indexes.length ? indexes.length + ' selected' : 'Highlight letters in the text box.') : '';
  const style = selective && indexes.length ? captionStyleAt(captionDraft,indexes[0]) : {...captionDefaults,...captionDraft.style};
  for (const [key,input] of captionStyleInputs) {
    input.disabled = selective && !indexes.length;
    if (input.type === 'checkbox') input.checked = style[key];
    else input.value = style[key];
  }
  captionSizeSlider.disabled = selective && !indexes.length;
  captionSizeSlider.value = style.size;
  renderCaptionSample();
}

function renderCaptionSample() {
  if (sampleElectricFrame !== null) cancelAnimationFrame(sampleElectricFrame);
  sampleElectricFrame = null;
  const sample = $('caption-style-preview');
  const line = renderCaptionGlyphs(sample,captionDraft,true);
  if (line.glyphs.some(item => item.style.look === 'electric')) {
    const canvas = element('canvas','caption-electricity');
    sample.append(canvas);
    const animate = now => {
      sampleElectricFrame = null;
      if (!$('caption-dialog').open || !canvas.isConnected) return;
      drawElectricity(canvas,[line],line.cue.start + now/1000);
      sampleElectricFrame = requestAnimationFrame(animate);
    };
    sampleElectricFrame = requestAnimationFrame(animate);
  }
}

function applyCaptionField(key, value, refresh = true) {
  if ($('caption-scope').value === 'selection') {
    for (const index of selectedCaptionRange()) {
      (captionDraft.characters[index] ||= {})[key] = value;
    }
  } else {
    captionDraft.style[key] = value;
    if (key === 'size') {
      // An explicit whole-caption size applies even to letters with existing overrides.
      for (const style of Object.values(captionDraft.characters)) delete style.size;
    }
  }
  if (refresh) updateCaptionFields();
  else renderCaptionSample();
}

for (const [key,label,choices] of [
  ['font','Font',captionFonts], ['look','Look',captionLooks], ['size','Size (%)',null],
  ['color','Text color',null], ['accent','Glow color',null], ['bold','Bold',null], ['italic','Italic',null],
  ['enter','Show',captionEntries], ['exit','Disappear',captionExits], ['stagger','Letter delay (s)',null],
]) {
  const field = element('label', '', label);
  const input = element(choices ? 'select' : 'input');
  if (choices) {
    for (const [value,name] of Array.isArray(choices) ? choices.map(value=>[value,value]) : Object.entries(choices)) {
      const option = element('option','',name);
      option.value = value;
      input.append(option);
    }
  } else if (key === 'color' || key === 'accent') input.type = 'color';
  else if (key === 'bold' || key === 'italic') input.type = 'checkbox';
  else {
    input.type = 'number';
    input.min = key === 'size' ? '2' : '0';
    input.max = key === 'size' ? String(maxCaptionSize) : '.25';
    input.step = key === 'size' ? '0.5' : '0.01';
  }
  const apply = () => {
    const value = input.type === 'checkbox' ? input.checked : input.type === 'number' ? input.valueAsNumber : input.value;
    if (input.type === 'number' && (!Number.isFinite(value) || value < Number(input.min) || value > Number(input.max))) {
      updateCaptionFields();
      return;
    }
    if (key === 'size' && value === (captionStyleAt(captionDraft, $('caption-scope').value === 'selection' ? selectedCaptionRange()[0] : -1).size)) {
      updateCaptionFields();
      return;
    }
    applyCaptionField(key, value);
  };
  input.addEventListener('change', apply);
  captionStyleInputs.set(key,input);
  if (key === 'size') {
    captionSizeSlider = element('input', 'caption-size-slider');
    captionSizeSlider.type = 'range';
    captionSizeSlider.min = input.min;
    captionSizeSlider.max = input.max;
    captionSizeSlider.step = input.step;
    captionSizeSlider.setAttribute('aria-label','Caption size slider');
    captionSizeSlider.addEventListener('input', () => {
      input.value = captionSizeSlider.value;
      applyCaptionField('size', captionSizeSlider.valueAsNumber, false);
    });
    input.addEventListener('input', () => {
      const value = input.valueAsNumber;
      if (!Number.isFinite(value) || value < 2 || value > maxCaptionSize) return;
      captionSizeSlider.value = String(value);
      applyCaptionField('size', value, false);
    });
    input.addEventListener('keydown', event => {
      if (event.key === 'Enter') { event.preventDefault(); input.blur(); }
    });
    field.classList.add('caption-size-field');
    field.append(input,captionSizeSlider);
  } else field.append(input);
  $('caption-style-fields').append(field);
}

$('caption-text').addEventListener('input', event => {
  const before = characters(captionDraft.text), after = characters(event.target.value);
  let prefix=0, suffix=0;
  while (prefix < Math.min(before.length,after.length) && before[prefix] === after[prefix]) prefix++;
  while (suffix < Math.min(before.length,after.length)-prefix && before.at(-1-suffix) === after.at(-1-suffix)) suffix++;
  const styles = {};
  for (const [key,value] of Object.entries(captionDraft.characters)) {
    const index = Number(key);
    if (index < prefix) styles[index] = value;
    else if (index >= before.length-suffix) styles[index + after.length-before.length] = value;
  }
  captionDraft.text = event.target.value;
  captionDraft.characters = styles;
  updateCaptionFields();
});
for (const event of ['select','keyup','pointerup']) $('caption-text').addEventListener(event, () => {
  if (selectedCaptionRange().length) $('caption-scope').value = 'selection';
  updateCaptionFields();
});
$('caption-scope').addEventListener('change', updateCaptionFields);
$('caption-clear-style').addEventListener('click', () => {
  if ($('caption-scope').value === 'selection') {
    for (const index of selectedCaptionRange()) delete captionDraft.characters[index];
  } else captionDraft.characters = {};
  updateCaptionFields();
});
$('caption-tools').addEventListener('click', () => showCaptionEditor(selectedCaption()));
$('caption-close').addEventListener('click', () => $('caption-dialog').close());
$('caption-new').addEventListener('click', () => loadCaptionDraft(newCaption()));
$('caption-fit-music').addEventListener('click', () => {
  const track = findMusic(project, captionMusicId);
  if (!track) return;
  $('caption-start').value = track.offset;
  $('caption-end').value = track.offset + track.end - track.start;
});
$('caption-save').addEventListener('click', () => {
  const cue = clone(captionDraft);
  cue.start = $('caption-start').valueAsNumber;
  cue.end = $('caption-end').valueAsNumber;
  cue.x = $('caption-x').valueAsNumber / 100;
  cue.y = $('caption-y').valueAsNumber / 100;
  if (!cue.text.trim() || !(cue.start >= 0 && cue.end <= 86400 && cue.end-cue.start >= .039)
    || !(cue.x >= 0 && cue.x <= 1 && cue.y >= 0 && cue.y <= 1)) {
    $('caption-status').textContent = 'Enter text, a valid time range, and a position from 0% to 100%.';
    return;
  }
  if ((project.captions || []).length >= maxCaptions && !project.captions.some(item=>item.id === cue.id)) {
    $('caption-status').textContent = 'The edit already has 250 captions.';
    return;
  }
  if (commit(edit => {
    edit.captions ||= [];
    const index = edit.captions.findIndex(item => item.id === cue.id);
    if (index < 0) edit.captions.push(cue);
    else edit.captions[index] = cue;
  }, {selection:cue.id, time:cue.start})) {
    $('caption-dialog').close();
    keepPlayheadVisible();
  }
});
$('caption-delete').addEventListener('click', () => {
  if (commit(edit => { edit.captions = edit.captions.filter(cue=>cue.id !== captionDraft.id); }, {selection:null})) loadCaptionDraft(newCaption());
});
$('caption-auto').addEventListener('click', async () => {
  if (!duration || captionRequest) {
    $('caption-status').textContent = 'Add footage or a soundtrack first.';
    return;
  }
  const controller = new AbortController();
  captionRequest = controller;
  const revisionAtStart = revision;
  const editAtStart = JSON.stringify(project);
  $('caption-auto').disabled = true;
  $('caption-cancel-auto').hidden = false;
  $('caption-generated').hidden = true;
  $('caption-status').textContent = 'Listening to the audio locally…';
  try {
    const result = await responseJson(await fetch('/api/captions/generate', {
      method:'POST', headers:{'Content-Type':'application/json'}, signal:controller.signal,
      body:JSON.stringify({project,musicId:captionMusicId,language:$('caption-language').value}),
    }));
    if (revisionAtStart !== revision && editAtStart !== JSON.stringify(project)) throw new Error('The edit changed during generation. Run it again for the new timing.');
    generatedCaptions = result.captions;
    $('caption-generated-list').replaceChildren(...generatedCaptions.map(cue=>element('li','',timecode(cue.start)+'  '+cue.text)));
    $('caption-generated').hidden = !generatedCaptions.length;
    $('caption-status').textContent = generatedCaptions.length ? generatedCaptions.length+' draft captions found. Review the words and timing before export.' : 'No clear words detected. You can still add lyrics manually.';
  } catch (error) { $('caption-status').textContent = controller.signal.aborted ? 'Generation cancelled.' : error.message; }
  finally {
    captionRequest = null;
    $('caption-auto').disabled = false;
    $('caption-cancel-auto').hidden = true;
  }
});
$('caption-cancel-auto').addEventListener('click', () => captionRequest?.abort());
$('caption-insert').addEventListener('click', () => {
  if ((project.captions || []).length + generatedCaptions.length > maxCaptions) {
    $('caption-status').textContent = 'Adding this draft would exceed 250 captions.';
    return;
  }
  const first = generatedCaptions[0];
  if (!first || !commit(edit => { (edit.captions ||= []).push(...clone(generatedCaptions)); }, {time:first.start})) return;
  generatedCaptions = [];
  $('caption-generated').hidden = true;
  $('caption-status').textContent = 'Draft added. Pick a caption to edit its words, timing, or style.';
  loadCaptionDraft(first);
});

const savedProjectsDialog = $('saved-projects-dialog');
let savedProjectBusy = false;

function setProjectArchiveBusy(busy) {
  savedProjectBusy = busy;
  $('save-project-copy').disabled = busy;
  for (const control of $('saved-projects-list').querySelectorAll('button')) control.disabled = busy;
}

async function showProjectArchives() {
  const records = await responseJson(await fetch('/api/saved-projects', {cache:'no-store'}));
  $('saved-projects-list').replaceChildren(...records.map(item => {
    const row = element('div','saved-project-row');
    const details = element('div','saved-project-details');
    details.append(element('strong','',item.name), element('span','',item.clips + ' clips · ' + item.captions + ' captions · ' + new Date(item.savedAt).toLocaleString()));
    const open = button('Open','button secondary',() => void reopenProject(item),'Open saved project ' + item.name);
    open.disabled = savedProjectBusy;
    row.append(details,open);
    return row;
  }));
  if (!records.length) $('saved-projects-list').append(element('p','inspector-empty','No project copies have been saved yet.'));
}

$('saved-projects').addEventListener('click', async () => {
  pause();
  $('saved-project-name').value = project.name === 'Untitled edit' ? 'Untitled edit copy' : project.name;
  const status = $('saved-projects-status');
  status.textContent = '';
  savedProjectsDialog.showModal();
  try { await showProjectArchives(); } catch (error) { status.textContent = error.message; }
});
$('saved-projects-close').addEventListener('click', () => { if (!savedProjectBusy) savedProjectsDialog.close(); });
savedProjectsDialog.addEventListener('cancel', event => { if (savedProjectBusy) event.preventDefault(); });

$('save-named-project').addEventListener('submit', async event => {
  event.preventDefault();
  if (savedProjectBusy) return;
  setProjectArchiveBusy(true);
  const status = $('saved-projects-status');
  status.textContent = 'Saving project copy…';
  try {
    const item = await responseJson(await fetch('/api/saved-projects',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({name:$('saved-project-name').value.trim(),project,assetIds:Object.keys(library)}),
    }));
    status.textContent = 'Saved “' + item.name + '”.';
    await showProjectArchives();
  } catch (error) { status.textContent = error.message; }
  finally { setProjectArchiveBusy(false); }
});

async function reopenProject(item) {
  if (savedProjectBusy) return;
  const status = $('saved-projects-status');
  if (savingShared || pendingSave || sharedConflict || importing || !syncReady) {
    status.textContent = 'Let the current edit finish saving before opening a project copy.';
    return;
  }
  setProjectArchiveBusy(true);
  status.textContent = 'Opening project copy…';
  try {
    const state = await responseJson(await fetch('/api/saved-projects/'+item.id+'/load',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({revision}),
    }));
    selection = state.project.clips[0]?.id || null;
    playhead = 0;
    applyShared(state);
    timelineScroll.scrollLeft = 0;
    savedProjectsDialog.close();
    notify('Opened “' + item.name + '”.');
  } catch (error) { status.textContent = error.message; }
  finally { setProjectArchiveBusy(false); }
}
