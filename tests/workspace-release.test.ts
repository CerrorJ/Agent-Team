import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { finishedConversation, writes } from './helpers/conversation-fixture.js'
import { workspaceStorageSchema } from '../src/kernel/integration-contracts.js'

const storage = async (f: Awaited<ReturnType<typeof finishedConversation>>) => {
  const response = await f.kernel.dispatch({
    protocolVersion: 1,
    requestId: randomUUID(),
    method: 'workspace.storage',
  })

  assert.equal(response.status, 'completed')
  return workspaceStorageSchema.parse(response.result).items
}

test('清理目录前把改动存入执行分支，继续对话时在原位置恢复', async () => {
  const f = await finishedConversation([
    writes('a.txt'),
    (options) => {
      assert.equal(readFileSync(join(options.cwd, 'a.txt'), 'utf8'), 'a.txt\n')
      return writes('b.txt')(options)
    },
  ])

  try {
    await assert.rejects(f.release(), /WORKSPACE_NOT_RELEASABLE/)
    assert.equal((await storage(f))[0]?.releasable, false)
    await f.accept()

    const [item] = await storage(f)
    assert.ok(item!.bytes > 0)
    assert.equal(item!.releasable, true)
    assert.equal(item!.merged, false)

    await f.release()
    assert.ok(!existsSync(f.first.workDirectory))
    assert.equal(f.git('show', `${f.first.executionBranch}:a.txt`), 'a.txt')
    assert.ok((await f.task()).workspaceReleasedAt)
    assert.deepEqual(await storage(f), [])

    const second = await f.say('再加一个 b.txt')
    assert.equal(second.status, 'succeeded')
    assert.equal(second.workDirectory, f.first.workDirectory)
    assert.equal(f.calls[1]!.sessionId, 'session-1')
    assert.equal((await f.task()).workspaceReleasedAt, undefined)

    const { diff } = await f.delivery()
    assert.match(diff, /a\.txt/)
    assert.match(diff, /b\.txt/)
  } finally {
    await f.cleanup()
  }
})

test('目录清理后仍能从执行分支合并', async () => {
  const f = await finishedConversation([writes('a.txt')])
  try {
    await f.accept()
    await f.release()
    await f.merge()
    assert.ok(existsSync(join(f.repository, 'a.txt')))
  } finally {
    await f.cleanup()
  }
})

test('重命名对话只改标题，旧版本请求被拒绝', async () => {
  const f = await finishedConversation([writes('a.txt')])
  try {
    const before = await f.task()

    const rename = (title: string) =>
      f.command({
        type: 'task.rename',
        taskId: before.id,
        expectedVersion: before.version,
        title,
      })

    await rename('新的标题')
    const after = await f.task()
    assert.equal(after.title, '新的标题')
    assert.equal(after.goal, before.goal)
    assert.equal(after.status, before.status)
    await assert.rejects(rename('再改一次'), /VERSION_CONFLICT/)
  } finally {
    await f.cleanup()
  }
})
