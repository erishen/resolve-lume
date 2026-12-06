'use strict'
// resolve-lume sidecar: API gateway + feature backend.
//
// - Proxies /api/chat, /api/pse, /api/tools, /api/tool/run to the lume
//   agent-httpd C binary (with SSE dialect translation).
// - Implements the rest of resolve-studio's /api/* surface that agent-httpd does
//   not provide: sessions, jobs, tasks, skills, models, usage, fs, mcp, approval,
//   workspace, desktop-login, file preview, memory.
//
// Zero external dependencies (Node built-ins only) so it runs without npm install.
const http = require('http')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { URL } = require('url')

// Host-mode env bootstrap: read repo-root .env and inject ONLY whitelisted
// business vars into process.env. Must run BEFORE any `const X = process.env.Y`
// below. Silent no-op when .env is absent (container mode: env comes from
// compose/entrypoint). Already-set ambient env wins over .env (start-host.sh
// explicit values take precedence).
try {
  const { loadEnvFile, whitelist } = require('./envloader')
  loadEnvFile(path.join(__dirname, '..', '.env'), whitelist)
} catch {
  // .env missing/unreadable — rely on ambient env (container entrypoint).
}

const store = require('./store')
const agent = require('./agent')
const builtin = require('./builtin-exec')
const H = require('./business-helpers')
const progress = require('./progress')
const approval = require('./approval')
const toolGuard = require('./toolGuard')
const toolJobs = require('./toolJobs')
const { buildAgentChatBody, hasExplicitPublishIntent, hasExplicitPaidIntent } = require('./chatBody')
const { renderToolCatalog, enrichToolDescriptions } = require('./toolCatalog')
const { matchTaskByMessage, resolveChatTask } = require('./taskMatch')
const { taskCopy, SCOPES, renderSoulPrompt, taskGuardrail } = require('./taskCopy')
const { sessionTitle } = require('./sessionTitle')
const { scanSkills: scanSkillsDir } = require('./skills')
const desk = require('./desktop-desk')

// Human-approval set lives in builtin-exec (single source of truth, shared with
// the security test). resolve-studio parity: tools stay visible; each gated
// call blocks on a human Approve (60s timeout = reject, no live chat = reject).
const GATED = builtin.APPROVAL_GATED_NAMES

// Per-tool MCP deny list, mirroring agent-httpd's MCP_TOOL_DENY (same env value,
// comma-separated `serverId__toolName`). The backend already stops registering
// these, but handleToolsList also folds in tools discovered straight from the
// HTTP bridges, so the panel and any client-side catalog would otherwise still
// advertise them. Tools are matched both as `id__tool` and `id:tool`.
const MCP_TOOL_DENY = new Set(
  String(process.env.MCP_TOOL_DENY || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
)
function mcpToolDenied(serverId, tool) {
  if (!MCP_TOOL_DENY.size) return false
  return (
    MCP_TOOL_DENY.has(`${serverId}__${tool}`) || MCP_TOOL_DENY.has(`${serverId}:${tool}`)
  )
}

const { isSensitivePath, tokenMatches, MAX_PREVIEW_BYTES } = require('./security')

// Guard against a stray PORT=0 / non-numeric value in the environment: Node
// would bind an ephemeral port and every nginx proxy would silently 502.
const PORT = Number(process.env.PORT) > 0 ? Number(process.env.PORT) : 3000
// Bind loopback by default: this process can run shell commands and write host
// files, so a bare `node server.js` must not be reachable from the network.
// Inside compose the service sets HOST=0.0.0.0 because the port is
// only exposed on the compose network (frontend -> sidecar:3000).
const HOST = process.env.HOST || '127.0.0.1'
// Shared secret injected by the frontend proxy on /api. Fail closed: this
// process can execute shell, so "empty token = no auth" is NOT a safe default
// (it used to be, and the source tree even shipped a public fallback value).
// Frontend, backend bridge and this sidecar all read the same .env value.
const SIDECAR_TOKEN = process.env.SIDECAR_TOKEN || ''
if (!SIDECAR_TOKEN) {
  console.error('[sidecar] FATAL: SIDECAR_TOKEN is not set. Add a random value to .env (openssl rand -hex 32); see .env.example.')
  process.exit(1)
}
const SOULS_DIR = process.env.PSE_SOULS_DIR || '/app/souls'
const FS_ROOTS = (process.env.FS_ROOTS || '/app/souls,/app/lume-tools')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const WORKSPACE_DIR = process.env.WORKSPACE_DIR || ''
const AGENT_URL = process.env.AGENT_HTTPD_URL || 'http://backend:8080'

// ---------- helpers ----------
function send(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, { 'Content-Type': 'application/json' })
  res.end(body)
}
// Cap request bodies: this API writes host files and drives an LLM, so an
// unbounded body is both a memory DoS and an easy way to wedge the process.
const MAX_BODY = 10 * 1024 * 1024
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    let settled = false
    req.on('data', (c) => {
      if (settled) return
      size += c.length
      if (size > MAX_BODY) {
        settled = true
        const err = new Error('request body too large')
        err.statusCode = 413
        req.destroy()
        reject(err)
        return
      }
      chunks.push(c)
    })
    req.on('end', () => {
      if (settled) return
      settled = true
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch {
        resolve({})
      }
    })
    req.on('error', (err) => {
      if (settled) return
      settled = true
      reject(err)
    })
  })
}
function uid(prefix) {
  return (prefix || '') + Math.random().toString(36).slice(2, 10)
}
// Resolve symlinks before containment checks: a link placed inside a read root
// must not become a way to read/write outside it.
function realOrSelf(p) {
  try {
    return fs.realpathSync(p)
  } catch {
    try {
      return path.join(fs.realpathSync(path.dirname(p)), path.basename(p))
    } catch {
      return p
    }
  }
}
const REAL_FS_ROOTS = FS_ROOTS.map(realOrSelf)
// Expand a leading "~" against the sidecar's own HOME. The frontend preview
// extraction now passes ~/... paths straight through (PSE 编排的最终回复只写
// 得出这种形态), and path.resolve does NOT expand tilde — without this the
// fs guard would 404 a perfectly valid home-rooted file.
function expandHome(p) {
  if (!p) return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2))
  }
  return p
}

function isInsideRoot(abs) {
  const real = realOrSelf(abs)
  return REAL_FS_ROOTS.some((r) => real === r || real.startsWith(r + path.sep))
}

// Shared guard for /api/file and /api/raw. Returns the absolute path, or null
// after having written the error response. Containment alone is NOT enough:
// FS_ROOTS includes the whole work/ tree, which also contains this repo's own
// .env — so key material must be rejected by name as well as by location.
function guardedFilePath(res, fp) {
  if (!fp) {
    send(res, 400, { error: 'missing path' })
    return null
  }
  const abs = path.resolve(expandHome(fp))
  if (!isInsideRoot(abs)) {
    send(res, 403, { error: 'path outside read roots' })
    return null
  }
  if (isSensitivePath(abs) || isSensitivePath(realOrSelf(abs))) {
    send(res, 403, { error: 'sensitive file is blocked (.env / keys / credentials)' })
    return null
  }
  let st
  try {
    st = fs.statSync(abs)
  } catch {
    send(res, 404, { error: 'file not found' })
    return null
  }
  if (!st.isFile()) {
    send(res, 400, { error: 'not a regular file' })
    return null
  }
  if (st.size > MAX_PREVIEW_BYTES) {
    send(res, 413, { error: 'file too large for preview' })
    return null
  }
  return abs
}

// In-flight upstream requests for running jobs, so /cancel can abort the LLM
// stream instead of letting it burn tokens until the end.
const activeRuns = new Map()

// ---------- per-collection accessors ----------
const sessions = () => store.read('sessions', {})
const saveSessions = (s) => store.write('sessions', s)
const memory = () => store.read('memory', { items: [] })
const saveMemory = (m) => store.write('memory', m)
const pseState = () => store.read('pse', { enabled: true })
const savePse = (p) => store.write('pse', p)

// UI-controlled free/paid PSE provider (mirrors pseState): the chat 免费/付费
// switch sets this, and every PSE tool defaults to it unless the call passes an
// explicit `provider`.
const pseProviderState = () => store.read('pse-provider', { provider: H.getPseProvider() })
const savePseProvider = (p) => {
  H.setPseProvider(p.provider)
  store.write('pse-provider', p)
}
// Restore the last UI choice on boot (defaults to PSE_REVIEW_PROVIDER env / 'free').
;(() => {
  try {
    const s = pseProviderState()
    H.setPseProvider(s.provider)
  } catch {
    /* store unavailable — keep env default */
  }
})()
const mcpState = () => store.read('mcp', { servers: [] })
const saveMcp = (m) => store.write('mcp', m)

// Sync the MCP registry with the bundled mcp-servers.json on every startup, so
// the UI reflects the servers agent-httpd actually loads (e.g. lume-tools +
// the npx-based fs/fetch/git/memory/think). Declared servers are always present
// with their static fields; runtime-added servers (not in the config) are kept,
// and previously backfilled status/toolCount/tools are preserved across restarts.
function seedMcpRegistry() {
  const SEED_PATH = process.env.MCP_SEED_FILE || '/app/mcp-servers.json'
  let declared = []
  try {
    const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'))
    if (Array.isArray(seed)) declared = seed
  } catch {
    /* no seed file — keep whatever is in the store */
  }
  const existing = mcpState().servers || []
  const byId = new Map(existing.map((s) => [s.id, s]))
  const declaredIds = new Set(declared.map((s) => s.id))
  const merged = declared.map((s) => {
    const prev = byId.get(s.id) || {}
    return {
      id: s.id,
      transport: s.transport || 'stdio',
      command: s.command,
      args: s.args,
      url: s.url,
      approval: s.approval !== false,
      status: prev.status || 'connected',
      toolCount: prev.toolCount || 0,
      tools: prev.tools || [],
    }
  })
  // preserve runtime-added servers that are not in the declared config
  for (const s of existing) {
    if (!declaredIds.has(s.id)) merged.push(s)
  }
  saveMcp({ servers: merged })
  console.log(`[sidecar] synced ${merged.length} MCP server(s) (${declared.length} declared) from ${SEED_PATH}`)
}

// ---------- HTTP MCP client (streamableHttp / SSE) ----------
// The lume-family MCP bridges (mcp-fs / mcp-memory / mcp-think) are supergateway
// instances that wrap a node stdio server and expose it as streamableHttp on :8000.
// agent-httpd's C MCP client only supports stdio (and can't handshake node servers),
// so the sidecar — being a Node process — speaks HTTP MCP to them directly and
// registers them in the registry the frontend reads.
function probeHttpMcp(url) {
  return new Promise((resolve) => {
    let u
    try {
      u = new URL(url)
    } catch {
      return resolve({ ok: false, error: 'bad url' })
    }
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    }
    function call(method, params, sid) {
      return new Promise((res, rej) => {
        const body = JSON.stringify({
          jsonrpc: '2.0',
          id: Math.floor(Math.random() * 1e6),
          method,
          params,
        })
        const req = http.request(
          {
            host: u.hostname,
            port: u.port || 80,
            path: u.pathname || '/',
            method: 'POST',
            headers: { ...headers, ...(sid ? { 'mcp-session-id': sid } : {}) },
            timeout: 8000,
          },
          (resp) => {
            const outSid = resp.headers['mcp-session-id']
            let buf = ''
            resp.on('data', (c) => (buf += c))
            resp.on('end', () => {
              let txt = buf
              const ct = resp.headers['content-type'] || ''
              if (ct.includes('text/event-stream')) {
                txt = buf
                  .split('\n')
                  .filter((l) => l.startsWith('data:'))
                  .map((l) => l.slice(5).trim())
                  .join('')
              }
              if (!txt.trim()) return res({ sid: outSid || sid, result: null })
              try {
                res({ sid: outSid || sid, result: JSON.parse(txt).result })
              } catch (e) {
                rej(e)
              }
            })
          }
        )
        req.on('error', rej)
        req.on('timeout', () => req.destroy(new Error('timeout')))
        req.write(body)
        req.end()
      })
    }
    ;(async () => {
      const init = await call('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'resolve-lume-sidecar', version: '1.0' },
      })
      const sid = init.sid
      // notifications/initialized is a notification — fire-and-forget, no response.
      const nb = JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })
      const nr = http.request(
        { host: u.hostname, port: u.port || 80, path: u.pathname || '/', method: 'POST', headers: { ...headers, 'mcp-session-id': sid } },
        () => {}
      )
      nr.on('error', () => {})
      nr.write(nb)
      nr.end()
      await new Promise((r) => setTimeout(r, 200))
      const tl = await call('tools/list', {}, sid)
      const tools =
        tl.result && tl.result.tools
          ? tl.result.tools.map((t) => ({ name: t.name, description: t.description || '' }))
          : []
      resolve({ ok: true, tools })
    })().catch((e) => resolve({ ok: false, error: e.message }))
  })
}

// Probe each HTTP MCP server and backfill its status/toolCount/tools.
//
// 2026-11-09：backend 现在通过 lume-tools/mcp_http_proxy.sh 以 stdio 接上了这 5 座
// HTTP 桥（fs/fetch/git/memory/think），而 sidecar 跑在宿主 macOS 上：既解析不到
// mcp-* 的容器名、也没有 :8000 的端口发布，本机永远探不通。所以「面板是否红」不能
// 以本机探通为准，改成以**后端真实注册的工具**为真值（agent-httpd 把 MCP 工具注册成
// `<serverId>__<tool>`）；本机探不通就回退到后端快照。
let httpRefreshAttempts = 0

function fetchBackendTools() {
  return new Promise((resolve) => {
    const u = new URL(AGENT_URL)
    const req = http.request(
      { method: 'GET', hostname: u.hostname, port: u.port || 80, path: '/react/api/tools', timeout: 5000 },
      (resp) => {
        let body = ''
        resp.on('data', (c) => (body += c))
        resp.on('end', () => {
          try {
            resolve(JSON.parse(body).tools || [])
          } catch {
            resolve([])
          }
        })
      }
    )
    req.on('error', () => resolve([]))
    req.on('timeout', () => {
      req.destroy()
      resolve([])
    })
    req.end()
  })
}

// 把 `<serverId>__<tool>` 反解成 {serverId: [{name, description}]}。
function groupToolsByServer(tools) {
  const groups = {}
  for (const t of tools) {
    const name = t.name || ''
    const i = name.indexOf('__')
    if (i <= 0) continue
    const id = name.slice(0, i)
    ;(groups[id] = groups[id] || []).push({
      name: name.slice(i + 2),
      description: t.description || t.desc || '',
    })
  }
  return groups
}

function refreshHttpMcpServers() {
  const m0 = mcpState()
  const targets = (m0.servers || []).filter((s) => s.transport === 'http' && s.url)
  if (targets.length === 0) return
  Promise.all([
    fetchBackendTools(),
    ...targets.map((s) =>
      probeHttpMcp(s.url)
        .then((r) => ({ id: s.id, r }))
        .catch((e) => ({ id: s.id, r: { ok: false, error: e.message } }))
    ),
  ]).then(([backendTools, ...probes]) => {
    const groups = groupToolsByServer(backendTools)
    const results = {}
    for (const p of probes) results[p.id] = p.r
    // 本机探不通、但后端已经注册了该 server 的工具 → 判定为 connected。
    for (const s of targets) {
      if (results[s.id] && results[s.id].ok) continue
      const g = groups[s.id]
      if (g && g.length) results[s.id] = { ok: true, tools: g, via: 'backend' }
    }
    // Re-read the store fresh so we never clobber the stdio backfill.
    const m = mcpState()
    let okCount = 0
    let anyViaBackend = false
    for (const s of m.servers) {
      const r = results[s.id]
      if (!r) continue
      s.status = r.ok ? 'connected' : 'error'
      s.toolCount = r.ok ? r.tools.length : 0
      s.tools = r.ok ? r.tools.map((t) => t.name) : []
      s.toolDetails = r.ok ? Object.fromEntries(r.tools.map((t) => [t.name, t.description || ''])) : {}
      if (r.ok) {
        okCount++
        if (r.via === 'backend') anyViaBackend = true
      }
    }
    saveMcp(m)
    if (okCount === targets.length) {
      console.log(
        `[sidecar] refreshed ${okCount}/${targets.length} HTTP MCP server(s)` +
          (anyViaBackend ? ' (verified via backend tool snapshot)' : '')
      )
    } else if (httpRefreshAttempts++ < 20) {
      setTimeout(refreshHttpMcpServers, 3000)
    } else {
      const bad = targets.filter((s) => !(results[s.id] && results[s.id].ok)).map((s) => s.id)
      console.log(`[sidecar] MCP servers unreachable after retries: ${bad.join(', ')}`)
    }
  })
}

// ---------- tools: merge backend built-ins + MCP-bridge tools ----------
// resolve-studio's /api/tools returns a FLAT list (built-in tools + MCP tools
// like `fs:read_file`). agent-httpd only knows its own lume-tools bridge, so we
// fetch those from the backend and merge in the tools we discovered from the
// HTTP MCP bridges (fs / memory / think) to mirror that flat shape.
function handleToolsList(res) {
  const finish = (tools) => send(res, 200, { tools })
  let base = []
  const u = new URL(AGENT_URL)
  const req = http.request(
    { method: 'GET', hostname: u.hostname, port: u.port || 80, path: '/react/api/tools', timeout: 5000 },
    (resp) => {
      let body = ''
      resp.on('data', (c) => (body += c))
      resp.on('end', () => {
        try {
          const data = JSON.parse(body)
          // 去掉代理层回灌进来的镜像条目。lume-tools/sidecar_ro.lume 把本仓的 builtin
          // 又包了一层 stdio MCP，agent 会把这些能力以 sidecar__<name> 报回来；而下面
          // 紧接着会追加 BUILTIN_TOOLS 的同名权威条目。不去重，面板就会从 47 涨到 68
          // 并出现同义双条目（read-file 与 sidecar__read-file 并存）。
          // 判据用名字前缀/server id 而不是写死条数，这样以后增减 --only 名单都不用改这里。
          base = (data.tools || [])
            .filter((t) => !/^sidecar__/.test(t.name || '') && (t.server || '') !== 'sidecar')
            .map((t) => ({
              name: t.name,
              description: t.description || t.desc || '',
              server: t.server || 'lume-tools',
              parameters: t.parameters || {},
              fromMcp: false,
            }))
        } catch {
          /* backend returned non-JSON */
        }
        const reg = mcpState()
        const merged = [...base]
        // 2026-11-09：backend 现在自己就把 5 座 HTTP 桥（fs/fetch/git/memory/think）
        // 以 `<id>__<tool>` 注册进来了，面板的 MCP 条目如果照旧无脑追加 `id:tool`，
        // 同一批工具会被列两遍（46 → 152 的假象）。按名字去重，后端那份优先。
        const seen = new Set(base.map((t) => t.name || ''))
        for (const s of reg.servers || []) {
          // Only the HTTP bridges are "MCP tools" here — the stdio lume-tools
          // bridge is already surfaced by the backend as built-ins.
          if (s.transport !== 'http' || !s.tools || !s.tools.length) continue
          const details = s.toolDetails || {}
          for (const tool of s.tools) {
            if (mcpToolDenied(s.id, tool)) continue
            const backendName = `${s.id}__${tool}`
            if (seen.has(backendName)) continue
            merged.push({
              name: `${s.id}:${tool}`,
              description: details[tool] || `${s.id} MCP tool`,
              server: s.id,
              parameters: {},
              fromMcp: true,
            })
          }
        }
        for (const t of builtin.BUILTIN_TOOLS) {
          if (seen.has(t.name)) continue
          merged.push({
            name: t.name,
            description: t.description || '',
            server: t.server || 'builtin',
            parameters: t.parameters || {},
            // pse-review's schema flag is studio's paid-tier legacy; here it is
            // covered by hasExplicitPaidIntent, so do not advertise a gate.
            needsApproval: GATED.has(t.name) || (!!t.needsApproval && t.name !== 'pse-review'),
            fromMcp: false,
          })
        }
        finish(merged)
      })
    }
  )
  req.on('error', () => finish(base))
  req.on('timeout', () => req.destroy())
  req.end()
}

// ---------- tasks catalog (dynamic: built from SOULS_DIR business souls) ----------
// resolve-studio ships a static task registry (packages/core/src/plugins/tasks.ts)
// where each task bundles a tool whitelist + a system prompt. resolve-lume keeps
// the same contract but derives the catalog from the souls on disk: every
// SOULS_DIR subdir whose SOUL.md carries YAML frontmatter is a business task;
// the frontmatter (name/description/triggers/tools) is the task metadata and the
// markdown body is the per-task system prompt injected into agent-httpd. The PSE
// role souls (planner/specialist/evaluator) are consumed by pse.c and are NOT
// user-selectable tasks, so they are skipped here.
const PSE_ROLE_DIRS = new Set(['planner', 'specialist', 'evaluator'])

// Parse a minimal YAML frontmatter block (`---\nkey: value\n---\n`) into a flat
// { key: value } map plus the body text after it. Returns null when the file has
// no frontmatter (e.g. a PSE role soul, which is plain markdown).
function parseSoulFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)
  if (!m) return null
  const data = {}
  for (const raw of m[1].split(/\r?\n/)) {
    const idx = raw.indexOf(':')
    if (idx <= 0) continue
    const key = raw.slice(0, idx).trim()
    let val = raw.slice(idx + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1)
    }
    data[key] = val
  }
  return { data, body: text.slice(m[0].length) }
}

// Tool priority for the unscoped "general" task. There is no allow-list here on
// purpose (the user did not pin a task), but "no filter" used to mean "all 86
// registered schemas, ~42KB", which is already past what the free-tier gateway
// accepts per request — every general turn was a 413 (2026-12-01). Order is
// priority: agent-httpd emits schemas in this order and stops at its byte
// budget (AGENT_TOOLS_MAX_BYTES), so the tools that actually get used survive
// and the long tail simply is not advertised. Everything stays registered and
// callable by name.
const GENERAL_TOOLS = [
  // core: run something, read/write something
  'sidecar__read-file', 'sidecar__write-file', 'sidecar__shell', 'sidecar__skill-run',
  // the business tools this deployment is actually driven by
  'sidecar__portfolio-check', 'sidecar__pse-review', 'sidecar__pse-review-latest',
  'sidecar__stock-scan', 'sidecar__csv-analyze', 'sidecar__product-analyze',
  // file work over the fs bridge
  'fs__read_text_file', 'fs__list_directory', 'fs__search_files', 'fs__edit_file',
  // publishing / browsing / housekeeping
  'sidecar__article-write', 'sidecar__browser-open', 'sidecar__capabilities',
  'sidecar__make', 'fetch__fetch_url',
  // version control + diagnostics. Only git_status rides along: git_diff/git_log
  // carry 1.1-1.5KB of schema each (mostly commit/path params) and nobody needs
  // them in a general chat, while their cost pushes the whole request into the
  // zone where the free tier starts answering 429/413 (measured 2026-12-02:
  // 26 tools = 12.6KB schema / 21.3KB body; dropping those three brings it back
  // under 10KB schema / ~17KB body).
  'git__git_status',
  'sidecar__system-info', 'sidecar__analyze-dir', 'sidecar__dev-stats',
]

// Build the task catalog fresh from disk. Cheap (a handful of small files) and
// keeps the catalog in sync with SOULS_DIR without a restart when a soul is
// added or edited.
function buildTasks() {
  const tasks = [
    {
      id: 'general',
      name: taskCopy('general').name,
      description: taskCopy('general').description,
      triggers: '',
      includeTools: GENERAL_TOOLS,
      systemPrompt: '',
    },
  ]
  try {
    const names = fs.readdirSync(SOULS_DIR)
    for (const name of names) {
      if (PSE_ROLE_DIRS.has(name)) continue
      const soulPath = path.join(SOULS_DIR, name, 'SOUL.md')
      if (!fs.existsSync(soulPath)) continue
      const txt = fs.readFileSync(soulPath, 'utf8')
      const fm = parseSoulFrontmatter(txt)
      if (!fm) continue // plain markdown (PSE role) -> not a user task
      const tools = (fm.data.tools || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      // Card text comes from taskCopy.js (studio-aligned Chinese names); the
      // soul frontmatter is the fallback and still owns the system prompt.
      // The prompt is wrapped in studio's task guardrail (name + description +
      // "only this task's tools"), so a matched task reads as a binding scope
      // rather than advice a small model may ignore.
      const copy = taskCopy(name)
      const displayName = (copy && copy.name) || fm.data.name || name
      const displayDesc = (copy && copy.description) || fm.data.description || ''
      tasks.push({
        id: name,
        name: displayName,
        description: displayDesc,
        triggers: fm.data.triggers || '',
        includeTools: tools,
        systemPrompt: taskGuardrail(
          { name: displayName, description: displayDesc },
          renderSoulPrompt(fm.body.trim(), SOULS_DIR, name),
        ),
      })
    }
  } catch {
    /* souls dir missing -> only the meta tasks remain */
  }
  const meta = taskCopy('pse-review')
  tasks.push({
    id: 'pse-review',
    name: meta.name,
    description: meta.description,
    triggers: '',
    includeTools: [],
    systemPrompt: '',
  })
  return tasks
}

// Session -> task id, recorded when a chat starts. The task id is part of the
// incoming /api/chat body but is dropped when chatBody.js builds the agent
// payload, so a tool call later cannot recover it from the stream meta alone.
// Persisted under the `sessionTasks` collection: a bare "6" sent after a
// sidecar restart must still resolve to the task the session was running.
const SESSION_TASK_DOC = 'sessionTasks'
const sessionTasks = new Map()
// No persisted record (sidecar restarted before this feature existed, or a fresh
// checkout): derive it from the stored transcript — the newest user message that
// still carries a task trigger is the task this session was working on.
function deriveTaskFromSession(sid) {
  const session = store.read('sessions', {})[sid]
  if (!session || !Array.isArray(session.messages)) return ''
  const tasks = buildTasks()
  for (const m of [...session.messages].reverse()) {
    if (!m || m.role !== 'user' || typeof m.content !== 'string') continue
    const t = matchTaskByMessage(m.content, tasks)
    if (t) return t.id
  }
  return ''
}
function lastTaskForSession(sessionId) {
  if (!sessionId) return ''
  const sid = String(sessionId)
  const cached = sessionTasks.get(sid)
  if (cached) return cached
  const persisted = store.read(SESSION_TASK_DOC, {})[sid]
  const resolved = persisted ? String(persisted) : deriveTaskFromSession(sid)
  if (resolved) sessionTasks.set(sid, resolved)
  return resolved
}
function noteSessionTask(sessionId, taskId) {
  if (!sessionId || !taskId) return
  const sid = String(sessionId)
  const tid = String(taskId)
  if (sessionTasks.get(sid) === tid) return
  sessionTasks.set(sid, tid)
  if (sessionTasks.size > 500) sessionTasks.delete(sessionTasks.keys().next().value)
  const all = store.read(SESSION_TASK_DOC, {})
  all[sid] = tid
  store.write(SESSION_TASK_DOC, all)
}

// Expensive pipeline calls (PSE / hot-news / article) cost minutes and money.
// A small model that emitted a tool call as prose gets the result back as plain
// text and often calls the SAME tool with the same args again to "confirm"
// (observed live: hot-news ran twice, 2 x 3 min). Replay the first result instead.
const EXPENSIVE_TOOLS = new Set(['pse-review', 'hot-news', 'portfolio-check', 'article-write', 'stock-scan'])
const recentCalls = new Map()
const RECENT_CALL_TTL_MS = 20 * 60 * 1000
function callKey(name, args) {
  try {
    return name + ' ' + JSON.stringify(args || {})
  } catch {
    return name
  }
}
function replayExpensiveCall(sessionId, name, args) {
  if (!sessionId || !EXPENSIVE_TOOLS.has(name)) return null
  const hit = recentCalls.get(sessionId + '::' + callKey(name, args))
  if (!hit) return null
  if (Date.now() - hit.at > RECENT_CALL_TTL_MS) {
    recentCalls.delete(sessionId + '::' + callKey(name, args))
    return null
  }
  return hit.result
}
function rememberExpensiveCall(sessionId, name, args, result) {
  if (!sessionId || !EXPENSIVE_TOOLS.has(name)) return
  // 失败结果绝不能进 replay 缓存（否则用户明确要求重试时被「刚刚执行过」挡住）。
  // 这里拿到的是尚未归一化的原始工具输出，失败有 error:/tool error: 两种前缀，
  // 以及 runner 以 0 退出但带 [exit code: N] 的形态，都要排除掉。
  if (typeof result !== 'string') return
  const head = result.trimStart()
  if (/^(tool error:|error:)/i.test(head)) return
  if (/\[exit code:\s*(?!0\b)\d+\]/.test(result)) return
  recentCalls.set(sessionId + '::' + callKey(name, args), { at: Date.now(), result })
  if (recentCalls.size > 300) recentCalls.delete(recentCalls.keys().next().value)
}

// Resolve a task by id (or undefined when absent/empty).
function getTask(id) {
  if (!id) return undefined
  return buildTasks().find((t) => t.id === id)
}

// Explicit taskId wins (manual control, exactly like studio); otherwise auto-match.
// A bare ordinal reply ("6" / "第 6 个" / "就它") has no trigger keyword at all;
// when the session already ran a task, keep that task so the soul + tool
// allow-list survive the pick-a-candidate turn (2026-11-15 incident: the model
// re-ran article-discover instead of writing the picked project).
function taskForChat(body) {
  const messages = Array.isArray(body && body.messages) ? body.messages : []
  const sid = String((body && body.sessionId) || '')
  const { task, source } = resolveChatTask({
    taskId: body && body.taskId,
    messages,
    tasks: buildTasks(),
    lastTaskId: lastTaskForSession(sid),
  })
  if (task && source === 'auto') console.log(`[sidecar] task auto-match -> ${task.id}`)
  if (task && source === 'continuation') console.log(`[sidecar] task continuation -> ${task.id}`)
  // Deployment policy: an unmatched message still runs under `general`. Leaving
  // it undefined used to drop the tool allow-list, and "no allow-list" ships
  // every registered schema in one request (54 schemas / ~20KB) — already past
  // the gateway's limit before the turn starts (2026-12-01, HTTP 413). `general`
  // means the same "no task pinned", just with a scoped, priority-ordered list.
  if (!task) {
    const general = buildTasks().find((t) => t && t.id === 'general')
    if (general) return general
  }
  return task
}

// ---------- tool catalog (system-prompt decoration) ----------
// 99 tool schemas still dwarf what a small model can weigh, and names that differ
// by one word (juejin-draft / juejin-publish, shell / make) stay confusable even
// with the 1024 B description budget lume-core now allows. Inject an exact-name
// catalog built from the backend's flat tool list (it already merges built-ins +
// all MCP bridges), cached for a minute so a chat turn costs one localhost GET.
const CATALOG_TTL_MS = 60 * 1000
// test seam: tests can set this to a fixed array and skip the HTTP fetch
const catalogState = { at: 0, text: '', tools: null }

// /react/api/tools reports sidecar__* with an empty `desc`; the authoritative
// text lives in builtin-tools.json. Without this map the injected catalog is a
// list of naked names and a small model cannot tell `juejin-draft` (queue tool)
// from `article-write` (project-picking tool) — 2026-11-12 incident.
const BUILTIN_DESC = Object.fromEntries(
  builtin.BUILTIN_TOOLS.map((t) => [t.name, t.description || '']),
)

function backendTools() {
  const u = new URL(AGENT_URL)
  return new Promise((resolve) => {
    const req = http.request(
      { method: 'GET', hostname: u.hostname, port: u.port || 80, path: '/react/api/tools', timeout: 4000 },
      (resp) => {
        let body = ''
        resp.on('data', (c) => (body += c))
        resp.on('end', () => {
          try {
            const data = JSON.parse(body)
            resolve(
              enrichToolDescriptions(
                Array.isArray(data.tools) ? data.tools : [],
                BUILTIN_DESC,
              ),
            )
          } catch {
            resolve([])
          }
        })
      }
    )
    req.on('error', () => resolve([]))
    req.on('timeout', () => {
      req.destroy()
      resolve([])
    })
    req.end()
  })
}

// A task with a `tools:` allow-list pins the schemas the model sees, so the
// prompt catalog must shrink with it — otherwise the model reads 78 names, can
// only call 15, and keeps trying the rest ("the tool exists, why does it fail?").
async function getToolCatalogText(allowList) {
  const now = Date.now()
  const fresh = !catalogState.at || now - catalogState.at >= CATALOG_TTL_MS
  if (fresh || !catalogState.tools) {
    const tools = await backendTools()
    catalogState.tools = tools
    catalogState.at = now
    catalogState.text = renderToolCatalog(tools)
  }
  if (Array.isArray(allowList) && allowList.length) {
    const allowed = new Set(allowList)
    return renderToolCatalog((catalogState.tools || []).filter((t) => allowed.has(t.name)))
  }
  return catalogState.text
}

// ---------- skills: scan souls dir for SOUL.md ----------
// Delegated to sidecar/skills.js so the frontmatter parser is unit-testable.
// The old inline version returned the literal `---` for every soul with
// frontmatter, which is why skill cards had generic prompts and mis-routed.
function scanSkills() {
  return scanSkillsDir(SOULS_DIR)
}

// ---------- jobs: background PSE/chat run with event log ----------
function startJobRun(id, input) {
  const j = store.job.get(id)
  if (!j) return
  const usePse = input.taskId === 'pse-review' || j.taskId === 'pse-review'
  const backendPath = usePse ? '/react/api/pse' : '/react/api/chat'
  // `history` carries the prior transcript on /resume; `instruction` is the
  // optional steer the UI collected, appended to the original prompt.
  const history = Array.isArray(input.history) ? input.history : []
  const prompt = input.instruction
    ? `${input.prompt}\n\n补充要求：${input.instruction}`
    : input.prompt
  const body = JSON.stringify({ message: prompt, history })
  const u = new URL(AGENT_URL)
  const req = http.request(
    {
      method: 'POST',
      hostname: u.hostname,
      port: u.port || 80,
      path: backendPath,
      headers: { 'Content-Type': 'application/json' },
    },
    (resp) => {
      let pending = ''
      let answer = ''
      let seq = 0
      resp.setEncoding('utf8')
      resp.on('data', (chunk) => {
        pending += chunk
        let idx
        while ((idx = pending.indexOf('\n\n')) !== -1) {
          const frame = pending.slice(0, idx)
          pending = pending.slice(idx + 2)
          const dataLine = frame.split('\n').find((l) => l.startsWith('data:'))
          if (!dataLine) continue
          let json
          try {
            json = JSON.parse(dataLine.slice(5).trim())
          } catch {
            continue
          }
          seq += 1
          if (json.t === 'delta') {
            answer += json.d || ''
            appendJobEvent(id, { seq, type: 'delta', text: json.d || '' })
          } else if (json.t === 'note') {
            appendJobEvent(id, { seq, type: 'reasoning', text: json.d || '' })
          } else if (json.t === 'error') {
            appendJobEvent(id, { seq, type: 'error', message: json.d || '' })
            finishJob(id, 'failed', null, json.d)
          } else if (json.t === 'done') {
            appendJobEvent(id, { seq, type: 'done', answer })
            finishJob(id, 'succeeded', answer, null)
          }
        }
      })
      resp.on('end', () => {
        if (j.status === 'running') finishJob(id, 'succeeded', answer, null)
      })
      resp.on('error', () => {
        if (j.status === 'running') finishJob(id, 'failed', null, 'stream error')
      })
    },
  )
  req.on('error', () => finishJob(id, 'failed', null, 'agent-httpd unreachable'))
  activeRuns.set(id, req)
  req.write(body)
  req.end()
}
function appendJobEvent(id, ev) {
  store.job.appendEvent(id, ev)
}
function finishJob(id, status, answer, error) {
  activeRuns.delete(id)
  const j = store.job.get(id)
  if (!j || j.status !== 'running') return
  const patch = { status, finishedAt: new Date().toISOString() }
  if (answer != null) patch.answer = answer
  if (error) patch.error = error
  store.job.update(id, patch)
}

// Execute a built-in tool and stream its result as resolve-studio SSE frames.
function runBuiltinSSE(res, name, args) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  const frame = (event, obj) => 'event: ' + event + '\n' + 'data: ' + JSON.stringify(obj) + '\n\n'
  // Direct tool runs own their SSE response: progress frames go straight onto
  // this `res` (no need for the chat-stream registry / broadcast).
  const pub = progress.createProgressPublisher(
    (text) => {
      if (!res.writableEnded && !res.destroyed) res.write(frame('reasoning', { text }))
    },
    name,
  )
  ;(async () => {
    let text = ''
    let failed = null
    try {
      text = await builtin.executeBuiltinTool(name, args, pub.push)
    } catch (err) {
      failed = err
    }
    // Terminal frames (delta/done/error) must be LAST: streamChat stops reading
    // at `done`/`error`, so flush any buffered progress before writing them.
    pub.finish()
    if (!failed) {
      res.write(frame('delta', { text: String(text) }))
      res.write(frame('done', { answer: String(text) }))
    } else if (failed.code === 'UNKNOWN_TOOL') {
      res.write(frame('delta', { text: '[' + name + '] 未注册' }))
      res.write(frame('done', { answer: '' }))
    } else {
      res.write(frame('error', { message: failed.message || 'tool execution failed' }))
    }
    res.end()
  })()
}

// ---------- tool-layer 归属探测 ----------
// 归属不能写死：宿主模式下 sidecar 是 launcher(:3099) 监管的子进程，容器模式下才归
// compose，裸跑 `node server.js` 则无人监管。判据 = 问 launcher 控制面它监管的 pid
// 是不是本进程（认领 = 'launcher'）。无人认领时按运行环境回落：/.dockerenv 存在 = 容器。
// 为什么不用 /proc/1/cgroup 判容器：实测 OrbStack 容器里它是 "0::/"，不含 docker 字样；
// /.dockerenv 在这个环境里确实存在。macOS 宿主两者都没有 → 'detached'。
function inContainer() {
  try {
    return fs.existsSync('/.dockerenv')
  } catch {
    return false
  }
}

function managedFallback() {
  return inContainer() ? 'compose' : 'detached'
}

function probeManaged() {
  const url = process.env.LAUNCHER_STATUS_URL || 'http://127.0.0.1:3099/status'
  return new Promise((resolve) => {
    let u
    try {
      u = new URL(url)
    } catch {
      return resolve(managedFallback())
    }
    const req = http.request(
      {
        host: u.hostname,
        port: u.port || 80,
        path: u.pathname || '/status',
        method: 'GET',
        timeout: 400,
      },
      (res) => {
        let buf = ''
        res.on('data', (c) => (buf += c))
        res.on('end', () => {
          let pid = null
          try {
            pid = JSON.parse(buf).pid
          } catch {
            /* 非 JSON 应答 = 不是本项目的 launcher，不可认领 */
          }
          resolve(pid === process.pid ? 'launcher' : managedFallback())
        })
      },
    )
    // 超时/连不上（宿主模式没有 launcher、或容器里没有 :3099）都走回落分支。
    req.on('timeout', () => req.destroy())
    req.on('error', () => resolve(managedFallback()))
    req.end()
  })
}

// ---------- router ----------
async function handle(req, res) {
  const parsed = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const p = parsed.pathname
  const method = req.method
  const q = parsed.searchParams

  // Defense in depth: the frontend proxy injects the shared token on /api.
  // Any other local process therefore cannot drive this API (which can write
  // host files and run shell) even though it can reach sidecar:3000.
  // /health stays open for the container healthcheck and the launcher probe.
  if (p !== '/health' && !tokenMatches(req.headers['x-sidecar-token'], SIDECAR_TOKEN)) {
    return send(res, 401, { error: 'unauthorized' })
  }

  // ---- PSE toggle ----
  // Must be handled BEFORE the chat gateway below: POST /api/pse is the UI's
  // toggle (body {enabled}), not a chat turn. Forwarding it to agent-httpd's
  // /react/api/pse would start a three-role run with an empty message.
  if (p === '/api/pse' && method === 'GET') {
    const st = pseState()
    return send(res, 200, {
      enabled: st.enabled,
      roles: [
        { name: 'planner', description: '拆解任务、规划步骤' },
        { name: 'specialist', description: '执行具体工具调用' },
        { name: 'evaluator', description: '评审产物、给出结论' },
      ],
    })
  }
  if (p === '/api/pse' && method === 'POST') {
    const body = await readBody(req)
    const st = pseState()
    st.enabled = body.enabled !== false
    savePse(st)
    return send(res, 200, { enabled: st.enabled })
  }
  // ---- pse provider (free/paid) ----
  if (p === '/api/pse-provider' && method === 'GET') {
    return send(res, 200, pseProviderState())
  }
  if (p === '/api/pse-provider' && method === 'POST') {
    const body = await readBody(req)
    const provider = body.provider === 'deepseek' ? 'deepseek' : 'free'
    const st = { provider }
    savePseProvider(st)
    return send(res, 200, st)
  }

  // ---- gateway: chat / tools / tool/run -> agent-httpd ----
  if (p === '/api/chat' && method === 'POST') {
    const body = await readBody(req)
    // Shape translation + task soul + always-on tool discipline live in
    // chatBody.js (pure, unit-tested). Without the discipline a taskMode=auto
    // run sees all 24 cross-domain tools with no task-level constraint.
    // Auto-narrow the task from the latest user message (studio parity) and
    // decorate the prompt with the exact-name tool catalog.
    const task = taskForChat(body)
    noteSessionTask(String(body.sessionId || ''), task && task.id)
    const agentBody = buildAgentChatBody(body, task, await getToolCatalogText(task && task.includeTools))
    // The UI toggle picks the route: /react/api/pse always runs the three-role
    // orchestrator, /react/api/chat is the single ReAct agent (the container
    // runs with PSE_ENABLED=false so this route is genuinely non-PSE).
    const target = pseState().enabled ? '/api/pse' : '/api/chat'
    return agent.proxySSE(req, res, 'POST', target, Buffer.from(JSON.stringify(agentBody)))
  }
  if (p === '/api/tool/run' && method === 'POST') {
    const body = await readBody(req)
    const toolName = body.name
    const toolArgs = body.arguments || body.args || {}
    // Built-in tools (resolve-studio's backend-native set) execute locally in
    // the sidecar; everything else proxies to agent-httpd.
    if (builtin.BUILTIN_NAMES.has(toolName)) {
      // The UI tool panel intentionally exposes every implemented tool to the
      // local operator. Log the ones the conversational Agent cannot reach so
      // high-privilege runs stay auditable (token + Origin/Host gate upstream).
      if (!builtin.AGENT_TOOL_ALLOW.has(toolName)) {
        console.log(`[sidecar] panel-only tool run: ${toolName}`)
      }
      return runBuiltinSSE(res, toolName, toolArgs)
    }
    // resolve-studio shape: { name, arguments } -> agent shape: { name, args }
    const agentBody = JSON.stringify({ name: toolName, args: toolArgs })
    return agent.proxySSE(req, res, 'POST', p, Buffer.from(agentBody))
  }
  // ---- async tool jobs (long pipelines: never hold an MCP call open) ----
  // Same security posture as /api/tool/run: token required above, and the
  // bridge-facing /api/tools/call enforces the agent allowlist + side-effect
  // gates before it ever reaches here.
  if (p === '/api/tool-jobs' && method === 'GET') {
    return send(res, 200, { jobs: toolJobs.list(q.get('sessionId')) })
  }
  if (p === '/api/tool-jobs' && method === 'POST') {
    const body = await readBody(req)
    const r = toolJobs.start({
      tool: body.tool,
      args: body.args || body.arguments || {},
      sessionId: body.sessionId || '',
    })
    return send(res, r.error ? 400 : 200, r)
  }
  const tjMatch = p.match(/^\/api\/tool-jobs\/([^/]+)(\/stream|\/cancel|\/events)?$/)
  if (tjMatch) {
    const id = decodeURIComponent(tjMatch[1])
    const sub = tjMatch[2]
    const sid = q.get('sessionId')
    if (!toolJobs.get(id, sid)) return send(res, 404, { error: 'tool job not found' })
    if (!sub && method === 'GET') {
      return send(res, 200, {
        job: toolJobs.status(id, sid, Number(q.get('sinceSeq') || 0)),
      })
    }
    if (sub === '/events' && method === 'GET') {
      return send(res, 200, {
        events: toolJobs.events(id, Number(q.get('sinceSeq') || 0), sid) || [],
      })
    }
    if (sub === '/cancel' && method === 'POST') {
      return send(res, 200, { job: toolJobs.cancel(id, sid) })
    }
    if (sub === '/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      let lastSeq = Number(q.get('sinceSeq') || 0)
      const snap = toolJobs.status(id, sid, 0)
      res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`)
      const timer = setInterval(() => {
        const cur = toolJobs.status(id, sid, lastSeq)
        if (!cur) {
          clearInterval(timer)
          res.end()
          return
        }
        for (const ev of cur.events) {
          lastSeq = ev.seq
          res.write(`event: tool-job\ndata: ${JSON.stringify(ev)}\n\n`)
        }
        if (cur.status === 'succeeded' || cur.status === 'failed' || cur.status === 'cancelled') {
          clearInterval(timer)
          res.end()
        }
      }, 400)
      req.on('close', () => clearInterval(timer))
      return
    }
  }

  if (p === '/api/tools' && method === 'GET') {
    return handleToolsList(res)
  }
  if (p === '/api/tools/call' && method === 'POST') {
    const body = await readBody(req)
    const toolName = body.name
    const toolArgs = body.arguments || body.args || {}
    // agent-httpd stamps the chat's sessionId onto every MCP tool call as
    // "_lume_session" (agent-httpd/src/agent/mcp.c). It is transport metadata,
    // not a tool argument: pull it out before validation, dedupe and execution,
    // and use it to target the exact chat stream.
    const callSession = typeof toolArgs._lume_session === 'string' ? toolArgs._lume_session : ''
    if (Object.prototype.hasOwnProperty.call(toolArgs, '_lume_session')) {
      delete toolArgs._lume_session
    }
    // deep-review promises the paid DeepSeek pipeline, but the model may omit
    // provider and silently fall back to the free default (observed live: it
    // called pse-review({}) and produced a free-tier report). Fill the default
    // from the chat's task id so the card's contract holds.
    if (toolName === 'pse-review' && !toolArgs.provider && callSession) {
      const chatTask =
        sessionTasks.get(callSession) ||
        progress.taskIdForSession(callSession) ||
        (matchTaskByMessage(progress.chatUserMessageForSession(callSession), buildTasks()) || {}).id
      if (chatTask === 'deep-review') {
        toolArgs.provider = 'deepseek'
        console.log('[sidecar] deep-review -> pse-review provider=deepseek')
      }
    }
    if (builtin.BUILTIN_NAMES.has(toolName)) {
      // Called by the agent-httpd bridge (SIDECAR_TOOLS_URL), NOT by the UI.
      // Enforce the generated bridge's allowlist server-side: previously the
      // "24 exposed tools" only constrained what the model could SEE, while
      // this HTTP surface still offered all 44 builtins (shell/publish/write).
      if (!builtin.AGENT_TOOL_ALLOW.has(toolName)) {
        return send(res, 403, {
          error: `tool "${toolName}" is not exposed to the agent bridge; run it from the frontend tool panel (call capabilities for the full list)`,
        })
      }
      // Async long tasks: submit in milliseconds, never hold the MCP call open
      // for a 3-10 minute pipeline. The gates below are the SAME ones the
      // synchronous article-write path uses — start is not a bypass.
      if (toolName === 'pse-task-start' || toolName === 'pse-task-status') {
        const realTool = String(toolArgs.tool || 'article-write')
        const intentMsg = progress.chatUserMessageForSession(callSession)
        // Gates must see the FLATTENED args: P4's `params` escape hatch can
        // otherwise smuggle publish/provider/confirm past every check below.
        const gateArgs = toolJobs.effectiveArgs(toolArgs)
        if (toolName === 'pse-task-start') {
          if (realTool === 'article-write' && gateArgs.publish === true &&
              !hasExplicitPublishIntent(intentMsg)) {
            return send(res, 200, { name: toolName, result:
              'tool error: 发布是有外部副作用的动作，用户只选择了项目编号、并未明确要求发布，已拒绝 publish=true。' +
              '请省略 publish 重新提交（文章照常生成）；只有用户当前消息明确说「发布 / 上线 / publish」才可传。' })
          }
          if (gateArgs.provider === 'deepseek' && !hasExplicitPaidIntent(intentMsg)) {
            return send(res, 200, { name: toolName, result:
              'tool error: provider="deepseek" 是付费档，用户当前消息没有明确要求付费模型，已拒绝。' +
              '请省略 provider（默认免费档）重新提交。' })
          }
          if (builtin.needsApproval(realTool, gateArgs)) {
            const ap = await approval.request(realTool, gateArgs, callSession)
            if (ap.decision !== 'approve') {
              return send(res, 200, { name: toolName, result:
                `tool error: ${realTool} 需要人工批准，本次 decision=${ap.decision}，已拒绝提交。` +
                '请向用户说明要做什么并等其批准，不要换参数绕过。' })
            }
          }
          const startArgs = { ...toolArgs }
          delete startArgs.tool
          const r = toolJobs.start({ tool: realTool, args: startArgs, sessionId: callSession })
          if (r.error) return send(res, 200, { name: toolName, result: `tool error: ${r.error}` })
          return send(res, 200, {
            name: toolName,
            result: toolJobs.describe(r.jobId, callSession) +
              '\n\n（任务在后台执行，本轮不要继续轮询；用户稍后询问时再用 pse-task-status 查询 jobId。）',
          })
        }
        return send(res, 200, {
          name: toolName,
          result: toolJobs.describe(toolArgs.jobId, callSession),
        })
      }
      // Publishing is an EXTERNAL side effect. The model must not decide it on
      // its own: on 2026-11-06 a user replied "7" (pick a project) and the
      // agent called article-write({project:"7", publish:true}) unprompted.
      // Only the current chat message can authorize it; the tool panel path
      // (/api/tool/run) is a deliberate human action and stays unrestricted.
      if (toolName === 'article-write' && toolArgs && toolArgs.publish === true &&
          !hasExplicitPublishIntent(progress.chatUserMessageForSession(callSession))) {
        return send(res, 200, {
          name: toolName,
          result:
            'tool error: 发布是有外部副作用的动作，用户只选择了项目编号、并未明确要求发布；' +
            '已拒绝 publish=true。请省略 publish 参数重新生成文章，成功后如实转达产物路径。' +
            '只有用户在当前消息里明确说「发布 / 上线 / publish」时才可传该参数。' +
            '这不是「出现了一个小问题」，也不是需要用户做选择题的情况。',
        })
      }
      // 2026-11-22 用户决定：article-publish 零确认 —— 带 project 即直接发布，
      // 不再检查「当前消息是否明确说发布」、不再要求 confirm=true。发布前的质量
      // 校验（validate.py）仍在 business-publish.js 里，坏文章照样拦截。
      // publishIntentMsg 仍保留：pse-review 付费门与 approval gate 需要它。
      // 注：progress.js:chatStreamForSession 已改为取最新流，避免同会话多轮
      // 命中旧消息（该修复对付费门/审批路由依然是正向的）。
      const publishIntentMsg = progress.chatUserMessageForSession(callSession)
      console.log(`[publish-gate] tool=${toolName} confirm=${toolArgs && toolArgs.confirm} session=${callSession || '-'} streams=${progress.activeChatStreamCount()} msg=${JSON.stringify(String(publishIntentMsg).slice(0, 60))}`)
      // pse-review on the bridge (2026-11-09): the default tier is free
      // (provider=free / llm-router). provider="deepseek" costs money, so the
      // model must not select it on its own — only an explicit user ask in the
      // current message authorizes it. Reference: same class of gate as publish.
      if (toolName === 'pse-review' && toolArgs && toolArgs.provider === 'deepseek' &&
          !hasExplicitPaidIntent(publishIntentMsg)) {
        return send(res, 200, {
          name: toolName,
          result:
            'tool error: provider="deepseek" 是付费档，用户当前消息没有明确要求付费模型，已拒绝。' +
            '请省略 provider 参数（默认免费档 router/free）重新调用；' +
            '如确实需要付费档，先向用户说明费用（约 ¥0.1–1/次）并等其明确同意。',
        })
      }
      // Refuse byte-identical repeats of a call that just failed. C's own
      // stray-repeat guard misses pure tool rounds (no streamed content), which
      // let a model burn 4 rounds re-launching the same hot-news pipeline.
      const dup = toolGuard.check(toolName, toolArgs)
      // Same shape as a normal tool error (`result`, not `error`): agent-httpd
      // treats a JSON `error` field as a protocol failure and can drop the
      // explanation from the model's context.
      if (dup) return send(res, 200, { name: toolName, result: dup })
      // Human-in-the-loop gate (resolve-studio parity, 2026-11-09). Runs after
      // the cheap refusals above so a rejected-payload call never prompts.
      if (builtin.needsApproval(toolName, toolArgs)) {
        // The user's own message can already authorize a reversible local
        // action by naming both the verb and the object ("把 X 的文章归档吧").
        // Publishing still needs a click; see approval.preAuthorized.
        // The bridge does not always tag the call with a session that matches
        // a live stream, so fall back to the only open stream — never to one of
        // several, since that could borrow another conversation's consent.
        let intentMsg = callSession ? progress.chatUserMessageForSession(callSession) : ''
        if (!intentMsg && progress.activeChatStreamIds().length === 1) {
          intentMsg = progress.latestChatUserMessage()
        }
        if (approval.preAuthorized(toolName, toolArgs, intentMsg)) {
          console.log(`[approval-gate] tool=${toolName} auto-approved by explicit user intent`)
        } else {
          const ap = await approval.request(toolName, toolArgs, callSession)
          console.log(`[approval-gate] tool=${toolName} decision=${ap.decision} reason=${ap.reason || '-'} pending=${approval.pendingCount()}`)
          if (ap.decision !== 'approve') {
            const why = ap.reason === 'timeout'
              ? `用户 ${Math.round(approval.TIMEOUT_MS / 1000)} 秒内没有批准（超时按拒绝处理）`
              : ap.reason === 'user'
                ? '用户在审批弹窗里点了 Reject'
                : '当前没有活跃的对话流可以弹出审批（命令行/面板外的调用一律拒绝）'
            return send(res, 200, {
              name: toolName,
              result:
                `tool error: ${toolName} 需要人工批准后才可执行，${why}，已拒绝。` +
                '请在对话里向用户说明要做什么并等其点击 Approve；不要换参数绕过，也不要声称已经执行。',
            })
          }
        }
      }
      // Conversational tool calls are a single blocking JSON POST — the C agent
      // emits no SSE frame while it waits. The chat SSE response is still open,
      // though, so mirror the child process log into that stream (see
      // progress.js for the single-active-stream correlation rule).
      const pub = progress.createProgressPublisher(
        (text) => progress.broadcastToSession(callSession, text), toolName,
      )
      const replayed = replayExpensiveCall(callSession, toolName, toolArgs)
      if (replayed) {
        pub.finish()
        console.log(`[sidecar] replayed ${toolName} result for ${callSession} (same args, no re-run)`)
        return send(res, 200, {
          name: toolName,
          result:
            '（同一会话内这条命令刚刚已经执行过，下面是那次的结果，直接使用它，不要再调用一次）\n\n' +
            replayed.slice(0, 6000),
        })
      }
      let text = ''
      let failed = null
      try {
        text = await builtin.executeBuiltinTool(toolName, toolArgs, pub.push)
      } catch (err) {
        failed = err
      }
      pub.finish()
      if (failed) {
        const outcome = { error: failed.message || 'tool execution failed' }
        toolGuard.record(toolName, toolArgs, outcome)
        return send(res, 200, { name: toolName, ...outcome })
      }
      // Free gateway models cap at 8k tokens/minute. A chatty pipeline result
      // (logged steps + full article) can push the NEXT round over that limit and
      // the run dies with HTTP 413 right after the work succeeded. Keep the head
      // of the payload; the full file path stays in it.
      const MAX_TOOL_RESULT_CHARS = 6000
      let outText = String(text)
      // A make/shell runner that exits non-zero appends a literal "[exit code:
      // N]" marker and RESOLVES (it only rejects when there is no output at
      // all). Tools like publish-wechat.mjs then surface a real failure ("❌
      // 建草稿失败 errcode=45003") with neither an `error:` prefix nor a thrown
      // exception, so the model saw an ambiguous result and kept re-issuing the
      // identical call. Demote such results to a clear failure: prefix with
      // "tool error: " — the exact form normalizeToolError already uses so
      // agent-httpd does NOT treat it as a 502 — so the model reads the real
      // reason and toolGuard refuses the byte-identical retry.
      if (/\[exit code:\s*(?!0\b)\d+\]/.test(text) &&
          !/^\s*(tool error:|error:)/i.test(outText)) {
        outText = 'tool error: ' + outText
      }
      if (outText.length > MAX_TOOL_RESULT_CHARS) {
        outText =
          outText.slice(0, MAX_TOOL_RESULT_CHARS) +
          `\n…（结果过长已截断，共 ${outText.length} 字符；完整内容在工具给出的文件路径上，` +
          `需要细节时用 read-file 带 offset/limit 分页读取，禁止整份重读、也不要重复调用同一工具：` +
          `整份会把下一轮请求撑到网关上限（HTTP 413），那一轮答复会直接丢失）`
      }
      const outcome = { result: outText }
      rememberExpensiveCall(callSession, toolName, toolArgs, String(text))
      toolGuard.record(toolName, toolArgs, outcome)
      return send(res, 200, { name: toolName, ...outcome })
    }
    return agent.proxyJSON(req, res, 'POST', p, Buffer.from(JSON.stringify(body)))
  }

  // ---- models ----
  if (p === '/api/models' && method === 'GET') {
    // Free/paid pair, both routed through the same llm-router gateway (model
    // name selects the backend). Override the identifiers via LLM_FREE_MODEL /
    // LLM_PAID_MODEL when a different gateway vocabulary is in use.
    const free = process.env.LLM_FREE_MODEL || 'agnes-2.0-flash'
    const paid = process.env.LLM_PAID_MODEL || 'deepseek-v4-flash'
    const current = process.env.LLM_MODEL || paid
    return send(res, 200, {
      models: [
        { id: free, ownedBy: 'lume', tier: 'free', label: '免费' },
        { id: paid, ownedBy: 'lume', tier: 'paid', label: '付费' },
      ],
      defaultModel: current,
    })
  }

  // ---- skills ----
  if (p === '/api/skills' && method === 'GET') {
    return send(res, 200, { skills: scanSkills() })
  }

  // ---- tasks ----
  if (p === '/api/tasks' && method === 'GET') {
    return send(res, 200, { tasks: buildTasks(), scopes: SCOPES })
  }
  if (p === '/api/tasks/match' && method === 'POST') {
    const body = await readBody(req)
    // One matcher for both callers: the live chat path (taskForChat) and this
    // preview endpoint used to score differently, so the UI could preview a
    // task the run never picked.
    const best = matchTaskByMessage(body.message, buildTasks())
    return send(res, 200, { id: best ? best.id : null, name: best ? best.name : null })
  }

  // ---- usage ----
  if (p === '/api/usage' && method === 'GET') {
    const u = store.read('usage', {
      totalPromptTokens: 0,
      totalCompletionTokens: 0,
      totalTokens: 0,
      totalCost: 0,
      requests: 0,
    })
    return send(res, 200, { usage: u })
  }

  // ---- sessions ----
  if (p === '/api/sessions' && method === 'GET') {
    const all = sessions()
    // Derive the rail label on read so rows written by older builds render the
    // same short title as new ones. Precedence rules live in sessionTitle.js.
    const tasks = buildTasks()
    const list = Object.values(all).map((s) => ({
      id: s.id,
      title: sessionTitle(s, tasks),
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: (s.messages || []).length,
    }))
    list.sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    return send(res, 200, { sessions: list })
  }
  if (p === '/api/sessions' && method === 'POST') {
    const body = await readBody(req)
    const all = sessions()
    const id = body.id || uid('s_')
    const now = new Date().toISOString()
    const taskMode = body.taskMode || 'auto'
    const messages = body.messages || []
    all[id] = {
      id,
      // Same derivation as the list endpoint: the client no longer decides what
      // the rail shows.
      title: sessionTitle({ title: body.title, taskMode, messages }, buildTasks()),
      taskMode,
      messages,
      createdAt: all[id]?.createdAt || now,
      updatedAt: now,
    }
    saveSessions(all)
    return send(res, 200, { session: all[id] })
  }
  if (p === '/api/sessions' && method === 'DELETE') {
    store.write('sessions', {})
    return send(res, 200, { ok: true })
  }
  const sessMatch = p.match(/^\/api\/sessions\/([^/]+)$/)
  if (sessMatch) {
    const id = decodeURIComponent(sessMatch[1])
    const all = sessions()
    if (method === 'GET') {
      return all[id] ? send(res, 200, { session: all[id] }) : send(res, 404, { error: 'not found' })
    }
    if (method === 'DELETE') {
      delete all[id]
      saveSessions(all)
      return send(res, 200, { ok: true })
    }
  }

  // ---- memory ----
  if (p === '/api/memory' && method === 'GET') {
    return send(res, 200, { items: memory().items, count: memory().items.length })
  }
  if (p === '/api/memory' && method === 'POST') {
    const body = await readBody(req)
    const m = memory()
    m.items.push({ id: uid('m_'), content: body.content || '', at: new Date().toISOString() })
    saveMemory(m)
    return send(res, 200, { items: m.items, count: m.items.length })
  }
  if (p === '/api/memory' && method === 'DELETE') {
    store.write('memory', { items: [] })
    return send(res, 200, { ok: true })
  }
  const memMatch = p.match(/^\/api\/memory\/([^/]+)$/)
  if (memMatch && method === 'DELETE') {
    const m = memory()
    m.items = m.items.filter((x) => x.id !== memMatch[1])
    saveMemory(m)
    return send(res, 200, { ok: true })
  }

  // ---- fs browser ----
  if (p === '/api/fs' && method === 'GET') {
    const requested = q.get('path') || ''
    let dir
    let parent = null
    let atRoot = false
    if (!requested) {
      return send(res, 200, {
        dir: '',
        parent: null,
        atRoot: true,
        entries: FS_ROOTS.map((r) => ({
          name: path.basename(r),
          path: r,
          isDir: true,
          size: 0,
        })),
      })
    }
    dir = path.resolve(expandHome(requested))
    if (!isInsideRoot(dir)) return send(res, 403, { error: 'path outside read roots' })
    try {
      const parentDir = path.dirname(dir)
      parent = FS_ROOTS.includes(parentDir) ? null : parentDir
      atRoot = FS_ROOTS.includes(dir)
      const entries = fs
        .readdirSync(dir)
        .map((name) => {
          const abs = path.join(dir, name)
          let isDir = false
          let size = 0
          try {
            const st = fs.statSync(abs)
            isDir = st.isDirectory()
            size = st.size
          } catch {
            /* ignore */
          }
          return { name, path: abs, isDir, size }
        })
        .sort((a, b) => (a.isDir === b.isDir ? a.name.localeCompare(b.name) : a.isDir ? -1 : 1))
      return send(res, 200, { dir, parent, atRoot, entries })
    } catch (err) {
      return send(res, 400, { error: err.message })
    }
  }

  // ---- mcp servers (registry; tool execution still via agent-httpd) ----
  if (p === '/api/mcp' && method === 'GET') {
    const m = mcpState()
    // surface agent-httpd's own tool server groups as read-only entries
    return send(res, 200, { servers: m.servers })
  }
  if (p === '/api/mcp' && method === 'POST') {
    const body = await readBody(req)
    const m = mcpState()
    const srv = {
      id: body.id,
      transport: body.transport || 'stdio',
      command: body.command,
      args: body.args,
      url: body.url,
      approval: body.approval !== false,
      status: 'connected',
      toolCount: 0,
      tools: [],
    }
    const existing = m.servers.findIndex((s) => s.id === srv.id)
    if (existing >= 0) m.servers[existing] = srv
    else m.servers.push(srv)
    saveMcp(m)
    return send(res, 200, { server: srv })
  }
  const mcpMatch = p.match(/^\/api\/mcp\/([^/]+)$/)
  if (mcpMatch && method === 'DELETE') {
    const m = mcpState()
    m.servers = m.servers.filter((s) => s.id !== decodeURIComponent(mcpMatch[1]))
    saveMcp(m)
    return send(res, 200, { ok: true })
  }

  // ---- approval (no gated tools in the lume runtime; be explicit) ----
  if (p === '/api/approval' && method === 'POST') {
    const body = await readBody(req)
    const decision = String(body.decision || '')
    const callId = String(body.callId || '')
    if (decision !== 'approve' && decision !== 'reject') {
      return send(res, 400, { error: 'decision must be "approve" or "reject"' })
    }
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(callId)) {
      return send(res, 400, { error: 'invalid callId' })
    }
    // Resolve the gate opened by approval.js when /api/tools/call hit a gated
    // tool (shell / make / write-file / browser / publish ...). The agent's tool
    // HTTP request is still blocked waiting on that promise, so a decision here
    // really releases (or refuses) it. Unknown ids are recorded but not applied
    // (late clicks after the 60s timeout), never silently pretend.
    const applied = approval.resolve(callId, decision)
    console.log(`[sidecar] approval ${applied ? 'applied' : 'no active gate'}: ${callId} ${decision} pending=${approval.pendingCount()}`)
    return send(res, 200, applied
      ? { ok: true, applied: true, callId, decision }
      : { ok: true, applied: false, callId, decision,
        note: 'no pending gate for this callId (already decided or timed out); nothing was unblocked' })
  }

  // ---- jobs ----
  if (p === '/api/jobs' && method === 'GET') {
    const list = store.job
      .list()
      .sort((a, b) => (a.updatedAt < b.updatedAt ? 1 : -1))
    return send(res, 200, { jobs: list })
  }
  if (p === '/api/jobs' && method === 'POST') {
    const body = await readBody(req)
    const id = uid('j_')
    const now = new Date().toISOString()
    const rec = {
      id,
      name: body.name || body.prompt?.slice(0, 40) || 'job',
      prompt: body.prompt || '',
      taskId: body.taskId,
      model: body.model,
      includeTools: body.includeTools || [],
      excludeTools: body.excludeTools || [],
      workspace: body.workspace || WORKSPACE_DIR || '/app/.data/jobs/' + id,
      status: 'running',
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      events: [],
      eventCount: 0,
    }
    store.job.create(rec)
    startJobRun(id, body)
    return send(res, 200, { job: rec })
  }
  const jobMatch = p.match(/^\/api\/jobs\/([^/]+)(\/stream|\/cancel|\/resume|\/files)?$/)
  if (jobMatch) {
    const id = decodeURIComponent(jobMatch[1])
    const j = store.job.get(id)
    if (!j) return send(res, 404, { error: 'job not found' })
    const sub = jobMatch[2]
    if (!sub && method === 'GET') {
      return send(res, 200, { job: { ...j, events: store.job.events(id, 0) } })
    }
    if (!sub && method === 'DELETE') {
      store.job.remove(id)
      // Drop the in-flight run too, otherwise a deleted job keeps streaming
      // (and billing) in the background with nowhere to record its output.
      const upstream = activeRuns.get(id)
      if (upstream) {
        activeRuns.delete(id)
        try {
          upstream.destroy()
        } catch {
          /* already closed */
        }
      }
      return send(res, 200, { ok: true })
    }
    if (sub === '/cancel' && method === 'POST') {
      if (j.status === 'running') {
        store.job.update(id, {
          status: 'cancelled',
          finishedAt: new Date().toISOString(),
        })
        // Abort the upstream agent-httpd request; otherwise the stream keeps
        // running (and billing) until the model finishes, while its events are
        // silently dropped because the job is no longer 'running'.
        const upstream = activeRuns.get(id)
        if (upstream) {
          activeRuns.delete(id)
          try {
            upstream.destroy()
          } catch {
            /* already closed */
          }
        }
      }
      return send(res, 200, { ok: true })
    }
    if (sub === '/resume' && method === 'POST') {
      if (j.status === 'failed' || j.status === 'cancelled') {
        const body = await readBody(req)
        const now = new Date().toISOString()
        store.job.update(id, { status: 'running', startedAt: now, updatedAt: now })
        // Continue from the stored transcript instead of restarting blank.
        startJobRun(id, {
          prompt: j.prompt,
          taskId: j.taskId,
          history: j.answer ? [{ role: 'assistant', content: j.answer }] : [],
          instruction: body.instruction,
        })
      }
      return send(res, 200, { ok: true })
    }
    if (sub === '/files' && method === 'GET') {
      const files = []
      const ws = j.workspace
      try {
        const walk = (dir, rel) => {
          for (const name of fs.readdirSync(dir)) {
            const abs = path.join(dir, name)
            const r = rel ? rel + '/' + name : name
            const st = fs.statSync(abs)
            if (st.isDirectory()) walk(abs, r)
            else files.push({ path: r, size: st.size, mtime: st.mtime.toISOString() })
          }
        }
        if (fs.existsSync(ws)) walk(ws, '')
      } catch {
        /* ignore */
      }
      return send(res, 200, { files })
    }
    if (sub === '/stream' && method === 'GET') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      })
      let lastSeq = 0
      res.write(
        `event: snapshot\ndata: ${JSON.stringify({
          status: j.status,
          events: store.job.events(id, 0),
        })}\n\n`,
      )
      const timer = setInterval(() => {
        const cur = store.job.get(id)
        if (!cur) {
          clearInterval(timer)
          res.end()
          return
        }
        const fresh = store.job.events(id, lastSeq)
        for (const e of fresh) {
          lastSeq = e.seq
          res.write(`event: job\ndata: ${JSON.stringify(e)}\n\n`)
        }
        if (cur.status !== 'running') {
          clearInterval(timer)
          res.end()
        }
      }, 400)
      req.on('close', () => clearInterval(timer))
      return
    }
  }

  // ---- workspace scan (simplified: list top-level projects under WORKSPACE_DIR) ----
  if (p === '/api/workspace' && method === 'GET') {
    const projects = scanWorkspace()
    return send(res, 200, { generatedAt: new Date().toISOString(), projects })
  }
  if (p === '/api/workspace/status' && method === 'GET') {
    return send(res, 200, workspaceStatus())
  }
  if (p === '/api/workspace/rescan' && method === 'POST') {
    const projects = scanWorkspace()
    store.write('workspace', { generatedAt: new Date().toISOString(), projects })
    return send(res, 200, { started: true })
  }
  if (p === '/api/workspace/stop' && method === 'POST') {
    return send(res, 200, { stopped: true })
  }

  // ---- desktop-login: drive the shared browser-desk (Xvfb + x11vnc + Chrome) ----
  // The desk is one long-lived browser shared by every task (WeChat drafts,
  // Xianyu, 思否 …), so the desktop tab shows whatever was left on screen until
  // we explicitly open the page this flow needs.
  if (p === '/api/desktop-login/sites' && method === 'GET') {
    const hub = await desk.deskSites()
    return send(res, 200, {
      ok: true,
      sites: desk.deskSiteNames(hub),
      sfLoginEnabled: process.env.SF_LOGIN_ENABLED === '1',
      sfLoginLabel: process.env.SF_LOGIN_BUTTON_LABEL || '桌面登录',
      sfLoginUrl: process.env.SF_LOGIN_URL || '',
      deskReachable: await desk.probeDesk(),
      hubError: hub.error || '',
    })
  }
  if (p === '/api/desktop-login' && method === 'GET') {
    const target = desk.normalizeLoginUrl(q.get('url'))
    if (!target) {
      return send(res, 400, {
        ok: false,
        sites: [],
        message: '无效的登录网址（只接受 http/https）。',
        sfLoginEnabled: process.env.SF_LOGIN_ENABLED === '1',
      })
    }
    try {
      await desk.openInDesk(target)
    } catch (e) {
      return send(res, 200, {
        ok: false,
        sites: [],
        message: e.message || '无法在桌面打开该页面。',
        sfLoginEnabled: process.env.SF_LOGIN_ENABLED === '1',
      })
    }
    const hub = await desk.deskSites()
    return send(res, 200, {
      ok: true,
      sites: desk.deskSiteNames(hub),
      message: `已在桌面打开 ${target}；请在画面里完成登录，登录态由后续任务复用。`,
      sfLoginEnabled: process.env.SF_LOGIN_ENABLED === '1',
    })
  }

  // ---- file preview (text) + raw ----
  if (p === '/api/file' && method === 'GET') {
    const abs = guardedFilePath(res, q.get('path'))
    if (!abs) return
    try {
      const st = fs.statSync(abs)
      const content = fs.readFileSync(abs, 'utf8')
      return send(res, 200, { content, size: st.size })
    } catch (err) {
      return send(res, 400, { error: err.message })
    }
  }
  if (p === '/api/raw' && method === 'GET') {
    const abs = guardedFilePath(res, q.get('path'))
    if (!abs) return
    try {
      const st = fs.statSync(abs)
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': st.size,
        'Content-Disposition': `inline; filename="${path.basename(abs)}"`,
      })
      fs.createReadStream(abs).pipe(res)
    } catch (err) {
      send(res, 400, { error: err.message })
    }
    return
  }

  // ---- tool layer status ----
  // managed 由 probeManaged() 实测得出（launcher / compose / detached）。不要再写死
  // 'compose'：现在实际监管它的是宿主 launcher，写死会让前端显示错误的启停方式。
  if (p === '/api/tool-layer' && method === 'GET') {
    const managed = await probeManaged()
    return send(res, 200, { running: true, managed, pid: process.pid })
  }

  // ---- health ----
  if (p === '/health' && method === 'GET') {
    return send(res, 200, { ok: true, service: 'resolve-lume-sidecar' })
  }

  send(res, 404, { error: `no route for ${method} ${p}` })
}

// ---------- workspace scanning ----------
let _wsStatus = { status: 'idle' }
function workspaceStatus() {
  return _wsStatus
}
function scanWorkspace() {
  if (!WORKSPACE_DIR || !fs.existsSync(WORKSPACE_DIR)) return []
  try {
    return fs
      .readdirSync(WORKSPACE_DIR)
      .map((name) => {
        const abs = path.join(WORKSPACE_DIR, name)
        let fileCount = 0
        let languages = []
        try {
          const st = fs.statSync(abs)
          if (st.isDirectory()) {
            const entries = fs.readdirSync(abs)
            fileCount = entries.length
            languages = [...new Set(entries.map((e) => path.extname(e).replace('.', '')).filter(Boolean))]
          }
        } catch {
          /* ignore */
        }
        return {
          key: name,
          repo: name,
          github: '',
          article: {},
          sourceDir: abs,
          desc: '',
          highlights: '',
          status: 'idle',
          lspStatus: 'unknown',
          cached: false,
          mixed: false,
          languages,
          symbolCount: 0,
          diagCount: 0,
          fileCount,
          note: '',
          units: [],
        }
      })
      .filter((p) => p.fileCount > 0)
  } catch {
    return []
  }
}

// kick off an initial workspace scan so /api/workspace has data
if (WORKSPACE_DIR) {
  try {
    store.write('workspace', { generatedAt: new Date().toISOString(), projects: scanWorkspace() })
  } catch {
    /* ignore */
  }
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((err) => {
    if (res.headersSent) {
      try {
        res.end()
      } catch {
        /* client already gone */
      }
      return
    }
    send(res, err.statusCode || 500, { error: err.message })
  })
})
// Four tool lists must agree (schema / DEFAULT_ALLOW / generated bridge /
// real implementations). Silently drifting one of them is exactly what made
// the agent claim "article-write is not mounted", so refuse to start instead.
// ALLOW_TOOL_DRIFT=1 is an explicit escape hatch for local generator work.
try {
  const drift = require('./consistency').checkToolChain({ implemented: builtin.BUILTIN_NAMES })
  if (!drift.ok) {
    console.error('[sidecar] FATAL: 工具链漂移，拒绝启动:\n  ' + drift.problems.join('\n  '))
    console.error('[sidecar] 修法: make tools-lume；临时绕过: ALLOW_TOOL_DRIFT=1（不推荐）')
    if (process.env.ALLOW_TOOL_DRIFT !== '1') process.exit(1)
  } else {
    const s = drift.stats
    console.log(`[sidecar] tool chain consistent: schema=${s.schema} allow=${s.allow} bridge=${s.bridge} implemented=${s.implemented}`)
  }
} catch (err) {
  console.error(`[sidecar] FATAL: 工具链一致性校验失败: ${err.message}`)
  if (process.env.ALLOW_TOOL_DRIFT !== '1') process.exit(1)
}
seedMcpRegistry()
// Wrapper processes are detached, so they outlive a sidecar restart. Settle
// them from result.json or re-attach the monitor before we start serving.
try {
  const rec = toolJobs.recoverRunning()
  console.log(`[sidecar] toolJob recovery: scanned=${rec.scanned} resumed=${rec.resumed.length} finalized=${rec.finalized.length} failed=${rec.failed.length}`)
} catch (err) {
  console.error(`[sidecar] toolJob recovery failed: ${err.message}`)
}
server.listen(PORT, HOST, () => {
  console.log(`[sidecar] listening on ${HOST}:${PORT}  agent=${AGENT_URL}  souls=${SOULS_DIR}`)
})

// Process-level guards. A rejected promise used to disappear silently, and a
// stray exception could leave SSE clients / detached child processes behind.
// A clean exit(1) lets the host launcher apply its respawn budget.
process.on('unhandledRejection', (err) => {
  console.error('[sidecar] unhandledRejection:', err && err.stack ? err.stack : err)
})
process.on('uncaughtException', (err) => {
  console.error('[sidecar] uncaughtException:', err && err.stack ? err.stack : err)
  process.exit(1)
})
function shutdown() {
  console.log('[sidecar] received SIGTERM/SIGINT, closing')
  server.close(() => process.exit(0))
  // Long SSE streams can keep server.close() pending; never hang the launcher.
  setTimeout(() => process.exit(0), 3000).unref()
}
process.on('SIGTERM', shutdown)
process.on('SIGINT', shutdown)

// After startup, backfill each seeded MCP server's toolCount/tools from the live
// agent-httpd /api/tools response so the UI shows real counts instead of "0 tools".
// agent-httpd may still be warming up, so retry until it answers.
let mcpRefreshDone = false
let mcpRefreshAttempts = 0
function refreshMcpToolCounts() {
  if (mcpRefreshDone) return
  // Hit our own /api/tools proxy (which rewrites the path for agent-httpd) rather
  // than calling agent-httpd directly — the raw /api/tools path 404s on backend.
  // This is a loopback call to OUR OWN authenticated API, so it must carry the
  // same token as every other /api request. Forgetting it returned 401 with an
  // empty `tools` array and made the MCP toolCount backfill retry 30 times.
  const req = http.request(
    { method: 'GET', hostname: '127.0.0.1', port: PORT, path: '/api/tools', timeout: 5000,
      headers: { 'X-Sidecar-Token': SIDECAR_TOKEN } },
    (resp) => {
      let body = ''
      resp.on('data', (c) => (body += c))
      resp.on('end', () => {
        try {
          const data = JSON.parse(body)
          const tools = data.tools || []
          const byServer = {}
          for (const t of tools) {
            const srv = t.server || 'unknown'
            ;(byServer[srv] = byServer[srv] || []).push(t.name)
          }
          // Re-read the store fresh and only patch stdio servers, so we never
          // clobber the concurrent HTTP-bridge refresh that may have saved first.
          const m = mcpState()
          let changed = false
          for (const s of m.servers) {
            if (s.transport !== 'stdio') continue
            if (byServer[s.id] && byServer[s.id].length) {
              s.toolCount = byServer[s.id].length
              s.tools = byServer[s.id].map((n) => n.replace(/^[^_]*__/, ''))
              changed = true
            }
          }
          if (changed) {
            saveMcp(m)
            mcpRefreshDone = true
            console.log(`[sidecar] backfilled tool counts for ${m.servers.length} MCP server(s)`)
          }
        } catch {
          /* ignore malformed response */
        }
      })
    }
  )
  req.on('error', () => {})
  req.on('timeout', () => req.destroy())
  req.end()
}
function scheduleMcpRefresh() {
  if (mcpRefreshDone) return
  refreshMcpToolCounts()
  if (!mcpRefreshDone && mcpRefreshAttempts++ < 30) setTimeout(scheduleMcpRefresh, 3000)
}
scheduleMcpRefresh()
// HTTP MCP bridges (mcp-fs/mcp-memory/mcp-think) are probed independently of the
// stdio backfill above, since agent-httpd can't host them and they live on a
// separate compose network created by the gateway repo.
refreshHttpMcpServers()
