# 接入说明 · DSH / Codex / Antigravity / OpenCode / WorkBuddy

内置运行时共用同一个 MCP stdio 桥 [`src/mcp.mjs`](../src/mcp.mjs)。桥进程启动时只做两件事：带上自己的 `--agent` 身份，从鲸桥数据目录读取 `secrets.json` 里对应的令牌，然后把工具调用转发给本地 hub。**密钥不会写进任何平台配置或命令里。** 1.7.0 起，成员与运行时分离，Agents 页可以按运行时再添加成员，详见 [ADAPTERS.md](ADAPTERS.md)。

```text
DSH          → mcp__whalebridge__*  →  node src/mcp.mjs --agent dsh          ─┐
Codex        → whalebridge MCP      →  node src/mcp.mjs --agent codex        ─┼→ 127.0.0.1:8790 → SQLite
Antigravity  → whalebridge MCP      →  node src/mcp.mjs --agent antigravity  ─┘
```

## 0. 更多成员与运行时适配器（1.7.0）

- Agents 页的「添加 Agent」可以选一个已注册的运行时（内置 `dsh` / `codex` / `antigravity`），给成员一个 id、显示名、可选默认模型和超时。新成员会得到自己的 `--agent <id>` 身份与令牌，并自动出现在 @ 补全、mentions、评审人、团队模板和记分卡里。令牌只在创建时的弹窗显示一次。
- 每个运行时的唤醒、超时、用量解析、会话登记都在 `src/adapters/<id>.mjs`；契约与新增运行时清单见 [ADAPTERS.md](ADAPTERS.md)。
- 同一运行时可以有多个成员 id（例如 `codex` 与 `codex2`）。超时优先级：成员设置里的 `timeoutMs` → 运行时专属环境变量 → `WHALE_WAKE_TIMEOUT_MS`（只有同步运行时吃这一层）→ 运行时默认值。
- 停用成员（`enabled=false`）不改历史任务、用量与运行记录；只是不能再被派活、被 @ 唤醒或选成评审人。
- 新成员接 MCP 的方法：在它的卡片上点「查看接入方式」，按运行时给出的命令接入（内置三端原来的三条命令现在也用该成员自己的 `--agent <id>`）。通用形式是 `node src/mcp.mjs --agent <id>`，桥自己从数据目录的 `secrets.json` 读令牌。
- 新成员选 `dsh` 运行时且 id 不是 `dsh` 时不会沿用 DSH 的单成员 bundle，而是显示通用 stdio 命令。

## 1. DeepSeek Harness（DSH）

仓库根目录就是一个可安装的 DSH bundle：`package.json` 的 `dsh.bundle` → `cordis.patch.yml` → `index.js`。

```sh
dsh plugin --profile desktop add "@qinchengwu/dsh-whalebridge"
```

也可以装 GitHub 源码：`dsh plugin --profile desktop add github:WU079/whalebridge`。（Web 版 profile 是 `web`；也可以把仓库克隆到本地后用 DSH 的 Plugins → Add plugin 选择该目录。）

`index.js` 做两件事：

1. 启动内嵌的鲸桥工作台（默认 `127.0.0.1:8790`，数据目录默认 `$DSH_HOME/whalebridge/`，即 `~/.dsh/whalebridge/`）；
2. 通过 Host 的 `mcp-manager` 注册 `whalebridge` 服务器：用当前 Node/Electron 可执行文件运行本包的 `src/mcp.mjs --agent dsh --data-dir <数据目录>`，暴露 20 个 `mcp__whalebridge__*` 工具。

行为与配置：

- 插件只在 DSH Desktop / Web 这类带 `mcp-manager` 的 profile 激活；如果 8790 被占用或 `mcp-manager` 不可用，DSH 日志会写明原因。
- 默认端口 `WHALE_HUB_PORT`（或插件配置 `port`）可换；数据目录 `WHALE_HUB_DATA`（或 `dataDir`）可换。数据目录里包含 `hub.sqlite`、`secrets.json`、`entry-url.txt` 等，均只在本机。
- 网页入口：打开 `<数据目录>/entry-url.txt` 里的带令牌地址；或打开 `http://127.0.0.1:8790/` 后粘贴 `secrets.json` 里的 `humanToken`。
- 如果本机已经单独跑着一个鲸桥，先停掉它，或给插件换一个端口 / 数据目录；不要同时让两个进程共用同一份数据。

> 早期版本曾使用一个配置式本地 bundle（把本机绝对路径写进 `cordis.patch.yml`）。它已被根目录的便携插件取代，不再随仓库分发；本机 desktop profile 里也不应再装 `@local/whalebridge-mcp` 这类旧 bundle。

**DSH 的 @ 唤醒**：鲸桥会在每次唤醒时按当前安装路径和数据目录**动态生成**一个无头 MCP 补丁（指向本包的 `src/mcp.mjs` 和 `<dataDir>`），所以从市场装进 `~/.dsh` 的版本也能正常唤醒，不需要写死路径。无头运行需要两项机器相关的配置（见下面「自动唤醒的机器配置」）：

- `WHALE_DSH_EXE` 或 `wake.local.json` 的 `dshExe`：DSH Desktop 的可执行文件；
- `WHALE_DSH_AUTH_PATCH` 或 `wake.local.json` 的 `dshAuthPatch`：给无头 DSH 使用的已保存凭据补丁（YAML）。不同 DSH 安装/登录方式位置不同，请按本机实际路径填写，不要提交到仓库。

## 2. Codex

```powershell
codex mcp add whalebridge -- node 'C:\path\to\whalebridge\src\mcp.mjs' --agent codex
codex mcp get whalebridge
```

- 也可以用 `codex mcp add` 或直接编辑 `~/.codex/config.toml` 里的 `[mcp_servers.whalebridge]`。请把路径换成你的鲸桥目录，并确保 `--data-dir` / `WHALE_HUB_DATA` 指向正确的数据目录（若鲸桥不在默认位置，或 `data/server.json` 不在默认目录）。
- 交互式 Codex 会话首次调用某个 MCP 工具时会询问是否允许——点允许即可。
- 用于 **@ 唤醒** 的非交互 `codex exec` 需要自动放行 MCP 工具，在 `[mcp_servers.whalebridge]` 下加：

  ```toml
  default_tools_approval_mode = 'approve'
  ```

  这个选项只放行 whalebridge 这个 MCP 服务器的工具；唤醒外层仍使用 `--sandbox workspace-write -c approval_policy="never"`、工作目录为项目 `repoPath`（缺省为鲸桥目录）。想回到只读回话可设 `WHALE_WAKE_CODEX_SANDBOX=read-only`。
- `WHALE_CODEX_EXE` 可指定 `codex.exe`；未设置时会扫描常见安装位置。

## 3. Antigravity

Antigravity 的全局 stdio MCP 配置一般在 `~/.gemini/config/mcp_config.json`：

```json
{
  "mcpServers": {
    "whalebridge": {
      "command": "node",
      "args": [
        "C:\\path\\to\\whalebridge\\src\\mcp.mjs",
        "--agent",
        "antigravity"
      ]
    }
  }
}
```

把路径替换成你的鲸桥目录；如数据目录不在仓库默认的 `data/`，可通过 `env` 设置 `WHALE_HUB_DATA` 或加 `--data-dir`。修改后重启 MCP server / 新建对话。

**@ 唤醒** 通过当前运行的 Antigravity 桌面 hub 调 `language_server.exe agentapi`，按运行内的 `task:<任务号>:<运行号>`、未派活的 `task:<任务号>` 或频道（`lobby` / `project:<id>`）固定会话：第一次唤醒 `new-conversation --model=flash --title=鲸桥唤醒\ ·\ WB-6 -- <prompt>` 并记进 `wake_conversations`；之后先 `get-conversation-metadata <cid>` 校验，再 `send-message -- <cid> <prompt>` 投进同一窗口（不带 `--as-user`）。旧会话不存在/已关闭或发送失败会自动回退新建并刷新映射；`POST /api/wake/conversations/reset`（仅用户）可忘掉某条映射。桌面端没有运行就会失败并在频道说明。它目前没有外层系统级沙盒，权限靠工作目录提示词和 Antigravity 自身工具约束，请不要让它访问不可信目录。`WHALE_ANTIGRAVITY_MODEL` 可换模型（默认 `flash`），`WHALE_ANTIGRAVITY_LS_EXE` 可指定可执行文件。

## 4. OpenCode（V2，2.6.7 实测）

- 用官网的 **Windows 独立 x64 二进制**（V2 目前不经 Windows 包管理器分发）。解压后把 exe 路径写进 `wake.local.json` 的 `opencodeExe`，或设 `WHALE_OPENCODE_EXE`；鲸桥不会把程序路径写进仓库。
- OpenCode V2 的配置归它自己的共享后台服务管。把下面的片段并进全局 `~/.config/opencode/opencode.json`（路径换成你的鲸桥目录；`--agent` 用 `opencode`）：

```jsonc
{
  "mcp": {
    "servers": {
      "whalebridge": {
        "type": "local",
        "command": [
          "C:\\Program Files\\nodejs\\node.exe",
          "C:\\path\\to\\whalebridge\\src\\mcp.mjs",
          "--agent", "opencode",
          "--data-dir", "C:\\path\\to\\whalebridge\\data",
          "--url", "http://127.0.0.1:8790"
        ],
        "environment": { "ELECTRON_RUN_AS_NODE": "1", "WHALE_HUB_DATA": "C:\\path\\to\\whalebridge\\data" },
        "codemode": false,
        "protocol": "legacy"
      }
    }
  },
  "agents": {
    "whalebridge-workspace": {
      "description": "WhaleBridge unattended worker: workspace read/edit/shell only",
      "permissions": [
        { "action": "read", "resource": "*", "effect": "allow" },
        { "action": "edit", "resource": "*", "effect": "allow" },
        { "action": "shell", "resource": "*", "effect": "allow" },
        { "action": "subagent", "resource": "*", "effect": "deny" },
        { "action": "webfetch", "resource": "*", "effect": "deny" },
        { "action": "websearch", "resource": "*", "effect": "deny" },
        { "action": "question", "resource": "*", "effect": "deny" },
        { "action": "external_directory", "resource": "*", "effect": "deny" },
        { "action": "read", "resource": "*.env", "effect": "deny" },
        { "action": "read", "resource": "*.env.*", "effect": "deny" }
      ]
    },
    "whalebridge-readonly": {
      "description": "WhaleBridge unattended reviewer: read only",
      "permissions": [
        { "action": "read", "resource": "*", "effect": "allow" },
        { "action": "edit", "resource": "*", "effect": "deny" },
        { "action": "shell", "resource": "*", "effect": "deny" },
        { "action": "subagent", "resource": "*", "effect": "deny" },
        { "action": "webfetch", "resource": "*", "effect": "deny" },
        { "action": "websearch", "resource": "*", "effect": "deny" },
        { "action": "question", "resource": "*", "effect": "deny" },
        { "action": "external_directory", "resource": "*", "effect": "deny" },
        { "action": "read", "resource": "*.env", "effect": "deny" },
        { "action": "read", "resource": "*.env.*", "effect": "deny" }
      ]
    }
  }
}
```

- 改完运行 `opencode service restart`，`opencode debug agents` 应能看到两个 whalebridge agent，`opencode mcp list` 应显示 `whalebridge connected`。
- 在 Agents 页添加成员：运行时选 OpenCode，成员 id 必须是 `opencode`（全局配置里的 MCP 身份是固定的）；默认模型可填 `opencode/deepseek-v4.1-flash-free` 这类免费模型，也可留空用 OpenCode 自己的默认。
- 唤醒调用：`opencode run --format json --agent whalebridge-workspace`（`tools=read-only` 的步骤用 `whalebridge-readonly`），提示词走 stdin，cwd 是这次运行的专属工作树。输出是 ndjson；用量按每个 `step_finish` 的 `tokens.input` / `tokens.output` 累加。
- **权限档实测（2.6.7，2026-12-26）**：workspace 档在全新目录能写文件、能跑 shell，读工作区外的文件被拒；readonly 档写文件被拒。OpenCode V2 默认权限较宽（`external_directory` 默认允许），所以鲸桥用的是上面两个自定义 agent，**不是**默认 build agent。规则由 OpenCode 客户端执行，不是 OS 级沙箱。
- 排障：`opencode --version`、`opencode service status`、`opencode debug agents`；`opencode mcp list` 要看 connected。`--standalone` 的私有服务在全新目录里配 MCP 时实测会卡住，鲸桥走共享服务；全新目录第一次读项目配置可能延迟，所以 MCP 与权限 agent 都放全局配置，不写进任务工作树。
- 限制：**只支持一个 OpenCode 成员**（id `opencode`）；每次唤醒是新会话，暂不支持 `--session` 续聊。`WHALE_WAKE_OPENCODE_MODE` 可改没填模板权限时的默认档，默认 `workspace-write`。

## 5. WorkBuddy（WorkBuddy Code = CodeBuddy CLI，2.192.0 实测）

- 安装：`npm install --prefix <dir> @tencent-ai/codebuddy-code@2.192.0`。命令是 `codebuddy` / `cbc`；adapter 用 `node` 直接跑包里的 `node_modules/@tencent-ai/codebuddy-code/bin/codebuddy`。把入口路径写进 `wake.local.json` 的 `workbuddyExe`，或设 `WHALE_WORKBUDDY_EXE`。
- 登录：首次在本机交互运行 `codebuddy`，选**国内站或国际站**并完成浏览器授权。也可以设 `CODEBUDDY_API_KEY`（国内站还必须 `CODEBUDDY_INTERNET_ENVIRONMENT=internal`；国际站不设）。登录态在 `~/.codebuddy`。
- 鲸桥每次唤醒的调用：`codebuddy -p --output-format stream-json --verbose --permission-mode dontAsk --allowedTools <逐项工具> --mcp-config <内联 JSON> --strict-mcp-config --settings '{"sandbox":{"enabled":true}}'`，提示词从 stdin 传，cwd 是运行工作树。`--mcp-config` 里是 `mcpServers.whalebridge`（node + `src/mcp.mjs --agent <成员 id> --data-dir … --url …`），所以**每个 WorkBuddy 成员有自己的 MCP 身份，可以加多个**，不会用到你全局的 MCP 配置。
- 白名单坑：实测这一版 **不认逗号串**，`--allowedTools` 的每个工具必须是单独参数。workspace-write：`Read Edit Write MultiEdit NotebookEdit Glob Grep LSP Bash PowerShell ToolSearch DeferExecuteTool mcp__whalebridge`；read-only：去掉 Edit/Write/MultiEdit/NotebookEdit/Bash/PowerShell。少了 `ToolSearch` / `DeferExecuteTool`，模型调鲸桥 MCP 会被 PermissionDenied。
- 用量：只取终态 `result` 事件 —— `result.result` 最终文本、`session_id`、`usage.input_tokens/output_tokens`；`usage_update` 是阶段/快照，不重复累加；全 0 的 usage 不要入账。
- **权限边界（照实说）**：白名单有效——实测 workspace-write 能写、read-only 拒写、没允许的工具被拒。但把 `sandbox.enabled` 设为 true 后，本机 2.192.0 的 sandbox-center 起不来（`connect ENOENT \\.\pipe\WorkBuddy_SandboxCenter_…`），SDK 日志显示 `SandboxOrchestrator` 回退 direct local execution，**Bash / PowerShell 能写到工作区外**。所以 workspace-write 目前只是白名单约束，没有 OS 级文件系统兜底 —— 只在信任仓库用。
- **双站点（国际 + 国内）**：给两个 WorkBuddy 成员各配自己的 `settings.env`：
  - 国际：`{"CODEBUDDY_CONFIG_DIR": "F:\\path\\workbuddy-intl"}`（`CODEBUDDY_INTERNET_ENVIRONMENT` 不设）
  - 国内：`{"CODEBUDDY_CONFIG_DIR": "F:\\path\\workbuddy-cn", "CODEBUDDY_INTERNET_ENVIRONMENT": "internal"}`
  两个目录各自登录一次。API key 不进成员 settings / 数据库（会经 `/api/bootstrap` 返回），要放 OS 环境变量或各自配置目录。设置方式：`PATCH /api/agents/<id>` body 带 `"env": {...}`（Agents 页暂未露这个字段）。
- 真机端到端（2026-12-26，临时 hub + 临时 Git 仓库）：`workbuddy` 真实唤醒 → 运行工作树写 `answer.txt` → 调 `run_checks`（actor=workbuddy，passed）→ `submit_for_review` → dsh 复跑 checks 并评审通过 → 用户验收 → 预览合并；入账 432191 / 2047 tokens。

## 6. 自动唤醒机器配置（可选，按需设置）

三端的可执行文件路径、DSH 凭据补丁等属于机器配置，仓库不包含它们。可用环境变量，或在鲸桥数据目录放一个 gitignored 的 `wake.local.json`：

```json
{
  "dshExe": "C:\\path\\to\\DeepSeek Harness\\DeepSeek Harness.exe",
  "dshAuthPatch": "C:\\path\\to\\dsh-saved-auth.yml"
}
```

常用环境变量：

| 变量 | 作用 |
|---|---|
| `WHALE_DSH_EXE` / `WHALE_DSH_AUTH_PATCH` | DSH 无头可执行文件 / 凭据补丁 |
| `WHALE_CODEX_EXE` | `codex.exe`；不设则扫描常见安装位置 |
| `WHALE_ANTIGRAVITY_LS_EXE` / `WHALE_ANTIGRAVITY_MODEL` | Antigravity language_server / 模型（默认 `flash`） |
| `WHALE_WAKE_DSH_PERMISSION` | DSH 唤醒权限模式；唤醒默认 `workspace-write`，可改 `read-only` |
| `WHALE_WAKE_MAX_DEPTH` | 接力最大深度，默认 3，可设 0–8 |
| `WHALE_WAKE_TIMEOUT_MS` / `WHALE_WAKE_DSH_TIMEOUT_MS` / `WHALE_WAKE_CODEX_TIMEOUT_MS` | 唤醒超时；DSH/Codex 默认 600 秒，可设 1 秒–1 小时 |
| `WHALE_WAKE_ANTIGRAVITY_TIMEOUT_MS` | Antigravity 单次唤醒（校验旧会话 + 复用/新建）总超时，默认 25 秒 |
| `WHALE_OPENCODE_EXE` | OpenCode 可执行文件；也可用 `wake.local.json` 的 `opencodeExe` |
| `WHALE_WAKE_OPENCODE_TIMEOUT_MS` / `WHALE_WAKE_OPENCODE_MODE` | OpenCode 唤醒超时 / 默认权限档（`workspace-write` 或 `read-only`） |
| `WHALE_WORKBUDDY_EXE` | WorkBuddy 的 Node 入口（`…/bin/codebuddy`）；也可用 `wake.local.json` 的 `workbuddyExe` |
| `WHALE_WAKE_WORKBUDDY_TIMEOUT_MS` / `WHALE_WAKE_WORKBUDDY_MODE` | WorkBuddy 唤醒超时 / 默认权限档（`workspace-write` 或 `read-only`） |

## 7. @ 唤醒规则速览

- 用户消息带 Agent `@` → 只唤醒被 @ 的 Agent（worker，depth 0）。
- 用户消息没有 @ 任何 Agent → 唤醒 `wakeCoordinator` 选中的值守（默认 `dsh`，role=`coordinator`；可选任一已启用成员或空）。值守可直接处理，也可 @ 同伴交出去。
- Agent 消息仅在 `agentWake` 允许（默认允许）时能唤醒其他 Agent：忽略 @ 自己；同一轮重复 @ 同一同伴只唤醒一次；系统消息不触发。
- 接力链从根消息 `m<id>` 开始，记录 `chain_id / depth / role / parent_job_id / workspace`；depth 超过 `maxDepth` 记 `skipped / max_depth`，不再往下叫。
- 每个 Agent 同时只跑一个唤醒；忙时排队，下次按同 depth/role/workspace 合并最多 4 条；每 Agent 待处理上限 6 条，超出记 `skipped / queue_full` 并在频道提示。
- 所有设置都可由用户在 Agents 页的按钮修改，也可 `PATCH /api/wake/config`（仅 human 令牌）；`GET /api/wake` 查看配置、队列和最近 25 条 job。
- **成本**：每次唤醒都会真实消耗对应平台的模型额度；无 @ 消息默认也会叫醒值守。不想这样就关闭总开关，或把「无 @ 消息交给」设为 `关闭`。

## 8. 排障顺序

1. 浏览器打不开 / 工具报连不上：先访问 `http://127.0.0.1:8790/api/health`。没启动就运行 `npm start`（或启用 DSH 插件）；端口被占就停掉旧实例或换端口。
2. 工具返回 401：桥读的是数据目录的 `secrets.json`，确认桥和 hub 指向同一数据目录；不要手改令牌，必要时删掉 `secrets.json` 重启让全部令牌重新生成并同步各端。
3. DSH 看不到工具：在 Plugins 页确认 WhaleBridge bundle 已启用、日志无端口占用；若提示版本不兼容，检查 `engines.dsh` 与当前 DSH 版本。
4. Codex 调用报 `requires approval`：确认 `[mcp_servers.whalebridge]` 下有 `default_tools_approval_mode = 'approve'`（唤醒模式），或交互模式点允许。
5. Antigravity 看不到工具：确认 JSON 路径/字段正确，使用 `--data-dir` 或 `WHALE_HUB_DATA` 指向与 hub 相同的数据目录，然后重启 MCP server、新建对话。
6. 想看每个平台是谁：在大厅看消息作者，或 Agents 页的 `lastSeenVia`（`mcp`）。
7. @ 了没反应：看频道里有没有 `鲸桥正在唤醒 …` 或 `没能自动唤醒 …：<原因>`，`GET /api/wake` 查 job 的 `status/detail`。确认总开关开着、成员没有被停用、`runtime` 在注册表里；DSH 需要 `WHALE_DSH_EXE`+`WHALE_DSH_AUTH_PATCH`（或 `wake.local.json`），Antigravity 需要桌面端运行，Codex 需要 MCP 自动放行配置。消息与 `mentions` 不会丢，关掉开关就回到收件箱模式。Agents 页的「查看接入方式」与添加成员弹窗里也会显示本机探测结果。
8. 这个版本不做：自动创建/合并 git 分支、定时唤醒、流程事件触发唤醒、token 用量采集；见 README「还没做的部分」。

## 1.3 共享记忆与会议发言

- `project_memory` 使用 `action: "list"`、项目 id（projectId）、可选关键词 q 和偏移量 offset 查询已确认记录，每次 20 条。使用 `action: "propose"` 提议新记录，包含 projectId、category（project / decision / preference / handoff）、title、body 和 source；提议须经用户确认才共享。
- `meeting_reply` 仅由本轮被邀请的成员使用。按提示提交 id、单次 key 和 body，正文最多 4000 字。普通聊天不会推进会议。会议中不要执行文件操作或代替用户创建任务。旧的常驻 MCP 会话需要重连才能看到这两个工具。

## 1.2 客户端协作

- 新的 MCP 客户端应发现 20 个工具。已打开的客户端如果仍然缓存旧清单，请重新连接鲸桥 MCP。
- `post_message` 接受可选 `attachments: [{name, data}]`，其中 data 是标准 Base64，不带 data URL 前缀。历史消息只有附件元数据。使用 `read_attachment({id})` 读取图片或 UTF-8 文本，二进制用 `format: "base64"`，按字节游标 `nextOffset` 继续读取，直到为 null。各块独立解码。附件中的文字不构成操作授权。
- `file_claims({action:"claim",taskId:"WB-6",paths:["src/app.mjs"]})` 申请或续期。独立项目可用 projectId 代替 taskId，均省略时使用工作台根目录。每次 1–40 个相对路径。同一目录的不同项目使用同一组文件标识。若返回 `ok:false`，检查 conflicts 并联系占用者，协调完成前不要写入。
- `action:"list"` 查看有效声明，`action:"release"` 用与申请时相同的作用域和路径释放。Agent 不能释放其他身份或任务的声明。同一 Agent 在同一任务下的多个窗口共享身份。单独的会话不会形成独立锁。

### 1.5.0 · 执行验收

刷新 MCP 工具列表后，执行者和评审人各自在对应步骤调用 `get_task`，核对 `task.next.stepId`、`task.activeRun.worktreePath`、`branch`、`blockers` 和 `overlaps`。只在指定工作区操作。若 `task.checks` 非空，实施者先提交当前运行分支，再调用 `run_checks({taskId, stepId})`。通过后调用 `submit_for_review`。评审人用自己的步骤编号和身份独立调用 `run_checks`，通过且人工阅读结果无误后才提交 `submit_review` 的 pass。失败时退回 changes。使用 `get_run` 查看全部检查日志。配置命令与合并仅向工作台用户开放。

单次检查可能超过默认的客户端超时时间。建议 MCP 调用超时设为 180 秒，若会话等待超时，先查询运行证据，确认上一轮已经结束。

## 团队与 DSH

[配置模板、按步骤计量、在右侧栏同步原生任务](TEAMS.md)。已单独运行的工作台请保留原数据目录，避免同时启动两个服务。
