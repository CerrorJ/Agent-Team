# 双向执行与运行中插话

0.28.0 起，内核可以用 `codex app-server` 执行 Codex 的可写角色：回复逐字显示，执行中可以插话，停止时先让 Codex 自己中断。**默认关闭**，不打开时所有执行仍走 `codex exec` 与 `claude -p`。

## 打开方式

- 嵌入入口启动参数加 `--interactive=codex`；写错名称时内核拒绝启动，不会悄悄忽略。
- 直接使用 `createKernel` 时传 `interactiveClis: ['codex']`。

打开后仍走 `codex exec` 的情况：只读角色（app-server 不能忽略用户配置里的 MCP，会绕过只读限制）、独立飞书服务，以及下文的后备。

## 执行段

每段仍是一个独立进程，段结束即退出，PID 证据、`STATE_UNCERTAIN`、崩溃对账和人工请求的语义不变。人工请求工具一完成就结束进程，所有者决定后用新进程续接同一会话。两种方式的会话可以互相续接。

`src/cli/interactive.ts` 是各家 CLI 共用的接口：`open` 启动或续接并送入首条消息，`send` 插话，`interrupt` 中断，`close` 断开。进程、超时、停止和结果归并由 `interactive-runner.ts` 统一处理，协议差别只在连接实现里。工作何时全部完成由连接判断，不能用“出现一个结果”代替，因为插话后可能先后出现多个结果。

## 后备

只有确认模型没有收到任何内容时才改用 `codex exec`，活动记录写入 `fallback:<原因>`：

| 原因                  | 含义                                       |
| --------------------- | ------------------------------------------ |
| `unsupported_version` | Codex 低于 0.172.0，或无法识别版本         |
| `open_rejected`       | 握手或打开会话被拒绝                       |
| `open_unanswered`     | 握手或打开会话时进程退出、断开或超时       |
| `protocol_mismatch`   | 答复里没有会话标识                         |
| `turn_rejected`       | 首条消息被明确拒绝，并且没有开始执行的通知 |

首条消息已经发出但没有答复时，无法判断模型是否开始，按失败处理，不改用 exec。用户已停止、已超时或进程终止未确认时也不改用。

## 停止

先发 `turn/interrupt`，最多等 3 秒，然后一律用原有的终止端口结束整棵进程树。中断得到答复只表示 Codex 收到请求；是否已停止仍以终止端口的确认为准，不能确认时保持 `STATE_UNCERTAIN`。

## 插话：`run.steer`

```json
{
  "type": "run.steer",
  "runId": "<执行>",
  "message": { "id": "<客户端生成的 UUID>", "text": "……" }
}
```

命令先把消息存入任务的 `supplements`，提交后再送入，所以返回成功表示消息已保存，不表示模型已收到。同一 `id` 重复提交不会再次保存或送入；同一 `id` 换了内容返回 `IDEMPOTENCY_CONFLICT`；不是该任务最新一次执行返回 `STALE_RUN`。插话不能代替审批。

送达情况在消息的 `delivery.state`：

| 状态        | 含义                                 | 下次执行                       |
| ----------- | ------------------------------------ | ------------------------------ |
| `pending`   | 已保存，等模型开始后送入             | —                              |
| `sending`   | 正在送入                             | —                              |
| `delivered` | Codex 已写入会话                     | 续接同一会话时不重发           |
| `deferred`  | 确定没有送入                         | 带上，任务回到可执行           |
| `uncertain` | 送入途中断开或内核退出，无法判断结果 | 带上，并提醒模型不要重复处理   |

`delivery.runId` 是当时要送入的执行。`deferred` 与 `uncertain` 不会在之后改写；消息是否已随后续执行带上，看该执行的 `supplementSnapshot`。执行在排队、等待人工或等待团队成员时收到的消息，以及没有打开双向执行时的消息，都直接记为 `deferred`。内核重启时，遗留的 `pending` 改为 `deferred`，`sending` 改为 `uncertain`。

能力名 `run-steer`。数据版本升为 20，只加读取门禁；旧内核会拒绝打开升级后的数据。

## 实测得到的 Codex 行为

以下来自 codex-cli 0.172.0，升级 Codex 后应重新核对：

- `turn/steer` 返回成功只表示受理。受理后立即中断，消息会丢失；带同一 `clientId` 的用户消息出现后才算送达。
- Codex 不按 `clientUserMessageId` 去重，重复发送会送入两次，因此由内核去重。
- 在 Git 目录里给 `thread/start` 传 `cwd` 并使用完全访问，Codex 会把该目录作为受信任项目写进用户的 `config.toml`，所以不传，由进程当前目录决定。`thread/resume` 必须传 `cwd`，否则沿用旧会话的目录；它不写配置。
- 续接时不指定模型会沿用旧会话的模型，而 exec 使用当前默认值，所以续接前先取默认模型并明确传入。
- stderr 是运行日志，会混入与本次执行无关的报错，不参与失败分类。

没有使用 `experimentalApi`，也不读取登录凭据。

## 验证范围

自动测试使用假的 app-server 进程，覆盖握手、续接、逐字输出、人工请求、停止与插话的竞态、重复提交、进程中途退出和后备。macOS 上另用真实 Codex 与真实模型验证过逐字输出、插话、中断、续接 exec 创建的会话和人工请求。Windows 尚未在真机上验证。
