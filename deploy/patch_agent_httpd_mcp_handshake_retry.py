#!/usr/bin/env python3
"""Retry the MCP handshake instead of giving up on the first refusal (vendored agent-httpd).

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent: with the marker
`AGENT_MCP_RETRY` present it changes nothing.

Why: the five HTTP MCP servers (fs/fetch/git/memory/think) reach the backend
through lume-tools/mcp_http_proxy.sh, and the gateway in front of them caps
concurrent sessions (MCP_GW_MAX_SESSIONS, 4 by default) with a 600s idle TTL.
Every backend restart opens a fresh session; if the old ones have not been
reclaimed yet, initialize answers `gateway: too many sessions`. agent-httpd
handshook exactly once, so that backend instance ran its whole life with fs,
fetch, git, memory and think missing — no warning to the user, just
`[mcp] fs: handshake failed` in the log and a tool list that quietly shrank
from 79 entries to 47 (measured 2026-12-02).

Fix: up to MCP_HANDSHAKE_ATTEMPTS tries per server, 5s then 15s apart, each
attempt respawning the child. A saturated gateway therefore costs one slow boot
rather than a permanently crippled session.

Usage: patch_agent_httpd_mcp_handshake_retry.py <path/to/mcp.c>
"""
import sys

MARKER = 'AGENT_MCP_RETRY'

DEFINE_ANCHOR = '''#define MCP_BOOT_TIMEOUT 120'''

DEFINE_NEW = '''#define MCP_HANDSHAKE_ATTEMPTS 3  /* AGENT_MCP_RETRY: initialize 被拒时重试次数 */
#define MCP_BOOT_TIMEOUT 120'''

OLD_BLOCK = '''        c->alive = 0;
        if (mcpproc_spawn(s, &c->proc) < 0) {
            fprintf(stderr, "[mcp] %s: spawn failed\\n", s->id);
            continue;
        }
        int rc = -1;
        sbuf init_resp = {0};
        if (mcpproc_send(&c->proc, 1, "initialize", MCP_INIT_PARAMS, 0) == 0 &&
            mcpproc_read_response(&c->proc, 1, per_to, &init_resp)) {
            mcpproc_send(&c->proc, -1, "notifications/initialized", NULL, 1);
            sbuf list_resp = {0};
            if (mcpproc_send(&c->proc, 2, "tools/list", NULL, 0) == 0 &&
                mcpproc_read_response(&c->proc, 2, per_to, &list_resp)) {
                mcp_digest_tools(s, list_resp.p);
                rc = 0;
            }
            free(list_resp.p);
        }
        free(init_resp.p);
'''

NEW_BLOCK = '''        c->alive = 0;
        /* AGENT_MCP_RETRY: 网关的并发会话是有限的（MCP_GW_MAX_SESSIONS），旧会话
         * 要等空闲 TTL 才回收。只握一次的话，一次 "too many sessions" 就会让这条
         * 连接整个进程生命周期都没有工具（fs/fetch/git/memory/think 静默消失），
         * 所以在放弃之前退避重试，每次重新 spawn 子进程。 */
        int rc = -1;
        for (int attempt = 0; attempt < MCP_HANDSHAKE_ATTEMPTS && rc != 0; attempt++) {
            if (attempt > 0) {
                int wait_s = attempt == 1 ? 5 : 15;
                fprintf(stderr, "[mcp] %s: handshake retry %d/%d in %ds\\n",
                        s->id, attempt + 1, MCP_HANDSHAKE_ATTEMPTS, wait_s);
                sleep((unsigned)wait_s);
                mcp_conn_kill(c);
                memset(&c->proc, 0, sizeof c->proc);
                c->proc.pid = -1;
                c->proc.to_child[1] = -1;
                c->proc.from_child[0] = -1;
                c->alive = 0;
            }
            if (mcpproc_spawn(s, &c->proc) < 0) {
                fprintf(stderr, "[mcp] %s: spawn failed\\n", s->id);
                rc = -1;
                continue;
            }
            rc = -1;
            sbuf init_resp = {0};
            if (mcpproc_send(&c->proc, 1, "initialize", MCP_INIT_PARAMS, 0) == 0 &&
                mcpproc_read_response(&c->proc, 1, per_to, &init_resp)) {
                mcpproc_send(&c->proc, -1, "notifications/initialized", NULL, 1);
                sbuf list_resp = {0};
                if (mcpproc_send(&c->proc, 2, "tools/list", NULL, 0) == 0 &&
                    mcpproc_read_response(&c->proc, 2, per_to, &list_resp)) {
                    mcp_digest_tools(s, list_resp.p);
                    rc = 0;
                }
                free(list_resp.p);
            }
            free(init_resp.p);
        }
'''

EDITS = [
    (DEFINE_ANCHOR, DEFINE_NEW),
    (OLD_BLOCK, NEW_BLOCK),
]


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_mcp_handshake_retry.py <mcp.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd MCP handshake retry 已存在，跳过')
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
    print('[patch] agent-httpd MCP handshake retry 已打上（%d 次尝试，5s/15s 退避）'
          % 3)
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
