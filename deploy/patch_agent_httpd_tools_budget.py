#!/usr/bin/env python3
"""Trim the tool catalogue to a byte budget, in caller-priority order (vendored agent-httpd).

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent: with the marker
`AGENT_TOOLS_BUDGET` present it changes nothing.

Why: the free `chat` chain behind the llm-router carries roughly 20KB per request.
A tool schema costs 300-1500 bytes, so an unscoped task (no `tools:` allow-list,
86 schemas, 42KB) is over the line before the conversation even starts — measured
2026-12-01: 56,816-byte body → HTTP 413 on every attempt; the same body with the
`tools` array removed → 200 in 4s. Exposing every registered tool is therefore not
a capability, it is a guaranteed failure.

Fix: emit schemas in the order the caller listed them (so the sidecar's allow-list
order becomes priority order, not an accident of registry order) and stop once
AGENT_TOOLS_MAX_BYTES (default 6000) is spent. Tools past the budget stay
registered and callable by name — they are only left out of this request's
schema, which is the part that costs tokens.

Usage: patch_agent_httpd_tools_budget.py <path/to/agent.c>  (file lives in src/agent/tools.c)
"""
import sys

MARKER = 'AGENT_TOOLS_BUDGET'

BUDGET_HELPER = '''/* AGENT_TOOLS_BUDGET: how many bytes of tool schemas one request may carry.
 * The free-tier gateway rejects a whole round (HTTP 413) once the body outgrows
 * its window, so the schema array is the first thing to ration. */
static size_t agent_tools_budget(void) {
    const char *v = getenv("AGENT_TOOLS_MAX_BYTES");
    long n = (v && *v) ? strtol(v, NULL, 10) : 0;
    if (n <= 0) n = 6000;
    return (size_t)n;
}

'''

OLD_LOOP = '''    int emitted = 0;
    for (int i = 0; i < g_ntools; i++) {
        int hit = 0;
        for (int j = 0; j < n; j++) {
            if (names[j] && strcmp(g_tools[i].name, names[j]) == 0) {
                hit = 1;
                break;
            }
        }
        if (!hit) continue;
        if (emitted) sb_chr(&b, ',');
        emitted = 1;
        sb_str(&b, "{\\\"type\\\":\\\"function\\\",\\\"function\\\":{\\\"name\\\":");
        sb_json_str(&b, g_tools[i].name);
        sb_str(&b, ",\\\"description\\\":");
        sb_json_str(&b, g_tools[i].desc);
        sb_str(&b, ",\\\"parameters\\\":{\\\"type\\\":\\\"object\\\",\\\"properties\\\":");
        sb_str(&b, tool_params_or_empty(&g_tools[i]));
'''

NEW_LOOP = '''    int emitted = 0;
    /* AGENT_TOOLS_BUDGET: walk the caller's list, not the registry, so the
     * order it wrote (`tools:` in the soul) is the order that survives the
     * budget. Once the byte allowance is spent, the remaining tools are simply
     * not advertised in this request (they stay registered and callable). */
    size_t budget = agent_tools_budget();
    size_t used = 0;
    for (int j = 0; j < n; j++) {
        if (!names[j]) continue;
        ToolDef *t = NULL;
        for (int i = 0; i < g_ntools; i++) {
            if (strcmp(g_tools[i].name, names[j]) == 0) {
                t = &g_tools[i];
                break;
            }
        }
        if (!t) continue;
        size_t approx = strlen(t->name) + strlen(t->desc) +
                        strlen(tool_params_or_empty(t)) + 96;
        if (emitted && budget && used + approx > budget) break;
        if (emitted) sb_chr(&b, ',');
        emitted = 1;
        used += approx;
        sb_str(&b, "{\\\"type\\\":\\\"function\\\",\\\"function\\\":{\\\"name\\\":");
        sb_json_str(&b, t->name);
        sb_str(&b, ",\\\"description\\\":");
        sb_json_str(&b, t->desc);
        sb_str(&b, ",\\\"parameters\\\":{\\\"type\\\":\\\"object\\\",\\\"properties\\\":");
        sb_str(&b, tool_params_or_empty(t));
'''

EDITS = [
    # 1) the budget helper, right above the filtered-schema builder.
    (
        'char *tools_schema_json_filtered(const char *const *names, int n) {',
        BUDGET_HELPER + 'char *tools_schema_json_filtered(const char *const *names, int n) {',
    ),
    # 2) priority-ordered, budgeted emission.
    (OLD_LOOP, NEW_LOOP),
]


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_tools_budget.py <tools.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd tools budget 已存在，跳过')
        return 0
    out = src
    for old, new in EDITS:
        if out.count(old) != 1:
            print('[patch] 中止：锚点未唯一命中（%d 次）：%r' % (out.count(old), old[:60]),
                  file=sys.stderr)
            return 1
        out = out.replace(old, new)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(out)
    print('[patch] agent-httpd tools budget 已打上（AGENT_TOOLS_MAX_BYTES，默认 6000）')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
