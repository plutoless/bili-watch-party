#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

const [command, ...args] = [basename(process.argv[1]), ...process.argv.slice(2)];
const registryConfig = command === 'docker' && args[0] === '--config' ? args.splice(0, 2)[1] : undefined;
const cleanupDocker = command === 'docker' && args[0] === '--host' && args.splice(0, 2)[1];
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
const configDir = join(home, '.config/bili-watch-party');
const readerToken = 'ghp_FixtureReaderToken0123456789';
const readerAuth = Buffer.from('fixture-reader:' + readerToken).toString('base64');
assert.ok(args.every(arg => !arg.includes(readerToken) && !arg.includes(readerAuth)));
assert.ok(Object.values(process.env).every(value => !value.includes(readerToken) && !value.includes(readerAuth)));
if (registryConfig) {
  assert.equal(dirname(registryConfig), configDir);
  assert.match(basename(registryConfig), /^\.rtc-ghcr\./);
  assert.equal(statSync(registryConfig).mode & 0o777, 0o700);
  assert.equal(statSync(join(registryConfig, 'config.json')).mode & 0o777, 0o600);
  assert.ok(['info', 'login', 'pull'].includes(args[0]), 'Registry config must stay scoped to login and pull');
}

// CI R2 enters the host over SSH. The verified media values reach only the
// final enabled Compose projection and recreation through its environment.
const r2Keys = ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'];
const mediaKeys = ['MEDIA_ORIGIN', ...r2Keys];
function mediaSettings(envFiles) {
  const environment = Object.fromEntries(envFiles.flatMap(file =>
    readFileSync(file, 'utf8').trimEnd().split('\n').map(entry => {
      const split = entry.indexOf('=');
      return [entry.slice(0, split), entry.slice(split + 1)];
    })));
  return Object.fromEntries(mediaKeys.map(key => [key, process.env[key] ?? environment[key] ?? '']));
}
const registryOverlay = has('compose.rtc.registry.yaml');
const rtcOverlay = registryOverlay ? 'compose.rtc.registry.yaml' : 'compose.rtc.yaml';
const rtcMedia = command === 'docker' && has(rtcOverlay) && (has('config') || has('up'));
assert.ok(r2Keys.every(key => (process.env[key] !== undefined) === rtcMedia), 'Unexpected R2 child environment');
assert.ok(!process.env.rtc_verified_media?.includes('synthetic-r2-'), 'Verified media must stay in shell scope');
assert.ok(args.every(arg => !arg.includes('synthetic-r2-')), 'Unexpected R2 command argument');
const signer = [process.env.AGORA_APP_ID, process.env.AGORA_APP_CERTIFICATE];
const probeSigner = ['0'.repeat(32), '0'.repeat(32)];
const rollbackImage = 'sha256:' + '3'.repeat(64);
const candidateImage = 'sha256:' + '4'.repeat(64);
const caddyImage = 'sha256:' + '5'.repeat(64);
const registryRef = process.env.FIXTURE_GHCR_REF;
const registryImage = 'sha256:' + '8'.repeat(64);
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const signingValues = /a{32}|b{32}/;
assert.ok(args.every(arg => !signingValues.test(arg)), 'Unexpected RTC signing value in command argument');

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
    const result = spawnSync('bash', ['-c', args.at(-1)], { env: remote, stdio: 'inherit' });
    process.exit(result.status ?? 1);
  }
  case 'flock':
  case 'sleep':
    break;
  case 'sha256sum': {
    const bytes = readFileSync(0);
    const approval = join(home, '.config/bili-watch-party/rtc-release.json');
    if (state.failure === 'rtc-approval-rotate' && bytes.equals(readFileSync(approval))) {
      stage('rtc-approval-digest');
      writeFileSync(approval, JSON.stringify({ private: 'synthetic-rtc-private' }));
    }
    console.log(digest(bytes) + '  -');
    break;
  }
  case 'docker': {
    if (cleanupDocker) {
      assert.equal(cleanupDocker, 'unix:///var/run/docker.sock');
      if (args[0] === 'info') console.log('deployment-daemon');
      else if (args[0] === 'ps') console.log('app\ncaddy');
      else if (args[0] === 'inspect') console.log(JSON.stringify(['app', 'caddy'].map(name => ({
        Id: name, Image: state.runningImage, Config: { Image: state.runningImage, Env: ['RELEASE_SHA=' + state.backend],
          Labels: { 'com.docker.compose.project': 'existing-project', 'com.docker.compose.service': name,
            'com.docker.compose.project.working_dir': state.backendDir,
            'com.docker.compose.project.config_files': join(state.backendDir, 'compose.yaml') } },
        State: { Status: 'running', Health: { Status: 'healthy' } }, Mounts: [],
      }))));
      else if (args[0] === 'compose') console.log(state.runningImage);
      else if (args[0] === 'exec') console.log(state.backend);
      else if (args[0] === 'buildx') assert.equal(args[1], 'du');
      else assert.deepEqual(args, ['image', 'ls', '-aq', '--no-trunc']);
      break;
    }
    if (!has('compose')) {
      assert.deepEqual(signer, [undefined, undefined]);
      const ordinary = JSON.parse(process.env.BILI_APP_PUBLICATION || '{}');
      if (value('--format') === '{{.DockerRootDir}}') {
        console.log(state.failure === 'store-missing' ? join(home, 'missing-store') : home);
      } else if (has('version')) {
        console.log(registryRef || state.failure === 'rtc-abi' ? 'linux/amd64' : 'linux/arm64');
      } else if (has('info')) {
        console.log(registryConfig && state.failure === 'rtc-registry-daemon' ? 'different-daemon' : 'deployment-daemon');
      } else if (has('login')) {
        assert.ok(registryConfig);
        assert.deepEqual(args, ['login', 'ghcr.io', '--username', 'fixture-reader', '--password-stdin']);
        assert.equal(readFileSync(0, 'utf8'), readerToken + '\n');
        const authFile = join(registryConfig, 'config.json');
        assert.deepEqual(JSON.parse(readFileSync(authFile, 'utf8')), { auths: { 'ghcr.io': {} } });
        writeFileSync(authFile, JSON.stringify({ auths: { 'ghcr.io': { auth: readerAuth } } }));
        if (stage('rtc-registry-login')) {
          console.log(readerAuth);
          console.error(readerToken);
          fail();
        }
      } else if (has('pull')) {
        assert.ok(registryConfig);
        assert.deepEqual(JSON.parse(readFileSync(join(registryConfig, 'config.json'), 'utf8')),
          { auths: { 'ghcr.io': { auth: readerAuth } } });
        if (registryRef) {
          assert.deepEqual(args, ['pull', '--platform', 'linux/amd64', registryRef]);
          if (stage('rtc-registry-pull')) fail();
        } else {
          assert.deepEqual(args, ['pull', '--platform', ordinary.platform, ordinary.imageRef]);
          if (stage('app-pull')) fail();
        }
      } else if (has('image')) {
        const candidate = state.backend === process.env.RELEASE_SHA ? rollbackImage : candidateImage;
        if (args.at(-1) === ordinary.imageRef) {
          if (!state.stages.includes('app-pull') && !(state.backend === process.env.RELEASE_SHA && process.env.BILI_RTC_RUNTIME_SHA256)) fail();
          if (value('--format') === '{{json .RepoDigests}}') { console.log(JSON.stringify([ordinary.imageRef])); break; }
          console.log(value('--format') === '{{.Id}}' ? ordinary.imageId : ordinary.platform + ' ' + ordinary.imageId);
        } else if (!registryRef && args.at(-1) === ordinary.imageId && value('--format') === '{{json .RepoDigests}}') {
          console.log(JSON.stringify([ordinary.imageRef]));
        } else if (value('--format') === '{{.Id}}') {
          const ref = args.at(-1);
          assert.ok([rollbackImage, caddyImage].includes(ref), 'Rollback must inspect the exact image ID');
          if (state.failure === 'rtc-rollback-missing' && ref === caddyImage) fail();
          console.log(ref);
        } else if (value('--format') === '{{json .RepoDigests}}') {
          assert.equal(args.at(-1), registryImage);
          const digests = state.failure === 'rtc-registry-digest' ?
            [registryRef.replace(/7{64}$/, '0'.repeat(64))] : [registryRef];
          console.log(JSON.stringify(state.failure === 'rtc-registry-digest-missing' ? [] : digests));
        } else if (args.at(-1) === registryRef) {
          assert.ok(state.stages.includes('rtc-registry-pull'));
          if (state.failure === 'rtc-registry-image-missing') fail();
          const platform = state.failure === 'rtc-registry-platform' ? 'linux/arm64' : 'linux/amd64';
          console.log(platform + ' ' + (state.failure === 'rtc-registry-image' ? rollbackImage : registryImage));
        } else {
          console.log('linux/arm64 ' + candidate);
        }
      } else if (has('inspect')) {
        const format = value('--format');
        if (format.includes('.Path')) {
          assert.equal(args.at(-1), '1'.repeat(64));
          stage('rtc-running');
          const running = state.failure === 'rtc-running-image' ? rollbackImage : state.runningImage;
          console.log(running + ' true healthy node ["/app/src/server.js"]');
          if (state.failure !== 'rtc-running-dormant') {
            console.log('owned\nBILI_RTC_RUNTIME_SHA256=' + process.env.BILI_RTC_RUNTIME_SHA256);
            if (!registryRef) console.log('bind false ' + process.env.BILI_RTC_BUNDLE_HOST_DIR);
          }
        } else if (format.includes('json .Destination')) {
          assert.equal(args.at(-1), '1'.repeat(64));
          console.log(JSON.stringify('/data'));
        } else if (format.includes('MEDIA_ORIGIN')) {
          assert.equal(args.at(-1), '1'.repeat(64));
          const media = { ...state.runningMedia };
          if (state.failure === 'rtc-media') media.R2_SECRET_ACCESS_KEY = 'synthetic-r2-running-drift';
          for (const [key, val] of Object.entries(media)) console.log(JSON.stringify(key + '=' + val));
        } else if (format.startsWith('{{.Image}}')) {
          const app = args.at(-1) === '1'.repeat(64);
          const drift = state.failure === (app ? 'rtc-rollback' : 'rtc-caddy-drift');
          const identity = drift ? candidateImage : app ? rollbackImage : caddyImage;
          const health = app ? (state.failure === 'rtc-rollback-unhealthy' ? ' unhealthy' : ' healthy') : '';
          const status = app && state.failure === 'rtc-rollback-paused' ? ' paused' : ' running';
          console.log(identity + status + health + ' ' + state.backendDir);
        } else {
          console.log(args.at(-1) === '1'.repeat(64) ? 'fixture-rooms' : 'fixture-tls');
        }
      } else {
        assert.ok(!readdirSync(configDir).some(name => name.startsWith('.rtc-ghcr.')));
        const image = registryRef ? registryImage : state.backend === process.env.RELEASE_SHA ? rollbackImage : candidateImage;
        assert.ok(has('run') && has('none') && has('--read-only') && has(image));
        assert.equal(value('--entrypoint'), '/bin/sh');
        if (registryRef) {
          assert.ok(!has('--mount'));
          assert.equal(process.env.BILI_RTC_BUNDLE_HOST_DIR, undefined);
        } else {
          assert.ok(value('--mount').endsWith(',dst=/opt/bili-rtc,readonly'));
        }
        assert.equal(value('--tmpfs'), '/tmp:rw,exec,nosuid,nodev,size=192m,mode=1777');
        const probe = value('-ec');
        const execute = 'exec node /app/src/server.js --check-rtc-runtime --require-playback-receipts';
        assert.ok(probe.includes(execute));
        const [, sha, entrypoint, loader] = args.slice(-4);
        assert.equal(sha, process.env.RELEASE_SHA);
        assert.equal(entrypoint, digest(readFileSync('src/server.js')));
        assert.equal(loader, digest(readFileSync('src/rtc-runtime.js')));
        // Exercise the shipped shell guard using archived bytes without launching Node or RTC.
        const mismatched = join(home, 'mismatched-entrypoint.js');
        writeFileSync(mismatched, 'Different entrypoint');
        const result = spawnSync('/bin/sh', ['-ec', probe.replace(execute, 'exit 0')
          .replace('/app/src/server.js', state.failure === 'rtc-entrypoint' ? mismatched : join(process.cwd(), 'src/server.js'))
          .replace('/app/src/rtc-runtime.js', join(process.cwd(), 'src/rtc-runtime.js')),
        'sh', sha, entrypoint, loader], { env: {
          ...process.env, PATH: process.env.PATH.split(':').slice(1).join(':'),
          RELEASE_SHA: state.failure === 'rtc-image-release' ? '0'.repeat(40) : sha,
        } });
        if (result.status !== 0) fail();
        state.probedImage = image;
        if (stage('rtc-runtime')) fail();
      }
      break;
    }
    assert.equal(value('--project-name'), 'existing-project');
    assert.ok(!readdirSync(configDir).some(name => name.startsWith('.rtc-ghcr.')));
    const owned = has(rtcOverlay);
    const rollback = args.some(arg => basename(arg) === 'compose.rtc.rollback.yaml');
    if (rollback) {
      assert.ok(!owned);
      assert.equal(process.env.BILI_RTC_ROLLBACK_APP_IMAGE, rollbackImage);
      assert.equal(process.env.BILI_RTC_ROLLBACK_CADDY_IMAGE, caddyImage);
      assert.ok(readFileSync(args.find(arg => basename(arg) === 'compose.rtc.rollback.yaml'), 'utf8').length);
    }
    assert.equal(has('compose.rtc.release.yaml'), owned, 'Only guarded production uses the release pin overlay');
    if (owned) {
      assert.ok(args.indexOf(rtcOverlay) < args.indexOf('compose.rtc.release.yaml'));
      assert.equal(process.env.BILI_RTC_APP_IMAGE, state.probedImage);
      assert.match(readFileSync('compose.rtc.release.yaml', 'utf8'), /BILI_RTC_APP_IMAGE:\?/);
    }
    assert.deepEqual(signer, owned ? (has('up') ? ['a'.repeat(32), 'b'.repeat(32)] : probeSigner) :
      [undefined, undefined]);
    const envFiles = args.flatMap((arg, index) => arg === '--env-file' ? [args[index + 1]] : []);
    const hostEnv = join(home, '.config/bili-watch-party/compose.env');
    const currentRelease = join(home, '.local/share/bili-watch-party-deploy/r2-config', basename(process.cwd()) + '.env');
    const snapshotDir = dirname(envFiles[0]);
    const snapshot = basename(snapshotDir).startsWith('.rtc-inputs.');
    if (owned || rollback) assert.ok(snapshot);
    if (snapshot) {
      assert.equal(dirname(snapshotDir), dirname(hostEnv));
      assert.equal(statSync(snapshotDir).mode & 0o777, 0o700);
      assert.equal(snapshotDir, state.snapshotDir ?? snapshotDir);
      state.snapshotDir = snapshotDir;
      if (rollback) save();
      assert.equal(envFiles[0], join(snapshotDir, 'compose.env'));
      assert.ok(envFiles.every(file => (statSync(file).mode & 0o777) === 0o400));
    } else {
      assert.equal(envFiles[0], hostEnv);
    }
    assert.ok(envFiles.length <= 2);
    if (envFiles[1]) {
      assert.equal(process.env.MEDIA_ORIGIN !== undefined, rtcMedia);
      const rollbackRelease = args.some(arg => arg === join(state.backendDir ?? '', 'compose.yaml'));
      assert.equal(envFiles[1], snapshot ? join(snapshotDir, 'r2.env') :
        rollbackRelease ? state.r2EnvFile : state.rollbackEnvFile ?? currentRelease);
    }
    assert.ok(args.some(arg => arg.endsWith('compose.yaml')) && args.some(arg => arg.endsWith('compose.release.yaml')));
    if (has('ps')) {
      console.log((has('app') ? '1' : '2').repeat(64));
      break;
    }
    if (has('config')) {
      const environment = { PUBLIC_ORIGIN: process.env.API_ORIGIN, WEB_ORIGIN: process.env.WEB_ORIGIN };
      const app = { environment: { ...environment, ...mediaSettings(envFiles) } };
      const caddy = { environment };
      if (rollback) {
        app.image = process.env.BILI_RTC_ROLLBACK_APP_IMAGE;
        caddy.image = process.env.BILI_RTC_ROLLBACK_CADDY_IMAGE;
      }
      if (owned) {
        app.image = state.failure === 'rtc-compose-image' ? rollbackImage : process.env.BILI_RTC_APP_IMAGE;
        app.entrypoint = ['node', '/app/src/server.js'];
        app.environment.BILI_RTC_RUNTIME = 'owned';
        app.environment.BILI_RTC_RUNTIME_SHA256 = process.env.BILI_RTC_RUNTIME_SHA256;
        app.volumes = registryOverlay ?
          [{ type: 'volume', target: state.failure === 'rtc-registry-overlay' ? '/opt' : '/data' }] :
          [{ type: 'bind', source: process.env.BILI_RTC_BUNDLE_HOST_DIR, target: '/opt/bili-rtc', read_only: true }];
      }
      console.log(JSON.stringify({ services: { app, caddy },
        volumes: { rooms: { name: 'fixture-rooms' }, tls: { name: 'fixture-tls' } } }));
    } else if (has('build')) {
      assert.fail('Deployment attempted an application build');
    } else if (has('pull')) {
      if (stage('backend-pull')) fail();
    } else {
      assert.ok(has('up') && has('--wait') && has('--no-build') && has('never'));
      if (!owned) {
        assert.ok(has('compose.image.yaml'));
        assert.ok(readFileSync('compose.image.yaml', 'utf8').includes(JSON.parse(process.env.BILI_APP_PUBLICATION).imageRef));
      }
      state.backend = process.env.RELEASE_SHA;
      state.backendDir = process.cwd();
      state.r2EnvFile = snapshot && envFiles[1] ? currentRelease : envFiles[1] ?? null;
      if (owned && ['rtc-approval-rotate', 'rtc-env-rotate'].includes(state.failure)) {
        // A writer edits the original input after validation, just before Compose reads it for up.
        const source = envFiles[1] ? currentRelease : hostEnv;
        const original = readFileSync(source);
        try {
          writeFileSync(source, '\nR2_SECRET_ACCESS_KEY=synthetic-r2-rotated\n', { flag: 'a' });
          assert.ok(readFileSync(envFiles.at(-1)).equals(original), 'Verified env file must keep its original bytes');
          state.runningMedia = mediaSettings(envFiles);
          stage('rtc-env-rotate');
        } finally {
          writeFileSync(source, original);
        }
      } else {
        state.runningMedia = mediaSettings(envFiles);
      }
      state.runningImage = owned ? process.env.BILI_RTC_APP_IMAGE : rollbackImage;
      if (stage('compose-up')) fail();
    }
    break;
  }
  case 'vercel': {
    if (has('--version')) { console.log('66.6.0'); break; }
    const cwd = value('--cwd');
    const output = join(cwd, '.vercel/output/static');
    if (has('build')) {
      assert.equal(process.env.VERCEL_TOKEN, undefined);
      if (stage('web-build')) fail();
      const { settings } = JSON.parse(readFileSync(join(cwd, '.vercel/project.json'), 'utf8'));
      assert.equal(settings.installCommand, 'npm ci --include=dev --no-audit --no-fund');
      for (const path of ['web/vite.config.js', 'web/src/entry.ts', 'package-lock.json']) {
        assert.ok(readFileSync(join(cwd, path)).length, `Missing web build input: ${path}`);
      }
      symlinkSync(process.env.FIXTURE_NODE_MODULES, join(cwd, 'node_modules'));
      const { buildCommand } = JSON.parse(readFileSync(join(cwd, 'vercel.json'), 'utf8'));
      assert.equal(buildCommand, 'npm run build:web');
      const result = spawnSync('npm', ['run', 'build:web'], { cwd, stdio: 'inherit' });
      if (result.status !== 0) fail();
      cpSync(join(cwd, 'dist'), output, { recursive: true });
      if (['missing-media-csp', 'inexact-rtc-media-csp'].includes(state.failure)) {
        const file = join(output, 'index.html');
        const origin = process.env.MEDIA_ORIGIN;
        const replacement = state.failure === 'missing-media-csp' ? '' :
          ` ${origin}.invalid blob:; worker-src 'self' blob: ${origin}`;
        writeFileSync(file, readFileSync(file, 'utf8').replace(' ' + origin + ' blob:', replacement));
      }
      if (state.failure === 'missing-player-build') rmSync(join(output, 'xgplayer.js'));
      if (state.failure === 'missing-rtc-build') {
        const rtc = readdirSync(join(output, 'assets')).find(file => /^room-rtc-.+\.js$/.test(file));
        rmSync(join(output, 'assets', rtc));
      }
    } else if (has('deploy')) {
      assert.ok(has('--prod') && has('--prebuilt') && has('--skip-domain'));
      if (stage('stage-web')) fail();
      state.candidate = readFileSync(join(output, 'index.html'), 'utf8');
      state.candidatePlayer = readFileSync(join(output, 'xgplayer.js'), 'utf8');
      state.candidateOutput = output;
      save();
      console.log('https://staged-fixture.vercel.app');
    } else {
      fail();
    }
    break;
  }
  case 'curl': {
    const url = new URL(args.at(-1));
    if (url.hostname === 'api.github.com') {
      assert.equal(url.href, 'https://api.github.com/user');
      assert.equal(value('--config'), '-');
      assert.equal(value('--proto'), '=https');
      assert.ok(has('--fail') && has('--disable') && !has('--location'));
      assert.equal(readFileSync(0, 'utf8'), `header = "Authorization: Bearer ${readerToken}"\n`);
      stage('rtc-registry-reader-validation');
      const scope = state.failure === 'rtc-registry-reader-repo' ? 'read:packages, repo' :
        state.failure === 'rtc-registry-reader-write' ? 'write:packages, read:packages' : 'read:packages';
      const header = `x-OAuth-Scopes: ${scope}\r\n`;
      const scopeHeaders = state.failure === 'rtc-registry-reader-missing-scope' ? '' :
        state.failure === 'rtc-registry-reader-dupe-scope' ? header + header : header;
      writeFileSync(value('--dump-header'), 'HTTP/1.1 200 OK\r\n' + scopeHeaders + '\r\n');
      writeFileSync(value('--output'), JSON.stringify({
        login: state.failure === 'rtc-registry-reader-account' ? 'wrong-reader' : 'fixture-reader',
      }));
      console.log(state.failure === 'rtc-registry-reader-status' ? '302' : '200');
      break;
    }
    let body = '';
    let status = 200;
    if (url.hostname === 'api.vercel.com') {
      const org = process.env.VERCEL_ORG_ID;
      const project = process.env.VERCEL_PROJECT_ID;
      const candidateId = 'dpl_' + process.env.RELEASE_SHA;
      const promotePath = '/v10/projects/' + project + '/promote/';
      assert.equal(url.searchParams.get('teamId'), org.startsWith('team_') ? org : null);
      if (url.pathname === '/v9/projects/' + project) {
        body = JSON.stringify({ id: project, lastAliasRequest: null });
      } else if (url.pathname.startsWith('/v9/projects/')) {
        body = JSON.stringify({ verified: true });
      } else if (url.pathname === '/v13/deployments/staged-fixture.vercel.app') {
        const projectId = stage('candidate-project') ? 'prj_other' : project;
        if (state.failure === 'alias-drift') { state.liveId = 'dpl_foreign'; save(); }
        body = JSON.stringify({ id: candidateId, projectId, readyState: state.failure === 'not-ready' ? 'BUILDING' : 'READY', target: 'production' });
      } else if (url.pathname === '/v13/deployments/' + state.liveId) {
        body = JSON.stringify({ id: state.liveId, projectId: project, readyState: 'READY', target: 'production' });
      } else if (url.pathname.startsWith(promotePath)) {
        assert.equal(value('--data'), '{}');
        const target = url.pathname.slice(promotePath.length);
        if (target === candidateId) {
          if (state.failure === 'unapplied-timeout') process.exit(28);
          if (stage('promote')) {
            status = 403;
            body = JSON.stringify({ error: { code: 'forbidden' } });
          } else {
            assert.equal(state.backend, process.env.RELEASE_SHA);
            assert.ok(state.stages.includes('backend-https'));
            state.liveId = target;
            state.pages[target] = state.candidate;
            state.players[target] = state.candidatePlayer;
            if (state.failure === 'promotion-response-lost' || state.failure === 'promotion-runner-lost') {
              stage('promotion-response-lost'); // Persist the alias change before curl reports a timeout.
              if (state.failure === 'promotion-runner-lost') process.kill(process.ppid, 'SIGKILL');
              process.exit(28);
            }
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
        body = JSON.stringify({ sha: state.backend });
        writeFileSync(value('-D'), 'HTTP/2 200\r\nAccess-Control-Allow-Origin: ' + process.env.WEB_ORIGIN +
          '\r\nAccess-Control-Allow-Credentials: true\r\n');
      }
    } else if (url.origin === 'https://staged-fixture.vercel.app') {
      if (url.pathname === '/xgplayer.js') {
        if (stage('stage-player')) status = 404;
        body = state.candidatePlayer;
      } else if (url.pathname.startsWith('/assets/')) {
        if (url.pathname.startsWith('/assets/room-rtc-') && state.failure === 'stage-rtc') status = 404;
        body = readFileSync(join(state.candidateOutput, url.pathname));
      } else {
        if (stage('stage-https') || (url.pathname === '/pair' && stage('stage-pair'))) status = 404;
        body = state.failure === 'wrong-stage-marker' ? state.candidate.replace(process.env.RELEASE_SHA, '0'.repeat(40)) : state.candidate;
      }
    } else {
      assert.equal(url.origin, process.env.WEB_ORIGIN);
      if (url.pathname === '/' && !url.search) stage('check-current-web');
      const isNew = state.liveId === 'dpl_' + process.env.RELEASE_SHA;
      if (!state.liveId || (isNew && state.failure === 'live-https')) status = 502;
      if (isNew && url.pathname === '/pair' && state.failure === 'live-pair') status = 404;
      if (url.pathname === '/xgplayer.js') {
        if (isNew && state.failure === 'live-player') status = 404;
        body = state.players[state.liveId] ?? '';
      } else if (isNew && url.pathname.startsWith('/assets/')) {
        if (url.pathname.startsWith('/assets/room-rtc-') && state.failure === 'live-rtc') status = 404;
        body = readFileSync(join(state.candidateOutput, url.pathname));
      } else {
        body = state.pages[state.liveId] ?? '';
      }
    }
    if (has('-o')) {
      writeFileSync(value('-o'), body);
      process.stdout.write(String(status));
    } else {
      if (status >= 400) fail();
      process.stdout.write(body);
    }
    break;
  }
  default:
    throw new Error('Unexpected command ' + command);
}
