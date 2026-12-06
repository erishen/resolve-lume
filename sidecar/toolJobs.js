'use strict'
// Async tool jobs: submit -> detached run -> poll/SSE -> terminal result.
//
// The 2026-12-03 incident was not a failed article run: the article landed,
// then the 870s lume bridge dropped the response before the 1800s pipeline
// finished. Keeping a long HTTP request open is the wrong primitive here.
// This module owns the job record (store.toolJob) and the detached wrapper;
// server.js only exposes it over HTTP / the agent bridge.

const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')
const store = require('./store')
const H = require('./business-helpers')

const WRAPPER = path.join(__dirname, 'scripts', 'run-long-tool.mjs')
const CHILD = path.join(__dirname, 'scripts', 'run-tool-child.mjs')
const JOBS_DIR = path.join(store.DATA_DIR, 'tool-jobs')
const ACTIVE = new Map()
const DEDUPE_MS = 20 * 60 * 1000
const TIMEOUT_MS = 1_800_000
const POLL_MS = 800
const TERMINAL = new Set(['succeeded', 'failed', 'cancelled'])
// P4: only BUSINESS handlers that routinely take minutes belong here. Short
// read-only tools stay synchronous (an async wrapper would cost more than the
// call itself). `need` mirrors the tool schema's required params; `mutates`
// tools touch external queues/publish state, so they are serialized and never
// deduped — each submission is a distinct user action ("publish the NEXT").
const ASYNC_TOOLS = {
  'article-write':       { label: '文章生成', need: ['project'], dedupe: true },
  'pse-review':          { label: '投资组合周报', dedupe: true },
  'resume-tailor':       { label: '简历定制', need: ['mode'], dedupe: true },
  'interview-questions': { label: '面试题生成', need: ['mode'], dedupe: true },
  'crm-task':            { label: 'CRM 流水线', need: ['task'], dedupe: true },
  'hot-news':            { label: '热点稿生成', need: ['topic'], dedupe: true },
  'hot-news-fetch':      { label: '热点抓取', dedupe: true },
  'csv-analyze':         { label: 'CSV 分析', need: ['file'], dedupe: true },
  'product-analyze':     { label: '产品分析', need: ['product'], dedupe: true },
  'portfolio-check':     { label: '持仓体检', dedupe: true },
  'dev-stats':           { label: '开发者统计', dedupe: true },
  'article-publish':     { label: '文章发布', need: ['project'], mutates: true },
  'article-archive':     { label: '文章归档', need: ['project'], mutates: true },
  'build-juejin':        { label: '掘金副本构建', mutates: true },
  'juejin-draft':        { label: '掘金建稿', mutates: true },
  'juejin-publish':      { label: '掘金发布', mutates: true },
  'wechat-draft':        { label: '公众号建稿', mutates: true },
  'sf-pw-publish':       { label: '思否发布', mutates: true },
  'hot-news-publish':    { label: '热点稿发布', mutates: true },
}
const ALLOWED_TOOLS = new Set(Object.keys(ASYNC_TOOLS))

function uid(prefix) {
  return prefix + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
}

function jobDir(id) {
  return path.join(JOBS_DIR, id)
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

function stable(v) {
  if (Array.isArray(v)) return v.map(stable).join(',')
  if (v && typeof v === 'object') {
    return Object.keys(v).sort().map((k) => `${k}:${stable(v[k])}`).join('|')
  }
  return String(v == null ? '' : v)
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err && err.code === 'EPERM'
  }
}

function appendEvent(id, type, message) {
  const j = store.toolJob.get(id)
  if (!j) return null
  const ev = {
    seq: (j.eventCount || 0) + 1,
    type,
    at: new Date().toISOString(),
    status: j.status,
    message: String(message || '').slice(0, 600),
  }
  store.toolJob.appendEvent(id, ev)
  return ev
}

function finish(id, status, patch) {
  const j = store.toolJob.get(id)
  if (!j || TERMINAL.has(j.status)) return j
  const next = store.toolJob.update(id, {
    ...patch,
    status,
    finishedAt: new Date().toISOString(),
  })
  appendEvent(id, status, (patch && (patch.error || patch.note)) || status)
  return next
}

// Pipelines phrase their artifact line differently. Match labelled markers
// first, then fall back to a `> ... /abs/path` line. `outputs` is the general
// form; zhPath/enPath stay for article-write and the existing UI card.
const PATH_MARKERS = [
  ['Chinese', /(?:Chinese|中文已保存\s*→)\s*:?\s*([^\s，,。]+)/i],
  ['English', /(?:English|英文已保存\s*→)\s*:?\s*([^\s，,。]+)/i],
  ['报告', /(?:Review|报告)[^\n→]{0,24}?(?:已保存|已生成)\s*→\s*([^\s，,。]+)/i],
  ['产物', /(?:草稿|笔记|文章|快照|清单)[^\n→]{0,24}?(?:已保存|已生成|完成)\s*→\s*([^\s，,。]+)/],
  ['文件', /saved to\s+([^\s，,。]+)/i],
]
function extractOutputs(text, stdout = '') {
  const hay = `${text}\n${stdout}`
  const out = []
  for (const [label, re] of PATH_MARKERS) {
    const m = re.exec(hay)
    if (m && /^\//.test(m[1]) && !out.some((x) => x.path === m[1])) {
      out.push({ label, path: m[1] })
    }
  }
  if (!out.length) {
    for (const line of hay.split('\n')) {
      const m = /^\s*>\s*(.*?(\/[^\s，,。]+))/.exec(line)
      if (m && /^\//.test(m[2]) && !out.some((x) => x.path === m[2])) {
        out.push({ label: '产物', path: m[2] })
      }
    }
  }
  return out
}
function extractPaths(text, stdout = '') {
  const outputs = extractOutputs(text, stdout)
  return {
    outputs,
    zhPath: (outputs.find((x) => x.label === 'Chinese') || {}).path || null,
    enPath: (outputs.find((x) => x.label === 'English') || {}).path || null,
  }
}

// Wrapper result.json is authoritative for process status; tool-result.json
// is authoritative for what the user should see. A non-zero exit after the
// article landed (optional publish failing) stays a SUCCESS — same rule as
// business-pse's lateFailure, so the async path cannot regress to the
// "生成成功却报失败" bug this job system was built to fix.
function finalize(id) {
  const j = store.toolJob.get(id)
  if (!j || TERMINAL.has(j.status)) return j
  const dir = jobDir(id)
  const wrapperResult = readJson(path.join(dir, 'result.json'))
  if (!wrapperResult) return null

  const toolResult = readJson(path.join(dir, 'tool-result.json'))
  const text = String((toolResult && toolResult.text) || '')
  const stdout = String(wrapperResult.stdoutTail || '')
  const stderr = String(wrapperResult.stderrTail || '')
  const { outputs, zhPath, enPath } = extractPaths(text, stdout)
  const isArticle = j.tool === 'article-write'
  const errored = /^error:/i.test(text.trim()) ||
    (isArticle && H.articleRunOutcome(stdout, stderr).quarantined && !zhPath)
  // Clean exit counts even when a pipeline only prints text (no file). An
  // artifact after a non-zero exit is the article/publish "late failure" case
  // and stays a success — with the exit code surfaced in `note`.
  const okByProcess = wrapperResult.ok && !errored
  const okByArtifact = !errored && (isArticle ? !!zhPath : outputs.length > 0)

  let status = 'failed'
  let note = ''
  if (wrapperResult.cancelled) {
    status = 'cancelled'
    note = '用户取消（已向任务进程组发送 SIGTERM）'
  } else if (okByProcess || okByArtifact) {
    status = 'succeeded'
    if (!wrapperResult.ok) {
      note = `产物已落盘，但后续步骤退出码 ${wrapperResult.code}：${stderr.slice(-400)}`
    }
  } else if (wrapperResult.timedOut) {
    note = `任务超过 ${Math.round((j.timeoutMs || TIMEOUT_MS) / 1000)} 秒被终止`
  } else {
    note = (text || stderr || wrapperResult.code != null
      ? `exit=${wrapperResult.code} signal=${wrapperResult.signal || '-'}；${text.slice(0, 1200) || stderr.slice(-1200)}`
      : 'wrapper 未给出可判定结果')
  }

  const result = status === 'succeeded'
    ? { text: text.slice(0, 6000), zhPath, enPath, outputs, stdoutTail: stdout.slice(-2000) }
    : null
  return finish(id, status, {
    result,
    error: status === 'failed' ? note.slice(0, 4000) : null,
    note: status === 'failed' ? null : note,
    wrapperCode: wrapperResult.code,
    wrapperSignal: wrapperResult.signal,
    durationMs: wrapperResult.durationMs,
  })
}

function attach(id) {
  if (ACTIVE.has(id)) return
  const timer = setInterval(() => {
    const j = store.toolJob.get(id)
    if (!j || TERMINAL.has(j.status)) {
      clearInterval(timer)
      ACTIVE.delete(id)
      return
    }
    const hb = readJson(path.join(jobDir(id), 'heartbeat.json'))
    if (hb && hb.childPid && hb.childPid !== j.childPid) {
      store.toolJob.update(id, { childPid: hb.childPid })
    }
    if (readJson(path.join(jobDir(id), 'result.json'))) {
      const done = finalize(id)
      if (done && TERMINAL.has(done.status)) {
        clearInterval(timer)
        ACTIVE.delete(id)
      }
      return
    }
    const started = Date.parse(j.startedAt || j.createdAt || 0)
    if (Number.isFinite(started) && Date.now() - started > (j.timeoutMs || TIMEOUT_MS) + 120_000) {
      finish(id, 'failed', { error: '监控超时：wrapper 既没写 result.json 也没退出，任务按失败处理' })
      clearInterval(timer)
      ACTIVE.delete(id)
    }
  }, POLL_MS)
  timer.unref()
  ACTIVE.set(id, timer)
}

// Keys the bridge gates on (publish intent, paid tier, human approval). They
// must live at the top level: flattening `params` afterwards turned
// `params:{publish:true}` into an ungated external publish in the P4 audit.
const GATED_PARAM_KEYS = ['publish', 'provider', 'confirm']

/** Flatten the schema's `params` escape hatch; top-level keys win.
 *  Every gate (publish / paid tier / approval) MUST inspect this result, not
 *  the raw tool args, or a smuggled params key reaches the pipeline unchecked. */
function effectiveArgs(raw) {
  const a = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const p = a.params && typeof a.params === 'object' && !Array.isArray(a.params) ? a.params : {}
  const { params: _params, ...top } = a
  return { ...p, ...top }
}

function start({ tool, args, sessionId } = {}) {
  const name = String(tool || '')
  if (!ALLOWED_TOOLS.has(name)) {
    return { error: `暂不支持异步执行 ${name || '(空)'}；可异步的长工具：${[...ALLOWED_TOOLS].join(', ')}` }
  }
  // Tests inject probe tools into ALLOWED_TOOLS; default to the old dedupe
  // behaviour rather than silently letting an unknown tool double-submit.
  const cfg = ASYNC_TOOLS[name] || { label: name, dedupe: true }
  const rawArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {}
  // Defence in depth: the operator-facing HTTP route calls start() directly,
  // so refuse smuggled gate keys on every path, not just through the bridge.
  const paramsBag = rawArgs.params && typeof rawArgs.params === 'object' &&
    !Array.isArray(rawArgs.params) ? rawArgs.params : null
  const smuggled = paramsBag
    ? GATED_PARAM_KEYS.filter((k) => Object.prototype.hasOwnProperty.call(paramsBag, k))
    : []
  if (smuggled.length) {
    return { error: `params 不允许携带受门控参数 ${smuggled.join(', ')}；` +
      '请放在工具参数顶层，发布意图 / 付费档 / 人工审批门才能生效。' }
  }
  const jobArgs = effectiveArgs(rawArgs)
  const missing = (cfg.need || []).filter((k) => jobArgs[k] === undefined || jobArgs[k] === null || jobArgs[k] === '')
  if (missing.length) {
    const hint = name === 'article-write'
      ? '用户回复的编号可原样传入（如 "7"）；不知道可选项目时先调用同步的 article-write（不带 project）拿清单。'
      : '先向用户问清这些参数，或用同步版工具查看候选清单，不要猜。'
    return { error: `${name} 异步提交缺少必填参数 ${missing.join(', ')}。${hint}` }
  }
  const dedupeKey = `${sessionId || 'anon'}|${name}|${stable(jobArgs)}`
  const now = Date.now()
  const recent = (j) => Number.isFinite(Date.parse(j.startedAt || 0)) &&
    now - Date.parse(j.startedAt) < (j.timeoutMs || TIMEOUT_MS) + 120_000
  if (cfg.mutates) {
    // Queue tools pick the NEXT unpublished article. Two running instances
    // would claim the same row; never dedupe (each submit is a new action).
    const busy = store.toolJob.list().find((j) =>
      j.tool === name && j.status === 'running' && recent(j))
    if (busy) {
      return { error: `${name} 已有后台任务 ${busy.id} 在运行。此类工具按顺序取队列下一篇，必须等它结束再提交，不能并发。` }
    }
  } else if (cfg.dedupe) {
    // Only reuse a FINISHED success or a still-running job. Failed jobs must
    // be retryable; that is the whole point of recording distinct toolJob rows.
    const reusable = store.toolJob.list().filter((j) =>
      j.dedupeKey === dedupeKey && Number.isFinite(Date.parse(j.startedAt || 0)) &&
      now - Date.parse(j.startedAt) < DEDUPE_MS &&
      (j.status === 'running' || j.status === 'succeeded'))
    if (reusable.length) {
      const hit = reusable.sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))[0]
      return { jobId: hit.id, status: hit.status, reused: true, pollAfterMs: 2000 }
    }
  }

  const id = uid('tj_')
  const dir = jobDir(id)
  fs.mkdirSync(dir, { recursive: true })
  const rec = {
    id,
    tool: name,
    args: jobArgs,
    sessionId: String(sessionId || ''),
    status: 'queued',
    dedupeKey,
    timeoutMs: TIMEOUT_MS,
    wrapperPid: null,
    childPid: null,
    startedAt: new Date(now).toISOString(),
    finishedAt: null,
    result: null,
    error: null,
    eventCount: 0,
  }
  store.toolJob.create(rec)
  appendEvent(id, 'queued', `提交异步任务 ${name}`)

  const cmd = [
    process.execPath, CHILD,
    '--tool', name,
    '--args', JSON.stringify(jobArgs),
    '--result', path.join(dir, 'tool-result.json'),
  ]
  let wrapper
  try {
    wrapper = spawn(process.execPath, [
      WRAPPER,
      '--job-id', id,
      '--log', path.join(dir, 'run.log'),
      '--result', path.join(dir, 'result.json'),
      '--heartbeat', path.join(dir, 'heartbeat.json'),
      '--cwd', process.cwd(),
      '--timeout-ms', String(TIMEOUT_MS),
      '--cmd', JSON.stringify(cmd),
    ], { detached: true, stdio: 'ignore', env: process.env })
  } catch (err) {
    finish(id, 'failed', { error: `启动 wrapper 失败：${err.message}` })
    return { jobId: id, status: 'failed', error: err.message }
  }
  wrapper.unref()
  store.toolJob.update(id, { status: 'running', wrapperPid: wrapper.pid })
  appendEvent(id, 'running', `wrapper pid=${wrapper.pid} 已启动`)
  attach(id)
  return { jobId: id, status: 'running', reused: false, pollAfterMs: 2000 }
}

function get(id, sessionId) {
  const j = store.toolJob.get(String(id || ''))
  if (!j) return null
  if (sessionId && j.sessionId && j.sessionId !== String(sessionId)) return null
  return j
}

function status(id, sessionId, sinceSeq = 0) {
  const j = get(id, sessionId)
  if (!j) return null
  const events = store.toolJob.events(j.id, Number(sinceSeq) || 0)
  return {
    id: j.id,
    tool: j.tool,
    status: j.status,
    args: j.args,
    sessionId: j.sessionId,
    startedAt: j.startedAt,
    finishedAt: j.finishedAt,
    result: j.result || null,
    error: j.error || null,
    note: j.note || null,
    eventCount: j.eventCount || 0,
    events,
  }
}

function list(sessionId) {
  return store.toolJob.list()
    .filter((j) => !sessionId || j.sessionId === String(sessionId))
    .sort((a, b) => (a.startedAt < b.startedAt ? 1 : -1))
    .map((j) => ({
      id: j.id, tool: j.tool, status: j.status, startedAt: j.startedAt,
      finishedAt: j.finishedAt, args: j.args,
    }))
}

function cancel(id, sessionId) {
  const j = get(id, sessionId)
  if (!j || TERMINAL.has(j.status)) return j || null
  try {
    if (j.wrapperPid) process.kill(j.wrapperPid, 'SIGTERM')
  } catch {
    /* wrapper already gone; result.json may still arrive */
  }
  return finish(j.id, 'cancelled', { error: null, note: '用户取消任务' })
}

function events(id, sinceSeq = 0, sessionId) {
  if (!get(id, sessionId)) return null
  return store.toolJob.events(String(id), Number(sinceSeq) || 0)
}

// Called once at sidecar boot. The wrapper is detached, so a sidecar restart
// leaves running children behind: either re-attach to their log/result, or
// settle them from the atomically-written result.json.
function recoverRunning() {
  const all = store.toolJob.list().filter((j) => !TERMINAL.has(j.status))
  const out = { scanned: all.length, resumed: [], finalized: [], failed: [] }
  for (const j of all) {
    const res = readJson(path.join(jobDir(j.id), 'result.json'))
    if (res) {
      const done = finalize(j.id)
      if (done && TERMINAL.has(done.status)) out.finalized.push({ id: j.id, status: done.status })
      continue
    }
    if (alive(j.wrapperPid)) {
      attach(j.id)
      out.resumed.push(j.id)
    } else {
      finish(j.id, 'failed', {
        error: 'sidecar 重启时 wrapper 已不存在，且没有 result.json；无法恢复任务结果，请重新提交',
      })
      out.failed.push(j.id)
    }
  }
  return out
}

function describe(id, sessionId) {
  const j = get(id, sessionId)
  if (!j) return 'tool error: 未知的任务 jobId；用 pse-task-status 时请传 pse-task-start 返回的完整 jobId。'
  const label = (ASYNC_TOOLS[j.tool] && ASYNC_TOOLS[j.tool].label) || j.tool
  if (j.status === 'succeeded') {
    const r = j.result || {}
    const paths = (r.outputs && r.outputs.length)
      ? r.outputs
      : [r.zhPath && { label: 'Chinese', path: r.zhPath },
         r.enPath && { label: 'English', path: r.enPath }].filter(Boolean)
    return [
      `任务 ${j.id} 已完成（${label}）。`,
      ...paths.map((x) => `${x.label}: ${x.path}`),
      j.note ? `注意：${j.note}` : '',
      '',
      r.text || '',
    ].filter(Boolean).join('\n')
  }
  if (j.status === 'running' || j.status === 'queued') {
    const sec = Math.max(0, Math.round((Date.now() - Date.parse(j.startedAt || 0)) / 1000))
    return `任务 ${j.id} 仍在运行（${label}，已 ${sec}s）。jobId=${j.id}。` +
      ' 不要重复提交；稍后用 pse-task-status(jobId=...) 查询结果。' +
      ' 产物路径只以终态结果为准，现在不要声称任务已经完成。'
  }
  return `任务 ${j.id}（${label}）状态：${j.status}。${j.error || j.note || ''} ` +
    '请把失败原因如实转达用户；如需重试，先说明原因，不要直接声称任务成功。'
}

module.exports = {
  start, get, status, list, cancel, events, recoverRunning, describe,
  finalize, attach, jobDir, effectiveArgs, GATED_PARAM_KEYS,
  ALLOWED_TOOLS, ASYNC_TOOLS, DEDUPE_MS, TIMEOUT_MS,
  _stopAll() {
    for (const [id, timer] of ACTIVE) {
      clearInterval(timer)
      ACTIVE.delete(id)
    }
  },
}
