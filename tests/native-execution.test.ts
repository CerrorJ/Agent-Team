import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { cliCheckResult } from '../src/kernel/cli-check-result.js'
import {
  nativeImages,
  stageAttachment,
  attachmentPath,
} from '../src/kernel/attachment-store.js'
import { ownedTempDirectory } from './helpers/owned-temp-directory.js'
import { ClaudeConnection } from '../src/cli/claude-connection.js'
import { CodexConnection } from '../src/cli/codex-connection.js'
import { AgyConnection } from '../src/cli/agy-connection.js'
import type { ConnectionHost } from '../src/cli/interactive.js'
import type { Run } from '../src/kernel/business-contracts.js'

test('版本检查区分双向、只读、后备和 ACP 版本不足', () => {
  const profile = (cli: 'agy' | 'codex' | 'claude', output: string) =>
    cliCheckResult(
      { cli, check: 'version' },
      { exitCode: 0, output, confirmedEnded: true },
    ).execution

  assert.equal(profile('agy', '1.5.17')?.writable, 'unsupported')
  assert.equal(profile('agy', '1.5.18')?.readOnly, 'unsupported')
  assert.equal(profile('codex', 'codex-cli 0.172.0')?.writable, 'app-server')
  assert.equal(profile('codex', 'codex-cli 0.171.0')?.writable, 'once')
  assert.equal(
    profile('claude', '2.1.332 (Claude Code)')?.readOnly,
    'stream-json',
  )
  assert.equal(profile('claude', 'unknown'), undefined)
})

const bytes = Buffer.from('89504e470d0a1a0a00000000', 'hex')
test('发送前校验图片摘要，同一会话不重发', () => {
  const root = ownedTempDirectory('native-input-')
  try {
    const img = stageAttachment(root.directory, {
      name: 'a.png',
      data: bytes.toString('base64'),
    })

    const run = { attachmentSnapshot: [img] } as Run
    assert.equal(nativeImages(root.directory, run)[0]?.mimeType, 'image/png')
    assert.deepEqual(
      nativeImages(
        root.directory,
        { ...run, resume: { sessionId: 's' } } as Run,
        run,
      ),
      [],
    )
    writeFileSync(
      attachmentPath(root.directory, img),
      Buffer.alloc(bytes.length),
    )
    assert.throws(
      () => nativeImages(root.directory, run),
      /ATTACHMENT_NOT_FOUND/,
    )
  } finally {
    root.remove()
  }
})

for (const cli of ['claude', 'agy', 'codex', 'unsupported'] as const)
  test(cli + ' 只在首条原生输入中传图片', async () => {
    const lines: Record<string, any>[] = []

    const host: ConnectionHost = {
      write: (line) => lines.push(JSON.parse(line)),
      emit: () => {},
      finished: () => {},
      drain: () => {},
    }

    const connection =
      cli === 'codex'
        ? new CodexConnection(host)
        : cli === 'claude'
          ? new ClaudeConnection(host, () => [])
          : new AgyConnection(host, { command: 'test', args: [], env: {} })

    const opening = connection.open({
      prompt: '看图',
      cwd: process.cwd(),
      images: [{ path: '/image.png', bytes, mimeType: 'image/png' }],
    })

    const answer = async (result: unknown) => {
      const last = lines.at(-1)!
      connection.receive(JSON.stringify({ id: last.id, result }))
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    if (cli === 'claude') {
      connection.receive(
        JSON.stringify({
          type: 'control_response',
          response: {
            request_id: lines[0]!.request_id,
            subtype: 'success',
            response: { claude_code_version: '2.1.332' },
          },
        }),
      )
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(
        lines.at(-1)!.message.content[1].source.data,
        bytes.toString('base64'),
      )
    } else if (cli === 'codex') {
      await answer({ userAgent: 'codex/0.172.0' })
      await answer({ thread: { id: 't' } })
      assert.deepEqual(lines.at(-1)!.params.input[1], {
        type: 'localImage',
        path: '/image.png',
      })
      await answer({ turn: { id: 'turn' } })
    } else {
      await answer({
        protocolVersion: 1,
        agentInfo: { version: '1.5.18' },
        agentCapabilities: { promptCapabilities: { image: cli === 'agy' } },
      })
      if (cli === 'agy') {
        await answer({ sessionId: 's' })
        assert.deepEqual(lines.at(-1)!.params.prompt[1], {
          type: 'image',
          data: bytes.toString('base64'),
          mimeType: 'image/png',
        })
      } else assert.equal(lines.length, 1)
    }
    connection.close()
    await opening.catch(() => {})
  })
