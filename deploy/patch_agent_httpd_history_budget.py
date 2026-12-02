#!/usr/bin/env python3
"""Cap the *total* tool-output bytes one request carries, not just each result.

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent (marker `AGENT_HISTORY_BUDGET`).

Why: AGENT_TOOL_RESULT_MAX (6000) bounds a single tool result, but the message
array is append-only across rounds, so a five-round generic task carried 11KB
of stale tool output on top of 4KB system + 4.5KB schemas and started
bouncing off the free gateway's size window: measured 2026-12-02,
21.5KB body -> HTTP 413, 26.8KB -> 200 after failover, i.e. pure luck of
whichever provider the router picked.

Fix: keep a running byte count for tool output in this request. Once it passes
AGENT_HISTORY_TOOL_MAX (default 10000), later results are replaced by a one-line
stub that names the dropped size and tells the model to re-run the tool if it
genuinely needs the data — the newest results always survive in full, which is
what the next answer actually reads.

Usage: patch_agent_httpd_history_budget.py <path/to/agent.c>
"""
import sys

MARKER = 'AGENT_HISTORY_BUDGET'

HELPER_ANCHOR = '''static void msgs_append_tool_content(sbuf *m, const char *res) {'''

HELPER_NEW = '''/* AGENT_HISTORY_BUDGET: how many bytes of tool output one request may carry
 * in total. Per-result truncation is not enough — the array is append-only
 * across rounds, and the free gateway's size window is per request. */
static size_t agent_history_tool_max(void) {
    int v = env_int("AGENT_HISTORY_TOOL_MAX", 10000);
    return v > 0 ? (size_t)v : (size_t)0;
}

/* A result the budget cannot afford: say so, and say how to get it back. */
static void msgs_append_tool_stub(sbuf *m, size_t bytes) {
    char buf[256];
    snprintf(buf, sizeof buf,
             "[earlier tool output omitted to keep this request small: %zu bytes; "
             "re-run the tool only if you truly need that data]", bytes);
    sb_json_str(m, buf);
}

''' + HELPER_ANCHOR

SIG_OLD = '''static void msgs_append_round(sbuf *m, const RoundState *rs,
                              const sbuf *results) {'''

SIG_NEW = '''static void msgs_append_round(sbuf *m, const RoundState *rs,
                              const sbuf *results, size_t *tool_bytes_total) {'''

CONTENT_OLD = '''        msgs_append_tool_content(m, results[i].p);'''

CONTENT_NEW = '''        /* AGENT_HISTORY_BUDGET: newest results stay whole; once the request
         * has already carried its share of tool text, older ones become stubs. */
        size_t rl = results[i].p ? strlen(results[i].p) : 0;
        size_t shown = rl > (size_t)agent_tool_result_max()
                           ? (size_t)agent_tool_result_max()
                           : rl;
        size_t budget = agent_history_tool_max();
        if (budget && tool_bytes_total && *tool_bytes_total + shown > budget) {
            msgs_append_tool_stub(m, rl);
        } else {
            msgs_append_tool_content(m, results[i].p);
            if (tool_bytes_total) *tool_bytes_total += shown;
        }'''

STATE_ANCHOR = '''    sbuf msgs = {0};
    char *exec_sigs[EXEC_SIG_MAX] = {0};'''

STATE_NEW = '''    sbuf msgs = {0};
    /* AGENT_HISTORY_BUDGET: running total of tool output carried by this request. */
    size_t tool_bytes_total = 0;
    char *exec_sigs[EXEC_SIG_MAX] = {0};'''

CALL_OLD = '''            msgs_append_round(&msgs, &rs, results);'''

CALL_NEW = '''            msgs_append_round(&msgs, &rs, results, &tool_bytes_total);'''

EDITS = [
    (HELPER_ANCHOR, HELPER_NEW),
    (SIG_OLD, SIG_NEW),
    (CONTENT_OLD, CONTENT_NEW),
    (STATE_ANCHOR, STATE_NEW),
    (CALL_OLD, CALL_NEW),
]


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_history_budget.py <agent.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd history budget 已存在，跳过')
        return 0
    out = src
    for old, new in EDITS:
        if out.count(old) != 1:
            print('[patch] 中止：锚点未唯一命中（%d 次）：%r' % (out.count(old), old[:70]),
                  file=sys.stderr)
            return 1
        out = out.replace(old, new)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(out)
    print('[patch] agent-httpd history budget 已打上（AGENT_HISTORY_TOOL_MAX，默认 10000）')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
