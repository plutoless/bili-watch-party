import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('web stage dispatch cannot select any other release job', () => {
  const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
  const stageJob = workflow.split('\n  stage_successor_web:\n')[1].split('\n  successor_writer:\n')[0];
  assert.match(stageJob, /^          VERCEL_TOKEN: \$\{\{ secrets\.VERCEL_TOKEN \}\}$/m);
  const conditions = [...workflow.matchAll(/^  (\w+):\n(?:    (?:#.*|needs: verify)\n)*    if: (?:>-\n([\s\S]*?)\n    runs-on:|\$\{\{ (.*) \}\})/gm)];
  assert.deepEqual(conditions.map(match => match[1]), ['verify', 'deploy', 'pull_preflight', 'compare_successor', 'stage_successor_web', 'successor_writer', 'cache_successor']);
  const github = { event_name: 'workflow_dispatch', sha: 'a'.repeat(40), ref: 'refs/heads/main',
    repository: 'plutoless/bili-watch-party', actor: 'plutoless', triggering_actor: 'plutoless', run_attempt: 1,
    event: { pull_request: { merged: true, base: { ref: 'main' } } } };
  function selected(inputs, changes = {}) {
    return conditions.filter(([, , folded, inline]) =>
      Function('github', 'inputs', 'needs', 'vars', 'return (' + (folded || inline) + ')')(
        { ...github, ...changes }, inputs, { verify: { result: 'success', outputs: {} } },
        { BILI_RTC_RELEASE_APPROVAL_SHA256: '' })).map(match => match[1]);
  }
  assert.deepEqual(selected({ cache_successor: github.sha }), ['cache_successor']);
  assert.deepEqual(selected({ cache_successor: github.sha, reuse_ghcr_publish_token: true }), ['cache_successor']);
  for (const input of ['stage_successor_web','inspect_successor','pull_preflight','successor_writer'])
    assert.deepEqual(selected({ cache_successor: github.sha, [input]: true }), []);
  assert.deepEqual(selected({ cache_successor: github.sha }, {run_attempt: 2}), []);
  assert.deepEqual(selected({ cache_successor: 'wrong' }), []);
  for (const mode of ['cutover', 'direct-cutover']) {
    const writer = { successor_writer: mode };
    assert.deepEqual(selected(writer), ['successor_writer']);
    for (const conflict of ['stage_successor_web', 'inspect_successor', 'reuse_ghcr_publish_token', 'pull_preflight',
      'pull_cache_observation', 'cached_loader_preflight', 'cached_loader_first_start_diagnostic']) {
      assert.deepEqual(selected({ ...writer, [conflict]: github.sha }),
        mode === "direct-cutover" && conflict === "reuse_ghcr_publish_token" ? ["successor_writer"] : []);
    }
    for (const changed of [{ run_attempt: 2 }, { actor: 'other' }, { event_name: 'pull_request_target' }])
      assert.deepEqual(selected(writer, changed), []);
  }
  for (const mode of ['other', 'recover', 'direct-recover']) assert.deepEqual(selected({ successor_writer: mode }), []);
  const stage = { stage_successor_web: github.sha };
  assert.deepEqual(selected(stage), ['stage_successor_web']);
  for (const conflict of ['inspect_successor', 'reuse_ghcr_publish_token', 'pull_preflight', 'pull_cache_observation',
    'cached_loader_preflight', 'cached_loader_first_start_diagnostic']) {
    assert.deepEqual(selected({ ...stage, [conflict]: true }), []);
  }
  for (const change of [{ run_attempt: 2 }, { actor: 'other' }, { triggering_actor: 'other' },
    { ref: 'refs/heads/other' }, { event_name: 'pull_request_target' }]) assert.deepEqual(selected(stage, change), []);
  assert.deepEqual(selected({ stage_successor_web: 'b'.repeat(40) }), []);
  assert.deepEqual(selected({}, { event_name: 'pull_request_target' }), ['verify']);
});
