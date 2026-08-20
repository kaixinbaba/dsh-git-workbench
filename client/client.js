window.__ModuleLoader__.load({ id: "dsh-git-workbench", factory: (require) => {
var module = { exports: {} }; var exports = module.exports;
'use strict'

/**
 * dsh-git-workbench client:
 *  1. a "Git Workbench" tab inside Settings → Plugins (config),
 *  2. a "Git" button in the sidebar footer (sidebar.footer.action),
 *  3. a workbench panel overlay (shell.overlay) with live git state for any
 *     registered DSH workspace and guarded switch/branch/worktree/stash ops.
 *
 * Data flows through three same-origin endpoints:
 *   GET  /dsh-git-workbench/workspaces → { ok, workspaces: [{path, title}] }
 *   GET  /dsh-git-workbench/state?path=… → { ok, git }
 *   POST /dsh-git-workbench/op          → { ok, text, needsDecision, options, git }
 */

const React = require('react')
const ReactDOM = require('react-dom')
const h = React.createElement
const { useState, useEffect, useCallback } = React

const NS = 'git-workbench'

const zh = {
  tabLabel: 'Git Workbench',
  navLabel: 'Git 工作台',
  panelTitle: 'Git 开发工作台',
  title: 'Git 开发工作台配置',
  intro: '自动捕获当前仓库的 git 信息（分支、状态、worktree、stash、最近提交）注入会话；新会话开始时询问在哪个分支/worktree 开发；支持 /git 命令与 git_workbench 工具切换分支、创建/管理 worktree。',
  autoAskLabel: '新会话自动询问',
  autoAskHint: '新会话在 git 仓库开始时，让 agent 询问用哪个分支/worktree 开发（可跳过）。关闭后只注入信息、不询问。',
  askMinLabel: '最少分支数才询问',
  askMinHint: '分支 + worktree 总数达到该值才自动询问，避免单分支仓库打扰。',
  templateLabel: 'Worktree 目录模板',
  templateHint: '新建 worktree 的目标目录。支持 {parent}（仓库父目录）、{repo}（仓库名）、{branch}（分支名）占位符。',
  logCountLabel: '最近提交条数',
  logCountHint: '注入到会话的最近提交数量（1-20）。',
  forceSwitchLabel: '允许强制切换分支',
  forceSwitchHint: '允许 --force 切换覆盖脏工作区（会丢弃未提交改动）。默认关闭，推荐先 stash。',
  forceRemoveLabel: '允许强制删除 worktree',
  forceRemoveHint: '允许 --force 删除仍有未提交改动的 worktree。默认关闭。',
  save: '保存',
  saving: '保存中…',
  saved: '已保存，立即生效',
  saveFailed: '保存失败',
  loadFailed: '配置加载失败，请稍后重试',
  // panel
  workspace: '工作目录',
  currentBranch: '当前分支',
  worktreeStatus: '工作区',
  worktrees: 'Worktrees',
  stashes: 'Stashes',
  commits: '最近提交',
  switch: '切换',
  switchTo: '切换到分支',
  newBranch: '新建分支',
  newWt: '新建 worktree',
  remove: '删除',
  cancel: '取消',
  refresh: '刷新',
  close: '关闭',
  notRepo: '不是 git 仓库',
  loading: '加载中…',
  noWorkspaces: '没有已登记的工作目录',
  noBranches: '（无其他分支）',
  noWorktrees: '（无 worktree）',
  noStashes: '（无 stash）',
  noCommits: '（无提交）',
  stashPush: 'stash 当前改动',
  stashMsgPh: '备注（可选）',
  branchPh: '分支名',
  wtPh: '分支名（新建或已有）',
  decisionTitle: '需要确认：工作区有未提交改动',
  decisionStash: '先 stash',
  decisionForce: '强制（丢弃改动）',
  openNewSession: '在该目录打开新 DSH 会话以在此 worktree 开发',
  busy: '执行中…',
  // composer top row
  dockCurrent: '使用当前分支',
  dockNewBranch: '创建新的分支',
  dockNewWt: '创建新的 worktree',
  dockDirtyHint: '有未提交改动，请先 commit 或 stash',
  dockStash: 'stash 一下',
  dockCreateBranch: '创建分支',
  dockCreateWt: '创建 worktree',
  dockOpenNewSession: '在新 worktree 开会话',
  dockMergedInto: '已合并入',
  dockBranchName: '新分支名',
  dockWtBranchName: '分支名（新建或已有）',
}

const en = {
  tabLabel: 'Git Workbench',
  navLabel: 'Git Workbench',
  panelTitle: 'Git workbench',
  title: 'Git workbench configuration',
  intro: 'Captures git context (branch, status, worktrees, stash, recent commits) into every session; asks which branch/worktree to develop in at session start; switches branches and manages worktrees via /git commands, the git_workbench tool, and this panel.',
  autoAskLabel: 'Ask at new session',
  autoAskHint: 'When a session starts in a git repository, have the agent ask which branch/worktree to develop in (skippable). Off = inject context only, never ask.',
  askMinLabel: 'Ask threshold (branches + worktrees)',
  askMinHint: 'Only auto-ask when branches + worktrees reach this count, so single-branch repos stay quiet.',
  templateLabel: 'Worktree directory template',
  templateHint: 'Target directory for new worktrees. Supports {parent} (repo parent), {repo} (repo name), {branch} placeholders.',
  logCountLabel: 'Recent commits',
  logCountHint: 'How many recent commits are injected (1-20).',
  forceSwitchLabel: 'Allow force branch switch',
  forceSwitchHint: 'Allow --force checkout over a dirty tree (discards uncommitted changes). Off by default; stash first instead.',
  forceRemoveLabel: 'Allow force worktree removal',
  forceRemoveHint: 'Allow --force removal of a worktree with uncommitted changes. Off by default.',
  save: 'Save',
  saving: 'Saving…',
  saved: 'Saved — takes effect immediately',
  saveFailed: 'Save failed',
  loadFailed: 'Failed to load configuration',
  // panel
  workspace: 'Workspace',
  currentBranch: 'Current branch',
  worktreeStatus: 'Working tree',
  worktrees: 'Worktrees',
  stashes: 'Stashes',
  commits: 'Recent commits',
  switch: 'Switch',
  switchTo: 'Switch to branch',
  newBranch: 'New branch',
  newWt: 'New worktree',
  remove: 'Remove',
  cancel: 'Cancel',
  refresh: 'Refresh',
  close: 'Close',
  notRepo: 'Not a git repository',
  loading: 'Loading…',
  noWorkspaces: 'No registered workspaces',
  noBranches: '(no other branches)',
  noWorktrees: '(no worktrees)',
  noStashes: '(no stashes)',
  noCommits: '(no commits)',
  stashPush: 'Stash changes',
  stashMsgPh: 'message (optional)',
  branchPh: 'branch name',
  wtPh: 'branch (new or existing)',
  decisionTitle: 'Decision needed: working tree has uncommitted changes',
  decisionStash: 'Stash first',
  decisionForce: 'Force (discard changes)',
  openNewSession: 'Open a new DSH session in this directory to develop in this worktree',
  busy: 'Working…',
  // composer top row
  dockCurrent: 'Use current branch',
  dockNewBranch: 'Create a new branch',
  dockNewWt: 'Create a new worktree',
  dockDirtyHint: 'Uncommitted changes — commit or stash first',
  dockStash: 'Stash now',
  dockCreateBranch: 'Create branch',
  dockCreateWt: 'Create worktree',
  dockOpenNewSession: 'Open session in new worktree',
  dockMergedInto: 'merged into',
  dockBranchName: 'new branch name',
  dockWtBranchName: 'branch (new or existing)',
}

const CSS = `
.gwb-root{max-width:640px;display:flex;flex-direction:column;gap:14px;color:var(--dsw-alias-label-primary,#1f2328)}
.gwb-head{display:flex;flex-direction:column;gap:4px}
.gwb-title{font-size:16px;font-weight:600;margin:0}
.gwb-intro{font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);margin:0;line-height:1.6}
.gwb-field{display:flex;flex-direction:column;gap:6px}
.gwb-label{font-size:13px;font-weight:500}
.gwb-input{width:100%;box-sizing:border-box;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:8px;padding:8px 12px;font:inherit;font-size:13px;background:var(--dsw-alias-bg-layer-1,#fff);color:inherit;outline:none}
.gwb-input:focus{border-color:var(--dsw-alias-brand-primary,#4f6ef7)}
.gwb-hint{font-size:12px;color:var(--dsw-alias-label-tertiary,#9ca3af);margin:0}
.gwb-row{display:flex;gap:12px}
.gwb-row>.gwb-field{flex:1}
.gwb-check{display:flex;align-items:center;gap:8px;font-size:13px}
.gwb-check input{width:16px;height:16px}
.gwb-actions{display:flex;align-items:center;gap:12px}
.gwb-btn{border:none;border-radius:8px;padding:8px 18px;font:inherit;font-size:13px;font-weight:600;cursor:pointer;background:var(--dsw-alias-button-primary-fill,#4f6ef7);color:var(--dsw-alias-label-primary-foreground,#fff)}
.gwb-btn:disabled{opacity:.6;cursor:default}
.gwb-btn.ghost{background:transparent;color:var(--dsw-alias-label-primary,#1f2328);border:1px solid var(--dsw-alias-border-l2,#e5e7eb);padding:5px 10px;font-size:12px}
.gwb-btn.danger{background:var(--dsw-alias-state-error-primary,#dc2626)}
.gwb-status{font-size:12px}
.gwb-status.ok{color:var(--dsw-alias-state-success-primary,#16a34a)}
.gwb-status.err{color:var(--dsw-alias-state-error-primary,#dc2626)}
.gwb-tip{position:relative;display:inline-flex;align-items:center;justify-content:center;width:15px;height:15px;border-radius:99px;border:1px solid var(--dsw-alias-border-l2,#e5e7eb);color:var(--dsw-alias-label-tertiary,#9ca3af);font-size:10px;font-weight:600;line-height:1;cursor:help;margin-left:6px;vertical-align:middle;user-select:none}
.gwb-tip .gwb-tiptext{position:absolute;bottom:calc(100% + 8px);left:50%;transform:translateX(-50%) translateY(-2px);background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:8px;padding:8px 10px;font-size:12px;font-weight:400;line-height:1.5;color:var(--dsw-alias-label-primary,#1f2328);width:max-content;max-width:280px;white-space:normal;text-align:left;z-index:60;opacity:0;pointer-events:none;transition:opacity .12s ease,transform .12s ease;box-shadow:0 6px 20px rgba(0,0,0,.14)}
.gwb-tip:hover .gwb-tiptext,.gwb-tip:focus-visible .gwb-tiptext{opacity:1;transform:translateX(-50%) translateY(0)}
/* sidebar nav button */
.gwb-nav-btn{display:flex;align-items:center;gap:6px;border:none;background:transparent;color:var(--dsw-alias-label-secondary,#6b7280);cursor:pointer;padding:6px 8px;border-radius:8px;font:inherit;font-size:12px;line-height:1}
.gwb-nav-btn:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06))}
.gwb-nav-btn-active{color:var(--dsw-alias-brand-primary,#4f6ef7)}
/* overlay panel */
.gwb-backdrop{position:fixed;inset:0;background:rgba(15,20,30,.35);z-index:90;display:flex;align-items:center;justify-content:center;padding:24px}
.gwb-panel{width:min(680px,100%);max-height:min(720px,calc(100vh - 48px));display:flex;flex-direction:column;gap:14px;background:var(--dsw-alias-bg-layer-2,#fff);border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.22);padding:18px 20px;color:var(--dsw-alias-label-primary,#1f2328);overflow-y:auto}
.gwb-panel-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
.gwb-panel-title{font-size:15px;font-weight:600;margin:0}
.gwb-close{border:none;background:transparent;color:var(--dsw-alias-label-tertiary,#9ca3af);cursor:pointer;font-size:16px;line-height:1;padding:4px 8px;border-radius:6px}
.gwb-close:hover{background:var(--dsw-alias-interactive-bg-hover,rgba(0,0,0,.06));color:var(--dsw-alias-label-primary,#1f2328)}
.gwb-branch{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.gwb-branch-name{font-weight:600;font-size:14px;font-family:var(--ds-font-family-code,ui-monospace,monospace)}
.gwb-chip{background:var(--dsw-alias-bg-module-platform,#eef0f4);color:var(--dsw-alias-label-secondary,#6b7280);border-radius:999px;padding:2px 10px;font-size:11px}
.gwb-chip.dirty{background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 12%,transparent);color:var(--dsw-alias-state-error-primary,#dc2626)}
.gwb-chip.clean{background:color-mix(in srgb,var(--dsw-alias-state-success-primary,#16a34a) 12%,transparent);color:var(--dsw-alias-state-success-primary,#16a34a)}
.gwb-list{display:flex;flex-direction:column;gap:6px;margin:0;padding:0;list-style:none}
.gwb-item{display:flex;align-items:center;gap:8px;font-size:12px;padding:6px 8px;border:1px solid var(--dsw-alias-border-l1,#e5e7eb);border-radius:8px;background:var(--dsw-alias-bg-layer-1,#fff)}
.gwb-item .gwb-item-main{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.gwb-item .gwb-item-sub{color:var(--dsw-alias-label-tertiary,#9ca3af);font-size:11px}
.gwb-current{outline:1px solid var(--dsw-alias-brand-primary,#4f6ef7)}
.gwb-inline{display:flex;gap:8px}
.gwb-inline .gwb-input{flex:1}
.gwb-decision{border:1px solid var(--dsw-alias-state-error-primary,#dc2626);border-radius:10px;padding:10px 12px;display:flex;align-items:center;gap:10px;flex-wrap:wrap;font-size:12px;background:color-mix(in srgb,var(--dsw-alias-state-error-primary,#dc2626) 6%,transparent)}
/* composer top row */
[data-model-preset-actions]{container-type:inline-size;flex-wrap:wrap}
.gwb-dock{box-sizing:border-box;width:min(calc(var(--dsh-composer-card-max-width) + 2 * var(--dsh-composer-side-clearance)),100%);margin-inline:auto;padding-inline:var(--dsh-composer-side-clearance);display:flex;align-items:center;justify-content:flex-start;flex-wrap:wrap;gap:6px;min-width:0;max-width:100%;font-size:12px;color:var(--dsw-alias-label-secondary,#6b7280);vertical-align:middle}
[data-model-preset-actions]>.gwb-dock{order:-1;flex:1 1 auto;width:auto;margin:0 auto 0 0;padding:0;overflow:hidden}
.gwb-dock-row{display:contents}
.gwb-dock-branch{display:inline-flex;align-items:center;gap:5px;min-width:0;max-width:100%;overflow:hidden;white-space:nowrap;font-family:var(--ds-font-family-code,ui-monospace,monospace);font-size:12px}
.gwb-dock-select{box-sizing:border-box;min-width:0;max-width:168px;height:26px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:7px;padding:2px 24px 2px 8px;font:inherit;font-size:12px;line-height:20px;color:var(--dsw-alias-label-secondary,#6b7280);outline:none}
.gwb-dock-select:focus{border-color:var(--dsw-alias-state-business-primary,#4f6ef7)}
.gwb-dock-input{box-sizing:border-box;width:160px;height:26px;background:var(--dsw-alias-bg-layer-1,#fff);border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:7px;padding:2px 8px;font:inherit;font-size:12px;color:inherit;outline:none}
.gwb-dock-btn{height:26px;border:1px solid var(--dsw-alias-border-l2,#e5e7eb);border-radius:7px;padding:2px 9px;font:inherit;font-size:12px;line-height:20px;cursor:pointer;background:transparent;color:var(--dsw-alias-label-primary,#1f2328);white-space:nowrap}
.gwb-dock-btn:disabled{opacity:.5;cursor:default}
.gwb-dock-btn.primary{background:var(--dsw-alias-button-primary-fill,#4f6ef7);color:var(--dsw-alias-label-primary-foreground,#fff);border:none}
.gwb-dock-hint{font-size:11px;color:var(--dsw-alias-label-tertiary,#9ca3af);white-space:nowrap}
.gwb-dock-hint.err{color:var(--dsw-alias-state-error-primary,#dc2626)}
@container (max-width:720px){
  [data-model-preset-actions]>.gwb-dock{flex:1 0 100%;width:100%;margin:0;overflow:visible}
  [data-model-preset-actions]>.gwb-dock .gwb-dock-branch{flex:1 1 220px;overflow:visible}
  [data-model-preset-actions]>.gwb-dock .gwb-dock-select{flex:1 1 150px}
  [data-model-preset-actions]>.gwb-dock .gwb-dock-input{flex:1 1 160px;width:auto}
}
`

function injectStyles() {
  if (document.querySelector('style[data-plugin-css="dsh-git-workbench"]') !== null) return
  const tag = document.createElement('style')
  tag.dataset.plugin = 'dsh-git-workbench'
  tag.dataset.pluginCss = 'dsh-git-workbench'
  tag.textContent = CSS
  document.head.appendChild(tag)
}

/** A small "?" circle whose hover/focus reveals a tooltip explaining the field. */
function HelpTip({ text }) {
  return h('span', { className: 'gwb-tip', tabIndex: 0, 'aria-label': text },
    '?',
    h('span', { className: 'gwb-tiptext' }, text))
}

// ---------------------------------------------------------------------------
// Settings tab
// ---------------------------------------------------------------------------
function GitWorkbenchPanel({ t }) {
  const [form, setForm] = useState(null)
  const [loadError, setLoadError] = useState(false)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState(null)

  useEffect(() => {
    injectStyles()
    fetch('/dsh-git-workbench/config', { cache: 'no-store' })
      .then((res) => { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() })
      .then((body) => {
        const c = body.config || {}
        setForm({
          autoAsk: c.autoAsk ?? true,
          askMinBranches: String(c.askMinBranches ?? 2),
          worktreeDirTemplate: c.worktreeDirTemplate ?? '{parent}/{repo}-{branch}',
          logCount: String(c.logCount ?? 5),
          allowForceSwitch: c.allowForceSwitch ?? false,
          allowForceWorktreeRemove: c.allowForceWorktreeRemove ?? false,
        })
      })
      .catch(() => setLoadError(true))
  }, [])

  const set = useCallback((key, value) => {
    setStatus(null)
    setForm((f) => (f === null ? f : { ...f, [key]: value }))
  }, [])

  const save = useCallback(() => {
    if (form === null || saving) return
    setSaving(true)
    setStatus(null)
    fetch('/dsh-git-workbench/config', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        autoAsk: form.autoAsk,
        askMinBranches: Number(form.askMinBranches) || 2,
        worktreeDirTemplate: form.worktreeDirTemplate,
        logCount: Number(form.logCount) || 5,
        allowForceSwitch: form.allowForceSwitch,
        allowForceWorktreeRemove: form.allowForceWorktreeRemove,
      }),
    })
      .then((res) => res.text().then((text) => {
        let body = {}
        try { body = text ? JSON.parse(text) : {} } catch { body = { error: text.slice(0, 200) } }
        return { status: res.status, body }
      }))
      .then(({ status: httpStatus, body }) => {
        if (httpStatus === 200 && body.ok) {
          setStatus({ kind: 'ok', message: t('saved') })
        } else {
          setStatus({ kind: 'err', message: t('saveFailed') + (body.error ? ': ' + body.error : '') })
        }
      })
      .catch((error) => setStatus({ kind: 'err', message: t('saveFailed') + ': ' + String(error) }))
      .finally(() => setSaving(false))
  }, [form, saving, t])

  if (loadError) return h('p', { className: 'gwb-intro' }, t('loadFailed'))
  if (form === null) return null

  return h('div', { className: 'gwb-root' },
    h('div', { className: 'gwb-head' },
      h('h3', { className: 'gwb-title' }, t('title')),
      h('p', { className: 'gwb-intro' }, t('intro'))),
    h('label', { className: 'gwb-check' },
      h('input', { type: 'checkbox', checked: form.autoAsk, onChange: (e) => set('autoAsk', e.target.checked) }),
      t('autoAskLabel'),
      h(HelpTip, { text: t('autoAskHint') })),
    h('div', { className: 'gwb-field' },
      h('label', { className: 'gwb-label' }, t('askMinLabel'), h(HelpTip, { text: t('askMinHint') })),
      h('input', { className: 'gwb-input', inputMode: 'numeric', value: form.askMinBranches, onChange: (e) => set('askMinBranches', e.target.value) })),
    h('div', { className: 'gwb-field' },
      h('label', { className: 'gwb-label' }, t('templateLabel'), h(HelpTip, { text: t('templateHint') })),
      h('input', { className: 'gwb-input', value: form.worktreeDirTemplate, onChange: (e) => set('worktreeDirTemplate', e.target.value) })),
    h('div', { className: 'gwb-field' },
      h('label', { className: 'gwb-label' }, t('logCountLabel'), h(HelpTip, { text: t('logCountHint') })),
      h('input', { className: 'gwb-input', inputMode: 'numeric', value: form.logCount, onChange: (e) => set('logCount', e.target.value) })),
    h('label', { className: 'gwb-check' },
      h('input', { type: 'checkbox', checked: form.allowForceSwitch, onChange: (e) => set('allowForceSwitch', e.target.checked) }),
      t('forceSwitchLabel'),
      h(HelpTip, { text: t('forceSwitchHint') })),
    h('label', { className: 'gwb-check' },
      h('input', { type: 'checkbox', checked: form.allowForceWorktreeRemove, onChange: (e) => set('allowForceWorktreeRemove', e.target.checked) }),
      t('forceRemoveLabel'),
      h(HelpTip, { text: t('forceRemoveHint') })),
    h('div', { className: 'gwb-actions' },
      h('button', { className: 'gwb-btn', disabled: saving, onClick: save }, saving ? t('saving') : t('save')),
      status !== null && h('span', { className: 'gwb-status ' + status.kind }, status.message)))
}

// ---------------------------------------------------------------------------
// Sidebar button + overlay panel
// ---------------------------------------------------------------------------
/** Tiny module-level store shared by the footer button and the overlay panel. */
let panelOpen = false
const panelListeners = new Set()
function subscribePanel(listener) { panelListeners.add(listener); return () => panelListeners.delete(listener) }
function getPanelOpen() { return panelOpen }
function setPanelOpen(value) { panelOpen = value; for (const l of [...panelListeners]) l() }

function basename(path) {
  const trimmed = String(path).replace(/[\\/]+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || trimmed
}

const BRANCH_ICON = h('svg', { width: 14, height: 14, viewBox: '0 0 16 16', fill: 'currentColor', 'aria-hidden': true },
  h('path', { d: 'M11.75 2.5a1.75 1.75 0 1 0 1.75 1.75 1.75 1.75 0 0 0-1.75-1.75Zm0 2.5a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5Zm-7.5 5a1.75 1.75 0 1 0 1.75 1.75 1.75 1.75 0 0 0-1.75-1.75Zm0 2.5a.75.75 0 1 1 0-1.5.75.75 0 0 1 0 1.5Zm7.5-6.5v.5a2.75 2.75 0 0 1-2.75 2.75H6a1.25 1.25 0 0 0-1.25 1.25v.75a1.75 1.75 0 1 1-1.5 0v-5.5a1.75 1.75 0 1 1 1.5 0v.75A1.25 1.25 0 0 0 6 7.75h2.75a1.25 1.25 0 0 0 1.25-1.25v-.5a1.75 1.75 0 1 1 1.5 0Z' }))

function GitButton({ t, wide }) {
  const open = React.useSyncExternalStore(subscribePanel, getPanelOpen)
  return h('button', {
    type: 'button',
    className: 'gwb-nav-btn' + (open ? ' gwb-nav-btn-active' : ''),
    'aria-label': t('navLabel'),
    title: t('navLabel'),
    onClick: () => setPanelOpen(!open),
  }, BRANCH_ICON, wide && h('span', { className: 'gwb-nav-btn-label' }, t('tabLabel')))
}

/** Fetch JSON from a same-origin endpoint with a tiny error surface. */
function fetchJson(url, options) {
  return fetch(url, options).then((res) => res.text().then((text) => {
    let body = {}
    try { body = text ? JSON.parse(text) : {} } catch { body = { error: text.slice(0, 200) } }
    return { status: res.status, body }
  }))
}

function GitPanel({ t }) {
  const open = React.useSyncExternalStore(subscribePanel, getPanelOpen)
  const [workspaces, setWorkspaces] = useState(null)
  const [path, setPath] = useState('')
  const [git, setGit] = useState(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const [newBranch, setNewBranch] = useState('')
  const [newWt, setNewWt] = useState('')
  const [switchTarget, setSwitchTarget] = useState('')
  const [stashMsg, setStashMsg] = useState('')
  const [decision, setDecision] = useState(null)
  const [confirmWt, setConfirmWt] = useState(null)

  const loadState = useCallback((target) => {
    if (!target) return
    setGit('loading')
    fetchJson('/dsh-git-workbench/state?path=' + encodeURIComponent(target), { cache: 'no-store' })
      .then(({ body }) => setGit(body.ok && body.git ? body.git : null))
      .catch(() => setGit('error'))
  }, [])

  useEffect(() => {
    if (!open) return
    injectStyles()
    setMsg(null)
    setDecision(null)
    setConfirmWt(null)
    fetchJson('/dsh-git-workbench/workspaces', { cache: 'no-store' })
      .then(({ body }) => {
        const list = (body.workspaces || []).map((w) => ({ path: w.path, title: w.title || basename(w.path) }))
        setWorkspaces(list)
        const next = list.length > 0 ? list[0].path : ''
        setPath((prev) => (prev && list.some((w) => w.path === prev) ? prev : next))
      })
      .catch(() => setWorkspaces([]))
  }, [open])

  useEffect(() => {
    if (open && path) loadState(path)
  }, [open, path, loadState])

  if (!open) return null

  const runOp = (action, params) => {
      setBusy(true)
      setMsg(null)
      setDecision(null)
      fetchJson('/dsh-git-workbench/op', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ path: path, action: action, ...params }),
      })
        .then(function (pair) {
          var status = pair.status, body = pair.body
          if (body.needsDecision) {
            setDecision({ action: action, params: params, options: body.options || [] })
            setMsg({ kind: 'err', text: body.text || t('decisionTitle') })
            return
          }
          if (status === 200 && body.ok) {
            if (action === 'worktree_add') {
              var m = /at ([^ ]+)/.exec(body.text || '')
              setMsg({ kind: 'ok', text: (body.text || '') + (m ? ' — ' + t('openNewSession') + ' ' + m[1] : '') })
            } else {
              setMsg({ kind: 'ok', text: body.text })
            }
            loadState(path)
          } else {
            setMsg({ kind: 'err', text: body.error || body.text || 'failed' })
          }
        })
        .catch(function (error) { setMsg({ kind: 'err', text: String(error) }) })
        .finally(function () { setBusy(false) })
    }

    const decide = function (option) {
      if (!decision) return
      if (option === 'cancel') { setDecision(null); setMsg(null); return }
      const params = Object.assign({}, decision.params)
      if (decision.action === 'worktree_remove') {
        params.force = option === 'force'
        delete params.mode
      } else {
        params.mode = option === 'stash' ? 'stash' : 'force'
      }
      runOp(decision.action, params)
    }

    const statusParts = []
    if (git && git.status) {
      const s = git.status
      if (s.conflicts > 0) statusParts.push(s.conflicts + (s.conflicts > 1 ? ' conflicts' : ' conflict'))
      if (s.staged > 0) statusParts.push(s.staged + ' staged')
      if (s.unstaged > 0) statusParts.push(s.unstaged + ' modified')
      if (s.untracked > 0) statusParts.push(s.untracked + ' untracked')
    }

    const branchOptions = (git && Array.isArray(git.branches) ? git.branches : []).map(function (b) {
      return h('option', { key: b.name, value: b.name }, b.name + (b.current ? ' (current)' : ''))
    })

    // --- build the panel body as an array of children (paren-safe by construction) ---
    const children = []

    children.push(
      h('div', { className: 'gwb-panel-head' },
        h('h3', { className: 'gwb-panel-title' }, t('panelTitle')),
        h('button', { type: 'button', className: 'gwb-close', 'aria-label': t('close'), onClick: function () { setPanelOpen(false) } }, '×')))

    children.push(
      h('div', { className: 'gwb-field' },
        h('label', { className: 'gwb-label' }, t('workspace')),
        h('select', {
          className: 'gwb-input',
          value: path,
          disabled: (workspaces || []).length === 0,
          onChange: function (e) { setPath(e.target.value) },
        }, (workspaces || []).map(function (w) {
          return h('option', { key: w.path, value: w.path }, w.title + ' — ' + w.path)
        }))))

    if ((workspaces || []).length === 0) {
      children.push(h('p', { className: 'gwb-hint' }, t('noWorkspaces')))
    }

    if (git === 'loading') children.push(h('p', { className: 'gwb-hint' }, t('loading')))
    if (git === 'error') children.push(h('p', { className: 'gwb-status err' }, t('loadFailed')))
    if (git === null) children.push(h('p', { className: 'gwb-hint' }, t('notRepo')))

    if (git && git !== 'loading' && git !== 'error') {
      children.push(
        h('div', { className: 'gwb-branch' },
          h('span', { className: 'gwb-branch-name' }, git.branch || 'detached @ ' + git.head),
          git.upstream ? h('span', { className: 'gwb-chip' },
            (git.ahead > 0 ? 'ahead ' + git.ahead + ' ' : '') + (git.behind > 0 ? 'behind ' + git.behind : '') + (git.ahead === 0 && git.behind === 0 ? 'synced' : '')) : null,
          statusParts.length > 0
            ? h('span', { className: 'gwb-chip dirty' }, statusParts.join(' · '))
            : h('span', { className: 'gwb-chip clean' }, t('worktreeStatus') + ': clean')))

      if (decision) {
        children.push(
          h('div', { className: 'gwb-decision' },
            h('span', null, t('decisionTitle')),
            decision.options.map(function (o) {
              if (o === 'cancel') return null
              return h('button', {
                key: o,
                type: 'button',
                className: 'gwb-btn ghost' + (o === 'force' ? ' danger' : ''),
                disabled: busy,
                onClick: function () { decide(o) },
              }, o === 'stash' ? t('decisionStash') : o === 'force' ? t('decisionForce') : o)
            }),
            h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy, onClick: function () { decide('cancel') } }, t('cancel'))))
      }

      children.push(
        h('div', { className: 'gwb-field' },
          h('label', { className: 'gwb-label' }, t('switchTo')),
          h('div', { className: 'gwb-inline' },
            h('select', { className: 'gwb-input', value: switchTarget, onChange: function (e) { setSwitchTarget(e.target.value) } },
              h('option', { value: '' }, t('noBranches')), branchOptions),
            h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy || !switchTarget, onClick: function () { runOp('switch', { branch: switchTarget }); setSwitchTarget('') } }, t('switch')))))

      children.push(
        h('div', { className: 'gwb-field' },
          h('label', { className: 'gwb-label' }, t('newBranch')),
          h('div', { className: 'gwb-inline' },
            h('input', { className: 'gwb-input', value: newBranch, placeholder: t('branchPh'), onChange: function (e) { setNewBranch(e.target.value) } }),
            h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy || !newBranch.trim(), onClick: function () { runOp('branch', { name: newBranch.trim() }); setNewBranch('') } }, t('newBranch')))))

      children.push(
        h('div', { className: 'gwb-field' },
          h('label', { className: 'gwb-label' }, t('newWt')),
          h('div', { className: 'gwb-inline' },
            h('input', { className: 'gwb-input', value: newWt, placeholder: t('wtPh'), onChange: function (e) { setNewWt(e.target.value) } }),
            h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy || !newWt.trim(), onClick: function () { runOp('worktree_add', { branch: newWt.trim() }); setNewWt('') } }, t('newWt')))))

      children.push(
        h('div', null,
          h('span', { className: 'gwb-label' }, t('worktrees')),
          h('ul', { className: 'gwb-list' },
            git.worktrees.length === 0 ? h('li', { className: 'gwb-item' }, h('span', { className: 'gwb-item-main gwb-item-sub' }, t('noWorktrees'))) : null,
            git.worktrees.map(function (w) {
              var actions
              if (confirmWt === w.path) {
                actions = h('span', { className: 'gwb-inline' },
                  h('button', { type: 'button', className: 'gwb-btn danger', disabled: busy, onClick: function () { runOp('worktree_remove', { pathTarget: w.path }); setConfirmWt(null) } }, t('remove')),
                  h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy, onClick: function () { setConfirmWt(null) } }, t('cancel')))
              } else {
                actions = h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy, onClick: function () { setConfirmWt(w.path) } }, t('remove'))
              }
              return h('li', { key: w.path, className: 'gwb-item' + (w.current ? ' gwb-current' : '') },
                h('span', { className: 'gwb-item-main' },
                  w.path,
                  h('span', { className: 'gwb-item-sub' }, ' (' + (w.branch || 'detached') + (w.current ? ', current' : '') + ')')),
                actions)
            }))))

      children.push(
        h('div', null,
          h('span', { className: 'gwb-label' }, t('stashes')),
          h('div', { className: 'gwb-inline', style: { marginTop: 6, marginBottom: 6 } },
            h('input', { className: 'gwb-input', value: stashMsg, placeholder: t('stashMsgPh'), onChange: function (e) { setStashMsg(e.target.value) } }),
            h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy, onClick: function () { runOp('stash', { stashAction: 'push', message: stashMsg.trim() || undefined }); setStashMsg('') } }, t('stashPush'))),
          h('ul', { className: 'gwb-list' },
            git.stashes.length === 0 ? h('li', { className: 'gwb-item' }, h('span', { className: 'gwb-item-main gwb-item-sub' }, t('noStashes'))) : null,
            git.stashes.map(function (s) {
              return h('li', { key: s.id, className: 'gwb-item' },
                h('span', { className: 'gwb-item-main' }, s.id + (s.branch ? ' (' + s.branch + ')' : '') + ': ' + s.message),
                h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy, onClick: function () { runOp('stash', { stashAction: 'pop', stashId: s.id }) } }, 'pop'),
                h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy, onClick: function () { runOp('stash', { stashAction: 'drop', stashId: s.id }) } }, 'drop'))
            }))))

      children.push(
        h('div', null,
          h('span', { className: 'gwb-label' }, t('commits')),
          h('ul', { className: 'gwb-list' },
            git.commits.length === 0 ? h('li', { className: 'gwb-item' }, h('span', { className: 'gwb-item-main gwb-item-sub' }, t('noCommits'))) : null,
            git.commits.map(function (c) {
              return h('li', { key: c.hash, className: 'gwb-item' },
                h('span', { className: 'gwb-item-main' },
                  h('span', { style: { fontFamily: 'var(--ds-font-family-code,ui-monospace,monospace)' } }, c.hash),
                  ' ' + (c.subject || '')))
            }))))
    }

    if (msg) children.push(h('p', { className: 'gwb-status ' + msg.kind }, msg.text))

    children.push(
      h('div', { className: 'gwb-actions' },
        h('button', { type: 'button', className: 'gwb-btn ghost', disabled: busy || !path, onClick: function () { loadState(path) } }, t('refresh')),
        busy ? h('span', { className: 'gwb-status' }, t('busy')) : null))

    return h('div', { className: 'gwb-backdrop', onClick: function (e) { if (e.target === e.currentTarget) setPanelOpen(false) } },
      h('div', { className: 'gwb-panel', role: 'dialog', 'aria-label': t('panelTitle') }, children))
  }

// ---------------------------------------------------------------------------
// Composer top row: git status strip + environment dropdown (new-session + session)
// ---------------------------------------------------------------------------
/**
 * Rendered through conversation.input.dock (hero and active composer), then
 * portaled into the model-shortcut row when it is present. Shows the current session's git state and lets the user pick the working environment:
 *   1. use the current branch (default)
 *   2. create a new branch (disabled while the tree is dirty)
 *   3. create a new worktree (disabled while the tree is dirty)
 * Creating a worktree registers the new directory as a workspace, so a
 * "open session in the new worktree" button can switch over via startSession().
 */
function GitDock({ zone, t, workspaces }) {
  const session = zone && zone.session ? zone.session : null
  const sessionId = session ? (session.sessionId ?? session.id ?? null) : null
  const [git, setGit] = useState(null)
  const [workspacePath, setWorkspacePath] = useState(null)
  const [loadError, setLoadError] = useState(false)
  const [choice, setChoice] = useState('current')
  const [branchName, setBranchName] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const [newWtWorkspaceId, setNewWtWorkspaceId] = useState(null)
  const [shortcutRow, setShortcutRow] = useState(null)

  const load = useCallback(function () {
    if (!sessionId) { setGit(null); setLoadError(false); return }
    fetchJson('/dsh-git-workbench/session-state?sessionId=' + encodeURIComponent(sessionId), { cache: 'no-store' })
      .then(function (pair) {
        if (pair.status !== 200 || !pair.body.ok) { setLoadError(true); return }
        setLoadError(false)
        setWorkspacePath(pair.body.path || null)
        setGit(pair.body.git || null)
      })
      .catch(function () { setLoadError(true) })
  }, [sessionId])

  useEffect(function () { setGit(null); setLoadError(false); injectStyles(); load() }, [load])
  useEffect(function () {
    if (typeof document === 'undefined' || typeof MutationObserver === 'undefined') return
    var slot = document.querySelector('[data-slot="conversation.input.dock"]')
    if (!slot) return
    var syncShortcutRow = function () {
      var next = slot.querySelector('[data-model-preset-actions]')
      setShortcutRow(function (current) { return current === next ? current : next })
    }
    syncShortcutRow()
    var observer = new MutationObserver(syncShortcutRow)
    observer.observe(slot, { childList: true })
    return function () { observer.disconnect() }
  }, [])
  useEffect(function () {
    if (!sessionId) return
    var timer = setInterval(load, 15000)
    return function () { clearInterval(timer) }
  }, [sessionId, load])

  if (!sessionId || (git === null && !loadError)) return null

  var dirty = false
  var statusCounts = ''
  if (git && git.status) {
    var s = git.status
    dirty = s.conflicts > 0 || s.staged > 0 || s.unstaged > 0 || s.untracked > 0
    var parts = []
    if (s.conflicts > 0) parts.push(s.conflicts + (s.conflicts > 1 ? ' conflicts' : ' conflict'))
    if (s.staged > 0) parts.push(s.staged + ' staged')
    if (s.unstaged > 0) parts.push(s.unstaged + ' modified')
    if (s.untracked > 0) parts.push(s.untracked + ' untracked')
    statusCounts = parts.join(' · ')
  }

  var runChoice = function () {
    if (choice === 'current' || busy) return
    var name = branchName.trim()
    if (!name) return
    setBusy(true)
    setMsg(null)
    var action = choice === 'newBranch' ? 'branch' : 'worktree_add'
    fetchJson('/dsh-git-workbench/op', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: workspacePath, action: action, name: name, branch: name }),
    })
      .then(function (pair) {
        var body = pair.body
        if (pair.status === 200 && body.ok) {
          setMsg({ kind: 'ok', text: body.text })
          if (body.workspaceId) setNewWtWorkspaceId(body.workspaceId)
          setBranchName('')
          setChoice('current')
          load()
        } else if (body.needsDecision) {
          setMsg({ kind: 'err', text: (body.text || '') + ' — ' + t('dockDirtyHint') })
        } else {
          setMsg({ kind: 'err', text: body.error || body.text || 'failed' })
        }
      })
      .catch(function (err) { setMsg({ kind: 'err', text: String(err) }) })
      .finally(function () { setBusy(false) })
  }

  var stashFirst = function () {
    if (busy) return
    setBusy(true)
    setMsg(null)
    fetchJson('/dsh-git-workbench/op', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: workspacePath, action: 'stash', stashAction: 'push' }),
    })
      .then(function (pair) {
        if (pair.status === 200 && pair.body.ok) { setMsg({ kind: 'ok', text: pair.body.text }); load() }
        else setMsg({ kind: 'err', text: pair.body.error || pair.body.text || 'failed' })
      })
      .catch(function (err) { setMsg({ kind: 'err', text: String(err) }) })
      .finally(function () { setBusy(false) })
  }

  var dock = h('div', { className: 'gwb-dock' },
    h('div', { className: 'gwb-dock-row' },
      loadError && h('span', { className: 'gwb-dock-hint err' }, t('loadFailed')),
      git && h('span', { className: 'gwb-dock-branch' },
        h('span', { className: 'gwb-chip ' + (dirty ? 'dirty' : 'clean') }, git.branch || 'detached'),
        h('span', { className: 'gwb-dock-hint' }, dirty ? statusCounts : t('worktreeStatus') + ': clean'))),
    git && h('div', { className: 'gwb-dock-row' },
      h('select', { className: 'gwb-dock-select', value: choice, disabled: busy, onChange: function (e) { setChoice(e.target.value); setMsg(null) } },
        h('option', { value: 'current' }, t('dockCurrent')),
        h('option', { value: 'newBranch', disabled: dirty }, t('dockNewBranch')),
        h('option', { value: 'newWt', disabled: dirty }, t('dockNewWt'))),
      choice !== 'current' && dirty && h('span', { className: 'gwb-dock-hint err' }, t('dockDirtyHint')),
      choice !== 'current' && !dirty && h('input', {
        className: 'gwb-dock-input',
        value: branchName,
        placeholder: t(choice === 'newBranch' ? 'dockBranchName' : 'dockWtBranchName'),
        onChange: function (e) { setBranchName(e.target.value) },
      }),
      choice !== 'current' && !dirty && h('button', { type: 'button', className: 'gwb-dock-btn primary', disabled: busy || !branchName.trim(), onClick: runChoice },
        t(choice === 'newBranch' ? 'dockCreateBranch' : 'dockCreateWt')),
      choice !== 'current' && dirty && h('button', { type: 'button', className: 'gwb-dock-btn', disabled: busy, onClick: stashFirst }, t('dockStash'))),
    newWtWorkspaceId && h('div', { className: 'gwb-dock-row' },
      h('button', { type: 'button', className: 'gwb-dock-btn primary', onClick: function () { workspaces.startSession(newWtWorkspaceId) } }, t('dockOpenNewSession'))),
    msg && h('span', { className: 'gwb-status ' + msg.kind }, msg.text))
  return shortcutRow ? ReactDOM.createPortal(dock, shortcutRow) : dock
}


exports.name = 'dsh-git-workbench'
exports.inject = ['slots', 'locale', 'workspaces']
exports.apply = function apply(ctx) {
  ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'dsh-git-workbench: dictionaries')
  const t = ctx.locale.bind(NS)

  ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
    name: 'settings.plugins.tab',
    id: 'git-workbench',
    order: 40,
    label: () => t('tabLabel'),
    locale: NS,
    inject: () => ({ t }),
  }, () => h(GitWorkbenchPanel, { t })))

  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'git-workbench',
    order: 20,
    label: () => t('navLabel'),
    locale: NS,
    inject: () => ({ t }),
  }, (props) => h(GitButton, { t, wide: props && props.wide })))

  ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'git-workbench-panel',
    order: 30,
    label: () => t('navLabel'),
    locale: NS,
    inject: () => ({ t }),
  }, () => h(GitPanel, { t })))

  ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
    name: 'conversation.input.dock',
    id: 'git-workbench',
    order: 20,
    label: () => t('tabLabel'),
    locale: NS,
    inject: () => ({ t }),
  }, (props) => h(GitDock, { zone: props, t, workspaces: ctx.workspaces })))
}

return module.exports; } });
