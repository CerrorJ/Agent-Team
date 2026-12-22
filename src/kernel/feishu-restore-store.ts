import { z } from 'zod'
import {
  feishuRestoreStatusSchema,
  type FeishuRestoreInput,
  type FeishuRestoreStatus,
  type FeishuRestoreTarget,
} from './feishu-restore-contracts.js'
import { feishuAssociations } from './feishu-restore-impact.js'
import { settleRestoredDelivery } from './feishu-restore-baseline.js'
import { ProjectFeishuStore } from './project-feishu-store.js'
import type { WorkspaceStore } from './workspace-store.js'

const AGGREGATE = 'feishu-restore'
const RESTORED = 'feishu.restore_pending'
const CONFIRMED = 'feishu.restore_confirmed'

const markerSchema = z.object({
  restoreId: z.string().uuid(),
  backupId: z.string().uuid(),
  restoredAt: z.string().datetime(),
  associations: z.array(
    z.object({ key: z.string(), version: z.number().nullable() }),
  ),
})

type Marker = z.infer<typeof markerSchema> & { sequence: number }

const targetKey = (target: FeishuRestoreTarget): string => {
  if (target.kind === 'workspace') return 'workspace'
  return target.kind === 'role'
    ? `role:${target.roleId}`
    : `project:${target.projectId}`
}

/**
 * 恢复自备份的飞书关联须经所有者确认才能连接和投递。
 * 状态写入既有的工作台事件流，随数据库跨重启保留，不增加表结构；事件只追加，保留审计。
 */
export class FeishuRestoreStore {
  constructor(private readonly store: WorkspaceStore) {}

  /** 在候选库改名生效前写入；即使宿主没有使用静默启动，旧关联也不会自动投递。 */
  mark(input: { restoreId: string; backupId: string }): void {
    const associations = feishuAssociations(this.store)
    // 备份自身可能仍带有上次恢复的待确认标记；没有旧关联时无需新增事件。
    if (!associations.length) return
    this.append(RESTORED, {
      ...input,
      restoredAt: new Date().toISOString(),
      associations: associations.map((item) => ({
        key: targetKey(item.target),
        version: item.version,
      })),
    })
  }

  isPending(target: FeishuRestoreTarget): boolean {
    const marker = this.marker()
    return marker ? this.requires(marker, target) : false
  }

  assertConfirmed(target: FeishuRestoreTarget): void {
    if (this.isPending(target)) throw new Error('FEISHU_RESTORE_UNCONFIRMED')
  }

  status(): FeishuRestoreStatus {
    const marker = this.marker()
    return feishuRestoreStatusSchema.parse({
      restoreId: marker?.restoreId ?? null,
      backupId: marker?.backupId ?? null,
      restoredAt: marker?.restoredAt ?? null,
      pending: marker
        ? feishuAssociations(this.store, marker.sequence)
            .filter((item) => this.requires(marker, item.target))
            .map(({ target, name, delivered, missing }) => ({
              target,
              name,
              deliveredMessages: delivered,
              missingReceipts: missing,
            }))
        : [],
    })
  }

  /** 基线与确认事件同事务提交；重复确认不再改动游标，避免吞掉确认后的新变化。 */
  confirm(input: Extract<FeishuRestoreInput, { action: 'confirm' }>): void {
    this.store.transaction(() => {
      const marker = this.marker()
      if (marker?.restoreId !== input.restoreId)
        throw new Error('VERSION_CONFLICT')
      for (const target of input.targets) {
        const key = targetKey(target)
        if (!marker.associations.some((item) => item.key === key))
          throw new Error('NOT_FOUND')
        if (!this.requires(marker, target)) continue
        settleRestoredDelivery(this.store, target, marker.sequence)
        this.append(CONFIRMED, { restoreId: marker.restoreId, key })
      }
    })
  }

  private requires(marker: Marker, target: FeishuRestoreTarget): boolean {
    const key = targetKey(target)
    const association = marker.associations.find((item) => item.key === key)
    if (!association) return false
    // 所有者已在恢复后解绑或重新关联，旧路由不复存在。
    if (
      target.kind === 'project' &&
      new ProjectFeishuStore(this.store).version(target.projectId) !==
        association.version
    )
      return false
    return !this.store.database
      .prepare(
        `SELECT 1 FROM workspace_events WHERE aggregate_id=? AND type=?
        AND sequence>? AND json_extract(data,'$.key')=?`,
      )
      .get(AGGREGATE, CONFIRMED, marker.sequence, key)
  }

  // 固定聚合标识可直接使用 (aggregate_id,type,sequence) 索引，不扫描整个事件流。
  private marker(): Marker | undefined {
    const row = this.store.database
      .prepare(
        `SELECT sequence,data FROM workspace_events
        WHERE aggregate_id=? AND type=? ORDER BY sequence DESC LIMIT 1`,
      )
      .get(AGGREGATE, RESTORED)

    return row
      ? {
          ...markerSchema.parse(JSON.parse(String(row.data))),
          sequence: Number(row.sequence),
        }
      : undefined
  }

  private append(type: string, data: Record<string, unknown>): void {
    const previous = this.store.database
      .prepare(
        'SELECT COUNT(*) AS total FROM workspace_events WHERE aggregate_id=?',
      )
      .get(AGGREGATE)

    this.store.event(type, {
      ...data,
      id: AGGREGATE,
      version: Number(previous?.total ?? 0) + 1,
    })
  }
}
