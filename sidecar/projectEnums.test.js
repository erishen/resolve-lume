'use strict'
// 回归：正文既可能在待发布区 articles/pse/{zh,en}，也可能在归档区
// articles/{zh,en}。只扫后者会把仍在待发布区的项目从历史枚举里误删。
const assert = require('node:assert/strict')
const fsp = require('fs/promises')
const os = require('os')
const path = require('path')
const E = require('./projectEnums')

const cases = []
function test(name, fn) {
  cases.push([name, fn])
}

test('articleKeys sees both pending (pse/) and archived bodies', async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'enum-articles-'))
  try {
    await fsp.mkdir(path.join(root, 'pse/zh'), { recursive: true })
    await fsp.mkdir(path.join(root, 'pse/en'), { recursive: true })
    await fsp.mkdir(path.join(root, 'zh'), { recursive: true })
    await fsp.writeFile(path.join(root, 'pse/zh/lume_showcase-zh.md'), '待发布')
    await fsp.writeFile(path.join(root, 'pse/en/lume_showcase-en.md'), 'pending')
    await fsp.writeFile(path.join(root, 'zh/legacy-zh.md'), '已归档')
    // 草稿目录不在扫描范围内，不能让未完成稿变成可操作项目
    await fsp.mkdir(path.join(root, 'pse/drafts'), { recursive: true })
    await fsp.writeFile(path.join(root, 'pse/drafts/wip-zh.md'), '草稿')

    const keys = E.articleKeys(root)
    assert.ok(keys.has('lume-showcase'), 'pending body must count')
    assert.ok(keys.has('legacy'), 'archived body must count')
    assert.ok(!keys.has('wip'), 'drafts must not count')
  } finally {
    await fsp.rm(root, { recursive: true, force: true })
  }
})

test('expectedEnums keeps a historical project with a pending body', () => {
  const out = E.expectedEnums({
    live: ['alva-e2e'],
    articles: new Set(['lume-showcase', 'vanished']),
    current: ['alva-e2e', 'lume-showcase', 'vanished', 'no-file-anywhere'],
  })
  assert.deepEqual(out.write, ['alva-e2e'])
  assert.deepEqual(out.extended, ['alva-e2e', 'lume-showcase', 'vanished'])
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
