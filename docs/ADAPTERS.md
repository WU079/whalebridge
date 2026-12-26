# 运行时适配器与 Agent 注册表

> 从 1.7.0 起，鲸桥不再把「有哪些 Agent」写死在代码里。
> 成员身份在 `agents` 表里，唤醒、超时、用量与会话回收交给 `src/adapters/` 的运行时适配器。
> 内置三端（DSH / Codex / Antigravity）是第一批迁移过来的实现，行为与 1.6.0 相同。

## 1. 两个概念

| 概念 | 是什么 | 放在哪 |
|---|---|---|
| **成员（agent）** | 用户看得到、可以改名的协作者：`id`、显示名、`@handle`、角色、头像、启用状态、默认模型与超时 | `agents` 表 |
| **运行时（runtime adapter）** | 「怎么把这条消息变成一个真实的 Agent 回合」：找程序、拼命令、跑进程、解析用量、记会话、支持哪些权限档 | 代码内注册表 `src/adapters/index.mjs` |

- 旧数据里的 `dsh` / `codex` / `antigravity` 三个成员 id 保持不变，`runtime` 默认等于成员 id。
- 同一个 runtime 可以被多个成员复用（例如再建一个 `codex-review` 成员，`runtime: "codex"`）。
- 运行时是代码，不是从磁盘动态加载的插件；要支持一个新编辑器/CLI，就加一个 adapter 文件并在注册表里登记。

## 2. 数据模型（schema v12）

`agents` 表新增三列（对旧库只做 `ALTER TABLE ... ADD COLUMN`，不重写已有数据）：

| 列 | 类型 | 含义 |
|---|---|---|
| `runtime` | `TEXT` | 适配器 id；旧行的 `kind='agent'` 记录迁移时回填为自身 `id` |
| `enabled` | `INTEGER NOT NULL DEFAULT 1` | 0 = 已停用。停用只影响能否被派活 / 唤醒 / 选为评审人，历史任务与统计仍保留 |
| `settings` | `TEXT NOT NULL DEFAULT '{}'` | 这个成员的默认设置 JSON |

`settings` 目前认两个字段：

```json
{ "model": "provider/model-id", "timeoutMs": 600000 }
```

- `model`：没套团队模板（或模板里没填模型）时使用的默认模型；格式同团队模板的模型 ID 校验。
- `timeoutMs`：1000–3600000 之间的整数（毫秒）；不填沿用运行时的默认值与环境变量。
- **机器路径（exe、凭据补丁）不进数据库也不进仓库**：继续走环境变量（`WHALE_DSH_EXE` 等）与数据目录里已 gitignore 的 `wake.local.json`。这两类东西跟着机器走，不跟着成员走。

迁移原则：`CREATE TABLE IF NOT EXISTS` 保留、`ALTER TABLE` 只加列、种子沿用 `ON CONFLICT DO NOTHING`。用户改过的显示名、handle、角色简介、integrations 的 notes 一个都不能被种子覆盖。

## 3. 注册表

`src/adapters/index.mjs` 导出：

- `getAdapter(runtimeId)` → adapter 或 `null`
- `adapterForAgent(agentRow)` → 用 `agent.runtime || agent.id` 查适配器
- `ADAPTER_LIST` / `runtimeCatalog()` → 给 UI 用的元数据（不含函数）

新增成员时 `runtime` 必须命中注册表；唤醒时找不到适配器会得到一句可读的失败原因，不会抛 500。

## 4. 适配器契约

```js
{
  id: 'codex', name: 'Codex', short: 'Codex',
  summary: '一句话描述（UI / 接入向导用）',
  mode: 'sync' | 'dispatch',   // sync = 等这一回合跑完；dispatch = 派发后先返回，晚点核对回帖
  usage: true | false,          // 是否能给出可信的 token 用量
  session: true | false,        // 是否记录会话 / 续聊标识
  toolModes: ['host', 'read-only', 'workspace-write'],  // 允许的权限档位；只能 host 的运行时如 Antigravity

  defaultTimeoutMs: 600000,
  timeoutEnv: 'WHALE_WAKE_CODEX_TIMEOUT_MS',
  globalTimeout: true,          // 是否也吃 WHALE_WAKE_TIMEOUT_MS 这个全局兜底
  setup: 'dsh' | 'codex' | 'antigravity' | 'stdio',  // 接入向导展示哪种说明

  // 可选
  promptHint: '追加到唤醒提示词末尾的运行时专属提示（例如 DSH 的工具前缀）',
  createMeter?(),               // 返回 { push(chunk), finish() -> {usage?, sessionId?} }，只有带任务步骤的运行才会启用
  recordSession?(db, taskId, sessionId),  // 结束时登记会话（DSH 用它关联原生会话）
  probe(agent, ctx),            // → { ready, detail }：本机能不能拉起这个运行时（UI 探测用）

  async run(prompt, ctx)        // → { status: 'done'|'dispatched'|'failed', detail, usage? }
}
```

`ctx` 由唤醒管理器组装（`src/wake.mjs` 的 `drain`）：`agent`（完整成员行）、`policy`（这次运行冻结的模板配置，含 `model` / `tools` / `rates`）、`meter`、`jobs`、`root`、`workspace`（这次运行的专属工作树）、`signal`、`maxDepth`、`dataDir`、`conversations`、`timeoutMs`、`runtime`。

约定：

- `run` 的 `status` 只能是 `done` / `dispatched` / `failed`；`detail` 是一行干净的文字，**不能把进程原文整段转发进频道**。
- 超时、中止、失败由适配器翻译成可读原因；`wake.mjs` 统一写 `wake_jobs`、发系统消息、记 activity。
- 用量由适配器解析（`ctx.meter` 或直接返回 `usage: {tokensIn, tokensOut}`），`wake.mjs` 统一调 `saveUsage`；没有就显示「—」，不估算、不编造。
- 会话 id 的登记通过 `recordSession`，不在 `wake.mjs` 里判断「是不是 DSH」。
- 提示词里的「其他成员」、@ 补全、评审人、模板、记分卡都从 `agents` 表实时读取。
- 测试可给 `createWakeManager` 注入 `runner`，完全不经过内置适配器（现有测试都这么做）。没注入时 `defaultRun` 按 `adapterForAgent` 找适配器。

## 5. 内置运行时（1.9.0）

| runtime | mode | usage | session | 工具权限档 | 默认超时 | 环境变量 |
|---|---|---|---|---|---|---|
| `dsh` | sync | 有（`--json` 的 `step_end` 事件） | 有（`session` 事件 → `dsh_links`） | host / read-only / workspace-write | 600000 ms | `WHALE_WAKE_DSH_TIMEOUT_MS` |
| `codex` | sync | 有（`turn.completed` 事件） | 无 | host / read-only / workspace-write | 600000 ms | `WHALE_WAKE_CODEX_TIMEOUT_MS` |
| `antigravity` | dispatch | 无（显示「—」） | 有（每个 task / 频道复用对话） | 仅 host（桌面端说了算） | 25000 ms | `WHALE_WAKE_ANTIGRAVITY_TIMEOUT_MS`，不吃全局 |
| `opencode` | sync | 有（`step_finish` 的 `tokens.input` / `tokens.output` 累加） | 解析 `sessionID`，暂不复用 | workspace-write / read-only（不提供 host） | 600000 ms | `WHALE_WAKE_OPENCODE_TIMEOUT_MS` |
| `workbuddy` | sync | 有（终态 `result.usage` 的 `input_tokens` / `output_tokens`；不累加 `usage_update`） | 解析 `session_id`，暂不复用 | workspace-write / read-only | 600000 ms | `WHALE_WAKE_WORKBUDDY_TIMEOUT_MS` |

超时优先级：成员 `settings.timeoutMs` → 运行时专属环境变量 → `WHALE_WAKE_TIMEOUT_MS`（仅 `globalTimeout` 的运行时）→ 适配器默认值。非法值直接忽略，落到下一层。

### OpenCode（2.6.7 实测）的接入方式

- **程序**：用官网的 Windows 独立 x64 二进制（V2 不通过 Windows 包管理器分发）。路径放环境变量 `WHALE_OPENCODE_EXE`，或本机 `wake.local.json` 的 `opencodeExe`。
- **配置归 OpenCode 自己的共享后台服务管**：鲸桥的 MCP server 与两套权限 agent 写在用户全局配置 `~/.config/opencode/opencode.json`，**不写进任务工作树**，也不靠单次进程 env（实测共享服务不读客户端的环境变量）。改完要 `opencode service restart`。完整片段见 `docs/INTEGRATIONS.md`。
- **调用**：`opencode run --format json --agent whalebridge-workspace [--model ...]`，提示词 **从 stdin 传入**（避免 Windows 命令行长度上限）。工作目录就是这次运行的专属工作树。
- **权限档**：`workspace-write` → 全局配置里的自定义 agent `whalebridge-workspace`：允许工作区内 `read` / `edit` / `shell`，拒绝 `external_directory`、外部 `.env` 读取、`webfetch` / `websearch` / `subagent` / `question`。`read-only` → agent `whalebridge-readonly`：再把 `edit` 与 `shell` 拒绝。
- **为什么不用它默认的 build agent**：OpenCode V2 的默认权限很宽（`external_directory` 默认允许）。这两个自定义 agent 通过 `--agent` 选择，权限规则由 OpenCode 客户端执行；它们仍然不是 OS 级沙箱。2026-12-26 实测：全新目录里 workspace 档能写文件、读工作区外文件被拒；readonly 档写文件被拒。
- **用量**：把每个 `step_finish` 事件的 `part.tokens.input` 与 `part.tokens.output` 累加；`reasoning` 与 `cache` 不另加。错误走 `type: "error"` 事件的 message。
- **边界**：OpenCode 全局配置里的 MCP 身份固定 `--agent opencode`，所以目前**只能有一个 OpenCode 成员**（id 必须 `opencode`）；成员动态接口会拒绝第二个。每次唤醒是新的 OpenCode 会话，暂不支持 `--session` 续聊。`WHALE_WAKE_OPENCODE_MODE` 可改没填模板权限时的默认档（默认 `workspace-write`）。

### WorkBuddy（WorkBuddy Code = CodeBuddy CLI，2.192.0 实测）的接入方式

- **程序**：`npm install --prefix <dir> @tencent-ai/codebuddy-code@2.192.0`（约 290MB）；命令是 `codebuddy` / `cbc`，包入口是 `node_modules/@tencent-ai/codebuddy-code/bin/codebuddy`（Node 脚本，adapter 用 `node` 直接跑它）。入口路径放 `wake.local.json` 的 `workbuddyExe`（或 `WHALE_WORKBUDDY_EXE`）。
- **登录**：首次交互运行 `codebuddy`，选国内 / 国际站并完成浏览器授权；或设 `CODEBUDDY_API_KEY`（国内站必须同时设 `CODEBUDDY_INTERNET_ENVIRONMENT=internal`）。登录状态存在 `~/.codebuddy`（可用 `CODEBUDDY_CONFIG_DIR` 换目录——双站点各用一个配置目录）。
- **调用**：`node <bin/codebuddy> -p --output-format stream-json --verbose --permission-mode dontAsk --allowedTools <逐项工具> --mcp-config <JSON> --strict-mcp-config --settings {"sandbox":{"enabled":true}}`，提示词走 stdin，cwd 是运行工作树。`CODEBUDDY_CODE_DISABLE_BACKGROUND_TASKS=1` 关掉单发模式不支持的后台任务。
- **MCP 身份**：每次唤醒把 `mcpServers.whalebridge` 内联进 `--mcp-config`（command: node，args: `src/mcp.mjs --agent <成员 id> --data-dir <dataDir> --url <hub>`，env 带 `WHALE_HUB_DATA`），`--strict-mcp-config` 忽略用户其它 MCP 配置；所以**可以有多个 WorkBuddy 成员**。
- **白名单（实测坑）**：`--allowedTools` 的逗号串在这个版本被静默忽略，必须**每项一个 argv**。workspace-write 档：`Read,Edit,Write,MultiEdit,NotebookEdit,Glob,Grep,LSP,Bash,PowerShell,ToolSearch,DeferExecuteTool,mcp__whalebridge`；只读档：`Read,Glob,Grep,LSP,ToolSearch,DeferExecuteTool,mcp__whalebridge`。少了 `DeferExecuteTool` 模型调 MCP 时会被 PermissionDenied。
- **用量**：只读终态 `result` 事件：`result.result` 是最终文本，`session_id`，`usage.input_tokens/output_tokens`（本次是单轮新会话，所以这个值和本轮相同；`usage_update` 的阶段/快照不重复累加）。全 0 的 usage 不入账。`is_error` 时原因可能在 `errors[]`。
- **双站点**：成员 `settings.env` 可写 `CODEBUDDY_CONFIG_DIR`（各自配置目录）与 `CODEBUDDY_INTERNET_ENVIRONMENT`（国内 `internal`；国际不设）。都是非机密项；API key 不进数据库。
- **边界（重要）**：`sandbox.enabled` 确实被读到=true，但本机 2.192.0 的 sandbox-center 起不来（`connect ENOENT \\.\pipe\WorkBuddy_SandboxCenter_…`），`SandboxOrchestrator` 自动回退 direct local execution（日志），Bash 与 PowerShell 都能写工作区外。因此 **workspace-write 档目前只是工具白名单，没有 OS 级文件系统兜底**；只在信任仓库里用。工具白名单本身实测有效：Write 能写、read-only 拒写、未允许的工具被拒。`WHALE_WAKE_WORKBUDDY_MODE` 改默认档（默认 `workspace-write`）。

## 6. 权限边界（照实说）

| 运行时 | 权限由谁执行 | 鲸桥看到的 |
|---|---|---|
| DSH | DSH 无头会话的 `--permission-mode` + `--approval-policy never` | 只能选该档位；不能把它说成系统级沙箱 |
| Codex | Codex 自己的 `--sandbox` + `approval_policy = "never"` | 同上 |
| Antigravity | Antigravity 桌面端 / 自身的对话权限 | 鲸桥只能沿用 host，不能替它改权限 |
| OpenCode | OpenCode 自己的 `permissions` 规则；鲸桥全局配置里的 `whalebridge-workspace` / `whalebridge-readonly` 两个 agent | 两档见上面；外目录、.env、联网、子 agent 都被规则拒绝；仍不是 OS 沙箱 |
| WorkBuddy | `dontAsk` + 逐项 `--allowedTools` 白名单（+ 试图启用沙箱） | 工具白名单实测有效（写 / 只读 / 未允许被拒）；**Bash 沙箱本机没生效，回退直跑 → 无越界兜底** |

- `workspace-write` 等档位是**客户端自己执行的权限策略**；鲸桥的运行工作树（`git worktree`）与 `file_claims` 是**文件状态隔离与协作提示**，不是操作系统沙箱。
- 模板里某个成员的 `tools` 只能在适配器 `toolModes` 列出的档位里选；给 Antigravity 选 `read-only` 会被拒绝。
- `host` 的意思是「沿用该客户端自己的默认设置」，不是「全放行」。是否放行由客户端决定。
- 新 runtime 接入前，必须先实测它在工作树内能读写、在工作树外能不能越界；能拦住就写，拦不住（如本机 WorkBuddy 的 Bash）必须在 UI/文档里如实标成只有白名单约束，并提示只在信任仓库用。

## 7. 成员动态化走过的路径

1. **令牌**：`src/secrets.mjs` 的 `ensureSecrets` 从 `agents` 表读取 human / agent 行（不再遍历 `ACTORS`）。新增成员时生成 `secrets.agents[id]`，数据库只存 `token_hash`；令牌只展示一次。
2. **MCP 身份**：`src/mcp.mjs --agent <id>` 从 `secrets.agents[id]` 取令牌，服务端按 token hash 认人；新成员调 `whoami` 应返回自己。
3. **@ 与 mentions**：`tool-definitions.mjs` 的 mentions 去掉固定 enum，服务端按 `agents` 表校验；未知 id 的报错列出当前可用成员。
4. **Agents 页**：顺序来自注册表（不再有 `AGENT_ORDER`），卡片多出「运行时 / 已停用」标识；可以添加成员、启停、改显示名 / 默认模型 / 超时。
5. **团队模板**：成员列表、可选的权限档都从表与适配器读；旧模板快照里的三端配置继续可读、可计分。
6. **记分卡**：按当前所有 Agent（含停用的历史成员）累计。
7. **提示词**：`SERVER_INSTRUCTIONS` 与工具描述不再写死三端名字；DSH 的工具前缀提示由 `dsh` 适配器的 `promptHint` 提供。

## 8. 新增一个 runtime 的清单

1. 读官方文档并**在本机实测**：入口命令、版本、无头参数、输出格式（存一份脱敏 JSON 事件样例做 fixture）、权限开关、MCP 配置方式、有没有用量。
2. 新建 `src/adapters/<id>.mjs`，照第 4 节实现 `run`（必须带 `timeoutMs`、`signal`、`cwd`；结果里的 `detail` 不能泄漏原文）。
3. 在 `src/adapters/index.mjs` 登记。
4. 需要新环境变量/路径就在 `wake.local.json` 与环境变量里加；不写进仓库。
5. 给 `probe` 写实测判断（找不到程序 / 没登录分别说什么）。
6. 在 `docs/INTEGRATIONS.md` 写这一端的接入与排障，在 `README.md` 更新运行时表。
7. 测试：fake runner 单测 + fixture 解析单测 + 一次真实端到端（派活 → 工作树 → `run_checks` → 评审 → 验收 → 预览合并）。
8. 权限档位与用量口径照实标注；没有可靠用量就不要显示数字。

## 9. 这次没做

- 运行时从磁盘热加载 / 第三方 adapter 插件。
- 在 UI 里改可执行文件路径（仍走环境变量与 `wake.local.json`）。
- 为没有用量能力的运行时估算 token。
- 自动安装 / 登录任何 CLI。
- OpenCode 同 runtime 多成员（受全局 MCP 身份限制）、会话续聊（`--session`）与流式 UI。
