import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { finishedConversation, writes } from './helpers/conversation-fixture.js'
import {
  answers,
  collaboration,
  dispatchTo,
} from './helpers/team-collaboration.js'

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

test('团队对话完成后无需人工验收即可整体合并，成员的部分不能单独合并', async () => {
  const f = await collaboration([
    dispatchTo('dev'),
    writes('login.txt'),
    dispatchTo('dev', { objective: '补充说明' }),
    writes('guide.txt'),
    answers('登录页和说明都已完成'),
  ])

  const repository = join(f.directory, 'repository')

  const merge = async (taskId: string) => {
    const state = await f.snapshot()
    return f.command({
      type: 'delivery.merge',
      deliveryId: state.deliveries
        .filter((item) => item.taskId === taskId)
        .at(-1)!.id,
      expectedTaskVersion: state.tasks.find((item) => item.id === taskId)!
        .version,
      branch: 'main',
    })
  }

  try {
    await f.ended(await f.start())
    assert.equal((await f.task()).status, 'done')
    assert.equal((await f.snapshot()).acceptances.length, 0)

    const [member] = await f.children()
    await assert.rejects(merge(member!.id), /MERGE_NOTHING/)
    assert.ok(!existsSync(join(repository, 'login.txt')))

    await merge(f.taskId)
    for (const file of ['login.txt', 'guide.txt'])
      assert.equal(readFileSync(join(repository, file), 'utf8'), `${file}\n`)
    assert.equal((await f.task()).integration?.branch, 'main')
  } finally {
    await f.cleanup()
  }
})

test('验收后编辑、增加文件，以及清理后改变分支都不能夹带进入项目', async () => {
  const f = await finishedConversation([writes('a.txt')])
  try {
    await f.accept()
    const head = f.git('rev-parse', 'HEAD')
    writeFileSync(join(f.first.workDirectory, 'a.txt'), 'changed')
    writeFileSync(join(f.first.workDirectory, 'later.txt'), 'extra')
    await assert.rejects(f.merge(), /MERGE_SOURCE_CHANGED/)
    assert.equal(f.git('rev-parse', 'HEAD'), head)
    assert.equal(
      readFileSync(join(f.first.workDirectory, 'later.txt'), 'utf8'),
      'extra',
    )
    await f.release()
    await assert.rejects(f.merge(), /MERGE_SOURCE_CHANGED/)
    assert.equal(f.git('rev-parse', 'HEAD'), head)
  } finally {
    await f.cleanup()
  }
})

test('预览与合并绑定同一个目标版本，期间主分支前进时拒绝', async () => {
  const f = await finishedConversation([writes('a.txt')])
  try {
    await f.accept()
    const id = (await f.delivery()).id

    const response = await f.kernel.dispatch({
      protocolVersion: 1,
      requestId: crypto.randomUUID(),
      method: 'workspace.mergePreview',
      id,
    })

    if (response.status === 'rejected') throw new Error(response.error.code)

    const { head, tree, branch, diff } = response.result as Record<
      string,
      string
    >

    assert.equal(diff, (await f.delivery()).diff)
    assert.equal(branch, 'main')
    assert.ok(!existsSync(join(f.repository, 'a.txt')))
    f.git('commit', '--allow-empty', '-m', 'advance')
    await assert.rejects(
      f.command({
        type: 'delivery.merge',
        branch: 'main',
        deliveryId: id,
        expectedTaskVersion: (await f.task()).version,
        preview: { head: head!, tree: tree! },
      }),
      /MERGE_TARGET_CHANGED/,
    )
    assert.ok(!existsSync(join(f.repository, 'a.txt')))
  } finally {
    await f.cleanup()
  }
})
