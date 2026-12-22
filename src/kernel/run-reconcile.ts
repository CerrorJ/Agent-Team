import { assertReconcilableExecution } from '../domain/run-state.js'
import { runSchema, type Run } from './business-contracts.js'
import type { HumanActor } from './human-contracts.js'
import type { RunReconcileCommand } from './run-reconcile-contracts.js'
import { inspectRunProcess, type ProcessProbe } from './run-process-evidence.js'
import { interruptRun } from './run-outcome.js'
import {
  recordSkillCleanupFailure,
  tryRemoveSharedRunSkills,
} from './run-skills.js'
import type { WorkspaceStore } from './workspace-store.js'

/**
 * 事务外收集进程证据，返回的闭包只写业务状态。
 * 所有者的确认只补足“已结束/无法判定”；证据表明仍在运行时一律拒绝。
 * 对账只把任务放回可重试，不创建新执行。
 */
export const prepareRunReconcile = (input: {
  store: WorkspaceStore
  command: RunReconcileCommand
  /** 服务入口未传递渠道身份时即为桌面所有者，与命令入口的默认身份一致。 */
  actor?: HumanActor
  probe?: ProcessProbe
}): (() => { id: string }) => {
  const { store, command } = input
  const run = reconcilableRun(store, command)
  const evidence = inspectRunProcess({ store, run, probe: input.probe })
  if (evidence === 'alive') throw new Error('RUN_PROCESS_ALIVE')
  // 新执行使用新的 Run 目录名；此处不清理，崩溃遗留的技能副本会一直留在用户文件夹。
  const cleanupFailure = tryRemoveSharedRunSkills(run)
  return () => {
    const current = reconcilableRun(store, command)
    interruptRun({
      store,
      run: current,
      audit: {
        confirmedBy: input.actor ?? {
          channel: 'desktop',
          identity: 'local-owner',
        },
        evidence,
        note: command.note ?? '',
      },
    })
    if (cleanupFailure)
      recordSkillCleanupFailure(store, current.id, cleanupFailure)
    return { id: current.id }
  }
}

const reconcilableRun = (
  store: WorkspaceStore,
  command: RunReconcileCommand,
): Run => {
  const run = store.get('runs', command.runId, runSchema)
  assertReconcilableExecution(run.processState)
  if (run.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT: 执行已改变')
  return run
}
