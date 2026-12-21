'use strict'
// Batch: article publishing & wordpress-tools make targets.
// Pattern seed: build-juejin — the canonical "make target in a host project"
// flow (WORDPRESS_TOOLS_DIR-gated). The other wordpress-tools tasks (juejin-draft,
// juejin-publish, wechat-draft, sf-pw-publish) follow the exact same shape with
// per-task timeout/session checks; crewai-pse publish/validate/archive/discover
// follow it with CREWAI_PSE_DIR gating + a preview gate on confirm.
const fs = require('fs')
const path = require('path')
const H = require('./business-helpers')
const { summarizeQueueOutput, QUEUE_TASKS, QUEUE_EMPTY_MARKER } = require('./queueOutput')
const { runPublishPending, pendingHeadline } = require('./publishPending')
const { resyncPendingList } = require('./pendingResync')

const WP_TOOLS = process.env.WORDPRESS_TOOLS_DIR

const TASK_TIMEOUT_MS = 300_000
const BROWSER_TASK_TIMEOUT_MS = 600_000 // sf-pw-publish: Chrome boot + login probe + publish
const BROWSER_TASKS = new Set(['sf-pw-publish'])

// Queue-driven make targets print one skip block per article before acting on
// one; queueOutput.js trims that trace down to the real conclusion so the model
// cannot mistake "skipped" for "nothing to do".

// Probe whether the storageState in .sf-state.json is still accepted by the
// server: a 3xx redirect to /user/login means the session truly expired; a 200
// means it is still valid even if the file mtime is old.
async function probeSfSession(statePath) {
  try {
    const raw = fs.readFileSync(statePath, 'utf8')
    const parsed = JSON.parse(raw)
    const cookieStr = ((parsed.cookies || []).map((c) => `${c.name}=${c.value}`)).join('; ')
    if (!cookieStr) return 'unknown'
    const res = await fetch('https://segmentfault.com/write', {
      method: 'GET',
      redirect: 'manual',
      headers: {
        cookie: cookieStr,
        'user-agent':
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      signal: AbortSignal.timeout(15_000),
    })
    const status = res.status
    if (status >= 300 && status < 400) {
      const loc = res.headers.get('location') || ''
      res.body && res.body.cancel().catch(() => {})
      if (/(user\/login|signin|oauth|passport)/i.test(loc)) return 'expired'
      return 'valid'
    }
    if (status === 200) {
      res.body && res.body.cancel().catch(() => {})
      return 'valid'
    }
    res.body && res.body.cancel().catch(() => {})
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

// Generic wordpress-tools make-task runner (shared by all 5 tasks).
async function runWpMakeTask(name, label, makeTarget, timeoutMs) {
  if (!WP_TOOLS) {
    return `error: ${name} 不可用 — WORDPRESS_TOOLS_DIR 未设置，请在 .env 中配置 wordpress-tools 的路径。`
  }
  // 真浏览器发布任务：先校验登录态，避免在容器/无显示环境里傻等登录超时。
  if (name === 'sf-pw-publish') {
    const statePath = path.join(WP_TOOLS, '.sf-state.json')
    if (!fs.existsSync(statePath)) {
      return (
        `error: 登录态未建立（${statePath} 不存在）。\n` +
        `请先登录一次以写回新鲜登录态：在宿主机 wordpress-tools 目录运行 make sf-pw-publish（会弹 Chrome，登录后写回 .sf-state.json）。`
      )
    }
    const ageMs = Date.now() - fs.statSync(statePath).mtimeMs
    const MAX_AGE_MS = 7 * 24 * 3600 * 1000
    if (ageMs > MAX_AGE_MS) {
      const probe = await probeSfSession(statePath)
      const ageDays = (ageMs / 86400000).toFixed(1)
      if (probe === 'expired') {
        return (
          `error: 登录态已过期（${statePath} 最后刷新 ${ageDays} 天前，且服务端已将其重定向到登录页）。\n` +
          `请在宿主机 wordpress-tools 目录运行 make sf-pw-publish 刷新会话后重试。`
        )
      }
    }
  }
  const res = await H.runMakeIn(WP_TOOLS, [makeTarget], {
    timeoutMs: timeoutMs,
    maxOutput: 32 * 1024,
  })
  if (!res.ok) {
    const tail = res.error || '(no output)'
    const hint = /SF_SESSION_EXPIRED|登录态已失效|未登录思否|PHPSESSID/.test(tail)
      ? `\n💡 看起来是登录态失效：请在宿主 wordpress-tools 目录运行 make sf-pw-publish 刷新会话后重试。`
      : ''
    return `error: ${name} failed — ${H.truncateToTail(tail, 4000)}${hint}`
  }
  const combined = (res.stdout || '') + (res.stderr ? '\n--- stderr ---\n' + res.stderr : '')
  if (QUEUE_TASKS.has(name)) {
    // The make target wrote an id back into an article frontmatter. The product
    // convention says the pending list then shortens automatically — that is
    // NOT wordpress-tools' job, so close the loop here (best effort, one line).
    // An EMPTY queue wrote nothing: skip the resync entirely (it would re-run
    // the life-dash generator for no reason and rewrite the user's data files),
    // and hand the model the live snapshot so it can explain why the pending
    // list still counts articles that this tool cannot draft.
    const summary = summarizeQueueOutput(label, combined, pendingHeadline())
    if (summary.includes(QUEUE_EMPTY_MARKER)) return summary
    return summary + (await resyncPendingList(label))
  }
  return `> ${label} 完成 (make ${makeTarget})\n\n` + H.truncate(combined, 32 * 1024)
}

// ---- crewai-pse article tools (port of tool-crewai-publish.ts / tool-crewai-discover.ts) ----
const CREWAI_TASK_TIMEOUT_MS = 300_000
const CREWAI_VALIDATE_TIMEOUT_MS = 60_000
const CREWAI_DISCOVER_TIMEOUT_MS = 120_000
const CREWAI_EXEC_MAX_OUTPUT = 4 << 20
const CREWAI_DISCOVER_MAX_OUTPUT = 64 * 1024

const CREWAI_TASKS = {
  'article-validate': { label: '校验文章', target: 'validate', preValidate: false },
  // 写操作标记 mutates：归档会把文章移出 articles/pse/zh、发布会把文章标记成已发布，
  // 候选集合本身会变，位置编号随之失效 —— 这两类只认项目名（见下方数字分支）。
  // direct:true（2026-11-22 用户决定）：发布不再需要二次确认 —— 带 project
  // 即直接执行，忽略 confirm 参数。前置校验 preValidate 仍是质量闸门（拦截
  // frontmatter/文件缺失的坏文章），不是「让用户确认」的交互门，故保留。
  'article-publish': { label: '发布文章', target: 'publish', preValidate: true, mutates: true, direct: true },
  'article-archive': { label: '归档文章', target: 'archive', preValidate: false, mutates: true },
}

function crewaiPseDir() {
  return process.env.CREWAI_PSE_DIR || null
}

function loadJsonKeys(file) {
  try {
    const raw = fs.readFileSync(file, 'utf8')
    return Object.keys(JSON.parse(raw) || {})
  } catch {
    return []
  }
}

// 合法项目 = 待写队列（projects.json）∪ 磁盘上仍有正文的项目。正文可能在待归档区
// （articles/pse/{zh,en}），也可能已被归档搬进 articles/{zh,en}。每次调用现取。
// 只扫待归档区会让已归档但 schema 枚举仍然公布的项目（resolve-lume、lume-qt）在
// 运行时守卫这里被误判成 unknown project —— 模型按枚举选了合法名字却被拒，只能改猜
// 别的项目，正是归档串台的根源。这里与 archive.py 的「有正文」口径保持一致。
function loadArticleKeys() {
  const creai = crewaiPseDir()
  const live = creai
    ? loadJsonKeys(path.join(creai, 'tasks', 'project-articles', 'projects.json'))
    : []
  const keys = new Set(live)
  const wp = process.env.WORDPRESS_TOOLS_DIR
  if (wp) {
    for (const lang of ['zh', 'en']) {
      // 待归档区 + 已归档区都要扫；归档只是把正文从前者搬到后者。
      for (const dir of [path.join(wp, 'articles', 'pse', lang), path.join(wp, 'articles', lang)]) {
        try {
          for (const name of fs.readdirSync(dir).sort()) {
            const m = new RegExp(`^(.+?)-${lang}\\.md$`).exec(name)
            if (!m) continue
            // 下划线 slug（resolve_tui）→ 连字符 project key（resolve-tui）
            keys.add(m[1].replace(/_/g, '-'))
          }
        } catch {
          // 目录不存在/不可读：跳过该目录
        }
      }
    }
  }
  // projects.json 的插入顺序在前，extra 文章按字母序追加在末尾。注意这份集合是活的：
  // 归档会把正文从 articles/pse/* 搬到 articles/*，但项目本身仍在集合里 —— 编号只用于
  // 展示，写操作（archive / publish）只认项目名，见 runCrewaiPublishTask 的数字分支。
  const extras = [...keys].filter((k) => !live.includes(k)).sort()
  return [...live, ...extras]
}

// 「可归档」≠「合法项目名」（2026-11-22）：archive.py 只会把 articles/pse/{zh,en}
// 里的正文搬到 articles/{zh,en}；正文已在归档区的项目会归档 0 篇，projects.json
// 里还没写正文的项目同样无可归档。清单模式若直接展示 loadArticleKeys() 全集
// （projects.json ∪ pse/ ∪ 已归档区），会列出几十个「可归档」项目、其中大多是
// 空操作 —— 模型挑一个就会归档串台。故清单只列 pse/ 里还有正文的项目，顺序沿用
// 全集（projects.json 在前），保证编号稳定。
// 注意：按名字的合法性校验仍用 loadArticleKeys() 全集，已归档项目按名字调用
// archive 会得到「0 篇」而非 unknown project（见上轮修复），不受此处收窄影响。
function loadArchivableKeys() {
  const pending = new Set()
  const wp = process.env.WORDPRESS_TOOLS_DIR
  if (wp) {
    for (const lang of ['zh', 'en']) {
      const dir = path.join(wp, 'articles', 'pse', lang)
      try {
        for (const name of fs.readdirSync(dir).sort()) {
          const m = new RegExp(`^(.+?)-${lang}\\.md$`).exec(name)
          if (m) pending.add(m[1].replace(/_/g, '-'))
        }
      } catch {
        // 目录不存在/不可读：跳过该语言
      }
    }
  }
  return loadArticleKeys().filter((k) => pending.has(k))
}

// 「待发布」≠「合法项目名」（2026-11-22）：publish.py 的项目来源是
// projects.json（待写队列）∪ projects-published.json（已发存档，可重跑更新链接），
// 但真正「还没发、这次该发」的只有 projects.json 里有正文的待写项目。
// loadArticleKeys() 把已归档区 articles/{zh,en} 有正文的 51 个已发布项目也扫进来
// （经 projects-published.json），清单若直接用它会列出 48 个「待发布」项目、绝大多数
// 早已发过，模型挑错就发错文章。故清单只读 projects.json 的待写队列（与文章流水线
// 的待发布口径一致）；按名字的合法性校验仍用 loadArticleKeys() 全集 —— 已发布项目
// 按名字重跑（更新链接）仍是合法操作，不受此处收窄影响。
function loadPendingPublishKeys() {
  const creai = crewaiPseDir()
  return creai
    ? loadJsonKeys(path.join(creai, 'tasks', 'project-articles', 'projects.json'))
    : []
}

// 「已发布」真值表：projects-published.json（有 erishen.cn 发布链接/wp_id 的登记表，
// 由 publish 流程回写）。用它而非 wp_id frontmatter 判定发布态——erishen.cn 404 的下架文
// 不在该表（如 legacy：有历史 wp_id 但已下架、不在表内），符合「404 不算已发布」口径。
// 口径决策见 2026-12-21：归档须先逐篇确认已发布到 erishen.cn。
function loadPublishedKeys() {
  const creai = crewaiPseDir()
  return creai
    ? new Set(loadJsonKeys(path.join(creai, 'tasks', 'project-articles', 'projects-published.json')))
    : new Set()
}

// 「待归档」= 已发布 ∩ 正文仍在 pse/（archive.py 真正能搬动的）。
// 未发布的 pse 稿（wp=missing）不该出现在这里——它们的下一步是发布，不是归档。
// 这正是上一轮批量误归档的根因修复：旧 loadArchivableKeys 只看 pse 有正文，
// 会把未发布稿列为可归档，诱导过早归档。注意：validate 仍用全集 loadArchivableKeys
// （发布前本就要校验未发布稿），只有 archive 走这个收窄口径。
function loadArchiveReadyKeys() {
  const published = loadPublishedKeys()
  return loadArchivableKeys().filter((k) => published.has(k))
}

// 取项目对应文章的人类可读标题：按 key（连字符规范名）还原下划线 slug，依次在
// 待归档区(pse/zh、pse/en)与已归档区(zh、en)找 frontmatter `title:`。找不到返回 ''
// （如 article-publish 的待写队列项目可能还没有正文）。让清单显示「文章名称」而非
// 只有项目 key —— 否则用户/agent 看到 `nsbp-shop-e2e` 不知道是哪篇。
function articleTitle(key) {
  const wp = process.env.WORDPRESS_TOOLS_DIR
  if (!wp || !key) return ''
  const slug = String(key).replace(/-/g, '_')
  const candDirs = ['pse/zh', 'pse/en', 'zh', 'en']
  const candNames = [`${slug}-zh.md`, `${slug}-en.md`, `${slug}.md`, `${key}-zh.md`]
  for (const d of candDirs) {
    for (const n of candNames) {
      let head = ''
      try { head = fs.readFileSync(path.join(wp, 'articles', d, n), 'utf8').slice(0, 4096) } catch { continue }
      const fm = /^---[\s\S]*?---/.exec(head)
      if (!fm) continue
      const t = /^title:[ \t]*(.+?)[ \t]*$/m.exec(fm[0])
      if (t) { const v = t[1].replace(/^["']|["']$/g, '').trim(); if (v) return v }
    }
  }
  return ''
}

// spawnCapture failure shape: `error: <tool> exited with code <c>\n<last-500>`.
// Pull the exit code and the pure output tail out of that envelope.
function exitOf(errStr) {
  const m = /exited with code (\S+)/.exec(String(errStr || ''))
  return m ? m[1] : 'unknown'
}
function tailOf(errStr) {
  const s = String(errStr || '')
  const nl = s.indexOf('\n')
  return nl >= 0 ? s.slice(nl + 1) : s
}

async function runCrewaiPublishTask(name, def, args) {
  const rawProject = args && args.project
  const confirm = args && args.confirm
  // 每次调用现取，别用注册时的快照。
  const projectKeys = loadArticleKeys()

  // 数字编号选择（1-based）：用户/agent 回 "4" → projectKeys[3]。
  // 写操作例外：编号是「此刻列表的第 N 项」，而归档/发布会改变这个集合本身。
  // 2026-11-10 实测：并行发 7 与 8，7 归档后 pse/zh 少一篇，8 就报
  // 「超出范围（1-7）」；若 8 后面还有项目，这个 8 会静默落到别的项目上
  //（归档错文章且不报错）。所以写操作只认项目名，数字交回调用方自己翻译。
  let project = rawProject
  const asIndex = project != null && /^\d+$/.test(String(project).trim())
  if (asIndex && def.mutates) {
    return (
      `error: ${name} 不接受编号选择。本工具的候选编号会随归档/发布而前移，` +
      `同一个「${String(project).trim()}」在不同时刻指向不同项目，可能归档错文章。\n` +
      `请按你上次呈现给用户的那份清单，把编号翻成项目名再传（project=<项目名>）。\n` +
      `当前可用项目名：${projectKeys.join(', ')}`
    )
  }
  if (asIndex) {
    const idx = parseInt(String(project).trim(), 10) - 1
    if (idx >= 0 && idx < projectKeys.length) project = projectKeys[idx]
    else return `error: 编号 ${project} 超出范围（1-${projectKeys.length}）`
  }

  // 未指定 project → 返回清单，不循环追问。
  if (!project) {
    // 清单按工具语义收窄，别用 projectKeys 全集（含 51 个已发布项目）：
    //   article-publish    —— 只列 projects.json 待写队列里真正还没发的项目
    //   article-archive    —— 只列 pse/ 里还有正文、archive.py 真正能搬动的项目
    //   article-validate   —— 同 archive：validate.py 只读 pse/，已归档项目必失败
    // 全集只用于按名字的合法性校验（已发布项目重跑更新链接仍合法），不用于清单展示。
    const listKeys =
      name === 'article-publish'
        ? loadPendingPublishKeys()
        : name === 'article-archive'
        ? loadArchiveReadyKeys()   // 只列「已发布 ∩ 正文仍在 pse」——未发布稿不该归档
        : name === 'article-validate'
        ? loadArchivableKeys()   // validate.py 只读 articles/pse/{zh,en}，发布前校验未发布稿，仍用全集
        : projectKeys
    const label =
      name === 'article-archive'
        ? '待归档'
        : name === 'article-publish'
        ? '待发布'
        : name === 'article-validate'
        ? '待校验'
        : '可用'
    if (listKeys.length === 0) {
      return name === 'article-archive'
        ? 'error: 当前没有待归档的文章。注意：归档只针对「已发布到 erishen.cn 但正文仍卡在 articles/pse/」的项目；未发布（wp=missing）的 pse 稿应先发布、再归档，不在本清单内。'
        : name === 'article-validate'
        ? 'error: 当前没有待校验的文章（articles/pse/{zh,en} 为空）。'
        : name === 'article-publish'
        ? 'error: 当前没有待发布的项目（projects.json 待写队列为空）。'
        : 'error: no projects configured in crewai-pse projects.json.'
    }
    const sample = listKeys[0]
    const howTo = def.direct
      ? `\n\n要发布某篇，请再次调用本工具并带 \`project=<项目名>\`（如 project="${sample}"）—— 带 project 即直接发布，无需二次确认；` +
        `用户回数字时，按上面这份清单把数字翻成项目名再传，不要把编号透传给工具。`
      : `\n\n要预览并执行某篇，请再次调用本工具并带 \`project=<项目名>\`（如 project="${sample}"）；` +
        `用户回数字时，按上面这份清单把数字翻成项目名再传，不要把编号透传给工具。` +
        `本工具默认只预览不执行，确认执行需另带 confirm=true。`
    return (
      `(清单模式：未指定 project) ${label}项目如下` +
      ` —— 编号只供人阅读，${name} 不接受编号：\n` +
      listKeys.map((k, i) => {
        const t = articleTitle(k)
        return `${i + 1}. ${k}${t ? ` — ${t}` : ''}`
      }).join('\n') +
      howTo
    )
  }

  if (projectKeys.length > 0 && !projectKeys.includes(project)) {
    return `error: unknown project "${project}". Available: ${projectKeys.join(', ')}`
  }

  // 每次只能处理一篇：拒绝逗号/空白分隔的多项目。
  if (/[,\s]/.test(project)) {
    return `error: ${name} 每次只能处理一篇文章（一个 project）。收到 "${project}" 疑似含多个项目；请只传单个 project，需要多篇时分别调用本工具。`
  }

  // 归档前置门槛（2026-12-21）：只有「已发布到 erishen.cn」的项目才可归档。
  // 未发布（不在 projects-published.json）→ 拒绝，防止过早归档（把正文从 pse 搬走、
  // 绕过「先发布再归档」顺序）。这是清单收窄之外的执行兜底。
  if (name === 'article-archive' && !loadPublishedKeys().has(project)) {
    return (
      `error: "${project}" 尚未发布到 erishen.cn（不在 projects-published.json），不能归档。\n` +
      `归档的语义是「发布后把正文从 articles/pse 搬入 articles」；未发布稿的下一步是 article-publish，不是 article-archive。\n` +
      `若确认已发布，请先核 erishen.cn 是否在线（404=下架，不算已发布），并确认它已登记进 projects-published.json。`
    )
  }

  const CREWAI_PSE = crewaiPseDir()
  if (!CREWAI_PSE) {
    return 'error: CREWAI_PSE_DIR is not set. Export it to the absolute path of the crewai-pse framework root (e.g. in .env).'
  }

  // 发布前只读校验（article-publish 在预览与执行两道门前各跑一次）。
  const runValidate = () =>
    H.runMakeIn(CREWAI_PSE, ['validate', `P=${project}`], {
      timeoutMs: CREWAI_VALIDATE_TIMEOUT_MS,
      maxOutput: CREWAI_EXEC_MAX_OUTPUT,
      env: H.uvEnvFor(CREWAI_PSE, process.env),
    })

  // 预览安全闸门：confirm !== true 时绝不真正执行。
  // direct 工具（article-publish）例外：用户决定发布零确认，带 project 即发。
  if (confirm !== true && !def.direct) {
    let validated = false
    if (def.preValidate) {
      const res = await runValidate()
      if (!res.ok) {
        return (
          `⚠️ 预览中止：article-validate 未通过（exit ${exitOf(res.error)}），执行会被拦截。请先修复后再带 confirm=true 调用。\n\n` +
          H.truncate(tailOf(res.error), 4000)
        )
      }
      validated = true
    }
    const ready = validated ? '，且发布前校验已通过（文章文件存在、frontmatter 完整）' : ''
    return (
      `👁️ 预览模式（未真正执行，仅展示将执行的操作）${ready}：\n` +
      `📋 project=${project} 已在队列中，可${def.label}。\n` +
      `📤 确认后将执行 \`make ${def.target} P=${project}\`（${def.label}）。\n` +
      `👉 请让用户确认；用户确认后再次调用本工具并带 \`confirm=true\`（只针对这一篇 project）即真正执行。`
    )
  }

  // confirm=true 执行前：article-publish 再跑一次校验，有错误则拦截。
  if (def.preValidate) {
    const res = await runValidate()
    if (!res.ok) {
      return (
        `⛔ 执行已拦截：article-validate 未通过（exit ${exitOf(res.error)}），请先修复以下问题：\n\n` +
        H.truncate(tailOf(res.error), 4000) +
        `\n\n修复后可重新调用 ${name}，或先用 article-validate 单独复查。`
      )
    }
  }

  // FLAGS=--yes 只有 publish 配方消费（非交互 exec 下 input() 读到 EOF 会被当成
  // 未确认而直接取消），故仅对 article-publish 追加，语义最窄。
  const makeArgs = [def.target, `P=${project}`]
  if (name === 'article-publish') makeArgs.push('FLAGS=--yes')

  const res = await H.runMakeIn(CREWAI_PSE, makeArgs, {
    timeoutMs: CREWAI_TASK_TIMEOUT_MS,
    maxOutput: CREWAI_EXEC_MAX_OUTPUT,
    env: H.uvEnvFor(CREWAI_PSE, process.env),
  })
  if (!res.ok) {
    return `error: ${name} failed (exit ${exitOf(res.error)}) — ${H.truncateToTail(tailOf(res.error), 4000)}`
  }
  const combined = (res.stdout || '') + (res.stderr ? '\n--- stderr ---\n' + res.stderr : '')
  return (
    `> ${def.label}完成 (make ${def.target} P=${project})\n\n` + H.truncate(combined, 32 * 1024)
  )
}

async function runArticleDiscover(args) {
  const add = !args || args.add !== false
  const CREWAI_PSE = crewaiPseDir()
  if (!CREWAI_PSE) {
    return 'error: article-discover — CREWAI_PSE_DIR is not set. Export it to the absolute path of the crewai-pse framework root (e.g. in .env).'
  }
  // --add 必须作为 make 变量传（FLAGS=--add），裸 `make discover --add` 会被 GNU
  // Make 当成自己的选项而中止。
  const makeArgs = ['discover']
  if (add) makeArgs.push('FLAGS=--add')
  const res = await H.runMakeIn(CREWAI_PSE, makeArgs, {
    timeoutMs: CREWAI_DISCOVER_TIMEOUT_MS,
    maxOutput: CREWAI_DISCOVER_MAX_OUTPUT,
    env: H.uvEnvFor(CREWAI_PSE, process.env),
  })
  if (!res.ok) {
    return `error: article-discover failed (exit ${exitOf(res.error)}) — ${H.truncate(tailOf(res.error), 4000)}`
  }
  const combined = (res.stdout || '') + (res.stderr ? '\n--- stderr ---\n' + res.stderr : '')
  // 读回 projects.json 的当前项目【详情】，附在返回值里——调用方（agent / PSE
  // Specialist）不必再 read-file 拿项目 desc/highlights：一次调用即拿到
  // 「产物路径 + 每个项目的 repo/desc/source_dir + discover 扫描输出」。
  // 仅给 key 清单不够：agent 为呈现项目详情仍会去 read projects.json，路径传错
  // 就空转（2026-11 连续两次 PSE/ReAct FAIL 的根因）。
  const projectsFile = path.join(CREWAI_PSE, 'tasks', 'project-articles', 'projects.json')
  const projectLines = []
  try {
    const obj = JSON.parse(fs.readFileSync(projectsFile, 'utf8')) || {}
    // 顺序必须与 article-write 的候选清单完全一致。旧实现用插入顺序而
    // article-write 用字母序，同一个「7」在两份清单里指向不同项目
    //（11-06 实测串台）；现在统一为插入顺序，7 = resolve-lume。
    for (const k of H.articleProjectKeys(CREWAI_PSE)) {
      const v = obj[k] || {}
      const repo = v.repo || ''
      const desc = String(v.desc || '').replace(/\s+/g, ' ').slice(0, 80)
      const src = v.source_dir || ''
      projectLines.push(`${k} — ${repo}：${desc}${src ? `（${src}）` : ''}`)
    }
  } catch {
    /* projects.json 缺失或解析失败 — discover stdout 仍返回 */
  }
  const header =
    `> projects.json: ${projectsFile}\n` +
    `> 当前已有 ${projectLines.length} 个项目（repo / desc / source_dir）：\n` +
    (projectLines.length
      ? projectLines.map((l, i) => `  ${i + 1}. ${l}`).join('\n') + '\n'
      : '  （空）\n') +
    `> ${add ? '已写入（含本次新增）' : 'dry-run（未写入，建议新增见下方日志）'}\n` +
    `> ⚠️ 以上编号列表即为完整项目清单，直接呈现给用户即可，无需再 read-file。\n` +
    `> ⚠️ 编号与 article-write 的候选清单完全一致：用户回「7」时，直接给 article-write 传 project="7"，由工具自行解析，不要自己翻译成项目名。\n` +
    (add ? '' : '> ⚠️ 下方扫描日志里出现的项目名都是【未注册候选】（可见性未确认为 public / 未写入 projects.json），不可直接用于 article-write。\n') +
    '\n'
  if (add) {
    // 写入模式：projects.json 已含本次新增，header 即权威完整清单。
    // 不透传 discover 的扫描日志——它很长（扫描 79 个项目 + 建议清单），
    // 经 sidecar_ro.lume 代理时会被 MCP 单帧限制截断到 20000 字符，agent
    // 看到"[truncated]"会误以为关键信息丢失而重试（2026-11 连续复发）。
    return header
  }
  // dry-run 模式：header 是当前清单，discover 日志含「建议新增」详情。
  // 摘要截到 8000，加 header 后总长 ~9000，远小于代理层 20000 限制。
  // 文案里不要出现「截断」字样：模型看到后会把完整返回误判为不完整，
  // 反复重跑同一工具并撞上游 429（2026-11 实测）。
  return (
    header +
    '--- discover 扫描日志（dry-run 摘要）---\n' +
    H.truncate(combined, 8000)
  )
}

module.exports = {
  'build-juejin': async () =>
    runWpMakeTask('build-juejin', '掘金建稿', 'build-juejin', TASK_TIMEOUT_MS),
  'juejin-draft': async () =>
    runWpMakeTask('juejin-draft', '掘金草稿', 'juejin-draft', TASK_TIMEOUT_MS),
  'juejin-publish': async () =>
    runWpMakeTask(
      'juejin-publish',
      '掘金草稿上线（可选）',
      'juejin-publish',
      TASK_TIMEOUT_MS,
    ),
  'wechat-draft': async () =>
    runWpMakeTask('wechat-draft', '微信草稿', 'wechat-draft', TASK_TIMEOUT_MS),
  'sf-pw-publish': async () =>
    runWpMakeTask('sf-pw-publish', '思否发布', 'sf-pw-publish', BROWSER_TASK_TIMEOUT_MS),
  'article-validate': async (args) =>
    runCrewaiPublishTask('article-validate', CREWAI_TASKS['article-validate'], args),
  'article-publish': async (args) =>
    runCrewaiPublishTask('article-publish', CREWAI_TASKS['article-publish'], args),
  'article-archive': async (args) =>
    runCrewaiPublishTask('article-archive', CREWAI_TASKS['article-archive'], args),
  'article-discover': async (args) => runArticleDiscover(args),
  // Read-only: list what is still unpublished per platform. Never writes, so
  // needsApproval is false and the model may call it freely to answer 清单 questions.
  'publish-pending': async () => runPublishPending(),
}
