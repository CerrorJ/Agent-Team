import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { createKernel } from '../src/kernel/kernel.js'
import {
  backupInspectionSchema,
  workspaceRestoreAbortSchema,
  workspaceRestoreResultSchema,
  workspaceRestoreStatusSchema,
} from '../src/kernel/protocol.js'
import { localKernelFixture } from './helpers/local-kernel-fixture.js'
import { ask } from './helpers/restore-fixture.js'

const setup = async () => {
  const fixture = await localKernelFixture(async () => ({ answer: 'unused' }))
  const backupDirectory = join(fixture.directory, 'backup')
  const targetDirectory = join(fixture.directory, 'candidate')
  const restoreId = randomUUID()
  await ask(fixture.kernel, {
    method: 'workspace.backup',
    backupId: randomUUID(),
    targetDirectory: backupDirectory,
  })

  const { manifestDigest } = backupInspectionSchema.parse(
    await ask(fixture.kernel, {
      method: 'workspace.backup.inspect',
      backupDirectory,
    }),
  )

  const status = async (target = targetDirectory) =>
    workspaceRestoreStatusSchema.parse(
      await ask(fixture.kernel, {
        method: 'workspace.restore.status',
        targetDirectory: target,
      }),
    )

  const abort = async (
    input: {
      restoreId?: string
      discardCandidate?: boolean
      targetDirectory?: string
    } = {},
  ) =>
    workspaceRestoreAbortSchema.parse(
      await ask(fixture.kernel, {
        method: 'workspace.restore.abort',
        targetDirectory,
        ...input,
      }),
    )

  const write = () =>
    fixture.command({
      type: 'skill.source.save',
      expectedVersion: 0,
      name: `来源 ${randomUUID()}`,
      repository: 'https://github.com/example/skills',
      commit: 'c'.repeat(40),
    })

  return {
    fixture,
    backupDirectory,
    targetDirectory,
    restoreId,
    status,
    abort,
    write,
    restore: () =>
      ask(fixture.kernel, {
        method: 'workspace.restore',
        restoreId,
        backupDirectory,
        targetDirectory,
        expectedManifestDigest: manifestDigest,
      }),
  }
}

test('准备回执丢失后可查询判定，撤销恢复旧库写入并清理未动过的候选，重复撤销幂等', async () => {
  const f = await setup()
  try {
    assert.deepEqual(await f.status(), { frozen: false, preparation: null })
    // 模拟宿主没有收到响应：之后只使用自己预先生成的恢复 ID 与目标目录。
    workspaceRestoreResultSchema.parse(await f.restore())
    const prepared = await f.status()
    assert.equal(prepared.frozen, true)
    assert.equal(prepared.preparation?.restoreId, f.restoreId)
    assert.equal(prepared.preparation?.targetDirectory, f.targetDirectory)
    await assert.rejects(f.write(), /BACKUP_RESTART_REQUIRED/)
    await assert.rejects(f.restore(), /BACKUP_RESTART_REQUIRED/)

    await assert.rejects(
      f.abort({ restoreId: randomUUID() }),
      /BACKUP_RESTORE_MISMATCH/,
    )
    await assert.rejects(
      f.abort({ targetDirectory: join(f.fixture.directory, 'other') }),
      /BACKUP_RESTORE_MISMATCH/,
    )
    assert.equal((await f.status()).frozen, true)

    assert.deepEqual(
      await f.abort({ restoreId: f.restoreId, discardCandidate: true }),
      { released: true, frozen: false, candidate: 'removed' },
    )
    assert.equal(existsSync(f.targetDirectory), false)
    await f.write()
    assert.deepEqual(
      await f.abort({ restoreId: f.restoreId, discardCandidate: true }),
      { released: false, frozen: false, candidate: 'absent' },
    )
    assert.equal((await f.fixture.snapshot()).skillSources.length, 1)
    // 撤销后可以用同一目录重新开始恢复。
    await f.restore()
    assert.equal((await f.status()).frozen, true)
  } finally {
    await f.fixture.cleanup()
  }
})

test('撤销缺省保留候选；含额外文件或不归本工作台的目录即使要求清理也不删除', async () => {
  const f = await setup()
  try {
    await f.restore()
    assert.equal((await f.abort()).candidate, 'kept')
    await f.write()
    writeFileSync(join(f.targetDirectory, 'note.txt'), '用户放入的文件')
    assert.equal((await f.abort({ discardCandidate: true })).candidate, 'kept')
    assert.ok(existsSync(join(f.targetDirectory, 'note.txt')))

    for (const targetDirectory of [
      f.backupDirectory,
      f.fixture.dataDirectory,
      f.fixture.directory,
    ]) {
      const before = readdirSync(targetDirectory)

      const result = await f.abort({ targetDirectory, discardCandidate: true })
      assert.equal(result.candidate, 'kept')
      assert.deepEqual(readdirSync(targetDirectory), before)
    }
  } finally {
    await f.fixture.cleanup()
  }
})

test('候选激活失败后重开的旧内核未冻结；回执仍可查询，已被打开的候选不清理', async () => {
  const f = await setup()
  let previous: ReturnType<typeof createKernel> | undefined
  try {
    await f.restore()
    await f.fixture.kernel.shutdown()

    const candidate = createKernel({
      dataDirectory: f.targetDirectory,
      sourceCommit: 'a'.repeat(40),
      silent: true,
    })

    await candidate.shutdown()
    previous = createKernel({
      dataDirectory: f.fixture.dataDirectory,
      sourceCommit: 'a'.repeat(40),
    })

    const status = workspaceRestoreStatusSchema.parse(
      await ask(previous, {
        method: 'workspace.restore.status',
        targetDirectory: f.targetDirectory,
      }),
    )

    assert.equal(status.frozen, false)
    assert.equal(status.preparation?.restoreId, f.restoreId)
    assert.deepEqual(
      await ask(previous, {
        method: 'workspace.restore.abort',
        targetDirectory: f.targetDirectory,
        restoreId: f.restoreId,
        discardCandidate: true,
      }),
      { released: false, frozen: false, candidate: 'kept' },
    )
    await ask(previous, {
      method: 'workspace.command',
      key: randomUUID(),
      command: {
        type: 'skill.source.save',
        expectedVersion: 0,
        name: '旧库恢复写入',
        repository: 'https://github.com/example/skills',
        commit: 'c'.repeat(40),
      },
    })
  } finally {
    await previous?.shutdown()
    await f.fixture.cleanup()
  }
})
