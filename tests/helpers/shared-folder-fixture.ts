import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { ownedTempDirectory } from './owned-temp-directory.js'
import { workspaceFixture } from './run-fixture.js'
import { RoleReadinessStore } from '../../src/kernel/role-readiness-store.js'
import type { WorkspaceStore } from '../../src/kernel/workspace-store.js'
import { WorkspaceService } from '../../src/kernel/workspace-service.js'
import {
  projectSchema,
  runSchema,
  type BusinessCommand,
} from '../../src/kernel/business-contracts.js'
import type { CliExecutionPort } from '../../src/kernel/run-execution.js'

/** 目录链接：Windows 用 junction，不需要提权。 */
export const linkDirectory = (target: string, link: string): void =>
  symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir')

const directoryChanges = (folder: string, other: string) => ({
  /** 原目录改名保留，同一路径换成指向另一目录的链接。 */
  redirect: () => {
    renameSync(folder, `${folder}-moved`)
    linkDirectory(other, folder)
  },
  /** 原目录改名保留（占住 inode），同一路径重建普通目录。 */
  rebuild: () => {
    renameSync(folder, `${folder}-moved`)
    mkdirSync(folder)
  },
  moveAway: () => renameSync(folder, `${folder}-moved`),
})

const waitForStoredRun = async (store: WorkspaceStore, runId: string) => {
  for (let attempt = 0; attempt < 300; attempt++) {
    const current = store.get('runs', runId, runSchema)
    if (current.processState === 'confirmed_ended') return current
    await delay(10)
  }
  return assert.fail('测试执行未结束')
}

const enableRole = (store: WorkspaceStore, roleId: string): void =>
  store.transaction(() =>
    new RoleReadinessStore(store).save({
      roleId,
      roleVersion: 1,
      version: 1,
      state: 'ready',
      enabled: true,
      latestTrialRunId: null,
      failureCode: null,
      updatedAt: new Date().toISOString(),
    }),
  )

/** 模拟升级前登记的项目：记录中没有身份字段。 */
const forgetIdentity = (database: DatabaseSync, projectId: string): void => {
  database
    .prepare(
      "UPDATE projects SET data=json_remove(data,'$.directoryIdentity') WHERE id=?",
    )
    .run(projectId)
}

/** 内存库 + 临时普通文件夹项目；角色就绪状态是受控构造，不代表真实 CLI 可用。 */
export const sharedFolderFixture = (execute: CliExecutionPort) => {
  const temporary = ownedTempDirectory('linepin-directory-identity-')
  const folder = join(temporary.directory, 'notes')
  const other = join(temporary.directory, 'other')
  mkdirSync(folder)
  mkdirSync(other)
  const { database, store, run } = workspaceFixture({ persistRun: false })
  const roleId = run.roleSnapshot.id

  const service = new WorkspaceService({
    store,
    dataDirectory: join(temporary.directory, 'data'),
    execute,
  })

  const command = (value: BusinessCommand) =>
    service.command({ key: randomUUID(), command: value }).id

  enableRole(store, roleId)

  const projectId = command({
    type: 'project.create',
    name: '普通目录',
    repositoryPath: folder,
    defaultBranch: 'main',
  })

  const addTask = () =>
    command({
      type: 'task.create',
      projectId,
      roleId,
      title: '任务',
      goal: '目标',
      acceptanceCriteria: '条件',
    })

  return {
    ...{ database, store, folder, other, projectId, roleId, command, addTask },
    project: () => store.get('projects', projectId, projectSchema),
    forgetIdentity: () => forgetIdentity(database, projectId),
    start: (taskId: string) =>
      command({ type: 'run.start', taskId, expectedVersion: 1 }),
    ...directoryChanges(folder, other),
    waitForRun: (runId: string) => waitForStoredRun(store, runId),
    cleanup: async () => {
      await service.shutdown()
      database.close()
      // 先移除链接本身，避免递归清理误入链接目标。
      rmSync(folder, { recursive: true, force: true })
      temporary.remove()
    },
  }
}
