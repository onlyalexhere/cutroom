const defaultRange = [[0, 0, 0], [1, 1, 1]];

function triplet(parts, line) {
  const values = parts.map(Number);
  if (values.length !== 3 || values.some(value => !Number.isFinite(value))) {
    throw new Error('Expected three numbers on line ' + line + '.');
  }
  return values;
}

function range(parts, line) {
  const [min, max] = parts.map(Number);
  if (parts.length !== 2 || !Number.isFinite(min) || !Number.isFinite(max) || max <= min) {
    throw new Error('Invalid input range on line ' + line + '.');
  }
  return [Array(3).fill(min), Array(3).fill(max)];
}

function lutTable(size, channels, inputRange) {
  const [min, max] = inputRange;
  if (min.some((value, channel) => max[channel] <= value)) {
    throw new Error('The LUT input range must increase on every channel.');
  }
  return {
    size, min, scale: max.map((value, channel) => (size - 1) / (value - min[channel])),
    data: new Float32Array(3 * size ** channels),
  };
}

export function parseCube(source) {
  let title = '';
  let size1D = 0;
  let size3D = 0;
  let range1D;
  let range3D;
  const domain = [...defaultRange];
  let shaper = null;
  let cube = null;
  let started = false;
  let offset = 0;
  let lineNumber = 0;
  const lines = source.replace(/^\uFEFF/, '').split(/\r\n|\n|\r/);

  for (const raw of lines) {
    lineNumber++;
    const line = raw.split('#', 1)[0].trim();
    if (!line) continue;
    const [keyword, ...parts] = line.split(/\s+/);
    if (!started) {
      switch (keyword) {
        case 'TITLE':
          title = line.slice(5).trim().replace(/^"(.*)"$/, '$1').slice(0, 120);
          continue;
        case 'LUT_1D_SIZE':
        case 'LUT_3D_SIZE': {
          const size = Number(parts[0]);
          const oneDimensional = keyword === 'LUT_1D_SIZE';
          const maximum = oneDimensional ? 65536 : 65;
          if (parts.length !== 1 || !Number.isInteger(size) || size < 2 || size > maximum) {
            throw new Error((oneDimensional ? '1D' : '3D') + ' LUT size must be between 2 and ' + maximum + '.');
          }
          if (oneDimensional) size1D = size;
          else size3D = size;
          continue;
        }
        case 'DOMAIN_MIN':
        case 'DOMAIN_MAX':
          domain[keyword === 'DOMAIN_MIN' ? 0 : 1] = triplet(parts, lineNumber);
          continue;
        case 'LUT_1D_INPUT_RANGE':
          range1D = range(parts, lineNumber);
          continue;
        case 'LUT_3D_INPUT_RANGE':
          range3D = range(parts, lineNumber);
          continue;
      }
      if (!size1D && !size3D) throw new Error('This file has no CUBE size header.');
      shaper = size1D ? lutTable(size1D, 1, range1D || domain) : null;
      cube = size3D ? lutTable(size3D, 3, range3D || (shaper ? defaultRange : domain)) : null;
      started = true;
    }

    const shaperLength = shaper?.data.length || 0;
    const table = offset < shaperLength ? shaper : cube;
    const start = table === shaper ? offset : offset - shaperLength;
    if (!table || start >= table.data.length) throw new Error('The file has more rows than the LUT size specifies.');
    table.data.set(triplet([keyword, ...parts], lineNumber), start);
    offset += 3;
  }

  const expected = (shaper?.data.length || 0) + (cube?.data.length || 0);
  if (!started || offset !== expected) throw new Error('The file is missing LUT color rows.');
  return { title, shaper, cube };
}

function coordinate(table, value, channel) {
  return Math.min(table.size - 1, Math.max(0, (value - table.min[channel]) * table.scale[channel]));
}

function sampleShaper(table, value, channel) {
  const position = coordinate(table, value, channel);
  const lower = Math.min(position | 0, table.size - 2);
  const first = lower * 3 + channel;
  const blend = position - lower;
  return table.data[first] * (1 - blend) + table.data[first + 3] * blend;
}

export function sampleCube({ shaper, cube }, red, green, blue, output) {
  if (shaper) {
    red = sampleShaper(shaper, red, 0);
    green = sampleShaper(shaper, green, 1);
    blue = sampleShaper(shaper, blue, 2);
  }
  if (!cube) {
    output[0] = red;
    output[1] = green;
    output[2] = blue;
    return;
  }

  const { size, data } = cube;
  const r = coordinate(cube, red, 0);
  const g = coordinate(cube, green, 1);
  const b = coordinate(cube, blue, 2);
  const ri = Math.min(r | 0, size - 2);
  const gi = Math.min(g | 0, size - 2);
  const bi = Math.min(b | 0, size - 2);
  const fR = r - ri;
  const fG = g - gi;
  const fB = b - bi;
  const row = size * 3;
  const plane = size * row;
  const origin = bi * plane + gi * row + ri * 3;
  const w000 = (1 - fR) * (1 - fG) * (1 - fB);
  const w100 = fR * (1 - fG) * (1 - fB);
  const w010 = (1 - fR) * fG * (1 - fB);
  const w110 = fR * fG * (1 - fB);
  const w001 = (1 - fR) * (1 - fG) * fB;
  const w101 = fR * (1 - fG) * fB;
  const w011 = (1 - fR) * fG * fB;
  const w111 = fR * fG * fB;
  for (let channel = 0; channel < 3; channel++) {
    const start = origin + channel;
    output[channel] = data[start] * w000 + data[start + 3] * w100
      + data[start + row] * w010 + data[start + row + 3] * w110
      + data[start + plane] * w001 + data[start + plane + 3] * w101
      + data[start + plane + row] * w011 + data[start + plane + row + 3] * w111;
  }
}
