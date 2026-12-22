import {
  FeishuTransportError,
  type FeishuFailureKind,
} from './feishu-delivery-errors.js'
import type { FeishuTransport } from './feishu-transport.js'

export interface DeliveryItem {
  key: string
  sequence: number
}

interface Failure {
  kind: FeishuFailureKind
  sequence: number
  attempts: number
  retryAt: number
}

const messageBackoff = { base: 5_000, limit: 10 * 60_000 }
const connectionBackoff = { base: 1_000, limit: 30_000 }

const backoff = (
  { base, limit }: { base: number; limit: number },
  attempts: number,
): number => Math.min(limit, base * 2 ** Math.min(attempts - 1, 20))

/**
 * 按绑定和消息隔离的失败记录，只存在于一次连接的生命周期内，不写数据库。
 * 进程重启或用户重新连接后，每条未完成的消息会再尝试一次；首发正文、UUID
 * 与去重期限仍由数据库约束，因此不会多发卡片。
 */
export class FeishuDeliveryLedger {
  private readonly scopes = new Map<string, Map<string, Failure>>()
  private connectionFailures = 0
  private pausedUntil = 0
  constructor(private readonly now: () => number = Date.now) {}

  /** 未失败过的优先，其次是最早到期的重试项；坏消息因此不会占住队首。 */
  next<T extends DeliveryItem>(scope: string, items: T[]): T | undefined {
    const failures = this.prune(scope, items)
    if (this.now() < this.pausedUntil) return undefined
    const fresh = items.find((item) => !failures?.has(item.key))
    if (fresh || !failures) return fresh
    return items
      .filter((item) => this.ready(failures.get(item.key)!, item))
      .sort(
        (a, b) =>
          failures.get(a.key)!.retryAt - failures.get(b.key)!.retryAt ||
          a.sequence - b.sequence,
      )[0]
  }

  succeeded(scope: string, item: DeliveryItem): void {
    this.scopes.get(scope)?.delete(item.key)
    this.resume()
  }

  failed(scope: string, item: DeliveryItem, kind: FeishuFailureKind): void {
    const failures = this.scopes.get(scope) ?? new Map<string, Failure>()
    this.scopes.set(scope, failures)
    let attempts = failures.get(item.key)?.attempts ?? 0
    let retryAt: number
    if (kind === 'connection') {
      // 整条连接一起暂停；消息自身的失败次数不变，恢复后不会背上断网期间的退避。
      this.connectionFailures++
      this.pausedUntil =
        this.now() + backoff(connectionBackoff, this.connectionFailures)
      retryAt = this.pausedUntil
    } else {
      this.resume()
      attempts++
      retryAt = this.now() + backoff(messageBackoff, attempts)
    }
    failures.set(item.key, { kind, attempts, retryAt, sequence: item.sequence })
  }

  hasFailures(): boolean {
    return [...this.scopes.values()].some((failures) => failures.size > 0)
  }

  /** retrying 会自动重试；failed 需等状态变化、平台侧处理或重新连接。 */
  counts(scope: string, items: DeliveryItem[]) {
    const result = { retrying: 0, failed: 0 }
    for (const item of items) {
      const failure = this.scopes.get(scope)?.get(item.key)
      if (failure) result[this.stopped(failure, item) ? 'failed' : 'retrying']++
    }
    return result
  }

  private resume(): void {
    this.connectionFailures = 0
    this.pausedUntil = 0
  }

  private stopped(failure: Failure, item: DeliveryItem): boolean {
    return (
      failure.kind === 'gone' ||
      (failure.kind === 'rejected' && item.sequence <= failure.sequence)
    )
  }

  private ready(failure: Failure, item: DeliveryItem): boolean {
    return !this.stopped(failure, item) && failure.retryAt <= this.now()
  }

  /** 已送达、改由项目话题投递或已超过去重期限的消息不再保留旧失败。 */
  private prune(scope: string, items: DeliveryItem[]) {
    const failures = this.scopes.get(scope)
    if (!failures) return undefined
    const keys = new Set(items.map((item) => item.key))
    for (const key of failures.keys()) if (!keys.has(key)) failures.delete(key)
    return failures
  }
}

/** 每次最多投递一项；失败只推迟该项，超过去重期限的首发仍须明确报告而不新发。 */
export const deliverNext = async <T extends DeliveryItem>(input: {
  ledger: FeishuDeliveryLedger
  scope: string
  transport: FeishuTransport
  pending: (deliverableOnly: boolean) => T[]
  deliver: (item: T) => Promise<void>
}): Promise<void> => {
  const { ledger, scope } = input
  const deliverable = input.pending(true)
  const item = ledger.next(scope, deliverable)
  if (!item) {
    if (input.pending(false).length > deliverable.length)
      throw new Error('FEISHU_DELIVERY_UNCERTAIN')
    return
  }
  try {
    await input.deliver(item)
    ledger.succeeded(scope, item)
  } catch (error) {
    if (!isUncertain(error))
      ledger.failed(scope, item, failureKind(error, input.transport))
    throw error
  }
}

export const deliveryCounts = (input: {
  ledger: FeishuDeliveryLedger
  scope: string
  pending: (deliverableOnly: boolean) => DeliveryItem[]
}) => {
  const all = input.pending(false)
  const deliverable = input.pending(true)
  return {
    pending: all.length,
    uncertain: Math.max(0, all.length - deliverable.length),
    ...input.ledger.counts(input.scope, deliverable),
  }
}

/** 渠道级错误码：有消息尚未恢复时保持可见，不因本轮跳过而闪回正常。 */
export const deliveryErrorCode = (
  ledger: FeishuDeliveryLedger,
  error?: unknown,
): string | null => {
  if (isUncertain(error)) return 'FEISHU_DELIVERY_UNCERTAIN'
  return error || ledger.hasFailures() ? 'FEISHU_NETWORK_FAILED' : null
}

const isUncertain = (error: unknown): boolean =>
  error instanceof Error && error.message === 'FEISHU_DELIVERY_UNCERTAIN'

const failureKind = (
  error: unknown,
  transport: FeishuTransport,
): FeishuFailureKind => {
  const kind = error instanceof FeishuTransportError ? error.kind : 'transient'
  // 平台已明确答复的结论仍有效；其余失败若伴随长连接中断，归为连接故障。
  if (kind === 'transient' && transport.state() !== 'connected')
    return 'connection'
  return kind
}
