/**
 * dsh-git-workbench core: pure parsing, rendering, and guardrail planning.
 *
 * Everything in this module is a function of its inputs (git command stdout
 * strings, the captured info object, request parameters) — no process calls,
 * no I/O — so it stays unit-testable without a git repository.
 *
 * @module dsh-git-workbench/core
 */

/**
 * Parse `git status --porcelain=v2 -z` output into a compact summary.
 * Header lines (# branch.oid / branch.head / branch.upstream / branch.ab)
 * are ignored here; they are consumed by {@link captureHeaders} in git.js.
 * @param stdout - raw porcelain v2 output (NUL-separated records).
 * @returns counts plus the (capped) changed file list.
 */
export function parseStatusV2(stdout) {
  if (stdout.length === 0) {
    return { staged: 0, unstaged: 0, untracked: 0, conflicts: 0, files: [] };
  }
  const tokens = stdout.split('\0');
  let staged = 0;
  let unstaged = 0;
  let untracked = 0;
  let conflicts = 0;
  const files = [];
  for (let i = 0; i < tokens.length; i++) {
    const record = tokens[i];
    if (record.length === 0) continue;
    const code = record[0];
    if (code === '?') {
      untracked++;
      files.push({ path: record.slice(2), x: '?', y: '?' });
      continue;
    }
    if (code === '#') continue; // header line
    const fields = record.split(' ');
    let x = '';
    let y = '';
    let path = '';
    if (code === 'u') {
      // u XY sub m1 m2 m3 mW h1 h2 h3 path
      conflicts++;
      x = fields[1]?.[0] ?? 'U';
      y = fields[1]?.[1] ?? 'U';
      path = fields.slice(10).join(' ') ?? '';
      files.push({ path, x, y });
      continue;
    } else if (code === '1' || code === '2') {
      // 1 XY sub mH mI mW hH hI path   |   2 ... Xscore path (orig follows)
      x = fields[1]?.[0] ?? '.';
      y = fields[1]?.[1] ?? '.';
      if (code === '1') path = fields.slice(8).join(' ');
      else path = fields.slice(9).join(' ');
      if (code === '2' && i + 1 < tokens.length) {
        // with -z the original path is the next NUL field
        if (x !== '.' && x !== '?' && x !== '!') staged++;
        if (y !== '.' && y !== '?' && y !== '!') unstaged++;
        files.push({ path, x, y, origPath: tokens[i + 1] });
        i++;
        continue;
      }
    }
    if (x !== '.' && x !== '?' && x !== '!') staged++;
    if (y !== '.' && y !== '?' && y !== '!') unstaged++;
    files.push({ path, x, y });
  }
  return { staged, unstaged, untracked, conflicts, files };
}

/**
 * Parse `git branch --format=%(refname:short)|%(HEAD)|%(upstream:short)|%(upstream:track)`.
 * @param stdout - one branch per line.
 * @returns [{ name, current, upstream, track }]
 */
export function parseBranches(stdout) {
  if (stdout.length === 0) return [];
  return stdout.split('\n').filter(Boolean).map((line) => {
    const [name, head, upstream, track] = line.split('|');
    return {
      name,
      current: head === '*',
      upstream: upstream || null,
      track: track || '',
    };
  });
}

/**
 * Parse `git branch -r --format=%(refname:short)` output.
 * @param stdout - remote branch lines (origin/main, origin/HEAD → ...).
 * @returns remote branch names, excluding the origin/HEAD symbolic ref.
 */
export function parseRemoteBranches(stdout) {
  if (stdout.length === 0) return [];
  return stdout.split('\n').filter(Boolean)
    .filter((name) => !/\/HEAD$/.test(name));
}

/**
 * Parse `git worktree list --porcelain` output.
 * Blocks separated by blank lines:
 *   worktree <path> / HEAD <sha> / branch refs/heads/<name> | detached
 * @param stdout - porcelain worktree list.
 * @returns [{ path, head, branch, detached }]
 */
export function parseWorktrees(stdout) {
  if (stdout.length === 0) return [];
  return stdout.split(/\n\n+/).filter((block) => block.trim().length > 0).map((block) => {
    let path = '';
    let head = '';
    let branch = null;
    let detached = false;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch refs/heads/')) branch = line.slice('branch refs/heads/'.length).trim();
      else if (line === 'detached') detached = true;
    }
    return { path, head, branch, detached };
  });
}

/**
 * Parse `git stash list` output.
 * @param stdout - "stash@{N}: WIP on <branch>: <message>" lines.
 * @returns [{ id, branch, message }]
 */
export function parseStashList(stdout) {
  if (stdout.length === 0) return [];
  return stdout.split('\n').filter(Boolean).map((line) => {
    const id = line.slice(0, line.indexOf(': '));
    let rest = line.slice(line.indexOf(': ') + 2);
    let branch = null;
    for (const prefix of ['WIP on ', 'On ']) {
      if (rest.startsWith(prefix)) {
        rest = rest.slice(prefix.length);
        const sep = rest.indexOf(': ');
        if (sep >= 0) {
          branch = rest.slice(0, sep);
          rest = rest.slice(sep + 2);
        }
        break;
      }
    }
    return { id, branch, message: rest };
  });
}

/**
 * Parse `git log --pretty=format:%h|%d|%s` output.
 * @param stdout - one commit per line.
 * @returns [{ hash, refs, subject }]
 */
export function parseLog(stdout) {
  if (stdout.length === 0) return [];
  return stdout.split('\n').filter(Boolean).map((line) => {
    const parts = line.split('|');
    return {
      hash: parts[0] ?? '',
      refs: (parts[1] ?? '').trim(),
      subject: parts.slice(2).join('|'),
    };
  });
}

/** Stable digest of the volatile parts of a captured info object (for dedupe). */
export function captureFingerprint(info) {
  if (info === null) return 'no-repo';
  return JSON.stringify({
    root: info.root,
    branch: info.branch,
    head: info.head,
    upstream: info.upstream,
    ahead: info.ahead,
    behind: info.behind,
    status: info.status,
    branches: info.branches.map((b) => [b.name, b.current]),
    worktrees: info.worktrees.map((w) => [w.path, w.branch]),
    stashes: info.stashes.map((s) => s.id),
    commits: info.commits.map((c) => c.hash),
  });
}

/** Whether the working tree has any local change the user might lose. */
export function isDirty(status) {
  return status.staged > 0 || status.unstaged > 0 || status.untracked > 0 || status.conflicts > 0;
}

/**
 * Render the compact git context block injected into the conversation.
 * @param info - captured git info (see git.js capture()).
 * @returns multi-line context text.
 */
export function renderGitContext(info) {
  const lines = [];
  lines.push('<git-workbench context>');
  const branch = info.branch === null ? `detached at ${info.head}` : info.branch;
  let branchLine = `Repo: ${info.root} · Branch: ${branch}`;
  if (info.branch !== null && info.upstream !== null) {
    const parts = [];
    if (info.ahead > 0) parts.push(`ahead ${info.ahead}`);
    if (info.behind > 0) parts.push(`behind ${info.behind}`);
    branchLine += parts.length > 0
      ? ` (${parts.join(', ')} of ${info.upstream})`
      : ` (up to date with ${info.upstream})`;
  }
  lines.push(branchLine);
  const s = info.status;
  const statusParts = [];
  if (s.conflicts > 0) statusParts.push(`${s.conflicts} conflict${s.conflicts > 1 ? 's' : ''}`);
  if (s.staged > 0) statusParts.push(`${s.staged} staged`);
  if (s.unstaged > 0) statusParts.push(`${s.unstaged} modified`);
  if (s.untracked > 0) statusParts.push(`${s.untracked} untracked`);
  lines.push(statusParts.length > 0 ? `Worktree: ${statusParts.join(', ')}` : 'Worktree: clean');
  if (s.files.length > 0) {
    lines.push('Changed files:');
    for (const f of s.files.slice(0, 8)) lines.push(`  ${f.path}`);
    if (s.files.length > 8) lines.push(`  … and ${s.files.length - 8} more`);
  }
  if (info.worktrees.length > 0) {
    lines.push('Worktrees:');
    for (const w of info.worktrees) {
      lines.push(`  ${w.path} (${w.branch ?? 'detached'})${w.current ? ' ← current' : ''}`);
    }
  }
  if (info.stashes.length > 0) {
    lines.push('Stashes:');
    for (const st of info.stashes.slice(0, 5)) {
      lines.push(`  ${st.id}${st.branch ? ` (${st.branch})` : ''}: ${st.message}`);
    }
  }
  if (info.commits.length > 0) {
    lines.push('Recent commits:');
    for (const c of info.commits.slice(0, 5)) {
      lines.push(`  ${c.hash}${c.refs ? ` ${c.refs}` : ''} ${c.subject}`);
    }
  }
  lines.push('</git-workbench context>');
  return lines.join('\n');
}

/**
 * Render the one-time new-session instruction asking the user which
 * branch/worktree to develop in. The agent acts on it with
 * ask_user_question + the git_workbench tool.
 * @param info - captured git info.
 * @returns instruction text (empty when there is nothing to choose between).
 */
export function renderAskInstruction(info) {
  const choices = info.branches.length + info.worktrees.length;
  if (choices <= 1) return '';
  const otherBranches = info.branches.filter((b) => !b.current);
  const otherWorktrees = info.worktrees.filter((w) => !w.current);
  const branchLabels = otherBranches.length > 0
    ? otherBranches.map((b) => `"Switch to branch ${b.name}"`).join(', ')
    : '(none besides the current branch)';
  const worktreeLabels = otherWorktrees.length > 0
    ? otherWorktrees.map((w) => `"Open worktree ${w.path} (${w.branch ?? 'detached'})"`).join(', ')
    : '(none)';
  return [
    'git-workbench: this session is in a git repository with multiple branches/worktrees.',
    'Once, at the start of this session, ask the user which environment to develop in, using the ask_user_question tool',
    '(single question, id "git-workbench-env"). Include EXACTLY these options, in this order — never omit, merge, or rename them',
    '(you may write each option\'s description in the user\'s language):',
    `  1. "Stay on ${info.branch ?? 'current HEAD'} (skip)" — recommended when already correct; skip keeps the current environment`,
    `  2. Switch options — one per other local branch: ${branchLabels}`,
    '  3. "Create new branch…" — the user types a branch name (custom input)',
    '  4. "New worktree from a branch…" — the user types a branch name (custom input); the worktree is created in a sibling directory',
    `  5. Worktree options — one per existing non-current worktree: ${worktreeLabels}`,
    'After the user answers, perform the chosen action with the git_workbench tool (action: switch | branch | worktree_add | worktree_remove),',
    'asking follow-up questions if the tool reports a decision is needed (e.g. dirty worktree).',
    'If the user picks "New worktree from a branch…", create the worktree with git_workbench worktree_add and tell the user to open a new session in the created directory.',
    'If the user says to skip, declines, or is already mid-task, do NOT ask again this session.',
  ].join('\n');
}

/** Sanitize a user-supplied branch name; returns null when invalid. */
export function sanitizeBranchName(name) {
  if (typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 255) return null;
  if (/[ ~^:?*[\\;$&|<>]/.test(trimmed)) return null;
  if (trimmed.startsWith('-') || trimmed.startsWith('.') || trimmed.endsWith('.') || trimmed.endsWith('/')) return null;
  if (trimmed.includes('..') || trimmed.includes('@{') || trimmed.includes('//')) return null;
  if (trimmed === 'HEAD') return null;
  return trimmed;
}

/**
 * Resolve the target directory for a new worktree from the configured
 * template. Supports {parent}, {repo}, {branch} placeholders.
 * @param root - repository toplevel path.
 * @param template - template string, e.g. '{parent}/{repo}-{branch}'.
 * @param branch - (sanitized) branch name.
 * @returns resolved absolute path.
 */
export function resolveWorktreeDir(root, template, branch) {
  const parent = root.slice(0, root.lastIndexOf('/'));
  const repo = root.slice(root.lastIndexOf('/') + 1);
  const safeBranch = branch.replace(/\//g, '-');
  const effective = (template ?? '').includes('{')
    ? template
    : '{parent}/{repo}-{branch}';
  return effective
    .replaceAll('{parent}', parent)
    .replaceAll('{repo}', repo)
    .replaceAll('{branch}', safeBranch);
}

/**
 * Guardrail plan for switching to another branch.
 * @param info - captured git info.
 * @param target - branch name to switch to.
 * @param mode - requested dirty-tree handling: 'stash' | 'force' | undefined.
 * @returns plan object; { kind: 'ok' | 'same' | 'missing' | 'dirty' | 'conflicts', ... }
 */
export function planSwitch(info, target, mode) {
  const name = sanitizeBranchName(target);
  if (name === null) return { kind: 'invalid', reason: `invalid branch name: ${String(target)}` };
  if (info.branch === name) return { kind: 'same', reason: `already on ${name}` };
  const local = info.branches.find((b) => b.name === name);
  const remote = (info.remoteBranches ?? []).some((r) => r.endsWith('/' + name));
  if (!local && !remote) return { kind: 'missing', reason: `no branch named ${name} (local or remote)` };
  if (info.status.conflicts > 0) {
    return { kind: 'conflicts', reason: `${info.status.conflicts} unmerged conflict(s) block switching; resolve them first` };
  }
  if (isDirty(info.status) && mode !== 'stash' && mode !== 'force') {
    return {
      kind: 'dirty',
      reason: 'working tree has uncommitted changes',
      options: ['stash', 'force', 'cancel'],
    };
  }
  return { kind: 'ok', name, remoteOnly: !local && remote };
}

/**
 * Guardrail plan for creating a new branch (optionally from another base).
 * @param info - captured git info.
 * @param name - new branch name.
 * @param from - optional base branch.
 * @param mode - dirty-tree handling when `from` requires a checkout.
 * @returns plan object.
 */
export function planBranchCreate(info, name, from, mode) {
  const safe = sanitizeBranchName(name);
  if (safe === null) return { kind: 'invalid', reason: `invalid branch name: ${String(name)}` };
  if (info.branches.some((b) => b.name === safe)) return { kind: 'exists', reason: `branch ${safe} already exists` };
  if (from !== undefined && from !== null && from !== '') {
    const base = sanitizeBranchName(from);
    if (base === null) return { kind: 'invalid', reason: `invalid base branch: ${String(from)}` };
    const local = info.branches.some((b) => b.name === base);
    const remote = (info.remoteBranches ?? []).some((r) => r.endsWith('/' + base));
    if (!local && !remote) return { kind: 'fromMissing', reason: `base branch ${base} not found` };
    if (info.status.conflicts > 0) {
      return { kind: 'conflicts', reason: 'unmerged conflicts block the checkout to the base branch' };
    }
    if (base !== info.branch && isDirty(info.status) && mode !== 'stash' && mode !== 'force') {
      return { kind: 'dirty', reason: 'working tree has uncommitted changes', options: ['stash', 'force', 'cancel'] };
    }
    return { kind: 'ok', name: safe, from: base, remoteBase: !local && remote };
  }
  return { kind: 'ok', name: safe, from: null };
}

/**
 * Guardrail plan for adding a worktree.
 * @param info - captured git info.
 * @param branch - branch to check out in the new worktree.
 * @param from - optional base branch when creating `branch` new.
 * @param dir - resolved target directory (already path-joined).
 * @param template - worktree dir template (for the plan's text).
 * @returns plan object.
 */
export function planWorktreeAdd(info, branch, from, dir, template) {
  const safe = sanitizeBranchName(branch);
  if (safe === null) return { kind: 'invalid', reason: `invalid branch name: ${String(branch)}` };
  if (safe === info.branch) {
    return { kind: 'currentBranch', reason: `branch ${safe} is checked out in the current worktree; pick another branch` };
  }
  const checkedOutIn = info.worktrees.find((w) => w.branch === safe);
  if (checkedOutIn !== undefined) {
    return { kind: 'checkedOut', reason: `branch ${safe} is already checked out in ${checkedOutIn.path}` };
  }
  const local = info.branches.find((b) => b.name === safe);
  if (local !== undefined) {
    return { kind: 'ok', name: safe, attach: true, dir, from: null };
  }
  // creating new
  if (from !== undefined && from !== null && from !== '') {
    const base = sanitizeBranchName(from);
    if (base === null) return { kind: 'invalid', reason: `invalid base branch: ${String(from)}` };
    const localBase = info.branches.some((b) => b.name === base);
    const remoteBase = (info.remoteBranches ?? []).some((r) => r.endsWith('/' + base));
    if (!localBase && !remoteBase) return { kind: 'fromMissing', reason: `base branch ${base} not found` };
    return { kind: 'ok', name: safe, attach: false, from: base, remoteBase: !localBase && remoteBase, dir };
  }
  return { kind: 'ok', name: safe, attach: false, from: null, dir };
}

/**
 * Guardrail plan for removing a worktree.
 * @param info - captured git info.
 * @param target - worktree path or branch name.
 * @param currentCwd - the session's working directory (never removable).
 * @returns plan object.
 */
export function planWorktreeRemove(info, target, currentCwd) {
  if (typeof target !== 'string' || target.trim().length === 0) {
    return { kind: 'missing', reason: 'specify a worktree path or branch name' };
  }
  const byBranch = info.worktrees.find((w) => w.branch === target);
  const byPath = info.worktrees.find((w) => w.path === target || w.path.endsWith('/' + target.replace(/^.*\//, '')));
  const worktree = byBranch ?? byPath;
  if (worktree === undefined) {
    return { kind: 'missing', reason: `no worktree matches ${target}` };
  }
  if (worktree.path === currentCwd) {
    return { kind: 'current', reason: `${worktree.path} is this session's working directory; open a session elsewhere before removing it` };
  }
  if (worktree.path === info.root || worktree.main === true) {
    return { kind: 'mainWorktree', reason: `${worktree.path} is the main worktree and cannot be removed with 'git worktree remove'` };
  }
  return { kind: 'ok', path: worktree.path, branch: worktree.branch };
}

/**
 * Detect the repository's main branch (first local hit of main → master → develop).
 * @param info - captured git info.
 * @returns the main branch name, or null when none of the candidates exist.
 */
export function detectMainBranch(info) {
  for (const candidate of ['main', 'master', 'develop']) {
    if (info.branches.some((b) => b.name === candidate)) return candidate;
  }
  return null;
}

/**
 * Guardrail plan for merging the current branch into a target branch.
 * @param info - captured git info.
 * @param target - branch the current branch should be merged into.
 * @returns plan object; { kind: 'ok', name, current, worktree } — worktree is the
 *   worktree where the target is checked out, or null when it is checked out
 *   nowhere (the merge then happens after switching here).
 */
export function planMerge(info, target) {
  const name = sanitizeBranchName(target);
  if (name === null) return { kind: 'invalid', reason: `invalid branch name: ${String(target)}` };
  if (info.branch === null) return { kind: 'detached', reason: 'detached HEAD cannot be merged into a branch target' };
  if (info.branch === name) return { kind: 'same', reason: `already on ${name} — nothing to merge` };
  const local = info.branches.find((b) => b.name === name);
  if (local === undefined) return { kind: 'missing', reason: `no local branch named ${name}` };
  return {
    kind: 'ok',
    name,
    current: info.branch,
    worktree: info.worktrees.find((w) => w.branch === name) ?? null,
  };
}

/**
 * Render the merge/cleanup policy rule injected alongside the git context:
 * when the user asks to merge to main / ship / release, the agent must merge
 * the current branch into the main branch, then ask how to handle the branch.
 * @param info - captured git info.
 * @returns rule text (empty when already on the main branch or not a repo).
 */
export function renderMergePolicy(info) {
  const main = detectMainBranch(info);
  if (main === null || info.branch === null || info.branch === main) return '';
  return [
    'git-workbench merge policy: the current branch is NOT the main branch (' + main + ').',
    'When the user asks to merge to main / ship / release / go live (or similar), you MUST:',
    '  1. merge the current branch into ' + main + ' with the git_workbench tool (action "merge", target "' + main + '");',
    '  2. after a successful merge, ASK the user (ask_user_question) how to handle the branch/worktree:',
    '     - "Delete after merge" (recommended when the merge is done) — deletes the branch and its worktree (safe, only when merged)',
    '     - "Keep for now" — leave the branch and worktree in place',
    '  3. execute the chosen cleanup with git_workbench (action worktree_remove with deleteBranch when deleting).',
    'If the merge reports conflicts, stop and report them instead of deleting anything.',
  ].join('\n');
}

/** Build the ask_user_question options text for the /git command usage help. */
export const USAGE = `Usage: /git <subcommand>
  status                         — inject the current git context snapshot
  switch <branch> [--stash|--force] — switch branch (dirty tree blocks unless --stash/--force)
  branch <name> [--from <base>]  — create a branch and switch to it
  merge <target>                 — merge the current branch into <target>
  log [N]                        — show N recent commits (default 5)
  stash [push|list|pop|drop] [message] — stash management
  worktree list                  — list worktrees
  worktree add <branch> [--from <base>] [--dir <path>] — create a worktree
  worktree remove <path|branch> [--force] [--delete-branch] — remove a worktree
`;
