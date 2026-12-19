import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { workspaceFixture } from './helpers/run-fixture.js'
import { WorkspaceService } from '../src/kernel/workspace-service.js'
import { businessCommandSchema } from '../src/kernel/business-contracts.js'
import { projectBaseline } from '../src/kernel/git-workspace.js'
import { inspectProject } from '../src/kernel/project-inspection.js'

test('真实 Git 创建项目：仅保存允许字段，旧省略命令重放兼容，新配置原子写入', async () => {
  const temporary = ownedTempDirectory('weftpilot-project-create-')
  const repositoryPath = join(temporary.directory, 'repository')
  mkdirSync(repositoryPath)
  execFileSync('git', ['init', '-b', 'main'], {
    cwd: repositoryPath,
    stdio: 'ignore',
  })
  execFileSync(
    'git',
    [
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@weftpilot.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'baseline',
    ],
    { cwd: repositoryPath, stdio: 'ignore' },
  )
  const { database, store } = workspaceFixture({ persistRun: false })
  const service = new WorkspaceService({ store, dataDirectory: 'unused' })

  const base = {
    type: 'project.create' as const,
    name: '真实仓库',
    defaultBranch: 'main',
    repositoryPath,
  }

  const key = randomUUID()

  try {
    const before = store.snapshot()
    assert.throws(
      () =>
        service.command({
          key,
          command: { ...base, defaultBranch: 'missing' },
        }),
      /GIT_BRANCH_INVALID/,
    )
    assert.throws(
      () =>
        service.command({
          key,
          command: {
            ...base,
            goal: '项目目标',
            description: '描述',
            defaultTeamId: randomUUID(),
          },
        }),
      /NOT_FOUND/,
    )
    assert.deepEqual(store.snapshot(), before)
    assert.equal(
      database.prepare('SELECT COUNT(*) AS count FROM command_receipts').get()
        ?.count,
      0,
    )
    const id = service.command({ key, command: base }).id
    const project = store.snapshot().projects.find((item) => item.id === id)!
    assert.equal(project.repositoryPath, repositoryPath)
    assert.equal(Object.hasOwn(project, 'baselineCommit'), false)
    assert.equal(Object.hasOwn(project, 'goal'), false)
    assert.equal(
      Object.hasOwn(businessCommandSchema.parse(base), 'goal'),
      false,
    )
    assert.equal(
      service.command({ key, command: JSON.parse(JSON.stringify(base)) }).id,
      id,
    )
    assert.equal(store.snapshot().projects.length, before.projects.length + 1)
    // 删除本测试创建的业务行后，用独立幂等键验证新创建的全部字段同事务保存。
    database.prepare('DELETE FROM projects WHERE id=?').run(id)

    const created = service.command({
      key: randomUUID(),
      command: {
        ...base,
        goal: '目标',
        description: '上下文',
        defaultTeamId: null,
      },
    }).id

    assert.deepEqual(
      store.snapshot().projects.find((item) => item.id === created),
      {
        ...project,
        id: created,
        goal: '目标',
        description: '上下文',
        defaultTeamId: null,
        createdAt: store
          .snapshot()
          .projects.find((item) => item.id === created)!.createdAt,
      },
    )
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], {
        cwd: repositoryPath,
        encoding: 'utf8',
      }),
      '',
    )
  } finally {
    await service.shutdown()
    database.close()
    temporary.remove()
  }
})

test('普通文件夹登记不初始化 Git，后续执行采用已有提交的当前分支', async () => {
  const temporary = ownedTempDirectory('linepin-local-project-')
  const { database, store } = workspaceFixture({ persistRun: false })
  const service = new WorkspaceService({ store, dataDirectory: 'unused' })
  try {
    const id = service.command({
      key: randomUUID(),
      command: {
        type: 'project.create',
        name: '普通目录',
        repositoryPath: temporary.directory,
        defaultBranch: 'main',
      },
    }).id

    const project = store.snapshot().projects.find((item) => item.id === id)!
    assert.equal(project.repositoryPath, temporary.directory)
    assert.equal(project.gitAtRegistration, false)
    assert.equal(project.gitUrl, '')
    assert.equal(existsSync(join(temporary.directory, '.git')), false)

    const git = (args: string[]) =>
      execFileSync('git', args, {
        cwd: temporary.directory,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim()

    git(['init', '-b', 'master'])
    git([
      '-c',
      'user.name=Linepin Test',
      '-c',
      'user.email=test@linepin.invalid',
      'commit',
      '--allow-empty',
      '-m',
      'baseline',
    ])
    assert.equal(projectBaseline(project), git(['rev-parse', 'HEAD']))
    const inspected = inspectProject(store, id)
    assert.equal(inspected.defaultBranch, 'master')
    assert.equal(inspected.git.state, 'verified')
  } finally {
    await service.shutdown()
    database.close()
    temporary.remove()
  }
})
