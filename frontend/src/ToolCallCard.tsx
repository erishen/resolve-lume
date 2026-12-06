import { useEffect, useState, type ReactNode } from 'react'
import { fetchToolJob } from './api'
import {
  TOOL_JOB_START_NAME,
  isTerminalToolJob,
  parseToolJobId,
  toolJobBadge,
  toolJobPathLines,
  toolJobPaths,
  toolJobStatusText,
} from './toolJobCard'
import { extractMarkdownPaths } from './preview'
import type { ToolJobView } from './types'

interface ToolCallCardProps {
  name: string
  args: string | Record<string, unknown>
  result?: string
  ok?: boolean
  /** True if the tool is flagged as needing human approval. */
  gated?: boolean
  /** True while the backend is waiting for a human decision. */
  awaitingApproval?: boolean
  /** True when approval was skipped because it was already approved this run. */
  approvalSkipped?: boolean
  /** The human's decision, once made. */
  decision?: 'approve' | 'reject'
  /** Execution time in milliseconds. */
  durationMs?: number
  /** Streaming progress log for long-running tools. */
  progress?: string
  onDecide?: (decision: 'approve' | 'reject') => void
  onPreview?: (path: string) => void
  /** Direct re-run affordances (tool may ask the user to retry with different args). */
  onRetryTool?: (name: string, args: Record<string, unknown>) => void
  /** Disable the retry buttons while a run/retry is in flight. */
  retryDisabled?: boolean
}

// Sentinel emitted by pse-review when the free default gateway produces an
// unusable report (empty/truncated) — the UI renders a retry choice. The
// sentinel string itself is owned by the resolve-skills submodule.
// Failure returns begin with `error: PSE_RETRY_CHOICE` on their own line. Anchor
// to a line start (allowing the error: prefix) so the marker in SKILL.md's prose
// ("...返回 `PSE_RETRY_CHOICE`...") does not falsely trigger the retry buttons.
const RETRY_CHOICE_RE = /^error:\s*PSE_RETRY_CHOICE\b|^PSE_RETRY_CHOICE\b/m

function renderArgs(args: string | Record<string, unknown>): string {
  if (typeof args === 'string') return args
  try {
    return JSON.stringify(args, null, 2)
  } catch {
    return String(args)
  }
}

/** Live stopwatch for pending tool cards so long runs don't look frozen. */
function useElapsedMs(active: boolean): number {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (!active) return
    const start = Date.now()
    setElapsed(0)
    const timer = window.setInterval(() => setElapsed(Date.now() - start), 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return elapsed
}

function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000)
  const m = Math.floor(total / 60)
  const s = total % 60
  return m > 0 ? `${m}m${String(s).padStart(2, '0')}s` : `${s}s`
}

/**
 * pse-task-start returns a jobId immediately; the artifact lands minutes later.
 * Poll /api/tool-jobs here (inside the card) so both live chat and replayed
 * history converge on the terminal state. The model never sleeps/polls — its
 * 8 tool-round budget stays untouched.
 */
function useAsyncToolJob(name: string, result?: string) {
  const jobId = name === TOOL_JOB_START_NAME ? parseToolJobId(result) : null
  const [job, setJob] = useState<ToolJobView | null>(null)
  const [pollError, setPollError] = useState('')
  useEffect(() => {
    setJob(null)
    setPollError('')
    if (!jobId) return
    let stopped = false
    let timer: number | undefined
    const tick = async () => {
      try {
        const next = await fetchToolJob(jobId)
        if (stopped) return
        setPollError('')
        if (!next) {
          setPollError('任务记录不存在（sidecar 已重启或记录被清理）')
          return
        }
        setJob(next)
        if (isTerminalToolJob(next.status)) return
      } catch (err) {
        if (!stopped) setPollError(err instanceof Error ? err.message : String(err))
      }
      if (!stopped) timer = window.setTimeout(tick, 2000)
    }
    void tick()
    return () => {
      stopped = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [jobId])
  return {
    jobId,
    job,
    lines: toolJobPathLines(job),
    status: toolJobStatusText(job, pollError),
  }
}

/** Turn URLs in plain text into clickable links (open in new tab). */
function linkify(text: string): ReactNode[] {
  const urlRegex = /(https?:\/\/[^\s<>"')\]]+)/g
  const parts: ReactNode[] = []
  let lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = urlRegex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index))
    }
    const url = match[0]
    parts.push(
      <a key={match.index} href={url} target="_blank" rel="noreferrer" className="tool-link">
        {url}
      </a>,
    )
    lastIndex = match.index + url.length
  }
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex))
  }
  return parts
}

/** Collapsible <pre>: shows first MAX_LINES by default, toggle to expand. */
function CollapsiblePre({ text, maxLines = 8 }: { text: string; maxLines?: number }) {
  const [expanded, setExpanded] = useState(false)
  const lines = text.split('\n')
  const needsCollapse = lines.length > maxLines
  const display = expanded ? text : lines.slice(0, maxLines).join('\n')
  return (
    <div className="collapsible-pre">
      <pre className={expanded ? '' : 'pre-collapsed'}>{linkify(display)}</pre>
      {needsCollapse && (
        <button className="btn btn-sm btn-toggle" onClick={() => setExpanded(!expanded)}>
          {expanded ? '收起 ▲' : `展开全部 (${lines.length} 行) ▼`}
        </button>
      )}
    </div>
  )
}

/** If `result` is a saved screenshot path, return its serving URL; else null. */
function screenshotUrl(result?: string): string | null {
  if (!result) return null
  const m = result.match(/(\S+\.png)/i)
  if (!m) return null
  const file = m[1].split(/[\\/]/).pop()
  if (!file) return null
  return `/api/screenshots/${encodeURIComponent(file)}`
}

// extractMarkdownPaths 已上移 preview.ts（与 MessageList 共用单一实现）。
// 2026-12-06：加入 "~/" 形态支持——PSE 编排回复只写得出 ~/Workspace/.../x.md。

/**
 * Composite tools (e.g. analyze-code-dir) run their work through *other*
 * tools internally; those sub-calls are invisible to the UI because they happen
 * inside one tool execution. They embed engine + usedTools metadata in their
 * JSON result so the card can surface "what it actually delegated to".
 */
function parseEngineInfo(result?: string): { engine?: string; usedTools?: string[] } | null {
  if (!result) return null
  try {
    const obj = JSON.parse(result) as Record<string, unknown>
    if (obj && typeof obj === 'object') {
      const engine = typeof obj.engine === 'string' ? obj.engine : undefined
      const usedTools = Array.isArray(obj.usedTools)
        ? (obj.usedTools.filter((x) => typeof x === 'string') as string[])
        : undefined
      if (engine || (usedTools && usedTools.length)) return { engine, usedTools }
    }
  } catch {
    /* result is not JSON, or carries no engine metadata */
  }
  return null
}

export function ToolCallCard({
  name,
  args,
  result,
  ok,
  gated,
  awaitingApproval,
  approvalSkipped,
  decision,
  durationMs,
  progress,
  onDecide,
  onPreview,
  onRetryTool,
  retryDisabled,
}: ToolCallCardProps) {
  const resolved = ok === undefined ? 'pending' : ok ? 'ok' : 'error'
  const running = resolved === 'pending' && !awaitingApproval
  const elapsedMs = useElapsedMs(running)
  const shot = screenshotUrl(result)
  const engineInfo = parseEngineInfo(result)
  const mdPaths = extractMarkdownPaths(result)
  const asyncJob = useAsyncToolJob(name, result)
  const jobBadge = asyncJob.jobId ? toolJobBadge(asyncJob.job?.status) : null
  // Paths arrive with the terminal job state, not the synchronous tool result.
  const allMdPaths = [...new Set([...mdPaths, ...toolJobPaths(asyncJob.job)])]
  const retryChoice = !!result && RETRY_CHOICE_RE.test(result)
  const displayResult =
    result?.replace(/^error:\s*/m, '').replace(/^PSE_RETRY_CHOICE\n?/m, '') ?? result
  const durationLabel =
    durationMs !== undefined
      ? durationMs < 1000
        ? `${Math.round(durationMs)}ms`
        : `${(durationMs / 1000).toFixed(1)}s`
      : null
  return (
    <div className={`tool-card tool-${resolved}${gated ? ' tool-card-gated' : ''}`}>
      <div className="tool-head">
        <span className="tool-name">
          {name}
          {gated ? ' ⚠' : ''}
        </span>
        <span className="tool-head-right">
          {running && <span className="tool-duration">⏱ {formatElapsed(elapsedMs)}</span>}
          {durationLabel && <span className="tool-duration">{durationLabel}</span>}
          <span className={`tool-badge tool-badge-${jobBadge ?? resolved}`}>
            {awaitingApproval ? 'awaiting approval' : (jobBadge ?? decision ?? resolved)}
          </span>
        </span>
      </div>
      {gated && !awaitingApproval && !decision && (
        <div className="tool-gate-note">needs approval (flagged)</div>
      )}
      {approvalSkipped && (
        <div className="tool-gate-note tool-gate-skipped">
          approval skipped (already approved this run)
        </div>
      )}
      {awaitingApproval && (
        <div className="tool-approval">
          <span className="tool-gate-note">This tool call is waiting for your approval:</span>
          <div className="tool-approval-actions">
            <button className="btn btn-approve" onClick={() => onDecide?.('approve')}>
              Approve
            </button>
            <button className="btn btn-reject" onClick={() => onDecide?.('reject')}>
              Reject
            </button>
          </div>
        </div>
      )}
      {decision === 'reject' && !result && (
        <div className="tool-gate-note tool-rejected">rejected — not executed</div>
      )}
      <div className="tool-args">
        <div className="tool-label">arguments</div>
        <CollapsiblePre text={renderArgs(args)} maxLines={6} />
      </div>
      {progress && resolved === 'pending' && (
        <details className="tool-progress" open>
          <summary>running… ({progress.trim().split('\n').length} lines)</summary>
          <pre className="tool-progress-log">{progress}</pre>
        </details>
      )}
      {engineInfo && (
        <div className="tool-engine">
          {engineInfo.engine && (
            <span className="tool-engine-badge">引擎 · {engineInfo.engine}</span>
          )}
          {engineInfo.usedTools && engineInfo.usedTools.length > 0 && (
            <span className="tool-engine-tools">
              内部调用：{[...new Set(engineInfo.usedTools)].join(' · ')}
            </span>
          )}
        </div>
      )}
      {result !== undefined && (
        <div className="tool-result">
          <div className="tool-label">result</div>
          {asyncJob.jobId && (
            <div className={`tool-job-block tool-job-${asyncJob.job?.status ?? 'pending'}`}>
              <div className="tool-job-id">
                后台任务 <code>{asyncJob.jobId}</code>
              </div>
              <div className={`tool-job-status tool-job-status-${asyncJob.status.kind}`}>
                {asyncJob.status.text}
              </div>
              {asyncJob.lines.map((line) => (
                <div className="tool-job-path" key={line.path}>
                  {line.label}: {line.path}
                </div>
              ))}
              {asyncJob.job?.note && asyncJob.job.status === 'succeeded' && (
                <div className="tool-job-note">注意：{asyncJob.job.note}</div>
              )}
            </div>
          )}
          {allMdPaths.length > 0 && onPreview && (
            <div className="tool-file-links">
              {allMdPaths.map((p) => (
                <button
                  key={p}
                  className="btn btn-sm btn-preview"
                  onClick={() => onPreview(p)}
                  title="预览文件内容"
                >
                  📄 {p.split('/').pop()}
                </button>
              ))}
            </div>
          )}
          <CollapsiblePre text={displayResult ?? ''} maxLines={12} />
          {retryChoice && onRetryTool && (
            <div className="tool-retry">
              <span className="tool-label">重试选项</span>
              <div className="tool-retry-buttons">
                <button
                  className="btn btn-sm"
                  disabled={retryDisabled}
                  onClick={() => onRetryTool(name, {})}
                  title="用免费默认网关重新跑一次（不指定 provider）"
                >
                  重试（免费）
                </button>
                <button
                  className="btn btn-sm btn-primary"
                  disabled={retryDisabled}
                  onClick={() => onRetryTool(name, { provider: 'deepseek' })}
                  title="改用付费 DeepSeek（将触发审批）"
                >
                  改用 DeepSeek（付费·需审批）
                </button>
              </div>
            </div>
          )}
          {shot && (
            <a href={shot} target="_blank" rel="noreferrer">
              <img className="tool-screenshot" src={shot} alt="screenshot" />
            </a>
          )}
        </div>
      )}
    </div>
  )
}
