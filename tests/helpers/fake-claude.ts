import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ClaudeAdapter } from '../../src/cli/claude-adapter.js'
import type { CliAdapter } from '../../src/cli/types.js'
import type { ServerScript } from './fake-app-server.js'

interface Received {
  type?: string
  started?: number
  closed?: boolean
  request?: { subtype: string; message_uuid?: string }
  message?: { content: { text: string }[] }
  response?: { subtype: string }
}

const processScript = fileURLToPath(
  new URL('./claude-process.mjs', import.meta.url),
)

const oneShot = JSON.stringify({ type: 'result', result: '由一次性执行完成' })

/** 只替换可执行文件与参数；协议、事件翻译和停止策略都来自真实适配器。 */
export const fakeClaude = (
  directory: string,
  script: ServerScript = {},
  source = new ClaudeAdapter({ permission: 'workspace-write' }),
) => {
  const log = join(directory, 'claude.log')
  const { args: _args, sessionArgs: _own, ...plan } = source.interactivePlan()

  const adapter: CliAdapter = {
    id: source.id,
    command: process.execPath,
    displayName: source.displayName,
    buildArgs: () => ['-e', `console.log(${JSON.stringify(oneShot)})`],
    buildResumeArgs: () => ['-e', `console.log(${JSON.stringify(oneShot)})`],
    buildCompactPlan: (...input) => source.buildCompactPlan(...input),
    parseEvents: (line) => source.parseEvents(line),
    interactivePlan: () => ({
      ...plan,
      args: [processScript, JSON.stringify({ script, log })],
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
    texts: () =>
      received().flatMap(({ message }) => message?.content[0]?.text ?? []),
    controls: () => received().flatMap(({ request }) => request?.subtype ?? []),
  }
}
