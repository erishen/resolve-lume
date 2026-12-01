'use strict'
// 回归：pse-review 失败结果必须带 error: 前缀，且不能被 expensive-call
// 缓存当成成功结果 replay —— 2026-11-29 用户明确要求「再试一次」时被
// 「同一会话内这条命令刚刚已经执行过」挡住，就是这个缓存造成的。
const assert = require('node:assert/strict')
const fs = require('fs')
const fsp = require('fs/promises')
const os = require('os')
const path = require('path')

const cases = []
function test(name, fn) {
  cases.push([name, fn])
}

async function callWithRunOutput(stdout) {
  // resolvePseDir 需要一个绝对路径；runPseTask 被 stub 掉，不会真的访问它。
  process.env.AUTOGEN_PSE_DIR = path.join(os.tmpdir(), 'pse-review-stub')
  const H = require('./business-helpers')
  const original = H.runPseTask
  H.runPseTask = async ({ runFile }) =>
    String(runFile).endsWith('prepare.py')
      ? { ok: true, stdout: 'prepare ok', stderr: '' }
      : { ok: true, stdout, stderr: '' }
  try {
    const tools = require('./business-pse')
    return await tools['pse-review']({ provider: 'free' })
  } finally {
    H.runPseTask = original
  }
}

test('failed run returns error: prefix with the real reason', async () => {
  const out = await callWithRunOutput(
    '团队运行异常降级: InternalServerError: 502 upstream_exhausted\n' +
      '⚠️ 未能从 trace 提取 review 内容（trace 可能为空）\n',
  )
  assert.match(out, /^error: pse-review 未产出周报/)
  assert.match(out, /未能从 trace 提取 review 内容/)
  assert.match(out, /结果不会被缓存/)
})

test('failure detail scrubs the home directory before reaching the model', async () => {
  const home = os.homedir()
  const out = await callWithRunOutput(
    `Traceback:  File "${home}/Workspace/secret/project/run.py", line 1\n` +
      '⚠️ 未能从 trace 提取 review 内容（trace 可能为空）\n',
  )
  assert.ok(!out.includes(home), 'absolute home path must not leak into LLM context')
  assert.ok(out.includes('~/Workspace/secret/project/run.py'), 'path must be shortened to ~')
})

test('hot-news with no artifact is an error, not a cacheable "完成"', () => {
  const src = fs.readFileSync(path.join(__dirname, 'business-pse.js'), 'utf8')
  assert.match(src, /error: hot-news 未产出文章/)
  assert.match(src, /结果不会被缓存，可重试/)
})

test('expensive-call cache rejects tool error: and non-zero exit markers', () => {
  const src = fs.readFileSync(path.join(__dirname, 'server.js'), 'utf8')
  assert.ok(src.includes('/^(tool error:|error:)/i'), 'tool error: must be rejected')
  assert.ok(src.includes('\\[exit code:\\s*(?!0\\b)\\d+\\]'), 'non-zero exit must be rejected')
})

test('successful run still returns the saved report', async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pse-review-ok-'))
  const report = path.join(dir, 'weekly_review_20261128.md')
  await fsp.writeFile(report, '# 投资组合诊断 — 最终结论\n\n真实报告正文\n', 'utf8')
  const out = await callWithRunOutput(`✅ Review 已保存 → ${report}\n`)
  assert.match(out, /PSE review 已保存/)
  assert.match(out, /真实报告正文/)
  await fsp.rm(dir, { recursive: true, force: true })
})

test('a 20KB report is returned as a bounded digest, never as the whole file', async () => {
  // 2026-12-01：整份周报进上下文 → 免费档网关 HTTP 413 → 报告落盘、用户看不到答复。
  // 契约：返回载荷必须落在一个工具结果的预算内，且明确「分页读」而不是「取回全文」。
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pse-review-big-'))
  const report = path.join(dir, 'weekly_review_20261128.md')
  const body = '# 投资组合诊断 — 最终结论\n\n' +
    '组合结构失衡、低效固收拖累年化收益。'.repeat(300) + '\n'
  await fsp.writeFile(report, body, 'utf8')
  const out = await callWithRunOutput(`✅ Review 已保存 → ${report}\n`)
  assert.match(out, /PSE review 已保存/)
  assert.ok(out.length <= 6000, `payload must fit one tool-result budget, got ${out.length}`)
  assert.ok(!out.includes(body), 'the whole file must never be inlined')
  assert.ok(!/取回全文/.test(out), 'the old "read the whole file" advice must be gone')
  assert.match(out, /禁止整份读取/)
  assert.match(out, /offset\/limit/)
  await fsp.rm(dir, { recursive: true, force: true })
})

;(async () => {
  let failed = 0
  for (const [name, fn] of cases) {
    try {
      await fn()
      console.log(`✔ ${name}`)
    } catch (e) {
      failed++
      console.error(`✗ ${name}: ${e.message}`)
    }
  }
  console.log(`${cases.length - failed}/${cases.length} passed`)
  process.exit(failed ? 1 : 0)
})()
