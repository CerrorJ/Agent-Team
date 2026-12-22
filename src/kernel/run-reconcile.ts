import type { RunReconcileCommand } from './run-reconcile-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 事务外收集进程证据，返回的闭包只写业务状态。未接入实现前明确拒绝。 */
export const prepareRunReconcile = (_input: {
  store: WorkspaceStore
  command: RunReconcileCommand
}): (() => { id: string }) => {
  throw new Error('CAPABILITY_UNSUPPORTED')
}
