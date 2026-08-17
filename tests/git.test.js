import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, existsSync, readdirSync, realpathSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import * as git from '../lib/git.js';

/** Create a scratch git repo with main + side branches and return { root, worktreeRoot }. */
function makeRepo() {
  const base = mkdtempSync(join(tmpdir(), 'gwb-test-'));
  const root = join(base, 'repo');
  execFileSync('git', ['init', '-q', '-b', 'main', root]);
  const run = (args, cwd = root) => execFileSync('git', args, { cwd, stdio: 'pipe' });
  run(['config', 'user.email', 't@t']);
  run(['config', 'user.name', 't']);
  writeFileSync(join(root, 'a.txt'), 'base');
  run(['add', '.']);
  run(['commit', '-qm', 'base']);
  run(['checkout', '-qb', 'dev']);
  writeFileSync(join(root, 'a.txt'), 'dev');
  run(['add', '.']);
  run(['commit', '-qm', 'dev work']);
  run(['checkout', '-q', 'main']);
  return { base, root };
}

test('capture: returns null outside a repo', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gwb-norepo-'));
  try {
    const info = await git.captureInfo(dir, 5);
    assert.equal(info, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('capture: full snapshot of branch/status/worktrees/log', async () => {
  const { base, root } = makeRepo();
  try {
    const info = await git.captureInfo(root, 5);
    assert.equal(info.root, realpathSync(root));
    assert.equal(info.branch, 'main');
    assert.deepEqual(info.branches.map((b) => b.name).sort(), ['dev', 'main']);
    assert.equal(info.commits.length, 1);
    assert.equal(info.worktrees.length, 1);
    assert.equal(info.worktrees[0].current, true);
    // dirty state
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(root, 'dirty.txt'), 'x');
    const dirty = await git.captureInfo(root, 5);
    assert.equal(dirty.status.untracked, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('switchBranch: clean switch works', async () => {
  const { base, root } = makeRepo();
  try {
    const result = await git.switchBranch(root, 'dev');
    assert.equal(result.ok, true);
    assert.ok(result.text.includes('dev'));
    const info = await git.captureInfo(root, 5);
    assert.equal(info.branch, 'dev');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('switchBranch: missing branch fails', async () => {
  const { base, root } = makeRepo();
  try {
    const result = await git.switchBranch(root, 'nope');
    assert.equal(result.ok, false);
    assert.ok(result.error.includes('no branch'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('switchBranch: dirty tree needs decision; stash mode works', async () => {
  const { base, root } = makeRepo();
  try {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(root, 'dirty.txt'), 'work');
    const blocked = await git.switchBranch(root, 'dev');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.needsDecision, 'dirty');
    assert.ok(blocked.options.includes('stash'));
    assert.ok(!blocked.options.includes('force')); // force gated off by default
    const withForce = await git.switchBranch(root, 'dev', { allowForce: true });
    assert.ok(withForce.options.includes('force'));

    const stashed = await git.switchBranch(root, 'dev', { mode: 'stash' });
    assert.equal(stashed.ok, true);
    const info = await git.captureInfo(root, 5);
    assert.equal(info.branch, 'dev');
    assert.equal(info.status.untracked, 0); // stashed away
    assert.equal(info.stashes.length, 1);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('switchBranch: force mode gated by allowForce', async () => {
  const { base, root } = makeRepo();
  try {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(root, 'dirty.txt'), 'work');
    const denied = await git.switchBranch(root, 'dev', { mode: 'force', allowForce: false });
    assert.equal(denied.ok, false);
    assert.ok(denied.error.includes('force switch is disabled'));
    const forced = await git.switchBranch(root, 'dev', { mode: 'force', allowForce: true });
    assert.equal(forced.ok, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('createBranch: new branch from HEAD', async () => {
  const { base, root } = makeRepo();
  try {
    const result = await git.createBranch(root, 'feat/new');
    assert.equal(result.ok, true);
    const info = await git.captureInfo(root, 5);
    assert.equal(info.branch, 'feat/new');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('createBranch: existing name refused; invalid name refused', async () => {
  const { base, root } = makeRepo();
  try {
    const dup = await git.createBranch(root, 'dev');
    assert.equal(dup.ok, false);
    assert.ok(dup.error.includes('already exists'));
    const bad = await git.createBranch(root, 'bad name');
    assert.equal(bad.ok, false);
    assert.ok(bad.error.includes('invalid branch name'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktree: add (new branch), list, remove with branch cleanup', async () => {
  const { base, root } = makeRepo();
  try {
    const added = await git.addWorktree(root, 'feat/wt', { template: '{parent}/{repo}-{branch}' });
    assert.equal(added.ok, true);
    const wtPath = join(base, 'repo-feat-wt');
    assert.ok(existsSync(wtPath));
    assert.ok(added.text.includes('Open a new DSH session'));

    const info = await git.captureInfo(root, 5);
    assert.equal(info.worktrees.length, 2);
    assert.ok(info.worktrees.some((w) => w.path === realpathSync(wtPath) && w.branch === 'feat/wt'));

    // current-branch worktree add refused
    const refused = await git.addWorktree(root, 'main');
    assert.equal(refused.ok, false);
    assert.ok(refused.error.includes('checked out in the current worktree') || refused.error.includes('already checked out'));

    // remove the worktree + its branch
    const removed = await git.removeWorktree(root, 'feat/wt', { deleteBranch: true });
    assert.equal(removed.ok, true);
    assert.ok(!existsSync(wtPath));
    assert.ok(removed.text.includes('deleted branch feat/wt'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktree: remove of current session cwd refused', async () => {
  const { base, root } = makeRepo();
  try {
    await git.addWorktree(root, 'feat/wt', { template: '{parent}/{repo}-{branch}' });
    const wtPath = join(base, 'repo-feat-wt');
    // simulate a session whose cwd is the worktree being removed
    const guarded = await git.removeWorktree(wtPath, 'feat/wt');
    assert.equal(guarded.ok, false);
    assert.ok(guarded.error.includes('working directory'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('worktree: dirty worktree removal needs force', async () => {
  const { base, root } = makeRepo();
  try {
    await git.addWorktree(root, 'feat/wt', { template: '{parent}/{repo}-{branch}' });
    const wtPath = join(base, 'repo-feat-wt');
    const { writeFileSync } = await import('node:fs');
    writeFileSync(join(wtPath, 'wip.txt'), 'wip');
    const blocked = await git.removeWorktree(root, 'feat/wt');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.needsDecision, 'dirty');
    const forced = await git.removeWorktree(root, 'feat/wt', { force: true, allowForce: true });
    assert.equal(forced.ok, true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('stash: push, list, pop round trip', async () => {
  const { base, root } = makeRepo();
  try {
    writeFileSync(join(root, 'a.txt'), 'changed');
    const pushed = await git.stash(root, 'push', { message: 'manual' });
    assert.equal(pushed.ok, true);
    const listed = await git.stash(root, 'list');
    assert.equal(listed.ok, true);
    assert.ok(listed.text.includes('stash@{0}'));
    const popped = await git.stash(root, 'pop');
    assert.equal(popped.ok, true);
    assert.equal(readFileSync(join(root, 'a.txt'), 'utf8'), 'changed');
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('log: returns recent commits', async () => {
  const { base, root } = makeRepo();
  try {
    const result = await git.log(root, 5);
    assert.equal(result.ok, true);
    assert.ok(result.text.includes('base'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// mergeBranch
// ---------------------------------------------------------------------------
test('mergeBranch: merges current branch into main', async () => {
  const { base, root } = makeRepo();
  try {
    // makeRepo leaves us on main with dev ahead
    execFileSync('git', ['checkout', '-q', 'dev'], { cwd: root });
    const result = await git.mergeBranch(root, 'main');
    assert.equal(result.ok, true);
    assert.ok(result.text.includes('merged dev into main'));
    // main now contains dev's commit
    execFileSync('git', ['checkout', '-q', 'main'], { cwd: root });
    const log = execFileSync('git', ['log', '--oneline', '-1'], { cwd: root, stdio: 'pipe' }).toString();
    assert.ok(log.includes('dev work'));
    // merging again is a no-op
    const again = await git.mergeBranch(root, 'dev', { mode: undefined });
    // current branch is main now; dev is the target and already contains main
    const second = await git.mergeBranch(root, 'dev');
    assert.equal(second.ok, true);
    assert.ok(second.text.includes('already merged'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('mergeBranch: missing target / same branch refused', async () => {
  const { base, root } = makeRepo();
  try {
    const missing = await git.mergeBranch(root, 'nope');
    assert.equal(missing.ok, false);
    assert.ok(missing.error.includes('no local branch'));
    const same = await git.mergeBranch(root, 'main');
    assert.equal(same.ok, false);
    assert.ok(same.error.includes('already on main'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test('mergeBranch: dirty target worktree needs decision; stash mode works', async () => {
  const { base, root } = makeRepo();
  try {
    await git.addWorktree(root, 'feat/wt', { template: '{parent}/{repo}-{branch}' });
    const wtPath = join(base, 'repo-feat-wt');
    // a real commit in the worktree branch so the merge has work to do
    writeFileSync(join(wtPath, 'feat.txt'), 'feat');
    execFileSync('git', ['add', '.'], { cwd: wtPath });
    execFileSync('git', ['commit', '-qm', 'feat work'], { cwd: wtPath });
    // dirty the main worktree, then merge from the feat worktree into main
    writeFileSync(join(root, 'dirty.txt'), 'wip');
    const blocked = await git.mergeBranch(wtPath, 'main');
    assert.equal(blocked.ok, false);
    assert.equal(blocked.needsDecision, 'dirty');
    const stashed = await git.mergeBranch(wtPath, 'main', { mode: 'stash' });
    assert.equal(stashed.ok, true);
    assert.ok(stashed.text.includes('merged feat/wt into main'));
    // the stash is in the main worktree
    const stashes = execFileSync('git', ['-C', root, 'stash', 'list'], { stdio: 'pipe' }).toString();
    assert.ok(stashes.includes('stash@{0}'));
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
