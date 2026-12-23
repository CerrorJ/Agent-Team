import { runGitCommand } from './git-command.js'
import { existsSync, realpathSync, mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { relative, resolve, isAbsolute, join } from 'node:path'
import type { Project, Run } from './business-contracts.js'
import { readDirectoryIdentity } from './directory-identity.js'
import type { DirectoryIdentity } from './project-contracts.js'
import { deliveryPathspec } from './run-skills.js'
import { workspaceOwnerId } from './conversation-resume.js'

const git = (
  cwd: string,
  args: string[],
  raw = false,
  input?: string,
): string => {
  return runGitCommand(cwd, args, {
    raw,
    ...(input === undefined ? {} : { input }),
  })
}

export const inspectProjectRepository = (
  input: {
    repositoryPath: string
    defaultBranch: string
    gitAtRegistration?: boolean | undefined
  },
  query: (cwd: string, args: string[]) => string = git,
) => {
  const { repositoryPath, root } = repositoryRoot(input.repositoryPath, query)

  if (relative(repositoryPath, root))
    throw new Error('GIT_ROOT_REQUIRED: 请选择仓库根目录')

  const defaultBranch =
    input.gitAtRegistration === false
      ? checkedOutBranch(root, query)
      : input.defaultBranch

  const baselineCommit = branchCommit(root, defaultBranch, query)

  let gitUrl = ''
  try {
    gitUrl = redactGitUrl(query(root, ['config', '--get', 'remote.origin.url']))
  } catch {
    /* 本地仓库可以没有 origin，不制造地址。 */
  }
  return { repositoryPath: root, gitUrl, defaultBranch, baselineCommit }
}

/** 注册本机目录与 Git 执行预检分开。子目录不继承父仓库的执行授权。 */
export const inspectProjectRegistration = (input: {
  repositoryPath: string
  defaultBranch: string
}) => {
  let directoryIdentity: DirectoryIdentity
  try {
    directoryIdentity = readDirectoryIdentity(input.repositoryPath)
  } catch {
    throw new Error('PROJECT_FOLDER_REQUIRED')
  }
  const directory = directoryIdentity.realPath
  const root = readRegistrationFact(() => repositoryRoot(directory, git).root)
  const gitAtRegistration = root !== undefined && !relative(directory, root)
  if (gitAtRegistration)
    assertRegistrationBranch(directory, input.defaultBranch)

  const origin = gitAtRegistration
    ? readRegistrationFact(() =>
        git(directory, ['config', '--get', 'remote.origin.url']),
      )
    : undefined

  return {
    repositoryPath: directory,
    gitUrl: origin ? redactGitUrl(origin) : '',
    gitAtRegistration,
    directoryIdentity,
  }
}

const readRegistrationFact = (query: () => string): string | undefined => {
  try {
    return query()
  } catch {
    return undefined
  }
}

const checkedOutBranch = (directory: string, query: typeof git): string => {
  const branch = readRegistrationFact(() =>
    query(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD']),
  )

  if (!branch) throw new Error('GIT_BRANCH_INVALID')
  return branch
}

/** 空 Git 仓库可以注册；首次提交必须在所选择的分支上完成。 */
const assertRegistrationBranch = (directory: string, branch: string): void => {
  const head = readRegistrationFact(() =>
    git(directory, ['rev-parse', '--verify', 'HEAD^{commit}']),
  )

  if (!head && checkedOutBranch(directory, git) === branch) return
  branchCommit(directory, branch, git)
}

/** 启动时再次预检，既有脏文件只报错，不 reset/clean 或隐式提交。 */
export const projectBaseline = (project: Project): string => {
  const inspected = inspectProjectRepository(project)
  if (git(inspected.repositoryPath, ['status', '--porcelain=v1'])) {
    throw new Error('GIT_DIRTY: 项目存在未提交改动，请先自行处理并保留文件')
  }
  return inspected.baselineCommit
}

/** 展示当前工作区与默认执行基线的区别；分离头指针用 null，不猜测分支。 */
export const inspectProjectExecution = (
  project: Project,
  resumedBaseline?: string,
) => {
  const baselineCommit = resumedBaseline || projectBaseline(project)
  let currentBranch: string | null = null
  try {
    currentBranch = git(project.repositoryPath, [
      'symbolic-ref',
      '--quiet',
      '--short',
      'HEAD',
    ])
  } catch (error) {
    // 仅状态1表示detached HEAD；其他Git故障不能冒充正常的分离头指针。
    if (!(error instanceof Error) || !('status' in error) || error.status !== 1)
      throw error
  }
  return {
    baselineCommit,
    currentBranch,
    currentCommit: git(project.repositoryPath, [
      'rev-parse',
      '--verify',
      'HEAD^{commit}',
    ]),
  }
}

export const runWorkDirectory = (input: {
  dataDirectory: string
  runId: string
}): string => {
  const base = resolve(input.dataDirectory, 'worktrees')
  const directory = resolve(base, input.runId)
  const path = relative(base, directory)
  if (!path || path.startsWith('..') || isAbsolute(path))
    throw new Error('INVALID_WORKSPACE: 执行目录越界')
  return directory
}

export const prepareRunWorktree = (input: {
  project: Project
  run: Run
  dataDirectory: string
}): void => {
  const { project, run } = input
  if (
    run.workDirectory !==
    runWorkDirectory({ dataDirectory: input.dataDirectory, runId: run.id })
  ) {
    throw new Error('INVALID_WORKSPACE: 执行目录与内核记录不一致')
  }
  if (projectBaseline(project) !== run.baselineCommit)
    throw new Error('GIT_BASELINE_CHANGED: 排队期间基准已改变，请创建新执行')
  if (existsSync(run.workDirectory))
    throw new Error('STATE_UNCERTAIN: 执行目录已存在，禁止覆盖或重放')
  withoutHooks((hooks) =>
    git(project.repositoryPath, [
      '-c',
      `core.hooksPath=${hooks}`,
      'worktree',
      'add',
      '-b',
      run.executionBranch,
      run.workDirectory,
      run.baselineCommit,
    ]),
  )
}

/** checkout 与 merge 会触发 Hook；只对本次调用禁用，不改写用户仓库配置。 */
export const withoutHooks = (operation: (hooks: string) => unknown): void => {
  const hooks = mkdtempSync(join(tmpdir(), 'weftpilot-empty-hooks-'))
  try {
    operation(hooks)
  } finally {
    rmdirSync(hooks)
  }
}

/** 只在内核拥有的 worktree 捕获新文件差异，不暂存/改动用户主工作区。 */
export const collectRunDelivery = (
  run: Run,
): {
  diff: string
  headCommit: string
  contributionDiff: string
  inputDeliveryIds: string[]
} => {
  git(run.workDirectory, ['add', '--intent-to-add', '--', ...deliveryPathspec])

  const diff = diffAgainst(run, run.baselineCommit)

  if (diff.length > 500_000)
    throw new Error(
      'DELIVERY_TOO_LARGE: 代码差异超出当前交付上限，请查看执行目录',
    )

  const contributionDiff = run.inputTree
    ? diffAgainst(run, run.inputTree)
    : diff

  if (contributionDiff.length > 500_000) throw new Error('DELIVERY_TOO_LARGE')
  return {
    diff,
    contributionDiff,
    inputDeliveryIds: run.inputDeliveryIds ?? [],
    headCommit: git(run.workDirectory, ['rev-parse', 'HEAD']),
  }
}

const diffAgainst = (run: Run, baseline: string): string =>
  git(
    run.workDirectory,
    [
      'diff',
      '--no-ext-diff',
      '--no-textconv',
      '--binary',
      baseline,
      '--',
      ...deliveryPathspec,
    ],
    true,
  )

/** 续接复用本对话的目录，拒绝符号链接重定向、换仓库或切分支；不重置已有贡献。 */
export const validateRunContinuation = (input: {
  project: Project
  run: Run
  dataDirectory: string
}): void => {
  const { project, run, dataDirectory } = input
  const base = realpathSync.native(join(dataDirectory, 'worktrees'))
  const actual = realpathSync.native(run.workDirectory)
  if (relative(join(base, workspaceOwnerId(run)), actual))
    throw new Error('INVALID_WORKSPACE')

  const common = (cwd: string) =>
    realpathSync.native(
      resolve(cwd, git(cwd, ['rev-parse', '--git-common-dir'])),
    )

  if (
    common(actual) !== common(project.repositoryPath) ||
    git(actual, ['symbolic-ref', '--short', 'HEAD']) !== run.executionBranch
  )
    throw new Error('INVALID_WORKSPACE')
}

/** 仅应用已验收贡献，每份应用一次；冲突保留隔离目录并失败，禁止重置主仓库。 */
export const applyRunInputPatches = (run: Run, patches: string[]): string => {
  try {
    for (const patch of patches.filter((value) => value.length))
      git(
        run.workDirectory,
        ['apply', '--index', '--whitespace=nowarn', '-'],
        false,
        patch,
      )
  } catch {
    throw new Error('DEPENDENCY_PATCH_CONFLICT')
  }
  // 不调用自定义 merge driver 或 Hook，也不为输入检查点生成用户代码提交。
  return git(run.workDirectory, ['write-tree'])
}

const repositoryRoot = (
  path: string,
  query: (cwd: string, args: string[]) => string,
) => {
  try {
    // Windows普通realpathSync可能保留8.3短名；native与Git返回的物理长路径对齐。
    const repositoryPath = realpathSync.native(path)

    const root = realpathSync.native(
      query(repositoryPath, ['rev-parse', '--show-toplevel']),
    )

    return { repositoryPath, root }
  } catch (error) {
    if (
      error instanceof Error &&
      'code' in error &&
      error.code === 'ENOENT' &&
      existsSync(path)
    )
      throw new Error('GIT_UNAVAILABLE')
    throw new Error('GIT_ROOT_REQUIRED')
  }
}

const branchCommit = (
  root: string,
  branch: string,
  query: (cwd: string, args: string[]) => string,
) => {
  try {
    query(root, ['check-ref-format', '--branch', branch])
    return query(root, ['rev-parse', '--verify', `${branch}^{commit}`])
  } catch {
    throw new Error('GIT_BRANCH_INVALID')
  }
}

const redactGitUrl = (value: string): string => {
  try {
    const url = new URL(value)
    url.password = ''
    if (url.protocol === 'https:' || url.protocol === 'http:') url.username = ''
    url.search = ''
    url.hash = ''
    return url.href
  } catch {
    return /^[a-z][a-z0-9+.-]*:\/\//i.test(value)
      ? '[invalid remote URL]'
      : value
  }
}
