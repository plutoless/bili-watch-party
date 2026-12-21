// Check the trace itself before using a remote host. Preserve the first failure.
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';

const rows = readFileSync(process.argv[2], 'utf8').split('\n')
  .filter(line => line.startsWith('TRACE193 '))
  .map(line => JSON.parse(line.slice(9)));
const events = kind => rows.filter(row => row.kind === kind);
const [run] = events('run');
assert.ok(events('run').length === 1 && run && run.complete, 'missing or incomplete trace');
assert.ok(run.epochSpan >= 0 && run.origin < run.end && run.arm === 'E');
assert.equal(run.injected, process.argv.includes('--stall'));
const threads = events('thread');
for (const kind of ['audio', 'video']) {
  const calls = events(kind);
  assert.equal(calls.length, run[kind]);
  assert.ok(calls.length > 0);
  for (const r of calls) {
    assert.ok(r.decoded > 0 && r.decoded <= r.queued && r.queued <= r.ready && r.ready <= r.waitStart && r.waitStart <= r.wake && r.wake <= r.dispatch);
    assert.ok(r.dispatch <= r.begin && r.begin <= r.nativeEnter && r.nativeEnter <= r.nativeExit);
    assert.ok(r.nativeExit <= r.end && r.end <= r.finish && r.tid > 0 && r.nativeCPU >= 0);
    assert.equal(r.code, kind === 'audio' ? 0 : 1);
    assert.ok(r.begin >= run.origin - run.epochSpan && r.finish <= run.end);
    if (kind === 'video') assert.ok(r.pcmProgress >= r.pts);
  }
  const slow = calls.filter(r => r.nativeExit - r.nativeEnter > 50000);
  const snapshots = threads.filter(t => t.role === kind && t.state !== '?');
  const windows = slow.map(r => snapshots.filter(t =>
    t.tid === r.tid && t.at >= r.nativeEnter && t.until <= r.nativeExit));
  const covered = windows.filter(window => window.length);
  const observed = condition => windows.filter(window => window.some(condition)).length;
  console.log(kind, {
    peakLatenessUS: Math.max(...calls.map(r => r.begin - run.origin - r.pts)),
    maxNativeUS: Math.max(...calls.map(r => r.nativeExit - r.nativeEnter)),
    futexObserved: observed(t => t.wait.includes('futex')),
    runnableOrRunningObserved: observed(t => t.state === 'R'),
    missingWaitChannel: observed(t => t.state === 'S' && t.wait === '?'),
  });
  console.log(kind, 'sampled slow native calls', covered.length, '/', slow.length,
    'available run queue deltas', calls.filter(r => r.runnableWait >= 0).length);
  if (covered.length < slow.length) {
    console.warn('Unknown wait state for unsampled intervals.');
  }
}
const probes = events('audio').filter(r => r.queue >= 0);
assert.ok(probes.some(r => r.sent > 0));
console.log('PCM queue in ms', {peak: Math.max(...probes.map(r => r.queue)) * 10,
  lastSample: probes.at(-1).queue * 10, droppedBlocks: probes.at(-1).dropped});
assert.ok(threads.some(r => r.tid > 0 && r.state !== '?' && r.at > 0));
if (!threads.some(r => r.wait !== '?')) console.warn('Kernel wait channels unavailable.');
assert.ok(events('wake').length > 0 && events('system').length > 0);
assert.equal(run.threads, events('thread').length);
assert.equal(run.wakes, events('wake').length);
assert.equal(run.system, events('system').length);
assert.ok(events('wake')[0].at < run.end && events('wake').at(-1).at > run.origin);
assert.ok(events('wake').every(r => r.at >= r.due));
if (process.argv.includes('--50s')) {
  assert.ok(run.end - run.origin + run.epochSpan >= 50_000_000 && run.end - run.origin < 80_000_000 && run.audio > 4000 && run.video > 800);
}
if (process.argv.includes('--stall')) {
  const block = events('audio').find(r => r.pts === 2000000);
  assert.ok(block.begin - block.dispatch > 2000000, 'expected pre-call hold');
  assert.ok(block.nativeExit - block.nativeEnter < 1000000, 'hold misattributed to SDK');
}
console.log('trace checked', run);
