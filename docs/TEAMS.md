# 团队、复验和 DSH 侧栏

## 第一次派活

1. 在 Agents 页选择「新建模板」。标准交付需要两位不同的成员。快速交付跳过同行评审，配置了验收命令的任务只能使用标准交付。
2. 模板里的成员候选来自当前已启用的 Agent（含 1.7.0 之后在 Agents 页添加的成员）。模型 ID 留空时沿用客户端设置或成员的默认模型。DSH 无头模式通过官方 DeepSeek 路由选择模型，Codex 调用客户端的模型选项；两者支持宿主默认、只读和工作区读写。Antigravity 只能选宿主默认，工具权限由桌面端管理。可选权限档位由运行时适配器声明（见 [ADAPTERS.md](ADAPTERS.md)）。请为需要写代码的执行者选择可写权限。
3. 新建项目，指定可信 Git 仓库的根目录。为任务填写相对写入范围和可信测试命令，如 `node --test tests/cart.test.mjs`。命令会在本机账户下运行。新副本中只包含提交的文件，检查需要的依赖请自行准备。
4. 将任务设为可开工，点击派活并选择模板。鲸桥保存模板版本，实施和评审步骤按当时的配置自动唤醒。已在其他程序里打开的会话保留原权限和模型。
5. 在工作流详情核对实施与复验的提交编号、命令、日志和退出码。验收通过后点击预览合并，再确认目标与变更。主分支已有新提交时，请在合并后重新验证组合结果。

工具权限只设置客户端原生的读写模式，不能代替系统级隔离。工作树用于隔离文件状态。验收命令、外部 MCP、客户端插件以及已在运行的程序各有自己的权限。若客户端限制写入 Git 元数据，需在对应工作树手动提交后再交付。

## 统计口径

- 成员质量指标按实施人归属，Token 归实际执行步骤的成员。模板汇总包含实施和复验。一次通过率为首次同行评审直接通过的运行数除以已有首次评审结论的运行数。快速交付、未评审的运行不进入分母。初审打回后再通过，首次仍记作未通过。
- 仅解析鲸桥自动唤醒的任务步骤。DSH 读取每步结束时明确给出的用量，Codex 读取回合完成时的输入和输出。按唤醒记录去重。会议、普通聊天、手动 MCP 操作以及未报告用量的客户端不纳入统计。Antigravity 暂无可靠用量来源；以后接入的运行时若适配器拿不到可靠用量，仍显示「—」。
- 单价可留空。预估费用为记录到的输入和输出 Token 分别乘以派活时保存的每百万 Token 人民币单价，再除以一百万并求和。只累加同时有用量和单价的部分。缓存、免费额度、套餐、折扣和额外费用请以服务商账单为准。

## 在 DSH 打开看板

1. 用 README 中的插件方式安装并重载 DSH。已单独启动鲸桥的用户可以将插件的 `autoStart` 设为 `false`，并配置相同的 `dataDir` 和 `hubUrl`。同一份数据库只运行一个服务。如果已手工注册同名 MCP，请避免重复注册。
2. 打开工作台的 Agents 页面，点「连接 DSH 侧栏 → 生成并复制」。在 DSH 会话右侧栏的新标签页选择「鲸桥」，填入本机端口和临时连接码。请勿粘贴用户入口或 MCP 令牌。连接码仅在内存中保留，8 小时、服务重启、撤销或重新生成后失效。连接允许查看本机项目和任务、关联会话及同步，不能派活、执行验收命令、批准或合并。
3. 选择目标项目，点「关联当前会话」或「同步 Agent Teams」。同步只从本次会话读入鲸桥，点击时执行，最多 200 项。可在任务详情手动关联或解除会话。DSH 自动唤醒上报的会话 ID 会附到对应任务。
4. 首次导入保留依赖关系和有效的相对路径，无法映射的写入范围在详情显示。新任务进入待整理，不自动执行。重复同步按项目、会话、原生任务 ID 和修订号去重。只自动更新仍在待整理且未手改的标题、说明、依赖与写入范围。已派活、本地已修改或上游已删除的任务保留本地内容。解除原生映射后，再次导入可能生成新任务。
5. 原生任务的完成状态用于参考。鲸桥的验收和合并仍由负责人决定。同步不会回写 DSH。依赖缺失或循环时整批回滚。

## English quick start

Use the Agents page to save a template and choose a worker and a different reviewer. Dispatch a ready task with a trusted Git repository and a test command. Check both logs against the submitted commit before accepting. Preview and confirm the local merge separately.

For the sidebar, install the bundle, open a session in local DSH, then pick WhaleBridge in the right sidebar. Generate a temporary code on the workbench Agents page. Select a project and link the session or manually import its Agent Teams tasks. Sync is one-way. Local edits, dispatch and acceptance stay under the owner's control.
