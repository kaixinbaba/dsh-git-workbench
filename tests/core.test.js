import test from 'node:test';
import assert from 'node:assert/strict';
import * as core from '../lib/core.js';

// ---------------------------------------------------------------------------
// parseStatusV2
// ---------------------------------------------------------------------------
test('parseStatusV2: clean tree', () => {
  const out = '# branch.oid abc\n# branch.head main\n';
  const s = core.parseStatusV2(out);
  assert.deepEqual(s, { staged: 0, unstaged: 0, untracked: 0, conflicts: 0, files: [] });
});

test('parseStatusV2: staged, unstaged, untracked, conflict', () => {
  const out = [
    '1 M. N... 100644 100644 100644 111111 222222 staged.txt',
    '1 .M N... 100644 100644 100644 222222 333333 modified.txt',
    '1 AM N... 100644 100644 100644 111111 333333 both.txt',
    '? newfile.txt',
    'u UU N... 100644 100644 100644 100644 111111 222222 333333 conflicted.txt',
  ].join('\0') + '\0';
  const s = core.parseStatusV2(out);
  assert.equal(s.staged, 2);      // M. and AM
  assert.equal(s.unstaged, 2);    // .M and AM
  assert.equal(s.untracked, 1);
  assert.equal(s.conflicts, 1);
  assert.equal(s.files.length, 5);
  assert.ok(s.files.some((f) => f.path === 'staged.txt' && f.x === 'M' && f.y === '.'));
  assert.ok(s.files.some((f) => f.path === 'conflicted.txt'));
});

test('parseStatusV2: rename entry consumes the following NUL field', () => {
  const out = ['2 R. N... 100644 100644 100644 111111 222222 R100 renamed.txt', 'original.txt', ''].join('\0');
  const s = core.parseStatusV2(out);
  assert.equal(s.staged, 1);
  assert.equal(s.files.length, 1);
  assert.equal(s.files[0].path, 'renamed.txt');
  assert.equal(s.files[0].origPath, 'original.txt');
});

// ---------------------------------------------------------------------------
// parseBranches / parseRemoteBranches
// ---------------------------------------------------------------------------
test('parseBranches: current marker and upstream', () => {
  const out = [
    'feat/x| |origin/feat/x|',
    'main|*|origin/main|[ahead 3, behind 1]',
  ].join('\n') + '\n';
  const branches = core.parseBranches(out);
  assert.equal(branches.length, 2);
  assert.equal(branches[0].name, 'feat/x');
  assert.equal(branches[0].current, false);
  assert.equal(branches[1].current, true);
  assert.equal(branches[1].upstream, 'origin/main');
  assert.equal(branches[1].track, '[ahead 3, behind 1]');
});

test('parseRemoteBranches: excludes origin/HEAD', () => {
  const out = 'origin/HEAD\norigin/main\norigin/feat/x\nupstream/dev\n';
  const remotes = core.parseRemoteBranches(out);
  assert.deepEqual(remotes, ['origin/main', 'origin/feat/x', 'upstream/dev']);
});

// ---------------------------------------------------------------------------
// parseWorktrees
// ---------------------------------------------------------------------------
test('parseWorktrees: main + linked + detached', () => {
  const out = [
    'worktree /home/u/repo',
    'HEAD 1111111',
    'branch refs/heads/main',
    '',
    'worktree /home/u/repo-feat',
    'HEAD 2222222',
    'branch refs/heads/feat/x',
    '',
    'worktree /home/u/repo-old',
    'HEAD 3333333',
    'detached',
    '',
  ].join('\n');
  const worktrees = core.parseWorktrees(out);
  assert.equal(worktrees.length, 3);
  assert.deepEqual(worktrees[0], { path: '/home/u/repo', head: '1111111', branch: 'main', detached: false });
  assert.deepEqual(worktrees[1].branch, 'feat/x');
  assert.equal(worktrees[2].detached, true);
  assert.equal(worktrees[2].branch, null);
});

// ---------------------------------------------------------------------------
// parseStashList
// ---------------------------------------------------------------------------
test('parseStashList: WIP on and On variants', () => {
  const out = [
    'stash@{0}: WIP on main: abc1234 fix wip',
    'stash@{1}: On feat/x: def5678 other work',
    'stash@{2}: WIP on dev: 9abc999 plain stash',
  ].join('\n') + '\n';
  const stashes = core.parseStashList(out);
  assert.equal(stashes.length, 3);
  assert.deepEqual(stashes[0], { id: 'stash@{0}', branch: 'main', message: 'abc1234 fix wip' });
  assert.deepEqual(stashes[1], { id: 'stash@{1}', branch: 'feat/x', message: 'def5678 other work' });
  assert.deepEqual(stashes[2], { id: 'stash@{2}', branch: 'dev', message: '9abc999 plain stash' });
});

// ---------------------------------------------------------------------------
// parseLog
// ---------------------------------------------------------------------------
test('parseLog: hashes, refs, subjects', () => {
  const out = [
    'abc1234| (HEAD -> main, origin/main)|fix thing',
    'def5678||previous work',
  ].join('\n') + '\n';
  const commits = core.parseLog(out);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].hash, 'abc1234');
  assert.ok(commits[0].refs.includes('HEAD -> main'));
  assert.equal(commits[1].refs, '');
  assert.equal(commits[1].subject, 'previous work');
});

// ---------------------------------------------------------------------------
// sanitizeBranchName
// ---------------------------------------------------------------------------
test('sanitizeBranchName: accepts safe names, rejects dangerous ones', () => {
  assert.equal(core.sanitizeBranchName('feat/x'), 'feat/x');
  assert.equal(core.sanitizeBranchName('  dev-1  '), 'dev-1');
  assert.equal(core.sanitizeBranchName(''), null);
  assert.equal(core.sanitizeBranchName('HEAD'), null);
  assert.equal(core.sanitizeBranchName('-bad'), null);
  assert.equal(core.sanitizeBranchName('bad..name'), null);
  assert.equal(core.sanitizeBranchName('has space'), null);
  assert.equal(core.sanitizeBranchName('evil;rm'), null);
  assert.equal(core.sanitizeBranchName('a@{x}'), null);
});

// ---------------------------------------------------------------------------
// resolveWorktreeDir
// ---------------------------------------------------------------------------
test('resolveWorktreeDir: template placeholders', () => {
  const dir = core.resolveWorktreeDir('/home/u/my-repo', '{parent}/{repo}-{branch}', 'feat/x');
  assert.equal(dir, '/home/u/my-repo-feat-x');
  const custom = core.resolveWorktreeDir('/home/u/my-repo', '/worktrees/{repo}/{branch}', 'dev');
  assert.equal(custom, '/worktrees/my-repo/dev');
});

// ---------------------------------------------------------------------------
// planSwitch
// ---------------------------------------------------------------------------
function makeInfo(overrides = {}) {
  return {
    root: '/home/u/repo',
    branch: 'main',
    head: 'abc1234',
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    status: { staged: 0, unstaged: 0, untracked: 0, conflicts: 0, files: [] },
    branches: [
      { name: 'main', current: true, upstream: 'origin/main', track: '' },
      { name: 'dev', current: false, upstream: null, track: '' },
    ],
    remoteBranches: ['origin/main', 'origin/remote-only'],
    worktrees: [{ path: '/home/u/repo', branch: 'main', current: true }],
    stashes: [],
    commits: [],
    ...overrides,
  };
}

test('planSwitch: clean switch', () => {
  const plan = core.planSwitch(makeInfo(), 'dev');
  assert.equal(plan.kind, 'ok');
  assert.equal(plan.name, 'dev');
});

test('planSwitch: same branch', () => {
  const plan = core.planSwitch(makeInfo(), 'main');
  assert.equal(plan.kind, 'same');
});

test('planSwitch: missing branch', () => {
  const plan = core.planSwitch(makeInfo(), 'nope');
  assert.equal(plan.kind, 'missing');
});

test('planSwitch: remote-only branch resolves', () => {
  const plan = core.planSwitch(makeInfo(), 'remote-only');
  assert.equal(plan.kind, 'ok');
  assert.equal(plan.remoteOnly, true);
});

test('planSwitch: dirty tree blocks without mode', () => {
  const info = makeInfo({ status: { staged: 1, unstaged: 0, untracked: 0, conflicts: 0, files: [{ path: 'a', x: 'M', y: '.' }] } });
  const plan = core.planSwitch(info, 'dev');
  assert.equal(plan.kind, 'dirty');
  assert.deepEqual(plan.options, ['stash', 'force', 'cancel']);
});

test('planSwitch: stash mode passes dirty tree', () => {
  const info = makeInfo({ status: { staged: 1, unstaged: 0, untracked: 0, conflicts: 0, files: [] } });
  const plan = core.planSwitch(info, 'dev', 'stash');
  assert.equal(plan.kind, 'ok');
});

test('planSwitch: conflicts always block', () => {
  const info = makeInfo({ status: { staged: 0, unstaged: 0, untracked: 0, conflicts: 2, files: [] } });
  const plan = core.planSwitch(info, 'dev', 'force');
  assert.equal(plan.kind, 'conflicts');
});

test('planSwitch: invalid name', () => {
  const plan = core.planSwitch(makeInfo(), 'bad name');
  assert.equal(plan.kind, 'invalid');
});

// ---------------------------------------------------------------------------
// planBranchCreate
// ---------------------------------------------------------------------------
test('planBranchCreate: new branch from HEAD', () => {
  const plan = core.planBranchCreate(makeInfo(), 'feat/new', undefined, undefined);
  assert.equal(plan.kind, 'ok');
  assert.equal(plan.name, 'feat/new');
  assert.equal(plan.from, null);
});

test('planBranchCreate: existing name', () => {
  const plan = core.planBranchCreate(makeInfo(), 'dev', undefined, undefined);
  assert.equal(plan.kind, 'exists');
});

test('planBranchCreate: missing base', () => {
  const plan = core.planBranchCreate(makeInfo(), 'feat/new', 'nope', undefined);
  assert.equal(plan.kind, 'fromMissing');
});

test('planBranchCreate: dirty tree with different base blocks', () => {
  const info = makeInfo({ status: { staged: 1, unstaged: 0, untracked: 0, conflicts: 0, files: [] } });
  const plan = core.planBranchCreate(info, 'feat/new', 'dev', undefined);
  assert.equal(plan.kind, 'dirty');
});

test('planBranchCreate: dirty tree from HEAD is fine', () => {
  const info = makeInfo({ status: { staged: 1, unstaged: 0, untracked: 0, conflicts: 0, files: [] } });
  const plan = core.planBranchCreate(info, 'feat/new', undefined, undefined);
  assert.equal(plan.kind, 'ok');
});

// ---------------------------------------------------------------------------
// planWorktreeAdd
// ---------------------------------------------------------------------------
test('planWorktreeAdd: new branch', () => {
  const plan = core.planWorktreeAdd(makeInfo(), 'feat/wt', undefined, '/home/u/repo-feat-wt', '{parent}/{repo}-{branch}');
  assert.equal(plan.kind, 'ok');
  assert.equal(plan.attach, false);
  assert.equal(plan.name, 'feat/wt');
});

test('planWorktreeAdd: existing branch attaches', () => {
  const plan = core.planWorktreeAdd(makeInfo(), 'dev', undefined, '/home/u/repo-dev', '{parent}/{repo}-{branch}');
  assert.equal(plan.kind, 'ok');
  assert.equal(plan.attach, true);
});

test('planWorktreeAdd: current branch refused', () => {
  const plan = core.planWorktreeAdd(makeInfo(), 'main', undefined, '/home/u/x', '{parent}/{repo}-{branch}');
  assert.equal(plan.kind, 'currentBranch');
});

test('planWorktreeAdd: branch checked out in another worktree refused', () => {
  const info = makeInfo({
    worktrees: [
      { path: '/home/u/repo', branch: 'main', current: true },
      { path: '/home/u/repo-dev', branch: 'dev', current: false },
    ],
  });
  const plan = core.planWorktreeAdd(info, 'dev', undefined, '/home/u/x', '{parent}/{repo}-{branch}');
  assert.equal(plan.kind, 'checkedOut');
});

// ---------------------------------------------------------------------------
// planWorktreeRemove
// ---------------------------------------------------------------------------
test('planWorktreeRemove: ok for linked worktree', () => {
  const info = makeInfo({
    worktrees: [
      { path: '/home/u/repo', branch: 'main', current: true },
      { path: '/home/u/repo-dev', branch: 'dev', current: false },
    ],
  });
  const plan = core.planWorktreeRemove(info, 'dev', '/home/u/repo');
  assert.equal(plan.kind, 'ok');
  assert.equal(plan.path, '/home/u/repo-dev');
});

test('planWorktreeRemove: main worktree refused', () => {
  const plan = core.planWorktreeRemove(makeInfo(), 'main', '/home/u/elsewhere');
  assert.equal(plan.kind, 'mainWorktree');
});

test('planWorktreeRemove: current session cwd takes precedence over main', () => {
  const plan = core.planWorktreeRemove(makeInfo(), 'main', '/home/u/repo');
  assert.equal(plan.kind, 'current');
});

test('planWorktreeRemove: current session cwd refused', () => {
  const info = makeInfo({
    worktrees: [
      { path: '/home/u/repo', branch: 'main', current: false },
      { path: '/home/u/repo-dev', branch: 'dev', current: false },
    ],
  });
  const plan = core.planWorktreeRemove(info, 'dev', '/home/u/repo-dev');
  assert.equal(plan.kind, 'current');
});

test('planWorktreeRemove: unknown target', () => {
  const plan = core.planWorktreeRemove(makeInfo(), 'nope', '/home/u/repo');
  assert.equal(plan.kind, 'missing');
});

// ---------------------------------------------------------------------------
// renderGitContext / renderAskInstruction / captureFingerprint
// ---------------------------------------------------------------------------
test('renderGitContext: includes branch, status, worktrees, stashes, commits', () => {
  const info = makeInfo({
    status: { staged: 1, unstaged: 2, untracked: 1, conflicts: 0, files: [{ path: 'a.txt', x: 'M', y: '.' }] },
    worktrees: [
      { path: '/home/u/repo', branch: 'main', current: true },
      { path: '/home/u/repo-dev', branch: 'dev', current: false },
    ],
    stashes: [{ id: 'stash@{0}', branch: 'main', message: 'wip' }],
    commits: [{ hash: 'abc1234', refs: '(HEAD -> main)', subject: 'fix' }],
  });
  const text = core.renderGitContext(info);
  assert.ok(text.includes('Branch: main'));
  assert.ok(text.includes('1 staged'));
  assert.ok(text.includes('2 modified'));
  assert.ok(text.includes('1 untracked'));
  assert.ok(text.includes('/home/u/repo-dev (dev)'));
  assert.ok(text.includes('stash@{0}'));
  assert.ok(text.includes('abc1234 (HEAD -> main) fix'));
});

test('renderAskInstruction: empty when only one choice', () => {
  const info = makeInfo({
    branches: [{ name: 'main', current: true, upstream: 'origin/main', track: '' }],
    worktrees: [],
  });
  assert.equal(core.renderAskInstruction(info), '');
});

test('renderAskInstruction: present with multiple choices', () => {
  const info = makeInfo({
    worktrees: [
      { path: '/home/u/repo', branch: 'main', current: true },
      { path: '/home/u/repo-dev', branch: 'dev', current: false },
    ],
  });
  const text = core.renderAskInstruction(info);
  assert.ok(text.includes('ask_user_question'));
  assert.ok(text.includes('git_workbench'));
  // all five option groups must be spelled out, never optional
  assert.ok(text.includes('Stay on main (skip)'));
  assert.ok(text.includes('Switch to branch dev'));
  assert.ok(text.includes('Create new branch'));
  assert.ok(text.includes('New worktree from a branch'));
  assert.ok(text.includes('Open worktree /home/u/repo-dev (dev)'));
});

test('captureFingerprint: stable and distinguishes changes', () => {
  const info = makeInfo();
  const same = makeInfo();
  const changed = makeInfo({ branch: 'dev' });
  assert.equal(core.captureFingerprint(info), core.captureFingerprint(same));
  assert.notEqual(core.captureFingerprint(info), core.captureFingerprint(changed));
  assert.equal(core.captureFingerprint(null), 'no-repo');
});

// ---------------------------------------------------------------------------
// detectMainBranch / planMerge / renderMergePolicy
// ---------------------------------------------------------------------------
test('detectMainBranch: main → master → develop precedence', () => {
  assert.equal(core.detectMainBranch(makeInfo()), 'main');
  const master = makeInfo({ branches: [{ name: 'master', current: true, upstream: null, track: '' }] });
  assert.equal(core.detectMainBranch(master), 'master');
  const develop = makeInfo({ branches: [{ name: 'develop', current: true, upstream: null, track: '' }] });
  assert.equal(core.detectMainBranch(develop), 'develop');
  const none = makeInfo({ branches: [{ name: 'feature', current: true, upstream: null, track: '' }] });
  assert.equal(core.detectMainBranch(none), null);
});

test('planMerge: ok with target worktree resolution', () => {
  const info = makeInfo({
    worktrees: [
      { path: '/home/u/repo', branch: 'main', current: true },
      { path: '/home/u/repo-dev', branch: 'dev', current: false },
    ],
  });
  const plan = core.planMerge(info, 'dev');
  assert.equal(plan.kind, 'ok');
  assert.equal(plan.name, 'dev');
  assert.equal(plan.current, 'main');
  assert.equal(plan.worktree.path, '/home/u/repo-dev');
});

test('planMerge: target not checked out anywhere', () => {
  const plan = core.planMerge(makeInfo(), 'dev');
  assert.equal(plan.kind, 'ok');
  assert.equal(plan.worktree, null);
});

test('planMerge: same branch / missing / detached / invalid', () => {
  assert.equal(core.planMerge(makeInfo(), 'main').kind, 'same');
  assert.equal(core.planMerge(makeInfo(), 'nope').kind, 'missing');
  assert.equal(core.planMerge(makeInfo({ branch: null }), 'dev').kind, 'detached');
  assert.equal(core.planMerge(makeInfo(), 'bad name').kind, 'invalid');
});

test('renderMergePolicy: empty on main branch or no candidates', () => {
  assert.equal(core.renderMergePolicy(makeInfo()), '');
  const noMain = makeInfo({ branches: [{ name: 'feature', current: true, upstream: null, track: '' }] });
  assert.equal(core.renderMergePolicy(noMain), '');
});

test('renderMergePolicy: full rule on a non-main branch', () => {
  const info = makeInfo({ branch: 'dev' });
  const text = core.renderMergePolicy(info);
  assert.ok(text.includes('git-workbench merge policy'));
  assert.ok(text.includes('action "merge", target "main"'));
  assert.ok(text.includes('Delete after merge'));
  assert.ok(text.includes('Keep for now'));
});
