#!/usr/bin/env python3
"""Cap how much of a tool result reaches the model context (vendored agent-httpd).

agent-httpd/ is vendored and gitignored, so this patch is applied by
scripts/patch_vendored_sources.sh before every build. It is idempotent: if the
marker `AGENT_TOOL_RESULT_MAX` is already present, nothing changes.

Why: a tool result is the only channel a tool speaks through, and everything it
carries lands in the NEXT request body — the messages array is re-wrapped into a
fresh /chat/completions call every round. The "chat" failover chain behind the
llm-router answers an oversized payload with HTTP 413, and that round is lost
even though the tool already did its work. Live case 2026-12-01: pse-review
produced its 20KB weekly review, the model then read the same file back through
the fs MCP (`fs__read_text_file`), and the reply the user was waiting for died
on `[agent] upstream rejected: HTTP 413` — the report was on disk, the chat
showed nothing.

Fix: keep at most AGENT_TOOL_RESULT_MAX bytes (default 6000, UTF-8-safe) of any
single result, and leave a marker that names the real size and tells the model
to page the source (read-file's `offset`/`limit`) instead of re-reading it whole.
The sidecar already caps built-in tool output at 6000 chars; this closes the
other path (MCP tools such as the fs bridge) at the choke point every result
must pass through.

Usage: patch_agent_httpd_tool_result_cap.py <path/to/agent.c>
"""
import sys

MARKER = 'AGENT_TOOL_RESULT_MAX'

OLD_ANCHOR = r'''/* Append the assistant tool_calls message + one role:"tool" message per
 * call (with its result text) to the ongoing messages array. */'''

NEW_HELPER = r'''/* A tool result is the only channel a tool speaks through, and everything it
 * carries lands in the next request body: the messages array is re-wrapped into
 * a fresh /chat/completions call every round. The "chat" failover chain behind
 * the llm-router answers an oversized payload with HTTP 413, and the round is
 * lost even though the tool already did its work (2026-12-01: pse-review wrote
 * its 20KB weekly review, the model read the same file back through the fs MCP,
 * and the reply died on a 413 while the report sat on disk). Cap what one
 * result may add to the context; the marker names the real size and tells the
 * model to page the source instead of re-reading it whole. */
#define AGENT_TOOL_RESULT_MAX_DEFAULT 6000

static int agent_tool_result_max(void) {
    int v = env_int("AGENT_TOOL_RESULT_MAX", AGENT_TOOL_RESULT_MAX_DEFAULT);
    return v > 0 ? v : AGENT_TOOL_RESULT_MAX_DEFAULT;
}

/* Append `res` as a JSON string, keeping at most AGENT_TOOL_RESULT_MAX bytes of
 * UTF-8 (never splitting a code point) plus a marker naming the full size. */
static void msgs_append_tool_content(sbuf *m, const char *res) {
    const int cap = agent_tool_result_max();
    if (!res) {
        sb_json_str(m, "(no output)");
        return;
    }
    const size_t len = strlen(res);
    if (len <= (size_t)cap) {
        sb_json_str(m, res);
        return;
    }
    size_t keep = utf8_valid_prefix(res, (size_t)cap);
    char *buf = malloc(keep + 512);
    if (!buf) {                     /* out of memory: keep the old behaviour */
        sb_json_str(m, res);
        return;
    }
    memcpy(buf, res, keep);
    snprintf(buf + keep, 512,
             "\n\n[tool output truncated: %zu of %zu bytes shown; the rest is "
             "NOT in your context. Page the source with offset/limit if you "
             "really need more, otherwise answer from what you already have, "
             "and never re-read the same file whole.]", keep, len);
    sb_json_str(m, buf);
    free(buf);
}

/* Append the assistant tool_calls message + one role:"tool" message per
 * call (with its result text) to the ongoing messages array. */'''

OLD_BODY = r'''        sb_str(m, ",\"content\":");
        sb_json_str(m, results[i].p && results[i].p[0]
                           ? results[i].p : "(no output)");'''

NEW_BODY = r'''        sb_str(m, ",\"content\":");
        msgs_append_tool_content(m, results[i].p);'''


def main() -> int:
    if len(sys.argv) != 2:
        print('usage: patch_agent_httpd_tool_result_cap.py <agent.c>',
              file=sys.stderr)
        return 2
    path = sys.argv[1]
    src = open(path, encoding='utf-8').read()
    if MARKER in src:
        print('[patch] agent-httpd tool-result cap 已存在，无需修补')
        return 0
    if src.count(OLD_ANCHOR) != 1:
        print(f'[patch] 错误：msgs_append_round 锚点出现 '
              f'{src.count(OLD_ANCHOR)} 次（期望 1 次），上游可能已改过',
              file=sys.stderr)
        return 1
    if src.count(OLD_BODY) != 1:
        print(f'[patch] 错误：tool content 追加锚点出现 '
              f'{src.count(OLD_BODY)} 次（期望 1 次），上游可能已改过',
              file=sys.stderr)
        return 1
    src = src.replace(OLD_ANCHOR, NEW_HELPER)
    src = src.replace(OLD_BODY, NEW_BODY)
    open(path, 'w', encoding='utf-8').write(src)
    print('[patch] agent-httpd tool-result cap 已打上（默认 6000B，AGENT_TOOL_RESULT_MAX 可调）')
    return 0


if __name__ == '__main__':
    sys.exit(main())
