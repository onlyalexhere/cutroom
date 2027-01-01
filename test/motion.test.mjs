import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { motionFilter, motionPresets, needsNext } from '../public/motion.mjs';

test('rejects unknown filters and invalid strength', () => {
  assert.throws(() => motionFilter('invalid', 1, 90, 160, .5));
  assert.throws(() => motionFilter('rush', 1, 90, 160, NaN));
});

for (const type of Object.keys(motionPresets)) {
  test(type + ' preserves the frame count and produces motion', () => {
    const args = ['-v','error','-f','lavfi','-i','testsrc2=s=90x160:r=25:d=1'];
    if (needsNext(type)) args.push('-f','lavfi','-i','color=c=blue:s=160x90:r=25:d=0.04');
    const result = spawnSync('ffmpeg', [...args, '-filter_complex',motionFilter(type,1,90,160,.7),
      '-map','[out]','-f','framemd5','-'], {encoding:'utf8'});
    assert.equal(result.status, 0, result.stderr || result.error?.message);
    const hashes = result.stdout.split('\n').filter(row => row.startsWith('0,')).map(row => row.split(',').at(-1));
    assert.equal(hashes.length, 30);
    assert.ok(new Set(hashes).size > 10);
  });
}
