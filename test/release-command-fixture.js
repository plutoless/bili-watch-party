#!/usr/bin/env node
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

const [command, ...args] = [basename(process.argv[1]), ...process.argv.slice(2)];
const stateFile = process.env.FIXTURE_STATE;
const state = JSON.parse(readFileSync(stateFile, 'utf8'));
const value = flag => args[args.indexOf(flag) + 1];
const has = option => args.includes(option);
const save = () => writeFileSync(stateFile, JSON.stringify(state));
function stage(name) {
  state.stages.push(name);
  save();
  return state.failure === name;
}
const fail = () => process.exit(1);
const home = process.env.FIXTURE_REMOTE_HOME;

// R2 input is available to the release shell, then only to the authenticated SSH stream.
const r2Keys = ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
assert.ok(r2Keys.every(key => process.env[key] === undefined), 'Unexpected R2 child environment');
assert.ok(args.every(arg => !arg.includes('synthetic-r2-')), 'Unexpected R2 command argument');

switch (command) {
  case 'ssh': {
    assert.ok(has('BatchMode=yes') && has('IdentitiesOnly=yes') && has('StrictHostKeyChecking=yes'));
    assert.ok(has('GlobalKnownHostsFile=/dev/null'));
    assert.equal(value('-p'), process.env.DEPLOY_SSH_PORT || '22');
    assert.equal(value('-F'), '/dev/null');
    assert.equal(readFileSync(value('-i'), 'utf8').trim(), 'synthetic-ssh-key');
    if (args.at(-1) === 'true') {
      if (stage('ssh-offline')) {
        console.error('Connection refused');
        process.exit(255);
      }
      if (state.failure === 'host-key') {
        console.error('Host key verification failed.');
        process.exit(255);
      }
      break;
    }
    // OpenSSH does not forward the CI environment to the host.
    const remote = { ...process.env, HOME: home };
    delete remote.MEDIA_ORIGIN;
    delete remote.RTC_WEB_SDK_FILE;
    delete remote.RTC_RELEASE_MODE;
    const result = spawnSync('bash', ['-c', args.at(-1)], { env: remote, stdio: 'inherit' });
    process.exit(result.status ?? 1);
  }
  case 'flock':
  case 'sleep':
    break;
  case 'docker': {
    assert.equal(value('--project-name'), 'existing-project');
    const envFiles = args.flatMap((arg, index) => arg === '--env-file' ? [args[index + 1]] : []);
    assert.equal(envFiles[0], join(home, '.config/bili-watch-party/compose.env'));
    assert.ok(envFiles.length <= 2);
    if (envFiles[1]) {
      assert.equal(process.env.MEDIA_ORIGIN, undefined);
      const currentRelease = join(home, '.local/share/bili-watch-party-deploy/r2-config', basename(process.cwd()) + '.env');
      assert.equal(envFiles[1], state.rollbackEnvFile ?? currentRelease);
    }
    assert.ok(has('compose.yaml') && has('compose.release.yaml'));
    const rtc = has('compose.rtc.yaml');
    if (has('config')) {
      const environment = { PUBLIC_ORIGIN: process.env.API_ORIGIN, WEB_ORIGIN: process.env.WEB_ORIGIN };
      const app = { environment: { ...environment }, volumes: [] };
      if (rtc) {
        app.environment.BILI_RTC_RUNTIME = 'owned';
        app.environment.BILI_RTC_RUNTIME_SHA256 = 'a'.repeat(64);
        app.volumes.push({ type: 'bind', target: '/opt/bili-rtc', read_only: true });
      }
      console.log(JSON.stringify({ services: { app, caddy: { environment } } }));
    } else if (has('build')) {
      if (stage('backend-build')) fail();
    } else if (has('pull')) {
      if (stage('backend-pull')) fail();
    } else if (has('run')) {
      assert(rtc && has('--rm') && has('--no-deps') && has('--check-rtc-runtime'));
      assert.equal(value('--pull'), 'never');
      assert.equal(args.at(-1), process.env.RELEASE_SHA);
      assert.equal(process.env.BILI_RTC_RUNTIME_SHA256, 'a'.repeat(64));
      if (stage('rtc-runtime-check')) fail();
    } else {
      assert.ok(has('up') && has('--wait') && has('--no-build') && has('never'));
      state.backend = process.env.RELEASE_SHA;
      state.backendDir = process.cwd();
      state.r2EnvFile = envFiles[1] ?? null;
      state.rtc = rtc;
      state.rtcPin = rtc ? process.env.BILI_RTC_RUNTIME_SHA256 : null;
      if (stage('compose-up')) fail();
    }
    break;
  }
  case 'vercel': {
    const cwd = value('--cwd');
    const output = join(cwd, '.vercel/output/static');
    if (has('build')) {
      assert.equal(process.env.VERCEL_TOKEN, undefined);
      if (stage('web-build')) fail();
      const { settings } = JSON.parse(readFileSync(join(cwd, '.vercel/project.json'), 'utf8'));
      assert.match(settings.installCommand, /^npm ci --omit=dev\b/);
      symlinkSync(process.env.FIXTURE_NODE_MODULES, join(cwd, 'node_modules'));
      const buildEnv = { ...process.env };
      delete buildEnv.RTC_WEB_SDK_FILE;
      const result = spawnSync(process.execPath, ['scripts/build-web.js'], { cwd, env: buildEnv, stdio: 'inherit' });
      if (result.status !== 0) fail();
      mkdirSync(output, { recursive: true });
      copyFileSync(join(cwd, 'dist/index.html'), join(output, 'index.html'));
      if (process.env.RTC_WEB_SDK_FILE) {
        // The Vercel fixture supplies a synthetic web asset. The real build verifies the SDK separately.
        const sdk = readFileSync(process.env.RTC_WEB_SDK_FILE, 'utf8');
        const digest = createHash('sha256').update(sdk).digest('hex');
        const index = join(output, 'index.html');
        writeFileSync(index, readFileSync(index, 'utf8').replace('<meta charset="utf-8">',
          `<meta charset="utf-8"><meta name="watch-rtc-sdk" content="${digest}">`)
          .replace('<script type="module" src="/app.js"></script>',
            '<script src="/AgoraRTC_N-production.js"></script>\n<script type="module" src="/app.js"></script>'));
        writeFileSync(join(output, 'AgoraRTC_N-production.js'), sdk);
        for (const file of ['app.js', 'player.js', 'rtc-receiver.js']) copyFileSync(join(cwd, 'dist', file), join(output, file));
      }
      if (state.failure === 'missing-media-csp') {
        const file = join(output, 'index.html');
        writeFileSync(file, readFileSync(file, 'utf8').replace(' ' + process.env.MEDIA_ORIGIN, ''));
      }
      if (state.failure !== 'missing-player-build') copyFileSync(join(cwd, 'dist/xgplayer.js'), join(output, 'xgplayer.js'));
    } else if (has('deploy')) {
      assert.ok(has('--prod') && has('--prebuilt') && has('--skip-domain'));
      if (stage('stage-web')) fail();
      state.candidate = readFileSync(join(output, 'index.html'), 'utf8');
      state.candidatePlayer = readFileSync(join(output, 'xgplayer.js'), 'utf8');
      state.candidateSdk = process.env.RTC_WEB_SDK_FILE ? readFileSync(join(output, 'AgoraRTC_N-production.js'), 'utf8') : null;
      state.candidateModules = state.candidateSdk ? Object.fromEntries(['app.js', 'player.js', 'rtc-receiver.js']
        .map(file => [file, readFileSync(join(output, file), 'utf8')])) : {};
      save();
      console.log('https://staged-fixture.vercel.app');
    } else {
      fail();
    }
    break;
  }
  case 'curl': {
    const url = new URL(args.at(-1));
    let body = '';
    let status = 200;
    if (url.hostname === 'api.vercel.com') {
      const org = process.env.VERCEL_ORG_ID;
      const project = process.env.VERCEL_PROJECT_ID;
      const candidateId = 'dpl_' + process.env.RELEASE_SHA;
      const promotePath = '/v10/projects/' + project + '/promote/';
      assert.equal(url.searchParams.get('teamId'), org.startsWith('team_') ? org : null);
      if (url.pathname.startsWith('/v9/projects/')) {
        body = JSON.stringify({ verified: true });
      } else if (url.pathname === '/v13/deployments/staged-fixture.vercel.app') {
        const projectId = stage('candidate-project') ? 'prj_other' : project;
        body = JSON.stringify({ id: candidateId, projectId, readyState: 'READY', target: 'production' });
      } else if (url.pathname.startsWith(promotePath)) {
        assert.equal(value('--data'), '{}');
        const target = url.pathname.slice(promotePath.length);
        if (target === candidateId) {
          if (stage('promote') || state.failure === 'restore-app') {
            status = 403;
            body = JSON.stringify({ error: { code: 'forbidden' } });
          } else {
            assert.equal(state.backend, process.env.RELEASE_SHA);
            assert.ok(state.stages.includes('backend-https'));
            state.liveId = target;
            state.pages[target] = state.candidate;
            state.players[target] = state.candidatePlayer;
            (state.sdks ??= {})[target] = state.candidateSdk;
            (state.modules ??= {})[target] = state.candidateModules;
            status = 202;
          }
        } else {
          assert.ok(Object.hasOwn(state.pages, target));
          state.liveId = target;
          stage('restore-web');
        }
        save();
      } else {
        assert.equal(url.pathname, '/v4/aliases/' + new URL(process.env.WEB_ORIGIN).hostname);
        if (!state.liveId) status = 404;
        else body = JSON.stringify({ projectId: project, deploymentId: state.liveId });
      }
    } else if (url.origin === process.env.API_ORIGIN) {
      if (url.pathname === '/api/session') status = 401;
      else {
        if (stage('backend-https')) status = 502;
        body = JSON.stringify({ sha: state.backend, ...(state.rtc && { delivery: 'rtc' }) });
        writeFileSync(value('-D'), 'HTTP/2 200\r\nAccess-Control-Allow-Origin: ' + process.env.WEB_ORIGIN +
          '\r\nAccess-Control-Allow-Credentials: true\r\n');
      }
    } else if (url.origin === 'https://staged-fixture.vercel.app') {
      if (url.pathname === '/xgplayer.js') {
        if (stage('stage-player')) status = 404;
        body = state.candidatePlayer;
      } else if (url.pathname === '/AgoraRTC_N-production.js') {
        if (!state.candidateSdk || stage('stage-sdk')) status = 404;
        body = state.candidateSdk ?? '';
      } else if (Object.hasOwn(state.candidateModules ?? {}, url.pathname.slice(1))) {
        body = state.candidateModules[url.pathname.slice(1)];
        if (stage('stage-' + url.pathname.slice(1))) status = 404;
      } else {
        if (stage('stage-https')) status = 404;
        body = state.candidate;
      }
    } else {
      assert.equal(url.origin, process.env.WEB_ORIGIN);
      if (url.pathname === '/' && !url.search) stage('check-current-web');
      const isNew = state.liveId === 'dpl_' + process.env.RELEASE_SHA;
      if (!state.liveId || (isNew && state.failure === 'live-https')) status = 502;
      if (url.pathname === '/xgplayer.js') {
        if (isNew && state.failure === 'live-player') status = 404;
        body = state.players[state.liveId] ?? '';
      } else if (url.pathname === '/AgoraRTC_N-production.js') {
        body = state.sdks?.[state.liveId] ?? '';
        if (!body) status = 404;
      } else if (Object.hasOwn(state.modules?.[state.liveId] ?? {}, url.pathname.slice(1))) {
        body = state.modules[state.liveId][url.pathname.slice(1)];
        if (url.pathname === '/app.js' && (state.failure === 'prior-app' ||
            state.failure === 'restore-app' && state.stages.includes('restore-web'))) status = 404;
      } else {
        body = state.pages[state.liveId] ?? '';
      }
    }
    if (has('-D') && url.origin !== process.env.API_ORIGIN) {
      const type = url.pathname.endsWith('.js') ? 'text/javascript' : 'text/html';
      writeFileSync(value('-D'), `HTTP/2 ${status}\r\nContent-Type: ${type}; charset=utf-8\r\n`);
    }
    writeFileSync(value('-o'), body);
    process.stdout.write(String(status));
    break;
  }
  default:
    throw new Error('Unexpected command ' + command);
}
