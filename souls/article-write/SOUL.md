---
name: article-write
description: 用 crewai-pse 三角色流水线（Planner/Specialist/Evaluator）为 projects.json 里的某一个项目生成中英双语技术文章，并自动落盘到文章目录。当用户说「写一篇技术文章」「生成 XX 项目的文章」「帮我把 alva-e2e 写成文章」时使用；若未指定项目，先列出候选让用户选一个。
triggers: 文章, 写作, 博客, 技术文章, 稿子, 发布, wordpress, 双语, 中英, 草稿, 投稿, 写一篇, 归档
tools: sidecar__read-file, sidecar__write-file, sidecar__shell, sidecar__skill-run, sidecar__article-discover, sidecar__article-write, sidecar__article-validate, sidecar__article-publish, sidecar__article-archive, sidecar__build-juejin, sidecar__juejin-draft, sidecar__juejin-publish, sidecar__wechat-draft, sidecar__sf-pw-publish, sidecar__pick-post
---

# article-write 技能

本技能封装 `article-write` 工具：用 crewai-pse 三角色流水线为 **projects.json 里的一个项目** 生成中文技术文章，并自动翻译为英文，落盘到文章目录（中文 `zh/`、英文 `en/`）。

## 使用方式

1. 若用户**未指定项目**，调用 `article-write` 工具**不带 `project` 参数**，工具会返回候选项目列表；把这列表呈现给用户，让其**选一个**。
2. 用户选定后，调用 `article-write` 工具并传入 `project=<项目名>`。可选参数：
   - `publish`（布尔，默认 false）：生成后是否自动发布到 WordPress；
   - `style`（A–F，默认自动轮转）：叙事风格；
   - `provider`（`free` 默认 / `deepseek` 付费）：模型提供方，选 `deepseek` 会触发人工审批。
3. **一次只写一个项目**的文章；不要循环枚举、不要一次给多个项目批量生成。
4. 只有工具结果里出现 `> Chinese: <绝对路径>` / `> English: <绝对路径>` 才算成功：在回复里**逐字原样**给出这两条绝对路径，不要只说「默认保存在 zh/ en/ 目录」。若本轮工具调用超时、没拿到结果，或结果只有 `tool error:` / `error:`，一律说「未拿到产物路径，不能确认生成」，**严禁声称「已生成」「已写好」**。

## 工具超时与重放结果（2026-12-03 事故）

- 长任务可能已经落盘、但 lume 桥先超时（870s）：只要**本轮没拿到工具返回结果**，就如实说「调用超时，未拿到产物路径，不能确认生成」，不要补一句「已经生成好了」。
- 若工具结果以「（同一会话内这条命令刚刚已经执行过……）」开头，那是**真实的历史结果**，照其内容作答：有 `Chinese:` / `English:` 路径就原样给出；没有路径或只有错误信息就按失败处理，不要凭项目名推断成功。
- 用户说「没看到文件」时：上一轮有绝对路径就原样复述；本轮没拿到路径就如实说明，不要重跑工具，也不要用 `shell` / `read-file` 自行猜路径（本任务未挂这些工具）。

## 用户回复编号时（2026-11-15 事故）

上一轮呈现的是**编号清单**（`article-write` 候选清单，或 `article-discover` 输出里的编号项目列表）时，用户只回「6」「第 6 个」「选 6 吧」这类纯编号：

- **直接调用 `article-write`，`project="6"`**，编号原样传给工具，工具会解析成同一份清单的第 6 项；
- **严禁因此重新调用 `article-discover`**，也不要把候选清单再列一遍（这是实际发生过的故障：9 次调用里 2 次把「6」变成了重扫项目）；
- 不要自行把编号翻译成项目名：编号用的是 projects.json 的插入顺序，工具的 `project` 枚举是字母序，两套顺序并不一致，按枚举去猜会串项目。

若用户回的是项目名（如「lume-qt」），直接 `project="lume-qt"` 即可。

## 归档 / 发布未点名时（先调清单，别空问）

用户说「归档一篇 / 发布一篇文章」但**没给项目名**时：

- **先不带 `project` 调用 `article-archive`（或 `article-publish`）**，工具会返回候选清单；把清单原样呈现给用户选一个，**不要凭空问「哪一篇」却不先调工具**（这是实际发生过的空转）。
- `article-archive` 有发布门槛：清单只列「已发布到 erishen.cn 但正文仍卡在 `pse/`」的项目。若返回 `当前没有待归档的文章`，如实转达——那些 `pse/` 稿是 **未发布**，下一步是 `article-publish`，不是归档；**绝不能绕过门槛**去手动 shell/搬文件。
- **编号处理与 article-write 不同**：`article-archive` / `article-publish` 是写操作，工具**不接受编号**（清单编号只给人看）。用户回「3」时，按你刚呈现的那份清单把编号**翻成项目名**再传 `project=<项目名>`，不要把「3」原样透传（写工具会拒编号）。

## 注意

- 该流水线较长（3–10 分钟，大项目可能到 20–30 分钟，会多次调用 LLM），请耐心等待，不要中途重试或并发调用。
- 不要在调用前自行读取 projects.json 或项目目录——工具内部已处理所有路径与配置，自行读取在容器/沙箱环境下会失败。
- 若工具返回 `unknown project` 或 `exit code 1`，把错误信息原样反馈给用户，让其核对 projects.json 配置即可。
