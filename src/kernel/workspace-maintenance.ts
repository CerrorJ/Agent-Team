import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { KernelRequest } from './protocol.js'
import type { WorkspaceStore } from './workspace-store.js'
import {
  createWorkspaceBackup,
  restoreWorkspaceBackup,
} from './workspace-backup.js'
import { inspectBackup } from './backup-validation.js'
import type { WorkspaceService } from './workspace-service.js'
import { backupManifestDigest } from './backup-files.js'
import { feishuRestoreImpact } from './feishu-restore-impact.js'
import {
  discardRestoreCandidate,
  readRestoreReceipt,
} from './restore-candidate.js'
import type {
  WorkspaceRestoreAbort,
  WorkspaceRestoreResult,
  WorkspaceRestoreStatus,
} from './restore-contracts.js'

const maintenanceMethods = [
  'workspace.backup',
  'workspace.backup.inspect',
  'workspace.restore',
  'workspace.restore.status',
  'workspace.restore.abort',
] as const

type MaintenanceRequest = Extract<
  KernelRequest,
  { method: (typeof maintenanceMethods)[number] }
>

type RestoreRequest = Extract<
  MaintenanceRequest,
  { method: 'workspace.restore' }
>

type AbortRequest = Extract<
  MaintenanceRequest,
  { method: 'workspace.restore.abort' }
>

export const isMaintenanceRequest = (
  request: KernelRequest,
): request is MaintenanceRequest =>
  (maintenanceMethods as readonly string[]).includes(request.method)

/** 只提供工作台备份用例；路径由可信宿主系统选择器传入，不给渲染层任意读写文件接口。 */
export class WorkspaceMaintenance {
  /** 冻结只存在于当前进程；准备是否完成另由候选目录内的持久回执证明。 */
  private prepared: { restoreId: string; target: string } | undefined
  constructor(
    private readonly options: {
      store: WorkspaceStore
      service: WorkspaceService
      dataDirectory: string
      sourceCommit: string
    },
  ) {}

  dispatch(request: MaintenanceRequest): unknown {
    if (request.method === 'workspace.restore.status')
      return this.restoreStatus(request.targetDirectory)
    if (request.method === 'workspace.restore.abort')
      return this.abortRestore(request)
    if (this.prepared) throw new Error('BACKUP_RESTART_REQUIRED')
    switch (request.method) {
      case 'workspace.backup': {
        const { store, dataDirectory, sourceCommit } = this.options
        return createWorkspaceBackup({
          store,
          dataDirectory,
          sourceCommit,
          targetDirectory: request.targetDirectory,
          backupId: request.backupId,
        })
      }
      case 'workspace.backup.inspect':
        return previewBackup(request.backupDirectory)
      case 'workspace.restore':
        return this.prepareRestore(request)
    }
  }

  private prepareRestore(request: RestoreRequest): WorkspaceRestoreResult {
    const { store, service, dataDirectory } = this.options

    const outcome = restoreWorkspaceBackup({
      store,
      dataDirectory,
      backupDirectory: request.backupDirectory,
      targetDirectory: request.targetDirectory,
      expectedManifestDigest: request.expectedManifestDigest,
      ...(request.restoreId ? { restoreId: request.restoreId } : {}),
    })

    // 飞书也经过同一service，准备恢复后不能绕过桌面门控继续提交业务。
    service.freezeForRestore()
    this.prepared = {
      restoreId: outcome.restoreId,
      target: resolve(request.targetDirectory),
    }
    return outcome
  }

  /** 恢复在本内核内同步执行，宿主超时后发出的查询必然排在其后，不会读到中间状态。 */
  private restoreStatus(targetDirectory: string): WorkspaceRestoreStatus {
    const receipt = this.receipt(targetDirectory)
    return {
      frozen: this.prepared !== undefined,
      preparation: receipt && {
        restoreId: receipt.restoreId,
        backupId: receipt.backupId,
        targetDirectory: receipt.targetDirectory,
        preparedAt: receipt.preparedAt,
      },
    }
  }

  /** 先核对身份再解除冻结；目录清理是附带动作，无论结果如何都不会重新冻结。 */
  private abortRestore(request: AbortRequest): WorkspaceRestoreAbort {
    const target = resolve(request.targetDirectory)
    this.assertSameRestore(target, request.restoreId)
    const released = this.prepared !== undefined
    this.options.service.releaseRestore()
    this.prepared = undefined
    if (request.discardCandidate) {
      const { dataDirectory } = this.options

      const candidate = discardRestoreCandidate({
        targetDirectory: target,
        dataDirectory,
      })

      return { released, frozen: false, candidate }
    }
    const candidate = existsSync(target) ? 'kept' : 'absent'
    return { released, frozen: false, candidate }
  }

  private assertSameRestore(target: string, restoreId?: string): void {
    const known = this.prepared?.restoreId ?? this.receipt(target)?.restoreId
    if (
      (this.prepared && this.prepared.target !== target) ||
      (restoreId && known && restoreId !== known)
    )
      throw new Error('BACKUP_RESTORE_MISMATCH')
  }

  private receipt(targetDirectory: string) {
    return readRestoreReceipt({
      targetDirectory,
      dataDirectory: this.options.dataDirectory,
    })
  }
}

const previewBackup = (backupDirectory: string) => {
  const { manifest, snapshot, feishu } = inspectBackup(backupDirectory)
  return {
    manifest,
    manifestDigest: backupManifestDigest(manifest),
    projects: snapshot.projects.length,
    tasks: snapshot.tasks.length,
    skills: snapshot.skills.length,
    feishu: feishuRestoreImpact(feishu),
  }
}
