#!/usr/bin/env python3
"""Keep reasoning_content in stored history, strip it from non-thinking requests (vendored agent-httpd).

agent-httpd/ is vendored and gitignored; scripts/patch_vendored_sources.sh
applies this patch before every build. Idempotent: with the marker
`AGENT_REASONING_ECHO` present it changes nothing.

Why: after a 413 the conversation may switch to deepseek (AGENT_FALLBACK_MODEL), and
deepseek's thinking mode rejects the next turn with HTTP 400 —
`The reasoning_content in the thinking mode must be passed back to the API` — unless
every assistant turn that carried tool_calls also carries reasoning_content. The
free-chain gateways are the exact opposite: they reject the field as `property
'reasoning_content' is unsupported`. Both verified live on 2026-12-01 against the
same body (adding the empty field: deepseek 200 / free chain 400; removing it:
deepseek 400 / free chain 200).

Fix: history is always stored WITH `"reasoning_content":""` on assistant tool_calls
turns (empty is enough — the API only needs the field present), and the wire copy
for a non-thinking model is stripped of that exact fragment at request-build time.
So whichever model each round ends up on, the body matches what that gateway
accepts.

Usage: patch_agent_httpd_reasoning_echo.py <path/to/agent.c>
"""
import sys

MARKER = 'AGENT_REASONING_ECHO'

EDITS = [
    # 1) stored assistant turns always carry the field (thinking gateways need it
    #    present; the wire copy is filtered per model below).
    (
        '    sb_str(m, "{\\"role\\":\\"assistant\\",\\"content\\":null,\\"tool_calls\\":[");\n',
        '    sb_str(m, "{\\"role\\":\\"assistant\\",\\"content\\":null");\n'
        '    /* AGENT_REASONING_ECHO: kept in history for thinking-mode gateways (deepseek\n'
        '     * refuses to continue without it); stripped again for models that reject it. */\n'
        '    sb_str(m, ",\\"reasoning_content\\":\\"\\"");\n'
        '    sb_str(m, ",\\"tool_calls\\":[");\n',
    ),
    # 2) the strip helper, next to the other message helpers.
    (
        '/* Append the assistant tool_calls message + one role:"tool" message per\n',
        '/* AGENT_REASONING_ECHO: drop the exact `,"reasoning_content":""` fragment so\n'
        ' * a strict non-thinking gateway sees the plain OpenAI message shape. Returns\n'
        ' * NULL on OOM (caller then sends the raw buffer, which still works for models\n'
        ' * that tolerate the field) and always sets *out_len. */\n'
        'static char *msgs_strip_reasoning(const sbuf *src, size_t *out_len) {\n'
        '    static const char tok[] = ",\\"reasoning_content\\":\\"\\"";\n'
        '    const size_t tl = sizeof tok - 1;\n'
        '    if (!src || !src->p) { *out_len = 1; return NULL; }\n'
        '    char *out = malloc(src->len + 1);\n'
        '    if (!out) { *out_len = src->len; return NULL; }\n'
        '    size_t o = 0;\n'
        '    for (size_t i = 0; i < src->len;) {\n'
        '        if (src->len - i >= tl && memcmp(src->p + i, tok, tl) == 0) {\n'
        '            i += tl;\n'
        '            continue;\n'
        '        }\n'
        '        out[o++] = src->p[i++];\n'
        '    }\n'
        '    out[o] = \'\\0\';\n'
        '    *out_len = o;\n'
        '    return out;\n'
        '}\n'
        '\n'
        '/* Append the assistant tool_calls message + one role:"tool" message per\n',
    ),
    # 3) build the wire messages from the filtered copy when the model is not
    #    a thinking-mode one.
    (
        '    sb_str(&body, ",\\"messages\\":");\n'
        '    sb_mem(&body, messages->p ? messages->p : "[",\n'
        '           messages->len ? messages->len : 1);\n',
        '    sb_str(&body, ",\\"messages\\":");\n'
        '    /* AGENT_REASONING_ECHO: history keeps reasoning_content; the wire copy\n'
        '     * drops it unless this round asks a thinking-mode model. */\n'
        '    char *msgs_stripped = NULL;\n'
        '    size_t msgs_len = messages->len;\n'
        '    const char *msgs_ptr = messages->p;\n'
        '    if (!(model && strstr(model, "deepseek"))) {\n'
        '        msgs_stripped = msgs_strip_reasoning(messages, &msgs_len);\n'
        '        if (msgs_stripped) msgs_ptr = msgs_stripped;\n'
        '    }\n'
        '    sb_mem(&body, msgs_ptr ? msgs_ptr : "[",\n'
        '           msgs_len ? msgs_len : 1);\n',
    ),
    # 4) free the filtered copy once the body has taken its own copy.
    (
        '    if (body.oom) {\n',
        '    free(msgs_stripped);\n'
        '    if (body.oom) {\n',
    ),
]


def main(argv):
    if len(argv) != 2:
        print('usage: patch_agent_httpd_reasoning_echo.py <agent.c>', file=sys.stderr)
        return 2
    path = argv[1]
    with open(path, encoding='utf-8') as f:
        src = f.read()
    if MARKER in src:
        print('[patch] agent-httpd reasoning_content echo 已存在，跳过')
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
    print('[patch] agent-httpd reasoning_content echo 已打上（存历史 / 按模型过滤线上副本）')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
