/**
 * dsh-git-workbench: a git development workbench for DeepSeek Harness.
 *
 * What it does:
 *  - (A) At every session step in a git repository it captures the git state
 *        (branch, ahead/behind, worktree status, worktrees, stashes, recent
 *        commits) and injects a compact context block into the conversation
 *        (fresh on step 1 of each turn, refreshed after git-workbench writes).
 *  - (B) Once per new session (config `autoAsk`), it instructs the agent to
 *        ask the user which branch/worktree to develop in via ask_user_question,
 *        with a skippable "stay on the current branch" option.
 *  - (C) Registers the /git slash command (status | switch | branch | log |
 *        stash | worktree list/add/remove).
 *  - (D) Registers the git_workbench agent tool so agent-driven switching goes
 *        through the same guardrails as the command.
 *  - (E) Guardrails: dirty-tree protection (stash / force / cancel), worktree
 *        removal never targets the main worktree or this session's cwd, and
 *        force operations are gated by configuration.
 *  - (F) Settings → Plugins → Git Workbench (config persisted to
 *        $DSH_HOME/git-workbench.json).
 *
 * @module dsh-git-workbench
 */
import z from 'schemastery';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import * as core from './core.js';
import * as git from './git.js';

export const name = 'dsh-git-workbench';
export const inject = ['commands', 'tools', 'agents'];

/** Composition-time configuration schema (used to normalize bundle config). */
export const Config = z.object({
  autoAsk: z.boolean().default(true)
    .description('Ask which branch/worktree to develop in at new-session start (skippable)'),
  askMinBranches: z.number().step(1).min(1).max(100).default(2)
    .description('Only auto-ask when there are at least this many branches + worktrees'),
  worktreeDirTemplate: z.string().default('{parent}/{repo}-{branch}')
    .description('Worktree directory template: {parent}, {repo}, {branch} placeholders'),
  logCount: z.number().step(1).min(1).max(20).default(5)
    .description('Recent commits shown in the injected context'),
  allowForceSwitch: z.boolean().default(false)
    .description('Allow --force checkout over a dirty tree (stash-first recommended)'),
  allowForceWorktreeRemove: z.boolean().default(false)
    .description('Allow --force removal of a dirty worktree'),
});

/**
 * Build the plugin-source context message injected at pre-step, without
 * importing @deepseek-ai/dsh-llm: an out-of-tree plugin that declares
 * @deepseek-ai/* dependencies pulls its own copies into the profile, and the
 * resulting duplicate module instances break host module identity (e.g. the
 * tools scheduler's TOOL_RUNTIME_SCHEDULER symbol). The message shape matches
 * createUserMessage: stable id, user role, frozen.
 * @param text - full context text.
 * @returns a deep-frozen user message with a plugin source.
 */
function createPluginMessage(text) {
  const message = {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: {
      kind: 'plugin',
      plugin: name,
      form: 'snapshot',
      sections: [{ name, text }],
    },
  };
  // iterative deep-freeze (mirrors dsh-llm's; our payload has no AbortSignal)
  const seen = new WeakSet();
  const pending = [message];
  while (pending.length > 0) {
    const node = pending.pop();
    if (node === null || typeof node !== 'object' || seen.has(node)) continue;
    seen.add(node);
    Object.freeze(node);
    for (const key of Object.keys(node)) {
      const child = node[key];
      if (child !== null && typeof child === 'object') pending.push(child);
    }
  }
  return message;
}

/** Absolute path of the persisted user configuration file. */
function configFilePath() {
  const root = process.env.DSH_HOME ?? join(homedir(), '.dsh');
  return join(root, 'git-workbench.json');
}

/** Merge the persisted user configuration over the composition entry config. */
function loadResolvedConfig(entry) {
  const resolved = { ...entry };
  try {
    const path = configFilePath();
    if (existsSync(path)) {
      const stored = JSON.parse(readFileSync(path, 'utf8'));
      for (const [key, value] of Object.entries(stored)) {
        if (value !== undefined && value !== null) resolved[key] = value;
      }
    }
  } catch {
    // Unreadable or invalid persisted file — fall back to composition config.
  }
  return resolved;
}

/** Persist the user-facing config subset; returns the resolved object written. */
function persistConfig(next) {
  const dir = dirname(configFilePath());
  mkdirSync(dir, { recursive: true });
  writeFileSync(configFilePath(), JSON.stringify(next, null, 2) + '\n', 'utf8');
  return next;
}

/** Validate + normalize one user-submitted config patch (whitelist keys). */
function sanitizePatch(body) {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('expected a config object');
  const clamp = (value, min, max, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback;
  };
  const patch = {};
  if ('autoAsk' in body) patch.autoAsk = body.autoAsk === true;
  if ('askMinBranches' in body) patch.askMinBranches = clamp(body.askMinBranches, 1, 100, 2);
  if ('worktreeDirTemplate' in body) {
    const value = String(body.worktreeDirTemplate ?? '').trim();
    if (value.length === 0) throw new Error('worktreeDirTemplate must not be empty');
    patch.worktreeDirTemplate = value;
  }
  if ('logCount' in body) patch.logCount = clamp(body.logCount, 1, 20, 5);
  if ('allowForceSwitch' in body) patch.allowForceSwitch = body.allowForceSwitch === true;
  if ('allowForceWorktreeRemove' in body) patch.allowForceWorktreeRemove = body.allowForceWorktreeRemove === true;
  return patch;
}

/** Register the config HTTP routes; returns a disposer. */
function mountConfigRoutes(hostCtx, state) {
  const sendJson = (response, status, payload) => {
    response.writeHead(status, {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
    });
    response.end(JSON.stringify(payload));
  };
  const sameOrigin = (request) => {
    const origin = request.headers.origin;
    const host = request.headers.host;
    if (origin === undefined || host === undefined) return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  };
  const readJsonBody = async (request) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > 64 * 1024) throw new Error('request body too large');
      chunks.push(buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };

  return hostCtx.webServer.register({
    kind: 'exact',
    path: '/dsh-git-workbench/config',
    handler: async (request, response) => {
      if (request.method === 'GET') {
        sendJson(response, 200, { config: { ...state.config } });
        return;
      }
      if (request.method === 'POST') {
        if (!sameOrigin(request)) {
          sendJson(response, 403, { error: 'untrusted origin' });
          return;
        }
        try {
          const body = await readJsonBody(request);
          const patch = sanitizePatch(body);
          const next = persistConfig({ ...state.config, ...patch });
          state.config = next;
          sendJson(response, 200, { ok: true, config: { ...state.config } });
        } catch (error) {
          sendJson(response, 400, { ok: false, error: error instanceof Error ? error.message : String(error) });
        }
        return;
      }
      response.writeHead(405, { allow: 'GET, POST' });
      response.end();
    },
  });
}

/** Shared HTTP helpers for the workbench + config routes. */
function httpHelpers() {
  const sendJson = (response, status, payload) => {
    response.writeHead(status, {
      'cache-control': 'no-store',
      'content-type': 'application/json; charset=utf-8',
    });
    response.end(JSON.stringify(payload));
  };
  const sameOrigin = (request) => {
    const origin = request.headers.origin;
    const host = request.headers.host;
    if (origin === undefined || host === undefined) return false;
    try {
      return new URL(origin).host === host;
    } catch {
      return false;
    }
  };
  const readJsonBody = async (request) => {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > 64 * 1024) throw new Error('request body too large');
      chunks.push(buffer);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  };
  return { sendJson, sameOrigin, readJsonBody };
}

/**
 * Side-panel backend: workspace list, per-path git state, and guarded git ops
 * (the same git.js operations the /git command and the agent tool use).
 */
function mountWorkbenchRoutes(hostCtx, state, pluginCtx) {
  const { sendJson, sameOrigin, readJsonBody } = httpHelpers();
  const disposers = [];

  disposers.push(hostCtx.webServer.register({
    kind: 'exact',
    path: '/dsh-git-workbench/workspaces',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      try {
        const workspaces = hostCtx.workspaceRegistry.list().map((w) => ({ path: w.path, title: w.title }));
        sendJson(response, 200, { ok: true, workspaces });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  disposers.push(hostCtx.webServer.register({
    kind: 'exact',
    path: '/dsh-git-workbench/state',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      try {
        const url = new URL(request.url ?? '', 'http://localhost');
        const path = url.searchParams.get('path');
        if (path === null || path === '') {
          sendJson(response, 400, { ok: false, error: 'missing path query parameter' });
          return;
        }
        const info = await git.captureInfo(path, state.config.logCount);
        sendJson(response, 200, { ok: true, git: info });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  disposers.push(hostCtx.webServer.register({
    kind: 'exact',
    path: '/dsh-git-workbench/op',
    handler: async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(405, { allow: 'POST' });
        response.end();
        return;
      }
      if (!sameOrigin(request)) {
        sendJson(response, 403, { ok: false, error: 'untrusted origin' });
        return;
      }
      try {
        const body = await readJsonBody(request);
        const path = typeof body.path === 'string' && body.path.length > 0 ? body.path : null;
        if (path === null) {
          sendJson(response, 400, { ok: false, error: 'missing path' });
          return;
        }
        const action = typeof body.action === 'string' ? body.action : '';
        const cfg = state.config;
        let result;
        switch (action) {
          case 'status':
            result = await git.statusText(path, cfg.logCount);
            break;
          case 'switch':
            result = await git.switchBranch(path, body.branch, { mode: body.mode, allowForce: cfg.allowForceSwitch });
            break;
          case 'branch':
            result = await git.createBranch(path, body.name, body.from, { mode: body.mode, allowForce: cfg.allowForceSwitch });
            break;
          case 'worktree_list': {
            const info = await git.captureInfo(path, cfg.logCount);
            result = info === null ? { ok: false, error: 'not a git repository' } : { ok: true, text: core.renderGitContext(info), info };
            break;
          }
          case 'worktree_add': {
            result = await git.addWorktree(path, body.branch, { from: body.from, dir: body.dir, template: cfg.worktreeDirTemplate });
            // register the new worktree directory as a DSH workspace so the
            // client can offer "open a new session here" via startSession()
            if (result.ok) {
              const dirMatch = /at ([^ ]+)/.exec(result.text ?? '');
              if (dirMatch) {
                try {
                  const ws = await hostCtx.workspaceRegistry.create(dirMatch[1], dirMatch[1].split('/').filter(Boolean).pop() ?? dirMatch[1]);
                  result.workspaceId = ws.id;
                } catch {
                  // registration is best-effort; the worktree itself already exists
                }
              }
            }
            break;
          }
          case 'merge':
            result = await git.mergeBranch(path, body.target, { mode: body.mode });
            break;
          case 'worktree_remove':
            result = await git.removeWorktree(path, body.pathTarget, { force: body.force === true, deleteBranch: body.deleteBranch === true, allowForce: cfg.allowForceWorktreeRemove });
            break;
          case 'stash':
            result = await git.stash(path, body.stashAction ?? 'list', { message: body.stashId ?? body.message });
            break;
          case 'log':
            result = await git.log(path, body.count);
            break;
          default:
            result = { ok: false, error: `unknown action: ${action}` };
        }
        if (result?.ok) {
          pluginCtx.logger.info(`dsh-git-workbench: side panel op ${action} succeeded at ${path}`);
          state.memo.delete(path);
          bumpGenerationFor(state);
        }
        sendJson(response, 200, {
          ok: result?.ok === true,
          text: result?.ok ? (result.text ?? '') : (result?.error ?? result?.text ?? 'operation failed'),
          needsDecision: result?.needsDecision === true,
          options: result?.options ?? [],
          git: result?.info ?? null,
          workspaceId: result?.workspaceId ?? null,
        });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  disposers.push(hostCtx.webServer.register({
    kind: 'exact',
    path: '/dsh-git-workbench/session-state',
    handler: async (request, response) => {
      if (request.method !== 'GET') {
        response.writeHead(405, { allow: 'GET' });
        response.end();
        return;
      }
      try {
        const url = new URL(request.url ?? '', 'http://localhost');
        const sessionId = url.searchParams.get('sessionId');
        if (sessionId === null || sessionId === '') {
          sendJson(response, 400, { ok: false, error: 'missing sessionId query parameter' });
          return;
        }
        const session = hostCtx.sessions.get(sessionId);
        const cwd = session?.header?.cwd ?? null;
        const info = cwd === null ? null : await git.captureInfo(cwd, state.config.logCount);
        sendJson(response, 200, { ok: true, path: cwd, git: info });
      } catch (error) {
        sendJson(response, 500, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
    },
  }));

  return () => {
    for (const dispose of disposers) dispose();
  };
}

/** Increment the shared generation counter (route layer has no closure over state helpers). */
function bumpGenerationFor(state) {
  state.generation += 1;
}

/** Parse /git arguments: flags (--force/--stash/--delete-branch/--from/--dir) + positional tokens. */
function parseGitArgs(input) {
  const tokens = input.trim().split(/\s+/).filter(Boolean);
  const flags = { force: false, stash: false, deleteBranch: false, from: null, dir: null };
  const positional = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--force') flags.force = true;
    else if (token === '--stash') flags.stash = true;
    else if (token === '--delete-branch') flags.deleteBranch = true;
    else if (token === '--from' || token === '--dir') {
      const value = tokens[i + 1];
      if (value === undefined || value.startsWith('--')) return { error: `${token} needs a value` };
      if (token === '--from') flags.from = value;
      else flags.dir = value;
      i++;
    } else if (token.startsWith('--')) return { error: `unknown flag ${token}` };
    else positional.push(token);
  }
  return { flags, positional };
}

/** Map a git op result to a CommandResult for the /git command. */
function toCommandResult(result, hint) {
  if (result.ok) return { kind: 'success', text: result.text };
  if (result.needsDecision) {
    const options = (result.options ?? []).join(' / ');
    return { kind: 'error', text: `${result.text} — rerun with one of: ${options}${hint ? ' (' + hint + ')' : ''}` };
  }
  return { kind: 'error', text: result.error ?? 'git operation failed' };
}

export function apply(ctx, config) {
  const state = {
    config: loadResolvedConfig(config ?? {}),
    /** cwd → last captured info (null = not a repo). Refreshed at step 1 and after writes. */
    memo: new Map(),
    /** session → fingerprint of the injected context (dedupe re-injection). */
    injected: new WeakMap(),
    /** session → whether the once-per-session auto-ask instruction was emitted. */
    asked: new WeakMap(),
    /** session → generation at last capture (forces re-capture after sidebar/tool writes). */
    genSeen: new WeakMap(),
    /** bumped by every successful write op (side panel, tool, command) so live sessions refresh. */
    generation: 0,
  };

  const isSubagent = (session) => session.header.origin === 'subagent' || (session.header.delegationDepth ?? 0) > 0;

  /** Forget memo/injection state so the next pre-step re-captures and re-injects. */
  const invalidate = (cwd, session) => {
    if (cwd !== null && cwd !== undefined) state.memo.delete(cwd);
    if (session !== undefined) {
      state.injected.delete(session);
      state.asked.delete(session);
    }
  };

  /** Mark that the repo changed under live sessions: next pre-step re-captures. */
  const bumpGeneration = () => {
    state.generation += 1;
  };

  // ------------------------------------------------------------------ (A)+(B)
  // Context injection: fresh capture on step 1 of every turn, memoized between
  // steps, re-injected when the git state changes (fingerprint) or after one of
  // our own write operations invalidates the session.
  ctx.on('agent/pre-step', async ({ agent, turn, step, signal }, next) => {
    const decision = await next();
    if (decision.kind === 'reject' || signal.aborted) return decision;
    const session = agent.session;
    const cwd = session.header.cwd ?? process.cwd();

    let info;
    if (step === 1 || !state.memo.has(cwd) || state.genSeen.get(session) !== state.generation) {
      info = await git.captureInfo(cwd, state.config.logCount, signal);
      state.memo.set(cwd, info);
      state.genSeen.set(session, state.generation);
    } else {
      info = state.memo.get(cwd);
    }
    if (signal.aborted) return decision;
    if (info === null) return decision; // not a git repository — stay silent

    const fingerprint = core.captureFingerprint(info);
    const firstStep = step === 1;
    const changed = state.injected.get(session) !== fingerprint;
    if (!firstStep && !changed) return decision;

    const parts = [core.renderGitContext(info)];
    const mergePolicy = core.renderMergePolicy(info);
    if (mergePolicy) parts.push(mergePolicy);
    const wantAsk = state.config.autoAsk
      && !state.asked.has(session)
      && firstStep
      && !isSubagent(session);
    if (wantAsk) {
      const ask = core.renderAskInstruction(info);
      if (ask) parts.push(ask);
      state.asked.set(session, true);
    }
    const text = parts.join('\n\n');
    state.injected.set(session, fingerprint);

    return {
      kind: 'enter',
      messages: [...decision.messages, createPluginMessage(text)],
    };
  }, { prepend: true });

  // -------------------------------------------------------------------- (C)
  // /git slash command.
  ctx.commands.register({
    name: 'git',
    description: 'Git workbench: status, switch, branch, log, stash, worktree list/add/remove',
    input: { hint: 'switch <branch> | worktree add <branch> | …' },
    handler: async (invocation) => {
      const session = invocation.agent.session;
      const cwd = session.header.cwd ?? process.cwd();
      const { flags, positional, error } = parseGitArgs(invocation.rawInput);
      if (error) return { kind: 'error', text: error };
      if (positional.length === 0) return { kind: 'success', text: core.USAGE };
      const sub = positional[0];
      const rest = positional.slice(1);
      const cfg = state.config;

      const mode = flags.stash ? 'stash' : flags.force ? 'force' : undefined;
      const signal = invocation.signal;
      let result;

      switch (sub) {
        case 'status':
          result = await git.statusText(cwd, cfg.logCount, signal);
          break;
        case 'switch': {
          const target = rest[0];
          if (!target) return { kind: 'error', text: 'usage: /git switch <branch> [--stash|--force]' };
          result = await git.switchBranch(cwd, target, { mode, allowForce: cfg.allowForceSwitch, signal });
          break;
        }
        case 'branch': {
          const target = rest[0];
          if (!target) return { kind: 'error', text: 'usage: /git branch <name> [--from <base>]' };
          result = await git.createBranch(cwd, target, flags.from, { mode, allowForce: cfg.allowForceSwitch, signal });
          break;
        }
        case 'merge': {
          const target = rest[0];
          if (!target) return { kind: 'error', text: 'usage: /git merge <target>' };
          result = await git.mergeBranch(cwd, target, { mode, signal });
          break;
        }
        case 'log':
          result = await git.log(cwd, rest[0], signal);
          break;
        case 'stash': {
          const action = rest[0] ?? 'list';
          const stashId = rest[1];
          result = await git.stash(cwd, action, { message: stashId ?? undefined, signal });
          break;
        }
        case 'worktree': {
          const action = rest[0];
          if (action === 'list') {
            const info = await git.captureInfo(cwd, cfg.logCount, signal);
            if (info === null) return { kind: 'error', text: 'not a git repository (session cwd)' };
            const lines = info.worktrees.map((w) =>
              `${w.path} — ${w.branch ?? 'detached'}${w.current ? ' (current)' : ''}`);
            return { kind: 'success', text: lines.length > 0 ? lines.join('\n') : 'no worktrees' };
          }
          if (action === 'add') {
            const branch = rest[1];
            if (!branch) return { kind: 'error', text: 'usage: /git worktree add <branch> [--from <base>] [--dir <path>]' };
            result = await git.addWorktree(cwd, branch, { from: flags.from, dir: flags.dir, template: cfg.worktreeDirTemplate, signal });
            break;
          }
          if (action === 'remove') {
            const target = rest[1];
            if (!target) return { kind: 'error', text: 'usage: /git worktree remove <path|branch> [--force] [--delete-branch]' };
            result = await git.removeWorktree(cwd, target, { force: flags.force, deleteBranch: flags.deleteBranch, allowForce: cfg.allowForceWorktreeRemove, signal });
            break;
          }
          return { kind: 'error', text: 'usage: /git worktree list|add <branch>|remove <path|branch>' };
        }
        default:
          return { kind: 'error', text: `unknown subcommand ${sub}\n\n${core.USAGE}` };
      }

      if (result?.ok) {
        invalidate(cwd, session);
        bumpGeneration();
      }
      return toCommandResult(result ?? { ok: false, error: 'no result' }, mode === 'force' ? 'force is gated by settings' : undefined);
    },
  });

  // -------------------------------------------------------------------- (D)
  // git_workbench agent tool — same guarded ops as /git, for agent-driven
  // switching (e.g. from the new-session auto-ask flow).
  // Registered as a plain compiled definition (no @deepseek-ai/dsh-tools import —
  // see createPluginMessage for why out-of-tree plugins must not pull @deepseek-ai
  // copies into the profile). Schemas are pre-compiled to the enforced JSON
  // Schema subset: parameters root required array + output object schema.
  ctx.tools.register({
    name: 'git_workbench',
    description: 'Git workbench operations for the current session repository: status, switch branch, create branch, merge into a target branch, list/add/remove worktrees, stash, log. Write operations are guarded: a dirty working tree returns needsDecision with options (stash/force/cancel); ask the user which to choose and retry with the chosen mode.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'switch', 'branch', 'merge', 'worktree_list', 'worktree_add', 'worktree_remove', 'stash', 'log'],
          description: 'Operation to perform',
        },
        branch: { type: 'string', description: 'Target branch (switch, worktree_add)' },
        name: { type: 'string', description: 'New branch name (branch)' },
        target: { type: 'string', description: 'Branch to merge the current branch into (merge)' },
        from: { type: 'string', description: 'Base branch to create from (branch, worktree_add)' },
        dir: { type: 'string', description: 'Explicit worktree directory (worktree_add); default uses the configured template' },
        path: { type: 'string', description: 'Worktree path or branch to remove (worktree_remove)' },
        mode: { type: 'string', enum: ['stash', 'force'], description: 'Dirty-tree handling (switch, branch, merge)' },
        force: { type: 'boolean', description: 'Force worktree removal despite dirty tree (worktree_remove)' },
        deleteBranch: { type: 'boolean', description: 'Delete the branch after removing its worktree (worktree_remove)' },
        stashAction: { type: 'string', enum: ['push', 'list', 'pop', 'drop'], description: 'Stash action (stash)' },
        stashId: { type: 'string', description: 'Stash id like stash@{1} (stash pop/drop)' },
        message: { type: 'string', description: 'Stash message (stash push)' },
        count: { type: 'integer', description: 'Log entries (log)' },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
          needsDecision: { type: 'boolean', description: 'true when a human decision is required before retrying' },
          decision: { type: 'string', description: 'kind of decision: dirty' },
          options: { type: 'array', items: { type: 'string' }, description: 'decision options to present to the user' },
        },
        required: ['ok', 'text'],
      },
      render: (_args, value) => [{ type: 'text', text: String(value.text ?? '') }],
    },
    async execute(args, exec) {
      const cwd = exec.agent?.session?.header?.cwd ?? process.cwd();
      const cfg = state.config;
      const signal = exec.signal;
      let result;
      switch (args.action) {
        case 'status':
          result = await git.statusText(cwd, cfg.logCount, signal);
          break;
        case 'switch':
          result = await git.switchBranch(cwd, args.branch, { mode: args.mode, allowForce: cfg.allowForceSwitch, signal });
          break;
        case 'branch':
          result = await git.createBranch(cwd, args.name, args.from, { mode: args.mode, allowForce: cfg.allowForceSwitch, signal });
          break;
        case 'worktree_list': {
          const info = await git.captureInfo(cwd, cfg.logCount, signal);
          result = info === null
            ? { ok: false, error: 'not a git repository (session cwd)' }
            : { ok: true, text: core.renderGitContext(info) };
          break;
        }
        case 'worktree_add':
          result = await git.addWorktree(cwd, args.branch, { from: args.from, dir: args.dir, template: cfg.worktreeDirTemplate, signal });
          break;
        case 'merge':
          result = await git.mergeBranch(cwd, args.target, { mode: args.mode, signal });
          break;
        case 'worktree_remove':
          result = await git.removeWorktree(cwd, args.path, { force: args.force === true, deleteBranch: args.deleteBranch === true, allowForce: cfg.allowForceWorktreeRemove, signal });
          break;
        case 'stash':
          result = await git.stash(cwd, args.stashAction ?? 'list', { message: args.stashId ?? args.message, signal });
          break;
        case 'log':
          result = await git.log(cwd, args.count, signal);
          break;
        default:
          result = { ok: false, error: `unknown action: ${String(args.action)}` };
      }
      if (result?.ok && exec.agent !== undefined) {
        invalidate(cwd, exec.agent.session);
        bumpGeneration();
      }
      const output = {
        ok: result?.ok === true,
        text: result?.ok ? (result.text ?? '') : (result?.error ?? result?.text ?? 'operation failed'),
        needsDecision: result?.needsDecision === true,
        options: result?.options ?? [],
      };
      if (result?.needsDecision === true) output.decision = result?.decision ?? 'dirty';
      return output;
    },
  });

  // -------------------------------------------------------------------- (F)
  // Settings UI backend: mount GET/POST config routes when a webServer exists.
  ctx.inject(['webServer', 'workspaceRegistry', 'sessions'], (hostCtx) => {
    hostCtx.effect(() => mountConfigRoutes(hostCtx, state), 'dsh-git-workbench: config routes');
    hostCtx.effect(() => mountWorkbenchRoutes(hostCtx, state, ctx), 'dsh-git-workbench: workbench routes');
  });

  ctx.logger.info(`dsh-git-workbench: active · autoAsk=${state.config.autoAsk} · askMinBranches=${state.config.askMinBranches} · worktreeDirTemplate=${state.config.worktreeDirTemplate} · logCount=${state.config.logCount} · allowForceSwitch=${state.config.allowForceSwitch} · allowForceWorktreeRemove=${state.config.allowForceWorktreeRemove}`);
}
