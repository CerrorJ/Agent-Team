import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  deliverySchema,
  projectSchema,
  runSchema,
  type Run,
} from './business-contracts.js'
import { verifyProjectDirectory } from './directory-identity.js'
import { runGitCommand as git } from './git-command.js'
import { mergedTree } from './git-integration.js'
import type { WorkspaceStore } from './workspace-store.js'

const diffOptions = ['diff', '--no-ext-diff', '--no-textconv', '--binary']

/** 比对最终提交的完整树，涵盖手动提交、未跟踪文件以及清理目录后被推进的执行分支。 */
export const assertReviewedTree = (
  repository: string,
  run: Run,
  tree: string,
  expected: string,
): void => {
  const actual = git(
    repository,
    [...diffOptions, run.baselineCommit, tree, '--'],
    { raw: true },
  )

  if (actual !== expected) throw new Error('MERGE_SOURCE_CHANGED')
}

/** 用临时索引还原交付版本，不触碰项目索引、分支或执行目录。预览引用的对象由 Git 正常回收。 */
const reviewedCommit = (
  repository: string,
  baseline: string,
  patch: string,
  parent: string,
): string => {
  const directory = mkdtempSync(join(tmpdir(), 'linepin-preview-'))
  const indexFile = join(directory, 'index')
  try {
    git(repository, ['read-tree', baseline], { indexFile })
    git(repository, ['apply', '--cached', '--whitespace=nowarn', '-'], {
      indexFile,
      input: patch,
    })
    const tree = git(repository, ['write-tree'], { indexFile })
    return git(repository, [
      '-c',
      'user.name=Linepin',
      '-c',
      'user.email=preview@linepin.invalid',
      'commit-tree',
      tree,
      '-p',
      parent,
      '-m',
      'preview',
    ])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

export const mergePreview = (store: WorkspaceStore, deliveryId: string) => {
  const delivery = store.get('deliveries', deliveryId, deliverySchema)
  const run = store.get('runs', delivery.runId, runSchema)
  if (!delivery.diff || !run.baselineCommit) throw new Error('MERGE_NOTHING')
  const project = store.get('projects', run.projectId, projectSchema)
  verifyProjectDirectory(project)
  const repo = project.repositoryPath
  const head = git(repo, ['rev-parse', 'HEAD'])
  const branch = git(repo, ['symbolic-ref', '--short', 'HEAD'])

  const commit = reviewedCommit(
    repo,
    run.baselineCommit,
    delivery.diff,
    delivery.headCommit || run.baselineCommit,
  )

  assertReviewedTree(repo, run, commit, delivery.diff)
  const tree = mergedTree(repo, head, commit)
  const diff = git(repo, [...diffOptions, head, tree, '--'], { raw: true })
  return { head, branch, tree, diff }
}
