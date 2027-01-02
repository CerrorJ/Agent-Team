import assert from 'node:assert/strict'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fakeAppServer } from './helpers/fake-app-server.js'
import { fakeClaude } from './helpers/fake-claude.js'
import { withDirectory } from './helpers/fake-codex.js'

for (const [name, file, fixture] of [
  ['Codex', 'app-server.log', fakeAppServer],
  ['Claude', 'claude.log', fakeClaude],
] as const)
  test(`假 ${name} 的日志还没写完时，只读取已经完整的行`, async () => {
    await withDirectory(async (cwd) => {
      const { received } = fixture(cwd)
      const log = join(cwd, file)
      assert.deepEqual(received(), [])
      // 子进程建立文件与写入第一行之间，轮询会读到空文件。
      writeFileSync(log, '')
      assert.deepEqual(received(), [])
      appendFileSync(log, '{"started":1}\n{"meth')
      assert.deepEqual(received(), [{ started: 1 }])
      appendFileSync(log, 'od":"turn/start"}\n')
      assert.deepEqual(received(), [{ started: 1 }, { method: 'turn/start' }])
    })
  })
