import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { runGitCommand } from './git-command.js'
import type { Project, Run } from './business-contracts.js'
import {
  applyRunInputPatches,
  collectRunDelivery,
  inspectProjectExecution,
  prepareRunWorktree,
  projectBaseline,
  runWorkDirectory,
  validateRunContinuation,
} from './git-workspace.js'

/**
 * Run 的执行目录有三种：
 * - isolated：Git 项目，从基线拉独立分支与 worktree，交付含 diff；
 * - shared：注册时即为普通文件夹的项目，沿用原始 Agent-Team 的方式直接在项目目录执行，
 *   不隔离、不生成 diff，交付只有回答；同项目单写者由调度规则保证；
 * - scratch：普通文件夹项目的角色试运行，使用内核自有的空目录，不写入用户文件夹。
 */
export type WorkspaceMode = NonNullable<Run['workspaceMode']>

export const runWorkspaceMode = (run: Run): WorkspaceMode =>
  run.workspaceMode ?? 'isolated'

/** 注册为Git的项目丢失仓库仍报错，不会悄悄降级为共享目录。 */
export const sharedFolderProject = (project: Project): boolean =>
  project.gitAtRegistration === false &&
  !isRepositoryRoot(project.repositoryPath)

/** 目录本身是Git仓库根才算；读不到（无Git、目录不可访问）按普通文件夹，由准备阶段再校验目录。 */
const isRepositoryRoot = (path: string): boolean => {
  try {
    const directory = realpathSync.native(path)
    const root = runGitCommand(directory, ['rev-parse', '--show-toplevel'], {})
    return !relative(directory, realpathSync.native(root))
  } catch {
    return false
  }
}

export const inspectExecutionWorkspace = (project: Project) =>
  sharedFolderProject(project)
    ? {
        baselineCommit: '',
        currentBranch: null,
        currentCommit: '',
        workspaceMode: 'shared' as const,
      }
    : {
        ...inspectProjectExecution(project),
        workspaceMode: 'isolated' as const,
      }

/** 共享目录没有基线；空字符串即表示该Run按共享目录或空目录执行。 */
export const executionBaseline = (project: Project): string =>
  sharedFolderProject(project) ? '' : projectBaseline(project)

export const plannedRunWorkspace = (input: {
  project: Project
  baselineCommit: string
  dataDirectory: string
  run: { id: string; purpose?: string | undefined }
}): Pick<Run, 'workspaceMode' | 'executionBranch' | 'workDirectory'> => {
  const { run } = input

  const owned = runWorkDirectory({
    dataDirectory: input.dataDirectory,
    runId: run.id,
  })

  if (input.baselineCommit)
    return {
      executionBranch: `weftpilot/run-${run.id}`,
      workDirectory: owned,
    }
  if (run.purpose === 'role_trial')
    return {
      workspaceMode: 'scratch',
      executionBranch: '',
      workDirectory: owned,
    }
  return {
    workspaceMode: 'shared',
    executionBranch: '',
    workDirectory: input.project.repositoryPath,
  }
}

export const prepareRunWorkspace = (input: {
  project: Project
  run: Run
  dataDirectory: string
}): void => {
  const mode = runWorkspaceMode(input.run)
  if (mode === 'isolated') return prepareRunWorktree(input)
  if (mode === 'shared') return assertSharedDirectory(input.project, input.run)
  assertOwnedDirectory(input.run, input.dataDirectory)
  if (existsSync(input.run.workDirectory))
    throw new Error('STATE_UNCERTAIN: 执行目录已存在，禁止覆盖或重放')
  mkdirSync(input.run.workDirectory, { recursive: true, mode: 0o700 })
}

export const validateWorkspaceContinuation = (input: {
  project: Project
  run: Run
  dataDirectory: string
}): void => {
  const mode = runWorkspaceMode(input.run)
  if (mode === 'isolated') return validateRunContinuation(input)
  if (mode === 'shared') return assertSharedDirectory(input.project, input.run)
  const base = realpathSync.native(join(input.dataDirectory, 'worktrees'))
  const actual = realpathSync.native(input.run.workDirectory)
  if (relative(join(base, input.run.id), actual))
    throw new Error('INVALID_WORKSPACE')
}

/** 团队输入：共享目录里上游改动已在同一文件夹，不再应用补丁。 */
export const applyWorkspaceInputs = (
  run: Run,
  patches: string[],
): string | undefined =>
  runWorkspaceMode(run) === 'isolated'
    ? applyRunInputPatches(run, patches)
    : undefined

export const collectWorkspaceDelivery = (
  run: Run,
): ReturnType<typeof collectRunDelivery> =>
  runWorkspaceMode(run) === 'isolated'
    ? collectRunDelivery(run)
    : {
        diff: '',
        contributionDiff: '',
        headCommit: '',
        inputDeliveryIds: run.inputDeliveryIds ?? [],
      }

/** 共享目录必须仍是登记的项目目录；被替换为链接或移走时拒绝执行。 */
const assertSharedDirectory = (project: Project, run: Run): void => {
  try {
    const actual = realpathSync.native(run.workDirectory)
    if (
      actual !== realpathSync.native(project.repositoryPath) ||
      !statSync(actual).isDirectory()
    )
      throw new Error('INVALID_WORKSPACE')
  } catch {
    throw new Error('INVALID_WORKSPACE: 项目目录已移动或不可访问')
  }
}

const assertOwnedDirectory = (run: Run, dataDirectory: string): void => {
  if (run.workDirectory !== runWorkDirectory({ dataDirectory, runId: run.id }))
    throw new Error('INVALID_WORKSPACE: 执行目录与内核记录不一致')
}
