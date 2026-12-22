// Run against the existing synthetic opening fixture, without a channel or tokens.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { loadPackagedRtcRuntime, macManifest } from './src/rtc-runtime.js';
import { openingSourceIdentity, launchOpeningReader } from './src/opening-native.js';
import { readOpeningRecord } from './src/opening-reader-frame.js';

const runtime = await loadPackagedRtcRuntime({ BILI_RTC_RUNTIME: 'owned', BILI_RTC_RUNTIME_SHA256: macManifest });
const scope = { roomId: 'fixture', attempt: 1 };
const transport = runtime.acquirePublisher({ scope, duration: 1.621333, generation: 1, isCurrent: () => true });
const mediaPath = '/tmp/fixture.mp4';
const signal = AbortSignal.timeout(10000);
const input = { ...scope, signal, mediaPath, sourceIdentity: openingSourceIdentity(mediaPath), inputDir: '/tmp' };
let stop;
try {
  assert.ok(transport.playbackReceipts && transport.renewableAccess && transport.positionedOpening);
  // No provider configuration. An expired BOOTTIME deadline must veto
  // the process even when the wall-clock deadline is still in the future.
  const probe = spawn('/opt/bili-rtc/publisher', [], {
    env: { LD_LIBRARY_PATH: '/opt/bili-rtc', BILI_MAC_LEASE: '1' },
    stdio: [...Array(11).fill('ignore'), 'pipe'],
    timeout: 3000,
  });
  const exited = once(probe, 'exit');
  probe.stdio[11].write((Date.now() + 5000) + ' 1\n');
  assert.equal((await exited)[0], 72);
  console.log('Verified stale publisher exit before SDK startup');
  const reader = launchOpeningReader(
    {
      ...input,
      ownCursor: (reap) => {
        stop = reap;
      },
    },
    transport.readerExecutable,
    transport.readerLibraryDirectory,
  );
  const records = [];
  for (let i = 0; i < transport.initialRecordCount; i++) {
    reader.stdin.write('N');
    records.push(await readOpeningRecord(reader.stdout, signal));
  }
  assert.match(await transport.prepareProfile(input, records), /^[a-f0-9]{64}$/);
  console.log(
    'Verified native reader',
    process.arch,
    records.map((r) => r.kind).join(''),
    transport.publisherVideo.width,
  );
} finally {
  await stop?.();
  await transport.closeProfile();
  await runtime.close();
}
