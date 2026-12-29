import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { finishedConversation, writes } from './helpers/conversation-fixture.js'

test('验收后合并到当前分支，再次合并不会产生新提交', async () => {
  const f = await finishedConversation([writes('a.txt')])
  try {
    await assert.rejects(f.merge(), /MERGE_NOT_ACCEPTED/)
    assert.ok(!existsSync(join(f.repository, 'a.txt')))
    await f.accept()
    await f.merge()
    assert.equal(readFileSync(join(f.repository, 'a.txt'), 'utf8'), 'a.txt\n')
    assert.equal(f.git('status', '--porcelain'), '')

    const head = f.git('rev-parse', 'HEAD')
    const { integration } = await f.task()
    assert.equal(integration?.commit, head)
    assert.equal(integration.branch, 'main')
    assert.equal(integration.deliveryId, (await f.delivery()).id)

    await f.merge()
    assert.equal(f.git('rev-parse', 'HEAD'), head)
  } finally {
    await f.cleanup()
  }
})

test('项目已有新提交时生成合并提交，保留双方内容和无关的未提交改动', async () => {
  const f = await finishedConversation([writes('a.txt')])
  try {
    writeFileSync(join(f.repository, 'mine.txt'), '我的提交\n')
    f.git('add', '.')
    f.git('commit', '-m', '我的提交')
    writeFileSync(join(f.repository, 'draft.txt'), '还没提交\n')
    await f.accept()
    await f.merge()

    assert.equal(f.git('rev-list', '--count', '--merges', 'HEAD'), '1')
    assert.ok(existsSync(join(f.repository, 'a.txt')))
    assert.ok(existsSync(join(f.repository, 'mine.txt')))
    assert.equal(f.git('status', '--porcelain'), '?? draft.txt')
  } finally {
    await f.cleanup()
  }
})

test('有冲突时不改动项目文件、分支和对话状态', async () => {
  const f = await finishedConversation([writes('a.txt', '执行者\n')])
  try {
    writeFileSync(join(f.repository, 'a.txt'), '所有者\n')
    f.git('add', '.')
    f.git('commit', '-m', '同名文件')
    const head = f.git('rev-parse', 'HEAD')
    await f.accept()
    const before = await f.task()

    await assert.rejects(f.merge(), /MERGE_CONFLICT/)
    assert.equal(readFileSync(join(f.repository, 'a.txt'), 'utf8'), '所有者\n')
    assert.equal(f.git('rev-parse', 'HEAD'), head)
    assert.equal(f.git('status', '--porcelain'), '')
    assert.deepEqual(await f.task(), before)
  } finally {
    await f.cleanup()
  }
})

test('未提交的同名文件会被覆盖时拒绝，切换过分支也拒绝', async () => {
  const f = await finishedConversation([writes('a.txt', '执行者\n')])
  try {
    await f.accept()
    writeFileSync(join(f.repository, 'a.txt'), '未提交\n')
    const head = f.git('rev-parse', 'HEAD')
    await assert.rejects(f.merge(), /MERGE_LOCAL_CHANGES/)
    assert.equal(readFileSync(join(f.repository, 'a.txt'), 'utf8'), '未提交\n')
    assert.equal(f.git('rev-parse', 'HEAD'), head)

    f.git('switch', '-c', 'other')
    await assert.rejects(f.merge('main'), /MERGE_BRANCH_CHANGED/)
    assert.equal(f.git('rev-parse', 'HEAD'), head)
  } finally {
    await f.cleanup()
  }
})

test('合并后继续对话，只需再合并新增的改动', async () => {
  const f = await finishedConversation([writes('a.txt'), writes('b.txt')])
  try {
    await f.accept()
    await f.merge()
    const earlier = (await f.task()).integration?.deliveryId
    const second = await f.say('再加一个 b.txt')
    assert.equal(second.status, 'succeeded')
    assert.notEqual((await f.delivery()).id, earlier)
    await f.accept()
    await f.merge()
    assert.ok(existsSync(join(f.repository, 'b.txt')))
    assert.equal(
      (await f.task()).integration?.deliveryId,
      (await f.delivery()).id,
    )
  } finally {
    await f.cleanup()
  }
})
