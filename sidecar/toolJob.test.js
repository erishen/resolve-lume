'use strict'
// P1 guardrails for the async long-task substrate:
//   - tool jobs are durable and isolated from chat jobs (both use job_events)
//   - the detached wrapper records a recoverable result.json on every exit
//     path: success, timeout and external cancellation.

const { test, after } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-lume-tooljob-'))
process.env.DATA_DIR = DIR
const store = require('./store')
const WRAPPER = path.join(__dirname, 'scripts', 'run-long-tool.mjs')
const NODE = process.execPath

after(() => {
  try { fs.rmSync(DIR, { recursive: true, force: true }) } catch { /* best effort */ }
})

function runCase(name, cmd, timeoutMs, extra = {}) {
  const dir = path.join(DIR, `case-${name}`)
  fs.mkdirSync(dir, { recursive: true })
  const log = path.join(dir, 'run.log')
  const result = path.join(dir, 'result.json')
  const heartbeat = path.join(dir, 'heartbeat.json')
  const args = [
    WRAPPER,
    '--job-id', `tj_${name}`,
    '--log', log,
    '--result', result,
    '--heartbeat', heartbeat,
    '--timeout-ms', String(timeoutMs),
    '--cwd', dir,
    '--cmd', JSON.stringify(cmd),
    ...(extra.args || []),
  ]
  return { dir, log, result, heartbeat, args }
}

function readResult(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(fn, timeoutMs = 3000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const v = fn()
    if (v) return v
    await delay(20)
  }
  throw new Error('waitFor timed out')
}

test('toolJob CRUD is durable and isolated from chat jobs', () => {
  store.toolJob.create({
    id: 'tj_crud', tool: 'article-write', status: 'queued', args: { project: '7' },
  })
  assert.deepStrictEqual(store.job.get('tj_crud'), null, 'chat jobs must not see tool jobs')
  const updated = store.toolJob.update('tj_crud', { status: 'running', pid: 42 })
  assert.strictEqual(updated.status, 'running')
  assert.strictEqual(store.toolJob.get('tj_crud').pid, 42)
  assert.strictEqual(store.toolJob.list().length, 1)
  store.toolJob.remove('tj_crud')
  assert.strictEqual(store.toolJob.get('tj_crud'), null)
})

test('toolJob event log supports seq replay without rewriting meta', () => {
  const id = 'tj_events'
  store.toolJob.create({ id, tool: 'article-write', status: 'queued' })
  store.toolJob.appendEvent(id, { seq: 1, type: 'queued', ts: 1 })
  store.toolJob.appendEvent(id, { seq: 2, type: 'progress', text: 'phase 2' })
  store.toolJob.appendEvent(id, { seq: 3, type: 'succeeded', zhPath: '/tmp/zh.md' })
  assert.deepStrictEqual(store.toolJob.events(id, 1).map((e) => e.type), ['progress', 'succeeded'])
  assert.strictEqual(store.toolJob.get(id).eventCount, 3)
  assert.strictEqual(store.job.get(id), null, 'events must not leak into chat jobs')
})

test('wrapper records success with stdout, stderr and no temp leftovers', () => {
  const c = runCase('ok', [NODE, '-e', "console.log('hello');console.error('warn')"], 5000)
  const r = spawnSync(NODE, c.args, { encoding: 'utf8', timeout: 10_000 })
  assert.strictEqual(r.status, 0, r.stderr)
  const out = readResult(c.result)
  assert.strictEqual(out.ok, true)
  assert.strictEqual(out.code, 0)
  assert.match(out.stdoutTail, /hello/)
  assert.match(out.stderrTail, /warn/)
  assert.match(fs.readFileSync(c.log, 'utf8'), /hello/)
  assert.ok(!fs.readdirSync(c.dir).some((f) => f.startsWith('result.json.tmp')))
  assert.strictEqual(JSON.parse(fs.readFileSync(c.heartbeat, 'utf8')).status, 'succeeded')
})

test('wrapper turns a hung child into a timed-out result.json', () => {
  const c = runCase('timeout', [NODE, '-e', 'setTimeout(() => {}, 10000)'], 300)
  const r = spawnSync(NODE, c.args, { encoding: 'utf8', timeout: 10_000 })
  assert.strictEqual(r.status, 0, r.stderr)
  const out = readResult(c.result)
  assert.strictEqual(out.timedOut, true)
  assert.strictEqual(out.ok, false)
  assert.ok(out.durationMs >= 250 && out.durationMs < 3000, `duration=${out.durationMs}`)
  assert.match(fs.readFileSync(c.log, 'utf8'), /timeout after 300ms/)
})

test('wrapper is detached: killing it leaves the child alive for recovery', async () => {
  const c = runCase('orphan', [NODE, '-e', 'setInterval(() => {}, 1000)'], 30_000)
  const child = spawn(NODE, c.args, { stdio: 'ignore' })
  let childPid = null
  try {
    const hb = await waitFor(() => {
      try {
        const h = JSON.parse(fs.readFileSync(c.heartbeat, 'utf8'))
        return h.childPid ? h : null
      } catch { return null }
    })
    childPid = hb.childPid
    child.kill('SIGKILL')
    await new Promise((resolve) => child.once('exit', resolve))
    await delay(100)
    assert.strictEqual(fs.existsSync(c.result), false, 'no result was written on SIGKILL')
    assert.doesNotThrow(() => process.kill(childPid, 0), 'detached child must survive wrapper death')
  } finally {
    if (childPid) {
      try { process.kill(-childPid, 'SIGKILL') } catch { /* already gone */ }
    }
  }
})

test('wrapper cancellation kills the child group and writes a cancelled result', async () => {
  const c = runCase('cancel', [NODE, '-e', 'setInterval(() => {}, 1000)'], 30_000)
  const child = spawn(NODE, c.args, { stdio: 'ignore' })
  try {
    const hb = await waitFor(() => {
      try {
        const h = JSON.parse(fs.readFileSync(c.heartbeat, 'utf8'))
        return h.childPid ? h : null
      } catch { return null }
    })
    process.kill(hb.childPid, 0)
    child.kill('SIGTERM')
    await new Promise((resolve) => child.once('exit', resolve))
    const out = readResult(c.result)
    assert.strictEqual(out.cancelled, true)
    assert.strictEqual(out.ok, false)
    assert.strictEqual(JSON.parse(fs.readFileSync(c.heartbeat, 'utf8')).status, 'failed')
  } finally {
    if (!child.killed) child.kill('SIGKILL')
  }
})
