import { previewEffectFilter, previewMotion, stutterFps, stutterSliceFrames, stutterBlockFrames, stutterStartFrame } from './effects.mjs';

const drawnEffects = new Set(['stutter', 'warp', 'vhs', 'grain', 'pixel', 'lowfps', 'neon', 'leak', 'chroma', 'echo', 'exposure']);
const applyMotion = (surface, active, time) => {
  const w = surface.clientWidth || 1;
  const h = surface.clientHeight || 1;
  const matrix = previewMotion(active, time);
  let move = new DOMMatrix([matrix.a, matrix.b * h/w, matrix.c * w/h, matrix.d, matrix.e * w, matrix.f * h]);
  for (const effect of active) {
    if (effect.type !== 'spin') continue;
    const angle = 360 * (time - effect.start) / (effect.end - effect.start);
    move = new DOMMatrix().translate(w/2,h/2).rotate(angle).translate(-w/2,-h/2).multiply(move);
  }
  surface.style.setProperty('--fx-motion', move.isIdentity ? 'none' : move.toString());
};

export function createEffectsPreview(surface) {
  const output = surface.querySelector('#fx-preview');
  const graded = surface.querySelector('#grade-preview');
  const context = output.getContext('2d', {alpha:false, willReadFrequently:true});
  const buffer = document.createElement('canvas');
  const staging = buffer.getContext('2d');
  const noiseLayer = document.createElement('canvas');
  noiseLayer.width = 160; noiseLayer.height = 90;
  const noise = noiseLayer.getContext('2d');
  const pool = [];
  let history = [];
  let lastTick = -1;
  let lastTime = -1;
  let lastKey = '';
  let lastSource = null;
  const stutterFrames = new Map();

  function recycle() {
    for (const frame of history) pool.push(frame);
    history = [];
    lastTick = -1;
    stutterFrames.clear();
  }

  return (effects, time, video, hasPicture, force = false) => {
    const active = effects.filter(effect => time >= effect.start && time < effect.end);
    surface.style.setProperty('--preview-effect', previewEffectFilter(active, time, surface.clientWidth));
    applyMotion(surface, active, time);
    const special = active.filter(effect => drawnEffects.has(effect.type));
    if (!special.length) {
      output.hidden = true;
      if (history.length) recycle();
      lastKey = '';
      return;
    }
    const key = special.map(effect => effect.id + effect.type).join(',');
    const tick = Math.floor(time * stutterFps + 1e-7);
    const discontinuity = lastKey !== key || time < lastTime - .03 || time > lastTime + .45;
    if (discontinuity || force) recycle();
    // Keep the composited frame and trail history while the incoming clip decodes.
    if (hasPicture && (video.readyState < 2 || video.seeking) && !output.hidden) return;
    if (tick === lastTick && lastSource === video && !force) return;
    lastKey = key; lastTime = time; lastSource = video; lastTick = tick;
    const width = 480, height = Math.max(2, Math.round(width * (surface.clientHeight || 270) / (surface.clientWidth || 480)));
    if (output.width !== width || output.height !== height) {
      output.width = width; output.height = height;
      recycle();
    }
    const frame = pool.pop() || document.createElement('canvas');
    if (frame.width !== width || frame.height !== height) { frame.width = width; frame.height = height; }
    const frameContext = frame.getContext('2d', {alpha:false});
    frameContext.fillStyle = '#101114'; frameContext.fillRect(0,0,width,height);
    const source = graded.hidden ? video : graded;
    if (hasPicture && video.readyState >= 2 && !video.seeking) {
      const sw = source.videoWidth || source.width, sh = source.videoHeight || source.height;
      const scale = Math.min(width/sw,height/sh);
      if (Number.isFinite(scale) && sw && sh) frameContext.drawImage(source,(width-sw*scale)/2,(height-sh*scale)/2,sw*scale,sh*scale);
    }
    history.push(frame);
    if (history.length > 10) pool.push(history.shift());
    const lowfps = special.find(effect => effect.type === 'lowfps');
    const held = lowfps ? Math.floor((time - lowfps.start)*12)/12 + lowfps.start : time;
    const sample = history[Math.max(0, history.length-1-Math.floor((time-held)*30))] || frame;
    context.drawImage(sample,0,0);
    for (const effect of special) {
      const {type} = effect;
      if (type === 'stutter') {
        const offset = Math.max(0, Math.floor(time * stutterFps + 1e-7) - stutterStartFrame(effect.start));
        const block = Math.floor(offset / stutterBlockFrames);
        const phase = offset % stutterBlockFrames;
        let state = stutterFrames.get(effect.id);
        if (!state || state.block !== block) {
          state = {block, frames: []};
          stutterFrames.set(effect.id, state);
        }
        if (phase < stutterSliceFrames || !state.frames.some(Boolean)) {
          const index = phase % stutterSliceFrames;
          if (!state.frames[index]) {
            const repeat = document.createElement('canvas');
            repeat.width = width; repeat.height = height;
            repeat.getContext('2d').drawImage(output,0,0);
            state.frames[index] = repeat;
          }
        }
        const repeat = state.frames[phase % stutterSliceFrames] || state.frames.find(Boolean);
        if (repeat) context.drawImage(repeat,0,0);
      } else if (type === 'echo' || type === 'exposure') {
        context.globalAlpha = type === 'echo' ? .39 : .4;
        context.drawImage(history[Math.max(0,history.length-(type === 'echo' ? 6 : 10))],0,0);
        context.globalAlpha = 1;
      } else if (type === 'pixel' || type === 'warp') {
        buffer.width = type === 'pixel' ? 120 : width;
        buffer.height = type === 'pixel' ? Math.max(1,Math.round(height/4)) : height;
        staging.drawImage(output,0,0,buffer.width,buffer.height);
        if (type === 'pixel') {
          context.imageSmoothingEnabled = false;
          context.drawImage(buffer,0,0,width,height);
          context.imageSmoothingEnabled = true;
        } else {
          context.fillRect(0,0,width,height);
          for (let y=0;y<height;y+=2) {
            const inset = width * (.025 + .12 * ((y-height/2)/height)**2);
            context.drawImage(buffer,0,y,width,Math.min(2,height-y),inset,y,width-2*inset,2);
          }
        }
      } else if (type === 'chroma') {
        const pixels = context.getImageData(0,0,width,height);
        const original = new Uint8ClampedArray(pixels.data);
        for (let y=0;y<height;y++) for (let x=0;x<width;x++) {
          const destination = (y*width+x)*4;
          pixels.data[destination] = original[(y*width+Math.max(0,x-3))*4];
          pixels.data[destination+2] = original[(y*width+Math.min(width-1,x+3))*4+2];
        }
        context.putImageData(pixels,0,0);
      } else if (type === 'vhs' || type === 'grain') {
        const data = noise.createImageData(160,90);
        for (let i=0;i<data.data.length;i+=4) {
          const color = Math.random() < .5 ? 0 : 255;
          data.data[i] = data.data[i+1] = data.data[i+2] = color;
          data.data[i+3] = type === 'vhs' ? 22 : 40;
        }
        noise.putImageData(data,0,0);
        context.drawImage(noiseLayer,0,0,width,height);
        if (type === 'vhs') {
          context.fillStyle = '#0004';
          for (let y=0;y<height;y+=5) context.fillRect(0,y,width,1);
        }
      } else if (type === 'leak') {
        const leak = context.createLinearGradient(0,0,width*.24,0);
        leak.addColorStop(0,'#ffba5788'); leak.addColorStop(1,'#ff5b1800');
        context.fillStyle=leak; context.fillRect(0,0,width,height);
      } else if (type === 'neon') {
        context.lineWidth = 2;
        context.shadowBlur = 8;
        context.strokeStyle = context.shadowColor = '#ff32ea';
        context.strokeRect(width*.1,height*.14,width*.16,height*.18);
        context.strokeStyle = context.shadowColor = '#42efff';
        context.strokeRect(width*.73,height*.61,width*.16,height*.18);
        context.shadowBlur = 0;
      }
    }
    output.hidden = false;
  };
}
