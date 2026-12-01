#!/usr/bin/env python3
"""Retry a round rejected with HTTP 413 instead of failing it outright (vendored agent-httpd).

agent-httpd/ is vendored and gitignored, so scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent: if the marker `AGENT_413_RETRY`
is already present, nothing changes.

Why: the `chat` route behind the llm-router is a free-tier failover chain, and the
providers on it answer "request too large" (413) when a payload overshoots their
per-minute token budget. That is a *window*, not a malformed request — but
agent_retryable() classified every 4xx except 429 as hard, so the first 413 killed
the round with no retry. Live case 2026-12-01: pse-review finished, the round that
would have shown the user the report died on `[agent] upstream rejected: HTTP 413`,
and the user saw a truncated run instead of the deliverable. The same class also
fires on a small prompt when a provider's TPM budget is already spent, so the size
cap alone (patch_agent_httpd_tool_result_cap.py) cannot cover it: the retry is what
makes the chain usable.

Behaviour added:
  * agent_retryable() retries 413 like 429/quota classes.
  * 413 backs off across a quota window (15s / 40s) and tells the client why.
  * the final-failure message names the size/quota window instead of the generic
    "rejected the request".

Usage: patch_agent_httpd_413_retry.py <path/to/agent.c>
"""
import sys

MARKER = 'AGENT_413_RETRY'

EDITS = [
    # 1) classify 413 as a retryable quota window, next to 429.
    (
        '        return st == 400 || st == 429 || st >= 500;\n',
        '        /* AGENT_413_RETRY: a free-tier provider answers "request too large"\n'
        '         * (413) when the payload overshoots its per-minute token budget, which\n'
        '         * is a capacity window, not a malformed request: the retry re-enters\n'
        '         * the failover chain (another provider) or lands in a fresh window.\n'
        '         * Live case 2026-12-01: one 413 killed the only round that would have\n'
        '         * shown the user the finished weekly review. */\n'
        '        return st == 400 || st == 413 || st == 429 || st >= 500;\n',
    ),
    # 2) back off across the quota window instead of the default 1s/2.5s blip.
    (
        '            if (up_err == UP_ERR_HTTP_BASE + 429) {\n',
        '            if (up_err == UP_ERR_HTTP_BASE + 413 ||\n'
        '                up_err == UP_ERR_HTTP_BASE + 429) {\n',
    ),
    # 3) tell the client which window it is waiting on.
    (
        '            if (out->ok && up_err == UP_ERR_HTTP_BASE + 429) {\n'
        '                char note[96];\n'
        '                snprintf(note, sizeof note,\n'
        '                         "rate limited by upstream, retrying in %.0fs (attempt %d/%d)",\n',
        '            if (out->ok && (up_err == UP_ERR_HTTP_BASE + 413 ||\n'
        '                            up_err == UP_ERR_HTTP_BASE + 429)) {\n'
        '                char note[96];\n'
        '                snprintf(note, sizeof note,\n'
        '                         up_err == UP_ERR_HTTP_BASE + 413\n'
        '                             ? "payload too large for upstream, retrying in %.0fs (attempt %d/%d)"\n'
        '                             : "rate limited by upstream, retrying in %.0fs (attempt %d/%d)",\n',
    ),
    # 4) name the size/quota window on the last attempt instead of "rejected".
    (
        '        } else if (st == 429) {\n'
        '            snprintf(msg, sizeof msg,\n'
        '                     "upstream rate limited (HTTP 429); wait a moment and retry");\n',
        '        } else if (st == 413) {\n'
        '            /* the retries above already crossed two quota windows, so the\n'
        '             * payload itself is the suspect: log the sizes, tell the user\n'
        '             * it is a capacity limit and not a broken config. */\n'
        '            fprintf(stderr, "[agent] upstream rejected payload: HTTP 413 "\n'
        '                            "(tool result or history too large for the gateway)\\n");\n'
        '            snprintf(msg, sizeof msg,\n'
        '                     "upstream could not accept the request size (HTTP 413); retry in a moment");\n'
        '        } else if (st == 429) {\n'
        '            snprintf(msg, sizeof msg,\n'
        '                     "upstream rate limited (HTTP 429); wait a moment and retry");\n',
    ),
]


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_413_retry.py <agent.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd 413 retry 已存在，跳过')
        return 0
    out = src
    for old, new in EDITS:
        if out.count(old) != 1:
            print(
                '[patch] 中止：锚点未唯一命中（%d 次）：%r' % (out.count(old), old[:60]),
                file=sys.stderr,
            )
            return 1
        out = out.replace(old, new)
    with open(path, 'w', encoding='utf-8') as f:
        f.write(out)
    print('[patch] agent-httpd 413 retry 已打上（413 按配额窗口重试，15s/40s 退避）')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
