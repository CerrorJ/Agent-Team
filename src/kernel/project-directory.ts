import type { ProjectConfirmDirectoryCommand } from './project-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 事务外读取目录身份，返回的闭包只写业务状态。未接入实现前明确拒绝。 */
export const prepareProjectDirectory = (_input: {
  store: WorkspaceStore
  command: ProjectConfirmDirectoryCommand
}): (() => { id: string }) => {
  throw new Error('CAPABILITY_UNSUPPORTED')
}
