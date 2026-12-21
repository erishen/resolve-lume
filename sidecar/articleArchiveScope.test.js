'use strict'
// 归档工具的合法项目 = projects.json ∪ projects-published.json ∪ 磁盘有正文的项目，
// 正文可能在待归档区 articles/pse/{zh,en}，也可能已搬进 articles/{zh,en}。
// 2026-11-21 实录：loadArticleKeys 只扫 pse/zh，导致 schema 枚举公布的
// resolve-lume / lume-qt 在运行时守卫被误判 unknown project，模型改猜别的名字，
// 结果归档串台。
// 2026-11-22 实录：清单收窄到「pse/ 仍有正文」，否则列出几十个 archive 0 篇的空操作。
// 2026-12-21 实录（本轮）：归档语义是「发布到 erishen.cn 之后再搬走」。把正文仍在 pse/
// 但【未发布】（不在 projects-published.json）的稿列入「待归档」，会诱导过早归档、绕过
// 先发布再归档的顺序——正是批量误归档的根因。故：
//   - 「待归档」清单 = 已发布 ∩ pse/ 仍有正文；
//   - 按名执行 article-archive 时，未发布项目直接拒绝（非 0-op 预览、也非 unknown）；
//   - 已发布但已归档（不在 pse/）的项目按名仍给「0 篇」预览而非 unknown，保留上上轮修复。

const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const os = require('os')
const path = require('path')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rl-archive-scope-'))
const pse = path.join(root, 'crewai-pse')
const wp = path.join(root, 'wp')
fs.mkdirSync(path.join(pse, 'tasks', 'project-articles'), { recursive: true })
// 待写发布队列。
fs.writeFileSync(
  path.join(pse, 'tasks', 'project-articles', 'projects.json'),
  JSON.stringify({ 'live-a': {}, 'live-b': {} })
)
// 已发布登记表：live-a 已发布（且正文仍在 pse → 真该归档）；archived-only / en-only
// 已发布但正文已搬走（archive 0 篇）；pending-only 故意【不在】此表——它是未发布的 pse 稿。
fs.writeFileSync(
  path.join(pse, 'tasks', 'project-articles', 'projects-published.json'),
  JSON.stringify({ 'archived-only': { link: 'x' }, 'en-only': { link: 'y' }, 'live-a': { link: 'z' } })
)
// 待归档区：live-a 已发布且仍在 pse；pending-only 在 pse 但未发布。
const pending = path.join(wp, 'articles', 'pse', 'zh')
fs.mkdirSync(pending, { recursive: true })
fs.writeFileSync(path.join(pending, 'live_a-zh.md'), 'body\n')
fs.writeFileSync(path.join(pending, 'pending_only-zh.md'), 'body\n')
// 已归档区：archived-only 已搬走，正文只剩这份。
const archivedZh = path.join(wp, 'articles', 'zh')
fs.mkdirSync(archivedZh, { recursive: true })
fs.writeFileSync(path.join(archivedZh, 'archived_only-zh.md'), 'body\n')
// 仅英文正文的项目也要认得。
const archivedEn = path.join(wp, 'articles', 'en')
fs.mkdirSync(archivedEn, { recursive: true })
fs.writeFileSync(path.join(archivedEn, 'en_only-en.md'), 'body\n')

process.env.CREWAI_PSE_DIR = pse
process.env.WORDPRESS_TOOLS_DIR = wp

const publish = require('./business-publish')

test('published-but-archived projects are selectable by name (0-op preview, not unknown)', async () => {
  // 已发布项按名调用仍是合法预览；archive.py 届时报「没有文件被归档」而非 unknown。
  for (const key of ['archived-only', 'en-only']) {
    const out = await publish['article-archive']({ project: key })
    assert.match(out, /预览模式/, `${key} should be accepted, got: ${out}`)
    assert.ok(!/unknown project/.test(out), `${key} must not be reported unknown`)
  }
})

test('unpublished pse draft is refused by name (must publish first)', async () => {
  // pending-only 正文在 pse，但不在 projects-published.json → 未发布 → 拒绝归档。
  const out = await publish['article-archive']({ project: 'pending-only' })
  assert.match(out, /尚未发布到 erishen\.cn/, `unpublished should be refused, got: ${out}`)
  assert.ok(!/预览模式/.test(out), 'must not offer preview for an unpublished draft')
})

test('list mode shows ONLY published projects with a body still in pse/', async () => {
  // live-a：已发布 ∩ pse 有正文 → 列；
  // pending-only：pse 有正文但未发布 → 不列（2026-12-21 新口径）；
  // live-b：无正文 → 不列；archived-only / en-only：不在 pse → 不列（空操作）。
  const out = await publish['article-archive']({})
  assert.match(out, /待归档项目如下/)
  assert.match(out, /1\. live-a/, 'published + pse-body must be listed')
  assert.doesNotMatch(out, /pending-only/, 'unpublished pse draft must NOT be listed as archivable')
  assert.doesNotMatch(out, /live-b/, 'project with no body must not be listed')
  assert.doesNotMatch(out, /archived-only/, 'already archived (zh) must not be listed')
  assert.doesNotMatch(out, /en-only/, 'already archived (en) must not be listed')
})

test('a published project with no pse body still previews (0 篇, not unknown)', async () => {
  for (const key of ['archived-only', 'en-only']) {
    const out = await publish['article-archive']({ project: key })
    assert.match(out, /预览模式/, `${key} should still be selectable by name`)
    assert.ok(!/unknown project/.test(out))
  }
})

test('unknown names are still rejected', async () => {
  const out = await publish['article-archive']({ project: 'no-such-project' })
  assert.match(out, /^error: unknown project/)
})
