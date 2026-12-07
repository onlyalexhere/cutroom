export const effectTypes = {
  dip: 'Dip to black',
  flash: 'Dip to white',
  fadeIn: 'Fade in',
  fadeOut: 'Fade out',
  mono: 'Black and white',
  blur: 'Soft blur',
  invert: 'Invert colors',
  zoom: 'Slow Zoom',
  stutter: 'Stutter',
  shake: 'Camera shake',
  spin: 'Spin',
  warp: 'Lens warp',
  hitFlash: 'Flash frames',
  vhs: 'VHS camcorder',
  night: 'Night vision',
  grain: 'Film grain',
  pixel: '8-bit pixelation',
  lowfps: '12 fps look',
  neon: 'Neon doodles',
  leak: 'Light leak',
  chroma: 'Chromatic aberration',
  echo: 'Echo trails',
  exposure: 'Double exposure',
};

export const maxEffectTracks = 6;
export const maxEffects = 120;
export const minEffectDuration = 0.04;
export const maxEffectTime = 86400;

export function orderedEffects(effects = []) {
  return [...effects].sort((a, b) => a.track - b.track);
}

export const effectDefaults = { zoom: 10, stutter: .4, shake: .45, spin: .65, warp: .7, hitFlash: .08 };
export const impactEffects = new Set(['stutter', 'shake', 'spin', 'warp', 'hitFlash']);
export const zoomRampSeconds = 10;
export const stutterFps = 30;
export const stutterSliceFrames = 4;
export const stutterBlockFrames = stutterSliceFrames * 3;
export function stutterStartFrame(start) {
  return Math.ceil(start * stutterFps - 1e-7);
}

// The region sets the ramp. Hold its final framing until the visible shot cuts.
export function resolveZoomHolds(effects, shots) {
  return effects.map(effect => {
    if (effect.type !== 'zoom') return effect;
    const tolerance = .12;
    let nearestCut;
    let containingShot;
    for (const shot of shots) {
      const cut = shot.position + shot.duration;
      if (shot.blank || cut <= effect.start) continue;
      if (Math.abs(cut - effect.end) <= tolerance
        && (nearestCut === undefined || Math.abs(cut - effect.end) < Math.abs(nearestCut - effect.end))) nearestCut = cut;
      if (shot.position < effect.end && cut >= effect.end) containingShot = cut;
    }
    let end = nearestCut ?? containingShot ?? effect.end;
    for (const next of effects) {
      if (next.type === 'zoom' && next.track === effect.track && next.start >= effect.end && next.start < end) end = next.start;
    }
    return { ...effect, end, rampEnd: Math.min(effect.end, end) };
  });
}

export function previewMotion(effects, time) {
  let matrix = new DOMMatrix();
  for (const effect of effects) {
    if (time < effect.start || time >= effect.end) continue;
    const elapsed = time - effect.start;
    const progress = elapsed / (effect.end - effect.start);
    if (effect.type === 'zoom') {
      const rampLength = (effect.rampEnd ?? effect.end) - effect.start;
      const p = Math.min(1, Math.min(elapsed, rampLength) / zoomRampSeconds);
      const scale = 1 + .5 * p * p * (3 - 2 * p);
      const x = effect.focusX ?? .5, y = effect.focusY ?? .5;
      matrix = new DOMMatrix([scale, 0, 0, scale, x * (1 - scale), y * (1 - scale)]).multiply(matrix);
    } else if (effect.type === 'shake') {
      const strength = 1 - progress;
      const x = .02 * strength * Math.sin(elapsed * 68);
      const y = .02 * strength * Math.cos(elapsed * 51);
      matrix = new DOMMatrix([1.07, 0, 0, 1.07, -.035 + x, -.035 + y]).multiply(matrix);
    }
  }
  return matrix;
}

export function previewEffectFilter(effects, time, width) {
  return effects.filter(effect => time >= effect.start && time < effect.end).map(effect => {
    const progress = (time - effect.start) / (effect.end - effect.start);
    switch (effect.type) {
      case 'hitFlash': return 'brightness(0) invert(1)';
      case 'vhs': return 'saturate(.65) contrast(1.08) blur(.6px)';
      case 'night': return 'grayscale(1) sepia(1) hue-rotate(65deg) saturate(2.8) brightness(1.28)';
      case 'dip': return `brightness(${Math.abs(2 * progress - 1)})`;
      case 'flash': return `invert(1) brightness(${Math.abs(2 * progress - 1)}) invert(1)`;
      case 'fadeIn': return `brightness(${progress})`;
      case 'fadeOut': return `brightness(${1 - progress})`;
      case 'mono': return 'grayscale(1)';
      case 'invert': return 'invert(1)';
      case 'blur': return `blur(${width / 160}px)`;
      default: return '';
    }
  }).join(' ') || 'none';
}

export function exportEffectFilters(effects, width, height) {
  const time = value => value.toFixed(6);
  const within = (start, end) => `enable='gte(t,${time(start)})*lt(t,${time(end)})'`;
  const fade = (type, start, end, color = 'black') => `fade=t=${type}:st=${time(start)}:d=${time(end - start)}:color=${color}:${within(start, end)}`;
  return orderedEffects(effects).flatMap(({type, start, end, rampEnd = end, focusX = .5, focusY = .5}, index) => {
    const middle = (start + end) / 2;
    const enable = within(start, end);
    const progress = `clip((out_time-${time(start)})/${time(end - start)},0,1)`;
    const phase = `(out_time-${time(start)})`;
    const active = `gte(out_time,${time(start)})*lt(out_time,${time(end)})`;
    const ramp = `clip(${phase}/${zoomRampSeconds},0,${Math.min(1, (rampEnd - start) / zoomRampSeconds)})`;
    const zoom = (z, x, y) => `zoompan=z='${z}':x='${x}':y='${y}':d=1:fps=30:s=${width}x${height}`;
    const edgeBox = (x,y,w,h,color,thickness='fill') => `drawbox=x=${x}:y=${y}:w=${w}:h=${h}:color=${color}:t=${thickness}:${enable}`;
    const delayedBlend = (frames, opacity) => `split[fx_base_${index}][fx_trail_${index}];[fx_trail_${index}]tpad=start=${frames}:start_mode=clone[fx_delay_${index}];[fx_base_${index}][fx_delay_${index}]blend=all_expr=A*${1-opacity}+B*${opacity}:shortest=1:${enable}`;
    switch (type) {
      case 'zoom': return [zoom(`1+${active}*.5*${ramp}*${ramp}*(3-2*${ramp})`, `(iw-iw/zoom)*${focusX}`, `(ih-ih/zoom)*${focusY}`)];
      case 'shake': return [zoom(`1+${active}*.07`, `(iw-iw/zoom)/2-iw*.02*(1-${progress})*sin(${phase}*68)/zoom`, `(ih-ih/zoom)/2-ih*.02*(1-${progress})*cos(${phase}*51)/zoom`)];
      case 'spin': return [`rotate=a='2*PI*(t-${time(start)})/${time(end - start)}':fillcolor=black:${enable}`];
      case 'warp': return ['lenscorrection=k1=-.34:k2=.08:' + enable];
      case 'hitFlash': return [edgeBox(0,0,'iw','ih','white')];
      case 'vhs': return ['eq=saturation=.65:contrast=1.08:' + enable, 'noise=alls=13:allf=t+u:' + enable, 'drawgrid=w=0:h=5:t=1:c=black@.25:' + enable];
      case 'night': return ['hue=s=0:' + enable, 'colorbalance=gs=.46:rs=-.13:bs=-.11:gm=.37:' + enable];
      case 'grain': return ['noise=alls=23:allf=t+u:' + enable];
      case 'pixel': return ['pixelize=w=10:h=10:' + enable, 'eq=saturation=1.35:' + enable];
      case 'neon': return [edgeBox('iw*.1','ih*.14','iw*.16','ih*.18','magenta@.28',12), edgeBox('iw*.1','ih*.14','iw*.16','ih*.18','magenta',3), edgeBox('iw*.73','ih*.61','iw*.16','ih*.18','cyan',4)];
      case 'leak': return [edgeBox(0,0,'iw*.21','ih','orange@.18'), edgeBox(0,0,'iw*.11','ih','orange@.2'), edgeBox(0,0,'iw*.05','ih','yellow@.13')];
      case 'chroma': return ['format=gbrp', 'rgbashift=rh=8:bh=-8:' + enable, 'format=yuv420p'];
      case 'echo': return [delayedBlend(5, .39)];
      case 'exposure': return [delayedBlend(9, .4)];
      case 'stutter': {
        const first = stutterStartFrame(start);
        const prefix = (stutterBlockFrames - first % stutterBlockFrames) % stutterBlockFrames;
        const mapping = Array.from({length: stutterBlockFrames}, (_, frame) => frame % stutterSliceFrames).join(' ');
        // Align the shuffle blocks to the region while keeping the untouched frames on the main branch.
        const branch = `tpad=start=${prefix}:stop=${stutterBlockFrames}:start_mode=clone:stop_mode=clone,shuffleframes=mapping='${mapping}',trim=start_frame=${prefix},settb=1/${stutterFps},setpts=N`;
        return [`split[fx_base_${index}][fx_stutter_${index}];[fx_stutter_${index}]${branch}[fx_repeat_${index}];[fx_base_${index}][fx_repeat_${index}]blend=all_expr=B:shortest=1:${enable}`];
      }
      case 'lowfps': return [`split[fx_base_${index}][fx_step_${index}];[fx_step_${index}]fps=12,fps=30[fx_hold_${index}];[fx_base_${index}][fx_hold_${index}]blend=all_expr=A*0+B:${enable}`];
      case 'dip': return [fade('out', start, middle), fade('in', middle, end)];
      case 'flash': return [fade('out', start, middle, 'white'), fade('in', middle, end, 'white')];
      case 'fadeIn': return [fade('in', start, end)];
      case 'fadeOut': return [fade('out', start, end)];
      case 'mono': return ['hue=s=0:' + within(start, end)];
      case 'invert': return ['negate=negate_alpha=0:' + within(start, end)];
      case 'blur': return ['gblur=sigma=' + width / 160 + ':' + within(start, end)];
      default: return [];
    }
  });
}
