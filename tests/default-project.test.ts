import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  findDefaultProject,
  reconcileDefaultProject,
} from '../src/kernel/default-project.js'
import { createKernel } from '../src/kernel/kernel.js'
import { sharedFolderProject } from '../src/kernel/run-workspace.js'
import { recordLiveCli } from '../src/kernel/live-cli.js'
import { recordRunUsage } from '../src/kernel/run-usage.js'
import { runSchema } from '../src/kernel/business-contracts.js'
import { WorkspaceService } from '../src/kernel/workspace-service.js'
import { WorkspaceStore } from '../src/kernel/workspace-store.js'
import { runGitCommand } from '../src/kernel/git-command.js'
import { workspaceFixture } from './helpers/run-fixture.js'

test('默认工作目录按需建立且只有一个；目录移位或被清理后重新指向，始终共用目录执行', async (t) => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'default-project-')),
  )

  const store = new WorkspaceStore(new DatabaseSync(':memory:'))
  const service = new WorkspaceService({ store, dataDirectory: root })
  t.after(async () => {
    await service.shutdown()
    store.database.close()
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(findDefaultProject(store), undefined)
  assert.equal(existsSync(join(root, 'workspace')), false)

  const ensure = () =>
    service.command({
      key: randomUUID(),
      command: { type: 'project.ensureDefault' },
    }).id

  const id = ensure()
  assert.equal(ensure(), id)
  const project = findDefaultProject(store)!
  assert.equal(project.version, 1)
  assert.equal(project.repositoryPath, join(root, 'workspace'))

  runGitCommand(project.repositoryPath, ['init'], {})
  assert.equal(sharedFolderProject(project), true)

  const restored = join(root, 'restored')
  mkdirSync(restored)
  reconcileDefaultProject(store, restored)
  const moved = findDefaultProject(store)!
  assert.equal(moved.id, id)
  assert.equal(moved.repositoryPath, join(restored, 'workspace'))
  assert.notDeepEqual(moved.directoryIdentity, project.directoryIdentity)
})

test('项目或角色数据损坏时内核仍能启动并给出诊断，不改写损坏的内容', async (t) => {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), 'damaged-kernel-')),
  )

  const options = {
    dataDirectory: root,
    sourceCommit: '0'.repeat(40),
    feishuCredentials: async () => 'fake',
  }

  const first = createKernel(options)
  await first.dispatch({
    protocolVersion: 1,
    requestId: randomUUID(),
    method: 'workspace.command',
    key: randomUUID(),
    command: { type: 'project.ensureDefault' },
  })
  await first.shutdown()
  const damage = new DatabaseSync(join(root, 'kernel.sqlite'))
  damage.prepare('UPDATE projects SET data=?').run('damaged')
  damage.close()

  const kernel = createKernel(options)
  t.after(async () => {
    await kernel.shutdown()
    rmSync(root, { recursive: true, force: true })
  })
  assert.equal(kernel.handshake.activation, 'active')

  const response = await kernel.dispatch({
    protocolVersion: 1,
    requestId: randomUUID(),
    method: 'workspace.snapshot',
  })

  assert.equal(response.status, 'rejected')
})

test('用量按 CLI 的回报方式合并：Claude 逐段累加，Codex 取会话累计值；没有回报就不记', () => {
  const measure = (cli: 'claude' | 'codex') => {
    const { store, run, database } = workspaceFixture({ persistRun: false })
    store.transaction(() =>
      store.addRun({ ...run, roleSnapshot: { ...run.roleSnapshot, cli } }),
    )

    const record = (totalTokens: number, usedTokens: number) => {
      recordLiveCli({
        store,
        runId: run.id,
        segmentId: run.id,
        event: { type: 'context', usedTokens },
        defaultClaude: false,
      })
      recordRunUsage(store, run.id, {
        totalTokens,
        contextWindowTokens: 200_000,
      })
    }

    recordRunUsage(store, run.id, undefined)
    const untouched = store.get('runs', run.id, runSchema).usage
    record(1000, 500)
    record(1500, 800)
    const { usage } = store.get('runs', run.id, runSchema)
    database.close()
    return { untouched, usage }
  }

  assert.equal(measure('claude').untouched, undefined)
  assert.deepEqual(measure('claude').usage, {
    totalTokens: 2500,
    contextUsedTokens: 800,
    contextWindowTokens: 200_000,
  })
  assert.equal(measure('codex').usage?.totalTokens, 1500)
})
