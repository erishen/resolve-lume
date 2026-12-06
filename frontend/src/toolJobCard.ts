// Pure helpers for the async task card. Kept in a .ts file (no JSX) so the
// frontend regression suite can exercise them with node's native type
// stripping, and so ToolCallCard stays a thin renderer.

import type { ToolJobView } from './types'

export const TOOL_JOB_START_NAME = 'pse-task-start'

/** pse-task-start's own text reports `jobId=tj_xxx`; tolerate `jobId: tj_xxx` too. */
export function parseToolJobId(result?: string): string | null {
  if (!result) return null
  const labeled = /jobId\s*[:=]\s*(tj_[A-Za-z0-9_-]+)/i.exec(result)
  if (labeled) return labeled[1]
  const loose = /\b(tj_[A-Za-z0-9_-]{4,})\b/.exec(result)
  return loose ? loose[1] : null
}

export function isTerminalToolJob(status?: string): boolean {
  return status === 'succeeded' || status === 'failed' || status === 'cancelled'
}

export function toolJobBadge(status?: string): string {
  switch (status) {
    case 'queued': return 'queued'
    case 'running': return 'running'
    case 'succeeded': return 'done'
    case 'failed': return 'failed'
    case 'cancelled': return 'cancelled'
    default: return 'submitting'
  }
}

/** Absolute paths must stay verbatim: the model/user reads them from here. */
export function toolJobPathLines(job: ToolJobView | null | undefined): { label: string; path: string }[] {
  if (!job || job.status !== 'succeeded' || !job.result) return []
  const out: { label: string; path: string }[] = []
  // General pipelines report labelled `outputs`; article jobs also expose the
  // legacy zhPath/enPath pair. Prefer outputs when present, never duplicate.
  if (Array.isArray(job.result.outputs)) {
    for (const item of job.result.outputs) {
      if (item && typeof item.path === 'string' && item.path) {
        const label = typeof item.label === 'string' && item.label ? item.label : '产物'
        if (!out.some((x) => x.path === item.path)) out.push({ label, path: item.path })
      }
    }
  }
  if (typeof job.result.zhPath === 'string' && job.result.zhPath &&
      !out.some((x) => x.path === job.result!.zhPath)) {
    out.push({ label: 'Chinese', path: job.result.zhPath })
  }
  if (typeof job.result.enPath === 'string' && job.result.enPath &&
      !out.some((x) => x.path === job.result!.enPath)) {
    out.push({ label: 'English', path: job.result.enPath })
  }
  return out
}

/** Preview buttons need bare paths; only a succeeded job may expose them. */
export function toolJobPaths(job: ToolJobView | null | undefined): string[] {
  return toolJobPathLines(job).map((x) => x.path)
}

export function toolJobStatusText(
  job: ToolJobView | null,
  pollError?: string,
): { kind: 'info' | 'ok' | 'error'; text: string } {
  if (pollError) return { kind: 'error', text: `查询任务状态失败：${pollError}` }
  if (!job) return { kind: 'info', text: '正在查询后台任务状态…' }
  if (!isTerminalToolJob(job.status)) {
    return {
      kind: 'info',
      text: `后台任务执行中（${job.status}）。产物路径只在终态给出，现在不要声称已经生成。`,
    }
  }
  if (job.status === 'succeeded') {
    const lines = toolJobPathLines(job)
    return {
      kind: 'ok',
      text: lines.length
        ? '任务完成，产物路径如下（请原样转达）：'
        : '任务完成，但未返回产物路径；请检查产物是否落盘。',
    }
  }
  return {
    kind: 'error',
    text: `任务${job.status === 'failed' ? '失败' : '已取消'}：${job.error || job.note || '无错误信息'}`,
  }
}
