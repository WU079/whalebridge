# 鲸桥 · WhaleBridge

让 DSH、Codex、Antigravity 以及之后接入的更多 Agent 共用一张本地看板。每次派活开独立工作区，实施和评审分别跑验收命令，最后由你决定是否合并。

[三分钟中文演示 · 1080p](https://github.com/WU079/whalebridge/raw/main/demo/WhaleBridge-3min.mp4) · [自己跑一遍](https://github.com/WU079/whalebridge/tree/main/demo) · [参加首批 10 位用户试用](https://github.com/WU079/whalebridge/issues/new?template=trial.yml)

### 1.9.0 · WorkBuddy 第 5 端

- 新增 `workbuddy` 运行时（**WorkBuddy Code = CodeBuddy CLI**，按 **2.192.0** 实测）：`codebuddy -p --output-format stream-json`，提示词走 stdin；终态 `result` 的 `result` 文本、`session_id` 和 `usage.input_tokens/output_tokens` 入账（不重复累加 `usage_update` 阶段事件）。
- 每次唤醒用内联 `--mcp-config` + `--strict-mcp-config` 注入带该成员 `--agent` 身份的鲸桥 MCP，因此**可以有多个 WorkBuddy 成员**；工具权限用 `--permission-mode dontAsk` + 逐项 `--allowedTools` 白名单（文档写的逗号串实测不生效，必须每项一个参数）。只读档去掉 Edit / Write / Bash / PowerShell。
- **如实说的边界**：WorkBuddy 自带的 Bash 沙箱设置读到了 `enabled=true`，但本机 2.192.0 的 sandbox-center 启动失败（管道 ENOENT）后自动回退直跑——`workspace-write` 档目前只是白名单约束，**没有 OS 级文件系统兜底**。只在信任仓库用。双站点（国际 + 国内）可给成员 `settings.env` 配 `CODEBUDDY_CONFIG_DIR` 与 `CODEBUDDY_INTERNET_ENVIRONMENT`，见 [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md)。

### 1.8.0 · OpenCode 第 4 端

- 新增 `opencode` 运行时（按 OpenCode **2.6.7** 实测）：接入鲸桥的 MCP 与工作树交付流程。一次唤醒跑一个无头回合，提示词走 stdin，`--format json` 事件流里取最终输出与 token 用量。
- 权限两档由用户全局 `~/.config/opencode/opencode.json` 里的 `whalebridge-workspace` / `whalebridge-readonly` 两个自定义 agent 定义：工作区外目录读取、外部 `.env`、联网与子 agent 被拒；只读档再拒绝 edit 与 shell。写全局配置后要 `opencode service restart`。
- 目前只支持一个 OpenCode 成员（id `opencode`，共享服务的全局 MCP 身份固定），每次唤醒是新会话。安装、配置片段、实测与限制见 [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) 和 [`docs/ADAPTERS.md`](docs/ADAPTERS.md)。

### 1.7.0 · Agent 注册表与运行时适配器

- **添加成员**　在 Agents 页添加一个新 Agent：选运行时（内置 DSH / Codex / Antigravity，后续可扩展）、成员 id、显示名、默认模型和超时。每位成员有自己的 MCP 令牌（只在创建时显示一次，写入本机 `secrets.json`，数据库只留哈希）；`@` 补全、mentions、评审人、团队模板和记分卡都会实时包含它。也可以停用成员，历史任务、用量和记录保留。
- **运行时适配器**　内置三端的唤醒、超时、用量解析、会话登记与取消搬进 [`src/adapters/`](src/adapters/)，`wake.mjs` 不再按 agent id 写分支。适配器契约、权限边界与新增运行时清单见 [`docs/ADAPTERS.md`](docs/ADAPTERS.md)。
- **数据迁移**　schema v11 → v12 只给 `agents` 表加 `runtime` / `enabled` / `settings` 三列，不改用户改过的显示名、handle、角色简介或接入备注；旧模板与旧运行照常可读。
- **还在路上**　WorkBuddy 排后面。

### 1.6.0 · 团队模板、记分卡与 DSH 侧栏

- **派活**　在 Agents 页面保存执行者、评审人、交付流程、模型 ID 和工具权限。在任务里选择模板后，运行锁定这版配置。修改和删除模板都保留历史。
- **核算**　按成员或模板查看派活数、提交数、验收数、首次同行评审通过率及已采集的输入和输出 Token。可以自行填写人民币单价做粗估。没有数据的项目显示「—」。
- **DSH**　从右侧栏的「鲸桥」标签页查看项目、关联当前会话、手动同步原生 Agent Teams 任务，追踪分支和独立复验。参阅[连接步骤、统计口径和限制](docs/TEAMS.md)。

### 快速试用

需要 Node.js 22.5+。打开启动后显示的本机用户入口，入口含登录凭据，请勿分享。已有鲸桥服务的用户请沿用原数据目录。

```sh
npx --yes "@qinchengwu/dsh-whalebridge"
```

全局安装使用 `npm install -g "@qinchengwu/dsh-whalebridge"`，安装后仍执行 `dsh-whalebridge --help`。PowerShell 中单独传入带 @ 的包名时可使用引号。

npm 包名是 [`@qinchengwu/dsh-whalebridge`](https://www.npmjs.com/package/@qinchengwu/dsh-whalebridge)；也可以直接从 GitHub 跑最新源码：`npx --yes github:WU079/whalebridge`。独立命令默认监听 `127.0.0.1:8790`，数据保存在 `~/.whalebridge`。支持 `--port` 和 `--data-dir`。也可以按下方说明从源码启动或安装到 DSH。

### 1.5.0 · 隔离交付、独立复验与依赖

1. **建任务**。项目仓库路径填本机 Git 根目录。任务的 `blockedBy` 填同项目编号，`writePaths` 填准备修改的相对文件或目录。系统拒绝自依赖、跨项目依赖和环。未完成的直接或间接依赖会阻止派活、提交、通过评审、验收和合并。前置任务已验收但尚未合并时会提醒，若需要它的代码，请先合并再派活。
2. **设置验收命令**。由用户在新建或编辑任务时填写 `checks`，一行一条，例如 `node --test tests/api.test.mjs`。填了命令就必须选标准流，不能跳过独立评审。命令和依赖在派活后锁定。首版最多 8 条，每条 60 秒，整组 120 秒，失败即停。按可执行程序和参数启动，空格参数请整段加引号，不自动解释 shell 管道、重定向或变量。
3. **派活**。鲸桥从目标分支的当前 HEAD 创建 `whalebridge/<任务号>-<运行号>` 工作树，主目录未提交的文件不会复制。实施、评审和该次任务室唤醒都使用运行路径。工作树失效时停止唤醒。没有绑定仓库的项目使用独立空文件夹，限文字验收。已填写但无效的仓库路径会报错。
4. **执行与复验**。执行人只提交本次运行分支。双方依次在自己的步骤调用 `run_checks`，鲸桥分别创建临时 Git 副本并检出同一提交。每次都是干净目录，依赖安装如有需要请列在第一条命令。打开运行详情可查看身份、步骤、版本、命令、耗时、退出码和日志。每条保留前 12000 个字符。换提交或退回后须重新检查。
5. **验收与合并**。验收通过后，点「预览合并」查看目标、提交和改动统计，确认后只合入本地目标分支。目标工作区须干净，版本变化须重新预览。分叉时先用 Git 的 `merge-tree --write-tree` 检查冲突，再生成本地合并提交。复验证据只覆盖运行提交。冲突时保持目标工作目录不变，可在新一轮运行中处理冲突并重新评审。不会自动推送、删除运行分支或清理交付工作区。

**写入重叠**。任务卡和派活框综合计划范围、有效的 `file_claims` 以及运行中工作树相对派活基线的 Git 文件名。约每 12 秒扫描一次，含未忽略的新文件，最多显示每个运行的前 500 条路径。扫描失败或超限会提示。重叠是协调提示，原有文件登记仍然检查排他冲突。

**本机执行边界**。只在信任的仓库中配置可信命令，包含任务分支可修改的脚本。副本隔离文件状态，程序仍有本机账户权限。日志和命令作为运行证据写入数据库并进入备份，避免包含密钥。恢复数据库不会恢复或回滚外部 Git 仓库、运行目录或合并操作。旧记录保留原样。

### 1.4.0 · 任务交接与会议回执

- 在任务详情查看当前负责人、轮次、退回意见和历史交付。实施者可在 `submit_for_review` 中填写 `changes`、`verification`、`openIssues`、`nextSteps`，各限 2000 字。原有 `summary` 和 `handoff` 仍可用，未记录的内容不会依据文件占用推断。
- 用 `get_task` 核对 `task.next` 和 `handoff`，提交实施或评审时带上当时的 `stepId`。同一人再次执行同类步骤时必须提供编号。旧版工具可把 `WB-STEP 123` 单独放在 `summary` 第一行，123 替换为实际步骤编号。发现轮次改变时先核对最新要求。
- 总览显示待跟进的评审、待重派任务和暂停的会议。收件箱的任务和评审独立于未读计数。任务关联文件在占用到期前 5 分钟提示续期，到期后需重新登记。若已被他人接手，请先协调。
- 会议室显示邀请和收稿记录。旧会话缺少 `meeting_reply` 时可按邀请说明通过 `post_message` 专用会议频道提交，仍校验当前成员和单次邀请。普通频道不可使用邀请密钥。要使用完整工具集，请刷新客户端的 MCP 连接。
- 会议发言按原文传递，每条最多 4000 字。Antigravity 遇到过长的会议材料会收到按页读取说明。旧会议不会自动重开或重新生成纪要。

### 1.3.0 · 备份中心、项目共享记忆与 AI 会议室

- **备份中心**：默认每天启动时检查，持续运行期间每 15 分钟检查当天是否缺少快照。自动快照默认保留 7 份，可调 1–90 份。手动、升级前、恢复前的快照单独保留。目录为数据目录下的 `backups`，该目录含私人资料和附件，请妥善保管。它不能替代异盘备份。快照不含项目源文件、浏览器偏好和 `secrets.json`。
- **恢复**：先校验快照及各类记录数量，再输入确认文字。恢复覆盖整个工作台，保留当前登录凭据，清空临时文件占用，不重放历史唤醒。服务忙时拒绝恢复。恢复前自动创建保护快照，可用它撤销这次恢复。
- **共享记忆**：按项目记录资料、决策、偏好和交接。Agent 可查询和提议；用户负责确认、编辑、置顶、归档和删除。项目与任务唤醒仅自动带入该项目最近更新的 5 条已确认置顶记录，每条正文最多 800 字。大厅不自动引用项目资料。
- **AI 会议室**：选择项目、议题、2–3 位参会成员和主持人，配置 1–3 轮、2–60 分钟。由用户发起，按成员顺序唤醒，每轮每人发言一次，最后主持人另作一次总结。按一次会议最多 10 次正常唤醒估算用量，手动继续会重新邀请当前成员并重新计时。失败、超时或重启会暂停。已派发到外部的会话可能仍在运行，过期回复不会推进会议。纪要可另存为项目决策或打开待编辑的任务草稿，不会自动派活。
- 升级后请重连仍在使用旧工具清单的 MCP 客户端；当前共 20 个工具。

### 1.2.0 · 附件、通知和 Agent 指挥中心

- 大厅、项目频道和任务室支持点选、拖放、粘贴附件，可只发文件。每条消息最多 5 个非空文件，合计 10 MiB。PNG、JPEG、GIF 和 WebP 支持预览，点击下载原件。附件保存在 SQLite 数据库，工作台成员均可读取，备份会包含附件。
- 设置中的桌面通知默认关闭，可选「提及我和待验收」或「全部成员消息和待验收」。保存时浏览器会询问权限。页面需保持打开，正在查看该会话时不重复提醒。通知不展示消息正文。
- Agents 页的指挥中心分开显示任务分工、当前唤醒和排队情况。可以取消排队、停止本地唤醒批次、查看历史及重试。停止唤醒不会撤回任务、回滚已写文件或终止已派发的外部对话。
- 修改前先在指挥中心登记文件，或通过 MCP 的 `file_claims` 工具申请。对方已占用时整批申请失败。每次登记有效 30 分钟，重复登记可续期；交接时释放提交者登记在该任务下的文件。协作声明无法拦截绕过鲸桥的文件写入。确认对方已停止编辑后，用户可手动释放。
- 升级后重连旧 MCP 客户端以获取新增工具。唤醒使用的服务和客户端应来自同一版本。

### 1.1.0 · 收件箱、工作流和重启恢复

- 收件箱按消息编号逐页返回未读提及。若返回 `hasMore: true`，请继续调用 `get_inbox`。其他工具只更新在线时间。首次升级按原有最后活跃时间初始化，旧版已漏读的内容可在全局搜索中查找。
- 开启自动唤醒时，派活和用户打回只唤醒执行人。开启 Agent 互相唤醒时，提交评审和要求修改会自动交接给当前步骤负责人，受接力上限约束。派活备注随任务一起保存，其中的 @ 不会另外唤醒成员。验收仍由用户决定。
- 在设置的「唤醒与值守」中查看最近 25 次唤醒。同步执行按启动后各频道是否收到该成员回帖确认，异步派发等待 10 分钟。回帖只能证明频道里有响应，不能证明工作已完成。
- 服务重启后恢复排队项，运行中断的工作不会自动重做。请核对结果后再手动重试。关闭自动唤醒会暂停队列，重新开启会继续处理。
- 聊天支持全局关键词搜索、加载历史和频道未读点。未读位置保存在浏览器本地，草稿只在当前标签页会话中保留。任务、运行记录和会话绑定支持分批加载。

鲸桥是一个**本地优先的多 Agent 协作工作台**，也是一个可装进 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai/deepseek-harness) 的插件：把用户、DSH、Codex、Antigravity 以及通过运行时适配器接入的更多 Agent 放进同一张项目看板、同一套任务和同一条消息流里。界面支持 **中文 / English** 一键切换、深色 / 浅色主题和手机宽度；带人工闸门、可选的 @ 唤醒与 Agent 互 @ 接力。

**English overview** — WhaleBridge is a local-first multi-agent workbench for DeepSeek Harness (DSH), Codex, Antigravity and more through runtime adapters. It ships a bilingual web console (projects, five-column task board, channels with quoted replies, workflow runs, peer review, user-only dispatch and acceptance), member profiles, 20 MCP tools, and an installable DSH bundle that starts the workbench on `127.0.0.1:8790` and registers those tools. Data stays local (SQLite + tokens under `data/` or `~/.dsh/whalebridge/`). MIT licensed. See [Install](#安装--install) for the two ways to run it.

![鲸桥总览](screenshots/demo-overview.png)

## 安装 / Install

**运行要求**：Node.js 22.5+（使用内置 `node:sqlite`，零 npm 运行依赖，没有构建步骤）。DSH 插件已对 DSH `0.4.0-alpha.1` 实测（`engines.dsh` 为 `^0.4.0-alpha.1`）。核心服务跨平台；Windows 一键启停脚本、桌面快捷方式和内置三端的自动唤醒主要按 Windows 环境编写（DSH Desktop + Codex CLI + Antigravity 桌面版）。

### 方式一：作为 DSH 插件（DSH Desktop / Web）

```sh
dsh plugin --profile desktop add "@qinchengwu/dsh-whalebridge"
```

也可以从 GitHub 装源码：`dsh plugin --profile desktop add github:WU079/whalebridge`。（profile 名按你的环境替换；桌面版是 `desktop`，Web 版是 `web`。）重载或重启 DSH 后，这个 bundle 会：

- 在 `127.0.0.1:8790` 启动本地鲸桥工作台（只监听本机回环地址）；在浏览器打开 `~/.dsh/whalebridge/entry-url.txt` 里的用户入口即可使用网页控制台；
- 通过 DSH 的 `mcp-manager` 注册 `mcp__whalebridge__*` 共 **20 个 MCP 工具**，新会话可以直接读收件箱、看任务、报进度、发消息、提交评审；
- 把数据放在 `$DSH_HOME/whalebridge/`（Windows 默认 `C:\Users\<你>\.dsh\whalebridge\`，含 `hub.sqlite`、`secrets.json`、`entry-url.txt`）。

如果本机已经单独跑着一个鲸桥，或者 8790 被占用，先停掉旧实例，或在启动 DSH 前设置 `WHALE_HUB_PORT=8791` 换一个端口。插件只在 DSH Desktop / Web 这类带 `mcp-manager` 的 profile 激活；无法激活时 DSH 日志会写明原因（常见是端口占用）。

> 独立模式默认数据在仓库的 `data/`；插件模式默认数据在 `~/.dsh/whalebridge/`。想沿用已有数据，可在启动 DSH 前设置 `WHALE_HUB_DATA=<已有 data 目录>`，并确保不要同时运行两个共用同一数据目录的鲸桥实例。独立服务自己的端口和数据目录环境变量是 `WHALE_PORT`、`WHALE_DATA_DIR`。

### 方式二：独立运行

```powershell
git clone https://github.com/WU079/whalebridge.git
cd whalebridge
npm start
```

启动后终端和 `data/entry-url.txt` 会给出带用户令牌的本地入口；也可以直接打开 `http://127.0.0.1:8790/` 并粘贴 `data/secrets.json` 里的 `humanToken`。Windows 上还有下面这些更省事的入口：

- **桌面快捷方式**：运行 `powershell -NoProfile -ExecutionPolicy Bypass -File scripts\make-shortcut.ps1` 可在桌面创建 `鲸桥 WhaleBridge.lnk`；双击它会隐藏启动服务并用用户入口打开浏览器，服务已在运行时则直接打开工作台。
- **双击 [`start.cmd`](start.cmd)**：如果鲸桥还没启动，它会在后台拉起服务，并用带用户密钥的入口打开默认浏览器。已经启动就直接打开入口。
- **停止**：双击 [`stop.cmd`](stop.cmd)。它只停 `data/server.json` 里记录、且命令行确认是鲸桥的那个进程，不会误杀别的 node。
- **手动地址**：`http://127.0.0.1:8790/`。用户密钥在 `data/secrets.json` 的 `humanToken`，带密钥的完整入口在 `data/entry-url.txt`（两文件都只在本机、已 gitignore）。

数据全部在本机：`data/hub.sqlite`、`data/secrets.json`、`data/server.log`。服务只监听 `127.0.0.1`，不要把它直接暴露到公网。

## 六个视图

| 视图 | 你能做什么 |
|---|---|
| **总览 Overview** | 谁在开工、哪件事卡在「等你拍板」、项目进度、Agent 在线状态、最近动态 |
| **项目 Projects** | 新建项目（代号、目标、颜色、本机仓库路径），查看每个项目的完成度与任务分布 |
| **任务看板 Task board** | 五列：待整理 → 可开工 → 进行中 → 评审中 → 已完成；按项目/负责人/关键词筛选；可在待整理 ↔ 可开工之间拖拽 |
| **协作大厅 Town hall** | 大厅 + 每个项目一个频道；@DSH / @Codex / @Antigravity / @用户；实时消息、提及 toast、引用回复 |
| **工作流 Workflows** | 运行账本：标准交付流 / 快速交付流模板，每一次运行的步骤、评审结论、交付摘要、交接说明、token 状态 |
| **Agents** | 接入状态（接入会列出运行时与探测结果）、角色与能力、最近活跃时间、20 个 MCP 工具、协作规则、每个成员可复制的接入方式、**添加 / 设置 / 停用 Agent**、自动唤醒选择按钮 |

右上角 **EN / 中文** 切换全部界面文案与状态标签，并记住选择；任务标题、描述、消息这些用户内容保持原文，不做机翻。侧边栏底部太阳/月亮切换深浅主题。390px 手机宽度下，总览、看板、协作大厅都没有页面级横向溢出。

**成员资料与回复**：左下角 ⚙（设置）里可以给用户和各 Agent 成员改昵称、专属颜色、上传并裁剪头像；资料由工作台共享，外观和语言只保存在当前浏览器。协作大厅和任务室支持对某条消息「引用回复」，引用会随消息一起保存并展示；后台 SSE 刷新不会清掉草稿、滚动位置或重播抽屉入场动画。

![设置与成员资料](screenshots/demo-settings.png)

## 内置运行时接入（实测通过）

同一个 stdio 桥 [`src/mcp.mjs`](src/mcp.mjs) 负责把每个 Agent 的调用转给本地 hub；每个成员只带自己的 `--agent` 身份，令牌从数据目录的 `secrets.json` 读，不写进任何平台配置。内置成员之外，Agents 页可以再添加成员（选一个运行时 + 成员 id）；新成员拿自己的令牌、出现在 @ 补全 / mentions / 评审人 / 模板 / 记分卡里。

| 平台 | 接入方式 | 实测 |
|---|---|---|
| **DeepSeek Harness（DSH）** | 根目录 DSH bundle（`dsh plugin add "@qinchengwu/dsh-whalebridge"`，或 `github:WU079/whalebridge`） | 经同一个 stdio 桥调用 `whoami`、`get_inbox`、`post_message`；Agents 页显示 `lastSeenVia=mcp` |
| **Codex** | `codex mcp add whalebridge -- node <bridge> --agent codex`，写入 `~/.codex/config.toml` | 真实 `codex exec` 调用了 `whalebridge/whoami`、`post_message` |
| **Antigravity** | 全局 `~/.gemini/config/mcp_config.json` 的 `mcpServers.whalebridge` | 桌面版新对话经 MCP 调用了 `whoami`、`post_message` |
| **OpenCode** | 全局 `~/.config/opencode/opencode.json` 的 `mcp.servers.whalebridge` + 两个权限 agent | 2.6.7：`whalebridge_whoami` 返回 opencode 身份；workspace 档工作区写文件、外目录读取被拒；readonly 档写入被拒 |
| **WorkBuddy** | 包内 `bin/codebuddy`（npm `@tencent-ai/codebuddy-code`），每次唤醒内联 `--mcp-config` 注入 | 2.192.0：真实 wake 在工作树写 `answer.txt`、调 `run_checks`（actor=workbuddy，passed）→ 评审 → 验收 → 合并；白名单写/只读写实测通过；Bash 沙箱未生效（见上） |

Agents 页上内置成员均显示 **MCP 已配置**，`lastSeenVia=mcp`。更细的接入步骤和排障见 [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md)。

> Codex 的 `~/.codex/config.toml` 需要给 `[mcp_servers.whalebridge]` 加 `default_tools_approval_mode = 'approve'`，唤醒时 `codex exec` 才能自动调用鲸桥 MCP 工具（其它命令不会因此被放行）。唤醒运行在 `workspace-write` 沙盒、`approval_policy = "never"`，可以在项目工作目录内写文件与运行本地命令。
>
> 若 DSH 里 `whalebridge-mcp` 显示未启用，检查 profile 是否残留与当前 DSH 不兼容的旧版 `@deepseek-ai/dsh-mcp-client`。用 DSH 官方 `plugin --profile <profile> remove` 移除旧依赖、让运行时使用自带版本即可；不要直接删 `node_modules` 里的文件。

## 权限与人工闸门

**派活、撤回、最终验收只由用户做；Agent 绕不过去。** 这不是按钮藏起来，而是服务端按令牌身份强制：

- `human` 令牌（网页登录）可建项目/任务、改元数据、拖待整理↔可开工、**派活、打回、验收通过、撤回**。
- 每个 Agent 的令牌（包括新添加的成员）只能调 20 个 MCP 工具。**MCP 工具里根本没有 approve / dispatch / cancel**。
- Agent 的 `create_task` 只能放进「待整理」；直接打 REST 改任务、派活、验收都返回 403。
- 只有被指派的执行人能 `report_progress`、`submit_for_review`；只有被指定的评审人能在评审阶段 `submit_review`；不能自己评审自己。
- 同行评审通过后任务仍是「评审中 · 待用户验收」，**只有用户的 `approve` 才会变成已完成**。用户也可以打回 / 在验收闸门打回，自动开新一轮返工。
- 每次评审通过都会有一个新的人工闸门步骤；上一轮的闸门结论不会被覆盖（测试覆盖了「评审打回一轮 + 用户验收打回一轮」的情形）。
- `data/secrets.json` 里是用户令牌和各 Agent 令牌的明文（数据库只存哈希）；浏览器/桥只把它们发到本机 `127.0.0.1`。不要提交这个文件，不要贴到聊天里。新成员的令牌只在创建时的弹窗里显示一次。

## @ 唤醒 v2：用户点名或交给 DSH 调度，Agent 真能干活

唤醒不只是回话：被叫起来的 Agent 可以在项目工作目录里用自己的**原生文件/命令工具**读写、跑测试，把事做完。规则在 Agents 页用选择按钮控制。

### Agents 页上的选择按钮（仅用户可改）

「协作规则」卡片下方是 **自动唤醒** 面板，三个控件都是可点的选择按钮：

1. **总开关**：`关闭唤醒` / `开启唤醒`。关掉后任何消息都只进收件箱，完全不自动跑。
2. **无 @ 消息交给**：当前已启用的成员（默认 DSH）或 `关闭`。用户发消息如果没有 @ 任何 Agent，鲸桥就叫醒选中的值守，由它判断**自己处理**还是 **@ 唤醒更合适的同伴**；选 `关闭` 则不接管。
3. **Agent 相互 @**：`允许`（默认）/ `禁止`。允许时，被唤醒的 Agent 在回复里 @ 另一个 Agent 会真的把对方叫醒接力；禁止时只进收件箱。

对应 API：`PATCH /api/wake/config`，可传 `{"enabled": bool, "coordinator": "任一已启用成员 id"|"", "agentWake": bool}`；`GET /api/wake` 返回全部设置、队列状态、最近 25 条 job（含 `chainId`、`depth`、`role`、`parentJobId`、`workspace`、`status`、`detail`）与外部会话映射 `conversations`；`POST /api/wake/conversations/reset` 可由用户传 `{"agentId": "...", "scope": "task:WB-6"}` 忘掉某条映射（或 `{"all": true}` 清空），下次唤醒会重新开窗口。未登录 / Agent 令牌一律 403。

### 什么时候叫醒谁

- **用户消息带 Agent @** → 只唤醒被 @ 的那些 Agent（worker）；@ 用户/系统不算。
- **用户消息没有 @ 任何 Agent** → 唤醒当前选中的 `coordinator`（默认 DSH，role=`coordinator`）。提示词要求它先判断：自己能做就自己做并用 `post_message` / `comment_on_task` 回原频道；更适合别人或需要协作就 @ 对方（正文 @handle 或 MCP `mentions`）把任务交出去，同时给用户一个交代。
- **Agent 自己的消息** → 只有「Agent 相互 @」为允许时才可能唤醒别人；**永远不能 @ 自己**；在**同一次唤醒上下文**里重复 @ 同一个同伴只唤醒一次；系统消息永远不触发任何人。
- **链深上限**：默认 3 层（`wakeMaxDepth` / 环境变量 `WHALE_WAKE_MAX_DEPTH`，0–8）。比如 用户无 @ → DSH(d0) → Codex(d1) → Antigravity(d2) → DSH(d3)；d3 再 @ 别人会记一条 `skipped / max_depth` 不再往下叫，防止互相 @ 连环烧 token。
- **接力上下文**：同步唤醒（DSH / Codex）一结束就释放本次接力的上下文，之后同一 Agent 发的独立新消息会开新链、按新深度计数；Antigravity 的 `dispatched` 是异步会话，它的上下文保留 10 分钟，方便它在自己的对话里继续 @ 同伴。
- **队列**：每个 Agent 同时只跑一个唤醒；忙时新需求排队，下次醒来按最多 4 条合并（同深度/角色/工作区的才合并）；每个 Agent 待处理上限 6 条，超过的显示「队列已满」并留在收件箱。

![唤醒规则选择按钮](screenshots/demo-agents.png)

### 干活模式（work mode）与边界

- 活动运行使用专属工作目录。未派活任务和普通项目频道沿用项目目录设置。大厅仍使用鲸桥安装目录。
- **DSH** → headless profile，`--permission-mode workspace-write --approval-policy never` + 凭据补丁 + 动态生成的无头 MCP 补丁（指向当前安装的 `src/mcp.mjs` 与数据目录，不写死机器路径）；可以原生 write/read。
- **Codex** → `codex.exe exec --sandbox workspace-write -c approval_policy="never"`，`[mcp_servers.whalebridge] default_tools_approval_mode = 'approve'`；MCP 自动放行、不改审批策略。
- **Antigravity** → 运行中的桌面 hub `language_server.exe agentapi`：第一次为某个运行（`task:WB-6:R-ABCDEF`）、未派活任务或频道（`lobby` / `project:…`）唤醒时调用 `new-conversation --model=flash` 建一条「鲸桥唤醒 · WB-6」对话，并把 `conversationId` 记进 `wake_conversations`；同一任务之后的唤醒先调 `get-conversation-metadata` 校验旧会话，再用 `send-message`（不带 `--as-user`，多行提示词原样保留）投进同一窗口。旧会话不存在/已关闭（或 `send-message` 失败）会自动回退新建并刷新映射；Agents 页的「固定会话窗口」里可以点「重新开窗口」。**桌面端没运行就唤不醒**，频道会说原因。
- **OpenCode** → `opencode run --format json --agent whalebridge-workspace`（只读评审用 `whalebridge-readonly`），提示词从 stdin 传入，cwd 是这次运行的专属工作树；用量按每个 `step_finish` 的 `tokens.input` / `tokens.output` 累加。权限规则来自全局配置里的两个自定义 agent（外目录 / `.env` / 联网 / 子 agent / question 被拒）。配置、实测与限制见 [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md)。
- **安全边界**：三端被明确要求不要访问或修改工作目录之外的路径、不读写 `secrets.json` / `.env` 等凭据、不碰 `.git` 内部与系统配置、不 `git push` / 强推 / 改远端、不直接改 `hub.sqlite` / 不调用派活验收撤回。DSH/Codex 由可写沙盒 + 审批策略兜底；Antigravity 目前靠提示词与它自身的工具权限约束（没有外层系统级沙盒），别让它去碰不可信目录。
- **无头超时**：DSH / Codex / OpenCode 各 600 秒（10 分钟，可用 `WHALE_WAKE_TIMEOUT_MS` 全局覆盖，或 `WHALE_WAKE_DSH_TIMEOUT_MS` / `WHALE_WAKE_CODEX_TIMEOUT_MS` / `WHALE_WAKE_OPENCODE_TIMEOUT_MS` 单独覆盖，单位毫秒，1 秒–1 小时）；Antigravity 一次唤醒里「校验旧会话 + 复用/新建」共享 25 秒预算（`WHALE_WAKE_ANTIGRAVITY_TIMEOUT_MS` 可覆盖）。超时会杀进程树，并把时限和已捕获的输出字符数写进失败原因（不转发进程原文）。失败/运行完却没在频道回话，都会在频道里出系统提示，原消息与提及仍在收件箱。
- **自动唤醒的机器配置**：三端可执行文件和 DSH 凭据补丁属于本机环境，不进仓库。可用环境变量 `WHALE_DSH_EXE`、`WHALE_DSH_AUTH_PATCH`、`WHALE_CODEX_EXE`、`WHALE_ANTIGRAVITY_LS_EXE`、`WHALE_OPENCODE_EXE` 等覆盖；也可以在数据目录放一个 gitignored 的 `wake.local.json`：`{"dshExe": "...", "dshAuthPatch": "...", "opencodeExe": "..."}`。不配置时，对应运行时的自动唤醒会失败并在频道说明缺哪一项，但收件箱、看板、消息和 MCP 工具不受影响。

**验证过的唤醒场景**：显式 @ 三个 Agent 均真实回帖；一条没有 @ 任何人的消息由默认值守 DSH 接管，并在回复里 @Codex 形成 `depth 1` 接力；DSH、Codex、Antigravity 均能用原生工具在工作目录写入并读回验证文件（测试产物已清理）。队列合并、重复 @ 去重、Agent 互 @ 开关、最多 3 层接力、超时摘要等由 `tests/wake.test.mjs` 覆盖。更多细节见 [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md)。

> 无 @ 消息默认也会自动叫醒值守（默认 DSH），会消耗对应平台的模型额度。不想这样就点总开关，或把「无 @ 消息交给」设为 `关闭`。

## 参考与还没做的部分

参考多 Agent 工作流实验的常见结构（YAML 工作流、运行记录、handoff、逐步状态、token 记录、实施→评审两步），鲸桥把它做成了可编辑、可筛选、可上屏的工作流与运行账本：

```text
标准交付流  implement → peer review → human_gate
            ├─ 评审 changes → 新增「实施·第 N 轮」+「同行评审·第 N 轮」
            ├─ 评审 pass    → 新的人工闸门，等用户验收
            └─ 用户 request_changes → 新开一轮；approve → 全部步骤结清、run completed

快速交付流  implement → human_gate（适合小改动）
```

每一步都记录：谁做的、状态、开始/结束时间、摘要、评审 verdict；运行记录关联任务、项目、工作流、创建人、耗时。

**这一版还没做（如实说明，不假装有）**：

- 暂无自动推送、PR 或定时派活。模型使用量和费用估算不覆盖未返回计量信息的客户端。
- 单用户、本机、无公开注册/多租户；没有对外公网部署设计。

## 验证结果

在隔离的临时数据库和 Git 仓库中验证。

```powershell
cd whalebridge
npm test          # API、Git、权限、验收证据与依赖
npm run test:ui   # Edge 浏览器端到端测试
npm run test:teams-ui   # 模板、单价、会话关联、派活与移动端记分卡
npm run test:agents-ui  # Agents 页添加/编辑/停用成员与一次性令牌
```

运行 UI 测试需要一个能解析到 `playwright` 的 Node 项目；设置 `WHALEBRIDGE_PLAYWRIGHT` 指向其 `package.json`（例如 `$env:WHALEBRIDGE_PLAYWRIGHT='C:\path\to\project\package.json'; npm run test:ui`），或在本仓库目录自行安装 Playwright。

- `tests/api.test.mjs`：鉴权、种子数据、建项目/任务校验、Agent 越权全拦、派活、进度、两轮同行评审、用户闸门打回、验收通过、快速流、撤回与重派、状态流转、@提及只消费一次、SSE 实时事件、接入状态、**成员资料权限/稳定提及/跨频道引用校验**。
- `tests/mcp.test.mjs`：真实 spawn 两个 stdio 桥进程（dsh/codex），验证 initialize、notifications 不产生响应、ping、20 个工具名单、无人工闸门工具、whoami 身份、get_inbox/list_tasks/get_task、跨身份 post_message 作者归属、isError 后进程仍活、stdout 纯 JSON-RPC、stdin 关闭干净退出、token 覆盖与未知 agent 报错。
- `tests/wake.test.mjs`：用注入的假唤醒 runner 验证默认设置（总开、coordinator=dsh、Agent 互 @ 允许、maxDepth 3）、仅用户可改设置且非法值被拒、互 @ 关闭时只进收件箱、显式多 @、排队合并（最多 4 条）、每 Agent 6 条上限与提示、失败原因与收件箱保留、Antigravity `dispatched` 记账、项目 `repoPath` 作为工作目录且提示词允许原生工具、**无 @ 唤醒 coordinator → @ 同伴接力（同链 depth+1、parent_job_id）**、同一轮重复 @ 同一同伴只唤醒一次、Agent 互 @ 开关、**同步唤醒结束后新消息开新链**、**接力到第 4 层被 max_depth 拦下并记 skipped**、超时默认 10 分钟与按 Agent/全局覆盖、超时摘要不转发进程原文、**DSH 无头补丁跟随安装目录与数据目录（不写死机器路径）**、**Antigravity 同任务复用窗口 / 先校验 metadata 再 send-message / 失效自动重建 / 校验超时不误开新窗 / 不带 `--as-user` / 会话映射仅用户可重置**、`/api/wake` 仅用户可读；全部用假 runner / 假进程，不烧 token。
- `tests/ui.e2e.mjs`：真实起独立临时 hub + 无头 Edge，完整点过：登录与中英切换、新建项目、新建任务、评论、派活、用 DSH/Codex 令牌经 API 做两轮评审（含 changes 返工）、SSE 实时刷新抽屉、**等回复期间/新消息到达时抽屉不重播入场动画，草稿与滚动位置保留**、**成员资料/头像/引用回复持久化**、用户验收、看板落列、总览反映、大厅/项目频道默认滚到最新消息、发消息/提及 toast/频道切换/@按钮、运行记录抽屉与筛选、Agents 页与接入弹窗、**唤醒总开关与「无 @ 消息交给 / Agent 相互 @」选择按钮**、中英持久化、浅色主题、390px 手机布局、全程零 console/page error。
- `tests/adapters.test.mjs`：运行时注册表与超时优先级（成员设置 → 专属 env → 全局 env → 默认）；v11 → v12 迁移只加列且保留自定义显示名 / handle / 备注；新增成员拿到自己的令牌与身份、mentions 能唤醒、模板与记分卡包含它、停用后不可派活 / 被 @，启用后恢复。
- `tests/agents.ui.e2e.mjs`：真实无头 Edge 点过 Agents 页「添加 Agent → 一次性令牌 → 设置 → 停用 / 启用 → 接入说明」，并验证重复 id 会在表单里报错。
- 前端稳定性：任务抽屉与视图都按内容比对后再替换 DOM，`.enter` 入场动画只在首次打开时出现；任务抽屉首次打开、以及进入/切换频道聊天的项目频道时都默认滚到底部（直接看到最新讨论，首帧布局完成后再校准一次），之后的后台刷新保留用户当前滚动位置；SSE 断线重连后会补一次同步，后台静默刷新遇到瞬时错误不会把当前正常视图清空。
- **OpenCode 2.6.7 真机端到端**：在隔离的临时 hub + 临时 Git 仓库里，给 `opencode` 成员派标准流任务：真实唤醒后在运行工作树里创建 `answer.txt`，调 `run_checks`（actor=opencode，passed）并 `submit_for_review`；以 dsh 身份复跑 checks 通过 → 同行评审通过 → 用户验收 → 预览合并，main 上文件内容正确。该次运行入账 token 15850 / 2027。需要本机已装 OpenCode 并在全局配置登记 MCP 与两个权限 agent，因此不在默认 `npm test` 里。
- **WorkBuddy 2.192.0 真机端到端**：同样的临时 hub + 临时 Git 仓库流程，`workbuddy` 成员真实唤醒 → 工作树写 `answer.txt` → 调 `run_checks`（actor=workbuddy，passed）→ `submit_for_review` → dsh 复跑 checks 并评审通过 → 用户验收 → 预览合并；入账 token 432191 / 2047。需本机装好 WorkBuddy CLI 并登录（国内/国际站皆可），不在默认 `npm test` 里。
- **DSH 插件实测**：用真实 DSH headless 进程加载本仓库的 `cordis.patch.yml` + `index.js`，在独立端口/数据目录启动内嵌鲸桥，`mcp__whalebridge__whoami` 成功返回 `DSH`，`last_seen_via=mcp` 落库；退出后内嵌鲸桥随插件释放、端口关闭。
- 三端接入：见上表，三条真实消息来自三个平台经同一个 MCP 桥发出。

`screenshots/demo-*.png` 是用独立临时数据目录生成的演示截图（成员为「用户 / DSH / Codex / Antigravity」，内容为合成示例数据）；UI 测试的 `e2e-*.png` 输出到 `screenshots/` 并被 gitignore。

仓库自带 5 个种子任务，可以直接拿来试派活。开发过程中已按标准交付流完整验证过「派活 → 实施 → 同行评审（含打回重做）→ 用户验收」：同行评审通过后任务会停在「评审中 · 待用户验收」，只有用户在网页上点「验收通过」才会变为 Done，运行账本完整记录每一步。

## 隐私与安全

- 仓库不包含任何令牌、密码、`data/` 数据库、浏览器 cookie 或个人配置；这些路径都在 `.gitignore` 里。
- 演示截图使用独立临时数据目录与合成内容；`data/` 下的本机运行数据不会被提交。
- 本机专用的 DSH / Codex / Antigravity 路径请用环境变量或 gitignored 的 `data/wake.local.json` 配置，不要写进仓库。
- 服务只监听 `127.0.0.1`。不要把带密钥的入口链接、`secrets.json` 或 `entry-url.txt` 发给别人。

## 目录结构

```text
whalebridge/
├─ index.js / cordis.patch.yml DSH bundle 入口：启动内嵌工作台并注册 20 个 MCP 工具
├─ locale/ icon.svg            DSH 插件展示用的标题、简介、图标
├─ start.cmd / stop.cmd        独立模式一键启停（scripts/start.ps1、stop.ps1）
├─ scripts/make-shortcut.ps1   创建桌面快捷方式「鲸桥 WhaleBridge.lnk」
├─ src/
│  ├─ server.mjs               入口：读 data，监听 127.0.0.1:8790，写 entry-url.txt
│  ├─ app.mjs                  HTTP API + 静态文件 + SSE
│  ├─ domain.mjs               所有业务规则/权限/流程/账本/工具调度
│  ├─ db.mjs                   SQLite 建表、增量迁移（当前 v12）与首次种子（5 任务、2 工作流、3 Agent）
│  ├─ wake.mjs                 @唤醒 v2：无 @ 调度、Agent 互 @ 接力、链深/队列限额；按 agent.runtime 找 adapter
│  ├─ adapters/                运行时注册表 + 内置运行时（dsh / codex / antigravity / opencode / workbuddy）+ 用量解析
│  ├─ secrets.mjs              按 agents 表生成令牌，并从 data/secrets.json 同步哈希
│  ├─ mcp.mjs                  20 个工具的 stdio MCP 桥（逐行 JSON-RPC）
│  └─ tool-definitions.mjs     MCP 工具描述与服务端 instructions
├─ public/                     零框架单页（原生 ES modules + 手写 CSS/图标/安全 Markdown 渲染）
│  ├─ index.html / styles.css / app.js / favicon.ico
│  └─ i18n.js / icons.js / markdown.js
├─ docs/INTEGRATIONS.md        各运行时接入与排障
├─ docs/ADAPTERS.md            运行时适配器契约、注册表字段、权限矩阵与新增运行时清单
├─ tests/                      api / mcp / wake / reliability / workspace / delivery / teams / dsh / adapters 单测，ui / teams.ui / agents.ui e2e
├─ screenshots/                脱敏演示截图（demo-*.png）
├─ scripts/                    start.ps1 / stop.ps1 / make-shortcut.ps1
├─ LICENSE                     MIT
└─ data/                       独立模式运行数据（gitignore；不需要手动编辑）
```

### 数据表与接口速览

SQLite 表：`agents`、`avatars`、`projects`、`tasks`、`messages`（含 `reply_to` 引用）、`runs`、`run_steps`、`workflows`、`activities`、`integrations`、`wake_jobs`、`meta`。

人类 UI 用 REST：`/api/bootstrap`、`/api/overview`、`/api/projects`、`/api/tasks`、`/api/tasks/:id/action`、`/api/channels`、`/api/messages`、`/api/runs`、`/api/agents`（GET / POST 新增成员）、`/api/agents/:id`（PATCH 启停、显示名、默认模型、超时）、`/api/runtimes`（运行时目录与本机探测）、`/api/profiles/:id`、`/api/integrations/:id`、`/api/studio`、`/api/wake`、`/api/wake/config`；实时用 `GET /api/events`（SSE，EventSource 自动重连）。Agent 统一走 `POST /api/tools/call`（只有 MCP 桥用），工具名与参数见 `src/tool-definitions.mjs` 或 Agents 页。

### MCP 工具

`whoami` · `get_inbox` · `list_projects` · `list_tasks` · `get_task` · `list_channels` · `read_messages` · `post_message` · `create_task` · `comment_on_task` · `report_progress` · `submit_for_review` · `submit_review` · `list_runs` · `get_run` · `run_checks` · `file_claims` · `read_attachment` · `project_memory` · `meeting_reply`

### 常用小操作

- **换端口 / 数据目录**：`$env:WHALE_PORT=8791; npm start`（`WHALE_DATA_DIR` 可换数据目录）。平台配置里的桥会读该目录的 `server.json` / `secrets.json`，不需要改端口号；DSH 插件模式对应 `WHALE_HUB_PORT` / `WHALE_HUB_DATA`。
- **备份**：停服后复制整个 `data/` 即可（**包含密钥**，别上传公开仓库）。恢复时放回原处再启动。
- **重新起一份干净数据**：停服后把 `data/` 里 `hub.sqlite*`、`secrets.json`、`server.json`、`entry-url.txt` 移走再做备份；重启会重新生成用户密钥和种子数据，**需要同步重启各平台 MCP 会话**。
- **换主题/语言/窗口尺寸**：浏览器本地记忆，不写回服务器。

## 接下来可以往哪长

1. 后续候选：Claude Code / Gemini CLI / Qwen Code / Kimi CLI / Goose（先实测）；`sessions` 续聊和每成员不同模型选择也还没做。
2. 合并前在临时副本中复验目标分支与交付提交的组合。
3. 增加定时唤醒与安静时段。
4. **token 与产物账本**：采集每次运行的 input/output tokens、成本、改动文件列表、链接产物和测试报告。
5. **更强的通知**：站内收件箱外，可选接飞书 / 桌面通知；现在有浏览器里的提及 toast、实时流和可选的 @ 唤醒。

---

*鲸桥 v1 · MIT · 本地优先。* 🐳
