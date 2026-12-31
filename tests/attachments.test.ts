import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, utimesSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { finishedConversation, writes } from './helpers/conversation-fixture.js'
import { attachmentSchema } from '../src/kernel/attachment-contracts.js'
import {
  attachmentAccess,
  attachmentPath,
  removeUnusedAttachments,
  resolveAttachments,
  stageAttachment,
} from '../src/kernel/attachment-store.js'
import { activityDetail } from '../src/kernel/activity-detail.js'
import { controlledClaudeArgs } from '../src/cli/controlled-claude.js'
import { controlledCodexArgs } from '../src/cli/controlled-codex.js'
import { workspaceFixture } from './helpers/run-fixture.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'

const png = Buffer.from('89504e470d0a1a0a00000000', 'hex').toString('base64')

test('后续消息的附件随提示送达，路径可读且内容一致', async () => {
  const f = await finishedConversation([
    writes('a.txt'),
    writes('b.txt'),
    writes('c.txt'),
  ])

  try {
    const response = await f.kernel.dispatch({
      protocolVersion: 1,
      requestId: randomUUID(),
      method: 'workspace.attachment.add',
      input: {
        name: '../说明.txt',
        data: Buffer.from('附件内容').toString('base64'),
      },
    })

    assert.equal(response.status, 'completed')
    const attachment = attachmentSchema.parse(response.result)
    assert.equal(attachment.name, '说明.txt')
    assert.equal(attachment.kind, 'file')

    const second = await f.say('按附件处理', [attachment.id])
    assert.equal(second.status, 'succeeded')
    const path = attachmentPath(f.dataDirectory, attachment)
    assert.ok(f.calls[1]!.prompt.includes(path))
    assert.equal(readFileSync(path, 'utf8'), '附件内容')

    const third = await f.say('不带附件继续')
    assert.equal(third.status, 'succeeded')
    assert.ok(!f.calls[2]!.prompt.includes(path), '同一会话不重复发送')
    assert.deepEqual(
      attachmentAccess(f.dataDirectory, third).directories,
      [dirname(path)],
      '之前的附件仍可读取',
    )
    assert.doesNotMatch((await f.delivery()).diff, /说明/)
    await f.accept()
    await assert.rejects(
      f.say('缺失附件', [randomUUID()]),
      /ATTACHMENT_NOT_FOUND/,
    )
  } finally {
    await f.cleanup()
  }
})

test('文件名不会越界或使用保留名，图片按内容识别', () => {
  const temporary = ownedTempDirectory('linepin-attachments-')
  try {
    const add = (name: string, data = 'eA==') =>
      stageAttachment(temporary.directory, { name, data })

    assert.equal(add('..\\..\\a:b?.txt').name, 'a_b_.txt')
    assert.equal(add('/etc/passwd').name, 'passwd')
    assert.equal(add('...').name, '附件')
    assert.equal(add('CON.txt').name, '_CON.txt')
    assert.equal(add('attachment.json').name, '_attachment.json')
    assert.ok(add(`${'长'.repeat(400)}.md`).name.length <= 90)
    assert.equal(add('fake.png').kind, 'file')
    assert.equal(add('real', png).kind, 'image')
    assert.throws(() => add('empty', '===='), /ATTACHMENT_SIZE_LIMIT/)
  } finally {
    temporary.remove()
  }
})

test('只清理超过一天且从未被引用的附件', () => {
  const temporary = ownedTempDirectory('linepin-attachments-')
  const { store, database } = workspaceFixture()
  try {
    const old = stageAttachment(temporary.directory, { name: 'a', data: png })

    const recent = stageAttachment(temporary.directory, {
      name: 'b',
      data: png,
    })

    const directory = dirname(attachmentPath(temporary.directory, old))
    const past = new Date(Date.now() - 2 * 24 * 60 * 60_000)
    utimesSync(directory, past, past)
    removeUnusedAttachments(store, temporary.directory)
    assert.ok(!existsSync(directory))
    assert.deepEqual(resolveAttachments(temporary.directory, [recent.id]), [
      recent,
    ])
    assert.equal(basename(directory), old.id)
  } finally {
    database.close()
    temporary.remove()
  }
})

test('图片交给 Codex，附件目录对 Claude 放行', () => {
  const image = join('/data', 'a b.png')

  const codex = controlledCodexArgs({
    prompt: '看图',
    promptInput: 'argument',
    policy: { permission: 'read-only', attachments: { images: [image] } },
  })

  assert.ok(codex.includes(`--image=${image}`))
  assert.equal(codex.at(-1), '看图')

  const claude = controlledClaudeArgs({
    prompt: '看图',
    promptInput: 'argument',
    policy: {
      permission: 'read-only',
      attachments: { directories: ['/data'] },
    },
  })

  assert.equal(claude[claude.indexOf('--add-dir') + 1], '/data')
})

test('活动记录保存命令原文的一行摘要，并隐去常见密钥写法', () => {
  const detail = (command: string) =>
    activityDetail({
      type: 'tool_start',
      toolUseId: '1',
      toolName: 'Bash',
      label: '运行命令',
      detail: '模型写的说明',
      command,
    })

  assert.equal(detail('pnpm test\n  --run'), 'pnpm test --run')
  for (const command of [
    'curl -H "Authorization: Bearer abc.def-123" https://x.test',
    'API_KEY=abc.def-123 node x.js',
    'deploy --token abc.def-123',
    'git clone https://user:abc.def-123@x.test/r.git',
  ])
    assert.doesNotMatch(detail(command)!, /abc\.def-123/, command)
  assert.equal(detail('x'.repeat(900))!.length, 500)
  assert.equal(activityDetail({ type: 'context', usedTokens: 1 }), undefined)
})
