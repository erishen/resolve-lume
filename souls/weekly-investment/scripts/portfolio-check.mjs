// portfolio-check 工具：MCP stdio 桥。
// 在 asset-lens 项目里依次执行 make calculate / make analyze / make compare，
// 刷新本地持仓快照并扫描异常（如年化收益率为天文数字、产品级离群值、内置风险提示），
// 返回体检结论。作为 weekly-investment 技能的前置检查：先确认数据无误，再做复盘。
// 注册方法见同目录 README.md。数据源可用 ASSET_LENS_DIR 覆盖。

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import fs from 'node:fs'

import { runServer, truncate } from './lib-mcp.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))

// 从本文件逐级向上找 asset-lens 所在的项目根，避免写死层级。
// 也可用环境变量 ASSET_LENS_DIR 显式指定。
// 目录名不写死：私有工作区里承载这些 app 的目录名不进公开仓，所以按结构
// 特征找 —— 某一级目录下的某个子目录里含 apps/<app>/Makefile。搜索时对
// 「apps」直属本级、以及「某子目录/apps/<app>」两种形态都试，避免依赖
// 中间那层目录的具体名字。
function findAssetLens() {
  if (process.env.ASSET_LENS_DIR) return process.env.ASSET_LENS_DIR
  let dir = HERE
  for (let i = 0; i < 14; i++) {
    const roots = [dir]
    // 形如 <workspace>/<group>/apps/<app>：本级的某个子目录里再找 apps/
    for (const entry of safeReaddir(dir)) {
      const sub = join(dir, entry)
      if (safeIsDir(sub)) roots.push(sub)
    }
    for (const root of roots) {
      const apps = join(root, 'apps')
      if (!safeIsDir(apps)) continue
      for (const entry of safeReaddir(apps)) {
        const cand = join(apps, entry)
        if (fs.existsSync(join(cand, 'Makefile'))) return cand
      }
    }
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return join(HERE, 'apps', 'asset-lens')
}

function safeReaddir(p) {
  try {
    return fs.readdirSync(p)
  } catch {
    return []
  }
}

function safeIsDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

// 基金层风控项目（quant/stock-algo-lume）：向上找 quant/stock-algo-lume（特征：scripts/fund_weekly.py），
// 也可用环境变量 LUME_DIR 显式指定。找不到时跳过热控刷新，不阻断体检。
function findLume() {
  if (process.env.LUME_DIR) return process.env.LUME_DIR
  let dir = HERE
  for (let i = 0; i < 14; i++) {
    const cand = join(dir, 'quant', 'stock-algo-lume')
    if (fs.existsSync(join(cand, 'scripts', 'fund_weekly.py'))) return cand
    const up = dirname(dir)
    if (up === dir) break
    dir = up
  }
  return ''
}

const ASSET_LENS = findAssetLens()
const LUME = findLume()
// 每个 make 步骤在冷缓存时可能很慢，留足余量。
const STEP_TIMEOUT_MS = 300_000
// lume 的 make fund-weekly 要联网抓 NAV（44 只基金带间隔）再跑 8 个脚本，实测约 15 秒，留足余量。
const LUME_TIMEOUT_MS = 300_000
const STEP_MAX_BUFFER = 16 * 1024 * 1024
// 年化收益超过该值(%)视为异常（短周期暴利被年化所致，非真实可持续收益）。
const ANNUAL_RETURN_CAP = 10000

const execFileAsync = promisify(execFile)

async function portfolioCheck() {
  const steps = ['calculate', 'analyze', 'compare']
  const logs = [`数据目录：${ASSET_LENS}`, '']
  for (const step of steps) {
    logs.push(`🔄 make ${step} ...`)
    try {
      const { stdout, stderr } = await execFileAsync('make', [step], {
        cwd: ASSET_LENS,
        timeout: STEP_TIMEOUT_MS,
        maxBuffer: STEP_MAX_BUFFER,
        env: process.env,
      })
      const notable = `${stdout}\n${stderr}`
        .split('\n')
        .filter((l) => /[⚠❌]|异常|错误|过期|失败|error|warn/i.test(l))
        .map((l) => l.trim())
        .filter(Boolean)
        .slice(0, 20)
        .join('\n')
      if (notable) logs.push(notable)
    } catch (e) {
      const detail = (e.stderr ?? e.stdout ?? e.message ?? String(e)) || ''
      return `error: portfolio-check 在 make ${step} 阶段失败 — ${truncate(detail, 800)}`
    }
  }

  // 基金层风控摘要（lume，只含百分比）：刷新失败只告警、不阻断体检——
  // 周报的「基金层风控与规则动作（lume）」段会照实写「数据缺失/过期」。
  if (LUME) {
    logs.push('', `🔄 lume make fund-weekly（${LUME}）...`)
    try {
      const { stdout, stderr } = await execFileAsync('make', ['fund-weekly'], {
        cwd: LUME,
        timeout: LUME_TIMEOUT_MS,
        maxBuffer: STEP_MAX_BUFFER,
        env: process.env,
      })
      const lines = `${stdout}\n${stderr}`
        .split('\n')
        .map((l) => l.trim())
        .filter((l) => /^fund_weekly:|^\s*\[(triggered|conditional_only|ok|no_data)\]|^⚠️|^❌/.test(l))
      logs.push('基金层风控摘要已刷新：www/fund_weekly.json（只含百分比，不含金额）')
      for (const l of lines.slice(0, 10)) logs.push(`  ${l}`)
    } catch (e) {
      const detail = (e.stderr ?? e.stdout ?? e.message ?? String(e)) || ''
      logs.push(
        `⚠️ lume 基金风控刷新失败（不阻断体检；周报会标注「基金层风控数据过期/缺失」）— ${truncate(detail, 400)}`,
      )
    }
  } else {
    logs.push('', '⚠️ 未找到 quant/stock-algo-lume（或设置 LUME_DIR），跳过基金层风控刷新；周报将标注基金层风控缺失。')
  }

  logs.push('', '## 体检结论')
  logs.push(scanAnomalies())
  return logs.join('\n')
}

// 读最新快照 JSON 并扫描数值异常。
function scanAnomalies() {
  const outDir = join(ASSET_LENS, 'output')
  let files
  try {
    files = fs
      .readdirSync(outDir)
      .filter((f) => f.startsWith('投资收益率分析_') && f.endsWith('.json'))
      .sort()
      .reverse()
  } catch {
    return '⚠️ 未找到 asset-lens 生成的快照 JSON（output/投资收益率分析_*.json），请确认 make analyze 已成功执行。'
  }
  if (!files.length) return '⚠️ 未找到 asset-lens 生成的快照 JSON（output/投资收益率分析_*.json）。'

  const latest = join(outDir, files[0])
  let data
  try {
    data = JSON.parse(fs.readFileSync(latest, 'utf8'))
  } catch {
    return `⚠️ 无法解析快照文件：${latest}`
  }

  const lines = [`快照文件：${files[0]}（生成于 ${data.generated_at ?? '未知'}）`, '']
  const ev = data.comprehensive_evaluation ?? {}
  const w = parseFloat(String(ev.weighted_annual_return ?? '').replace('%', ''))
  if (!Number.isNaN(w) && Math.abs(w) > ANNUAL_RETURN_CAP) {
    lines.push(
      `- ⚠️ 加权年化收益率异常：${ev.weighted_annual_return}（合理上限约 ${ANNUAL_RETURN_CAP}%，疑似短周期暴利被年化，已失真）`,
    )
  } else {
    lines.push(`- 加权年化收益率：${ev.weighted_annual_return ?? 'N/A'}`)
  }
  lines.push(`- 整体收益率：${ev.overall_return_rate ?? 'N/A'}`)
  lines.push(`- 当前总资产：${ev.total_current_amount ?? 'N/A'}`)

  const prods = Array.isArray(data.products) ? data.products : []
  const outliers = prods
    .map((p) => ({
      name: p['名称'] ?? p.name ?? '?',
      ar: parseFloat(String(p['年化收益率(%)'] ?? p.annual_return ?? '').replace('%', '')),
    }))
    .filter((p) => !Number.isNaN(p.ar) && Math.abs(p.ar) > ANNUAL_RETURN_CAP)
  if (outliers.length) {
    lines.push(`- ⚠️ ${outliers.length} 只产品年化收益率异常（> ${ANNUAL_RETURN_CAP}%）：`)
    for (const o of outliers.slice(0, 10)) lines.push(`  - ${o.name}：${o.ar}%`)
  }

  const warns = data.risk_warnings
  if (Array.isArray(warns) && warns.length) {
    lines.push(`- 内置风险提示 ${warns.length} 条（详见快照 JSON 的 risk_warnings）`)
  }

  if (lines.length <= 3) lines.push('- ✅ 未发现明显数值异常')
  return lines.join('\n')
}

runServer({
  name: 'portfolio-check',
  version: '1.0.0',
  tools: [
    {
      name: 'portfolio-check',
      description:
        '投资前数据体检：在 asset-lens 项目里依次执行 make calculate / make analyze / make compare，' +
        '刷新本地持仓快照并扫描异常（如年化收益率为天文数字、产品级离群值、内置风险提示）；' +
        '并在 quant/stock-algo-lume 执行 make fund-weekly 刷新基金层风控摘要（只含百分比，供周报的规则动作段），' +
        '返回体检结论。作为 weekly-investment 技能的前置检查，确认数据无误后再做投资复盘。',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      async run() {
        return portfolioCheck()
      },
    },
  ],
})
