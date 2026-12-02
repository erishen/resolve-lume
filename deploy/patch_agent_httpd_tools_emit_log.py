#!/usr/bin/env python3
"""Log how many tool schemas one request actually carried (vendored agent-httpd).

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent: with the marker
`AGENT_TOOLS_LOG` present it changes nothing.

Why: on 2026-12-01/02 two very different failures looked identical from the
outside — "the model can't use fs/git" — one caused by the byte budget and one
by five MCP servers never registering (handshake refused). Both times the only
way to tell them apart was a packet-capture proxy. One stderr line per request
(`emitted N of M budget=X used~Y`) settles it from the log instead.

Usage: patch_agent_httpd_tools_emit_log.py <path/to/tools.c>
"""
import sys

MARKER = 'AGENT_TOOLS_LOG'

ANCHOR = '''    sb_chr(&b, ']');
    if (b.oom) {
        free(b.p);
        return strdup("[]");
    }
    char *fresh = b.p ? b.p : strdup("[]");
    return fresh;
}'''

NEW = '''    /* AGENT_TOOLS_LOG: 一次请求发了几个 schema、花了多少预算，留一行日志，
     * 免得再靠抓包才能判断是"预算裁的"还是"根本没注册上"。 */
    fprintf(stderr, "[tools] schema: names=%d bytes=%zu budget=%zu\\n",
            n, b.p ? strlen(b.p) : (size_t)0, budget);
''' + ANCHOR


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_tools_emit_log.py <tools.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd tools emit log 已存在，跳过')
        return 0
    if src.count(ANCHOR) != 1:
        print('[patch] 中止：锚点未唯一命中（%d 次）' % src.count(ANCHOR), file=sys.stderr)
        return 1
    with open(path, 'w', encoding='utf-8') as f:
        f.write(src.replace(ANCHOR, NEW))
    print('[patch] agent-httpd tools emit log 已打上')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
