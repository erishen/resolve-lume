// Preview path extraction regression tests (Node >= 22.6, no bundler).
//   node --experimental-strip-types frontend/src/preview.test.mjs
//
// The incident this pins (2026-12-06): a PSE 编排回复只写得出
// `~/Workspace/…/weekly_review_20261206.md`。旧正则的绝对路径白名单没有
// `~`，只能从 `Workspace/` 起截出一段伪相对路径；伪相对路径的解析依赖
// toolResults，编排回复恰恰没有 → 预览按钮整条链路失效。
// Now: "~/" paths pass through directly, and extraction lives in ONE module
// shared by MessageList + ToolCallCard (previously two drifting copies).
import assert from 'node:assert/strict'
import { extractMarkdownPaths, extractPreviewMdPaths } from './preview.ts'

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

const TILDE_REPORT =
  '- **报告路径**：\n' +
  '  `~/Workspace/proj/frameworks/autogen-pse/tasks/portfolio-review/output/deepseek-v4-flash/weekly_review_20261206.md`\n'

const tests = [
  () => {
    const out = extractMarkdownPaths(TILDE_REPORT)
    assert.deepEqual(out, [
      '~/Workspace/proj/frameworks/autogen-pse/tasks/portfolio-review/output/deepseek-v4-flash/weekly_review_20261206.md',
    ])
  },

  // 事故形态端到端：正文只有 ~ 形态、没有 toolResults → 仍产出预览目标
  () => {
    const out = extractPreviewMdPaths(TILDE_REPORT, [])
    assert.deepEqual(out, [
      '~/Workspace/proj/frameworks/autogen-pse/tasks/portfolio-review/output/deepseek-v4-flash/weekly_review_20261206.md',
    ])
  },

  // 绝对路径仍直接放行
  () => {
    const out = extractPreviewMdPaths('见 `/Users/alice/x/report.md`', [])
    assert.deepEqual(out, ['/Users/alice/x/report.md'])
  },

  // 相对路径：有 toolResults 绝对路径按 basename 解析；没有则丢弃
  () => {
    const rel = extractPreviewMdPaths('报告见 tasks/out/weekly_review_20261206.md', [])
    assert.deepEqual(rel, [])
    const abs = extractPreviewMdPaths(
      '报告见 tasks/out/weekly_review_20261206.md',
      ['> PSE review 已保存：/Users/alice/w/tasks/out/weekly_review_20261206.md'],
    )
    assert.deepEqual(abs, ['/Users/alice/w/tasks/out/weekly_review_20261206.md'])
  },

  // 去重：~ 形态先出现，工具结果的 /Users/... 同文件不再重复出按钮
  () => {
    const out = extractPreviewMdPaths(
      TILDE_REPORT,
      ['> PSE review 已保存：/Users/alice/Workspace/proj/frameworks/autogen-pse/tasks/portfolio-review/output/deepseek-v4-flash/weekly_review_20261206.md'],
    )
    assert.equal(out.length, 1)
    assert.ok(out[0].startsWith('~/'))
  },

  // 非 md / 链接 / 裸交叉链接不误报
  () => {
    const out = extractMarkdownPaths(
      '看 https://x.y/a.md?b=1 与 /pse/zh/foo 与 plain.md 以及 file://x/y.md',
    )
    // URL 含 :// 被排除；/pse/... 不是真实 fs root；plain.md 无 / 不匹配
    assert.deepEqual(out, [])
  },
]

;(async () => {
  for (const [i, fn] of tests.entries()) {
    await test(`#${i + 1}`, fn)
  }
  console.log(`\n${passed} passed, ${failed} failed`)
  process.exit(failed === 0 ? 0 : 1)
})()
