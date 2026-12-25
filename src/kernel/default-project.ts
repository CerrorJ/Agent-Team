import { mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { projectSchema, type Project } from './business-contracts.js'
import {
  identicalDirectory,
  readDirectoryIdentity,
} from './directory-identity.js'
import type { DirectoryIdentity } from './project-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 相当于 Agent-Team 的默认工作目录：不选项目的对话都在这里执行，目录由内核建立。 */
const defaultDirectory = 'workspace'

export const findDefaultProject = (
  store: WorkspaceStore,
): Project | undefined =>
  store.list('projects', projectSchema).find((project) => project.isDefault)

/** 建目录在事务外完成；返回的闭包只写业务状态，重复调用得到同一个默认位置。 */
export const prepareDefaultProject = (
  store: WorkspaceStore,
  dataDirectory: string,
): (() => { id: string }) => {
  const path = join(dataDirectory, defaultDirectory)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const identity = readDirectoryIdentity(path)
  return () => {
    const current = findDefaultProject(store)
    if (!current) return { id: register(store, identity) }
    relocate(store, current, identity)
    return { id: current.id }
  }
}

/**
 * 数据恢复到新位置，或目录被清理后重建时，已有对话改在新的目录里继续。
 * 数据损坏或目录不可写时保持原样：内核仍要能启动并给出诊断，执行前检查会说明目录问题。
 */
export const reconcileDefaultProject = (
  store: WorkspaceStore,
  dataDirectory: string,
): void => {
  try {
    if (findDefaultProject(store))
      store.transaction(prepareDefaultProject(store, dataDirectory))
  } catch {
    return
  }
}

const register = (
  store: WorkspaceStore,
  directoryIdentity: DirectoryIdentity,
): string => {
  const id = randomUUID()
  store.addProject({
    id,
    version: 1,
    name: '默认工作目录',
    isDefault: true,
    repositoryPath: directoryIdentity.realPath,
    directoryIdentity,
    gitAtRegistration: false,
    gitUrl: '',
    defaultBranch: 'main',
    createdAt: new Date().toISOString(),
  })
  return id
}

const relocate = (
  store: WorkspaceStore,
  project: Project,
  directoryIdentity: DirectoryIdentity,
): void => {
  const recorded = project.directoryIdentity
  if (recorded && identicalDirectory(recorded, directoryIdentity)) return

  const updated: Project = {
    ...project,
    version: project.version + 1,
    repositoryPath: directoryIdentity.realPath,
    directoryIdentity,
  }

  store.database
    .prepare('UPDATE projects SET repository_path=?,data=? WHERE id=?')
    .run(updated.repositoryPath, JSON.stringify(updated), project.id)
  store.event('project.directoryConfirmed', updated)
}
