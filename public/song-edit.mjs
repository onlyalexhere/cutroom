import { videoLayout, flattenVideo } from './video-layout.mjs';
export function beatCuts(project, beats, minLength = .5) {
  const result = structuredClone(project);
  const music = project.music;
  const hits = beats.map(t => t - music.start + music.offset).filter(t => t >= music.offset && t <= music.offset + music.end - music.start);
  let position = 0, changed = 0;
  result.clips.forEach((clip, index) => {
    if (project.videoTracks) position = clip.offset;
    const end = position + clip.end - clip.start;
    if (index < result.clips.length - 1) {
      const candidates = hits.filter(t => t <= end - .02 && t >= end - .6 && t >= position + minLength);
      if (candidates.length) {
        const cut = candidates[candidates.length - 1];
        clip.end = Math.round((clip.start + cut - position) * 1000) / 1000;
        changed++;
      }
    }
    position += clip.end - clip.start;
  });
  return { project: result, changed };
}
export function alignMusic(music, songTime, position, duration) {
  const delta = songTime - position;
  const start = Math.max(0, delta), offset = Math.max(0, -delta);
  if (start >= duration - .04) throw new Error('The match leaves no playable soundtrack.');
  return { ...music, start, offset, end: duration };
}

// Replace audio only inside matched video spans, preserving other music sections.
export function alignAllMusic(project, matches, songDuration, newId) {
  const result = structuredClone(project);
  const existing = [...(result.music ? [result.music] : []), ...(result.musicCopies || [])];
  const intervals = [];
  const originals = new Map(project.clips.map(clip => [clip.id,clip]));
  for (const clip of flattenVideo(result)) {
    if (clip.blank) continue;
    const length = clip.duration;
    const match = matches.find(item => item.clipId === clip.id && item.reliable);
    const songTime = match ? match.songTime + clip.start - originals.get(clip.id).start : NaN;
    if (match && Number.isFinite(songTime) && songTime >= 0 && songTime + length <= songDuration + .001) {
      intervals.push({ offset: clip.position, finish: clip.position + length, start: songTime, end: Math.min(songDuration, songTime + length), assetId: project.music.assetId });
    }
  }
  if (!intervals.length) throw new Error('No full-clip matches were confident enough. No edits made.');
  let retained = existing;
  for (const interval of intervals) {
    retained = retained.flatMap(track => {
      const finish = track.offset + track.end - track.start;
      if (finish <= interval.offset || track.offset >= interval.finish) return [track];
      const pieces = [];
      if (interval.offset - track.offset >= .04) pieces.push({ ...track, end: track.start + interval.offset - track.offset });
      if (finish - interval.finish >= .04) pieces.push({ ...track, start: track.start + interval.finish - track.offset, offset: interval.finish });
      return pieces;
    });
  }
  const tracks = [...retained, ...intervals].sort((a,b) => a.offset - b.offset).map(({finish, id, ...track}) => track);
  if (tracks.length > 120) throw new Error('This proposal needs more than 120 music sections. Try a shorter edit.');
  result.music = tracks[0] || null;
  result.musicCopies = tracks.slice(1).map(track => ({ ...track, id: newId() }));
  return { project: result, changed: intervals.length };
}
