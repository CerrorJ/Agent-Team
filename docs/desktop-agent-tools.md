# 桌面对话工具与会话管理（0.25.0）

2026-12-23。嵌入式内核接入独立服务已有的四项能力。协议 1，数据 schema 17，只扩展 JSON 字段，不改表结构。

## 对话中的宿主工具

模型提交请求后立即结束本轮，内核处理后把结果交回同一个 CLI 会话，仍属于同一次执行。Codex 使用内置 MCP 工具，Claude 使用结构化输出。每次执行最多 20 轮，超过时以 `TOOL_ROUND_LIMIT` 失败。

请求不合规时，原因作为文字交回模型，由它改正后重新提交，不写入数据，也不让执行失败。

| 工具 | 可用条件 |
| --- | --- |
| `schedule_manage` | 单角色对话和团队主理人。团队成员没有 |
| `request_spec_approval` | 角色可修改文件，且配置了名为 `to-spec` 或 `to-tickets` 的技能 |

工具授权在创建执行时固定到 `Run.appTools`，之后修改角色不影响它。

### 定时任务

操作与独立服务一致：`list`、`add`、`addMany`、`update`、`remove`、`removeMany`、`removeAll`、`run`、`pause`、`resume`、`logs`。写入仍经过 `schedule.*` 命令的同一套校验。

- 只能操作当前对话所在的项目。
- `target` 填角色或团队的名称或标识，省略时沿用当前对话的执行者。
- 计划记录 `sourceTaskId`，指明由哪段对话创建。
- 提示词附带当前时间和时区，相对时间由模型换算。

### 产品方案

1. 角色把 Spec 与 Tickets 写入工作目录，提交两个相对路径。
2. 内核读取原文，生成 `spec` 类型的人工请求，执行进入 `waiting_approval`。
3. 用户要求修改时，意见回到原会话继续编写。
4. 用户确认时，执行直接成功并生成交付，不再另外验收。团队成员的方案确认后，结论交回主理人。

路径必须位于工作目录内，不能经过链接。Spec 与 Tickets 合计不超过 20 万字符、50 个任务文件。漏交或内容不合规时纠正一次，再次失败才结束执行。

与独立服务不同：不支持云文档交付，因为桌面执行没有网络权限；请求 30 天后过期，独立服务没有期限。

## 整理上下文

`task.compact { taskId, expectedVersion, instructions? }` 调用 CLI 的原生压缩，不产生执行或交付，也不改变任务状态。结果写入 `Task.compaction`。整理期间不能继续执行、重复整理或删除对话。内核退出时终止整理并记为 `COMPACTION_INTERRUPTED`，重启后不自动重做。

Codex 的原生压缩不接受 `instructions`，只对 Claude 生效。

## 从历史会话继续

`workspace.cliSessions { projectId, cli }` 只读列出项目目录下最近 20 个 CLI 会话，不返回会话正文。创建对话时传入 `historySession`，首次执行接续该会话。

- 已被某段对话接续过的会话不再列出，重复使用返回 `HISTORY_SESSION_IN_USE`。
- Git 项目仍在隔离目录中执行，提示词说明原目录里未提交的改动不在其中。
- Codex 会话记录了创建时的模型服务。受控执行不读取用户配置，其他服务的会话无法打开，列表以 `incompatibleProvider` 标明。
- 使用自定义模型配置时不能接续历史会话。

## Codex 云端应用

受控执行和整理上下文时关闭 `features.apps`。登录账号连接的云端应用会直接改动外部账号，不属于项目执行，两种权限都关闭。

2026-12-23 的真实测试中，Codex 收到“建一个定时任务”后，在登录账号里创建了云端自动任务，而不是调用 `schedule_manage`。关闭后复测通过。

## 技能元数据

`SKILL.md` 允许 `disable-model-invocation`。仓库自带的 `to-spec` 与 `to-tickets` 都含有该字段，此前无法导入。
