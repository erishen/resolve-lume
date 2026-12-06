import type {
  ChatEvent,
  JobEvent,
  JobFile,
  JobMeta,
  JobRecord,
  JobStatus,
  ModelInfo,
  ModelsResponse,
  SessionMeta,
  SessionRecord,
  TaskInfo,
  ToolJobView,
  ToolSchema,
  ToolScopeInfo,
} from './types'

/** A skill exposed by the runtime. */
export interface SkillInfo {
  name: string
  /** Business-facing Chinese card title from the task registry. */
  title?: string
  description: string
}

/** Business tasks + horizontal capability tiers for the UI mode picker. */
export interface TaskCatalog {
  tasks: TaskInfo[]
  scopes: ToolScopeInfo[]
}

/** List the professional task modes + capability tiers available in the UI picker. */
export async function fetchTasks(): Promise<TaskCatalog> {
  const res = await fetch('/api/tasks')
  if (!res.ok) throw new Error(`tasks request failed: ${res.status}`)
  return (await res.json()) as TaskCatalog
}

/** Match a user message against the task registry (returns the hit id/name). */
export async function matchTask(
  message: string,
  signal?: AbortSignal,
): Promise<{ id: string | null; name: string | null }> {
  // Best-effort pre-flight. Without a timeout, a hung gateway wedges the
  // composer BEFORE the chat stream even starts: `busy` is only cleared in
  // useChat's finally, which never runs while this await is pending.
  const timeout = AbortSignal.timeout(5000)
  const res = await fetch('/api/tasks/match', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!res.ok) throw new Error(`tasks/match failed: ${res.status}`)
  return (await res.json()) as { id: string | null; name: string | null }
}

// ---- background jobs (detached long-running runs) ----

export interface CreateJobInput {
  prompt: string
  name?: string
  taskId?: string
  model?: string
  /** Tool whitelist prefixes (e.g. ['article-write','read-file']); empty = all. */
  includeTools?: string[]
  /** Tool blacklist prefixes. */
  excludeTools?: string[]
}

/** Kick off a detached long-running job. Returns the created job immediately. */
export async function createJob(input: CreateJobInput): Promise<JobRecord> {
  const res = await fetch('/api/jobs', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  if (!res.ok) throw new Error(`create job failed: ${res.status}`)
  return (await res.json()).job as JobRecord
}

/** List all jobs (newest updated first). */
export async function fetchJobs(): Promise<JobMeta[]> {
  const res = await fetch('/api/jobs')
  if (!res.ok) throw new Error(`jobs request failed: ${res.status}`)
  return ((await res.json()) as { jobs: JobMeta[] }).jobs ?? []
}

/** Fetch a single job's full record (incl. its event log). */
export async function fetchJob(id: string): Promise<JobRecord | null> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`job request failed: ${res.status}`)
  return ((await res.json()) as { job: JobRecord }).job
}

/** Cancel a running job. Resolves false when the job isn't running. */
export async function cancelJob(id: string): Promise<boolean> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}/cancel`, { method: 'POST' })
  return res.ok
}

/** Resume an interrupted/failed job from its transcript (optional instruction). */
export async function resumeJob(id: string, instruction?: string): Promise<boolean> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}/resume`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instruction }),
  })
  return res.ok
}

/** List a job's workspace artifacts (relative paths + size + mtime). */
export async function fetchJobFiles(id: string): Promise<JobFile[]> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}/files`)
  if (!res.ok) throw new Error(`job files failed: ${res.status}`)
  return ((await res.json()) as { files: JobFile[] }).files ?? []
}

/** Delete a job record from the store. */
export async function deleteJob(id: string): Promise<boolean> {
  const res = await fetch(`/api/jobs/${encodeURIComponent(id)}`, { method: 'DELETE' })
  return res.ok
}

// ---- async tool jobs (pse-task-start / pse-task-status) ----

/** Read a detached tool job's current state (paths only exist when succeeded). */
export async function fetchToolJob(id: string): Promise<ToolJobView | null> {
  const res = await fetch(`/api/tool-jobs/${encodeURIComponent(id)}`)
  if (res.status === 404) return null
  if (!res.ok) throw new Error(`tool job request failed: ${res.status}`)
  const data = (await res.json()) as { job?: ToolJobView }
  return data.job ?? null
}

/** Cancel a detached tool job (SIGTERM to its process group). */
export async function cancelToolJob(id: string): Promise<boolean> {
  const res = await fetch(`/api/tool-jobs/${encodeURIComponent(id)}/cancel`, {
    method: 'POST',
  })
  return res.ok
}

/** Connection-state callback for the job stream's reconnect loop. */
export type JobStreamStatus = 'connected' | 'reconnecting'

export interface JobStreamOptions {
  /** Called when the SSE connection is established or being re-established. */
  onStatus?: (state: JobStreamStatus, attempt: number) => void
}

/**
 * Stream a job's events. First a `snapshot` (status + all stored events), then
 * live `job` events while the job runs. Returns an AbortController so the caller
 * can stop re-attaching when the view closes.
 *
 * The stream is a GET over an append-only, seq-numbered event log, so it is
 * safe to re-attach: every reconnect starts with a fresh snapshot and the
 * caller de-duplicates live events by `seq` (see useJobs). Previously a dropped
 * connection was swallowed by an empty catch and the detail view silently
 * froze at its last event. Chat streams are POST + non-idempotent and are
 * deliberately NOT auto-retried — re-sending would re-run the whole agent.
 */
export function streamJob(
  id: string,
  onEvent: (ev: { type: 'snapshot'; status: JobStatus; events: JobEvent[] } | JobEvent) => void,
  opts: JobStreamOptions = {},
): AbortController {
  const ac = new AbortController()
  const url = `/api/jobs/${encodeURIComponent(id)}/stream`
  let attempt = 0
  let finished = false

  void (async () => {
    while (!ac.signal.aborted && !finished) {
      try {
        const res = await fetch(url, { signal: ac.signal })
        if (!res.ok || !res.body) throw new Error(`job stream failed: ${res.status}`)
        attempt = 0
        opts.onStatus?.('connected', 0)
        await readFrames(res, (frame) => {
          const eventLine = frame.split('\n').find((l) => l.startsWith('event: '))
          const dataLine = frame.split('\n').find((l) => l.startsWith('data: '))
          if (!dataLine) return
          let data: Record<string, unknown>
          try {
            data = JSON.parse(dataLine.slice(6)) as Record<string, unknown>
          } catch {
            return
          }
          if (eventLine?.startsWith('event: snapshot')) {
            const status = data.status as JobStatus
            onEvent({
              type: 'snapshot',
              status,
              events: (data.events as JobEvent[]) ?? [],
            })
            // Terminal snapshot: no point in re-attaching to a finished job.
            if (status && status !== 'running' && status !== 'queued') finished = true
          } else {
            const ev = data as unknown as JobEvent
            onEvent(ev)
            if (ev.type === 'done') finished = true
          }
        })
      } catch (err) {
        if (ac.signal.aborted) return
        // Network blip / proxy restart — fall through to the backoff below.
        if ((err as Error)?.name === 'AbortError') return
      }
      if (ac.signal.aborted || finished) return
      attempt += 1
      // 500ms, 1s, 2s, 4s, 8s, 8s, ... — cap so a dead backend doesn't spin.
      const delay = Math.min(500 * 2 ** (attempt - 1), 8000)
      opts.onStatus?.('reconnecting', attempt)
      await interruptibleSleep(delay, ac.signal)
    }
  })()
  return ac
}

/** Fetch the available skills (name + description). */
export async function fetchSkills(): Promise<SkillInfo[]> {
  const res = await fetch('/api/skills')
  if (!res.ok) return []
  const data = (await res.json()) as { skills: SkillInfo[] }
  return data.skills ?? []
}

/** PSE role info. */
export interface PseRoleInfo {
  name: string
  description: string
}

/** PSE status: whether three-role mode is enabled and the role list. */
export interface PseStatus {
  enabled: boolean
  roles: PseRoleInfo[]
}

/** Fetch current PSE status. */
export async function fetchPseStatus(): Promise<PseStatus> {
  const res = await fetch('/api/pse')
  if (!res.ok) return { enabled: false, roles: [] }
  return (await res.json()) as PseStatus
}

/** Toggle PSE mode on/off. */
export async function setPseEnabled(enabled: boolean): Promise<boolean> {
  const res = await fetch('/api/pse', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
  })
  if (!res.ok) return false
  const data = (await res.json()) as { enabled: boolean }
  return data.enabled ?? enabled
}

// ---- Filesystem browser (sandboxed to the backend's read roots) ----

export interface FsEntry {
  name: string
  /** Absolute server-side path. */
  path: string
  isDir: boolean
  size: number
}

export interface FsListing {
  /** Current directory (empty string = the root chooser view). */
  dir: string
  /** Parent directory to navigate up to, or null when already at a root. */
  parent: string | null
  /** True when `dir` is exactly a configured read root (can't go above it). */
  atRoot?: boolean
  entries: FsEntry[]
}

/** List a directory, or the configured read roots when `dir` is omitted. */
export async function fetchFs(dir?: string): Promise<FsListing> {
  const qs = dir ? `?path=${encodeURIComponent(dir)}` : ''
  const res = await fetch(`/api/fs${qs}`)
  if (!res.ok) {
    const data = (await res.json().catch(() => null)) as { error?: string } | null
    throw new Error(data?.error ?? `failed to list directory (${res.status})`)
  }
  return (await res.json()) as FsListing
}

// ---- MCP server management ----

export interface McpServerInfo {
  id: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  approval: boolean
  status: 'connected' | 'error'
  toolCount: number
  tools?: string[]
  error?: string
}

export async function fetchMcpServers(): Promise<McpServerInfo[]> {
  const res = await fetch('/api/mcp')
  if (!res.ok) return []
  const data = (await res.json()) as { servers: McpServerInfo[] }
  return data.servers ?? []
}

export async function addMcpServer(cfg: {
  id: string
  transport: 'stdio' | 'http'
  command?: string
  args?: string[]
  url?: string
  approval?: boolean
}): Promise<McpServerInfo | null> {
  const res = await fetch('/api/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(cfg),
  })
  if (!res.ok) return null
  const data = (await res.json()) as { server: McpServerInfo }
  return data.server
}

export async function removeMcpServer(id: string): Promise<boolean> {
  const res = await fetch(`/api/mcp/${encodeURIComponent(id)}`, { method: 'DELETE' })
  return res.ok
}

/** Resolve a pending tool approval. */
export async function approveCall(
  callId: string,
  decision: 'approve' | 'reject',
): Promise<boolean> {
  const res = await fetch('/api/approval', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ callId, decision }),
  })
  return res.ok
}

// ---- session persistence ----

export async function fetchSessions(): Promise<SessionMeta[]> {
  const res = await fetch('/api/sessions')
  if (!res.ok) throw new Error(`failed to load sessions: ${res.status}`)
  const data = (await res.json()) as { sessions: SessionMeta[] }
  return data.sessions ?? []
}

export async function saveSession(
  id: string,
  title: string,
  messages: { role: string; content: string }[],
  taskMode?: string,
): Promise<SessionRecord> {
  const res = await fetch('/api/sessions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id, title, messages, taskMode }),
  })
  if (!res.ok) throw new Error(`failed to save session: ${res.status}`)
  const data = (await res.json()) as { session: SessionRecord }
  return data.session
}

export async function loadSession(id: string): Promise<SessionRecord | null> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`)
  if (!res.ok) return null
  const data = (await res.json()) as { session: SessionRecord }
  return data.session
}

export async function deleteSession(id: string): Promise<boolean> {
  const res = await fetch(`/api/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' })
  return res.ok
}

/** Delete every stored session (the sidebar's "clear all" action). */
export async function clearAllSessions(): Promise<boolean> {
  const res = await fetch('/api/sessions', { method: 'DELETE' })
  return res.ok
}

/** Fetch the available tools from the runtime. */
export async function fetchTools(): Promise<ToolSchema[]> {
  const res = await fetch('/api/tools')
  if (!res.ok) throw new Error(`failed to load tools: ${res.status}`)
  const data = (await res.json()) as { tools: ToolSchema[] }
  return data.tools ?? []
}

/**
 * Directly run a single tool by name (used by UI retry affordances), consuming
 * the same SSE stream as `/api/chat` (tool-call / approval-request / progress /
 * result / done), so the chat hook can reuse its event handling unchanged.
 */
export async function streamToolRun(
  name: string,
  args: Record<string, unknown>,
  onEvent: (ev: ChatEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const res = await fetch('/api/tool/run', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, arguments: args }),
    signal,
  })
  if (!res.ok || !res.body) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(data.error ?? `tool run failed: ${res.status}`)
  }

  let terminal = false
  try {
    await readFrames(
      res,
      (frame) => {
        const parsed = parseFrame(frame)
        if (!parsed) return
        if (parsed.type === 'done' || parsed.type === 'error') terminal = true
        onEvent(parsed)
      },
      { shouldStop: () => terminal, idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS },
    )
  } catch (err) {
    if ((err as Error)?.name === 'AbortError' || signal?.aborted) return
    throw err
  }
  // POST runs are non-idempotent: never auto-resend. But a stream that just
  // stops without done/error is a broken proxy, not a completed tool call.
  if (!terminal && !signal?.aborted) throw new Error(INCOMPLETE_STREAM_MESSAGE)
}

/** Fetch the available models and the backend's default model. */
export async function fetchModels(): Promise<{ models: ModelInfo[]; defaultModel?: string }> {
  const res = await fetch('/api/models')
  if (!res.ok) throw new Error(`failed to load models: ${res.status}`)
  const data = (await res.json()) as ModelsResponse
  return { models: data.models ?? [], defaultModel: data.defaultModel }
}

/**
 * Stream a chat run as Server-Sent Events.
 *
 * `onEvent` is called for every agent event. The promise settles as soon as a
 * terminal `done`/`error` frame arrives (or the server closes the stream, or
 * the idle watchdog fires) — NOT only on HTTP EOF. Pass an `AbortSignal` (from
 * an `AbortController`) to support a "Stop" button — aborting ends the stream
 * without throwing.
 */
export async function streamChat(
  messages: { role: string; content: string }[],
  model: string | undefined,
  onEvent: (ev: ChatEvent) => void,
  signal?: AbortSignal,
  sessionId?: string,
  systemPrompt?: string,
  taskId?: string,
): Promise<void> {
  const res = await fetch('/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ messages, model, sessionId, systemPrompt, taskId }),
    signal,
  })
  if (!res.ok || !res.body) {
    throw new Error(`chat request failed: ${res.status}`)
  }

  let terminal = false
  try {
    await readFrames(
      res,
      (frame) => {
        const parsed = parseFrame(frame)
        if (!parsed) return
        if (parsed.type === 'done' || parsed.type === 'error') terminal = true
        onEvent(parsed)
      },
      { shouldStop: () => terminal, idleTimeoutMs: STREAM_IDLE_TIMEOUT_MS },
    )
  } catch (err) {
    // Aborting is an expected stop path, not an error — swallow it so the UI
    // just stops receiving events instead of showing a red error.
    if ((err as Error)?.name === 'AbortError' || signal?.aborted) return
    throw err
  }
  // A normal run always ends with `done` (or `error` on upstream failure).
  // Without one the connection died mid-answer; surface it instead of leaving
  // a silently truncated bubble. Do NOT retry: a second POST re-runs the agent.
  if (!terminal && !signal?.aborted) throw new Error(INCOMPLETE_STREAM_MESSAGE)
}

/** Fetch the current cumulative token/cost usage snapshot. */
export async function fetchUsage(): Promise<{
  totalPromptTokens: number
  totalCompletionTokens: number
  totalTokens: number
  totalCost: number
  requests: number
} | null> {
  const res = await fetch('/api/usage')
  if (!res.ok) return null
  const data = (await res.json()) as { usage: unknown }
  return (data.usage as never) ?? null
}

// ---- workspace analysis (projects under the workspace) ----

export interface WorkspaceProject {
  key: string
  repo: string
  github: string
  article: { zh?: { link: string; title?: string }; en?: { link: string; title?: string } }
  sourceDir: string
  desc: string
  highlights: string
  status: string
  lspStatus: string
  cached: boolean
  mixed: boolean
  languages: string[]
  symbolCount: number
  diagCount: number
  fileCount: number
  note: string
  units: {
    lang: string
    dir: string
    lspStatus: string
    symbolCount: number
    diagCount: number
    fileCount: number
    error: string
  }[]
}

export interface WorkspaceData {
  generatedAt: string | null
  projects: WorkspaceProject[]
}

export interface WorkspaceStatus {
  status: 'idle' | 'running' | 'done' | 'terminated' | 'error'
  startedAt?: string
  finishedAt?: string
  total?: number
  current?: number
  currentKey?: string
  processed?: string[]
  skipped?: number
  note?: string
  pid?: number
}

/** List the analyzed projects (or an empty list before the first scan). */
export async function fetchWorkspace(): Promise<WorkspaceData> {
  const res = await fetch('/api/workspace')
  if (!res.ok) return { generatedAt: null, projects: [] }
  const raw = (await res.json()) as unknown as
    | WorkspaceData
    | WorkspaceProject[]
    | { generatedAt?: string | null; projects?: WorkspaceProject[] }
  // Normalize whatever the backend returns into the expected shape so a
  // mismatched payload can never crash the view.
  if (Array.isArray(raw)) return { generatedAt: null, projects: raw }
  if (raw && Array.isArray(raw.projects)) {
    return { generatedAt: raw.generatedAt ?? null, projects: raw.projects }
  }
  return { generatedAt: null, projects: [] }
}

/** Poll scan progress. `idle` means no scan has ever run / is in progress. */
export async function fetchWorkspaceStatus(): Promise<WorkspaceStatus> {
  const res = await fetch('/api/workspace/status')
  if (!res.ok) return { status: 'idle' }
  return (await res.json()) as WorkspaceStatus
}

/** Tool-layer status: what the UI should show as "tool layer". */
export interface ToolLayerStatus {
  /** Whether the tool layer (sidecar) answers at all. */
  running: boolean
  /** Who supervises this process: 'launcher' (host mode) | 'compose' | 'detached'. */
  managed?: string
  /** pid of the sidecar process, as reported by the sidecar itself. */
  pid?: number
  /** Which tools the sidecar currently exposes to the agent. */
  tools: ToolSchema[]
  /** Human-readable status, e.g. "Running" / "Stopped" / "unknown". */
  status: string
  /** ISO timestamp of the last status refresh. */
  updatedAt: string
}

/** Query the tool layer status. `managed` tells who supervises it (launcher/compose/detached). */
export async function fetchToolLayerStatus(): Promise<ToolLayerStatus | null> {
  try {
    const res = await fetch('/api/tool-layer')
    if (!res.ok) return null
    return (await res.json()) as ToolLayerStatus
  } catch {
    return null
  }
}

export async function rescanWorkspace(
  force = false,
): Promise<{ started: boolean; pid?: number } | { error: string }> {
  const res = await fetch(`/api/workspace/rescan${force ? '?force=1' : ''}`, { method: 'POST' })
  if (res.ok) return (await res.json()) as { started: boolean; pid?: number }
  const data = (await res.json().catch(() => null)) as { error?: string } | null
  return { error: data?.error ?? `rescan failed (${res.status})` }
}

/** Interrupt a running background scan. Forwards SIGTERM to the scan process;
 *  partial results already on disk are preserved. Returns `{ stopped }`. */
export async function stopWorkspace(): Promise<{ stopped: boolean } | { error: string }> {
  const res = await fetch('/api/workspace/stop', { method: 'POST' })
  if (res.ok) return (await res.json()) as { stopped: boolean }
  const data = (await res.json().catch(() => null)) as { error?: string } | null
  return { error: data?.error ?? `stop failed (${res.status})` }
}

/** Shown when an SSE connection ends without `done`/`error`. */
export const INCOMPLETE_STREAM_MESSAGE =
  '连接中断：未收到完成事件，结果可能不完整（已保留已收到的内容）'

/**
 * POST chat/tool streams are one-shot: a `done`/`error` frame means the run is
 * over. HTTP EOF is NOT a reliable end-of-run signal — a proxy can hold the
 * socket open (keep-alive), or a sidecar restart can leave the response
 * dangling. `useChat` clears `busy` only in `send`'s finally, so waiting for
 * EOF used to leave the answer fully rendered while the composer stayed stuck
 * at "Agent is thinking…". Chat/tool-run therefore treat a terminal frame as
 * EOF (`shouldStop`) and carry a silent-stream watchdog as a second net.
 */
export const STREAM_IDLE_TIMEOUT_MS = 5 * 60 * 1000
export const STREAM_STALLED_MESSAGE =
  '连接长时间无响应，已停止等待；已收到的内容已保留，可重新提问'

export interface ReadFramesOptions {
  /** Return true once a terminal SSE event arrived: stop reading at once. */
  shouldStop?: () => boolean
  /** Cancel a silent stream after this many ms; 0/undefined disables it. */
  idleTimeoutMs?: number
}

/**
 * Read an SSE response body frame-by-frame, flushing a trailing partial frame
 * when the stream closes. Shared by chat / tool-run / job streams so the
 * buffering rules (blank-line delimiter, UTF-8 streaming, tail flush) live in
 * exactly one place.
 */
export async function readFrames(
  res: Response,
  onFrame: (frame: string) => void,
  options: ReadFramesOptions = {},
): Promise<void> {
  const reader = res.body!.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let stalled = false
  let idleTimer: ReturnType<typeof setTimeout> | undefined

  const armIdle = () => {
    if (!options.idleTimeoutMs) return
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = setTimeout(() => {
      stalled = true
      // Resolves a pending read() with done:true so the loop can exit instead
      // of waiting forever on a connection that stopped producing frames.
      void reader.cancel().catch(() => {})
    }, options.idleTimeoutMs)
  }
  const stopNow = () => reader.cancel().catch(() => {})

  try {
    armIdle()
    let eof = false
    while (!eof) {
      const { done, value } = await reader.read()
      if (done) eof = true
      else {
        armIdle()
        buffer += decoder.decode(value, { stream: true })
      }
      let sep: number
      while ((sep = buffer.indexOf('\n\n')) !== -1) {
        const frame = buffer.slice(0, sep)
        buffer = buffer.slice(sep + 2)
        onFrame(frame)
        if (options.shouldStop?.()) {
          await stopNow()
          return
        }
      }
      if (eof) {
        const tail = buffer.trim()
        if (tail) {
          onFrame(tail)
          if (options.shouldStop?.()) {
            await stopNow()
            return
          }
        }
      }
    }
    if (stalled) throw new Error(STREAM_STALLED_MESSAGE)
  } catch (err) {
    // Release the underlying socket on abort / network failure; otherwise the
    // browser keeps a dangling fetch connection until the server notices.
    await reader.cancel().catch(() => {})
    throw err
  } finally {
    if (idleTimer) clearTimeout(idleTimer)
    try {
      reader.releaseLock()
    } catch {
      /* already released */
    }
  }
}

/** A reconnect backoff wait that resolves immediately when aborted. */
function interruptibleSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function parseFrame(frame: string): ChatEvent | null {
  let type = ''
  const dataLines: string[] = []
  for (const line of frame.split('\n')) {
    if (line.startsWith('event:')) {
      type = line.slice(6).trim()
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim())
    }
  }
  if (dataLines.length === 0) return null
  const payload = dataLines.join('\n')
  try {
    const data = JSON.parse(payload) as Record<string, unknown>
    // The event name travels on the SSE `event:` line, not inside the JSON;
    // merge it in so downstream `switch (ev.type)` works.
    return { ...data, type } as ChatEvent
  } catch {
    return { type: 'error', message: `malformed frame: ${payload}` }
  }
}

/** Fetch a file's content for preview (sandboxed to read roots). */
export async function fetchFile(path: string): Promise<{ content: string; size: number }> {
  const res = await fetch(`/api/file?path=${encodeURIComponent(path)}`)
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string }
    throw new Error(data.error ?? `HTTP ${res.status}`)
  }
  return (await res.json()) as { content: string; size: number }
}

// ---- desktop VNC: headed login ----

export interface DesktopLoginResult {
  ok: boolean
  sites: string[]
  message?: string
  updatedAt?: string
  /** True when the session state was also exported to a storageState file. */
  stateExported?: boolean
  /** True when the dedicated desktop-login feature is enabled (SF_LOGIN_ENABLED=1). */
  sfLoginEnabled?: boolean
  /** Button label for the dedicated desktop login (SF_LOGIN_BUTTON_LABEL). */
  sfLoginLabel?: string
  /** Target URL the dedicated desktop login opens (SF_LOGIN_URL). */
  sfLoginUrl?: string
}

/** Open a headed Chrome on the container's virtual display and wait `waitMs`
 *  for the user to finish an interactive login. The UI shows the live desktop
 *  via noVNC while this long-polls. */
export async function startDesktopLogin(
  url: string,
  waitMs: number,
  opts?: { exportSfState?: boolean },
): Promise<DesktopLoginResult> {
  const qs = new URLSearchParams({ url, wait_ms: String(waitMs) })
  if (opts?.exportSfState) qs.set('export_sf_state', '1')
  const res = await fetch(`/api/desktop-login?${qs.toString()}`)
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as DesktopLoginResult
    return { ok: false, sites: [], message: data.message ?? `登录启动失败 (${res.status})` }
  }
  return (await res.json()) as DesktopLoginResult
}

/** Read the cached login-state summary (domains with saved cookies). */
export async function fetchDesktopLogins(): Promise<DesktopLoginResult> {
  const res = await fetch('/api/desktop-login/sites')
  if (!res.ok) return { ok: true, sites: [] }
  return (await res.json()) as DesktopLoginResult
}
