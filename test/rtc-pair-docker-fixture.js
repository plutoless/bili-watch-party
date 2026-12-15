#!/usr/bin/env node
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
assert.deepEqual(args.splice(0, 2), ['--host', 'unix:///var/run/docker.sock']);
assert.equal(process.env.VERCEL_TOKEN, undefined);
const file = process.env.FIXTURE_STATE;
const state = JSON.parse(readFileSync(file));
const service = args.at(-1).endsWith('app') ? 'app' : 'caddy';
const previewLabels = { 'com.docker.compose.project': 'existing-project', 'com.docker.compose.service': 'app',
  'com.docker.compose.version': '2.32.4' };
if (args[0] === 'ps') console.log(service === 'app' && state.extra ? 'app\nextra' : service);
else if (args[0] === 'inspect' && args.at(-1) === 'extra') {
  const preview = { Config: { Labels: previewLabels }, Image: 'preview', HostConfig: { NetworkMode: 'host' },
    Mounts: [{ Source: '/fixture/preview' }] };
  const replica = structuredClone(state.containers.app);
  replica.Id = 'replica-2';
  replica.Config.Labels['com.docker.compose.container-number'] = '2';
  console.log(JSON.stringify([state.extra === 'replica' ? replica : preview]));
}
else if (args[0] === 'compose' && args[1] === 'version') console.log('5.8.1');
else if (args[0] === 'image' && args.at(-1) === 'preview') console.log(JSON.stringify(previewLabels));
else if (args[0] === 'exec' && args[2] === 'readlink') {
  assert.deepEqual(args.slice(2), ['readlink', '/proc/self/ns/net']);
  if (state.restartDuringRead && args[1] === state.containers.caddy.Id) {
    state.appRestarted = true;
    writeFileSync(file, JSON.stringify(state));
  }
  const moved = (state.splitNamespace && args[1] === state.containers.caddy.Id) ||
    (state.appRestarted && args[1] === state.containers.app.Id);
  console.log(moved ? 'net:[222]' : 'net:[111]');
}
else if (args[0] === 'exec') console.log(JSON.stringify([{ address: '127.0.0.1:3000' }]));
else if (args[0] === 'inspect') console.log(JSON.stringify([state.containers[service]]));
else if (args[0] === 'info') console.log(args.at(-1).includes('DriverStatus')
  ? 'fixture-daemon|' + (state.containerd ? 'overlayfs|io.containerd.snapshotter.v1' : 'overlay2|') : 'fixture-daemon');
else if (args[0] === 'version') console.log('linux/amd64');
else if (args[0] === 'image') {
  const ref = args.at(-1);
  const known = [state.successor.app, state.retained.app].find(app => app.Config.Image === ref);
  const id = known?.Image ?? ref;
  if (!args.includes('--format')) console.log(JSON.stringify([{ Os: 'linux', Architecture: 'amd64', Id: id,
    RepoDigests: state.wrongImage ? [] : [ref] }]));
  else console.log(args.includes('{{json .Config.Env}}') ? '[]' : id);
}
else {
  assert.equal(args[0], 'compose');
  const config = JSON.parse(readFileSync(args[args.indexOf('-f') + 1]));
  const installing = config.services.app.image === state.successor.app.Config.Image;
  const target = installing ? state.successor : state.retained;
  if (args.includes('--hash')) {
    const service = args.at(-1);
    if (args.includes('-')) {
      const mode = JSON.parse(readFileSync(0)).services.caddy.network_mode;
      assert.match(mode, /^container:[a-f0-9]{64}$/);
      console.log('caddy ' + mode.slice('container:'.length));
      process.exit(0);
    }
    const hash = service === 'caddy' && !args.includes('-') ? 'f'.repeat(64) : target[service].Config.Labels['com.docker.compose.config-hash'];
    console.log(service + ' ' + hash);
  }
  else if (args.includes('config')) console.log(JSON.stringify(config));
  else {
    assert.deepEqual(args.slice(args.indexOf('up')), ['up', '-d', '--no-build', '--pull', 'never',
      '--force-recreate', '--wait', '--wait-timeout', '60', ...(installing ? ['--no-deps', 'app', 'caddy'] : [])]);
    assert.equal(config.services.app.environment.BILI_RTC_RUNTIME, 'owned');
    const containers = {};
    for (const name of ['app', 'caddy']) {
      const restored = target[name];
      assert.equal(config.services[name].image, restored.Config.Image);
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
    if (installing && state.failure === 'partial-recreate') {
      containers.app.State.Health.Status = 'unhealthy';
      state.containers.app = containers.app;
      state.stages.push('recreate');
      writeFileSync(file, JSON.stringify(state));
      process.exit(1);
    }
    state.containers = containers;
    state.backend = target.app.Config.Env.find(x => x.startsWith('RELEASE_SHA=')).split('=')[1];
    state.stages.push(installing ? 'recreate' : 'restore-owned-compose');
    writeFileSync(file, JSON.stringify(state));
  }
}
