import type { Project, Run } from './business-contracts.js'
import { runGitCommand } from './git-command.js'
import { inspectProjectRepository, withoutHooks } from './git-workspace.js'
import { deliveryPathspec } from './run-skills.js'

/**
 * 定时任务长期沿用同一目录，不更新就会一直检查旧代码。
 * 目录干净、且已有提交都在默认分支里时，返回默认分支的最新提交；否则保留现状。
 */
export const latestCleanBaseline = (
  project: Project,
  source: Run,
): string | undefined => {
  const { baselineCommit } = inspectProjectRepository(project)
  if (baselineCommit === source.baselineCommit) return undefined

  const changes = runGitCommand(
    source.workDirectory,
    ['status', '--porcelain=v1', '--', ...deliveryPathspec],
    {},
  )

  return !changes && isAncestor(source.workDirectory, baselineCommit)
    ? baselineCommit
    : undefined
}

const isAncestor = (
  directory: string,
  descendant: string,
  ancestor = 'HEAD',
): boolean => {
  try {
    runGitCommand(
      directory,
      ['merge-base', '--is-ancestor', ancestor, descendant],
      {},
    )
    return true
  } catch {
    return false
  }
}

/** 只做快进；基线没有变化时目录保持原样。 */
export const fastForwardRunWorktree = (run: Run): void => {
  if (isAncestor(run.workDirectory, 'HEAD', run.baselineCommit)) return
  withoutHooks((hooks) =>
    runGitCommand(
      run.workDirectory,
      [
        '-c',
        `core.hooksPath=${hooks}`,
        'merge',
        '--ff-only',
        run.baselineCommit,
      ],
      {},
    ),
  )
}
