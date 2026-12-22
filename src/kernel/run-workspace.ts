import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { join, relative } from 'node:path'
import { runGitCommand } from './git-command.js'
import { verifyProjectDirectory } from './directory-identity.js'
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

/** observedDirectory 只进入配置指纹：旧项目没有身份记录，也能发现预检到启动之间的替换。 */
export const inspectExecutionWorkspace = (project: Project) => {
  const observedDirectory = verifyProjectDirectory(project)
  return sharedFolderProject(project)
    ? {
        baselineCommit: '',
        currentBranch: null,
        currentCommit: '',
        workspaceMode: 'shared' as const,
        observedDirectory,
      }
    : {
        ...inspectProjectExecution(project),
        workspaceMode: 'isolated' as const,
        observedDirectory,
      }
}

/** 共享目录没有基线；空字符串即表示该Run按共享目录或空目录执行。创建 Run 前在此拒绝已变化的目录。 */
export const executionBaseline = (project: Project): string => {
  verifyProjectDirectory(project)
  return sharedFolderProject(project) ? '' : projectBaseline(project)
}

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
  if (mode === 'isolated') {
    // 登记后才初始化 Git 的普通文件夹仍要核对，避免在排队期间换入的仓库里建分支。
    verifyProjectDirectory(input.project)
    return prepareRunWorktree(input)
  }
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

/**
 * 排队或等待人工期间目录可能被移走、替换，执行前再核对一次，之后才写入技能文件并启动 CLI。
 * 工作路径与登记路径是同一字符串，只比较二者没有意义，必须核对登记的目录身份。
 */
const assertSharedDirectory = (project: Project, run: Run): void => {
  if (run.workDirectory !== project.repositoryPath)
    throw new Error('INVALID_WORKSPACE: 执行目录与项目登记不一致')
  verifyProjectDirectory(project)
}

const assertOwnedDirectory = (run: Run, dataDirectory: string): void => {
  if (run.workDirectory !== runWorkDirectory({ dataDirectory, runId: run.id }))
    throw new Error('INVALID_WORKSPACE: 执行目录与内核记录不一致')
}
