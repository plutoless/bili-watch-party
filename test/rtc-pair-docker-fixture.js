#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
if (args[0] === '--host') assert.deepEqual(args.splice(0, 2), ['--host', 'unix:///var/run/docker.sock']);
assert.equal(process.env.VERCEL_TOKEN, undefined);
const file = process.env.FIXTURE_STATE;
const state = JSON.parse(readFileSync(file));
const service = args.at(-1).endsWith('app') ? 'app' : 'caddy';
if (args[0] === 'ps') console.log(service);
else if (args[0] === 'inspect') console.log(JSON.stringify([state.containers[service]]));
else if (args[0] === 'info') console.log('fixture-daemon');
else if (args[0] === 'image') console.log(args.includes('{{json .Config.Env}}') ? '[]' : args.at(-1));
else {
  assert.equal(args[0], 'compose');
  const config = JSON.parse(readFileSync(args[args.indexOf('-f') + 1]));
  if (args.includes('--hash')) console.log(args.at(-1) + ' ' + state.retained[args.at(-1)].Config.Labels['com.docker.compose.config-hash']);
  else if (args.includes('config')) console.log(JSON.stringify(config));
  else {
    assert.deepEqual(args.slice(args.indexOf('up')), ['up', '-d', '--no-build', '--pull', 'never',
      '--force-recreate', '--wait', '--wait-timeout', '60']);
    assert.equal(config.services.app.environment.BILI_RTC_RUNTIME, 'owned');
    const containers = {};
    for (const name of ['app', 'caddy']) {
      const restored = state.retained[name];
      assert.equal(config.services[name].image, restored.Image);
      containers[name] = structuredClone(restored);
      containers[name].Mounts = config.services[name].volumes.map(m => ({
        Destination: m.target, Type: m.type, Name: config.volumes[m.source].name, RW: !m.read_only,
      }));
      containers[name].Config.Env = Object.entries(config.services[name].environment || {}).map(([k,v]) => k + '=' + v.replaceAll('$$', () => '$'));
      assert.deepEqual(containers[name].Mounts, restored.Mounts);
      assert.equal(args[args.indexOf('--project-directory') + 1], restored.Config.Labels['com.docker.compose.project.working_dir']);
    }
    if (state.failure === 'host-restore-interrupted') {
      state.containers.app = containers.app;
      state.failure = '';
      writeFileSync(file, JSON.stringify(state));
      process.kill(process.ppid, 'SIGKILL');
      process.exit(1);
    }
    state.containers = containers;
    state.backend = state.retained.app.Config.Env.find(x => x.startsWith('RELEASE_SHA=')).split('=')[1];
    state.stages.push('restore-owned-compose');
    writeFileSync(file, JSON.stringify(state));
  }
}
