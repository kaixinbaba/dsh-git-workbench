import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8')

function sameDeps(left, right) {
  return left !== undefined && right !== undefined && left.length === right.length && left.every((value, index) => Object.is(value, right[index]))
}

function createRuntime(fetchImpl) {
  const fetchCalls = []
  const fetchWithRecording = (url, options) => {
    fetchCalls.push({ url, options: options ?? {} })
    return fetchImpl(url, options)
  }
  let loaded
  let currentRunner = null
  let styleInjected = false
  const observers = []
  const intervals = []
  const slot = {
    target: null,
    querySelector(selector) {
      return selector === '[data-model-preset-actions]' ? this.target : null
    },
  }
  const document = {
    body: {},
    head: { appendChild() { styleInjected = true } },
    createElement() { return { dataset: {}, textContent: '' } },
    querySelector(selector) {
      if (selector === 'style[data-plugin-css="dsh-git-workbench"]') return styleInjected ? {} : null
      if (selector === '[data-slot="conversation.input.dock"]') return slot
      return null
    },
  }
  class MutationObserver {
    constructor(callback) {
      this.callback = callback
      this.disconnected = false
      observers.push(this)
    }
    observe() {}
    disconnect() { this.disconnected = true }
    trigger() { if (!this.disconnected) this.callback() }
  }
  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
    useState(initial) { return currentRunner.useState(initial) },
    useEffect(effect, deps) { return currentRunner.useEffect(effect, deps) },
    useCallback(callback, deps) { return currentRunner.useCallback(callback, deps) },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }
  const ReactDOM = {
    createPortal(node, target) { return { kind: 'portal', node, target } },
  }
  const context = {
    document,
    MutationObserver,
    fetch: fetchWithRecording,
    setInterval(callback) { intervals.push(callback); return intervals.length },
    clearInterval() {},
    window: { __ModuleLoader__: { load(value) { loaded = value } } },
  }
  vm.runInNewContext(source, context, { filename: 'client.js' })
  const client = loaded.factory((id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return ReactDOM
    throw new Error('unexpected dependency: ' + id)
  })

  const entries = new Map()
  client.apply({
    effect(install) { return install() },
    locale: {
      register() { return () => {} },
      bind() { return (key) => key },
    },
    slots: {
      inject(_name, install) { install() },
      register(options, component) {
        entries.set(options.name, { options, component })
        return () => { entries.delete(options.name) }
      },
    },
    workspaces: { startSession() {} },
  })

  function mountComposer() {
    const entry = entries.get('conversation.input.dock')
    const wrapper = entry.component({ session: { sessionId: 'session-1' } })
    const states = []
    const effects = []
    const callbacks = []
    let hookIndex = 0
    let rendering = false
    let rerender = false
    let output = null
    const pendingEffects = []

    const runner = {
      useState(initial) {
        const index = hookIndex++
        if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial
        return [states[index], (next) => {
          const value = typeof next === 'function' ? next(states[index]) : next
          if (Object.is(value, states[index])) return
          states[index] = value
          if (rendering) rerender = true
          else runner.render()
        }]
      },
      useEffect(effect, deps) {
        const index = hookIndex++
        const previous = effects[index]
        if (previous !== undefined && sameDeps(previous.deps, deps)) return
        pendingEffects.push({ index, effect, deps })
      },
      useCallback(callback, deps) {
        const index = hookIndex++
        const previous = callbacks[index]
        if (previous !== undefined && sameDeps(previous.deps, deps)) return previous.callback
        callbacks[index] = { callback, deps }
        return callback
      },
      render() {
        if (rendering) { rerender = true; return output }
        do {
          rerender = false
          hookIndex = 0
          pendingEffects.length = 0
          rendering = true
          currentRunner = runner
          output = wrapper.type(wrapper.props)
          currentRunner = null
          for (const pending of pendingEffects) {
            effects[pending.index]?.cleanup?.()
            const cleanup = pending.effect()
            effects[pending.index] = { deps: pending.deps, cleanup }
          }
          rendering = false
        } while (rerender)
        return output
      },
      output() { return output },
    }
    runner.render()
    return runner
  }

  return { mountComposer, observers, intervals, slot, fetchCalls }
}

function deferredResponse(status, body) {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return {
    promise,
    resolve() { resolve({ status, text: async () => JSON.stringify(body) }) },
  }
}

function textOf(node) {
  if (node === null || node === undefined || node === false) return ''
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.kind === 'portal') return textOf(node.node)
  return textOf(node.children)
}

function findNodes(node, predicate, result = []) {
  if (node === null || node === undefined || node === false) return result
  if (Array.isArray(node)) {
    node.forEach((child) => findNodes(child, predicate, result))
    return result
  }
  if (node.kind === 'portal') return findNodes(node.node, predicate, result)
  if (predicate(node)) result.push(node)
  findNodes(node.children, predicate, result)
  return result
}

function findByText(node, text) {
  return findNodes(node, (candidate) => candidate.type === 'button' && textOf(candidate.children) === text)[0]
}

async function flush() {
  await new Promise((resolve) => setImmediate(resolve))
}

test('non-git workspaces stay hidden during initial load and polling', async () => {
  const initial = deferredResponse(200, { ok: true, git: null })
  const poll = deferredResponse(200, { ok: true, git: null })
  const responses = [initial, poll]
  const runtime = createRuntime(() => responses.shift().promise)
  const composer = runtime.mountComposer()

  assert.equal(composer.output(), null)
  initial.resolve()
  await flush()
  assert.equal(composer.output(), null)

  runtime.intervals[0]()
  assert.equal(composer.output(), null)
  poll.resolve()
  await flush()
  assert.equal(composer.output(), null)
})

test('resolved HTTP failures render an error instead of impersonating non-git', async () => {
  const failure = deferredResponse(500, { ok: false, error: 'broken endpoint' })
  const runtime = createRuntime(() => failure.promise)
  const composer = runtime.mountComposer()

  failure.resolve()
  await flush()
  assert.match(textOf(composer.output()), /loadFailed/)
})

test('shortcut row discovery and removal move the live composer portal', async () => {
  const response = deferredResponse(200, {
    ok: true,
    git: { branch: 'main', status: { conflicts: 0, staged: 0, unstaged: 0, untracked: 0 } },
  })
  const runtime = createRuntime(() => response.promise)
  const composer = runtime.mountComposer()
  response.resolve()
  await flush()
  assert.equal(composer.output().props.className, 'gwb-dock')

  const shortcutRow = { id: 'shortcut-row' }
  runtime.slot.target = shortcutRow
  runtime.observers[0].trigger()
  assert.equal(composer.output().kind, 'portal')
  assert.equal(composer.output().target, shortcutRow)

  runtime.slot.target = null
  runtime.observers[0].trigger()
  assert.equal(composer.output().props.className, 'gwb-dock')
})

test('composer creates a branch through the rendered controls', async () => {
  const initial = deferredResponse(200, {
    ok: true,
    path: '/workspace/project',
    git: { branch: 'main', status: { conflicts: 0, staged: 0, unstaged: 0, untracked: 0 } },
  })
  const operation = deferredResponse(200, { ok: true, text: 'created' })
  const reload = deferredResponse(200, { ok: true, path: '/workspace/project', git: { branch: 'feature/demo', status: { conflicts: 0, staged: 0, unstaged: 0, untracked: 0 } } })
  const responses = [initial, operation, reload]
  const runtime = createRuntime(() => responses.shift().promise)
  const composer = runtime.mountComposer()

  initial.resolve()
  await flush()
  const select = findNodes(composer.output(), (node) => node.type === 'select' && node.props.className === 'gwb-dock-select')[0]
  assert.ok(select)
  select.props.onChange({ target: { value: 'newBranch' } })

  const input = findNodes(composer.output(), (node) => node.type === 'input' && node.props.className === 'gwb-dock-input')[0]
  assert.ok(input)
  input.props.onChange({ target: { value: 'feature/demo' } })
  const createButton = findByText(composer.output(), 'dockCreateBranch')
  assert.ok(createButton)
  createButton.props.onClick()

  assert.equal(runtime.fetchCalls.length, 2)
  assert.equal(runtime.fetchCalls[1].url, '/dsh-git-workbench/op')
  assert.equal(runtime.fetchCalls[1].options.method, 'POST')
  assert.deepEqual(JSON.parse(runtime.fetchCalls[1].options.body), {
    path: '/workspace/project',
    action: 'branch',
    name: 'feature/demo',
    branch: 'feature/demo',
  })
  operation.resolve()
  await flush()
})

test('dirty composer stashes through the rendered control', async () => {
  const initial = deferredResponse(200, {
    ok: true,
    path: '/workspace/dirty',
    git: { branch: 'main', status: { conflicts: 0, staged: 0, unstaged: 1, untracked: 0 } },
  })
  const operation = deferredResponse(200, { ok: true, text: 'stashed' })
  const reload = deferredResponse(200, { ok: true, path: '/workspace/dirty', git: { branch: 'main', status: { conflicts: 0, staged: 0, unstaged: 0, untracked: 0 } } })
  const responses = [initial, operation, reload]
  const runtime = createRuntime(() => responses.shift().promise)
  const composer = runtime.mountComposer()

  initial.resolve()
  await flush()
  const select = findNodes(composer.output(), (node) => node.type === 'select' && node.props.className === 'gwb-dock-select')[0]
  assert.ok(select)
  select.props.onChange({ target: { value: 'newBranch' } })
  const stashButton = findByText(composer.output(), 'dockStash')
  assert.ok(stashButton)
  stashButton.props.onClick()

  assert.equal(runtime.fetchCalls.length, 2)
  assert.equal(runtime.fetchCalls[1].url, '/dsh-git-workbench/op')
  assert.equal(runtime.fetchCalls[1].options.method, 'POST')
  assert.deepEqual(JSON.parse(runtime.fetchCalls[1].options.body), {
    path: '/workspace/dirty',
    action: 'stash',
    stashAction: 'push',
  })
  operation.resolve()
  await flush()
})
