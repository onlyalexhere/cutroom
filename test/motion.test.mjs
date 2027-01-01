import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { motionFilter, motionPresets, needsNext, transitionRegions, restoreMotionSource } from '../public/motion.mjs';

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

test('legacy split shutter appears at the tail and removal retains trims and grade', () => {
  const clip = {id:'shot', position:14.466667, finish:15.533334, start:.32, end:1.386667,
    grade:{blacks:-9}, motionOriginal:{assetId:'clean', start:.32, end:1.386667}};
  const [region] = transitionRegions([clip], () => 'Split shutter');
  assert.equal(region.start.toFixed(2), '15.23');
  assert.equal(region.end, clip.finish);
  clip.end -= .1;
  restoreMotionSource(clip);
  assert.equal(clip.assetId, 'clean');
  assert.equal(clip.end, 1.386667 - .1);
  assert.deepEqual(clip.grade, {blacks:-9});
  assert.deepEqual(transitionRegions([clip], () => 'Split shutter'), []);
});

test('paired burns share one block, trimmed away shutters leave no marker', () => {
  const a = {id:'a', motionPair:'b', position:0, finish:1, start:0, end:1,
    motionOriginal:{assetId:'src', start:2, end:3}};
  const b = {...a, id:'b', motionPair:'a', position:1, finish:2};
  const regions = transitionRegions([a,b], () => 'Film burn');
  assert.deepEqual(regions.map(r => [r.start,r.end]), [[.78,1.22]]);
  delete a.motionPair;
  a.motionRange = {start:0,end:1};
  a.finish = a.end = .5;
  assert.deepEqual(transitionRegions([a], () => 'Split shutter'), []);
  restoreMotionSource(a);
  assert.deepEqual([a.start,a.end], [2,2.5]);
});
