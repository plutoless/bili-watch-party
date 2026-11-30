import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { setImmediate as turn } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const root = process.env.BWP_CANONICAL_PARENT
  ? pathToFileURL(resolve(process.env.BWP_CANONICAL_PARENT) + '/')
  : new URL('../', import.meta.url);
const { checkFirstPlayback } = await import(new URL('test/playback-browser.js', root));
const runner = await readFile(new URL('test/live-browser.js', root), 'utf8');

// Run the canonical approval block without importing the runner, which launches browsers.
const start = runner.indexOf('  const approvedAt = performance.now();');
const end = runner.indexOf('  if (synthetic && automatic) {', start);
assert.ok(start >= 0 && end > start);
const approve = new Function('fixture', `
  const { assert, hostPage, visitorPage, strangerPage, automatic, watchStatus, checkFirstPlayback,
    synthetic, importGate, approveLabel, requestCode, submittedAt, invitationAt, pendingAt,
    sharedAt, observations, hostProfile, visitorProfile, console, storage, retryPublicUpload } = fixture;
  return (async () => {
    ${runner.slice(start, end)}
  })();
`);

function fixedClock(deliverWatchdog) {
  const origin = 500_000;
  const jobs = new Set();
  let elapsed = 0;
  function scheduleAt(at, run) {
    const job = { at, run };
    jobs.add(job);
    return job;
  }
  return {
    origin,
    now: () => origin + elapsed,
    schedule: (run, ms) => deliverWatchdog ? scheduleAt(elapsed + ms, run) : undefined,
    cancel: job => jobs.delete(job),
    at: ms => ms > elapsed ? new Promise(resolve => scheduleAt(ms, resolve)) : Promise.resolve(),
    async finish(promise) {
      let result;
      promise.then(() => { result = {}; }, error => { result = { error }; });
      for (let i = 0; i < 100; i++) {
        await turn();
        const next = [...jobs].sort((a, b) => a.at - b.at)[0];
        if (!next) {
          assert.ok(result, 'The approval check must settle');
          return result;
        }
        // Also run late completions so they cannot silently open the sampling window.
        jobs.delete(next);
        elapsed = next.at;
        next.run();
      }
      assert.fail('Fixed-clock operations did not settle');
    },
  };
}

async function run(t, { host, visitor, synthetic = false, automatic = true, approveAt = 0,
  associationAt = 0, deliverWatchdog = true, helperEntryAt, contestedFailure = false } = {}) {
  const clock = fixedClock(deliverWatchdog);
  const operations = [];
  const logs = [];
  const events = [];
  const visitorEvaluation = Promise.withResolvers();
  const fixtureAssert = Object.assign(Object.create(assert), {
    equal(actual, expected, ...details) {
      try {
        return assert.equal(actual, expected, ...details);
      } catch (error) {
        if (contestedFailure && expected === '视频已就绪') {
          events.push('host Ready assertion thrown');
          queueMicrotask(() => {
            events.push('visitor evaluation rejected');
            visitorEvaluation.reject(new Error('secondary evaluate failure'));
          });
        }
        throw error;
      }
    },
  });
  t.mock.method(globalThis.performance, 'now', clock.now);
  t.mock.method(console, 'log', message => logs.push(message));
  function operation(role, name, at, timeout) {
    operations.push({ role, name, at: clock.now() - clock.origin, timeout });
    return clock.at(at);
  }
  function page(role, timing) {
    const read = name => (options = {}) => operation(role, name, timing[name] ?? 0, options.timeout);
    const text = {
      '#status': timing.readyText ?? '视频已就绪', '#room-error': timing.roomError ?? '',
      '#source-detail': 'BV1TDyazeEuY', '#title': '公开视频',
    };
    return {
      getByRole(_, { name }) {
        if (name === '允许播放') {
          return {
            tap: read('permission-tap'),
            waitFor: timing.prompt === undefined ? () => new Promise(() => {}) : read('prompt'),
          };
        }
        return {
          tap: name === '准备好了' || name === '播放' ? read(name)
            : ({ timeout } = {}) => operation(role, 'approval', approveAt, timeout),
        };
      },
      getByText(text, { exact }) {
        assert.equal(text, '正在同步播放');
        assert.equal(exact, true);
        return { waitFor: read('status') };
      },
      locator(selector) {
        if (selector.includes('[data-status="waiting"]')) {
          return { waitFor: read('associated'), getAttribute: () => synthetic ? 'waiting' : 'ready' };
        }
        if (selector.includes('[data-status="ready"]')) return { waitFor: read('ready') };
        if (selector === 'video') return { async evaluate(_, options) {
          if (!options) return {};
          assert.equal(options.sampleMs, 100);
          assert.equal(options.stabilityMs, 10000);
          operations.push({ role, name: 'sample', at: clock.now() - clock.origin,
            start: options.localStart - clock.origin });
          return { samples: Array.from({ length: 103 }, (_, i) => ({
            time: options.localStart - 100 + i * 100, position: i / 10, paused: false, seeking: false,
          })) };
        } };
        const textContent = async (options = {}) => {
          await read('read ' + selector)(options);
          return text[selector];
        };
        return { textContent, async evaluate(fn, _, options) {
          const value = await textContent(options);
          globalThis.document = { querySelector: errorSelector => {
            operations.push({ role, name: 'read ' + errorSelector, at: clock.now() - clock.origin });
            return errorSelector in text ? { textContent: text[errorSelector] } : null;
          } };
          try { return fn({ textContent: value }); }
          finally { delete globalThis.document; }
        } };
      },
      evaluate(fn) {
        if (/scrollWidth/.test(String(fn))) {
          operations.push({ role, name: 'viewport', at: clock.now() - clock.origin });
          if (contestedFailure && role === 'visitor') return visitorEvaluation.promise;
          return true;
        }
        return /reusedApprovalGesture/.test(String(fn)) ? true : clock.now();
      },
      async waitForFunction(predicate, target, { timeout }) {
        assert.equal(target, 0.25);
        function advancesAt(currentTime) {
          globalThis.document = { querySelector: () => ({
            currentTime, paused: false, seeking: false, videoWidth: 852, muted: false,
          }) };
          try { return predicate(target); }
          finally { delete globalThis.document; }
        }
        assert.equal(advancesAt(0.25), false);
        await operation(role, 'advance', timing.advance, timeout);
        assert.equal(advancesAt(0.251), true);
      },
    };
  }
  const hostPage = page('host', host);
  const visitorPage = page('visitor', visitor);
  function checker(hostPage, visitorPage, approvedAt, automatic, options = {}) {
    return checkFirstPlayback(hostPage, visitorPage, approvedAt, automatic, {
      ...options, now: clock.now, schedule: clock.schedule, cancel: clock.cancel,
    });
  }
  const promise = helperEntryAt !== undefined
    ? clock.at(helperEntryAt).then(() => checker(hostPage, visitorPage, clock.origin, automatic))
    : approve({
      assert: fixtureAssert, hostPage, visitorPage, strangerPage: {}, automatic, synthetic, checkFirstPlayback: checker,
      watchStatus: (_, state) => ({ waitFor: ({ timeout } = {}) => {
        assert.equal(state, 'full');
        return operation('stranger', 'associated', associationAt, timeout);
      } }),
      importGate: { resolve() { operations.push({ name: 'import-released', at: clock.now() - clock.origin }); } },
      hostProfile: 'host', visitorProfile: 'visitor', approveLabel: '批准并一起看', requestCode: '000000', observations: new Map(),
      submittedAt: clock.origin, invitationAt: clock.origin, pendingAt: clock.origin, sharedAt: clock.origin,
      console: { log: message => logs.push(message), error: message => logs.push(message) },
    });
  const result = await clock.finish(promise);
  return { ...result, operations, logs, events, samples: operations.filter(({ name }) => name === 'sample') };
}

function timing(ready, advance, status) {
  return { ready, advance, status };
}

function sampledAt(result, at) {
  assert.ifError(result.error);
  assert.equal(result.samples.length, 2);
  for (const sample of result.samples) {
    assert.equal(sample.at, at);
    assert.equal(sample.start, at + 1500);
  }
  assert.ok(result.logs.some(message => message.startsWith('Stable playback: 100/100 below 0.5 s')));
}

function deadline(result, phase) {
  const reason = result.error?.message ?? 'no error';
  assert.equal(result.samples.length, 0, 'Expired approval entered stability sampling: ' + JSON.stringify(result.samples));
  assert.match(reason, /approval.*30,?000 ms/i);
  assert.match(reason, phase);
}

test('a helper entered 501 ms after approval rejects a 30.500 s start', async t => {
  const side = timing(501, 30431, 30500);
  const result = await run(t, { host: side, visitor: side, helperEntryAt: 501 });
  deadline(result, /permission/);
  assert.equal(result.operations.find(({ name }) => name === 'status').timeout, 29499);
});

test('the normal approval starts sampling only after both sides advance and synchronize', async t => {
  const result = await run(t, { host: timing(501, 540, 600), visitor: timing(550, 700, 800) });
  sampledAt(result, 800);
  assert.ok(result.operations.every(({ name }) => name !== 'read #room-error'));
});

test('the first manual room still uses both readiness taps and the host play tap', async t => {
  const result = await run(t, { automatic: false, host: timing(501, 540, 600), visitor: timing(550, 700, 800) });
  sampledAt(result, 800);
  assert.deepEqual(result.operations.filter(({ name }) => name === '准备好了' || name === '播放')
    .map(({ role, name }) => [role, name]), [['host', '准备好了'], ['visitor', '准备好了'], ['host', '播放']]);
});

test('approval during import can still qualify at 29.999 s', async t => {
  const result = await run(t, {
    synthetic: true, host: timing(28000, 29700, 29950), visitor: timing(29000, 29800, 29999),
  });
  sampledAt(result, 29999);
  assert.ok(result.operations.some(({ name, at }) => name === 'import-released' && at === 0));
  assert.deepEqual(result.operations.filter(({ name }) => name === 'ready').map(({ timeout }) => timeout), [30000, 30000]);
});

test('exactly 30.000 s is too late even when the watchdog has not fired', async t => {
  const result = await run(t, {
    deliverWatchdog: false, host: timing(501, 29900, 29999), visitor: timing(501, 29900, 30000),
  });
  deadline(result, /permission.*visitor/);
});

for (const [label, options, phase] of [
  ['approval click', { approveAt: 30001 }, /approval.*host/],
  ['association', { associationAt: 30001 }, /association.*stranger/],
  ['media Ready', { synthetic: true, visitor: timing(30001, 30100, 30200) }, /media Ready.*visitor/],
  ['permission tap', { host: { ...timing(501, 30002, 30003), prompt: 29900, 'permission-tap': 30001 } }, /permission.*host/],
  ...['host', 'visitor'].flatMap(role => [
    [role + ' advancement', { [role]: { ...timing(501, 30001, 30001), prompt: 29000, 'permission-tap': 29010 } },
      new RegExp('advance.*' + role)],
    [role + ' synchronization', { [role]: { ...timing(501, 29800, 30001), prompt: 29000, 'permission-tap': 29010 } },
      new RegExp('synchronization.*' + role)],
  ]),
]) {
  test('a late ' + label + ' return cannot enter stability even if the watchdog is delayed', async t => {
    const result = await run(t, {
      host: timing(501, 28900, 29000), visitor: timing(501, 28900, 29000), deliverWatchdog: false, ...options,
    });
    deadline(result, phase);
    if (label.endsWith('advancement') || label.endsWith('synchronization')) {
      assert.deepEqual(result.operations.filter(({ name }) => name === 'advance').map(({ role }) => role).sort(),
        ['host', 'visitor']);
    }
  });
}

test('advancement uses the shorter of its own 10 s timeout and the shared remaining time', async t => {
  const result = await run(t, {
    host: timing(501, 1000, 1200),
    visitor: { ...timing(501, 29800, 29999), prompt: 29000, 'permission-tap': 29010 },
  });
  sampledAt(result, 29999);
  assert.deepEqual(result.operations.filter(({ name }) => name === 'advance').map(({ timeout }) => timeout), [10000, 990]);
});

test('the first Ready assertion survives a later rejection from the other page', async t => {
  const result = await run(t, {
    contestedFailure: true,
    host: { ...timing(0, 30, 40), readyText: '视频失败', roomError: 'synthetic import error',
      'read #status': 10, 'read #room-error': 10 },
    visitor: timing(0, 30, 40),
  });
  assert.deepEqual(result.events, ['host Ready assertion thrown', 'visitor evaluation rejected']);
  assert.ok(result.operations.some(({ role, name, at }) => role === 'visitor' && name === 'viewport' && at === 0));
  assert.match(result.error?.message, /media Ready \(host\).*Expected video to be ready.*synthetic import error/);
  assert.equal(result.error?.cause?.actual, '视频失败');
  assert.ok(result.operations.every(({ at }) => at <= 10));
  assert.equal(result.samples.length, 0);
});

test('a diagnostic read already in flight cannot start another read after the other page fails', async t => {
  const result = await run(t, {
    host: { ...timing(0, 30, 40), readyText: '视频失败', 'read #status': 10 },
    visitor: { ...timing(0, 30, 40), 'read #source-detail': 30 },
  });
  assert.ok(result.operations.some(({ role, name, at }) =>
    role === 'visitor' && name === 'read #source-detail' && at === 0));
  assert.ok(result.operations.every(({ role, name }) =>
    role !== 'visitor' || (name !== 'read #title' && name !== 'viewport')));
  assert.match(result.error?.message, /media Ready \(host\).*Expected video to be ready/);
  assert.equal(result.samples.length, 0);
});
