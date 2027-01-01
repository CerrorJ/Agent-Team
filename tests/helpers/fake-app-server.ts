import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { CodexAdapter } from '../../src/cli/codex-adapter.js'
import type { CliAdapter } from '../../src/cli/types.js'
import { fakeCodex, message, thread, type Step } from './fake-codex.js'

/** 剧本中的一步；含义见 app-server-process.mjs。 */
export type ServerStep = Record<string, unknown>

/** 以收到的方法名为键；end 表示输入已关闭。未列出的方法按正常流程应答。 */
export type ServerScript = Readonly<Record<string, readonly ServerStep[]>>

export interface Received {
  id?: number
  method?: string
  params?: Record<string, unknown>
  result?: unknown
  error?: unknown
  started?: number
  background?: number
  cwd?: string
}

const serverScript = fileURLToPath(
  new URL('./app-server-process.mjs', import.meta.url),
)

/** 后备使用的 exec 默认给出一条可辨认的回答。 */
const execAnswer: Step[] = [
  { emit: thread },
  { emit: message('由 exec 完成') },
  { exit: 0 },
]

/** 只替换可执行文件与参数；协议、事件翻译和停止策略都来自真实适配器。 */
export const fakeAppServer = (
  directory: string,
  script: ServerScript = {},
  exec: Step[] = execAnswer,
  source = new CodexAdapter({ permission: 'workspace-write' }),
) => {
  const log = join(directory, 'app-server.log')
  const execUsed = join(directory, 'exec-used')
  const base = fakeCodex([{ touch: execUsed }, ...exec], source)
  const resumed: string[] = []

  const adapter: CliAdapter = {
    ...base,
    buildResumeArgs: (...input) => {
      resumed.push(input[1])
      return base.buildResumeArgs(...input)
    },
    interactivePlan: () => ({
      ...source.interactivePlan()!,
      args: [serverScript, JSON.stringify({ script, log })],
    }),
  }

  const received = (): Received[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .map((line) => JSON.parse(line) as Received)
      : []

  return {
    adapter,
    received,
    /** exec 收到的会话标识。 */
    resumed,
    calls: (method: string) =>
      received().filter((entry) => entry.method === method),
    starts: () => received().filter((entry) => entry.started !== undefined),
    execUsed: () => existsSync(execUsed),
  }
}

/** 正常完成一轮的常用剧本。 */
export const answering = (text: string): ServerScript => ({
  'turn/start': [
    { started: true },
    { answer: ['reply', text] },
    { end: 'completed' },
  ],
})
