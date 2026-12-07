import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile, rename } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { parseCube } from './public/cube.mjs';

export const maxLutBytes = 24 * 1024 ** 2;

const builtinPattern = /^DAEDAL_\d{2}_([a-z_]+)\.cube$/i;
const customPattern = /^[a-f0-9]{64}\.json$/;

export async function openLutLibrary(builtinDir, customDir) {
  await mkdir(customDir, { recursive: true });
  const [bundled, imported] = await Promise.all([readdir(builtinDir), readdir(customDir)]);
  const files = new Map();

  for (const name of bundled.sort()) {
    const match = builtinPattern.exec(name);
    if (!match) continue;
    const slug = match[1].toLowerCase().replaceAll('_', '-');
    const label = slug === 'teal-orange' ? 'Teal & Orange' : match[1].replaceAll('_', ' ');
    files.set('daedal-' + slug, { name: label, source: 'DAEDAL', path: join(builtinDir, name) });
  }

  for (const item of imported.filter(name => customPattern.test(name)).sort()) {
    try {
      const { name } = JSON.parse(await readFile(join(customDir, item), 'utf8'));
      const id = item.slice(0, -5);
      if (typeof name === 'string') files.set(id, { name, path: join(customDir, id + '.cube') });
    } catch (error) {
      console.warn('Could not read an imported LUT entry:', error.message);
    }
  }

  function details(id) {
    const { name, source } = files.get(id);
    return { id, name, source };
  }

  let imports = Promise.resolve();
  return {
    list: () => [...files.keys()].map(details),
    path: id => files.get(id)?.path,
    async load(id) {
      return parseCube(await readFile(files.get(id).path, 'utf8'));
    },
    add(contents, filename, parsed) {
      const id = createHash('sha256').update(contents).digest('hex');
      const addFile = imports.then(async () => {
        if (!files.has(id)) {
          const label = parsed.title || basename(filename).replace(/\.cube$/i, '');
          const name = label.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 120) || 'Imported LUT';
          const path = join(customDir, id + '.cube');
          const entryPath = join(customDir, id + '.json');
          await writeFile(path, contents);
          await writeFile(entryPath + '.tmp', JSON.stringify({ name }));
          await rename(entryPath + '.tmp', entryPath);
          files.set(id, { name, path });
        }
        return details(id);
      });
      imports = addFile.catch(() => {});
      return addFile;
    },
  };
}
