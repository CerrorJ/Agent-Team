import {
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from 'node:fs'
import { isAbsolute, join, relative, resolve } from 'node:path'
import { RequestProblem } from '../domain/run-tools.js'
import type { SpecPayload, SpecRequest } from '../domain/spec-request.js'

type SpecDocuments = Pick<SpecPayload, 'spec' | 'tickets'>

/** 请求与原文一起固定保存并在界面完整展示，过大的方案需要拆分。 */
const contentLimit = 200_000
const ticketLimit = 50

/**
 * 展示确认前核对落盘产物并读取原文，规则与 Agent-Team 一致：Spec 是文件，
 * Tickets 是目录且至少含一个独立的 .md。读取按真实路径限制在工作目录内。
 */
export const readSpecDocuments = (
  workDirectory: string,
  request: SpecRequest,
): SpecDocuments => {
  const root = realpathSync.native(workDirectory)
  const problems: string[] = []

  const read = <T>(label: string, load: () => T): T | undefined => {
    try {
      return load()
    } catch (error) {
      problems.push(
        `- ${label}（${error instanceof RequestProblem ? error.message : '不存在或无法读取'}）`,
      )
      return undefined
    }
  }

  const spec = read(`Spec：${request.specPath}`, () =>
    readDocument(root, request.specPath),
  )

  const tickets = read(`Tickets：${request.ticketsPath}`, () =>
    readTickets(root, request.ticketsPath),
  )

  if (!spec || !tickets)
    throw new RequestProblem(
      ['产品方案尚未完整写入工作目录，不能提交。', ...problems].join('\n'),
    )

  const size = [spec, ...tickets].reduce(
    (total, item) => total + item.content.length,
    0,
  )

  if (size > contentLimit)
    throw new RequestProblem(
      `方案共 ${size} 字，超过 ${contentLimit} 字上限，请精简或拆成多份方案。`,
    )
  return { spec, tickets }
}

const readTickets = (root: string, path: string) => {
  const directory = insideRoot(root, path)
  if (!statSync(directory).isDirectory())
    throw new RequestProblem(
      '必须是目录，请把实现任务拆成独立的 .md 文件放进去',
    )

  const names = readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))

  if (!names.length)
    throw new RequestProblem('目录内至少需要一个独立任务的 .md 文件')
  if (names.length > ticketLimit)
    throw new RequestProblem(`实现任务不能超过 ${ticketLimit} 个`)
  return names.map((name) =>
    readDocument(root, `${path.replace(/[\\/]+$/, '')}/${name}`),
  )
}

const readDocument = (root: string, path: string) => {
  const file = insideRoot(root, path)
  const info = statSync(file)
  if (!info.isFile()) throw new RequestProblem('必须是文件')
  // UTF-8 中一个字符最多 4 字节，先按大小拦下，不把超大文件读进内存。
  if (info.size > contentLimit * 4) throw new RequestProblem('文件过大')
  const content = readFileSync(file, 'utf8')
  if (!content.trim()) throw new RequestProblem('文件是空的')
  return { path: path.replaceAll('\\', '/'), content }
}

/** 相对路径已由契约限制；这里再排除经链接指向工作目录之外的情况。 */
const insideRoot = (root: string, path: string): string => {
  const target = resolve(root, path)
  if (lstatSync(target).isSymbolicLink()) throw new RequestProblem('不能是链接')
  const inside = relative(root, realpathSync.native(target))
  if (!inside || inside.startsWith('..') || isAbsolute(inside))
    throw new RequestProblem('必须位于当前工作目录内')
  return join(root, inside)
}
