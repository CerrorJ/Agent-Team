import { createHash, randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { EmbeddedKernel } from '../../src/kernel/kernel.js'
import type { KernelRequest } from '../../src/kernel/protocol.js'
import type { FeishuTransportFactory } from '../../src/kernel/feishu-transport.js'
import { schema13Sql } from './schema-13.js'

type Input = KernelRequest extends infer Request
  ? Request extends KernelRequest
    ? Omit<Request, 'protocolVersion' | 'requestId'>
    : never
  : never

/** 拒绝时抛出错误码，与桌面客户端看到的结果一致。 */
export const ask = async <T>(
  kernel: EmbeddedKernel,
  input: Input,
): Promise<T> => {
  const response = await kernel.dispatch({
    ...input,
    protocolVersion: 1,
    requestId: randomUUID(),
  })

  if (response.status === 'rejected') throw new Error(response.error.code)
  return response.result as T
}

/** 受控传输：记录每一次凭据读取、连接与远端调用，不访问网络。 */
export const controlledFeishu = () => {
  const calls: { kind: string; chatId?: string; uuid?: string }[] = []

  const control = {
    calls,
    online: true,
    groupValid: true,
    count: (kind: string) => calls.filter((call) => call.kind === kind).length,
  }

  let messages = 0

  const feishuTransport: FeishuTransportFactory = () => ({
    start: async () => {
      calls.push({ kind: 'connect' })
    },
    close: () => {},
    state: () => (control.online ? 'connected' : 'connecting'),
    send: async ({ chatId, uuid }) => {
      calls.push({ kind: 'send', chatId, uuid })
      return `om_private_${++messages}`
    },
    update: async () => {
      calls.push({ kind: 'update' })
    },
    topics: {
      verify: async (chatId) => {
        calls.push({ kind: 'verify', chatId })
        if (!control.groupValid) throw new Error('FEISHU_GROUP_INVALID')
        return { chatId, name: '受控测试群' }
      },
      create: async () => {
        calls.push({ kind: 'create' })
        return 'oc_created'
      },
      publish: async ({ chatId, uuid }) => {
        calls.push({ kind: 'publish', chatId, uuid })
        return { messageId: `om_${++messages}`, threadId: null }
      },
    },
  })

  return Object.assign(control, {
    options: {
      feishuTransport,
      feishuCredentials: async () => {
        calls.push({ kind: 'credential' })
        return 'synthetic-secret'
      },
    },
  })
}

export const until = async (done: () => boolean | Promise<boolean>) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await done()) return
    await delay(50)
  }
  throw new Error('等待超时')
}

/** 覆盖至少两轮一秒投递定时器，用于断言“没有发生”。 */
export const quietPeriod = () => delay(2500)

/** 把当前库中的业务行装入 0.20.1 的真实结构，生成可预览的合成归档。 */
export const writeSchema13Archive = (source: DatabaseSync, target: string) => {
  mkdirSync(target)
  const path = join(target, 'kernel.sqlite')
  const database = new DatabaseSync(path)
  try {
    database.exec(`PRAGMA foreign_keys=OFF;${schema13Sql}`)
    for (const { name } of database
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all())
      if (name !== 'events') copyRows(source, database, String(name))
  } finally {
    database.close()
  }
  const bytes = readFileSync(path)

  const manifest = {
    format: 'weftpilot-workspace-backup',
    formatVersion: 1,
    id: randomUUID(),
    kernelVersion: '0.20.1',
    protocolVersion: 1,
    dataSchemaVersion: 13,
    sourceCommit: 'b'.repeat(40),
    createdAt: new Date().toISOString(),
    scope: 'business-data-and-skills',
    files: [
      {
        path: 'kernel.sqlite',
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
      },
    ],
  }

  writeFileSync(join(target, 'backup.json'), JSON.stringify(manifest))
  return manifest
}

const copyRows = (from: DatabaseSync, to: DatabaseSync, table: string) => {
  if (table === 'sqlite_sequence') return
  for (const row of from.prepare(`SELECT * FROM ${table}`).all()) {
    const columns = Object.keys(row)
    to.prepare(
      `INSERT INTO ${table}(${columns.join(',')}) VALUES(${columns.map(() => '?').join(',')})`,
    ).run(...Object.values(row))
  }
}
