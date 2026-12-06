'use strict'
// Batch: PSE pipelines (autogen-pse portfolio review).
// Pattern seeds: pse-review / pse-review-latest — the canonical runPseTask flow.
// Remaining tools of this family live here too: article-write, resume-tailor,
// interview-questions, crm-task, hot-news, hot-news-fetch, hot-news-topics,
// hot-news-check, hot-news-publish.
const fsp = require('fs/promises')
const os = require('os')
const path = require('path')
const H = require('./business-helpers')
const { sanitizeToolText } = require('./devstats-digest')

// ---- pse-review: full autogen-pse weekly review ----
// 1) prepare.py regenerates output/portfolio_review_prompt.md (≤180s);
// 2) run.py runs the Planner/Specialist/Evaluator team + KB retrieval (≤1800s;
//    slow free-gateway runs have exceeded 15 min, so a generous timeout only
//    costs waiting time while a mid-run kill wastes the whole round);
// 3) parse the "Review 已保存 → <path>" marker and return the full report.
const PREPARE_TIMEOUT_MS = 180_000
const RUN_TIMEOUT_MS = 1_800_000
const RUN_MAX_OUTPUT = 4 << 20 // match execFile maxBuffer so the marker survives
// 内联进模型上下文的报告正文上限（字符）。整份 20KB 周报塞进下一轮请求体会让
// 免费档网关回 413；4500 字符已覆盖结论/关键发现/建议操作，剩余部分按需分页读。
const REVIEW_INLINE_CHARS = 4500
const REVIEW_SAVED_RE = /Review 已保存 →\s*(\S+)/
// run.py 在降级/空 trace 时只打印警告且不写文件；这种结果必须带 error: 前缀，
// 否则 server.js 的 expensive-call 缓存会把它当成功结果缓存 20 分钟，
// 用户明确要求「再试一次」时反而被 replay 挡住（2026-11-29 实况）。
function pseFailureDetail(stdout) {
  const lines = String(stdout || '').split(/\r?\n/)
  const reason = lines.filter((l) =>
    /未能从 trace 提取|团队运行异常降级|upstream_exhausted|Traceback/.test(l),
  )
  // traceback 里有本机绝对路径（含用户名），进 LLM 上下文前按家目录脱敏。
  return sanitizeToolText(
    (reason.length ? reason : lines.slice(-15)).join('\n').trim(),
    os.homedir(),
  )
}

// Operator safety switch, same contract as the weekly-investment skill script:
// the paid DeepSeek route must be enabled explicitly in autogen-pse/.env
// (PSE_ALLOW_PAID=1). Without it the builtin used to run deepseek silently —
// real money, no approval. Read the file per call so flipping the switch does
// not need a sidecar restart.
async function pseAllowPaid(autogenPse) {
  try {
    const txt = await fsp.readFile(path.join(autogenPse, '.env'), 'utf8')
    for (const line of txt.split(/\r?\n/)) {
      const m = /^PSE_ALLOW_PAID\s*=\s*(.*)$/.exec(line.trim())
      if (m) return /^1|true|yes/i.test(m[1].replace(/["']/g, '').trim())
    }
  } catch { /* missing .env means the switch is off */ }
  return false
}

function buildRunEnv(provider) {
  const env = { ...process.env }
  if (provider === 'deepseek') {
    // Route through the llm-router gateway (same base_url/key as free branch)
    // and force the deepseek-v4-flash exact route. Non-streaming only: the
    // gateway does not pass Accept-Encoding through, so zstd SSE corrupts on read.
    env.OPENAI_MODEL = 'deepseek-v4-flash'
    env.PSE_MODEL_STREAM = 'false'
  } else {
    // free: inherit harness OPENAI_* (gateway) creds; pin non-streaming and
    // disable KB injection (free gateway context is small — avoids 413 on the
    // opening request; autogen-pse's 413 self-healing covers the Evaluator).
    env.PSE_MODEL_STREAM = 'false'
    env.PSE_INJECT_KB = '0'
  }
  return env
}

// ---- article-write (crewai-pse project-articles) child env ----
// Fork the env and strip the OPENAI_* trio: free branch re-pins to the harness's
// OpenAI-compatible gateway creds (or empty defaults); deepseek branch leaves
// them stripped so crewai-pse/.env's own deepseek creds take over via cwd
// load_dotenv. (Distinct from buildRunEnv above, which targets autogen-pse.)
const ARTICLE_STYLE_NAMES = ['A', 'B', 'C', 'D', 'E', 'F']
const ARTICLE_PROVIDER_NAMES = ['free', 'deepseek']
function buildArticleRunEnv(provider) {
  const env = { ...process.env }
  delete env.OPENAI_MODEL
  delete env.OPENAI_BASE_URL
  delete env.OPENAI_API_KEY
  if (provider !== 'deepseek') {
    // 只透传宿主「显式且非空」的凭据，绝不塞空串。crewai-pse 的 bootstrap
    // 用 load_dotenv(..., override=False)：环境变量里存在空字符串也算「已有」，
    // 会把 crewai-pse/.env 里真正的 OPENAI_API_KEY / OPENAI_BASE_URL 挡在外面，
    // 三角色流水线一启动就 401。宿主 sidecar 的 envloader 白名单并不含
    // OPENAI_*，所以正常情况下这里全部不设，由框架自己的 .env 接管。
    for (const k of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL']) {
      if (process.env[k]) env[k] = process.env[k]
    }
  }
  return env
}

// ---- crm-task (langgraph-pse) task registry ----
const CRM_TASKS = {
  'crm-qa': { outputRel: 'crm-qa/qa_report.md', label: 'CRM 数据质量报告' },
  'follow-up-draft': { outputRel: 'follow-up-draft/follow_up_drafts.md', label: '跟进消息草稿' },
  'weekly-review': { outputRel: 'weekly-review/weekly_review.md', label: '每周关系复盘' },
}

// ---- hot-news shared constants (llamaindex-pse) ----
const HOT_NEWS_SOURCES = ['weibo', 'kr36', 'sspai', 'qbitai', 'infoq']
const HOT_NEWS_PLATFORMS = ['xiaohongshu', 'zhihu', 'toutiao']

// 把周报变成「能安全进模型上下文」的载荷：内联首段（结论/关键发现/建议操作都在里面）
// + 落盘路径 + 分页指引。2026-12-01 事故：旧实现把整份 20KB 周报塞给模型（或让模型
// 用 read-file 取回全文），下一轮请求体被撑爆，免费档网关回 HTTP 413，周报落在盘上
// 而用户什么都看不到。任何远超 6000 字符的载荷都会在同一条链路上失效，所以在源头
// 就只给这么多，剩下的按需分页读。
function reviewPayload(absPath, review) {
  const inlineBody = H.truncate(String(review || ''), REVIEW_INLINE_CHARS)
  const full = String(review || '').trim().length
  const inline = inlineBody.trim().length
  const truncated = full > inline
  const note = `> PSE review 已保存：${absPath}\n` +
    '> 下面正文即报告开头（最终结论／关键发现／建议操作都在其中），直接基于它作答，不要凭记忆编数字。\n\n'
  const tail = truncated
    ? `\n\n…（正文已截断：以上为报告前 ${inline} 字符，完整 ${full} 字符在 ${absPath}。` +
      '用户追问正文没覆盖的细节时，用 read-file 带 offset/limit 分页读取，' +
      '**禁止整份读取**：整份会撑爆免费档网关（HTTP 413），那一轮答复会直接丢失。）\n'
    : ''
  return H.truncate(note + inlineBody + tail, H.MAX_OUTPUT)
}

module.exports = {
  'pse-review': async function pseReview(args) {
    let autogenPse
    try {
      autogenPse = H.resolvePseDir('autogen')
    } catch (e) {
      return `error: pse-review — ${e.message}`
    }
    const provider = (args && args.provider) || H.getPseProvider()
    if (provider === 'deepseek' && !(await pseAllowPaid(autogenPse))) {
      return (
        'error: DEEPSEEK_GATED\n' +
        '⚠️ DeepSeek（付费）未启用：这是操作员级安全开关，等价于一次性审批。\n' +
        '请先在本机 frameworks/autogen-pse/.env 设置 PSE_ALLOW_PAID=1，再让用户重试。\n' +
        '本次未调用模型、未产生任何费用。请勿编造报告，把以上提示原样转述给用户；' +
        '默认免费路径（provider=router / agnes）不受此开关影响。'
      )
    }
    const runEnv = buildRunEnv(provider)
    const prep = await H.runPseTask({
      tool: 'pse-review',
      framework: 'autogen',
      task: 'portfolio-review',
      runFile: path.join('tasks', 'portfolio-review', 'prepare.py'),
      taskDir: autogenPse,
      args: [],
      env: runEnv,
      timeoutMs: PREPARE_TIMEOUT_MS,
    })
    if (!prep.ok) {
      return `error: pse-review prepare step failed — ${prep.error.replace(/^error:\s*/, '')}`
    }
    const run = await H.runPseTask({
      tool: 'pse-review',
      framework: 'autogen',
      task: 'portfolio-review',
      runFile: path.join('tasks', 'portfolio-review', 'run.py'),
      taskDir: autogenPse,
      args: [],
      env: runEnv,
      timeoutMs: RUN_TIMEOUT_MS,
      maxOutput: RUN_MAX_OUTPUT,
    })
    if (!run.ok) {
      return `error: pse-review run step failed — ${run.error.replace(/^error:\s*/, '')}`
    }
    const m = REVIEW_SAVED_RE.exec(run.stdout)
    if (m && m[1]) {
      try {
        const review = await fsp.readFile(m[1], { encoding: 'utf8' })
        const absOrig = path.isAbsolute(m[1]) ? m[1] : path.resolve(m[1])
        return reviewPayload(absOrig, review)
      } catch {
        // fall through to stdout
      }
    }
    const detail = pseFailureDetail(run.stdout)
    return H.truncate(
      `error: pse-review 未产出周报（run.py 未打印 Review 已保存 标记；结果不会被缓存，可重试）\n` +
        `${detail || '(no output)'}\n`,
      H.MAX_OUTPUT,
    )
  },

  'pse-review-latest': async function pseReviewLatest() {
    let autogenPse
    try {
      autogenPse = H.resolvePseDir('autogen')
    } catch (e) {
      return `error: pse-review-latest — ${e.message}`
    }
    // Scan <autogen-pse>/tasks/portfolio-review/output/<model>/weekly_review_*.md
    // and return the newest artifact (run.py writes reports per model dir).
    const outRoot = path.join(autogenPse, 'tasks', 'portfolio-review', 'output')
    let best = null
    try {
      for (const model of await fsp.readdir(outRoot)) {
        const dir = path.join(outRoot, model)
        const dirStat = await fsp.stat(dir).catch(() => null)
        if (!dirStat || !dirStat.isDirectory()) continue
        for (const f of await fsp.readdir(dir)) {
          if (!/^weekly_review_.*\.md$/.test(f)) continue
          const p = path.join(dir, f)
          const fst = await fsp.stat(p).catch(() => null)
          if (fst && (!best || fst.mtimeMs > best.mtimeMs)) best = { path: p, mtimeMs: fst.mtimeMs }
        }
      }
    } catch {
      // fallthrough — best stays null
    }
    if (!best) {
      return (
        'error: 尚无任何 pse-review 产物（tasks/portfolio-review/output/ 下没有 weekly_review_*.md）。' +
        '请先运行 pse-review 生成周报。'
      )
    }
    const content = await fsp.readFile(best.path, { encoding: 'utf8' })
    return reviewPayload(best.path, content)
  },

  // ---- article-write: crewai-pse three-agent article pipeline ----
  // No `project` → live candidate list from tasks/project-articles/projects.json
  // (read on every call, never cached — article-discover appends at runtime).
  // With `project` → run run.py at the crewai-pse root; parse the
  // "中文已保存 → <path>" / "英文已保存 → <path>" markers and return the full
  // Chinese article (bounded). Long pipeline: 30 min timeout.
  'article-write': async function articleWrite(args) {
    args = args || {}
    let { project, publish = false, style, provider = H.getPseProvider() } = args
    // 旧实现只判断 `provider !== 'deepseek'`，任何非法值都静默当 free 跑，
    // 模型传了 "medium" 也毫无反馈。与 style 一样改为明确拒绝。
    const prov = String(provider).toLowerCase()
    if (!ARTICLE_PROVIDER_NAMES.includes(prov)) {
      return `error: article-write 不支持 provider="${provider}"；可选 ` +
        `${ARTICLE_PROVIDER_NAMES.join(' / ')}（省略则沿用宿主默认）。`
    }

    let CREWAI_PSE
    try {
      CREWAI_PSE = H.resolvePseDir('crewai')
    } catch (e) {
      return `error: ${e.message}`
    }

    // 与 article-discover / article-validate 共用同一份插入顺序 key
    //（见 H.articleProjectKeys）：用户看到的「7」始终指向同一个项目。
    const projectKeys = H.articleProjectKeys(CREWAI_PSE)

    if (!project) {
      if (projectKeys.length === 0) {
        return 'error: no projects configured in crewai-pse projects.json.'
      }
      return (
        'project 参数必填。以下是唯一权威的可写项目清单（1-based 编号，与 article-discover 返回的项目清单完全一致）：\n' +
        H.numberedProjectKeys(projectKeys) +
        '\n\n用户回复数字时，直接把数字原样传给本工具的 project（如 project="7"），工具会自行解析；' +
        '不要自行把数字翻译成项目名，更不要引用 article-discover 扫描日志里的候选项目名（那些尚未注册）。' +
        '\n\n请先让用户从中选一个，再带 project=<编号或项目名> 调用本工具；不要反复不带 project 调用。'
      )
    }

    const picked = H.resolveArticleProject(project, projectKeys)
    if (projectKeys.length > 0 && !picked.ok) {
      const why = picked.reason === 'range'
        ? `编号 ${picked.raw} 超出范围（1-${projectKeys.length}）`
        : `未知项目 "${picked.raw}"`
      const candidateHint = picked.reason === 'unknown'
        ? ' 若该名字来自 article-discover 的扫描日志，那是【未注册候选】' +
          '（仓库可见性未确认为 public，未写入 projects.json），不能直接写文章；' +
          '需先确认仓库公开并跑 article-discover(add=true) 注册。'
        : ''
      return `error: ${why}。${candidateHint}` +
        `\n\n当前唯一可写清单：\n${H.numberedProjectKeys(projectKeys)}` +
        '\n\n请按编号原样传 project="N"，或从上面挑一个项目名；不要猜名字。'
    }
    // 数字编号在这里就地解析成项目名，后续 runArgs / 报错文案都用它。
    if (picked.ok) project = picked.key

    const runArgs = [project]
    if (publish) runArgs.push('--publish')
    if (style) {
      const s = String(style).trim().toUpperCase()
      // 旧实现把不认识的值静默丢掉 → 调用方以为指定了风格，实际回落到
      // pick_style 的自动轮转（A–F）。现在明确报错。
      // 提示里不要出现「骨架流」等归因词：模型上次把相关性不足误读成
      // 「走了骨架流」，进而建议用户改用 style=B/D 无意义重试。
      if (!ARTICLE_STYLE_NAMES.includes(s)) {
        return `error: article-write 不支持 style="${style}"；可选 ${ARTICLE_STYLE_NAMES.join('/')}。` +
          ' 不要传中文风格名；省略该参数则由框架自动选择。'
      }
      runArgs.push(`--style=${s}`)
    }

    const res = await H.runPseTask({
      tool: 'article-write',
      framework: 'crewai',
      task: 'project-articles',
      runFile: path.join('tasks', 'project-articles', 'run.py'),
      taskDir: CREWAI_PSE,
      args: runArgs,
      env: buildArticleRunEnv(prov),
      timeoutMs: 1_800_000,
    })
    const { stdout = '', stderr = '' } = res
    const outcome = H.articleRunOutcome(stdout, stderr)
    // 文章已在 Phase 4/5 同步落盘，但「可选发布」步骤失败会让 run.py 以非 0
    // 退出。旧实现直接 `return res.error`，把已生成的文章误报成失败，模型
    // 再据 stderr 里的 DeprecationWarning 编造「异步事件循环的小问题」。
    // 只要 stdout 有「中文已保存」marker，就按「已生成 + 后续失败」处理。
    const lateFailure = !res.ok && outcome.ok
    if (!res.ok && !lateFailure) return res.error
    if (!outcome.ok) {
      // run.py 隔离坏稿时 exit code 依旧是 0。绝不能走到下面的 "generated"
      // 分支，否则模型会向用户谎报「文章已成功生成」（11-06 实测）。
      const why = outcome.quarantined
        ? '质量闸门未通过，稿件已隔离到 needs-review/，未翻译、未发布'
        : '流水线未产出中文成品（缺少「中文已保存」marker）'
      return H.truncate([
        `error: article-write 未生成可发布文章（项目 ${project}）：${why}。`,
        outcome.reason ? `> 隔离原因：${outcome.reason}` : '',
        '> 请勿用相同参数立刻重试，也不要只靠换 style 重试：' +
        '先看 needs-review/*.reason.txt 的隔离原因，确认是稿件内容问题还是闸门判定问题。' +
        ' 把本条错误与隔离原因如实转达用户，不要说「已成功生成」，' +
        '也不要自行给出「改用某风格即可解决」的结论：' +
        '隔离原因以 reason.txt 为准，换风格既不修复内容缺陷也不修复闸门判定。',
        '', '--- stdout tail ---', outcome.stdoutTail,
        outcome.stderrTail.trim() ? `\n--- stderr tail ---\n${outcome.stderrTail}` : '',
      ].filter(Boolean).join('\n'), H.MAX_OUTPUT)
    }

    const zhPath = outcome.zhPath
    const enPath = outcome.enPath
    const parts = [`> crewai-pse article generated for project: **${project}**`]
    if (zhPath) parts.push(`> Chinese: ${zhPath}`)
    if (enPath) parts.push(`> English: ${enPath}`)
    if (publish) {
      // 旧实现无条件声称已发布；publish.py 的确认门在非交互环境下会取消发布，
      // 但文章已经落盘，于是「生成成功」被包装成「已自动发布」的谎报。
      const cancelled = /已取消，未发布任何内容|⚠️ 未发布/.test(stdout)
      parts.push(cancelled
        ? '> ⚠️ 未发布：发布步骤被确认门取消或失败；文章已生成落盘，未发出任何内容。请勿向用户声称已发布。'
        : '> WordPress 发布步骤已执行；是否上线请以线上实际状态为准，不要替用户确认。')
    }
    if (lateFailure) {
      parts.push(
        '> ⚠️ 流水线在文章落盘之后以非 0 退出（通常是可选发布步骤）；生成结果有效。' +
        '请把这条如实转达，不要说成「出了个小问题」。',
      )
      if (res.error) parts.push('', '--- 后续失败信息 ---', String(res.error).slice(-600))
    }

    // 落盘后清洗 frontmatter：上游免费模型会把 tool-call 控制 token 吐进
    // title（实测 lume-a2a 中英两篇都是 `<｜｜DSML｜｜ calls>`）。只改 title
    // 行，正文原样保留；清洗失败不阻断交付。
    const fixes = []
    for (const [p, fb] of [
      [zhPath, `${project} 技术实践解析`],
      [enPath, `${project}: A Technical Deep Dive`],
    ]) {
      if (!p) continue
      try {
        const raw = await fsp.readFile(p, 'utf8')
        const s = H.sanitizeArticleFrontmatter(raw, fb)
        if (s.fixes.length) {
          await fsp.writeFile(p, s.text, 'utf8')
          fixes.push(`${path.basename(p)}: ${s.fixes.join('; ')}`)
        }
      } catch { /* keep the original article; sanitizing is best-effort */ }
    }
    if (fixes.length) {
      parts.push(`> ⚠️ 已自动清洗 frontmatter（建议人工复核标题）：${fixes.join(' / ')}`)
    }

    if (zhPath) {
      try {
        const article = await fsp.readFile(zhPath, 'utf8')
        parts.push('', article)
      } catch {
        parts.push('', '(could not read article file; check the path above)')
      }
    } else {
      parts.push('', '--- stdout tail ---', stdout.slice(-3000))
      if (stderr && stderr.trim()) {
        parts.push('', '--- stderr tail ---', stderr.slice(-1000))
      }
    }
    return H.truncate(parts.join('\n'), H.MAX_OUTPUT)
  },

  // ---- resume-tailor: llamaindex-pse RAG + LLM resume pipeline ----
  // mode=customize (jd_text staged to a temp file) or recommend (--recommend).
  // Always --provider=<p>; noSync (deps preinstalled in the container venv).
  'resume-tailor': async function resumeTailor(args) {
    args = args || {}
    const { mode, jd_text, provider = H.getPseProvider() } = args

    if (mode === 'customize' && !(jd_text && jd_text.trim())) {
      return 'error: resume-tailor customize mode requires jd_text (Job Description content).'
    }

    const cmdArgs = [`--provider=${provider}`]
    if (mode === 'customize' && jd_text) {
      cmdArgs.push(`--jd=${await H.writeTempText('resume-jd-', 'jd.md', jd_text)}`)
    } else if (mode === 'recommend') {
      cmdArgs.push('--recommend')
    }

    const res = await H.runPseTask({
      tool: 'resume-tailor',
      framework: 'llamaindex',
      task: 'resume-tailor',
      args: cmdArgs,
      timeoutMs: 600_000,
      noSync: true,
    })
    if (!res.ok) return res.error

    const outFile = path.join(
      res.taskDir,
      mode === 'recommend'
        ? `recommended_resume_${provider}.md`
        : `tailored_resume_${provider}.md`,
    )
    let outputContent = ''
    try {
      outputContent = await fsp.readFile(outFile, 'utf8')
    } catch {
      // pipeline failed silently / artifact missing
    }

    const modeLabel = mode === 'recommend' ? '岗位推荐' : '简历定制'
    const result = [
      `> resume-tailor 完成（模式：${modeLabel}，模型：${provider}）`,
      `> 输出文件：${outFile}`,
      '',
    ]
    if (outputContent) {
      result.push('--- 生成内容预览（前 2000 字）---')
      result.push(outputContent.slice(0, 2000))
      if (outputContent.length > 2000) {
        result.push(`\n... (共 ${outputContent.length} 字，完整内容见输出文件)`)
      }
    } else {
      result.push('> 注意：未找到输出文件，可能是流水线未生成成品。')
      result.push(res.stdout.slice(-1000))
    }
    return result.join('\n')
  },

  // ---- interview-questions: langgraph-pse structured question set ----
  // mode subject / jd / resume; jd & resume text staged to temp files. Always
  // --llm --provider=<p>; count "### Qn" headings and report N/9.
  'interview-questions': async function interviewQuestions(args) {
    args = args || {}
    const { mode = 'subject', subject = 'python', jd_text, resume_text, provider = H.getPseProvider() } = args

    if (mode === 'jd' && !(jd_text && jd_text.trim())) {
      return 'error: interview-questions jd mode requires jd_text (Job Description content).'
    }
    if (mode === 'resume' && !(resume_text && resume_text.trim())) {
      return 'error: interview-questions resume mode requires resume_text.'
    }

    const cmdArgs = ['--llm', `--provider=${provider}`]
    if (mode === 'subject') {
      cmdArgs.push(`--subject=${subject}`)
    } else if (mode === 'jd' && jd_text) {
      cmdArgs.push(`--jd=${await H.writeTempText('interview-jd-', 'jd.md', jd_text)}`)
    } else if (mode === 'resume' && resume_text) {
      cmdArgs.push(`--resume=${await H.writeTempText('interview-resume-', 'resume.md', resume_text)}`)
    }

    const res = await H.runPseTask({
      tool: 'interview-questions',
      framework: 'langgraph',
      task: 'interview-questions',
      args: cmdArgs,
    })
    if (!res.ok) return res.error

    const { stdout, taskDir } = res
    let outFile = null
    if (mode === 'resume') {
      const m = /interview_questions_resume_(\w+)\.md/.exec(stdout)
      outFile = path.join(taskDir, `interview_questions_resume_${m ? m[1] : 'custom'}.md`)
    } else if (mode === 'jd') {
      const m = /interview_questions_jd_(\w+)\.md/.exec(stdout)
      outFile = path.join(taskDir, `interview_questions_jd_${m ? m[1] : 'custom'}.md`)
    } else {
      outFile = path.join(taskDir, `interview_questions_${subject}.md`)
    }

    let outputContent = ''
    try {
      outputContent = await fsp.readFile(outFile, 'utf8')
    } catch {
      outFile = null
    }

    const qCount = (outputContent.match(/^###\s*Q\d+/gm) || []).length
    const modeLabel =
      mode === 'subject' ? `按主题(${subject})` : mode === 'jd' ? '按JD' : '按简历'
    const result = [
      `> interview-questions 完成（模式：${modeLabel}，模型：${provider}）`,
      outFile ? `> 输出文件：${outFile}` : '> 注意：未找到输出文件',
      qCount > 0
        ? `> 题目数量：${qCount}/9${qCount < 9 ? ' ⚠️ 不完整，建议重试' : ''}`
        : '> ⚠️ 未检测到题目，生成可能失败',
      '',
    ]
    if (outputContent) {
      result.push('--- 生成内容（已完整读取，无需再调用 fs:read_text_file）---')
      result.push(outputContent)
    } else {
      result.push('> 流水线输出：')
      result.push(stdout.slice(-1500))
    }
    return H.truncate(result.join('\n'), H.MAX_OUTPUT)
  },

  // ---- crm-task: one of three langgraph-pse personal-CRM pipelines ----
  'crm-task': async function crmTask(args) {
    args = args || {}
    const { task, provider = H.getPseProvider(), api_base_url, db_path } = args
    const cfg = CRM_TASKS[task]
    if (!cfg) {
      return `error: unknown crm-task "${task}". Available: ${Object.keys(CRM_TASKS).join(', ')}`
    }

    let tasksDir
    try {
      tasksDir = path.join(H.resolvePseDir('langgraph'), 'tasks')
    } catch (e) {
      return `error: crm-task — ${e.message}`
    }

    const cmdArgs = ['--llm', `--provider=${provider}`]
    if (task === 'crm-qa' && api_base_url) cmdArgs.push(`--api-base-url=${api_base_url}`)
    if ((task === 'follow-up-draft' || task === 'weekly-review') && db_path) {
      cmdArgs.push(`--db=${db_path}`)
    }

    const res = await H.runPseTask({
      tool: `crm-task ${task}`,
      framework: 'langgraph',
      task,
      args: cmdArgs,
    })
    if (!res.ok) return res.error

    const outFile = path.join(tasksDir, cfg.outputRel)
    let outputContent = ''
    try {
      outputContent = await fsp.readFile(outFile, 'utf8')
    } catch {
      // output file may not exist (CRM backend / db unreachable)
    }

    const result = [
      `> crm-task 完成（任务：${cfg.label}，模型：${provider}）`,
      `> 输出文件：${outFile}`,
      '',
    ]
    if (outputContent) {
      result.push('--- 生成内容（已完整读取，无需再调用 fs:read_text_file）---')
      result.push(outputContent)
    } else {
      result.push('> 注意：未找到输出文件，可能是 CRM 后端/数据库不可用。')
      result.push(res.stdout.slice(-1500))
    }
    return H.truncate(result.join('\n'), H.MAX_OUTPUT)
  },

  // ---- hot-news: llamaindex-pse compliant social copy generation ----
  // topic required; news_dir anchored at the framework root, defaulting to the
  // fetch snapshot dir (only passed when it exists, else pure-topic degrade).
  // Output: newest hot_news_<platform>_<provider>*.md under articles/ or task root.
  'hot-news': async function hotNews(args) {
    args = args || {}
    const {
      topic,
      news_dir,
      platform = 'xiaohongshu',
      category = 'tech_ai',
      provider = H.getPseProvider(),
    } = args

    if (!(topic && topic.trim())) {
      return 'error: hot-news requires a non-empty topic.'
    }

    let hotNewsDir
    try {
      hotNewsDir = H.resolveTaskDir('llamaindex', 'hot-news')
    } catch (e) {
      return `error: hot-news — ${e.message}`
    }

    let newsDirFlag = ''
    if (news_dir && news_dir.trim()) {
      const abs = H.absolutizeTaskPath(news_dir.trim(), () => H.resolvePseDir('llamaindex'))
      newsDirFlag = `--news-dir=${abs}`
    } else {
      const def = path.join(hotNewsDir, 'news')
      try {
        await fsp.access(def)
        newsDirFlag = `--news-dir=${def}`
      } catch {
        newsDirFlag = ''
      }
    }

    const cmdArgs = [
      `--topic=${topic}`,
      `--platform=${platform}`,
      `--category=${category}`,
      `--provider=${provider}`,
      // The free gateway model caps at 8k tokens/minute. The self-promo article
      // RAG and the default top-k=8 pushed the opening request to ~8.3k and it
      // 413'd before producing anything. News grounding is enough for facts.
      '--no-articles',
      '--top-k=4',
    ]
    if (newsDirFlag) cmdArgs.push(newsDirFlag)

    // The free gateway model has a low TPM ceiling; injecting the personal
    // knowledge base made the opening request 413 (live: gpt-oss-20b TPM).
    // News grounding already provides the facts, so skip KB + streaming here.
    const res = await H.runPseTask({
      tool: 'hot-news',
      framework: 'llamaindex',
      task: 'hot-news',
      args: cmdArgs,
      noSync: true,
      env: { ...process.env, PSE_INJECT_KB: '0', PSE_MODEL_STREAM: 'false' },
      timeoutMs: 900_000,
    })
    if (!res.ok) return res.error

    const { stdout, taskDir } = res
    let outputContent = ''
    let outputPath = ''
    for (const dir of [path.join(taskDir, 'articles'), taskDir]) {
      try {
        const files = (await fsp.readdir(dir)).filter(
          (f) => f.startsWith(`hot_news_${platform}_${provider}`) && f.endsWith('.md'),
        )
        if (files.length) {
          const picked = files.sort().reverse()[0]
          outputPath = path.join(dir, picked)
          outputContent = await fsp.readFile(outputPath, 'utf8')
          break
        }
      } catch {
        // dir missing / unreadable → try the next candidate
      }
    }

    const result = [
      `> hot-news 完成（平台：${platform}，品类：${category}，模型：${provider}）`,
      newsDirFlag
        ? `> 新闻源：${newsDirFlag.replace('--news-dir=', '')}`
        : '> 注意：新闻快照目录不存在，纯主题降级生成（无事实对照）',
      outputPath ? `> 输出文件：${outputPath}` : '> 注意：未找到输出文件',
      '',
    ]
    if (outputContent) {
      result.push('--- 生成内容（已完整读取，无需再调用 fs:read_text_file）---')
      result.push(outputContent)
      return H.truncate(result.join('\n'), H.MAX_OUTPUT)
    }
    // 没有产物就是失败。旧实现返回「hot-news 完成 + 未找到输出文件」，
    // 不带 error: 前缀，server.js 会把这次空跑当成功缓存 20 分钟
    // （与 pse-review 同类问题），用户重试时被 replay 挡住。
    return H.truncate(
      `error: hot-news 未产出文章（未找到 hot_news_${platform}_${provider}*.md；结果不会被缓存，可重试）\n` +
        `${stdout.slice(-1500)}\n`,
      H.MAX_OUTPUT,
    )
  },

  // ---- hot-news-fetch: multi-source news snapshot (RAG grounding corpus) ----
  'hot-news-fetch': async function hotNewsFetch(args) {
    args = args || {}

    let hotNewsDir
    try {
      hotNewsDir = H.resolveTaskDir('llamaindex', 'hot-news')
    } catch (e) {
      return `error: hot-news-fetch — ${e.message}`
    }

    const sources = (args.sources != null ? String(args.sources) : '').trim()
    if (sources) {
      for (const s of sources.split(',')) {
        const cs = s.trim()
        if (cs && !HOT_NEWS_SOURCES.includes(cs)) {
          return `error: hot-news-fetch 未知源「${cs}」；可用: ${HOT_NEWS_SOURCES.join(', ')}`
        }
      }
    }

    const rawOut = args.out != null ? String(args.out).trim() : ''
    const out = rawOut
      ? H.absolutizeTaskPath(rawOut, () => H.resolvePseDir('llamaindex'))
      : path.join(hotNewsDir, 'news')

    const cmdArgs = [`--out=${out}`]
    if (sources) cmdArgs.push(`--sources=${sources}`)
    if (args.limit != null) cmdArgs.push(`--limit=${args.limit}`)
    if (args.max_age_days != null) cmdArgs.push(`--max-age-days=${args.max_age_days}`)
    if (args.clean) cmdArgs.push('--clean')
    if (args.use_proxy) cmdArgs.push('--use-proxy')

    const res = await H.runPseScript({
      tool: 'hot-news-fetch',
      script: path.join(hotNewsDir, 'fetch_news.py'),
      cwd: hotNewsDir,
      args: cmdArgs,
      noSync: true,
    })
    if (!res.ok) return res.error

    const body = res.stdout.replace(/\n{3,}/g, '\n\n').trim()
    return [
      `> hot-news-fetch 完成 → ${out}${sources ? `（源：${sources}）` : '（全部源）'}`,
      '',
      body.length > 3000 ? body.slice(-3000) : body,
      '',
      '> 下一步：用 hot-news-topics 列候选话题，再让 hot-news 按平台生成合规文案。',
    ].join('\n')
  },

  // ---- hot-news-topics: list ranked candidate topics from the news snapshot ----
  'hot-news-topics': async function hotNewsTopics(args) {
    args = args || {}

    let hotNewsDir
    try {
      hotNewsDir = H.resolveTaskDir('llamaindex', 'hot-news')
    } catch (e) {
      return `error: hot-news-topics — ${e.message}`
    }

    const rawDir = args.news_dir != null ? String(args.news_dir).trim() : ''
    const dir = rawDir
      ? H.absolutizeTaskPath(rawDir, () => H.resolvePseDir('llamaindex'))
      : path.join(hotNewsDir, 'news')

    try {
      await fsp.access(dir)
    } catch {
      return `error: hot-news-topics 未找到新闻快照目录 ${dir} —— 请先调用 hot-news-fetch 抓取素材。`
    }

    const res = await H.runPseScript({
      tool: 'hot-news-topics',
      script: path.join(hotNewsDir, 'run.py'),
      cwd: hotNewsDir,
      args: ['--list-topics', `--news-dir=${dir}`],
      noSync: true,
    })
    if (!res.ok) return res.error

    const body = res.stdout.trim()
    return [
      `> 📋 热点话题候选（来源：${dir}）`,
      '',
      body.length > 6000 ? body.slice(-6000) : body,
      '',
      '> 挑选一条标题告诉 hot-news（主题 + 目标平台 + 品类），即可生成合规文案；生成后可再 hot-news-check 校验。',
    ].join('\n')
  },

  // ---- hot-news-check: offline pre-publish validation (no network) ----
  'hot-news-check': async function hotNewsCheck(args) {
    args = args || {}
    const platform = args.platform || 'xiaohongshu'
    if (!HOT_NEWS_PLATFORMS.includes(platform)) {
      return `error: hot-news-check 未知平台「${platform}」；可用: ${HOT_NEWS_PLATFORMS.join(', ')}`
    }

    let hotNewsDir
    try {
      hotNewsDir = H.resolveTaskDir('llamaindex', 'hot-news')
    } catch (e) {
      return `error: hot-news-check — ${e.message}`
    }

    let article = args.article != null ? String(args.article).trim() : ''
    if (!article) article = (await H.latestHotNewsArticle(platform, hotNewsDir)) || ''

    const runArgs = ['check']
    const env = article ? { ...process.env, HOT_NEWS_ARTICLE: article } : undefined
    if (platform === 'xiaohongshu' && article) runArgs.push(`--article=${article}`)

    const res = await H.runPseScript({
      tool: 'hot-news-check',
      script: path.join(hotNewsDir, 'publish', `publish_${platform}.py`),
      cwd: hotNewsDir,
      args: runArgs,
      env,
      noSync: true,
    })
    if (!res.ok) return res.error

    const body = res.stdout.trim()
    return [
      `> ✅ hot-news-check 完成（平台：${platform}，离线校验，无需联网）`,
      article ? `> 校验文章：${article}` : '> 注意：未找到成稿，使用发布端 .env 的默认文章路径',
      '',
      body.length > 2500 ? body.slice(-2500) : body,
    ].join('\n')
  },

  // ---- hot-news-publish: Playwright fills the real editor, stops for humans ----
  // Never auto-publishes: it fills the editor (title/body/cover/topics, AI label)
  // and stops there for the user to review and click publish themselves.
  'hot-news-publish': async function hotNewsPublish(args) {
    args = args || {}
    const platform = args.platform || 'xiaohongshu'
    if (!HOT_NEWS_PLATFORMS.includes(platform)) {
      return `error: hot-news-publish 未知平台「${platform}」；可用: ${HOT_NEWS_PLATFORMS.join(', ')}`
    }

    let hotNewsDir
    try {
      hotNewsDir = H.resolveTaskDir('llamaindex', 'hot-news')
    } catch (e) {
      return `error: hot-news-publish — ${e.message}`
    }

    let article = args.article != null ? String(args.article).trim() : ''
    if (!article) article = (await H.latestHotNewsArticle(platform, hotNewsDir)) || ''

    const cmdArgs = ['publish']
    const env = article ? { ...process.env, HOT_NEWS_ARTICLE: article } : undefined
    if (platform === 'xiaohongshu' && article) cmdArgs.push(`--article=${article}`)
    if (args.dry_run) cmdArgs.push('--dry-run')
    if (args.save_as_draft && platform === 'xiaohongshu') cmdArgs.push('--save-as-draft')

    const res = await H.runPseScript({
      tool: 'hot-news-publish',
      script: path.join(hotNewsDir, 'publish', `publish_${platform}.py`),
      cwd: hotNewsDir,
      args: cmdArgs,
      env,
      timeoutMs: 900_000,
      // 注意：publish 是真实 Playwright 浏览器任务，刻意【不带】 noSync ——
      // 与参考实现一致：publish 需要 uv 同步到 playwright 等真实依赖，
      // 而 check/fetch/topics 的纯解析脚本才用 noSync 跳过重量依赖同步。
    })
    if (!res.ok) return res.error

    const body = res.stdout.trim()
    return [
      `> 🔗 hot-news-publish 完成（平台：${platform}，已填好内容停在编辑器，请人工核对后发布）`,
      article ? `> 文章：${article}` : '> 注意：未指定文章，发布端使用 .env 默认路径',
      '',
      body.length > 2500 ? body.slice(-2500) : body,
    ].join('\n')
  },
}

// test seam: the paid gate is the only thing standing between a task prompt
// and a real DeepSeek invoice, so its parsing is unit-tested directly.
module.exports.__pseAllowPaid = pseAllowPaid
