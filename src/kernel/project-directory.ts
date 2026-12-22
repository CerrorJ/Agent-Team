import { projectSchema } from './business-contracts.js'
import {
  identicalDirectory,
  readDirectoryIdentity,
} from './directory-identity.js'
import type { ProjectConfirmDirectoryCommand } from './project-contracts.js'
import { replaceProject } from './project-settings.js'
import type { WorkspaceStore } from './workspace-store.js'

/**
 * 所有者确认登记路径现在指向的目录。事务外读取当前身份，返回的闭包只写业务状态。
 * 界面显示之后目录又变化时拒绝，避免确认了一个没看到过的位置；登记路径和历史 Run 不变。
 */
export const prepareProjectDirectory = (input: {
  store: WorkspaceStore
  command: ProjectConfirmDirectoryCommand
}): (() => { id: string }) => {
  const { store, command } = input
  const project = store.get('projects', command.projectId, projectSchema)
  if (project.version !== command.expectedVersion)
    throw new Error('VERSION_CONFLICT')
  const current = readDirectoryIdentity(project.repositoryPath)
  if (!identicalDirectory(current, command.expectedIdentity))
    throw new Error('PROJECT_DIRECTORY_CHANGED')
  return () =>
    replaceProject({
      store,
      projectId: command.projectId,
      expectedVersion: command.expectedVersion,
      changes: { directoryIdentity: current },
      event: 'project.directoryConfirmed',
    })
}
