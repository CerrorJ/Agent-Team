import { ProjectFeishuStore } from './project-feishu-store.js'
import { flushProjectCard } from './project-feishu-notifications.js'
import { z } from 'zod'
import type { WorkspaceStore } from './workspace-store.js'
import type { WorkspaceService } from './workspace-service.js'
import type { FeishuBinding } from './feishu-contracts.js'
import type { FeishuCredentialResolver } from './feishu-runtime.js'
import {
  createFeishuTransport,
  type FeishuTransportFactory,
  type FeishuTransport,
} from './feishu-transport.js'
import { RoleFeishuStore } from './role-feishu-store.js'
import {
  flushRoleFeishuNotification,
  roleDeliveries,
} from './role-feishu-notifications.js'
import {
  deliveryCounts,
  deliveryErrorCode,
  FeishuDeliveryLedger,
} from './feishu-delivery.js'
import { feishuCredentialError } from './credential-contracts.js'
import { roleActionBinding } from './feishu-action-route.js'
import { receiveFeishuMessage } from './feishu-inbox.js'
import { applyFeishuStop } from './feishu-stop.js'
import { applyFeishuAction } from './feishu-actions.js'
import { publicError } from './public-errors.js'

export interface RoleFeishuSessionOptions {
  store: WorkspaceStore
  service: WorkspaceService
  binding: FeishuBinding
  roleId: string
  credentials: FeishuCredentialResolver
  projectOnly?: boolean
  factory?: FeishuTransportFactory
}

/** 每个应用只持有一条认证连接；同应用的历史配置按请求自身快照验证身份。 */
export class RoleFeishuSession {
  private transport: FeishuTransport | undefined
  private closed = false
  private phase: 'disconnected' | 'connecting' | 'failed' = 'disconnected'
  private errorCode: string | null = null
  private timer: ReturnType<typeof setInterval> | undefined
  private inFlight: Promise<void> | undefined
  // 重新连接会创建新会话，失败记录随之清空，等同于用户明确重试。
  private readonly ledger = new FeishuDeliveryLedger()

  constructor(private readonly options: RoleFeishuSessionOptions) {}

  private starting: Promise<void> | undefined
  get projectOnly() {
    return this.options.projectOnly ?? false
  }
  matches(bot: FeishuBinding) {
    return this.options.binding.id === bot.id
  }
  connectionState() {
    return this.transport?.state() ?? this.phase
  }
  connectionError() {
    return this.connectionState() === 'failed'
      ? (this.errorCode ?? 'FEISHU_NETWORK_FAILED')
      : null
  }
  topicApi() {
    if (!this.transport?.topics) throw new Error('FEISHU_NOT_CONFIGURED')
    return this.transport.topics
  }
  ready() {
    return this.starting
  }
  start(previous?: Promise<void>) {
    this.starting = previous
      ? previous.then(() => this.initialize())
      : this.initialize()
    return this.starting
  }
  private async initialize(): Promise<void> {
    if (this.closed) return
    this.phase = 'connecting'
    let secret: string
    try {
      secret = z
        .string()
        .min(1)
        .max(16384)
        .parse(
          await this.options.credentials({
            reference: this.options.binding.credentialRef,
            appId: this.options.binding.appId,
          }),
        )
    } catch (error) {
      const failure = feishuCredentialError(error)
      if (!this.closed) {
        this.phase = 'failed'
        this.errorCode = failure.message
      }
      throw failure
    }
    if (this.closed) return
    this.transport = (this.options.factory ?? createFeishuTransport)({
      binding: this.options.binding,
      secret,
      onAction: (raw) => this.action(raw),
      onMessage: (raw) => this.message(raw),
    })
    this.timer = setInterval(() => this.tick(), 1000)
    this.timer.unref()
    void this.transport.start().catch(() => this.networkFailed())
  }

  status() {
    const total = { pending: 0, retrying: 0, failed: 0, uncertain: 0 }
    for (const binding of this.bindings()) {
      const counts = deliveryCounts({
        ledger: this.ledger,
        ...roleDeliveries(this.options.store, binding),
      })

      total.pending += counts.pending
      total.retrying += counts.retrying
      total.failed += counts.failed
      total.uncertain += counts.uncertain
    }
    return {
      appId: this.options.binding.appId,
      state: this.transport?.state() ?? this.phase,
      errorCode: this.errorCode,
      pendingNotifications: total.pending,
      retryingNotifications: total.retrying,
      failedNotifications: total.failed,
      uncertainNotifications: total.uncertain,
    }
  }

  close(): void {
    this.closed = true
    clearInterval(this.timer)
    this.transport?.close()
    this.transport = undefined
    this.phase = 'disconnected'
    this.errorCode = null
  }

  async drain(): Promise<void> {
    await Promise.all([this.inFlight, ...this.replies])
  }

  private bindings(): FeishuBinding[] {
    if (this.projectOnly) return []
    return new RoleFeishuStore(this.options.store)
      .bindings()
      .filter(
        (binding) =>
          binding.appId.toLowerCase() ===
          this.options.binding.appId.toLowerCase(),
      )
  }

  /** 回话是否送达不影响业务；失败时用户仍能从卡片和桌面看到状态。 */
  private message(raw: unknown): void {
    const { transport } = this
    if (this.closed || !transport) return
    this.track(
      receiveFeishuMessage({ ...this.options, transport }, raw).catch(
        () => undefined,
      ),
    )
  }

  private readonly replies = new Set<Promise<void>>()
  private track(reply: Promise<void>): void {
    this.replies.add(reply)
    void reply.finally(() => this.replies.delete(reply))
  }

  private action(raw: unknown) {
    try {
      if (this.closed) throw new Error('FEISHU_IDENTITY_MISMATCH')
      if (applyFeishuStop({ ...this.options, raw }))
        return { toast: { type: 'success', content: '正在停止任务' } }

      const binding = roleActionBinding({
        store: this.options.store,
        appId: this.options.binding.appId,
        raw,
      })

      if (
        this.projectOnly &&
        !new ProjectFeishuStore(this.options.store)
          .routes()
          .some((route) => route.scope === binding.id)
      )
        throw new Error('FEISHU_IDENTITY_MISMATCH')
      applyFeishuAction({ ...this.options, binding, raw })
      return {
        toast: {
          type: 'success',
          content: '决定已提交，请以拾线中的最新状态为准',
        },
      }
    } catch (error) {
      return { toast: { type: 'error', content: publicError(error).message } }
    }
  }

  private tick(): void {
    if (this.inFlight || this.closed || this.transport?.state() !== 'connected')
      return
    this.inFlight = this.flush()
      .catch(() => {
        if (!this.closed) this.errorCode = 'INTERNAL_ERROR'
      })
      .finally(() => {
        this.inFlight = undefined
      })
  }

  private async flush(): Promise<void> {
    let failure: unknown
    for (const binding of this.bindings()) {
      if (this.closed || !this.transport) return
      try {
        await flushRoleFeishuNotification({
          store: this.options.store,
          binding,
          transport: this.transport,
          ledger: this.ledger,
        })
      } catch (error) {
        failure = error
      }
    }
    await this.flushProjects()
    if (!this.closed) this.errorCode = deliveryErrorCode(this.ledger, failure)
  }

  // 空闲项目不重复扫描全部任务、执行和请求。SQLite 单写连接的任何变更都会唤醒投递。
  private lastScan = -1
  private retryAt = 0
  private async flushProjects() {
    const { store } = this.options

    const changes = Number(
      store.database.prepare('SELECT total_changes() AS count').get()?.count,
    )

    if (this.lastScan === changes && Date.now() < this.retryAt) return
    this.lastScan = changes
    this.retryAt = Date.now() + 30000
    const channel = new ProjectFeishuStore(store)
    for (const route of channel.routes()) {
      if (this.closed || !this.transport) return
      try {
        if (this.matches(channel.bot(route)))
          await flushProjectCard({ store, route, transport: this.transport })
      } catch {
        continue
      }
    }
  }

  private networkFailed(): void {
    if (this.closed) return
    this.transport?.close()
    this.transport = undefined
    this.phase = 'failed'
    this.errorCode = 'FEISHU_NETWORK_FAILED'
  }
}
