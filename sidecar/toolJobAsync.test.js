'use strict'
// P2 guardrails: a finished article must be reported as SUCCEEDED even when
// the wrapper exits non-zero afterwards, a running job must never expose
// paths, and a sidecar restart must settle/re-attach detached wrappers.

const { test, after } = require('node:test')
const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'resolve-lume-tooljob-p2-'))
process.env.DATA_DIR = DIR
const store = require('./store')
const toolJobs = require('./toolJobs')

after(() => {
  toolJobs._stopAll()
  try { fs.rmSync(DIR, { recursive: true, force: true }) } catch { /* best effort */ }
})

function seed(id, patch = {}) {
  store.toolJob.create({
    id,
    tool: 'article-write',
    args: { project: '7' },
    sessionId: 's1',
    status: 'running',
    startedAt: new Date().toISOString(),
    timeoutMs: 1_800_000,
    ...patch,
  })
  return toolJobs.jobDir(id)
}

function terminal(dir, { ok = true, code = 0, text = '', stdout = '', stderr = '' }) {
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'result.json'), JSON.stringify({
    ok, code, signal: null, timedOut: false, cancelled: false,
    stdoutTail: stdout, stderrTail: stderr, durationMs: 1234,
  }))
  fs.writeFileSync(path.join(dir, 'tool-result.json'), JSON.stringify({
    tool: 'article-write', args: { project: '7' }, text,
  }))
}

function delay(ms) {
  return new Promise((r) => setTimeout(r, ms))
}

async function waitFor(fn, timeoutMs = 4000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    const v = fn()
    if (v) return v
    await delay(20)
  }
  throw new Error('waitFor timed out')
}

test('finalize maps article paths to succeeded and appends a terminal event', () => {
  seed('tj_ok')
  terminal(toolJobs.jobDir('tj_ok'), {
    text: '> crewai-pse article generated\n> Chinese: /articles/zh/a.md\n> English: /articles/en/a.md\n',
  })
  const j = toolJobs.finalize('tj_ok')
  assert.strictEqual(j.status, 'succeeded')
  assert.strictEqual(j.result.zhPath, '/articles/zh/a.md')
  assert.strictEqual(j.result.enPath, '/articles/en/a.md')
  const ev = store.toolJob.events('tj_ok', 0)
  assert.strictEqual(ev[ev.length - 1].type, 'succeeded')
  assert.match(toolJobs.describe('tj_ok', 's1'), /Chinese: \/articles\/zh\/a\.md/)
})

test('non-zero exit after the article landed is still a success with a note', () => {
  seed('tj_late')
  terminal(toolJobs.jobDir('tj_late'), {
    ok: false,
    code: 1,
    text: '> Chinese: /articles/zh/b.md\n> English: /articles/en/b.md\n',
    stderr: 'publish step failed: HTTP 401',
  })
  const j = toolJobs.finalize('tj_late')
  assert.strictEqual(j.status, 'succeeded', 'late publish failure must not erase a finished article')
  assert.match(j.note, /HTTP 401/)
})

test('quarantine/error text fails the job instead of claiming an article', () => {
  seed('tj_bad')
  terminal(toolJobs.jobDir('tj_bad'), {
    text: 'error: article-write 未生成可发布文章（项目 oscar-paypal-lume）：质量闸门未通过',
  })
  const j = toolJobs.finalize('tj_bad')
  assert.strictEqual(j.status, 'failed')
  assert.match(j.error, /质量闸门/)
  assert.match(toolJobs.describe('tj_bad', 's1'), /状态：failed/)
  assert.doesNotMatch(toolJobs.describe('tj_bad', 's1'), /Chinese:/)
})

test('running jobs expose no paths and reject a foreign session', () => {
  seed('tj_running', { wrapperPid: process.pid })
  const msg = toolJobs.describe('tj_running', 's1')
  assert.match(msg, /仍在运行/)
  assert.doesNotMatch(msg, /Chinese:|English:/)
  assert.strictEqual(toolJobs.status('tj_running', 'other-session'), null)
})

test('boot recovery finalizes from result.json, re-attaches live wrappers, fails orphans', () => {
  const dirDone = seed('tj_recover_done')
  terminal(dirDone, { text: '> Chinese: /articles/zh/c.md\n' })

  seed('tj_recover_live', { wrapperPid: process.pid })
  seed('tj_recover_orphan', { wrapperPid: 2_147_483_647 })

  const r = toolJobs.recoverRunning()
  assert.ok(r.finalized.some((x) => x.id === 'tj_recover_done'))
  assert.ok(r.resumed.includes('tj_recover_live'))
  assert.ok(r.failed.includes('tj_recover_orphan'))
  assert.strictEqual(store.toolJob.get('tj_recover_done').status, 'succeeded')
  assert.strictEqual(store.toolJob.get('tj_recover_orphan').status, 'failed')
  assert.match(store.toolJob.get('tj_recover_orphan').error, /sidecar 重启/)
})

test('start validates inputs, dedupes in-flight jobs, and settles a detached wrapper', async () => {
  assert.match(toolJobs.start({ tool: 'unknown', args: {}, sessionId: 's1' }).error, /暂不支持/)
  assert.match(toolJobs.start({ tool: 'article-write', args: {}, sessionId: 's1' }).error, /project/)

  // A probe tool whose child exits immediately: exercises the real spawn ->
  // wrapper -> result.json -> monitor chain without spending an LLM pipeline.
  toolJobs.ALLOWED_TOOLS.add('__probe__')
  try {
    const a = toolJobs.start({ tool: '__probe__', args: { x: 1 }, sessionId: 's1' })
    assert.strictEqual(a.status, 'running')
    assert.ok(a.jobId.startsWith('tj_'))
    const b = toolJobs.start({ tool: '__probe__', args: { x: 1 }, sessionId: 's1' })
    assert.strictEqual(b.jobId, a.jobId, 'identical args must reuse the job, not re-run')
    const c = toolJobs.start({ tool: '__probe__', args: { x: 2 }, sessionId: 's1' })
    assert.notStrictEqual(c.jobId, a.jobId)

    const done = await waitFor(() => {
      const j = store.toolJob.get(a.jobId)
      return j && (j.status === 'failed' || j.status === 'succeeded') ? j : null
    })
    assert.strictEqual(done.status, 'failed')
    assert.ok(fs.existsSync(path.join(toolJobs.jobDir(a.jobId), 'result.json')))
    assert.strictEqual(store.toolJob.events(a.jobId, 0).at(-1).type, 'failed')

    // Failed jobs must be retryable: the dedupe window only covers success/running.
    const retry = toolJobs.start({ tool: '__probe__', args: { x: 1 }, sessionId: 's1' })
    assert.notStrictEqual(retry.jobId, a.jobId)
  } finally {
    toolJobs.ALLOWED_TOOLS.delete('__probe__')
  }
})

test('P4: long-tool whitelist covers the BUSINESS pipelines', () => {
  const expected = [
    'article-write', 'pse-review', 'resume-tailor', 'interview-questions',
    'crm-task', 'hot-news', 'hot-news-fetch', 'csv-analyze', 'product-analyze',
    'portfolio-check', 'dev-stats', 'article-publish', 'article-archive',
    'build-juejin', 'juejin-draft', 'juejin-publish', 'wechat-draft',
    'sf-pw-publish', 'hot-news-publish',
  ]
  for (const name of expected) {
    assert.ok(toolJobs.ALLOWED_TOOLS.has(name), `${name} should be async-capable`)
    assert.ok(toolJobs.ASYNC_TOOLS[name], `${name} needs a config entry`)
  }
  // Short read-only tools must stay synchronous.
  for (const name of ['echo', 'calculator', 'read-file', 'publish-pending', 'stock-scan']) {
    assert.ok(!toolJobs.ALLOWED_TOOLS.has(name), `${name} should not be async`)
  }
})

test('P4: non-article pipelines settle from labelled outputs, not Chinese paths', () => {
  seed('tj_report', { tool: 'pse-review', args: {}, status: 'running' })
  terminal(toolJobs.jobDir('tj_report'), {
    text: 'Review 已保存 → /reports/review-2026-12-04.md\n',
  })
  const j = toolJobs.finalize('tj_report')
  assert.strictEqual(j.status, 'succeeded')
  assert.deepEqual(j.result.outputs, [
    { label: '报告', path: '/reports/review-2026-12-04.md' },
  ])
  assert.strictEqual(j.result.zhPath, null)
  const msg = toolJobs.describe('tj_report', 's1')
  assert.match(msg, /投资组合周报/)
  assert.match(msg, /报告: \/reports\/review-2026-12-04\.md/)
  assert.doesNotMatch(msg, /Chinese:/)
})

test('P4: mutating queue tools serialize and reject missing required params', () => {
  // Seed a running job instead of spawning a real publish pipeline in tests.
  seed('tj_busy_queue', { tool: 'juejin-draft', args: {}, status: 'running' })
  const busy = toolJobs.start({ tool: 'juejin-draft', args: {}, sessionId: 's1' })
  assert.match(busy.error, /已有后台任务 tj_busy_queue/)
  const noProject = toolJobs.start({ tool: 'article-publish', args: {}, sessionId: 's1' })
  assert.match(noProject.error, /project/)
  const noMode = toolJobs.start({ tool: 'resume-tailor', args: {}, sessionId: 's1' })
  assert.match(noMode.error, /mode/)
  const noTask = toolJobs.start({ tool: 'crm-task', args: {}, sessionId: 's1' })
  assert.match(noTask.error, /task/)
})

test('P4: params escape hatch is flattened into job args', async () => {
  toolJobs.ALLOWED_TOOLS.add('__probe__')
  try {
    const r = toolJobs.start({
      tool: '__probe__',
      args: { project: '7', params: { output: 'trend', limit: 5 } },
      sessionId: 's1',
    })
    const job = store.toolJob.get(r.jobId)
    assert.strictEqual(job.args.project, '7')
    assert.strictEqual(job.args.output, 'trend')
    assert.strictEqual(job.args.limit, 5)
    assert.strictEqual(job.args.params, undefined)
    toolJobs.cancel(r.jobId, 's1')
  } finally {
    toolJobs.ALLOWED_TOOLS.delete('__probe__')
  }
})

test('P4 audit: gate keys cannot ride inside params', () => {
  assert.deepEqual(
    toolJobs.effectiveArgs({ params: { output: 'x', publish: true }, project: '7' }),
    { output: 'x', publish: true, project: '7' },
  )
  assert.strictEqual(
    toolJobs.effectiveArgs({ params: { publish: true }, publish: false }).publish,
    false,
    'top-level args must win so the bridge gate sees the effective value',
  )
  for (const key of toolJobs.GATED_PARAM_KEYS) {
    const r = toolJobs.start({
      tool: 'article-write',
      args: { project: '7', params: { [key]: true } },
      sessionId: 's1',
    })
    assert.match(r.error || '', new RegExp(key), `${key} must be refused in params`)
    assert.strictEqual(r.jobId, undefined, 'a smuggled key must not create a job')
  }
})
