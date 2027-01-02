# 嵌入式内核 M4 开发版

正式开发授权日期：2026-10-22。独立飞书服务仍使用 `pnpm start:once`，
其入口、配置及生产数据未迁移。嵌入入口不加载该配置；飞书只通过另行显式绑定的专用应用连接，不自动连接已有服务。

`createKernel({dataDirectory, sourceCommit, onEvent})` 显式打开独立 SQLite 数据目录。
协议 1、schema 13（确切内核版本及提交见 manifest.json）；支持 handshake、health、events、shutdown，
以及 workspace.snapshot / command / run / delivery。项目、角色版本、Task/Run、
Codex/Claude 执行、隔离 worktree、停止/重试、交付/验收、对象版本和依赖团队已接入共享入口。
三类人工请求、同 Run 新段续接与飞书渠道适配已加入；真实飞书租户仍待专用凭据验证，不能以端口测试代替。
固定来源、技能预览/安装/卸载及Run副本已接入，详见[M4开发记录](m4-skills.md)。当前仍在桌面联调与阶段验收。
实例锁使用专用 SQLite 独占事务，关闭或进程死亡后释放；第二实例直接失败。
不允许指向旧服务 data 目录。导入模块没有飞书或进程启动副作用。

构建：`pnpm install --frozen-lockfile && pnpm build:kernel`。
产物 `dist-kernel/` 包含无第三方运行时安装依赖的 ESM bundle、协议类型、
来源 manifest 与许可说明；使用 Node 内建 SQLite，不引入额外原生 ABI 模块。
运行时要求 Node >=22.13 且提供 node:sqlite，桌面打包测试必须验证内嵌版本。
打包：先创建 artifacts 目录，在 dist-kernel 中执行 `npm pack --pack-destination ../artifacts`，避免根工程的 pnpm devEngines 限制。
正式消费必须从已提交的干净检出构建，锁定源提交和 tarball SHA-256。

校验：`pnpm build`、`pnpm lint`、`pnpm format:check`、`pnpm test`。
新增测试验证无飞书导入、输入拒绝、事件重启恢复、实例互斥与协议不兼容。
旧独立飞书入口仍保持兼容，不与新嵌入渠道共同消费同一应用事件或操作同一数据目录。
从旧 schema 升级前，使用 SQLite VACUUM INTO 保存一致备份；旧内核拒绝较新 schema。
默认测试不调用付费模型；真实 CLI 集成单独执行并记录。未知旧进程保留待确认，不自动重放。

0.8.0新增固定`kernel.cliCheck`版本/默认CLI账户状态检查；不调用模型、不自动登录，也不写角色就绪证明，详见[CLI检查边界](cli-inspection.md)。探针输出脱敏、限时限量及活内核内的进程归属/退出守卫不等于跨崩溃恢复，后者仍待补充。

0.9.0新增`role.copy`，事务内复制确切当前配置为独立未启用草稿；不继承试运行、Run或渠道身份，详见[复制边界](role-copy.md)。旧Role/Run格式和schema8保持；复制不调用Git、CLI或网络。

0.14.0 新增 `task.updateRunInput`。任务保存用户补充与同 CLI 的指定模型配置版本，预检和新 Run 固定同一份输入。运行中可以保存给下次，现有 Run 和审批续接保留原快照。schema 13 只扩展 JSON 读取门禁，保留旧记录与 schema 12 备份读取能力。

0.15.0 新增只读 `workspace.taskTimeline`。查询范围为给定任务与其子任务，按已持久化事件序号从新到旧分页。结果包含实际执行角色、状态、交付验收和已应用上游交付的引用。响应只投影详情所需字段，协议与数据版本保持为 1 和 13。

0.17.0 普通文件夹项目可以执行，沿用原始 Agent-Team 在会话工作目录直接运行 CLI 的方式。项目注册时不是 Git 仓库根（`gitAtRegistration: false`）且仍不是仓库根时，新 Run 记录 `workspaceMode: 'shared'`、空基线和空执行分支，直接以项目目录为工作目录。不建隔离分支，不生成 diff，交付只有回答。同项目单写者仍由调度规则保证。普通文件夹的角色试运行使用 `scratch` 内核自有空目录，不写入用户文件夹。共享目录的固定技能每段放入、结束移除。预检用 `SHARED_FOLDER_READY` 和 `project.workspaceMode` 告知界面。注册为 Git 的项目丢失仓库仍按原错误拒绝，不降级。旧 Run 缺省按 `isolated` 读取，协议与数据版本保持为 1 和 13。

0.18.0 新增内置执行者 `role.ensureBuiltin { cli }`：每个 CLI 一位，名称、职责、权限（可修改项目文件）和模型（CLI 默认）固定，角色带 `builtin` 标记。只有本机能找到该 CLI 才创建，重复调用返回同一位。内置执行者不经试运行，就绪状态恒为已启用；执行前检查仍每次重新发现 CLI，登录状态与其他角色一样标记为未验证。修改、试运行和启停一律拒绝（`BUILTIN_ROLE_FIXED`），复制出的角色是普通草稿。字段可缺省，协议与数据版本保持为 1 和 13。

0.19.0 新增两项：其一，`role.archive { roleId, expectedReadinessVersion }` 删除（归档）角色。就绪记录写入 `archivedAt` 后不再随配置版本重置；已归档角色不能保存、试运行、启用、执行、被新任务或新团队引用（`ROLE_ARCHIVED`），历史 Run 的角色快照不变。内置执行者（`BUILTIN_ROLE_FIXED`）、仍在某个团队最新版本中的角色（`ROLE_IN_TEAM`）和有未结束执行的角色（`ROLE_RUN_ACTIVE`）不能归档。其二，`workspace.runPreview` 增加 `steps`（最多 80 条，含 `label`、可选 `detail` 与 `running/done/failed` 状态）和 `omittedSteps`，来自 CLI 的工具开始/结束事件，只保存在内存中、执行结束即丢弃；原有活动记录仍只保存工具名。协议与数据版本保持为 1 和 13。

0.23.0 对话续接、角色与 CLI 分离、自主协作和按目录并发，见[桌面对话与自主协作](desktop-conversations.md)。角色试运行命令已移除，上文关于试运行、启用门禁和同项目单写者的描述只适用于更早版本。数据版本升为 15。

0.24.0 新增定时任务，见[桌面定时任务](desktop-schedules.md)。能力名 `schedules`，数据版本升为 16，只新增 `schedules` 与 `schedule_runs` 两张表。

0.25.0 新增对话中管理定时任务、产品方案确认、整理上下文和从历史 CLI 会话继续，见[桌面对话工具与会话管理](desktop-agent-tools.md)。能力名 `agent-schedules`、`product-spec`、`context-compaction`、`cli-history`，数据版本升为 17。受控 Codex 执行不再加载登录账号的云端应用。

0.26.0 新增两项。其一，`kernel.cliCheck` 的模型目录附带 `efforts`（CLI 为该模型公布的强度档位；缺省表示没有说明，空数组表示不能调整）和 `isDefault`；推理强度字段随之不再限于固定清单，数据版本升为 18，只加读取门禁。其二，`workspace.skillSearch` 搜索 skills.sh 收录的公共仓库，省略 `query` 时返回其当前热门榜，`workspace.skillLocate` 把选中的技能定位到默认分支当前提交、技能目录和就近的许可证文件。两者只读、不写入工作台；安装仍走 `skill.source.save`、`skill.import`、`skill.activate`，所有者须核对内容与许可证。仓库别处的符号链接不再阻止安装，技能目录内的仍然拒绝。能力名 `model-efforts`、`skill-discovery`。

0.27.0 让桌面的执行方式与独立飞书服务一致，见[桌面直接对话与飞书派活](desktop-direct-and-feishu.md)。可修改文件的角色有完整工具、命令与联网，并沿用本机 CLI 配置；审批被拒绝或超时后由 CLI 收尾汇报；新增 `project.ensureDefault`、执行用量和飞书消息派活。能力名 `default-workspace`、`run-usage`、`feishu-dispatch`，数据版本升为 19，新增 `feishu_topics` 表并扩展项目与 Run JSON。

0.28.0 新增 Codex 可写角色的双向执行（默认启用，没有开关）和执行中插话命令 `run.steer`，见[双向执行与运行中插话](interactive-execution.md)。能力名 `run-steer`，数据版本升为 20，只扩展任务与 Run 中消息的 JSON，加读取门禁。

0.29.0 起 Claude 角色也使用双向执行，默认启用：可写与只读角色都能接收 `run.steer`，停止时先让 Claude 自己中断。命令、能力名和数据版本不变。需要 Claude Code 2.1.332 或更新版本，更早的版本自动改用一次性执行。

0.30.0 新增 `agy-acp` 能力。可写角色、内置执行者和对话引擎可选择 `cli: 'agy'`，使用本机 Google Antigravity CLI。协议仍为 1，数据版本升至 21，扩展 CLI 标识的读取门禁，保留原有业务表。升级前请备份，旧内核不能打开新版本数据库。诊断工具列表增加 `agy`，`kernel.cliCheck` 仅接受其版本检查，其他检查返回不可用。详见[双向执行与运行中插话](interactive-execution.md)。

## 0.31.1 原对话换 CLI

在 task.updateRunInput 中随 supplement 传 cli，可选 model。只允许上次执行已确认结束的顶层对话。新的 Run 沿用原工作目录，原生会话不跨 CLI 复用，旧审批和旧附件不转交。原始目标、用户补充、近期回复、澄清和退回意见来自同一任务。较长的可见记录通过本次临时只读文件按需查阅。飞书同话题可用 /claude 或 /codex 加新要求切换。

workspace.mergePreview 返回完整合并差异及目标 head、结果 tree。桌面交给 delivery.merge 的 preview 包含这两个版本。合并前另校验源树与交付是否一致。workspace.projectFiles 只列项目 Git 跟踪路径。workspace.pullStatus 仅在明确查询时通过本机已登录的 gh 读取 GitHub origin 对应执行分支的 PR 及检查结果，不推送、不创建 PR。没有 gh 时仍可通过对话或外部 Git 工具处理。

## 0.31.0 与 0.32.0 开发线

0.31.0 合并两条曾独立使用数据版本 20 的开发线，升级为 22，保留会话交接、附件、合并、插话和 ACP。版本检查的可选 execution 字段描述内嵌模式按版本预估的输入与执行方式。它不证明模型已登录或支持图片。三种双向协议仅把本轮新增的图片传给 CLI。Antigravity 未声明图片支持时不会发送这次请求。

0.32.0 协议 1，数据版本 23，能力 native-approval。新任务的 engine.nativeApproval 可显式设为 true，仅用于可写执行者。它随任务及 Run 固定，换 CLI、更新模型与续接时保留。旧对话保持原行为。启用后不再使用跳过权限的参数，双向启动失败不退回一次性执行。Codex 要求 workspace-write 和 on-request 的握手回执，目前只处理命令审批。Claude 处理 can_use_tool。Antigravity 只接受包含原始参数及单次授权选项的权限请求。

当前只在桌面处理即时权限。workspace.snapshot 的 nativeRequests 只包含活连接的临时参数，桌面所有者通过 run.native.resolve 提交 runId、requestId、decision（allow-once 或 deny）。两分钟内未答复拒绝。决定与命令回执同事务提交，随后送往原连接。活动事件只记录标识与摘要，接受命令不能证明外部操作成功。停止、撤销和断连令旧请求失效，重启不重放。遇到未确认进程沿用原有对账。业务审批、团队交接和定时任务仍使用原来的状态与授权。

原生 CLI 的允许规则、Hooks 或外部工具可能直接执行而不询问。此选项不能作为生产操作的强制拦截保证。升级前备份数据，不用旧内核打开已升级的数据目录。

## 0.33.0 原生事件与同段查询

协议 1，数据版本 24。execution-observations 为 workspace.runPreview 增加可选 execution、plan、diff、workers。按执行段计时，里程碑是从该段 CLI 参数准备开始的累计毫秒，重试后显示最近一次进程的里程碑。未回报的模型和推理档位留空。差异是最新 CLI 报告的限量片段，工作区及交付核对仍为准。结束后仅 workspace.activity 的 execution_summary 返回该段协议、续接标志、模型来源、回退原因和耗时。进程失败或日志写入失败可能没有摘要。

claude-host-tools 由新任务 engine.claudeTools 显式启用，独立于 nativeApproval，仅可写 Claude 使用。每段分配专用 MCP 名称及回执，普通回复直接返回。业务请求需对应的工具调用与成功回执，按原有进程结束和领域校验发布。旧任务、只读角色仍使用结构化结果。

schedule-query 仅在已有 schedule_manage 权限且加载内核 MCP 时提供。schedule_query 支持 list 和 logs，通过单段私有管道向内核读取本项目摘要。每段最多 40 次，结果最多 16000 字符。停止、断连收尾或执行结束关闭管道。查询不可用时可走原 schedule_manage。所有写操作、审批、派活保留原有执行段边界。未开放任意后台进程或跨任务复用。

## 0.34.1 原生提问、技能和执行观测

协议 1、数据版本 24。仅在已启用原生询问的桌面执行中，当前 Codex 轮次的 item/tool/requestUserInput 和 Claude 的 AskUserQuestion 可生成带 questions 的临时请求。run.native.resolve 用 answer 提交按题排序的二维字符串数组，或用 skip 跳过。内核校验选项、请求类型、执行段、时效和幂等键。回答不授予操作权限，不产生业务审批决定。明示密文的问题不展示。请求最长保留两分钟，断开后不重放。事件只记摘要，CLI 本身可能保留答复。Antigravity 继续使用已有权限交互和业务澄清。

宿主 MCP 进程可通过本段私有通道回报一次 toolLoadMs，从子进程启动计到注册并连接传输层。该值不计入调度查询次数，不含第三方工具，也不能与累计节点相加。无数据时省略。隔离工作树缺少约定文件时，missingFiles 只列固定相对文件名。用户技能版本来自元数据的可选声明，角色技能仍以固定摘要校验。

后台进程和复用只作隔离验证。前台限制、单段时限、停止与恢复策略不变。macOS 同组作业退出测试不能证明脱离进程组的作业或 Windows 进程树安全。

## 0.35.0 握手、宿主提问与未完成结果

协议 1、数据版本 24。Codex 握手能读取带空格的客户端名前缀，并继续核对最低版本与当前会话的沙箱、审批策略。Claude Code 的可选原生交互同时声明 host 审批目标和 stdio 控制通道，权限决定和信息回答继续使用各自的请求校验。

Claude 结构化输出可用 kind=incomplete 表示工作未完成。受控 Claude 返回操作型工具拒绝且没有有效业务请求时，内核将本轮标为待核对的失败。跳过信息问题不算操作拒绝。两种情况都保留工作区、会话和限长的原因摘要，任务可继续且不生成可验收交付。正常业务请求仍先处理。工具拒绝是保守判据，CLI 可能已通过其他操作完成部分工作。任务验收继续依赖项目定义的检查和原有流程。

## 0.36.1 原生工具权限与 Antigravity 子任务

协议 1、数据版本 24。Claude 的规范 MCP 工具名可以携带空对象参数进入一次性权限询问，空命令、非对象输入和超长参数依旧拒绝。宿主用当前执行段的真实服务名标记工具权限用途，查询和发起业务请求单独说明。该标记不会授予权限，也不会替代正式审批。

Antigravity 的 invoke_subagent 事件按本次 ACP 会话内的工具调用 ID 归并。普通工具更新不计入子任务，结束后重复或乱序的运行更新不起作用，关闭观察后不保留子任务正文。Antigravity 可以沿用 CLI 自身的 MCP 配置。执行器仍在 ACP 请求里只添加当段受信任的宿主服务，没有复制用户的 MCP 配置或凭据。

固定技能提示分列技能包摘要和清单路径。技能包摘要对应 manifest.json 的 digest 字段，资源逐文件摘要对应 files[].sha256。读取以清单所在的实际安装目录为准。内核继续在执行前后校验已固定的技能包和逐文件内容。

0.36.2 合入 0.31.1 的交接修复：长历史在人工答复和会话续接后重新提供，执行中送达的插话归入历史。协议与数据版本不变。

0.36.3 修复 macOS 上 CLI 启动即退出时被误判为停止未确认：进程组只剩尚未回收的进程时系统返回 EPERM，内核改为限时等待进程组消失后再确认，随后照常退回一次性执行。限时内未消失仍保持未确认。协议与数据版本不变。
