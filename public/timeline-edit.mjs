import { videoLayout } from './video-layout.mjs';
export function musicTracks(project) {
  return [...(project.music ? [{ ...project.music, id: 'music' }] : []), ...(project.musicCopies || [])];
}
export function findMusic(project, id) {
  return id === 'music' ? project.music : project.musicCopies?.find(track => track.id === id);
}
export function duplicateItem(project, selection, id) {
  const track = findMusic(project, selection);
  if (track) {
    if (musicTracks(project).length >= 120) throw new Error('The timeline can hold up to 120 music sections.');
    const copy = { ...structuredClone(track), id, offset: Math.round((track.offset + track.end - track.start) * 1000) / 1000 };
    (project.musicCopies ||= []).push(copy);
    return { selection: id, time: copy.offset };
  }
  const index = project.clips.findIndex(clip => clip.id === selection);
  if (index < 0) throw new Error('Select a clip or music section to duplicate.');
  if (project.clips.length >= 120) throw new Error('The timeline can hold up to 120 video clips.');
  const copy = { ...structuredClone(project.clips[index]), id };
  const time = videoLayout(project)[index].finish;
  if (project.videoTracks) copy.offset = time;
  project.clips.splice(index+1,0,copy);
  return { selection: id, time };
}

export function syncGroup(project, id) {
  return (project.syncLocks || []).find(group => group.clipId === id || group.musicIds.includes(id));
}
function videoTiming(project, id) {
  const clip = videoLayout(project).find(item => item.id === id);
  return clip ? { assetId: clip.assetId, start: clip.start, end: clip.end, offset: clip.position } : null;
}
export function lockSync(project, id) {
  const clip = videoTiming(project, id);
  if (!clip) throw new Error('Select a video clip to lock it with the music below.');
  const end = clip.offset + clip.end - clip.start;
  const musicIds = musicTracks(project).filter(track => track.offset < end - .001 && track.offset + track.end - track.start > clip.offset + .001).map(track => track.id);
  if (!musicIds.length) throw new Error('There is no music beneath this clip to lock.');
  (project.syncLocks ||= []).push({ clipId: id, musicIds });
}
export function syncLockViolation(before, after) {
  const same = (a,b) => a && b && a.assetId === b.assetId && ['start','end','offset'].every(key => Math.abs(a[key]-b[key]) < .00001);
  for (const group of before.syncLocks || []) {
    if (!same(videoTiming(before,group.clipId),videoTiming(after,group.clipId))) return 'This edit would move, trim, replace, or remove a locked video clip. Unlock its sync first.';
    for (const id of group.musicIds) {
      if (!same(findMusic(before,id),findMusic(after,id))) return 'This edit would change locked music. Unlock its sync first.';
    }
  }
  return null;
}
