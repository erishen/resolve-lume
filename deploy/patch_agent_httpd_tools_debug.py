#!/usr/bin/env python3
"""Report allow-list names that are not in the tool registry (vendored agent-httpd).

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent (marker `AGENT_TOOLS_DEBUG`),
and silent unless AGENT_TOOLS_DEBUG is set in the environment.

Why: a per-task `tools:` allow-list is matched by exact strcmp, so one stale
name (renamed tool, wrong prefix, tool that never registered because its MCP
server failed to boot) quietly disappears from the schema with no trace — on
2026-12-02 general lost 9 of its 26 names that way and it took a packet capture
to notice. One debug switch turns that into a log line.

Usage: patch_agent_httpd_tools_debug.py <path/to/tools.c>
"""
import sys

MARKER = 'AGENT_TOOLS_DEBUG'

ANCHOR = '''    /* AGENT_TOOLS_LOG: 一次请求发了几个 schema'''

NEW = '''    if (getenv("AGENT_TOOLS_DEBUG")) {
        /* 白名单里每个名字都可能因为改名/前缀错/对应 MCP 服务没注册而静默失效。 */
        for (int j = 0; j < n; j++) {
            int hit = 0;
            if (!names[j]) continue;
            for (int i = 0; i < g_ntools; i++) {
                if (strcmp(g_tools[i].name, names[j]) == 0) { hit = 1; break; }
            }
            if (!hit) {
                fprintf(stderr, "[tools] allow-list name not in registry: %s\\n",
                        names[j]);
            }
        }
    }
''' + ANCHOR


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_tools_debug.py <tools.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd tools debug 已存在，跳过')
        return 0
    if src.count(ANCHOR) != 1:
        print('[patch] 中止：锚点未唯一命中（%d 次）' % src.count(ANCHOR), file=sys.stderr)
        return 1
    with open(path, 'w', encoding='utf-8') as f:
        f.write(src.replace(ANCHOR, NEW))
    print('[patch] agent-httpd tools debug 已打上（AGENT_TOOLS_DEBUG=1 时输出缺失名字）')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
