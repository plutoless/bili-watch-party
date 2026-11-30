import { execFileSync } from 'node:child_process';

const documents = new Set([
  'AGENTS.md',
  'README.md',
  'docs/production-release.md',
  'docs/r2-media.md',
]);
const sha = /^[0-9a-f]{40}$/;
const regularChange = /^:(?:100644|000000) (?:100644|000000) [0-9a-f]+ [0-9a-f]+ [AMD]$/;

function git(...args) {
  return execFileSync('git', args, { encoding: 'latin1', stdio: ['ignore', 'pipe', 'ignore'] });
}

function change(before, after) {
  // Disable rename detection so both paths of a move must be allowed.
  const diff = git('diff', '--raw', '-z', '--no-renames', '--no-ext-diff', '--no-textconv',
    '--ignore-submodules=none', before, after, '--');
  if (!diff) return 'empty change';
  const entries = diff.split('\0');
  for (let i = 0; i < entries.length - 1; i += 2) {
    if (!regularChange.test(entries[i]) || !documents.has(entries[i + 1])) {
      return 'change outside the regular Markdown allowlist';
    }
  }
  return '';
}

function firstParents(tip) {
  return git('rev-list', '--first-parent', tip).trimEnd().split('\n');
}

function mergedChange(event, landed, prHead) {
  if (event === 'workflow_dispatch') return 'manual release';
  if (event !== 'pull_request_target' || !sha.test(landed) || !sha.test(prHead)) {
    return 'missing or invalid merge revisions';
  }
  if (!firstParents('refs/remotes/origin/main').includes(landed)) return 'merge is off main’s first-parent history';
  const [commit, before, second, ...others] = git('rev-list', '--parents', '-n', '1', landed).trimEnd().split(' ');
  // For a squash or rebase the closed event identifies the landed tip, but
  // its Git parents do not prove where the PR began on main.
  if (commit !== landed || !before || second !== prHead || others.length) return 'unproven merge boundary';
  return change(before, landed);
}

function interveningChanges(release, main) {
  if (!sha.test(release) || !sha.test(main)) return 'missing or invalid main revisions';
  if (release === main) return '';
  const chain = firstParents(main);
  const boundary = chain.indexOf(release);
  if (boundary < 0) return 'release is off main’s first-parent history';
  for (let i = 0; i < boundary; i++) {
    const reason = change(chain[i + 1], chain[i]);
    if (reason) return reason;
  }
  return '';
}

const [mode, ...inputs] = process.argv.slice(2);
try {
  const reason = mode === 'merged-pr' ? mergedChange(...inputs) :
    mode === 'intervening' ? interveningChanges(...inputs) : 'unknown classifier mode';
  if (reason) {
    console.log(`Release comparison: ${reason}.`);
    process.exitCode = 1;
  } else {
    console.log('Release comparison: verified docs-only changes.');
  }
} catch {
  console.log('Release comparison: Git evidence unavailable.');
  process.exitCode = 2;
}
