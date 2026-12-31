import { existsSync } from 'node:fs'
import type { Project, Run } from './business-contracts.js'
import { runGitCommand } from './git-command.js'
import { withoutHooks } from './git-workspace.js'
import { deliveryPathspec } from './run-skills.js'

/** 大仓库检出可能较慢；超时后 Git 会保留可核对的现场，不会自动重放。 */
const checkoutTimeoutMs = 120_000

const git = (cwd: string, args: string[], timeoutMs?: number): string =>
  runGitCommand(cwd, args, timeoutMs === undefined ? {} : { timeoutMs })

const exitStatus = (error: unknown): unknown =>
  error instanceof Error && 'status' in error ? error.status : undefined

export const executionBranchExists = (
  repository: string,
  branch: string,
): boolean => {
  try {
    git(repository, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${branch}`,
    ])
    return true
  } catch {
    return false
  }
}

/**
 * 把隔离目录里尚未提交的改动存入执行分支，返回分支提交。
 * 合并和清理目录都先走这一步，之后即使目录不在，内容也能从分支找回。
 */
export const commitRunWorkspace = (
  run: Run,
  message: string,
  verify?: (tree: string) => void,
): string => {
  const directory = run.workDirectory
  if (
    git(directory, ['symbolic-ref', '--short', 'HEAD']) !== run.executionBranch
  )
    throw new Error('INVALID_WORKSPACE')
  git(directory, ['add', '--all', '--', ...deliveryPathspec], checkoutTimeoutMs)
  if (verify) verify(git(directory, ['write-tree']))
  if (hasStagedChanges(directory)) {
    assertIdentity(directory)
    withoutHooks((hooks) =>
      git(
        directory,
        [
          '-c',
          `core.hooksPath=${hooks}`,
          // 签名可能弹出口令窗口，无人值守时会一直等待。
          '-c',
          'commit.gpgSign=false',
          'commit',
          '--quiet',
          '-m',
          message,
        ],
        checkoutTimeoutMs,
      ),
    )
  }
  return git(directory, ['rev-parse', 'HEAD'])
}

const hasStagedChanges = (directory: string): boolean => {
  try {
    git(directory, ['diff', '--cached', '--quiet', '--no-ext-diff'])
    return false
  } catch (error) {
    if (exitStatus(error) === 1) return true
    throw error
  }
}

const assertIdentity = (directory: string): void => {
  try {
    git(directory, ['var', 'GIT_AUTHOR_IDENT'])
    git(directory, ['var', 'GIT_COMMITTER_IDENT'])
  } catch {
    throw new Error('GIT_IDENTITY_REQUIRED')
  }
}

const isAncestor = (
  repository: string,
  ancestor: string,
  descendant: string,
): boolean => {
  try {
    git(repository, ['merge-base', '--is-ancestor', ancestor, descendant])
    return true
  } catch (error) {
    if (exitStatus(error) === 1) return false
    throw error
  }
}

/**
 * 合并到项目当前分支。先在对象库里算出结果，没有冲突才快进到它，
 * 因此有冲突时不改动用户的任何文件；用户未提交的改动若会被覆盖，由 Git 拒绝。
 * 重复调用时，已经包含的提交直接返回当前位置，用来对账“合并完成但结果没记下”的情况。
 */
export const mergeIntoCurrentBranch = (input: {
  project: Project
  branch: string
  commit: string
  message: string
  preview?: { head: string; tree: string } | undefined
}): string => {
  const { project, commit } = input
  const repository = project.repositoryPath
  assertCurrentBranch(repository, input.branch)
  const head = git(repository, ['rev-parse', '--verify', 'HEAD^{commit}'])
  if (input.preview && head !== input.preview.head)
    throw new Error('MERGE_TARGET_CHANGED')
  if (isAncestor(repository, commit, head)) return head

  const target = isAncestor(repository, head, commit)
    ? commit
    : createMergeCommit({ repository, head, commit, message: input.message })

  if (
    input.preview &&
    git(repository, ['rev-parse', target + '^{tree}']) !== input.preview.tree
  )
    throw new Error('MERGE_TARGET_CHANGED')
  assertCurrentBranch(repository, input.branch)
  if (git(repository, ['rev-parse', 'HEAD']) !== head)
    throw new Error('MERGE_TARGET_CHANGED')
  fastForward(repository, target)
  return target
}

const assertCurrentBranch = (repository: string, branch: string): void => {
  let current: string | undefined
  try {
    current = git(repository, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  } catch (error) {
    if (exitStatus(error) !== 1) throw error
  }
  if (current !== branch) throw new Error('MERGE_BRANCH_CHANGED')
}

const createMergeCommit = (input: {
  repository: string
  head: string
  commit: string
  message: string
}): string => {
  const { repository, head, commit } = input
  assertIdentity(repository)
  const tree = mergedTree(repository, head, commit)
  return git(repository, [
    '-c',
    'commit.gpgSign=false',
    'commit-tree',
    tree,
    '-p',
    head,
    '-p',
    commit,
    '-m',
    input.message,
  ])
}

/** 退出码 1 表示有冲突；其他失败多为 Git 早于 2.38，不支持只在对象库里合并。 */
export const mergedTree = (
  repository: string,
  head: string,
  commit: string,
): string => {
  try {
    return git(
      repository,
      ['merge-tree', '--write-tree', '--no-messages', head, commit],
      checkoutTimeoutMs,
    )
  } catch (error) {
    throw new Error(
      exitStatus(error) === 1 ? 'MERGE_CONFLICT' : 'MERGE_UNSUPPORTED',
    )
  }
}

const fastForward = (repository: string, target: string): void => {
  try {
    withoutHooks((hooks) =>
      git(
        repository,
        [
          '-c',
          `core.hooksPath=${hooks}`,
          'merge',
          '--ff-only',
          '--quiet',
          target,
        ],
        checkoutTimeoutMs,
      ),
    )
  } catch {
    throw new Error('MERGE_LOCAL_CHANGES')
  }
}

/** 目录里被忽略的文件（依赖、构建产物）随目录删除；执行分支保留。 */
export const removeRunWorktree = (project: Project, run: Run): void => {
  git(
    project.repositoryPath,
    ['worktree', 'remove', '--force', run.workDirectory],
    checkoutTimeoutMs,
  )
}

/** 清理过的对话继续执行时，从保留的分支重建同一位置的目录。 */
export const restoreRunWorktree = (project: Project, run: Run): void => {
  if (existsSync(run.workDirectory)) return
  withoutHooks((hooks) =>
    git(
      project.repositoryPath,
      [
        '-c',
        `core.hooksPath=${hooks}`,
        'worktree',
        'add',
        run.workDirectory,
        run.executionBranch,
      ],
      checkoutTimeoutMs,
    ),
  )
}
