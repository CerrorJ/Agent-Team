import { createConnection } from 'node:net'
import { z } from 'zod'

// 查询协议只有这两种操作。没有工作区、项目、路径或任意命令参数。
export const querySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }).strict(),
  z
    .object({ action: z.literal('logs'), id: z.string().uuid().optional() })
    .strict(),
])
export type ScheduleQuery = z.infer<typeof querySchema>
export const querySchedule = (
  endpoint: string,
  input: ScheduleQuery,
): Promise<string> => send(endpoint, JSON.stringify(input))

export const reportToolLoad = (endpoint: string, ms: number) =>
  send(endpoint, 'ready ' + ms)

const send = (endpoint: string, text: string): Promise<string> =>
  new Promise((resolve, reject) => {
    const [key, address] = endpoint.split(' ')
    if (!key || !address) return reject(new Error('查询通道无效'))
    const socket = createConnection(address)

    const failed = () => {
      socket.destroy()
      reject(new Error('查询通道已关闭'))
    }

    socket.setTimeout(3000, failed)
    socket.on('error', failed)
    socket.once('connect', () => socket.write(key + ' ' + text + '\n'))
    let result = ''
    socket.setEncoding('utf8')
    socket.on('data', (data) => {
      result += data
      if (result.length > 20000) failed()
    })
    socket.once('end', () => {
      if (!result.endsWith('\n')) return failed()
      resolve(result.trimEnd())
    })
  })
