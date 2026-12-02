#!/bin/sh
# 幂等地修补 vendored 源码（agent-httpd/ 与 lume-core/ 不入库，make vendor/bootstrap
# 会用上游源码覆盖本地改动，所以需要这个脚本在每次 build 前把本地必要的补丁打回去）。
#
# 各步互相独立：任一处「已打」都不影响其余步继续检查；上游原文若变，断言
# 会直接报错中止而不是静默漏打。清单（按执行顺序）：
#   1) lume-core builtins_http.c：HTTP_MAX_TIMEOUT_MS 600000 → 1200000。
#      原因：.lume 桥（lume-tools/sidecar_ro.lume）用 http_post 调宿主 sidecar，
#      pse-review / article-write 这类多智能体任务实测 7-12 min，10 min 的封顶会让
#      「报告已经写盘、桥却先 abort」，agent 收到 502 看不到结果（2026-11-09 实录）。
#      上限只约束调用方允许传的最大值，实际仍由 opts.timeout 决定（桥自己用 870s，
#      小于 agent-httpd 的 MCP_CALL_TIMEOUT 900s，让桥先失败并回可读错误）。
#   2) agent-httpd mcp.c：MCP tools/call 没有 metadata 通道，把 chat 请求的
#      sessionId 作为 "_lume_session" 塞进 arguments，sidecar 据此把审批提示 /
#      进度帧路由到发起调用的那个会话（并发对话不再互相串台）。
#   3) agent-httpd agent.c：ReAct 循环的 studio 式护栏（只把工具调用写成正文、
#      只描述计划、工具跑完哑火时不再直接收尾）。
#   4) lume-core：单个工具描述上限 160B → 1024B（99 工具面下相近名字靠一句话
#      分不开，模型只能猜）。
#   5) agent-httpd：把「写成正文的工具调用」解析出来并派发，而不是回给用户。
#   6) agent-httpd：MCP 单工具 deny 名单（MCP_TOOL_DENY），git 那台只留 9 个。
#   7) agent-httpd agent.c：超时报错带上实际预算 LLM_TIMEOUT（"upstream timeout
#      (120s)"），秒数与 curl --max-time 同源，便于区分「模型慢」和「网关坏」。
#   8) agent-httpd agent.c：最后一轮留给答案——预算耗尽时不再带工具 schema，
#      模型一直调工具也不会以「本轮没有产生回答」收场（2026-11-10 实录）。
#   9) agent-httpd agent.c：把 per-request tools 白名单从「只过滤 schema」升级成
#      执行层硬边界（dispatch / salvage / nudge 三处统一过滤），并让「工具跑完后
#      正文里复述工具调用行」不再触发续推循环（2026-11-12 审计）。
#  10) agent-httpd agent.c：工具结果进模型上下文的硬上限（AGENT_TOOL_RESULT_MAX，
#      默认 6000B，UTF-8 安全截断 + 可读标记）。原因：结果会整段落进下一轮请求体，
#      免费档「chat」链路对超大请求回 HTTP 413，那一轮答复直接丢失（2026-12-01 实录：
#      pse-review 写完 20KB 周报，模型回读同一文件，用户等到的是 413 而非报告）。
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

# ---- 1) lume-core: http_post 超时封顶 10 min → 20 min ------------------------
SRC="$ROOT/lume-core/src/builtins_http.c"
OLD='#define HTTP_MAX_TIMEOUT_MS  600000L'
NEW='#define HTTP_MAX_TIMEOUT_MS  1200000L'

if [ ! -f "$SRC" ]; then
  echo "[patch] 跳过：$SRC 不存在（先 make vendor）"
elif grep -q "$NEW" "$SRC"; then
  echo "[patch] lume-core http timeout 已是 20 min，无需修补"
elif ! grep -q "$OLD" "$SRC"; then
  echo "[patch] 警告：$SRC 里没有预期的 ${OLD}，上游可能已改过；请人工确认" >&2
else
  # 用 python 做字节级替换，避免 BSD sed -i 的可移植问题
  python3 - "$SRC" "$OLD" "$NEW" <<'PY'
import sys
p, old, new = sys.argv[1], sys.argv[2], sys.argv[3]
s = open(p, encoding='utf-8').read()
assert s.count(old) == 1, s.count(old)
open(p, 'w', encoding='utf-8').write(s.replace(old, new))
PY
  echo "[patch] lume-core http timeout 已放宽到 20 min（600s → 1200s）"
fi

# ---- 2) agent-httpd: 把 chat sessionId 带进 MCP 工具入参 --------------------
MC="$ROOT/agent-httpd/src/agent/mcp.c"
if [ -f "$MC" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_session.py" "$MC"
else
  echo "[patch] 跳过：$MC 不存在（先 make vendor）"
fi

# ---- 3) agent-httpd: ReAct 循环的 studio 式护栏 -----------------------------
# 模型只把工具调用写成正文（或只描述计划、或工具跑完哑火）时，C 循环原先直接
# 当最终答案收尾；这里补 4 KiB 的 round 文本留存 + 两次有界续推，并把「参数
# 写成正文 JSON」识别出来，再对未知工具名给出候选（small model 自纠）。
AH="$ROOT/agent-httpd"
if [ -d "$AH" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_guards.py" "$AH"
else
  echo "[patch] 跳过：$AH 不存在（先 make vendor）"
fi

# ---- 4) lume-core: 单个工具描述上限 160B → 1024B -----------------------------
# ToolRec.desc[161] 是「工具只能带一句话」的真正天花板（bridge_mcp.c 原样把该
# 字段当 MCP description 发出）。99 工具面下，juejin-draft/juejin-publish、
# shell/make 这类相近名字靠一句话分不开，模型只能猜。
# ---- 5) agent-httpd: 把「写成正文的工具调用」捞回来执行 ----------------------
# 小模型偶尔把 {"name":..,"arguments":..} 当正文发出来。只催它重发，它可能
# 一直重犯，最后把那截 JSON 当答案回给用户。这里直接解析并派发这一次调用。
if [ -d "$AH" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_salvage.py" "$AH"
else
  echo "[patch] 跳过：$AH 不存在（先 make vendor）"
fi

LC="$ROOT/lume-core"
if [ -d "$LC" ]; then
  python3 "$ROOT/deploy/patch_lume_core_tool_desc.py" "$LC"
else
  echo "[patch] 跳过：$LC 不存在（先 make vendor）"
fi

# ---- 6) agent-httpd: MCP 单工具 deny 名单（MCP_TOOL_DENY） --------------------
# MCP_ALLOW 只能整台服务器开关；git 那台注册 28 个工具，agent 只需要 9 个
# （status/diff/log/show/blame/branch/remote/add/commit）。其余注册进来只是
# 让模型多 19 个相近名字可猜，副作用型能力本来也走 shell + 人工审批。
if [ -d "$AH" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_mcp_tool_filter.py" "$AH"
else
  echo "[patch] 跳过：$AH 不存在（先 make vendor）"
fi

# ---- 7) agent-httpd: 超时报错带上实际预算 ------------------------------------
# 原先只报一句 "upstream timeout"，用户分不清「模型慢、该调大 LLM_TIMEOUT」和
# 「网关坏了」。改成 "upstream timeout (120s)"，秒数与 curl --max-time 同源。
if [ -f "$ROOT/agent-httpd/src/agent/agent.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_timeout_message.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
  python3 "$ROOT/deploy/patch_agent_httpd_final_round.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/agent.c 不存在（先 make vendor）"
fi

# ---- 9) agent-httpd: 白名单执行边界 + 复述工具调用的收敛 ---------------------
# 必须排在 3/5/7/8 之后：本补丁的锚点是那些补丁改完之后的 agent.c 文本。
# 缺了它，pin 任务只是提示——全局 g_tools 仍可被正文打捞的调用名穿透执行。
if [ -f "$ROOT/agent-httpd/src/agent/agent.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_tool_scope.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/agent.c 不存在（先 make vendor）"
fi

# ---- 10) agent-httpd: 工具结果进模型上下文的硬上限（防免费网关 413） ----------
# 工具结果会整段落进下一轮请求体。免费档「chat」链路上一个 20KB 的 read 就能把
# 请求撑到上游回 413，而那一轮通常是「拿到结果后写给用户看」的唯一一轮：报告已经
# 落盘，用户却什么都看不到（2026-12-01 实录）。截断 + 让模型分页读取，比事后重试省。
# 排在最后：锚点是 3/5/7/8/9 全部改完后的 agent.c 文本。
if [ -f "$ROOT/agent-httpd/src/agent/agent.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_tool_result_cap.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/agent.c 不存在（先 make vendor）"
fi

# ---- 11) agent-httpd: 413 不再直接判死，按配额窗口重试（同 429 待遇） -------
# 免费档链路对「超预算的请求」回 413（是按分钟窗口的容量限制，不是请求本身错），
# 但 agent_retryable 只给 429/5xx/400 重试，第一个 413 就把整轮打死——哪怕这一轮
# 正是拿到报告后写给用户看的那一轮。重试期间退避 15s/40s 跨过窗口，
# 下一次多半被 llm-router 换到另一个供应商。
if [ -f "$ROOT/agent-httpd/src/agent/agent.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_413_retry.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/agent.c 不存在（先 make vendor）"
fi

# ---- 12) agent-httpd: 413 兜底换模型（AGENT_FALLBACK_MODEL） ----------------
# 免费档链路对请求体的上限约 20KB，而「86 个工具 schema」单独就 42KB、一份报告
# 级工具结果也会撞线：同一份请求体重试三次都是 413（2026-12-01 抓包复现），
# 因为容量是按模型算的，不是按等待时间算的。于是 413 时换兜底模型再跑一轮，
# 内容一个字不丢；不撞线就完全不花钱。
if [ -f "$ROOT/agent-httpd/src/agent/agent.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_413_fallback_model.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/agent.c 不存在（先 make vendor）"
fi

# ---- 13) agent-httpd: thinking 模型需要回传 reasoning_content ---------------
# 413 兜底换到 deepseek 后，下一轮直接 400（thinking 模式要求把上一轮 assistant
# 的 reasoning_content 带回来）；而免费链路反过来把该字段判为「不支持」。所以
# 只对 deepseek 类模型补一个空字段：两边都实测过（2026-12-01）。
if [ -f "$ROOT/agent-httpd/src/agent/agent.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_reasoning_echo.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/agent.c 不存在（先 make vendor）"
fi

# ---- 14) agent-httpd: 工具 schema 总字节预算（AGENT_TOOLS_MAX_BYTES） ------
# 免费档一次请求约 20KB，而工具 schema 每个 300-1500B：不设空白名单的任务
# 会把 86 个 schema（约 42KB）一次塞进去，开场就超线。现在按调用方给的顺序
# （soul 的 tools: 与 general 的优先级表）取，超出预算的不暴露、仍可按名调用。
if [ -f "$ROOT/agent-httpd/src/agent/tools.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_tools_budget.py" \
    "$ROOT/agent-httpd/src/agent/tools.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/tools.c 不存在（先 make vendor）"
fi

# ---- 15) agent-httpd: MCP 握手被拒时退避重试（AGENT_MCP_RETRY） --------------
# 5 个 HTTP MCP 服务共用一个会话上限（MCP_GW_MAX_SESSIONS）；后端每次重启都开
# 新会话，旧会话没回收时 initialize 直接回 "gateway: too many sessions"。只握
# 一次的话整个进程都没有 fs/git/fetch/memory/think（工具从 79 静默掉到 47）。
if [ -f "$ROOT/agent-httpd/src/agent/mcp.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_mcp_handshake_retry.py" \
    "$ROOT/agent-httpd/src/agent/mcp.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/mcp.c 不存在（先 make vendor）"
fi

# ---- 16) agent-httpd: 预算不足时降级描述而不是删工具（AGENT_TOOLS_COMPACT） --
# 79 个工具全注册后，general 的 26 项 allow-list 全量 schema 要 19,259B；
# 10KB 预算直接把 git/fetch/make/capabilities/article-write 全裁掉 = 模型看不到
# 就等于没这个能力。改成：装不下时把描述裁到 96 字节（参数照留），再装不下才丢。
if [ -f "$ROOT/agent-httpd/src/agent/tools.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_tools_compact.py" \
    "$ROOT/agent-httpd/src/agent/tools.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/tools.c 不存在（先 make vendor）"
fi

# ---- 17) agent-httpd: 每次请求打一行 schema 发射量（AGENT_TOOLS_LOG） --------
# 两次"工具用不了"（预算裁掉 / MCP 没注册）只能靠抓包区分，加一行日志省掉代理。
if [ -f "$ROOT/agent-httpd/src/agent/tools.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_tools_emit_log.py" \
    "$ROOT/agent-httpd/src/agent/tools.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/tools.c 不存在（先 make vendor）"
fi

# ---- 18) agent-httpd: 白名单里查不到的名字打日志（AGENT_TOOLS_DEBUG） --------
# 精确 strcmp 匹配，改名/前缀错/对应 MCP 服务没起来都会静默少一个工具。
if [ -f "$ROOT/agent-httpd/src/agent/tools.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_tools_debug.py" \
    "$ROOT/agent-httpd/src/agent/tools.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/tools.c 不存在（先 make vendor）"
fi

# ---- 19) agent-httpd: 单请求内工具输出总量预算（AGENT_HISTORY_TOOL_BUDGET） ----
# AGENT_TOOL_RESULT_MAX 只管单条结果，messages 是跨轮追加的：5 轮通用任务会带着
# 11KB 历史工具输出 + 4KB system + 4.5KB schema，21.5KB 起就随机撞 413/429。
# 超出 AGENT_HISTORY_TOOL_MAX（默认 10000）之后的旧结果压成一行提示，最新的仍全留。
if [ -f "$ROOT/agent-httpd/src/agent/agent.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_history_budget.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
else
  echo "[patch] 跳过：agent-httpd/src/agent/agent.c 不存在（先 make vendor）"
fi

# ---- 20) agent-httpd: 429 用尽后借用兜底模型再试一次（AGENT_429_FALLBACK） ----
# 413 已会切模型，429 不会：三次 15s/40s 退避后直接丢掉整轮答复。免费档配额是
# 按模型算的，换个模型等于换一份额度，比把用户的问题扔掉强。
if [ -f "$ROOT/agent-httpd/src/agent/agent.c" ]; then
  python3 "$ROOT/deploy/patch_agent_httpd_429_fallback.py" \
    "$ROOT/agent-httpd/src/agent/agent.c"
fi
