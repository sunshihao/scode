# ccpri

`ccpri` 是一个**极简版、可运行**的 Claude Code 风格终端 coding agent。它用约 5,000 行 TypeScript（`src/`）和约 2,600 行测试复刻了参考工程 `claude-code-restored` 中最核心的一条链路：

> 流式调用 Claude → 解析工具调用 → 权限判定 → 执行本地工具 → 把 `tool_result` 回填给模型 → 继续下一轮，直到模型不再调用工具。

核心循环 `src/query.ts` 直接对照参考实现 `claude-code-restored/src/query.ts` 的状态机结构编写；工具、权限、上下文压缩、会话持久化和交互界面则从还原树中按“最小可用”原则抽取。

- 运行时：Node.js 22.18+（直接执行 `.ts`，**无需构建步骤**；开发和测试使用 Node v25.9）
- API：官方 `@anthropic-ai/sdk`（流式 `messages.stream()` + `finalMessage()`，重试与错误类型由 SDK 提供）
- 依赖：仅 `@anthropic-ai/sdk`；开发依赖为 `typescript` 与 `@types/node`
- 默认模型：`claude-opus-5-5`（可用 `--model` / `CCPRI_MODEL` / `ANTHROPIC_MODEL` 覆盖）

## 快速开始

```bash
cd /Users/ssh/HermesWorkspace/cc/ccpri
npm install

export ANTHROPIC_API_KEY="sk-ant-..."     # 或 ANTHROPIC_AUTH_TOKEN / ANTHROPIC_BASE_URL
node src/cli.ts                           # 交互式 REPL
```

也可以安装成命令（`package.json` 已声明 `bin`）：

```bash
npm link
ccpri
```

单次执行（print 模式，不进入交互）：

```bash
# 纯文本输出（默认）
node src/cli.ts -p "总结一下这个仓库的架构"

# JSON 输出：包含 result、session_id、usage、total_cost_usd、terminal 等
node src/cli.ts -p "修复失败的测试" --permission-mode acceptEdits --output-format json

# 管道输入会作为额外上下文附加到 prompt
cat src/query.ts | node src/cli.ts -p "解释这个循环在做什么"
```

恢复会话：

```bash
node src/cli.ts --continue                # 恢复当前目录最近一次会话
node src/cli.ts --resume <session-id>     # 按 id 恢复（也支持 .jsonl 路径）
```

## 功能一览

| 能力 | 说明 |
|---|---|
| Agent 循环 | `query()` 异步生成器：流式文本、`tool_use` 循环、`maxTurns`、取消（AbortSignal） |
| 流式输出 | 文本增量实时显示；JSON 模式仅输出最终结构化结果 |
| 内置工具 | `Read`、`Write`、`Edit`、`Glob`、`Grep`、`Bash` |
| 工具编排 | 连续只读工具并发执行（结果仍按调用顺序回填）；写操作/Bash 串行；每个 `tool_use` 必有对应 `tool_result` |
| 权限系统 | `default` / `acceptEdits` / `plan` / `bypassPermissions`；`allow/deny` 规则；交互式 `y/n/a` 确认 |
| 上下文管理 | 估计 token 数；80% 阈值自动压缩；95% 硬上限拦截；413/prompt-too-long 触发 reactive compact；`/compact` 手动压缩 |
| 输出截断恢复 | `max_tokens` 截断在工具调用中间时不执行工具，自动放大 `max_tokens` 重试（最多 2 次） |
| 过载降级 | HTTP 529/503/502 时切到 `--fallback-model` 重试一次；部分流式文本用 tombstone 丢弃 |
| 会话持久化 | JSONL 追加写入 `~/.ccpri/projects/<slug>/<session-id>.jsonl`；支持 `--continue` / `--resume` |
| 项目指令 | 自动读取祖先目录到 cwd 的 `CLAUDE.md` 与 `.ccpri/CLAUDE.md` 并注入 system prompt |
| 交互体验 | Banner、流式文本、工具调用/结果摘要、权限提示、`/help` `/cost` `/context` `/model` `/permissions` `/compact` `/clear` `/session` `/exit` |
| Prompt caching | 请求顶层携带 `cache_control: {type: "ephemeral"}`；工具列表顺序固定以保证前缀稳定；可用 `--no-prompt-cache` 或 `CCPRI_PROMPT_CACHING=0` 关闭 |

## 工具

所有工具在 `src/tools/` 下，通过 `buildTool()`（`src/tools/types.ts`）注册，默认 **fail-closed**（非只读、默认需要询问权限）。输入用轻量 JSON Schema 校验（`src/tools/schema.ts`），不引入 Zod。

| 工具 | 只读 | 输入 | 行为 |
|---|---|---|---|
| `Read` | 是 | `file_path`, `offset?`, `limit?` | 行号输出；默认最多 2000 行 / 50k 字符；拒绝二进制文件；记录读取状态 |
| `Write` | 否 | `file_path`, `content` | 自动创建父目录；覆盖已存在文件前必须先 `Read` |
| `Edit` | 否 | `file_path`, `old_string`, `new_string`, `replace_all?` | 精确字符串替换；要求唯一匹配（或用 `replace_all`）；要求文件已读且未被外部修改 |
| `Glob` | 是 | `pattern`, `path?` | 支持 `*`、`**`、`?`、`{a,b}`、`[abc]`；跳过 `.git` 与 `node_modules`；最多 200 条 |
| `Grep` | 是 | `pattern`, `path?`, `glob?`, `output_mode?`, `-i`, `-n`, `-A`, `-B`, `-C`, `head_limit?`, `multiline?` | JavaScript RegExp；`files_with_matches` / `content` / `count`；最多 2MB/文件、跳过二进制 |
| `Bash` | 否 | `command`, `timeout?`, `description?` | 非交互 shell（`/bin/bash -c`）；合并 stdout/stderr 与退出码；默认超时 120s、上限 600s；取消/超时会终止整个进程组 |

`Read` 的“已读状态”保存在会话级 `FileState` 中：`Edit`/`Write` 覆盖已存在文件前会检查读取记录与 `mtime/size`，外部修改后会要求重新读取。这是对参考实现中 `readFileState` 与 `checkReadBeforeEdit` 的最小复刻。

## 权限系统

`src/permissions.ts` 中的 `PermissionManager.evaluate()` 按以下顺序判定：

1. **deny 规则**匹配 → 拒绝（优先级最高，`bypassPermissions` 下仍生效）
2. `bypassPermissions` 模式 → 允许
3. `plan` 模式且工具非只读 → 拒绝（同时 `query()` 只把只读工具暴露给模型：`Read`、`Glob`、`Grep`）
4. **allow 规则**匹配 → 允许
5. 工具自身的 `checkPermissions()`：
   - 工作目录内只读工具 → 允许；工作目录外只读 → 询问
   - `default` 模式下写/改文件与 Bash → 询问
   - `acceptEdits` 模式下 cwd 内 `Edit`/`Write` → 允许；cwd 外仍询问
6. 返回“询问”时交给调用方提供的 `canUseTool`：
   - 交互模式：`y/yes` 允许一次、`a/always` 允许并记住**精确规则**（如 `Write(note.txt)`）、其它拒绝
   - 非交互模式（`-p`）：默认拒绝，并在 `tool_result` 中告诉模型可用的 `--allowedTools` 规则或模式

规则语法（`--allowedTools` / `--disallowedTools` / `CCPRI_ALLOWED_TOOLS` / `CCPRI_DISALLOWED_TOOLS`）：

```text
Read                     允许任意 Read
Write(src/generated.txt) 精确到文件（cwd 相对路径或绝对路径）
Edit(src/**)             文件路径 glob
Bash(git status:*)       Bash 前缀规则：匹配 git status 本身或后跟空格参数
Bash(npm test)           精确命令
Bash(git *)              通配符匹配
Write(*)                 任意 Write
```

路径类规则会先做**符号链接规范化**（`canonicalPathForPermission`）：cwd 内指向外部的软链接不会被 `acceptEdits` 自动放行。

## 上下文压缩

实现在 `src/compact.ts`，与会话持久化和 `query()` 配合：

- **自动压缩**：每次请求前估算 `messages + system + tools` 的 token 数。超过 `contextWindow` 的 80% 时，调用当前模型生成摘要，生成一条带 `<context_compaction>` 的 user 消息，并保留最近一段完整消息。
- **安全切点**：`selectRecentTail()` 只在“普通 user 消息”处切分，不会拆散 `tool_use` / `tool_result` 对；保留预算为 `min(15% × contextWindow, 40k)` 估计 token。
- **手动压缩**：`/compact [focus]` 会以摘要替换整个对话（`keepRecentTokens: 0`），并可附带关注点。
- **Reactive compact**：模型返回 prompt-too-long（HTTP 413 或 400 invalid_request_error）时，若尚未尝试过，则压缩后重试一次；否则以 `prompt_too_long` 结束。
- **硬上限**：估算仍超过 `contextWindow` 的 95% 时不再请求模型，返回 `blocking_limit`。
- **思考块处理**：`stripThinkingBlocks()` 在每个新用户回合开始和压缩保留尾部时移除 `thinking` / `redacted_thinking` 块，避免在 system prompt、工具或历史前缀被修改后触发 Claude 的 history-editing check；同一回合内的工具往返则完整保留 thinking 块。压缩摘要请求本身不带工具、不开启缓存。

估算规则：ASCII 约 4 字符/token，非 ASCII 约 1 字符/token；工具 schema 按 JSON 序列化长度估算。实际 token 用量以 SDK 返回的 `usage` 为准（用于 `/cost` 与 `lastContextTokens`）。

## 会话持久化

`src/session.ts` 的 `SessionStore` 把会话追加写入 JSONL：

```text
~/.ccpri/projects/<可读目录名>-<cwd hash>/<session-id>.jsonl
```

记录类型：

```jsonc
{"type":"meta","sessionId":"...","cwd":"...","model":"...","createdAt":"...","version":1}
{"type":"message","ts":...,"message":{"role":"user","content":[...]}}
{"type":"compact","ts":...,"messages":[...],"summary":"...","preTokens":...,"postTokens":...}
{"type":"usage","ts":...,"usage":{...},"model":"..."}
```

回放规则：`message` 追加，`compact` 用快照整体替换当前 history，`usage` 累加到按模型分组的统计。损坏的行会被跳过并记录 warning（如崩溃导致的半行）。`/clear` 会创建新会话文件，旧文件仍可通过 `--resume <old-id>` 打开。

`--continue` 选取当前目录对应 project 下 `mtime` 最新的 `.jsonl`；`--resume <id>` 先查当前 project，再按 id 搜索所有 project（也支持直接给路径）。

## 与参考工程的对应关系

| 参考工程（`claude-code-restored/src/`） | ccpri 对应 | 说明 |
|---|---|---|
| `query.ts`（`query()` / `queryLoop()` / `State` / `Terminal` 思路） | `src/query.ts` | 单回合 async generator；不可变 `QueryParams` + 跨迭代可变 `State`；`stream_request_start`、`text_delta`、`message`、`usage`、`compact`、`system`、`tombstone` 事件；`completed` / `max_turns` / `aborted_streaming` / `aborted_tools` / `model_error` / `blocking_limit` / `prompt_too_long` / `max_output_tokens` / `refusal` 终态 |
| `QueryEngine.ts` / `cli/print.ts`（会话层、print 输出） | `src/agent.ts`、`src/main.ts` | `AgentSession.send()` 负责事件落盘、历史更新、usage 汇总、`RunSummary`；print 模式支持 text/json |
| `Tool.ts`（`buildTool` fail-closed 默认值、`checkPermissions`、`isConcurrencySafe`） | `src/tools/types.ts`、`src/tools/*.ts` | 用 `readOnly` 代替 `isConcurrencySafe`；`checkPermissions` + `permissionSubject` + `summary` |
| `tools.ts` / `services/tools/toolOrchestration.ts` | `src/tools/registry.ts`、`src/query.ts::runToolCalls` | 只读批并发、写操作串行、权限预检顺序进行、结果顺序固定、中止时补齐 `tool_result` |
| `tools/FileReadTool`、`FileWriteTool`、`FileEditTool`、`GlobTool`、`GrepTool`、`BashTool` | `src/tools/{read,write,edit,glob,grep,bash}.ts` | 保留核心语义与输入字段风格，省略图片/PDF/Notebook/MCP/沙箱/分类器等 |
| `utils/permissions/*` | `src/permissions.ts`、`src/tools/shared.ts` | 规则解析/匹配、权限模式、cwd 内外判断、软链接规范化 |
| `services/compact/*` | `src/compact.ts` | 摘要压缩 + reactive compact + 最近尾部保留；未实现 microcompact / context collapse / snip |
| `constants/prompts.ts` + `context.ts` + `memdir/*` | `src/prompt.ts` | 基础 agent 指令、环境上下文、祖先 `CLAUDE.md` / `.ccpri/CLAUDE.md` |
| `history.ts` / 会话存储 | `src/session.ts` | JSONL 追加 + 回放 + resume |
| `screens/REPL.tsx` + `components/*`（Ink UI） | `src/ui/repl.ts`、`src/ui/renderer.ts` | 用 `readline/promises` + ANSI 实现极简 REPL、权限询问与流式渲染，不依赖 React/Ink |
| `services/api/claude.ts`、`withRetry.ts` | `src/api/client.ts`、`src/api/errors.ts` | 官方 SDK 负责流式/重试/错误类；适配为 async generator；过载降级在 `query.ts` 中处理 |

### `query()` 关键流程

```text
query(params) ──> for each turn:
  1. 取当前权限模式下可用工具，组装 apiTools（顺序稳定）
  2. yield stream_request_start
  3. 估算上下文；超过 80% 且有历史 → compactFn 生成摘要 → yield compact
     仍超过 95% → yield error；return blocking_limit
  4. 模型请求 attemptLoop：
       - callModel 是 async generator：每来一个 text_delta 立即 yield
       - AbortSignal 触发 → return aborted_streaming
       - prompt too long 且未重试 → reactive compact → 重试
       - 529/503/502 且有 fallbackModel → 切换模型 → 重试一次
       - 其它错误 → yield system error；return model_error
  5. yield usage（source: "main"）
  6. refusal → 不执行工具；安全地保存文本；return refusal
  7. max_tokens 且含 tool_use → 丢弃截断响应；放大 max_tokens 重试（最多 2 次）
  8. 保存并 yield assistant message（保留 thinking 等原始块）
  9. 无 tool_use → completed（max_tokens 纯文本仅警告；pause_turn 则继续）
 10. 有 tool_use → runToolCalls：
       - 校验输入 → 权限判定（可能调用 canUseTool）→ 执行
       - 只读连续批并发、其它串行；异常/拒绝/中止都转成 tool_result
       - 所有结果合并为一条 user 消息 yield（每个 tool_use 恰好一个 tool_result）
     中止 → return aborted_tools
     下一回合数 > maxTurns → return max_turns
     组装新 State 继续
```

在参考实现的基础上，ccpri 省略了设置系统、hooks、插件/技能、子 agent/团队、任务系统、MCP/LSP、IDE bridge、遥测、图片、`TodoWrite`/`WebFetch`/`WebSearch`、Ink UI、服务端 compaction 与微压缩等；`query.ts` 中原本由 feature flag 控制的分支也不存在。

## 目录结构

```text
ccpri/
├── package.json
├── tsconfig.json
├── README.md
├── src/
│   ├── cli.ts                 # 可执行入口（shebang）
│   ├── main.ts                # 参数解析结果 → print / REPL 路由、resume、权限回调
│   ├── config.ts              # CLI/环境变量解析、默认值、帮助文本
│   ├── types.ts               # 公共类型、QueryEvent、Terminal、Usage
│   ├── agent.ts               # AgentSession：历史、持久化、usage、send/compact/clear
│   ├── query.ts               # 核心 agent loop
│   ├── compact.ts             # 摘要压缩与尾部保留
│   ├── session.ts             # JSONL 会话存储
│   ├── prompt.ts              # system prompt 与 CLAUDE.md 加载
│   ├── permissions.ts         # 权限模式、规则解析与判定
│   ├── messages.ts            # thinking 块剥离
│   ├── tokens.ts              # token 估算
│   ├── models.ts              # 模型上下文/定价表
│   ├── paths.ts               # 路径解析、cwd 判定、realpath 规范化
│   ├── api/
│   │   ├── model.ts           # ModelRequest / CallModel 类型
│   │   ├── client.ts          # Anthropic SDK 流式适配
│   │   └── errors.ts          # 错误分类与用户友好格式化
│   ├── tools/
│   │   ├── types.ts           # Tool / ToolContext / buildTool
│   │   ├── schema.ts          # 轻量 JSON Schema 校验
│   │   ├── shared.ts          # 文件读取状态、权限辅助、输出截断
│   │   ├── registry.ts        # 工具注册、模式过滤、转 API schema
│   │   ├── globMatch.ts       # glob → RegExp
│   │   └── read.ts write.ts edit.ts glob.ts grep.ts bash.ts
│   └── ui/
│       ├── ansi.ts            # 终端颜色
│       ├── renderer.ts        # 交互式/打印式事件渲染
│       └── repl.ts            # REPL、斜杠命令、交互式权限询问
└── test/                      # node:test 测试（含本地 mock Anthropic SSE 的端到端 CLI 测试）
```

## 测试与验证

```bash
npm run typecheck   # tsc --noEmit（TypeScript strict + verbatimModuleSyntax + erasableSyntaxOnly）
npm test            # node --test test/*.test.ts
```

测试共 52 个用例，覆盖：

- `query`：流式文本、工具循环、只读并发/写串行、结果顺序、未知/非法输入、权限询问与记忆、`maxTurns`、流式/工具中止、`max_tokens` 截断恢复、过载降级、reactive/auto compact、硬上限、跨回合 thinking 块剥离/回合内保留
- `tools`：Read 行号/偏移/二进制检测、Write 读前检查、Edit 唯一性/`replace_all`/mtime 失效、Glob、Grep、Bash 退出码/超时/中止、Schema 校验
- `permissions`：规则解析、Bash 前缀规则、glob、模式、软链接逃逸、deny 优先
- `compact`：摘要请求格式、安全切点、thinking 块剥离、失败传播
- `session`：JSONL 回放、`compact` 快照替换、usage 聚合、最新会话、损坏行容错
- `agent`：事件落盘、usage/成本汇总、resume、手动压缩、clear、plan 模式工具过滤
- `cli`（端到端）：通过本地 mock Anthropic SSE 服务器驱动真实 SDK 和子进程，验证流式输出、工具循环、JSON 输出、会话恢复、`--continue`、非交互权限拒绝与 `--allowedTools`、stdin 管道、错误参数退出码
- `renderer` / `config` / `prompt`：渲染摘要、CLI/env 优先级、system prompt 结构

交互式 REPL 也已通过 PTY 脚本验证：Banner、流式回复、`Write` 权限确认、工具执行、`/cost`、`/session`、`/exit` 全流程可用。

## 已知限制与简化

- **工具集合有限**：没有 `TodoWrite`、子 agent、WebSearch/WebFetch、MCP、NotebookEdit、LSP 等。
- **非交互 Bash 不支持交互输入**：stdin 被忽略，等待输入的命令会直到超时被终止。
- **Bash 无沙箱与命令分类器**：只依赖权限规则和 `y/n/a` 确认；`bypassPermissions` 会放行除 deny 规则外的所有命令，请谨慎使用。
- **无 hooks / 设置文件合并**：目前只支持 CLI 参数和环境变量，不读取 `settings.json`。
- **无 Ink UI**：交互界面为单行输入（行尾 `\` 可续行），不支持多行编辑器、图片粘贴、语法高亮与消息回溯滚动。
- **压缩依赖当前模型**：摘要请求与主对话共用同一模型；没有 microcompact / context collapse / snip / 服务端 compaction。
- **token 估算为近似值**：压缩触发基于本地估算，可能早于或晚于真实 tokenizer；API 实际用量以 `usage` 为准。
- **思考配置未暴露**：请求不发送 `thinking` 参数（Opus 5.5 等模型默认启用自适应思考，返回的 thinking 块会被保留/剥离策略处理）；不支持 `output_config.effort`、任务预算、服务端 refusal fallback 或 fast mode。
- **默认 `maxTurns` 为 50**：避免失控循环；传 `--max-turns 0` 可关闭限制。
- **费用为估算**：`/cost` 与 JSON 的 `total_cost_usd` 基于 `src/models.ts` 中的价目表与 cache 倍率（写入 1.25×、读取 0.1×），未知模型显示 unknown。
- **无并发多用户/服务端**：会话文件仅保存在本机 `~/.ccpri`；同一会话文件不要被多个进程同时写入。
