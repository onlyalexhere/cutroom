export const captionFonts = ['Arial', 'Arial Black', 'Impact', 'Trebuchet MS', 'Verdana', 'Courier New', 'Georgia', 'Times New Roman',
  'Arial Rounded MT Bold', 'Comic Sans MS', 'Chalkboard', 'Chalkduster', 'Brush Script MT',
  'Futura', 'Gill Sans', 'American Typewriter', 'Rockwell', 'Copperplate',
  'Baskerville', 'Didot', 'Bodoni 72', 'Papyrus', 'Andale Mono',
];
export const captionEntries = { none:'Instant', fade:'Fade in', rise:'Rise', pop:'Pop', type:'Type on' };
export const captionExits = { none:'Cut', fade:'Fade out', sink:'Sink', shrink:'Shrink' };
export const captionLooks = { clean:'Clean', glow:'Glow', neon:'Neon', retro:'Retro sci-fi', outline:'Outline', balloon:'Balloon letters', electric:'Electric snake', chrome:'Chrome', comic:'Comic sticker', shadow:'Deep shadow' };
export const captionDefaults = {font:'Arial', size:7, color:'#ffffff', accent:'#58efff', bold:true, italic:false, look:'clean', enter:'none', exit:'none', stagger:0};
export const maxCaptions = 250;
export const maxCaptionSize = 40;
const segmenter = new Intl.Segmenter(undefined, {granularity:'grapheme'});
export const characters = text => Array.from(segmenter.segment(text), part => part.segment);

export function captionAppearance(style, index, length, elapsed, duration) {
  const span = Math.min(.3, duration * .4);
  const delay = Math.min(duration * .45, index * style.stagger);
  const endDelay = Math.min(duration * .3, Math.max(0,length - index - 1) * style.stagger);
  const unit = value => Math.max(0, Math.min(1,value));
  const enter = unit((elapsed - delay) / span);
  const exit = unit((duration - elapsed - endDelay) / span);
  const ease = 1 - (1 - enter) ** 3;
  let opacity = 1, offset = 0, scale = 1;
  if (style.enter === 'type') opacity *= elapsed >= (style.stagger ? delay : Math.min(duration * .45,index * .035)) ? 1 : 0;
  if (style.enter === 'fade' || style.enter === 'rise' || style.enter === 'pop') opacity *= enter;
  if (style.enter === 'rise') offset += (1 - ease) * .65;
  if (style.enter === 'pop') scale *= .6 + .4 * ease + .16 * Math.sin(Math.PI * enter);
  if (style.exit !== 'none') opacity *= exit;
  if (style.exit === 'sink') offset += (1 - exit) * .65;
  if (style.exit === 'shrink') scale *= .55 + .45 * exit;
  return {opacity, offset, scale};
}

export function captionStyleAt(caption, index) {
  return {...captionDefaults, ...caption.style, ...caption.characters?.[index]};
}


export function electricPath(box, time) {
  const {left, top, right, bottom} = box;
  const height = bottom - top, width = right - left;
  const cx = (left + right) / 2, cy = (top + bottom) / 2;
  const phase = time * 7;
  return Array.from({length: 33}, (_, index) => {
    const t = index / 32;
    const angle = phase - t * Math.PI * 1.62;
    const uneven = Math.sin(t * 51 - time * 17) * .10 + Math.cos(t * 101 + time * 23) * .045;
    return [
      cx + Math.cos(angle) * (width * .52 + height * .19) + height * uneven * Math.cos(angle),
      cy + Math.sin(angle) * height * (.58 + uneven),
    ];
  });
}
