/**
 * dsh-git-workbench git runner: child_process wrapper and guarded operations.
 *
 * All git execution goes through {@link runGit} (execFile with an args array —
 * never a shell), so user-supplied names cannot inject shell syntax. Write
 * operations consult the guardrail plans from core.js first and only proceed
 * when the requested mode is safe or explicitly chosen by the user.
 *
 * @module dsh-git-workbench/git
 */
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import * as core from './core.js';

/** Max bytes of stdout/stderr retained per command (prevent runaway). */
const MAX_OUTPUT_BYTES = 128 * 1024;

/**
 * Run one git command without a shell.
 * @param cwd - working directory for the command.
 * @param args - git arguments.
 * @param signal - optional cancellation signal.
 * @returns { ok, code, stdout, stderr }
 */
export function runGit(cwd, args, signal) {
  return new Promise((resolvePromise) => {
    const child = execFile('git', args, {
      cwd,
      signal,
      maxBuffer: MAX_OUTPUT_BYTES,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      if (error === null) {
        resolvePromise({ ok: true, code: 0, stdout: stdout.toString(), stderr: stderr.toString() });
        return;
      }
      const code = typeof error.code === 'number' ? error.code : 1;
      const out = error.stdout !== undefined ? String(error.stdout) : (stdout ?? '');
      const err = String(error.stderr ?? stderr ?? error.message);
      resolvePromise({ ok: false, code, stdout: out, stderr: err });
    });
  });
}

/**
 * Resolve a path and normalize symlinks (macOS /var → /private/var) so
 * comparisons between git-reported paths and session cwds stay consistent.
 */
function canonicalize(path) {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

/**
 * Detect whether cwd (or an ancestor) is inside a git work tree and find the
 * repository toplevel.
 * @param cwd - directory to probe.
 * @returns { repo, root } — root is the toplevel path when repo is true.
 */
export async function isRepo(cwd) {
  const result = await runGit(cwd, ['rev-parse', '--is-inside-work-tree', '--show-toplevel']);
  if (!result.ok) return { repo: false, root: null };
  const lines = result.stdout.split('\n').filter(Boolean);
  const inside = lines[0] === 'true';
  if (!inside) return { repo: false, root: null };
  return { repo: true, root: canonicalize(lines[1] ?? cwd) };
}

/**
 * Capture a full read-only snapshot of a repository's git state.
 * Returns null when cwd is not inside a git work tree.
 * @param cwd - session working directory.
 * @param logCount - how many recent commits to include.
 * @param signal - optional cancellation signal.
 */
export async function capture(cwd, logCount, signal) {
  const probe = await isRepo(cwd);
  if (!probe.repo) return null;
  const root = probe.root;

  // header: branch.oid / branch.head / branch.upstream / branch.ab
  // --branch is required for the '# branch.*' header lines in porcelain v2
  const status = await runGit(root, ['status', '--porcelain=v2', '-z', '--branch'], signal);
  const parsed = core.parseStatusV2(status.ok ? status.stdout : '');

  let branch = null;
  let head = '';
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  for (const line of (status.ok ? status.stdout : '').split('\0')) {
    if (line.startsWith('# branch.head ')) branch = line.slice('# branch.head '.length).trim() || null;
    else if (line.startsWith('# branch.oid ')) head = line.slice('# branch.oid '.length).trim().slice(0, 7);
    else if (line.startsWith('# branch.upstream ')) upstream = line.slice('# branch.upstream '.length).trim() || null;
    else if (line.startsWith('# branch.ab ')) {
      const [a, b] = line.slice('# branch.ab '.length).trim().split(/\s+/).map(Number);
      ahead = Number.isFinite(a) ? a : 0;
      behind = Number.isFinite(b) ? b : 0;
    }
  }

  const [branchesRes, remotesRes, worktreesRes, stashesRes, logRes] = await Promise.all([
    runGit(root, ['branch', '--format=%(refname:short)|%(HEAD)|%(upstream:short)|%(upstream:track)'], signal),
    runGit(root, ['branch', '-r', '--format=%(refname:short)'], signal),
    runGit(root, ['worktree', 'list', '--porcelain'], signal),
    runGit(root, ['stash', 'list'], signal),
    runGit(root, ['log', '-n', String(logCount ?? 5), '--pretty=format:%h|%d|%s'], signal),
  ]);

  const worktrees = core.parseWorktrees(worktreesRes.ok ? worktreesRes.stdout : '').map((w, index) => {
    const path = canonicalize(w.path);
    // porcelain lists the main worktree first
    return { ...w, path, main: index === 0, current: path === root };
  });

  return {
    root,
    branch,
    head,
    upstream,
    ahead,
    behind,
    status: parsed,
    branches: core.parseBranches(branchesRes.ok ? branchesRes.stdout : ''),
    remoteBranches: core.parseRemoteBranches(remotesRes.ok ? remotesRes.stdout : ''),
    worktrees,
    stashes: core.parseStashList(stashesRes.ok ? stashesRes.stdout : ''),
    commits: core.parseLog(logRes.ok ? logRes.stdout : ''),
  };
}

/** Human-readable description of the dirty-worktree decision options. */
function dirtyOptionsText() {
  return 'the working tree has uncommitted changes — pass mode "stash" to stash them first, mode "force" to discard them (force is disabled by default), or cancel';
}

/**
 * Switch to another branch (with dirty-tree guardrail).
 * @returns { ok, text } or { ok: false, needsDecision, options, text, error }
 */
export async function switchBranch(cwd, target, { mode, allowForce, signal } = {}) {
  const info = await capture(cwd, 5, signal);
  if (info === null) return { ok: false, error: 'not a git repository' };
  const plan = core.planSwitch(info, target, mode);
  if (plan.kind !== 'ok') {
    if (plan.kind === 'dirty') {
      return {
        ok: false,
        needsDecision: 'dirty',
        options: plan.options.filter((o) => o !== 'force' || allowForce),
        text: dirtyOptionsText(),
      };
    }
    return { ok: false, error: plan.reason };
  }
  const args = ['switch'];
  if (plan.remoteOnly) {
    const remoteRef = info.remoteBranches.find((r) => r.endsWith('/' + plan.name));
    args.push('--track', remoteRef ?? plan.name);
  } else {
    args.push(plan.name);
  }
  if (mode === 'force') {
    if (!allowForce) return { ok: false, error: 'force switch is disabled in settings; stash first or enable allowForceSwitch' };
    args.push('--force');
  }
  if (mode === 'stash' && core.isDirty(info.status)) {
    const stash = await runGit(info.root, ['stash', 'push', '-u', '-m', `dsh-git-workbench: pre-switch ${plan.name}`], signal);
    if (!stash.ok) return { ok: false, error: `stash failed: ${stash.stderr.trim() || 'unknown error'}` };
  }
  const result = await runGit(info.root, args, signal);
  if (!result.ok) {
    // git may have switched anyway; report honestly
    return { ok: false, error: `git switch failed: ${result.stderr.trim() || 'unknown error'}` };
  }
  const after = await capture(cwd, 5, signal);
  const notes = [];
  if (mode === 'stash') notes.push('uncommitted changes were stashed (git stash list to restore)');
  return {
    ok: true,
    text: `switched to ${plan.name}${notes.length > 0 ? ' — ' + notes.join('; ') : ''}${after !== null ? ' · ' + core.renderGitContext(after).split('\n').slice(1, 3).join(' · ') : ''}`,
  };
}

/**
 * Create a new branch and switch to it.
 */
export async function createBranch(cwd, name, from, { mode, allowForce, signal } = {}) {
  const info = await capture(cwd, 5, signal);
  if (info === null) return { ok: false, error: 'not a git repository' };
  const plan = core.planBranchCreate(info, name, from, mode);
  if (plan.kind !== 'ok') {
    if (plan.kind === 'dirty') {
      return { ok: false, needsDecision: 'dirty', options: plan.options.filter((o) => o !== 'force' || allowForce), text: dirtyOptionsText() };
    }
    return { ok: false, error: plan.reason };
  }
  if (plan.from !== null) {
    if (mode === 'force') {
      if (!allowForce) return { ok: false, error: 'force switch is disabled in settings' };
      const co = await runGit(info.root, ['checkout', '--force', plan.from], signal);
      if (!co.ok) return { ok: false, error: `checkout failed: ${co.stderr.trim() || 'unknown error'}` };
    } else if (mode === 'stash' && core.isDirty(info.status)) {
      const stash = await runGit(info.root, ['stash', 'push', '-u', '-m', `dsh-git-workbench: pre-branch ${plan.name}`], signal);
      if (!stash.ok) return { ok: false, error: `stash failed: ${stash.stderr.trim() || 'unknown error'}` };
    }
  }
  const args = ['switch', '-c', plan.name];
  if (plan.from !== null) args.push(plan.from);
  const result = await runGit(info.root, args, signal);
  if (!result.ok) return { ok: false, error: `git switch -c failed: ${result.stderr.trim() || 'unknown error'}` };
  const notes = [];
  if (plan.from !== null && mode === 'stash') notes.push('uncommitted changes were stashed');
  return { ok: true, text: `created and switched to branch ${plan.name}${plan.from !== null ? ` from ${plan.from}` : ''}${notes.length > 0 ? ' — ' + notes.join('; ') : ''}` };
}

/**
 * Add a worktree for a branch (new or existing) and report where it landed.
 */
export async function addWorktree(cwd, branch, { from, dir, template, signal } = {}) {
  const info = await capture(cwd, 5, signal);
  if (info === null) return { ok: false, error: 'not a git repository' };
  const target = dir !== undefined && dir !== null && dir !== ''
    ? resolve(dir)
    : core.resolveWorktreeDir(info.root, template, branch);
  const plan = core.planWorktreeAdd(info, branch, from, target, template);
  if (plan.kind !== 'ok') return { ok: false, error: plan.reason };
  if (existsSync(target)) {
    try {
      if (readdirSync(target).length > 0) {
        return { ok: false, error: `target directory exists and is not empty: ${target}` };
      }
    } catch {
      return { ok: false, error: `target exists and is not a directory: ${target}` };
    }
  }
  const args = ['worktree', 'add', target];
  if (plan.attach) {
    args.push(plan.name);
  } else {
    args.push('-b', plan.name);
    if (plan.from !== null) args.push(plan.from);
  }
  const result = await runGit(info.root, args, signal);
  if (!result.ok) return { ok: false, error: `git worktree add failed: ${result.stderr.trim() || 'unknown error'}` };
  return {
    ok: true,
    text: `worktree created at ${target} on branch ${plan.name}${plan.attach ? ' (attached to existing branch)' : plan.from !== null ? ` (new branch from ${plan.from})` : ' (new branch)'}. Open a new DSH session in that directory to develop there.`,
  };
}

/**
 * Merge the current branch into a target branch.
 *
 * Semantics: if the target is checked out in another worktree, the merge runs
 * inside that worktree (git merges are worktree-local); otherwise the target
 * is checked out here and merged. Dirty trees are guarded (stash / cancel).
 * @param cwd - session working directory.
 * @param target - branch to merge the current branch into.
 * @param opts - { mode, signal } — mode handles a dirty target worktree.
 * @returns { ok, text } or { ok: false, needsDecision, options, text, error }
 */
export async function mergeBranch(cwd, target, { mode, signal } = {}) {
  const info = await capture(cwd, 5, signal);
  if (info === null) return { ok: false, error: 'not a git repository' };
  const plan = core.planMerge(info, target);
  if (plan.kind !== 'ok') return { ok: false, error: plan.reason };

  const mergePath = plan.worktree !== null ? plan.worktree.path : info.root;

  // dirty check on the worktree where the merge will run
  const status = await runGit(mergePath, ['status', '--porcelain'], signal);
  const dirty = status.ok && status.stdout.trim().length > 0;
  if (dirty && mode !== 'stash') {
    return {
      ok: false,
      needsDecision: 'dirty',
      options: ['stash', 'cancel'],
      text: `${mergePath} has uncommitted changes — pass mode "stash" to stash them first, or cancel`,
    };
  }
  if (dirty && mode === 'stash') {
    const stash = await runGit(mergePath, ['stash', 'push', '-u', '-m', `dsh-git-workbench: pre-merge ${plan.current} → ${plan.name}`], signal);
    if (!stash.ok) return { ok: false, error: `stash failed: ${stash.stderr.trim() || 'unknown error'}` };
  }

  // already merged?
  const ancestry = await runGit(mergePath, ['merge-base', '--is-ancestor', plan.current, plan.name], signal);
  if (ancestry.ok) {
    return { ok: true, text: `branch ${plan.current} is already merged into ${plan.name} — nothing to merge` };
  }

  if (plan.worktree !== null) {
    // target checked out elsewhere → merge inside that worktree
    const result = await runGit(mergePath, ['merge', plan.current], signal);
    if (!result.ok) return { ok: false, error: `git merge failed: ${result.stderr.trim() || 'unknown error'}` };
    return { ok: true, text: `merged ${plan.current} into ${plan.name} (in worktree ${mergePath})` };
  }

  // target not checked out anywhere → switch here and merge
  const co = await runGit(info.root, ['checkout', plan.name], signal);
  if (!co.ok) return { ok: false, error: `git checkout ${plan.name} failed: ${co.stderr.trim() || 'unknown error'}` };
  const result = await runGit(info.root, ['merge', plan.current], signal);
  if (!result.ok) return { ok: false, error: `git merge failed: ${result.stderr.trim() || 'unknown error'}` };
  return { ok: true, text: `merged ${plan.current} into ${plan.name}` };
}

/**
 * Remove a worktree (guardrails: never the main worktree, never this
 * session's cwd; dirty trees need --force/force:true).
 */
export async function removeWorktree(cwd, target, { force, deleteBranch, allowForce, signal } = {}) {
  const info = await capture(cwd, 5, signal);
  if (info === null) return { ok: false, error: 'not a git repository' };
  // normalize symlinks so the session-cwd guard matches git-reported paths
  const plan = core.planWorktreeRemove(info, target, canonicalize(cwd));
  if (plan.kind !== 'ok') return { ok: false, error: plan.reason };
  const path = plan.path;

  // dirty check inside the target worktree
  const status = await runGit(path, ['status', '--porcelain'], signal);
  const dirty = status.ok && status.stdout.trim().length > 0;
  if (dirty && force !== true) {
    return { ok: false, needsDecision: 'dirty', options: ['force', 'cancel'], text: `${path} has uncommitted changes; pass force:true to remove anyway` };
  }
  if (dirty && force === true && !allowForce) {
    return { ok: false, error: 'force worktree removal is disabled in settings' };
  }
  const args = ['worktree', 'remove', path];
  if (force === true) args.push('--force');
  const result = await runGit(info.root, args, signal);
  if (!result.ok) return { ok: false, error: `git worktree remove failed: ${result.stderr.trim() || 'unknown error'}` };
  const notes = [];
  if (deleteBranch === true && plan.branch !== null && plan.branch !== undefined) {
    const del = await runGit(info.root, ['branch', '-d', plan.branch], signal);
    if (del.ok) notes.push(`deleted branch ${plan.branch}`);
    else notes.push(`branch ${plan.branch} kept (${del.stderr.trim().split('\n')[0] || 'not merged or already gone'})`);
  }
  return { ok: true, text: `removed worktree ${path}${notes.length > 0 ? ' — ' + notes.join('; ') : ''}` };
}

/**
 * Stash operations: push / list / pop / drop.
 */
export async function stash(cwd, action, { message, signal } = {}) {
  const info = await capture(cwd, 5, signal);
  if (info === null) return { ok: false, error: 'not a git repository' };
  const op = action ?? 'list';
  if (op === 'list') {
    const list = await runGit(info.root, ['stash', 'list'], signal);
    const entries = core.parseStashList(list.ok ? list.stdout : '');
    if (entries.length === 0) return { ok: true, text: 'no stashes' };
    return { ok: true, text: entries.map((e) => `${e.id}${e.branch ? ` (${e.branch})` : ''}: ${e.message}`).join('\n') };
  }
  if (op === 'push') {
    const args = ['stash', 'push', '-m', message ?? 'dsh-git-workbench: manual stash'];
    const result = await runGit(info.root, args, signal);
    if (!result.ok) return { ok: false, error: `git stash push failed: ${result.stderr.trim() || 'unknown error'}` };
    return { ok: true, text: 'changes stashed' };
  }
  if (op === 'pop' || op === 'drop') {
    // optional stash id: "pop stash@{1}" — the action parser passes id via message
    const id = message && /^stash@\{[0-9]+\}$/.test(message) ? message : 'stash@{0}';
    const result = await runGit(info.root, ['stash', op, id], signal);
    if (!result.ok) return { ok: false, error: `git stash ${op} ${id} failed: ${result.stderr.trim() || 'unknown error'}` };
    return { ok: true, text: `stash ${op} ${id}` };
  }
  return { ok: false, error: `unknown stash action: ${op} (push | list | pop | drop)` };
}

/**
 * Recent commit log.
 */
export async function log(cwd, count, signal) {
  const info = await capture(cwd, 5, signal);
  if (info === null) return { ok: false, error: 'not a git repository' };
  const n = Math.min(Math.max(Number(count) || 5, 1), 50);
  const result = await runGit(info.root, ['log', '-n', String(n), '--pretty=format:%h|%d|%s'], signal);
  if (!result.ok) return { ok: false, error: `git log failed: ${result.stderr.trim() || 'unknown error'}` };
  const entries = core.parseLog(result.stdout);
  if (entries.length === 0) return { ok: true, text: 'no commits yet' };
  return { ok: true, text: entries.map((e) => `${e.hash}${e.refs ? ` ${e.refs}` : ''} ${e.subject}`).join('\n') };
}

/** Status snapshot (rendered). */
export async function statusText(cwd, logCount, signal) {
  const info = await capture(cwd, logCount, signal);
  if (info === null) return { ok: false, error: 'not a git repository (session cwd)' };
  return { ok: true, text: core.renderGitContext(info) };
}

/** Convenience: capture + render (used by the pre-step injector). */
export async function captureInfo(cwd, logCount, signal) {
  return capture(cwd, logCount, signal);
}
