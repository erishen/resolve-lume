// Async task-card regression tests (Node >= 22.6, no bundler / framework).
//   node --experimental-strip-types frontend/src/toolJobCard.test.mjs
//
// The incident this pins: a finished article was never shown because the
// result came back after the MCP call timed out. The card must poll the job,
// show paths ONLY at the terminal state, and never turn "running" into a
// claim that the article exists.
import assert from 'node:assert/strict'
import {
  TOOL_JOB_START_NAME,
  parseToolJobId,
  isTerminalToolJob,
  toolJobBadge,
  toolJobPathLines,
  toolJobPaths,
  toolJobStatusText,
} from './toolJobCard.ts'
import { fetchToolJob, cancelToolJob } from './api.ts'

let passed = 0
let failed = 0
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => { passed++; console.log(`  ok  ${name}`) })
    .catch((err) => {
      failed++
      console.error(`  FAIL  ${name}: ${err.message}`)
    })
}

const ZH = '/opt/workspace/articles/pse/zh/oscar_paypal_lume-zh.md'
const EN = '/opt/workspace/articles/pse/en/oscar_paypal_lume-en.md'

function job(status, extra = {}) {
  return { id: 'tj_abc123', tool: 'article-write', status, ...extra }
}

await test('parses jobId from the start tool result without inventing one', () => {
  assert.equal(parseToolJobId('任务 tj_abc123 仍在运行。jobId=tj_abc123。'), 'tj_abc123')
  assert.equal(parseToolJobId('status: jobId: tj_xyz789 ok'), 'tj_xyz789')
  assert.equal(parseToolJobId('tool error: project 必填'), null)
  assert.equal(parseToolJobId(undefined), null)
  assert.equal(TOOL_JOB_START_NAME, 'pse-task-start')
})

await test('terminal states and badges distinguish running from done/failed', () => {
  assert.equal(isTerminalToolJob('running'), false)
  assert.equal(isTerminalToolJob('queued'), false)
  assert.equal(isTerminalToolJob('succeeded'), true)
  assert.equal(isTerminalToolJob('failed'), true)
  assert.equal(isTerminalToolJob('cancelled'), true)
  assert.equal(toolJobBadge('running'), 'running')
  assert.equal(toolJobBadge('succeeded'), 'done')
  assert.equal(toolJobBadge('failed'), 'failed')
  assert.equal(toolJobBadge(undefined), 'submitting')
})

await test('paths are hidden while running and verbatim once succeeded', () => {
  const running = job('running', { result: { zhPath: ZH, enPath: EN } })
  assert.deepEqual(toolJobPathLines(running), [], 'a running job must not leak paths')
  assert.deepEqual(toolJobPaths(running), [])

  const done = job('succeeded', { result: { text: 'ok', zhPath: ZH, enPath: EN } })
  assert.deepEqual(toolJobPathLines(done), [
    { label: 'Chinese', path: ZH },
    { label: 'English', path: EN },
  ])
  assert.deepEqual(toolJobPaths(done), [ZH, EN])
  assert.deepEqual(toolJobPathLines(job('failed', { result: { zhPath: ZH } })), [])
})

await test('non-article pipelines expose labelled outputs verbatim', () => {
  const report = '/opt/workspace/crewai-product-analyst/sandbox/product-report.md'
  const running = job('running', {
    tool: 'product-analyze',
    result: { outputs: [{ label: '报告', path: report }] },
  })
  assert.deepEqual(toolJobPathLines(running), [], 'running must hide every path')

  const done = job('succeeded', {
    tool: 'pse-review',
    result: {
      text: 'review ok',
      outputs: [{ label: 'Review', path: '/reports/review-2026-12-04.md' }],
    },
  })
  assert.deepEqual(toolJobPathLines(done), [
    { label: 'Review', path: '/reports/review-2026-12-04.md' },
  ])
  assert.deepEqual(toolJobPaths(done), ['/reports/review-2026-12-04.md'])
  assert.match(toolJobStatusText(done).text, /原样转达/)
})

await test('status text never claims success before the terminal state', () => {
  const running = toolJobStatusText(job('running'))
  assert.equal(running.kind, 'info')
  assert.match(running.text, /不要声称已经生成/)
  assert.doesNotMatch(running.text, new RegExp(ZH.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))

  const done = toolJobStatusText(job('succeeded', { result: { zhPath: ZH, enPath: EN } }))
  assert.equal(done.kind, 'ok')
  assert.match(done.text, /原样转达/)

  const bad = toolJobStatusText(job('failed', { error: '质量闸门未通过' }))
  assert.equal(bad.kind, 'error')
  assert.match(bad.text, /质量闸门未通过/)

  const poll = toolJobStatusText(null, 'HTTP 500')
  assert.equal(poll.kind, 'error')
  assert.match(poll.text, /HTTP 500/)
})

await test('fetchToolJob/cancelToolJob use the sidecar route with a 404 contract', async () => {
  const originalFetch = globalThis.fetch
  const calls = []
  try {
    globalThis.fetch = async (url, init) => {
      calls.push({ url, init })
      if (url.includes('missing')) return new Response('', { status: 404 })
      if (url.endsWith('/cancel')) return new Response('{}', { status: 200 })
      if (url.includes('boom')) return new Response('', { status: 500 })
      return new Response(JSON.stringify({ job: job('succeeded', { result: { zhPath: ZH } }) }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    const found = await fetchToolJob('tj_abc123')
    assert.equal(found.status, 'succeeded')
    assert.equal(found.result.zhPath, ZH)
    assert.equal(calls[0].url, '/api/tool-jobs/tj_abc123')

    assert.equal(await fetchToolJob('missing'), null)
    assert.equal(await cancelToolJob('tj_abc123'), true)
    assert.equal(calls[2].init.method, 'POST')
    await assert.rejects(() => fetchToolJob('boom'), /tool job request failed: 500/)
  } finally {
    globalThis.fetch = originalFetch
  }
})

console.log(`\n${passed} checks, ${failed} failed`)
if (failed) process.exit(1)
