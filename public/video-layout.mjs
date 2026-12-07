export function videoLayout(project) {
  let cursor = 0;
  return project.clips.map((clip, index) => {
    const length = clip.end - clip.start;
    const position = project.videoTracks ? clip.offset : cursor;
    cursor += length;
    return { ...clip, index, track: project.videoTracks ? (clip.track || 0) : 0, hidden: Boolean(project.hiddenVideoTracks?.includes(project.videoTracks ? (clip.track || 0) : 0)), position, length, finish: position + length };
  });
}
export function visibleClip(layout, time) {
  return layout.filter(clip => !clip.hidden && clip.position <= time + 1e-8 && time < clip.finish - 1e-8)
    .sort((a,b) => b.track - a.track || b.index - a.index)[0];
}
export function addVideoTrack(project) {
  if ((project.videoTracks || 1) >= 6) throw new Error('Up to six video tracks are supported.');
  if (!project.videoTracks) {
    const layout = videoLayout(project);
    project.clips.forEach((clip,index) => { clip.offset = layout[index].position; clip.track = 0; });
  }
  project.videoTracks = (project.videoTracks || 1) + 1;
}
// Full-frame layers: the highest active track supplies picture and camera audio.
export function flattenVideo(project) {
  const layout = videoLayout(project);
  const boundaries = [...new Set([0, ...layout.flatMap(clip => [clip.position, clip.finish])])].sort((a,b) => a-b);
  const segments = [];
  for (let i=0;i<boundaries.length-1;i++) {
    const position = boundaries[i], finish = boundaries[i+1];
    if (finish-position < 1e-8) continue;
    const clip = visibleClip(layout, (position+finish)/2);
    const start = clip ? clip.start + position - clip.position : 0;
    const end = start + finish-position;
    const previous = segments.at(-1);
    if (previous && previous.id === clip?.id && Math.abs(previous.end-start)<1e-7) {
      previous.end = end; previous.duration += finish-position;
    } else segments.push({ ...(clip || {}), start, end, position, duration: finish-position, blank: !clip });
  }
  return segments;
}
