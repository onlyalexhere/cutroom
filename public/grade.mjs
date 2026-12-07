import { sampleCube } from './cube.mjs';

export const gradeControls = {
  light: [
    { key: 'exposure', label: 'Exposure', min: -3, max: 3, step: 0.1, unit: ' EV' },
    { key: 'contrast', label: 'Contrast', min: -100, max: 100, step: 1 },
    { key: 'highlights', label: 'Highlights', min: -100, max: 100, step: 1 },
    { key: 'shadows', label: 'Shadows', min: -100, max: 100, step: 1 },
    { key: 'whites', label: 'Whites', min: -100, max: 100, step: 1 },
    { key: 'blacks', label: 'Blacks', min: -100, max: 100, step: 1 },
  ],
  color: [
    { key: 'temperature', label: 'Temperature', min: -100, max: 100, step: 1 },
    { key: 'tint', label: 'Tint', min: -100, max: 100, step: 1 },
    { key: 'vibrance', label: 'Vibrance', min: -100, max: 100, step: 1 },
    { key: 'saturation', label: 'Saturation', min: -100, max: 100, step: 1 },
  ],
};

const controls = Object.values(gradeControls).flat();
const limit = (value, min, max) => Math.min(max, Math.max(min, value));
const clamp = value => limit(value, 0, 1);
const luminance = (red, green, blue) => 0.2126 * red + 0.7152 * green + 0.0722 * blue;

export function normalizeGrade(values) {
  if (!values || typeof values !== 'object') return null;
  const grade = {};
  for (const { key, min, max, step } of controls) {
    const value = values[key];
    if (!Number.isFinite(value)) continue;
    const clipped = limit(value, min, max);
    const rounded = step === 1 ? Math.round(clipped) : Math.round(clipped * 10) / 10;
    if (rounded !== 0) grade[key] = rounded;
  }
  if (typeof values.lut?.id === 'string' && /^[a-z0-9-]{1,80}$/.test(values.lut.id)) {
    const amount = Number.isFinite(values.lut.amount) ? Math.round(limit(values.lut.amount, 0, 100)) : 100;
    grade.lut = { id: values.lut.id, amount };
  }
  return Object.keys(grade).length ? grade : null;
}

function expose(value, gain) {
  const linear = value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  const adjusted = linear * gain;
  return adjusted <= 0.0031308 ? 12.92 * adjusted : 1.055 * adjusted ** (1 / 2.4) - 0.055;
}

export function hasGradeEffect(grade) {
  return Boolean(grade && (grade.lut?.amount || Object.keys(grade).some(key => key !== 'lut')));
}

export function makeGradeLut(values, imported) {
  const mix = imported ? (values?.lut?.amount || 0) / 100 : 0;
  const size = Math.max(33, mix ? imported.cube?.size || 0 : 0);
  const transformed = [0, 0, 0];
  const {
    exposure = 0, contrast = 0, highlights = 0, shadows = 0, whites = 0, blacks = 0,
    temperature = 0, tint = 0, vibrance = 0, saturation = 0,
  } = values || {};
  const gain = 2 ** exposure;
  const contrastAmount = 1 + contrast / 145;
  const shadowAmount = shadows * 0.0068;
  const highlightAmount = highlights * 0.0068;
  const whiteAmount = whites * 0.002;
  const blackAmount = blacks * 0.0015;
  const redGain = 2 ** (temperature * 0.004 + tint * 0.0018);
  const greenGain = 2 ** (-tint * 0.0034);
  const blueGain = 2 ** (-temperature * 0.005 + tint * 0.0018);
  const saturationAmount = 1 + saturation * 0.01;
  const vibranceAmount = vibrance * 0.012;
  const samples = Array.from({ length: size }, (_, index) => expose(index / (size - 1), gain));
  const lut = new Uint8Array(size ** 3 * 3);
  let offset = 0;

  // Both CUBE files and WebGL's 3D textures store red as the fastest-moving input.
  for (const blue of samples) {
    for (const green of samples) {
      for (const red of samples) {
        const luma = luminance(red, green, blue);
        const tone = clamp(luma);
        const inverse = 1 - tone;
        const toneDelta = (luma - 0.45) * (contrastAmount - 1)
          + shadowAmount * tone * inverse ** 3
          + highlightAmount * inverse * tone ** 3
          + whiteAmount * tone ** 4
          + blackAmount * inverse ** 4;
        const warmRed = (red + toneDelta) * redGain;
        const warmGreen = (green + toneDelta) * greenGain;
        const warmBlue = (blue + toneDelta) * blueGain;
        const gray = luminance(warmRed, warmGreen, warmBlue);
        const chroma = Math.max(warmRed, warmGreen, warmBlue) - Math.min(warmRed, warmGreen, warmBlue);
        const color = saturationAmount * (1 + vibranceAmount * (1 - clamp(chroma)));
        let gradedRed = clamp(gray + (warmRed - gray) * color);
        let gradedGreen = clamp(gray + (warmGreen - gray) * color);
        let gradedBlue = clamp(gray + (warmBlue - gray) * color);
        if (mix) {
          sampleCube(imported, gradedRed, gradedGreen, gradedBlue, transformed);
          gradedRed += mix * (transformed[0] - gradedRed);
          gradedGreen += mix * (transformed[1] - gradedGreen);
          gradedBlue += mix * (transformed[2] - gradedBlue);
        }
        lut[offset++] = Math.round(255 * clamp(gradedRed));
        lut[offset++] = Math.round(255 * clamp(gradedGreen));
        lut[offset++] = Math.round(255 * clamp(gradedBlue));
      }
    }
  }
  return { size, data: lut };
}
