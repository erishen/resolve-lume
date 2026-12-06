/**
 * Helpers for the backend artifact-preview URL convention.
 *
 * The backend turns an absolute artifact path (e.g. a generated
 * `hot-news-overview.html`) into a servable link:
 *
 *   http://127.0.0.1:8787/api/raw?path=%2FUsers%2F...%2Fhot-news-overview.html
 *
 * The whole filesystem path is a single percent-encoded query value, so the
 * URL has NO path segments for the file — anything that derives a name from
 * the URL must decode `path` first. A naive `url.split('/').pop()` yields
 * `raw?path=%2FUsers%2F...` instead of the file name, which is exactly the
 * `raw?path=…` label bug this module fixes.
 */

/** Decoded filesystem path behind an `/api/raw?path=` artifact URL, or null. */
export function artifactPath(url: string): string | null {
  const m = url.match(/[?&]path=([^&]+)/)
  if (!m) return null
  try {
    return decodeURIComponent(m[1])
  } catch {
    // Malformed percent-encoding — caller falls back to the raw string.
    return null
  }
}

/** Short, human-readable label for a preview target (button text + modal title). */
export function previewLabel(p: string): string {
  const source = artifactPath(p) ?? p
  return source.split(/[/\\]/).filter(Boolean).pop() ?? source
}

/**
 * True when a preview target should be rendered in an iframe.
 *
 * Covers both:
 *  - a plain http(s) URL whose path ends in .html/.htm, and
 *  - a backend artifact URL (`/api/raw?path=<abs>.html`) whose *decoded* path
 *    ends in .html — its URL pathname is always `/api/raw`, so the old
 *    `new URL(p).pathname` check silently failed and the modal rendered an
 *    empty body.
 */
export function isIframePreview(p: string): boolean {
  if (!/^https?:\/\//i.test(p)) return false
  const decoded = artifactPath(p)
  if (decoded) return /\.html?$/i.test(decoded)
  try {
    return /\.html?$/i.test(new URL(p).pathname)
  } catch {
    return false
  }
}

/**
 * Extract previewable .md file paths from arbitrary text (message body or tool
 * result). Single source of truth for MessageList + ToolCallCard (previously
 * copy-pasted with drifting regexes — 2026-12-06 incident: a PSE 编排回复只写
 * 得出 `~/Workspace/…/weekly_review_20261206.md`，旧正则的绝对路径白名单没有
 * `~`，只能截出一段伪相对路径，而伪相对路径的解析依赖 toolResults，编排回复
 * 恰恰没有 → 预览按钮整条链路失效）。
 *
 * Matches three shapes:
 *  - absolute paths under a known root (/workspace|/Users|/home|/tmp|/var|/opt|/usr|/etc)
 *  - home-rooted paths starting with "~/" — the sidecar expands "~" against its
 *    own HOME before the fs guard runs
 *  - relative paths containing at least one "/" (e.g. sandbox/.../foo.md,
 *    ./x.md, ../a/b.md) — resolved via toolResults below, or dropped
 * Excludes bare cross-links like /pse/zh/... and any URL containing "://".
 */
export function extractMarkdownPaths(text: string): string[] {
  const paths = new Set<string>()
  const re =
    /((?:\/(?:workspace|app|Users|home|tmp|var|opt|usr|etc)|[A-Za-z0-9_.-]+|~)\/[^\s'"<>]*\.md)/g
  let m
  while ((m = re.exec(text)) !== null) {
    const p = m[1]
    if (p.includes('://')) continue
    // Inside a URL the match starts AFTER the scheme (https://x.y/a.md captures
    // "x.y/a.md", file://x/y.md captures "x/y.md") — the '://' check above never
    // sees it. A "//" immediately before the match is the authority marker.
    if (m.index >= 2 && text.slice(m.index - 2, m.index) === '//') continue
    paths.add(p)
  }
  return [...paths]
}

/**
 * 提取消息正文里可预览的 .md 路径。模型回复里可能用相对路径（如
 * `tasks/hot-news/articles/x.md`），后端按 cwd 解析会失败；这里用同一条消息里
 * 工具结果的**绝对路径**按文件名做匹配替换，匹配不到的相对路径直接丢弃。
 * `~/...` 形态视同绝对路径直接放行（sidecar 会展开 HOME），不依赖 toolResults。
 * 按文件名去重：~ 形态与工具结果里的 /Users/... 形态指向同一文件时只留先到的。
 */
export function extractPreviewMdPaths(
  content: string,
  toolResults: (string | undefined)[],
): string[] {
  const candidates = extractMarkdownPaths(content)
  const absByBase = new Map<string, string>()
  for (const r of toolResults) {
    if (!r) continue
    for (const p of extractMarkdownPaths(r)) {
      if (p.startsWith('/')) absByBase.set(p.split('/').pop() ?? '', p)
    }
  }
  const out = new Set<string>()
  const seenBase = new Set<string>()
  const tryAdd = (p: string) => {
    const base = p.split('/').pop() ?? ''
    if (seenBase.has(base)) return
    seenBase.add(base)
    out.add(p)
  }
  for (const p of candidates) {
    if (p.startsWith('/') || p.startsWith('~/')) {
      tryAdd(p)
    } else {
      const abs = absByBase.get(p.split('/').pop() ?? '')
      if (abs) tryAdd(abs)
    }
  }
  return [...out]
}
