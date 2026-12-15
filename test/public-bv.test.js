import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { mediaCases, syntheticImport } from './public-bv-fixtures.mjs';

for (const row of mediaCases) {
  test('public DASH import prepares ' + row.join(' '), async t => {
    const dir = await mkdtemp(join(tmpdir(), 'bv-format-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    await syntheticImport(dir, row)();
  });
}
