// Motion renders use normal Cutroom assets, so scrubbing and playback use the
// same frames as export. The grade remains on the timeline clip.
export const motionPresets = {
  ramp: ['Speed ramp', 'Slow the middle of the shot and accelerate at both ends.'],
  rush: ['Rush in', 'Accelerate into a push towards the next cut.'],
  pull: ['Pull back', 'Start tight and settle into the full frame.'],
  punch: ['Beat punch', 'Punch in just before the middle of the shot.'],
  echoIn: ['Echo in', 'Push forward with a layered motion trail at the end.'],
  echoOut: ['Echo out', 'Start with a motion trail and pull back.'],
  shutter: ['Split shutter', 'Reveal the following shot in three staggered strips.'],
  whip: ['Whip pan', 'Sweep sideways into the next shot with directional blur.'],
  burn: ['Film burn', 'Wash the cut with a travelling amber light.'],
};

export const needsNext = type => ['shutter', 'whip', 'burn'].includes(type);

export function motionFilter(type, seconds, width, height, amount) {
  if (!Object.hasOwn(motionPresets, type) || !Number.isFinite(seconds) || seconds <= 0 ||
      !Number.isFinite(amount) || amount < 0.1 || amount > 1) throw new Error('Invalid motion settings');
  const d = seconds.toFixed(6);
  const window = Math.min(seconds * .6, .36);
  const stage = `scale=${width}:${height}:force_original_aspect_ratio=decrease:force_divisible_by=2:reset_sar=1,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2,setsar=1,format=yuv420p`;
  const base = `[0:v:0]setpts=PTS-STARTPTS,${stage}`;
  const frames = Math.ceil(seconds * 30 - 1e-7);
  const end = `tpad=stop_mode=clone:stop_duration=${d},fps=30,trim=end_frame=${frames},setpts=PTS-STARTPTS[out]`;
  const phase = `clip((out_time-${d}+${window})/${window},0,1)`;
  const zoom = z => `zoompan=z='${z}':x='(iw-iw/zoom)/2':y='(ih-ih/zoom)/2':d=1:fps=30:s=${width}x${height}`;
  if (needsNext(type)) {
    const lead = `${base},fps=30,tpad=stop_mode=clone:stop_duration=${d},trim=end_frame=${frames}[a];`;
    const align = type === 'shutter'
      ? `tpad=start_mode=clone:start_duration=${seconds-window}`
      : `setpts=PTS+${seconds-window}/TB`;
    const incoming = `[1:v:0]setpts=PTS-STARTPTS,${stage},fps=30,tpad=stop_mode=clone:stop_duration=${d},trim=duration=${window},${align}[b];`;
    const progress = `clip((T-${seconds-window})/${window},0,1)`;
    if (type === 'shutter') {
      const band = 'floor(3*Y/H)';
      const edge = `clip((${progress}-.12*abs(${band}-1)*${amount})/(1-.12*${amount}),0,1)`;
      // Align the incoming handle to the tail. Use a full-duration second
      // stream so blend never drops leading frames on short clips.
      return lead + incoming +
        `[a][b]blend=all_expr='if(lt(if(eq(${band},1),1-X/W,X/W),${edge}),B,A)':enable='gte(t,${seconds-window})',${end}`;
    }
    if (type === 'whip') {
      return lead + incoming + `[a][b]overlay=x='W*(1-clip((t-${seconds-window})/${window},0,1))':y=0,gblur=sigma=${Math.max(1,width*amount*.014)}:sigmaV=0.1:enable='gt(t,${seconds-window*.83})*lt(t,${seconds-window*.13})',${end}`;
    }
    const heat = `exp(-6*pow(X/W-1.65*${progress}+.32+.16*(Y/H-.5),2))`;
    return lead + incoming + `[a][b]overlay=enable='gte(t,${seconds-window*.45})'[mix];` +
      `nullsrc=s=192x192:r=30:d=${d},format=gbrap,geq=r=255:g='55+162*${heat}':b='12+90*${heat}':a='${amount}*sin(PI*${progress})*(90+165*${heat})',scale=${width}:${height},format=yuva420p[light];[mix][light]overlay,${end}`;
  }

  // The time warp fixes both endpoints and keeps the soundtrack in sync.
  const u = `clip(T/${d},0,1)`;
  const warp = type === 'rush' ? `${amount}*${u}^4*(1-${u})*.88`
    : type === 'pull' ? `-${amount}*${u}*(1-${u})^4*.88`
    : `-${amount}*.74*sin(2*PI*${u})/(2*PI)`;
  const retimed = `${base},settb=AVTB,setpts='PTS+${d}*(${warp})/TB',fps=30`;
  if (type === 'ramp') return retimed + ',' + end;
  const z = type === 'punch' ? `clip((out_time/${d}-.32)/.12,0,1)*.3`
    : type.startsWith('echo') ? `.22*(${type === 'echoIn' ? 'out_time' : d+'-out_time'})/${d}`
    : `.5*pow(${type === 'rush' ? phase : 'clip(1-out_time/'+window+',0,1)'},3)`;
  const trail = type.startsWith('echo') ? `,tmix=frames=4:weights='1 1 2 6':enable='${type === 'echoIn' ? 'gt(t,'+(seconds-window)+')' : 'lt(t,'+window+')'}'` : '';
  return `${retimed},${zoom('1+'+amount+'*('+z+')')}${trail},${end}`;
}

// Earlier renders have only a preset label and the original source range.
// Their edit handles are part of the rendered asset, unlike Motion exports.
export function transitionRegions(clips, labelFor) {
  const regions = [];
  for (const clip of clips) {
    if (!clip.motionOriginal) continue;
    const label = labelFor(clip);
    const preset = label.split(' + ').reverse().find(name =>
      ['Rush in','Pull back','Echo in','Echo out','Split shutter','Whip pan','Film burn'].includes(name));
    if (!preset) continue;
    const pair = clips.find(other => other.id === clip.motionPair && other.motionPair === clip.id);
    const joined = pair && pair.track === clip.track &&
      Math.abs(Math.max(pair.position, clip.position) - Math.min(pair.finish, clip.finish)) < .001;
    if (joined && pair.position < clip.position) continue;
    const incoming = pair ? pair.position < clip.position : ['Pull back','Echo out'].includes(preset);
    const original = clip.motionOriginal;
    const legacy = !clip.motionRange && original.start > 0 && clip.start >= original.start;
    const from = clip.motionRange?.start ?? (legacy ? original.start : 0);
    const to = clip.motionRange?.end ?? (from + original.end - original.start);
    const span = pair ? (preset === 'Film burn' ? .22 : .15)
      : legacy ? ({'Split shutter':.30, 'Echo in':.26, 'Echo out':.30}[preset] ?? .35)
      : Math.min((to - from) * .6, .36);
    const origin = clip.position - clip.start;
    const start = Math.max(clip.position, origin + (incoming ? from : to - span));
    const end = joined ? Math.min(pair.finish, pair.position + span)
      : Math.min(clip.finish, origin + (incoming ? from + span : to));
    if (end > start + .00001) regions.push({id:'transition:' + clip.id, clip, label, start, end, incoming, joined});
  }
  return regions.sort((a,b) => a.start - b.start);
}

// Translate trims on a rendered asset back into source coordinates.
export function restoreMotionSource(target) {
  const original = target.motionOriginal;
  const offset = target.motionRange ? original.start - target.motionRange.start
    : target.start >= original.start ? 0 : original.start;
  target.assetId = original.assetId;
  target.start += offset;
  target.end += offset;
  delete target.motionOriginal;
  delete target.motionRange;
  delete target.motionLabel;
  delete target.motionPair;
}
