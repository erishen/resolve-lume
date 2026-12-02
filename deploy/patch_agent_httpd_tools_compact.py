#!/usr/bin/env python3
"""Degrade the tool description instead of dropping the tool (vendored agent-httpd).

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent: with the marker
`AGENT_TOOLS_COMPACT` present it changes nothing.

Why: patch #14 stops emitting schemas once AGENT_TOOLS_MAX_BYTES is spent, which
is right for the bytes but wrong for capability — a tool that never reaches the
schema is a tool the model cannot call at all. Measured 2026-12-02 with all 79
tools registered: general's 26-name allow-list costs 19,259 bytes of schema
(article-write 2.9KB, dev-stats 2.2KB, sequentialthinking 2.0KB), so a 10KB
budget silently amputated the tail — git, fetch_url, make, capabilities and
article-write all disappeared.

Fix: when a tool no longer fits at full length, retry it with the description
clipped to AGENT_TOOL_DESC_COMPACT (96 bytes, UTF-8 safe) while keeping the
parameters intact. The model still sees the name, a hint and the real arg
shapes; only the prose shrinks. Tools are dropped only when even that does not
fit.

Usage: patch_agent_httpd_tools_compact.py <path/to/tools.c>
"""
import sys

MARKER = 'AGENT_TOOLS_COMPACT'

DEFINE_ANCHOR = '/* AGENT_TOOLS_BUDGET: how many bytes of tool schemas one request may carry.'

DEFINE_NEW = '''/* AGENT_TOOLS_COMPACT: 预算不够时把描述裁到这个字节数，而不是把工具整个
 * 从 schema 里删掉（模型看不到 tool 就等于没有这个能力）。UTF-8 安全截断。 */
#define AGENT_TOOL_DESC_COMPACT 96

''' + DEFINE_ANCHOR

OLD_LOOP = '''        size_t approx = strlen(t->name) + strlen(t->desc) +
                        strlen(tool_params_or_empty(t)) + 96;
        if (emitted && budget && used + approx > budget) break;
        if (emitted) sb_chr(&b, ',');
        emitted = 1;
        used += approx;
        sb_str(&b, "{\\"type\\":\\"function\\",\\"function\\":{\\"name\\":");
        sb_json_str(&b, t->name);
        sb_str(&b, ",\\"description\\":");
        sb_json_str(&b, t->desc);
'''

NEW_LOOP = '''        size_t approx = strlen(t->name) + strlen(t->desc) +
                        strlen(tool_params_or_empty(t)) + 96;
        int compact = 0;
        if (emitted && budget && used + approx > budget) {
            /* AGENT_TOOLS_COMPACT: 只剩零碎预算时退化描述，别删工具。 */
            size_t keep = utf8_valid_prefix(t->desc, AGENT_TOOL_DESC_COMPACT);
            size_t capprox = strlen(t->name) + keep + 3 +
                             strlen(tool_params_or_empty(t)) + 96;
            if (budget && used + capprox > budget) break;
            approx = capprox;
            compact = 1;
        }
        if (emitted) sb_chr(&b, ',');
        emitted = 1;
        used += approx;
        sb_str(&b, "{\\"type\\":\\"function\\",\\"function\\":{\\"name\\":");
        sb_json_str(&b, t->name);
        sb_str(&b, ",\\"description\\":");
        if (compact) {
            size_t keep = utf8_valid_prefix(t->desc, AGENT_TOOL_DESC_COMPACT);
            char *cut = malloc(keep + 4);
            if (!cut) {
                free(b.p);
                return strdup("[]");
            }
            memcpy(cut, t->desc, keep);
            cut[keep] = '\\xe2';
            cut[keep + 1] = '\\x80';
            cut[keep + 2] = '\\xa6';
            cut[keep + 3] = '\\0';
            sb_json_str(&b, cut);
            free(cut);
        } else {
            sb_json_str(&b, t->desc);
        }
'''

EDITS = [
    (DEFINE_ANCHOR, DEFINE_NEW),
    (OLD_LOOP, NEW_LOOP),
]


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_tools_compact.py <tools.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd tools compact 已存在，跳过')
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
    print('[patch] agent-httpd tools compact 已打上（超预算时裁描述到 %d 字节）' % 96)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
