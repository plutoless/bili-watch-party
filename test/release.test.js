import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('release comparison trusts the landed merge and rejects uncertain or non-docs changes', t => {
  const repo = mkdtempSync(join(tmpdir(), 'watch-release-comparison-'));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  const classifier = fileURLToPath(new URL('../scripts/release-change.js', import.meta.url));
  function classify(landed, before, pattern, status = 1, event = 'push') {
    const result = spawnSync(process.execPath, [classifier, 'main-push', event, landed, before], {
      cwd: repo, encoding: 'utf8',
    });
    assert.equal(result.status, status, result.stdout + result.stderr);
    assert.match(result.stdout, pattern);
  }
  const write = (path, content = 'changed\n') => writeFileSync(join(repo, path), content);
  const head = () => git('rev-parse', 'HEAD');
  const trackMain = () => git('update-ref', 'refs/remotes/origin/main', head());
  const commit = message => {
    git('add', '.');
    git('commit', '--allow-empty', '-qm', message);
    return head();
  };

  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.org');
  const base = commit('Base');
  git('checkout', '-qb', 'docs');
  mkdirSync(join(repo, 'docs'));
  for (const path of ['AGENTS.md', 'README.md', 'docs/production-release.md', 'docs/r2-media.md']) write(path);
  const prHead = commit('Docs');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Land docs', prHead);
  const docsMerge = head();
  trackMain();
  classify(docsMerge, base, /verified docs-only/, 0);
  classify(docsMerge, base, /manual release/, 1, 'workflow_dispatch');
  classify(docsMerge, prHead, /unproven merge boundary/);
  classify(docsMerge, '', /missing or invalid/);
  classify(prHead, base, /off main/);

  git('checkout', '-qb', 'batch', base);
  write('server.js');
  const code = commit('Earlier code in the same push');
  git('merge', '-q', '--no-ff', '-m', 'Land docs after code', prHead);
  trackMain();
  classify(head(), code, /verified docs-only/, 0);
  classify(head(), base, /unproven merge boundary/);

  // The net tree is docs-only, but the extra parent makes the boundary ambiguous.
  const octopus = git('commit-tree', docsMerge + '^{tree}', '-p', base, '-p', prHead, '-p', code, '-m', 'Octopus');
  git('update-ref', 'refs/remotes/origin/main', octopus);
  classify(octopus, base, /unproven merge boundary/);

  git('checkout', '-qb', 'other-main', base);
  git('merge', '-q', '--squash', prHead);
  const squash = commit('Squash or rebase tip');
  trackMain();
  classify(squash, base, /unproven merge boundary/);

  git('checkout', '-qb', 'mixed-main', base);
  git('merge', '-q', '--no-ff', '--no-commit', prHead);
  write('package.json', '{}\n');
  const mixed = commit('Land docs plus runtime dependency change');
  trackMain();
  classify(mixed, base, /outside the regular Markdown allowlist/);
  git('rm', '-q', 'package.json');
  git('update-index', '--chmod=+x', 'README.md');
  git('commit', '--amend', '-q', '--no-edit');
  trackMain();
  classify(head(), base, /outside the regular Markdown allowlist/);
  git('restore', '--source', prHead, '--staged', '--worktree', 'README.md');
  write('README.md\nunlisted');
  git('add', '.');
  git('commit', '--amend', '-q', '--no-edit');
  trackMain();
  classify(head(), base, /outside the regular Markdown allowlist/);
  git('update-ref', '-d', 'refs/remotes/origin/main');
  classify(mixed, base, /Git evidence unavailable/, 2);

  git('checkout', '-qb', 'empty-main', base);
  const emptyHead = commit('Empty PR');
  git('checkout', '-q', '--detach', base);
  git('merge', '-q', '--no-ff', '-m', 'Land empty PR', emptyHead);
  trackMain();
  classify(head(), base, /empty change/);
});

test('production release on isolated Git, SSH, Compose and Vercel command boundaries', t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'watch-release-test-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const repo = join(dir, 'repo');
  const home = join(dir, 'remote');
  const bin = join(dir, 'bin');
  const conf = join(home, '.config/bili-watch-party');
  const stateFile = join(dir, 'state');
  const fixture = join(dir, 'release-command-fixture.js');
  for (const folder of [repo, conf, bin]) mkdirSync(folder, { recursive: true });
  chmodSync(conf, 0o700);
  copyFileSync('test/release-command-fixture.js', fixture);
  chmodSync(fixture, 0o700);
  for (const command of ['ssh', 'flock', 'sleep', 'docker', 'vercel', 'curl', 'sha256sum']) symlinkSync(fixture, join(bin, command));
  for (const file of ['compose.yaml', 'compose.release.yaml', 'compose.rtc.yaml', 'compose.rtc.registry.yaml', 'compose.rtc.release.yaml',
    'compose.rtc.rollback.yaml', 'Dockerfile', 'Caddyfile', '.dockerignore',
    'package.json', 'package-lock.json', 'vercel.json', 'public', 'src', 'native', 'scripts', 'web']) {
    cpSync(file, join(repo, file), { recursive: true });
  }
  writeFileSync(join(conf, 'compose-project'), 'existing-project\n');
  const composeEnv = join(conf, 'compose.env');
  const hostSettings = 'HOST_PASSWORD=synthetic-password\nENDED_ROOM_RETENTION_HOURS=48\n' +
    'MEDIA_ORIGIN=https://host-media.fixture.test\nR2_ACCOUNT_ID=0123456789abcdef0123456789abcdef\n' +
    'R2_BUCKET=fixture-host-media\nR2_ACCESS_KEY_ID=synthetic-r2-host-id\nR2_SECRET_ACCESS_KEY=synthetic-r2-host-secret=padded\n';
  writeFileSync(composeEnv, hostSettings);
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.org');
  git('add', '.');
  git('commit', '-qm', 'First release');
  git('init', '-q', '--bare', join(dir, 'origin'));
  git('remote', 'add', 'origin', join(dir, 'origin'));
  const advance = () => {
    git('commit', '--allow-empty', '-qm', 'Next release');
    git('push', '-q', 'origin', 'main');
    return git('rev-parse', 'HEAD');
  };
  git('push', '-q', 'origin', 'main');
  const first = git('rev-parse', 'HEAD');
  const rawHostKey = join(dir, 'host-key');
  execFileSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', rawHostKey]);
  const hostKey = readFileSync(rawHostKey + '.pub', 'utf8').trim();
  const sshHost = 'ssh.fixture.test';
  const env = {
    ...process.env, PATH: bin + ':' + process.env.PATH, FIXTURE_STATE: stateFile, FIXTURE_REMOTE_HOME: home,
    FIXTURE_NODE_MODULES: fileURLToPath(new URL('../node_modules', import.meta.url)),
    DEPLOY_SSH_HOST: sshHost, DEPLOY_SSH_USER: 'fixture', DEPLOY_SSH_KEY: 'synthetic-ssh-key',
    DEPLOY_SSH_KNOWN_HOSTS: sshHost + ' ' + hostKey, DEPLOY_SSH_PORT: '',
    API_ORIGIN: 'https://api.fixture.test', WEB_ORIGIN: 'https://web.fixture.test', MEDIA_ORIGIN: '',
    R2_ACCOUNT_ID: '', R2_BUCKET: '', R2_ACCESS_KEY_ID: '', R2_SECRET_ACCESS_KEY: '',
    VERCEL_ORG_ID: 'team_fixture', VERCEL_PROJECT_ID: 'prj_fixture', VERCEL_TOKEN: 'synthetic-vercel-token',
    VERCEL_AUTOMATION_BYPASS_SECRET: '',
  };
  writeFileSync(stateFile, JSON.stringify({ pages: {}, styles: {} }));
  const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
  const reader = { GHCR_PULL_USERNAME: 'fixture-reader', GHCR_PULL_TOKEN: 'ghp_FixtureReaderToken0123456789' };
  function release(sha, failure, expected, variables = {}) {
    writeFileSync(stateFile, JSON.stringify({ ...readState(), snapshotDir: undefined, stages: [], failure }));
    const result = spawnSync('bash', ['-x', 'scripts/release.sh'], {
      cwd: repo, env: { ...env, ...reader, RELEASE_SHA: sha,
        BILI_APP_PUBLICATION: JSON.stringify({ sourceSha: sha, platform: 'linux/arm64', unpackedBytes: 134217728, compressedBytes: 67108864,
          imageId: 'sha256:' + (readState().backend === sha ? '3' : '4').repeat(64), imageRef: 'ghcr.io/plutoless/bili-watch-party@sha256:' + sha.padEnd(64, '0') }),
        ...variables }, encoding: 'utf8',
    });
    const output = result.stdout + result.stderr;
    assert.equal(/synthetic-ssh-key|synthetic-vercel-token|synthetic-password|synthetic-r2-|synthetic-rtc-|ghp_FixtureReaderToken|a{32}|b{32}/.test(output), false,
      'Release output must exclude credential values');
    assert.ok(!output.includes(Buffer.from('fixture-reader:ghp_FixtureReaderToken0123456789').toString('base64')));
    assert.ok(!output.includes('rtc-ghcr-reader-v1'), 'Credential requests must not reach release logs');
    assert.equal(result.status, expected ? 1 : 0, output);
    if (expected) assert.match(output, expected);
    if (!expected) assert.equal(output.includes('Owned RTC verified'), Boolean(variables.BILI_RTC_RELEASE_APPROVAL_SHA256));
    assert.equal(readFileSync(composeEnv, 'utf8'), hostSettings);
    assert.ok(!readdirSync(conf).some(file => /^\.rtc-(inputs|ghcr)\./.test(file)), 'Private RTC inputs must be removed');
    const deployRoot = join(home, '.local/share/bili-watch-party-deploy');
    assert.ok(!existsSync(deployRoot) || !readdirSync(deployRoot).some(file => file.startsWith('.rtc-archive.')),
      'Private archive frame must be removed');
    return readState();
  }
  assert.deepEqual(release(first, '', /缺少生产发布配置 VERCEL_TOKEN/, { VERCEL_TOKEN: '' }).stages, []);
  assert.deepEqual(release(first, '', /R2.*完整/, {
    MEDIA_ORIGIN: 'https://media.fixture.test', R2_BUCKET: 'fixture-finished-media',
  }).stages, []);
  assert.deepEqual(release(first, '', /主机密钥配置/, { DEPLOY_SSH_PORT: '2222' }).stages, []);
  assert.deepEqual(release(first, 'host-key', /主机密钥校验失败/).stages, ['ssh-offline']);
  assert.deepEqual(release(first, 'ssh-offline', /SSH 不可达/).stages, ['ssh-offline']);
  assert.deepEqual(release(first, 'web-build', /网页构建失败/).stages, ['ssh-offline', 'web-build']);
  assert.equal(release(first, 'missing-style-build', /产物缺少网页样式/).backend, undefined);
  assert.equal(release(first, 'missing-rtc-build', /产物缺少 React 入口或 RTC 脚本/).backend, undefined);
  assert.equal(release(first, 'stage-web', /候选网页部署失败/).backend, undefined);
  assert.equal(release(first, 'stage-https', /候选网页 HTTPS/).backend, undefined);
  assert.equal(release(first, 'stage-pair', /候选网页 HTTPS/).backend, undefined);
  assert.equal(release(first, 'stage-style', /候选网页 HTTPS/).backend, undefined);
  assert.equal(release(first, 'stage-rtc', /候选网页 HTTPS/).backend, undefined);
  assert.equal(release(first, 'candidate-project', /候选网页不属于配置的项目/).backend, undefined);
  assert.equal(release(first, '', /Missing or mismatched CI App publication/, { BILI_APP_PUBLICATION: '{}' }).backend, undefined);
  const tooBig = JSON.stringify({ sourceSha: first, platform: 'linux/arm64', unpackedBytes: 99000000000, compressedBytes: 99000000000,
    imageId: 'sha256:' + '4'.repeat(64), imageRef: 'ghcr.io/plutoless/bili-watch-party@sha256:' + first.padEnd(64, '0') });
  // An unmeasurable image store fails closed before any pull, even on a large development machine.
  const noSpace = release(first, 'store-missing', /Insufficient image placement headroom/, { BILI_APP_PUBLICATION: tooBig });
  assert.ok(!noSpace.stages.includes('app-pull') && !noSpace.stages.includes('compose-up'));
  assert.equal(release(first, 'app-pull', /Approved application image pull failed/).backend, undefined);
  assert.equal(release(first, 'compose-up', /Compose 启动或健康检查失败/).liveId, undefined);
  let state = release(first, '', undefined, { ...reader, AGORA_APP_ID: 'a'.repeat(32), AGORA_APP_CERTIFICATE: 'b'.repeat(32) });
  assert.ok(state.stages.includes('app-pull') && !state.stages.includes('backend-build'));
  assert.equal(state.liveId, 'dpl_' + first);
  assert.equal(state.backend, first);
  assert.equal(state.r2EnvFile, null);
  const inventory = JSON.parse(readFileSync(join(state.backendDir, '.release-inventory.json'), 'utf8'));
  for (const input of ['web/src/main.tsx', 'scripts/build-web.js', 'scripts/release_cleanup.py']) {
    assert.equal(inventory[input], git('hash-object', join(state.backendDir, input)), input);
  }
  assert.ok(state.stages.indexOf('backend-https') < state.stages.indexOf('promote'));

  const second = advance();
  for (const [failure, diagnostic] of [['', null], ['alias-drift', /Live alias changed/],
    ['wrong-predecessor', /Approved web predecessor changed/], ['wrong-stage-marker', /候选网页 HTTPS/], ['not-ready', /未就绪/], ['candidate-project', /未就绪/]]) {
    writeFileSync(stateFile, JSON.stringify({ ...state, stages: [], failure }));
    const result = spawnSync('bash', ['scripts/release.sh', '--stage-web'], {
      cwd: repo, env: { ...env, RELEASE_SHA: second, DEPLOY_SSH_KEY: '', STAGE_PREDECESSOR: failure === 'wrong-predecessor' ? 'dpl_other' : state.liveId }, encoding: 'utf8',
    });
    assert.equal(result.status, diagnostic ? 1 : 0, result.stderr);
    assert.equal(result.stdout, diagnostic ? '' : 'dpl_' + second + '\n');
    if (diagnostic) assert.match(result.stderr, diagnostic);
    const staged = readState();
    assert.equal(staged.backend, first);
    assert.equal(staged.liveId, failure === 'alias-drift' ? 'dpl_foreign' : state.liveId);
    assert.equal(staged.stages.includes('stage-web'), failure !== 'wrong-predecessor');
    assert.ok(staged.stages.every(step => ['web-build', 'stage-web', 'stage-https', 'stage-pair',
      'stage-style', 'candidate-project'].includes(step)), JSON.stringify(staged.stages));
  }
  writeFileSync(stateFile, JSON.stringify(state));
  const custom = { DEPLOY_SSH_PORT: '2222', DEPLOY_SSH_KNOWN_HOSTS: '[ssh.fixture.test]:2222 ' + hostKey };
  assert.equal(release(second, 'app-pull', /Approved application image pull failed/, custom).backend, first);
  assert.equal(release(second, 'backend-https', /后台 HTTPS.*未切换/, custom).liveId, 'dpl_' + first);
  state = release(second, 'promote', /HTTP 403 \(forbidden\)[\s\S]*网页当前版本未确认/, custom);
  assert.equal(state.liveId, 'dpl_' + first);
  assert.equal(state.backend, second);
  state = release(second, 'live-https', /网页当前版本未确认/, custom);
  assert.ok(!state.stages.includes('restore-web'));
  assert.equal(state.liveId, 'dpl_' + second);
  state = release(second, 'live-pair', /网页当前版本未确认/, custom);
  assert.equal(state.liveId, 'dpl_' + second);
  assert.equal(state.backend, second);
  state = release(second, 'live-rtc', /网页当前版本未确认/, custom);
  assert.equal(state.liveId, 'dpl_' + second);
  assert.equal(state.backend, second);
  assert.equal(release(second, '', undefined, custom).liveId, 'dpl_' + second);
  const rtc = { BILI_RTC_RELEASE_APPROVAL_SHA256: '1'.repeat(64),
    AGORA_APP_ID: 'a'.repeat(32), AGORA_APP_CERTIFICATE: 'b'.repeat(32) };
  assert.deepEqual(release(second, '', /RTC signing configuration/, { ...rtc, AGORA_APP_CERTIFICATE: '' }).stages, []);
  state = release(second, '', /RTC release approval/, rtc);
  assert.equal(state.backend, second);
  assert.ok(!state.stages.includes('compose-up'));
  const approvalPath = join(conf, 'rtc-release.json');
  const bundleDir = join(dir, 'synthetic-rtc-bundle');
  mkdirSync(bundleDir);
  const digest = content => createHash('sha256').update(content).digest('hex');
  const rtcApproval = {
    release: second, project: 'existing-project', bundleDir,
    manifestSha256: 'cc20551bb9ae38de6b446fe6a44ff875f447cb0031c653c468e9e6bdb25c434a',
    rollback: { release: second, directory: state.backendDir, image: 'sha256:' + '3'.repeat(64),
      caddyImage: 'sha256:' + '5'.repeat(64),
      webDeployment: state.liveId, composeEnvSha256: digest(hostSettings), r2EnvSha256: null,
      roomsVolume: 'fixture-rooms', tlsVolume: 'fixture-tls' },
  };
  function approveRtc(approval) {
    const bytes = JSON.stringify(approval) + '\n\n';
    writeFileSync(approvalPath, bytes, { mode: 0o600 });
    return { ...rtc, BILI_RTC_RELEASE_APPROVAL_SHA256: digest(bytes) };
  }
  state = release(second, '', /does not match this release or rollback/,
    approveRtc({ ...rtcApproval, manifestSha256: '0'.repeat(64) }));
  assert.ok(!state.stages.includes('compose-up'));
  const dormantState = state;
  const approvedRtc = approveRtc(rtcApproval);
  state = release(second, '', /Missing or invalid RTC release approval/, rtc);
  assert.ok(!state.stages.includes('backend-build') && !state.stages.includes('compose-up'));
  for (const [failure, expected] of [
    ['rtc-media', /RTC rollback Compose identity or running media configuration does not match/],
    ['rtc-abi', /requires a Linux ARM64 deployment host/],
    ['rtc-rollback', /rollback image or live volume identity/],
    ['rtc-caddy-drift', /rollback image or live volume identity/],
    ['rtc-rollback-missing', /rollback image or live volume identity/],
    ['rtc-rollback-unhealthy', /rollback image or live volume identity/],
    ['rtc-rollback-paused', /rollback image or live volume identity/],
    ['rtc-runtime', /candidate release, entrypoint, loader, bundle or ABI verification failed/],
    ['rtc-image-release', /candidate release, entrypoint, loader, bundle or ABI verification failed/],
    ['rtc-entrypoint', /candidate release, entrypoint, loader, bundle or ABI verification failed/],
  ]) {
    state = release(second, failure, expected, approvedRtc);
    assert.equal(state.backendDir, rtcApproval.rollback.directory);
    assert.ok(!state.stages.includes('compose-up'));
  }
  state = release(second, 'rtc-running-dormant', /Running App does not match the verified owned RTC release/, approvedRtc);
  assert.ok(state.stages.includes('rtc-running') && !state.stages.includes('backend-https'));
  writeFileSync(stateFile, JSON.stringify(dormantState));
  state = release(second, 'rtc-approval-rotate', undefined, { ...approvedRtc, ...reader, rtc_verified_media: 'inherited-fixture' });
  assert.equal(state.stages.filter(stage => stage === 'rtc-approval-digest').length, 1);
  assert.ok(state.stages.includes('rtc-env-rotate'));
  assert.equal(JSON.stringify(state.runningMedia) === JSON.stringify(dormantState.runningMedia), true,
    'Changing the original host config after verification must not change enabled recreation');
  assert.ok(state.stages.includes('rtc-runtime') && state.stages.includes('compose-up'));
  assert.ok(state.stages.includes('rtc-running'), 'Same-SHA activation requires a private enabled-state readback');
  assert.ok(state.stages.indexOf('rtc-runtime') < state.stages.indexOf('compose-up'));
  assert.ok(!state.stages.includes('backend-build'), 'Same-SHA activation preserves the rollback image tag');
  assert.ok(!state.stages.includes('rtc-registry-login'), 'Legacy approval must not use the reader credential');
  assert.ok(!state.stages.includes('rtc-registry-reader-validation'), 'Legacy approval must not call the GitHub reader API');

  const registryApproval = {
    ...rtcApproval, bundleDir: undefined, manifestSha256: '6'.repeat(64),
    imageRef: 'ghcr.io/plutoless/bili-watch-party@sha256:' + '7'.repeat(64),
    imageId: 'sha256:' + '8'.repeat(64),
  };
  function registryRelease(failure, expected, approval = registryApproval, credentials = reader) {
    writeFileSync(stateFile, JSON.stringify(dormantState));
    const result = release(second, failure, expected, {
      ...approveRtc(approval), ...credentials, FIXTURE_GHCR_REF: registryApproval.imageRef,
    });
    assert.ok(!result.stages.includes('backend-build'));
    if (expected) {
      assert.equal(result.backendDir, dormantState.backendDir);
      assert.equal(result.runningImage, dormantState.runningImage);
      assert.equal(result.liveId, dormantState.liveId);
      assert.ok(!result.stages.includes('compose-up') && !result.stages.includes('promote'));
    }
    return result;
  }
  for (const approval of [
    { ...rtcApproval, imageRef: registryApproval.imageRef },
    { ...registryApproval, bundleDir },
    { ...registryApproval, imageId: undefined },
    { ...registryApproval, imageRef: undefined },
    { ...registryApproval, imageRef: 'ghcr.io/plutoless/bili-watch-party:latest' },
    { ...registryApproval, imageRef: registryApproval.imageRef.replace('bili-watch-party', 'another-package') },
  ]) {
    state = registryRelease('', /does not match this release or rollback/, approval);
    assert.ok(!state.stages.some(stage =>
      ['rtc-registry-reader-validation', 'rtc-registry-login', 'rtc-registry-pull', 'rtc-runtime'].includes(stage)));
  }
  for (const credentials of [{ GHCR_PULL_USERNAME: '', GHCR_PULL_TOKEN: '' }, { ...reader, GHCR_PULL_TOKEN: reader.GHCR_PULL_TOKEN + '\ninvalid' }]) {
    state = registryRelease('', /Private GHCR reader credential is unavailable/, registryApproval, credentials);
    assert.ok(!state.stages.includes('rtc-registry-reader-validation') && !state.stages.includes('rtc-registry-login'));
  }
  for (const boundary of ['account', 'repo', 'write', 'missing-scope', 'dupe-scope', 'status']) {
    state = registryRelease('rtc-registry-reader-' + boundary, /Private GHCR reader credential is unavailable/);
    assert.ok(state.stages.includes('rtc-registry-reader-validation'));
    assert.ok(!state.stages.includes('rtc-registry-login') && !state.stages.includes('rtc-registry-pull'));
  }
  state = registryRelease('rtc-registry-daemon', /GHCR pull does not target the deployment daemon/);
  assert.ok(!state.stages.includes('rtc-registry-reader-validation') && !state.stages.includes('rtc-registry-login'));
  state = registryRelease('rtc-registry-login', /Private GHCR login failed/);
  assert.ok(state.stages.includes('rtc-registry-login'));
  assert.ok(!state.stages.includes('rtc-registry-pull'));
  for (const [failure, expected] of [
    ['rtc-registry-pull', /Approved application image pull failed/],
    ...['digest', 'digest-missing', 'image', 'image-missing', 'platform'].map(part =>
      ['rtc-registry-' + part, /Pulled RTC image does not match the approved digest, image ID or Linux AMD64 platform/]),
  ]) {
    state = registryRelease(failure, expected);
    assert.ok(state.stages.includes('rtc-registry-pull') && !state.stages.includes('rtc-runtime'));
  }
  state = registryRelease('rtc-runtime', /candidate release, entrypoint, loader, bundle or ABI verification failed/);
  assert.ok(state.stages.includes('rtc-runtime'));
  state = registryRelease('rtc-registry-overlay', /RTC Compose image, entrypoint, bundle, rollback volumes or signing boundary/);
  assert.ok(state.stages.includes('rtc-runtime'));
  state = registryRelease('');
  const order = ['rtc-registry-reader-validation', 'rtc-registry-login', 'rtc-registry-pull', 'rtc-runtime', 'compose-up', 'rtc-running',
    'backend-https', 'promote', 'backend-https'];
  assert.deepEqual(state.stages.filter(stage => order.includes(stage)), order);
  assert.equal(state.runningImage, registryApproval.imageId);

  const third = advance();
  const mediaOrigin = 'https://media.fixture.test';
  const r2 = {
    MEDIA_ORIGIN: mediaOrigin, R2_ACCOUNT_ID: '0123456789abcdef0123456789abcdef',
    R2_BUCKET: 'fixture-finished-media', R2_ACCESS_KEY_ID: 'synthetic-r2-access+id',
    R2_SECRET_ACCESS_KEY: 'synthetic-r2-secret/with=padding',
  };
  assert.deepEqual(release(third, '', /R2.*格式无效/, { ...r2,
    R2_SECRET_ACCESS_KEY: 'synthetic-r2-invalid\nOVERRIDE=value',
  }).stages, []);
  state = release(third, '', /正式网页尚未允许 R2 媒体源/, r2);
  assert.equal(state.backend, second);
  assert.ok(!state.stages.includes('backend-build') && !state.stages.includes('stage-web'));

  assert.equal(release(third, 'missing-media-csp', /Vercel 产物未允许/, { MEDIA_ORIGIN: mediaOrigin }).backend, second);
  state = release(third, '', undefined, { VERCEL_ORG_ID: 'account_fixture', MEDIA_ORIGIN: mediaOrigin });
  assert.equal(state.liveId, 'dpl_' + third);
  assert.equal(state.r2EnvFile, null);
  assert.match(state.pages[state.liveId], /media-src https:\/\/api\.fixture\.test https:\/\/media\.fixture\.test/);

  assert.equal(release(third, 'inexact-rtc-media-csp', /Vercel 产物未允许/, { MEDIA_ORIGIN: mediaOrigin }).backend, third);
  assert.match(state.pages[state.liveId], /media\.fixture\.test blob:; worker-src/);

  const beforeActivation = state;
  const fourth = advance();
  // The backend may have published with its new configuration before HTTPS failed.
  state = release(fourth, 'backend-https', /后台 HTTPS.*未切换/, r2);
  assert.equal(state.backend, fourth);
  assert.equal(state.liveId, 'dpl_' + third);
  const { r2EnvFile: activationEnv, backendDir: activationDir } = state;
  assert.ok(existsSync(join(activationDir, '.ci-r2')));
  assert.ok(!existsSync(join(beforeActivation.backendDir, '.ci-r2')));
  const releases = dirname(activationDir);
  const releaseRoot = dirname(releases);
  const lock = join(releaseRoot, 'deploy.lock');
  writeFileSync(lock, 'existing fixture lock');
  chmodSync(releaseRoot, 0o755);
  state = release(fourth, '', /发布根目录.*0700/, r2);
  assert.ok(!state.stages.includes('backend-build'));
  assert.equal(readFileSync(lock, 'utf8'), 'existing fixture lock');
  chmodSync(releaseRoot, 0o700);
  chmodSync(releases, 0o755);
  state = release(fourth, '', /后台源码目录.*0700/, r2);
  assert.ok(!state.stages.includes('backend-build'));
  chmodSync(releases, 0o700);
  chmodSync(dirname(activationEnv), 0o755);
  state = release(fourth, '', /R2 配置目录.*0700/, r2);
  assert.ok(!state.stages.includes('backend-build'));
  chmodSync(dirname(activationEnv), 0o700);
  state = release(fourth, 'live-https', /网页当前版本未确认/, r2);
  assert.equal(state.backend, fourth);
  assert.equal(state.liveId, 'dpl_' + fourth);
  assert.ok(state.stages.indexOf('check-current-web') < state.stages.indexOf('app-pull'));
  const overlayContents = Object.entries(r2).map(([key, value]) => key + '=' + value + '\n').join('');
  const rollbackFile = state.r2EnvFile;
  assert.equal(statSync(rollbackFile).mode & 0o777, 0o600);
  assert.equal(readFileSync(rollbackFile, 'utf8') === overlayContents, true, 'App overlay must match the input');
  assert.ok(!state.pages[state.liveId].includes('synthetic-r2-'));

  state = release(fourth, '', undefined, r2);
  assert.equal(state.liveId, 'dpl_' + fourth);
  assert.notEqual(state.r2EnvFile, rollbackFile);
  assert.equal(readFileSync(state.r2EnvFile, 'utf8') === overlayContents, true);
  assert.equal(readFileSync(rollbackFile, 'utf8') === overlayContents, true);
  assert.ok(!state.pages[state.liveId].includes('synthetic-r2-'));

  state = release(fourth, '', undefined, { MEDIA_ORIGIN: mediaOrigin });
  assert.equal(state.r2EnvFile, null);
  git('checkout', '-q', '--detach', second);
  state = release(second);
  assert.equal(state.liveId, 'dpl_' + fourth);
  assert.equal(state.backend, fourth);
  assert.deepEqual(state.stages, []);

  git('checkout', '-q', 'main');
  writeFileSync(join(repo, 'public/style.css'), '/* Next runtime release */\n', { flag: 'a' });
  git('add', 'public/style.css');
  git('commit', '-qm', 'Queue runtime release');
  const queued = git('rev-parse', 'HEAD');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-qb', 'docs-after-runtime');
  writeFileSync(join(repo, 'README.md'), '# Updated operator instructions\n');
  git('add', 'README.md');
  git('commit', '-qm', 'Docs only');
  git('checkout', '-q', 'main');
  git('merge', '-q', '--no-ff', '-m', 'Land docs only', 'docs-after-runtime');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '--detach', queued);
  state = release(queued);
  assert.equal(state.liveId, 'dpl_' + queued);
  assert.equal(state.backend, queued);
  assert.ok(state.stages.indexOf('backend-https') < state.stages.indexOf('promote'));

  git('checkout', '-q', 'main');
  writeFileSync(join(repo, 'renamed.js'), '// Temporary runtime change\n');
  git('add', 'renamed.js');
  git('commit', '-qm', 'Runtime change');
  git('rm', '-q', 'renamed.js');
  git('commit', '-qm', 'Revert runtime change');
  git('push', '-q', 'origin', 'main');
  git('checkout', '-q', '--detach', queued);
  assert.deepEqual(release(queued).stages, [], 'A later runtime change still supersedes this release after its revert');

  git('checkout', '-q', 'main');
  const rtcRollback = advance();
  release(rtcRollback, '', undefined, { MEDIA_ORIGIN: mediaOrigin });
  const r2Rollback = release(rtcRollback, '', undefined, r2);
  const rtcNext = advance();
  const ciRtc = approveRtc({ ...rtcApproval, release: rtcNext,
    rollback: { ...rtcApproval.rollback, release: rtcRollback, directory: r2Rollback.backendDir,
      webDeployment: r2Rollback.liveId, r2EnvSha256: digest(readFileSync(r2Rollback.r2EnvFile)) },
  });
  const enabled = { ...r2, ...ciRtc };
  state = release(rtcNext, 'rtc-media', /running media configuration does not match/, enabled);
  assert.ok(!state.stages.includes('backend-build') && !state.stages.includes('compose-up'));
  state = release(rtcNext, '', /RTC rollback requires the retained compatible R2 configuration/,
    { ...enabled, R2_BUCKET: 'fixture-different-media' });
  assert.ok(!state.stages.includes('backend-build'));
  state = release(rtcNext, 'rtc-compose-image', /RTC Compose image, entrypoint, bundle/, enabled);
  assert.ok(state.stages.includes('rtc-runtime') && !state.stages.includes('compose-up'));
  state = release(rtcNext, 'rtc-running-image', /Running App does not match the verified owned RTC release/, enabled);
  assert.ok(state.stages.includes('rtc-running') && !state.stages.includes('promote'));
  writeFileSync(stateFile, JSON.stringify(r2Rollback));
  state = release(rtcNext, 'rtc-env-rotate', undefined, enabled);
  assert.ok(state.stages.includes('rtc-env-rotate'));
  assert.equal(JSON.stringify(state.runningMedia) === JSON.stringify(r2Rollback.runningMedia), true,
    'Changing the original CI R2 config after verification must not change enabled recreation');
  assert.ok(state.stages.indexOf('app-pull') < state.stages.indexOf('rtc-runtime'));
  assert.ok(state.stages.indexOf('rtc-runtime') < state.stages.indexOf('compose-up'));
  assert.ok(state.stages.indexOf('rtc-running') < state.stages.indexOf('backend-https'));
  assert.equal(state.probedImage, state.runningImage);
  assert.equal(state.liveId, 'dpl_' + rtcNext);
  assert.equal(readFileSync(r2Rollback.r2EnvFile, 'utf8'), overlayContents);
});

test('interrupted RTC deployment stops and a later approved release can proceed', t => {
  const root = mkdtempSync(join(tmpdir(), 'rtc-pair-recovery-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, file] of [['curl', 'release-command-fixture.js'], ['docker', 'rtc-pair-docker-fixture.js']]) {
    const target = join(root, name + '.js');
    copyFileSync('test/' + file, target);
    chmodSync(target, 0o700);
    symlinkSync(target, join(root, name));
  }
  const hostLib = join(root, '.local/lib/bili-watch-party');
  const approvals = join(root, '.config/bili-watch-party/rtc-pair-approvals');
  const journalRoot = join(root, '.local/share/bili-watch-party-deploy');
  for (const directory of [hostLib, approvals, journalRoot]) mkdirSync(directory, { recursive: true, mode: 0o700 });
  for (const file of ['release_cleanup.py', 'rtc_pair_host.py', 'rtc_pair_transport.py', 'rtc_pair_recovery.py']) {
    copyFileSync('scripts/' + file, join(hostLib, file));
  }
  copyFileSync('test/rtc-pair-rehearsal-host.py', join(hostLib, 'rtc-pair-rehearsal-host.py'));
  copyFileSync('test/rtc-pair-ssh-fixture.py', join(root, 'ssh'));
  chmodSync(join(root, 'ssh'), 0o700);
  let generation;
  let targetRevision;
  const tree = '7'.repeat(40);
  const commit = `tree ${tree}\nauthor Fixture <fixture@example.org> 1 +0000\ncommitter Fixture <fixture@example.org> 1 +0000\n\nCandidate\n`;
  const candidateSha = createHash('sha1').update('commit ' + Buffer.byteLength(commit) + '\0' + commit).digest('hex');
  const sha = digit => digit === '2' ? candidateSha : digit.repeat(40);
  const image = digit => 'sha256:' + digit.repeat(64);
  const manifest = '6'.repeat(64);
  const project = 'prj_fixture';
  const origin = 'https://web.fixture.test';
  function containers(revision, appImage) {
    return Object.fromEntries(['app', 'caddy'].map(name => {
      const app = name === 'app';
      const ref = app ? appImage : image('5');
      return [name, {
        Id: app ? 'a'.repeat(64) : 'b'.repeat(64), HostConfig: { NetworkMode: app ? 'bridge' : 'container:' + 'a'.repeat(64) },
        Image: ref, Path: app ? 'node' : 'caddy', Args: app ? ['/app/src/server.js'] : [],
        State: { Status: 'running', Health: { Status: 'healthy' } },
        Config: { Image: ref, Env: app ? ['RELEASE_SHA=' + revision, 'BILI_RTC_RUNTIME=owned',
          'BILI_RTC_RUNTIME_SHA256=' + manifest, 'HOST_PASSWORD=a$b'] : [], Labels: {
          'com.docker.compose.project': 'existing-project', 'com.docker.compose.service': name,
          'com.docker.compose.config-hash': app ? revision.padEnd(64, '0') : 'a'.repeat(64),
          'com.docker.compose.oneoff': 'False', 'com.docker.compose.container-number': '1',
          'com.docker.compose.project.config_files': '/fixture/compose.yaml', 'com.docker.compose.project.working_dir': '/fixture/' + revision,
        } },
        Mounts: [{ Destination: '/data', Type: 'volume', Name: app ? 'fixture-rooms' : 'fixture-tls', RW: true }],
      }];
    }));
  }
  const file = join(root, 'state');
  const save = state => writeFileSync(file, JSON.stringify(state));
  const read = () => JSON.parse(readFileSync(file));
  const run = (mode, gen = generation || '9'.repeat(64)) => spawnSync('python3', ['-B', 'test/rtc-pair-driver.py', root, mode, gen],
    { encoding: 'utf8', env: { PATH: root + ':' + process.env.PATH, FIXTURE_REMOTE_HOME: root, FIXTURE_STATE: file,
      ...(mode !== 'observe' && { VERCEL_TOKEN: 'synthetic-vercel-token' }), RELEASE_SHA: targetRevision ?? sha('2'), WEB_ORIGIN: origin, VERCEL_PROJECT_ID: project, VERCEL_ORG_ID: 'team_fixture' } });
  const checked = mode => {
    const result = run(mode);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const prior = containers(sha('1'), image('3'));
  const next = containers(sha('2'), image('8'));
  const registryRef = 'ghcr.io/plutoless/bili-watch-party@' + image('4');
  next.app.Config.Image = registryRef;
  const web = digit => ({ id: 'dpl_' + sha(digit), release: sha(digit), project, origin });
  const page = digit => '<meta name="watch-release" content="' + sha(digit) + '">';
  const initial = { backend: sha('1'), liveId: web('1').id, candidate: page('2'), pages: { [web('1').id]: page('1') },
    styles: {}, candidateStyle: '', stages: ['backend-https'], retained: prior, containers: prior };
  const config = JSON.stringify({ volumes: { rooms: { name: 'fixture-rooms' }, tls: { name: 'fixture-tls' } },
    services: { app: { image: prior.app.Image, environment: {
      RELEASE_SHA: sha('1'), BILI_RTC_RUNTIME: 'owned', BILI_RTC_RUNTIME_SHA256: manifest, HOST_PASSWORD: 'a$$b',
    }, volumes: [{ type: 'volume', source: 'rooms', target: '/data' }] },
    caddy: { image: prior.caddy.Image, network_mode: 'service:app', volumes: [{ type: 'volume', source: 'tls', target: '/data' }] } } });
  const path = join(root, 'rollback.json');
  writeFileSync(path, config, { mode: 0o600 });
  const digest = bytes => createHash('sha256').update(bytes).digest('hex');
  const intent = { snapshot: { path, sha256: digest(config), effective: digest(config + '\n') } };
  const qualified = { sourceSha: candidateSha, imageId: image('8'), manifestSha256: manifest,
    platform: 'linux/amd64', uid: 1000, positive: 'accepted', wrongDigest: 'refused', playbackReceipts: true };
  const published = { sourceSha: candidateSha, imageId: image('8'), manifestSha256: manifest,
    imageRef: registryRef, packageId: '123' };
  function receipt(data) {
    const bytes = JSON.stringify(data);
    const pin = digest(bytes);
    writeFileSync(join(approvals, pin), bytes, { mode: 0o600 });
    return pin;
  }
  intent.qualification = { tree, commit, qualified: receipt(qualified), published: receipt(published) };
  const successor = JSON.parse(config);
  successor.services.app.image = registryRef;
  successor.services.app.environment.RELEASE_SHA = candidateSha;
  const candidateConfig = JSON.stringify(successor);
  const candidatePath = join(root, 'candidate.json');
  writeFileSync(candidatePath, candidateConfig, { mode: 0o600 });
  intent.candidateSnapshot = { path: candidatePath, sha256: digest(candidateConfig), effective: digest(candidateConfig + '\n') };
  initial.successor = next;
  const intentPath = join(root, 'fixture-intent');
  writeFileSync(intentPath, JSON.stringify(intent));
  for (const [key, live, digit] of [['candidate', next, '2'], ['prior', prior, '1']]) {
    save({ ...initial, containers: live });
    intent[key] = { host: JSON.parse(checked('observe')), web: web(digit) };
  }
  writeFileSync(intentPath, JSON.stringify(intent));
  generation = digest(JSON.stringify(intent));
  writeFileSync(join(approvals, generation), JSON.stringify(intent), { mode: 0o600 });
  function expectRefusal(approved, reason) {
    const pin = receipt(approved);
    const before = read();
    const refused = run('prepare', pin);
    assert.equal(refused.status, 1, 'prepare must reject invalid admission evidence');
    assert.match(refused.stderr, reason);
    assert.equal(existsSync(join(journalRoot, 'rtc-pair.json')), false);
    assert.deepEqual(read().containers, before.containers);
    assert.equal(read().liveId, before.liveId);
    assert.deepEqual(read().stages.filter(s => ['promote', 'restore-web', 'restore-owned-compose'].includes(s)), []);
  }
  save(initial);
  for (const [field, value] of Object.entries({ sourceSha: sha('1'), imageId: image('3'),
    manifestSha256: '0'.repeat(64), platform: 'linux/arm64', playbackReceipts: false })) {
    const stale = receipt({ ...qualified, [field]: value });
    expectRefusal({ ...intent, qualification: { ...intent.qualification, qualified: stale } }, /Qualification mismatch/);
  }
  const wrongPublication = receipt({ ...published, imageRef: 'ghcr.io/plutoless/bili-watch-party@' + image('9') });
  expectRefusal({ ...intent, qualification: { ...intent.qualification, published: wrongPublication } }, /Publication mismatch/);
  expectRefusal({ ...intent, qualification: { ...intent.qualification, tree: sha('1') } }, /Source tree mismatch/);
  save({ ...initial, containers: next });
  expectRefusal(intent, /Predecessor drift/);
  const reused = structuredClone(prior);
  reused.caddy.Config.Labels['com.docker.compose.project.working_dir'] = '/fixture/older-release';
  save({ ...initial, containers: reused });
  const mixedIntent = structuredClone(intent);
  mixedIntent.prior.host.caddy.directory = '/fixture/older-release';
  const mixedBytes = JSON.stringify(mixedIntent);
  const mixedGeneration = digest(mixedBytes);
  writeFileSync(join(approvals, mixedGeneration), mixedBytes, { mode: 0o600 });
  const refused = run('prepare', mixedGeneration);
  assert.equal(refused.status, 1, 'prepare must reject a reused Caddy from another directory');
  assert.match(refused.stderr, /Rollback service directories differ/);
  assert.equal(existsSync(join(journalRoot, 'rtc-pair.json')), false);
  assert.deepEqual(read().containers, reused);
  assert.equal(read().liveId, initial.liveId);
  assert.ok(!read().stages.some(s => ['promote', 'restore-web', 'restore-owned-compose'].includes(s)));
  // A second authorized intent still cannot operate on the active journal.
  const otherBytes = JSON.stringify(intent, null, 2);
  const otherGeneration = digest(otherBytes);
  writeFileSync(join(approvals, otherGeneration), otherBytes, { mode: 0o600 });
  const journalFile = join(journalRoot, 'rtc-pair.json');
  save(initial);
  const lockFile = join(journalRoot, 'deploy.lock');
  if (!existsSync(lockFile)) writeFileSync(lockFile, '', { mode: 0o600 });
  writeFileSync(join(root, 'read-only-key'), '');
  assert.match(run('prepare').stderr, /Unsupported RTC pair operation/);
  assert.equal(run('wrong-release').status, 1);
  const missing = '/private/synthetic-rollback-path';
  const missingPin = receipt({ ...intent, snapshot: { ...intent.snapshot, path: missing } });
  const privateRefusal = run('compare', missingPin);
  assert.equal(privateRefusal.status, 1);
  assert.ok(!privateRefusal.stderr.includes(missing));
  const switched = structuredClone(intent);
  switched.candidate.host.app.mounts[0][2] = 'other-rooms';
  const switchedConfig = structuredClone(successor);
  switchedConfig.volumes.rooms.name = 'other-rooms';
  const switchedPath = join(root, 'different-rooms.json');
  const switchedBytes = JSON.stringify(switchedConfig);
  writeFileSync(switchedPath, switchedBytes, { mode: 0o600 });
  switched.candidateSnapshot = { path: switchedPath, sha256: digest(switchedBytes), effective: digest(switchedBytes + '\n') };
  assert.equal(run('compare', receipt(switched)).status, 1);
  checked('compare');
  save({ ...initial, extra: 'preview' });
  checked('compare');
  assert.equal(run('observe').status, 1);
  const driftedHash = structuredClone(prior);
  driftedHash.caddy.Config.Labels['com.docker.compose.config-hash'] = 'e'.repeat(64);
  save({ ...initial, containers: driftedHash });
  assert.equal(run('compare').status, 1);
  const replacement = structuredClone(prior);
  replacement.app.Id = 'd'.repeat(64);
  save({ ...initial, containers: replacement });
  assert.equal(run('compare').status, 1);
  replacement.caddy.HostConfig.NetworkMode = 'container:' + replacement.app.Id;
  save({ ...initial, containers: replacement });
  assert.equal(run('compare').status, 1);
  replacement.caddy.Config.Labels['com.docker.compose.config-hash'] = replacement.app.Id;
  save({ ...initial, containers: replacement });
  checked('compare');
  save({ ...initial, extra: 'replica' });
  assert.equal(run('compare').status, 1);
  // Docker retains the requested App ID even when Caddy is still in its pre-restart namespace.
  save({ ...initial, splitNamespace: true });
  assert.equal(run('compare').status, 1);
  save({ ...initial, restartDuringRead: true });
  assert.equal(run('compare').status, 1);
  const disconnected = structuredClone(prior);
  disconnected.caddy.HostConfig.NetworkMode = 'container:unrelated';
  save({ ...initial, extra: 'preview', containers: disconnected });
  assert.equal(run('compare').status, 1);
  save(initial);
  rmSync(join(root, 'read-only-key'));
  assert.equal(existsSync(journalFile), false);
  assert.deepEqual(read().containers, prior);
  checked('prepare');
  save({ ...initial, failure: 'partial-recreate' });
  assert.equal(run('recreate').status, 1);
  assert.equal(JSON.parse(readFileSync(journalFile)).phase, 'recreating');
  assert.deepEqual(read().stages.filter(stage => ['recreate', 'restore-owned-compose'].includes(stage)), ['recreate']);
  rmSync(journalFile);
  save(initial);
  checked('prepare');
  writeFileSync(join(root, 'lose-ssh-completion'), '');
  const lostRecreate = run('recreate');
  assert.equal(lostRecreate.status, 1);
  assert.match(lostRecreate.stderr, /Incomplete SSH frame/);
  assert.equal(JSON.parse(readFileSync(journalFile)).phase, 'recreated');
  const degraded = read();
  degraded.containers.app.State.Health.Status = 'unhealthy';
  save(degraded);
  assert.notEqual(run('recover').status, 0);
  assert.deepEqual(read().containers, degraded.containers);
  rmSync(journalFile);
  // A containerd daemon identifies the image by its registry manifest rather than the OCI config.
  const containerdNext = structuredClone(next);
  containerdNext.app.Image = registryRef.split('@')[1];
  const containerdIntent = structuredClone(intent);
  containerdIntent.candidate.host.app.image = containerdNext.app.Image;
  const containerdPin = receipt(containerdIntent);
  save({ ...initial, containerd: true, successor: containerdNext });
  for (const op of ['prepare', 'recreate']) {
    const result = run(op, containerdPin);
    assert.equal(result.status, 0, result.stderr);
  }
  assert.deepEqual(read().containers, containerdNext);
  rmSync(journalFile);
  for (const fault of ['promotion-response-lost', 'promotion-runner-lost', 'unapplied-timeout', 'promote']) {
    targetRevision = candidateSha;
    writeFileSync(intentPath, JSON.stringify(intent));
    generation = receipt(intent);
    save(initial);
    checked('prepare');
    const journal = join(journalRoot, 'rtc-pair.json');
    assert.equal(statSync(journal).mode & 0o777, 0o600);
    assert.match(run('recreate', otherGeneration).stderr, /Stale generation/);
    for (const overrides of [{ wrongImage: true }, { containers: reused }, { liveId: web('2').id }]) {
      save({ ...initial, ...overrides });
      const rejected = run('recreate');
      assert.equal(rejected.status, 1);
      assert.equal(read().stages.includes('recreate'), false);
      assert.equal(JSON.parse(readFileSync(journal)).phase, 'armed');
    }
    save(initial);
    checked('recreate');
    assert.deepEqual(read().containers, next);
    assert.deepEqual(read().stages.filter(stage => stage === 'recreate'), ['recreate']);
    save({ ...read(), failure: fault });
    const failed = run('promote');
    assert.ok(failed.status !== 0);
    const interrupted = read();
    const applied = fault.startsWith('promotion-');
    const servingWeb = applied ? intent.candidate.web : intent.prior.web;
    assert.equal(interrupted.liveId, servingWeb.id);
    assert.deepEqual(interrupted.containers, next);
    assert.equal(JSON.parse(readFileSync(journal)).phase, 'promoting');
    assert.notEqual(run('recover').status, 0);
    assert.deepEqual(read().stages.filter(s => s.startsWith('restore')), []);

    // A freshly qualified C can follow both B/B and B/A through the normal
    // compare, prepare, recreate and promote path. Keep B's journal in place.
    const fixCommit = commit.replace('Candidate', 'Fix');
    targetRevision = createHash('sha1').update('commit ' + Buffer.byteLength(fixCommit) + '\0' + fixCommit).digest('hex');
    const fixWeb = { ...servingWeb, release: targetRevision, id: 'dpl_' + targetRevision };
    const fixContainers = containers(targetRevision, image('9'));
    const fixRef = 'ghcr.io/plutoless/bili-watch-party@' + image('7');
    fixContainers.app.Config.Image = fixRef;
    const fixConfig = structuredClone(successor);
    fixConfig.services.app.image = fixRef;
    fixConfig.services.app.environment.RELEASE_SHA = targetRevision;
    const fixBytes = JSON.stringify(fixConfig);
    const fixPath = join(root, 'fix.json');
    writeFileSync(fixPath, fixBytes, { mode: 0o600 });
    const fixPlan = { ...intent, prior: { host: intent.candidate.host, web: servingWeb },
      snapshot: intent.candidateSnapshot, candidateSnapshot: { path: fixPath, sha256: digest(fixBytes), effective: digest(fixBytes + '\n') },
      qualification: { tree, commit: fixCommit,
        qualified: receipt({ ...qualified, sourceSha: targetRevision, imageId: image('9') }),
        published: receipt({ ...published, sourceSha: targetRevision, imageId: image('9'), imageRef: fixRef }) } };
    const fixState = { ...interrupted, retained: next, successor: fixContainers, failure: '',
      candidate: '<meta name="watch-release" content="' + targetRevision + '">' };
    writeFileSync(intentPath, JSON.stringify(fixPlan));
    save({ ...fixState, containers: fixContainers });
    fixPlan.candidate = { host: JSON.parse(checked('observe')), web: fixWeb };
    writeFileSync(intentPath, JSON.stringify(fixPlan));
    generation = receipt(fixPlan);
    save(fixState);
    for (const step of ['compare', 'prepare', 'recreate', 'promote']) checked(step);
    assert.equal(read().liveId, fixWeb.id);
    assert.deepEqual(read().containers, fixContainers);
    assert.equal(JSON.parse(readFileSync(journal)).phase, 'committed');
    rmSync(journal); // Reset the isolated fixture for the next independent failure.
  }
});
