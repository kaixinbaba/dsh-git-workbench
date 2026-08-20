import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { dirname, resolve } from 'node:path'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const manifest = JSON.parse(await readFile(resolve(root, 'package.json'), 'utf8'))

function responseCapture() {
  return { status: null, headers: null, body: null, writeHead(status, headers) { this.status = status; this.headers = headers }, end(body) { this.body = body } }
}

test('host export is canonical and patch inserts exactly one plugin row', async () => {
  const host = await import(resolve(root, manifest.exports['.'].replace(/^\.\//, '')))
  assert.equal(host.name, manifest.name)
  assert.equal(typeof host.apply, 'function')
  assert.equal('default' in host, false)
  const patch = await readFile(resolve(root, manifest.dsh.bundle.patch), 'utf8')
  assert.equal((patch.match(/^\s*- id:/gm) ?? []).length, 1)
  assert.match(patch, new RegExp('name: [\\\'\"]?' + manifest.name + '[\\\'\"]?'))
})

test('apply wires command, tool, routes, and route disposal with deterministic host fakes', async () => {
  const host = await import(resolve(root, manifest.exports['.'].replace(/^\.\//, '')))
  const commands = [], registeredTools = [], routes = [], effects = []
  const hostCtx = {
    webServer: { register(definition) { routes.push(definition); return () => { const i = routes.indexOf(definition); if (i >= 0) routes.splice(i, 1) } } },
    workspaceRegistry: { list: () => [{ path: '/tmp/repo', title: 'repo' }], create: async () => ({ id: 'wt-1' }) },
    sessions: { get: () => ({ header: { cwd: '/tmp/repo' } }) },
    effect(install) { const dispose = install(); effects.push(dispose); return dispose },
  }
  const ctx = {
    commands: { register(definition) { commands.push(definition); return () => {} } },
    tools: { register(definition) { registeredTools.push(definition); return () => {} } },
    on() {},
    inject(_deps, callback) { callback(hostCtx) },
    effect(install) { const dispose = install(); effects.push(dispose); return dispose },
    logger: { info() {} },
  }
  host.apply(ctx, {})
  assert.equal(commands[0]?.name, 'git')
  assert.equal(registeredTools[0]?.name, 'git_workbench')
  assert.deepEqual(routes.map((route) => route.path), [
    '/dsh-git-workbench/config',
    '/dsh-git-workbench/workspaces',
    '/dsh-git-workbench/state',
    '/dsh-git-workbench/op',
    '/dsh-git-workbench/session-state',
  ])
  const op = routes.find((route) => route.path.endsWith('/op'))
  const response = responseCapture()
  const request = { method: 'POST', headers: { origin: 'http://localhost', host: 'localhost' }, async *[Symbol.asyncIterator]() { yield JSON.stringify({ action: 'status' }) } }
  await op.handler(request, response)
  assert.equal(response.status, 400)
  for (const dispose of effects) dispose?.()
  assert.equal(routes.length, 0)
})

test('real client bundle hands off package id and workspace-aware composer requests', async () => {
  const source = await readFile(resolve(root, 'client/client.js'), 'utf8')
  assert.match(source, /__ModuleLoader__\.load\(\{\s*id:\s*["']dsh-git-workbench["']/)
  assert.match(source, /JSON\.stringify\(\{ path: workspacePath, action: action, name: name, branch: name \}\)/)
  assert.match(source, /JSON\.stringify\(\{ path: workspacePath, action: 'stash', stashAction: 'push' \}\)/)
})
