#!/usr/bin/env python3
"""Give a rate-limited round one last chance on AGENT_FALLBACK_MODEL.

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent (marker `AGENT_429_FALLBACK`).

Why: the 413 path already hops models once, but 429 did not — it just burned
three attempts (15s + 40s backoff) and ended the *entire turn*. Measured
2026-07-31/2026-12-02 on the free tier: a 23.9KB body drew 429 three times in a
row while the same shape had returned 200 minutes earlier, i.e. the free pool
is capacity-limited per model, not per payload. Hopping to the fallback model
carries the round instead of throwing the user's answer away.
"""
import sys

MARKER = 'AGENT_429_FALLBACK'

LOOP_OLD = '''        for (int attempt = 1; attempt <= AGENT_UPSTREAM_ATTEMPTS; attempt++) {'''

LOOP_NEW = '''        for (int attempt = 1;
             attempt <= AGENT_UPSTREAM_ATTEMPTS + used_fallback_model;
             attempt++) {'''

BREAK_OLD = '''            if (rc == 0 || !agent_retryable(up_err) ||
                attempt == AGENT_UPSTREAM_ATTEMPTS)
                break;'''

BREAK_NEW = '''            /* AGENT_429_FALLBACK: a size/rate rejection on the final attempt
             * is not the end of the round if a second model is still unused -
             * capacity is per model, so that model is a different deficit. */
            int size_or_rate = up_err == UP_ERR_HTTP_BASE + 413 ||
                               up_err == UP_ERR_HTTP_BASE + 429;
            int last_chance = attempt >= AGENT_UPSTREAM_ATTEMPTS + used_fallback_model;
            if (rc == 0 || !agent_retryable(up_err) ||
                (last_chance && !(size_or_rate && !used_fallback_model)))
                break;'''

SWITCH_OLD = '''            if (up_err == UP_ERR_HTTP_BASE + 413 && !used_fallback_model) {'''

SWITCH_NEW = '''            /* 413 当场换（体量不会自己变小）。429 先等一个 15s 窗口，
             * 第二个还撞就换：免费档的窗口是分钟级的，三次退避 15+40s
             * 会把这个回合拖到两三分钟，用户感知就是"卡死"。 */
            if ((up_err == UP_ERR_HTTP_BASE + 413 ||
                 (up_err == UP_ERR_HTTP_BASE + 429 && attempt >= 2)) &&
                !used_fallback_model) {'''

LOG_OLD = '''                    fprintf(stderr, "[agent] payload rejected (HTTP 413); "
                                    "retrying on fallback model %s\\n", fb);'''

LOG_NEW = '''                    fprintf(stderr, "[agent] upstream refused (HTTP %d); "
                                    "retrying on fallback model %s\\n",
                            up_err - UP_ERR_HTTP_BASE, fb);'''

NOTE_OLD = '''                        snprintf(fbn, sizeof fbn,
                                 "free tier refused this payload, switching to %s "
                                 "for this round (attempt %d/%d)",
                                 fb, attempt + 1, AGENT_UPSTREAM_ATTEMPTS);'''

NOTE_NEW = '''                        snprintf(fbn, sizeof fbn,
                                 up_err == UP_ERR_HTTP_BASE + 413
                                     ? "free tier refused this payload, switching to %s "
                                       "for this round (attempt %d/%d)"
                                     : "free tier rate limited this round, switching to %s "
                                       "for this round (attempt %d/%d)",
                                 fb, attempt + 1,
                                 AGENT_UPSTREAM_ATTEMPTS + used_fallback_model);'''

NOTE_DENOM_OLD = '''                         backoff_ms / 1000.0, attempt + 1, AGENT_UPSTREAM_ATTEMPTS);'''

NOTE_DENOM_NEW = '''                         backoff_ms / 1000.0, attempt + 1,
                         AGENT_UPSTREAM_ATTEMPTS + used_fallback_model);'''

EDITS = [
    (LOOP_OLD, LOOP_NEW),
    (BREAK_OLD, BREAK_NEW),
    (SWITCH_OLD, SWITCH_NEW),
    (LOG_OLD, LOG_NEW),
    (NOTE_OLD, NOTE_NEW),
    (NOTE_DENOM_OLD, NOTE_DENOM_NEW),
]


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_429_fallback.py <agent.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd 429 fallback 已存在，跳过')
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
    print('[patch] agent-httpd 429 fallback 已打上')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
