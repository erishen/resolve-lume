#!/usr/bin/env python3
"""Retry a payload-rejected round on a fallback model (vendored agent-httpd).

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent: with the marker
`AGENT_413_FALLBACK` present it changes nothing.

Why: the free-tier `chat` chain behind the llm-router accepts roughly 20KB per
request. Two things routinely cross that line on this deployment — a full tool
catalog (the unscoped task exposes 86 schemas, ~42KB on its own) and a tool
result that carries a report. Neither is a bug in the request: the chain simply
has no headroom. Retrying the same body on the same chain reproduced HTTP 413
three times in a row (2026-12-01, captured 56,816-byte body, replayed
deterministically), while the same conversation without the tool schemas went
through in 4s. Waiting cannot fix a payload that is structurally too large.

Fix: when a round is rejected with 413 and AGENT_FALLBACK_MODEL is set, the next
attempt asks for that model (capacity is per-model, so the body no longer needs
to shrink) and skips the quota-window wait. Nothing is dropped from the
conversation and the user still gets the answer: free by default, paid only for
the rounds the free tier structurally cannot take.

Usage: patch_agent_httpd_413_fallback_model.py <path/to/agent.c>
"""
import sys

MARKER = 'AGENT_413_FALLBACK'

EDITS = [
    # 1) per-conversation state: which model this round asks for, and whether
    #    the fallback has already been spent (one switch, not per attempt).
    (
        '    int nudges = 0;\n',
        '    int nudges = 0;\n'
        '    /* AGENT_413_FALLBACK: request-level model override plus a one-shot\n'
        '     * escape hatch for payloads the free tier structurally rejects. */\n'
        '    const char *round_model = req->model[0] ? req->model : NULL;\n'
        '    int used_fallback_model = 0;\n',
    ),
    # 2) send round_model instead of the raw request override.
    (
        'req->model[0] ? req->model : NULL);',
        'round_model);',
    ),
    # 3) track whether this attempt is the one that just switched models.
    (
        '        int rc = 0, up_err = 0;\n',
        '        int rc = 0, up_err = 0, fresh_fallback = 0;\n',
    ),
    # 4) on 413, swap to the fallback model before the next attempt.
    (
        '            round_free(&rs);\n'
        '            /* Backoff between tries: an upstream that is rolling-restarting\n',
        '            round_free(&rs);\n'
        '            /* AGENT_413_FALLBACK: a payload the chain cannot carry at all\n'
        '             * (tool catalog + tool result + history). Switch models once\n'
        '             * rather than replay the same body into the same limit. */\n'
        '            if (up_err == UP_ERR_HTTP_BASE + 413 && !used_fallback_model) {\n'
        '                const char *fb = getenv("AGENT_FALLBACK_MODEL");\n'
        '                if (fb && *fb && model_allowed(fb) &&\n'
        '                    (!round_model || strcmp(fb, round_model) != 0)) {\n'
        '                    fprintf(stderr, "[agent] payload rejected (HTTP 413); "\n'
        '                                    "retrying on fallback model %s\\n", fb);\n'
        '                    round_model = fb;\n'
        '                    used_fallback_model = 1;\n'
        '                    fresh_fallback = 1;\n'
        '                    if (out->ok) {\n'
        '                        char fbn[128];\n'
        '                        snprintf(fbn, sizeof fbn,\n'
        '                                 "free tier refused this payload, switching to %s "\n'
        '                                 "for this round (attempt %d/%d)",\n'
        '                                 fb, attempt + 1, AGENT_UPSTREAM_ATTEMPTS);\n'
        '                        sse_event(out, "note", fbn);\n'
        '                    }\n'
        '                }\n'
        '            }\n'
        '            /* Backoff between tries: an upstream that is rolling-restarting\n',
    ),
    # 5) a fresh model has its own budget: no need to wait out the free window.
    (
        '            int backoff_ms;\n',
        '            int backoff_ms;\n'
        '            if (fresh_fallback) {\n'
        '                /* capacity is per model, so the wait that exists to\n'
        '                 * outlive a rate window would only delay the answer */\n'
        '                backoff_ms = 1000;\n'
        '            } else\n',
    ),
]


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_413_fallback_model.py <agent.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd 413 fallback model 已存在，跳过')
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
    print('[patch] agent-httpd 413 fallback model 已打上（AGENT_FALLBACK_MODEL）')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
