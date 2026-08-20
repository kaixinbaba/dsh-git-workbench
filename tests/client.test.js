import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'

const source = await readFile(new URL('../client/client.js', import.meta.url), 'utf8')

function loadClient(stateValues = []) {
  let loaded
  const states = [...stateValues]
  const React = {
    createElement(type, props, ...children) { return { type, props: props ?? {}, children } },
    useState(initial) { return [states.length > 0 ? states.shift() : initial, () => {}] },
    useEffect() {},
    useCallback(callback) { return callback },
    useSyncExternalStore(_subscribe, getSnapshot) { return getSnapshot() },
  }
  const ReactDOM = {
    createPortal(node, target) { return { kind: 'portal', node, target } },
  }
  const context = {
    window: { __ModuleLoader__: { load(value) { loaded = value } } },
  }
  vm.runInNewContext(source, context, { filename: 'client.js' })
  const client = loaded.factory((id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return ReactDOM
    throw new Error('unexpected dependency: ' + id)
  })
  return { client, React }
}

function registerComposer(client) {
  const entries = new Map()
  const slots = {
    inject(name, install) {
      install()
    },
    register(options, component) {
      entries.set(options.name, { options, component })
      return () => { entries.delete(options.name) }
    },
  }
  client.apply({
    effect(install) { return install() },
    locale: {
      register() { return () => {} },
      bind() { return (key) => key },
    },
    slots,
    workspaces: { startSession() {} },
  })
  return entries
}

test('composer workbench registers in the input dock', () => {
  const { client } = loadClient()
  const entries = registerComposer(client)
  assert.equal(entries.has('conversation.input.left'), false)
  assert.equal(entries.has('conversation.input.topRight'), false)

  const entry = entries.get('conversation.input.dock')
  assert.ok(entry)
  assert.equal(entry.options.id, 'git-workbench')
})

test('composer workbench renders the branch controls for a git repository', () => {
  const git = {
    branch: 'main',
    status: { conflicts: 0, staged: 0, unstaged: 0, untracked: 0 },
  }
  const { client } = loadClient([git])
  const entry = registerComposer(client).get('conversation.input.dock')
  const wrapper = entry.component({ session: { sessionId: 'session-1' } })
  const rendered = wrapper.type(wrapper.props)

  assert.equal(rendered.type, 'div')
  assert.equal(rendered.props.className, 'gwb-dock')
})

