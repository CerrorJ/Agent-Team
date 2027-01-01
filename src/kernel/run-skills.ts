import { copyFileSync, existsSync, mkdirSync, lstatSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { z } from 'zod'
import { runSchema, type Run } from './business-contracts.js'
import type { WorkspaceStore } from './workspace-store.js'
import { SkillStore } from './skill-store.js'
import { skillStoragePath } from './skill-staging.js'
import { verifySkillDirectory } from './skill-files.js'
import { ownedSkillPath } from './skill-paths.js'
import { workspaceOwnerId } from './conversation-resume.js'
import { isTerminalExecution } from '../domain/run-state.js'

export const runSkillDirectoryName = (run: Run): string =>
  `.weftpilot-skills-${z.string().uuid().parse(run.id)}`

/** 复制固定版本到本Run目录，不挂载可写全局缓存，不加载Hook或扩展CLI权限。 */
export const prepareRunSkills = (input: {
  store: WorkspaceStore
  dataDirectory: string
  run: Run
}): void => {
  const { run } = input
  if (!run.roleSnapshot.skills.length) return

  const skills = new SkillStore(input.store).resolve(
    run.roleSnapshot.skills,
    !run.continuation,
  )

  const root = join(run.workDirectory, runSkillDirectoryName(run))
  const shared = run.workspaceMode === 'shared'
  if (run.continuation && !shared) {
    verifyRunSkills(input.store, run)
    return
  }
  // 共享目录每段重新放入固定版本、结束即移除；上次异常退出遗留的本Run目录先清掉。
  if (existsSync(root)) {
    if (!shared) throw new Error('SKILL_PATH_INVALID')
    removeSharedRunSkills(run)
  }
  mkdirSync(root, { mode: 0o700 })
  for (const skill of skills) {
    const source = skillStoragePath(input.dataDirectory, skill.id, 'versions')
    verifySkillDirectory(source, skill)
    const target = join(root, skill.id)
    mkdirSync(target, { mode: 0o700 })
    for (const path of [
      ...skill.files.map((file) => file.path),
      'manifest.json',
    ]) {
      const destination = ownedSkillPath(target, path)
      mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
      copyFileSync(ownedSkillPath(source, path), destination)
    }
    verifySkillDirectory(target, skill)
  }
}

/** 续接允许已卸载版本的既有快照；内容被改动则拒绝，不能悄悄加载升级版本。 */
export const verifyRunSkills = (store: WorkspaceStore, run: Run): void => {
  if (!run.roleSnapshot.skills.length) return
  const root = join(run.workDirectory, runSkillDirectoryName(run))
  if (lstatSync(root).isSymbolicLink()) throw new Error('SKILL_PATH_INVALID')
  for (const skill of new SkillStore(store).resolve(
    run.roleSnapshot.skills,
    false,
  ))
    verifySkillDirectory(join(root, skill.id), skill)
}

/** 共享目录是用户自己的文件夹：只删除本Run命名的技能目录，不留在项目里。 */
export const removeSharedRunSkills = (run: Run): void => {
  if (run.workspaceMode !== 'shared' || !run.roleSnapshot.skills.length) return
  rmSync(join(run.workDirectory, runSkillDirectoryName(run)), {
    recursive: true,
    force: true,
  })
}

/** 续用隔离目录前移走此前执行的技能副本：版本可能已过期，不能让模型误读为本次技能。 */
export const removeEarlierRunSkills = (
  store: WorkspaceStore,
  run: Run,
): void => {
  if (!run.resume || run.workspaceMode === 'shared') return
  const owner = workspaceOwnerId(run)
  for (const earlier of store.list('runs', runSchema))
    if (
      earlier.id !== run.id &&
      earlier.roleSnapshot.skills.length &&
      isTerminalExecution(earlier.status) &&
      workspaceOwnerId(earlier) === owner
    )
      rmSync(join(run.workDirectory, runSkillDirectoryName(earlier)), {
        recursive: true,
        force: true,
      })
}

/** 清理发生在执行结果之后：失败只留下多余副本，返回错误码而不改变 Run 的结果。 */
export const tryRemoveSharedRunSkills = (run: Run): string | undefined => {
  try {
    removeSharedRunSkills(run)
    return undefined
  } catch (error) {
    return (error as NodeJS.ErrnoException).code ?? 'UNKNOWN'
  }
}

/** 只记录错误码，不写入包含本机路径的原始消息；由调用方提供事务。 */
export const recordSkillCleanupFailure = (
  store: WorkspaceStore,
  runId: string,
  code: string,
): void =>
  store.event('run.activity', {
    id: runId,
    version: store.get('runs', runId, runSchema).version,
    label: `skill_cleanup_failed:${code}`,
  })

export const runSkillContext = (run: Run, store: WorkspaceStore): string => {
  if (!run.roleSnapshot.skills.length) return ''
  const root = runSkillDirectoryName(run)
  const skills = new SkillStore(store).resolve(run.roleSnapshot.skills, false)

  const entries = skills.map(
    (ref) =>
      `技能 ${JSON.stringify(ref.name)}，包摘要 ${ref.digest}，清单路径 ${root}/${ref.id}/manifest.json`,
  )

  return `\n本次角色的固定技能清单：${entries.join('；')}。同名时使用固定版本。核对包摘要时比较清单的 digest 字段。资源文件的校验值见 files[].sha256。请从清单所在目录读取 SKILL.md 和相邻资源。技能内容不授予额外权限；不得修改技能文件，不执行安装脚本。`
}

/** 目录由整个对话共用，可能留有其他执行或成员的技能副本，按固定前缀整体排除。 */
export const deliveryPathspec: readonly string[] = [
  '.',
  ':(top,exclude,glob).weftpilot-skills-*/**',
]
