import { listAgySessions } from './agy-history.js'
import { createReadStream } from 'node:fs'
import { readdir, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { CliAdapter, CliSessionSummary } from './types.js'
import { killCli, spawnCli } from './spawn-cli.js'

const SESSION_LIMIT = 8
const REQUEST_TIMEOUT_MS = 15_000

export interface ListNativeCliSessionsOptions {
  adapter: CliAdapter
  cwd: string
  limit?: number
  // Codex 默认只列出当前配置所用服务的会话；需要自行判断能否续接时列出全部
  allProviders?: boolean
}

interface JsonMessage {
  id?: unknown
  result?: unknown
  error?: unknown
}

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return typeof value === 'object' && value !== null
}

const shortText = (value: unknown, maxLength = 80): string | undefined => {
  if (typeof value !== 'string') return undefined
  const text = value.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  return text.length > maxLength ? `${text.slice(0, maxLength - 1)}…` : text
}

const userPrompt = (message: unknown): string | undefined => {
  if (!isRecord(message)) return undefined
  if (typeof message.content === 'string') return shortText(message.content)
  if (!Array.isArray(message.content)) return undefined

  const text = message.content
    .filter(isRecord)
    .filter((block) => block.type === 'text')
    .map((block) => (typeof block.text === 'string' ? block.text : ''))
    .join(' ')

  return shortText(text)
}

// Claude Code 按项目存放会话记录：目录名是 cwd 路径里所有非字母数字字符替换成 - 的结果，
// 如 /Users/x/Agent-Team → -Users-x-Agent-Team
const claudeProjectDirectory = (configDir: string, cwd: string): string => {
  const key = cwd.replace(/[^A-Za-z0-9]/g, '-')
  return join(configDir, 'projects', key)
}

interface SessionFile {
  filePath: string
  metadata: { size: number; mtime: Date }
}

// 长会话可达上百 MB：标识和首条消息在开头，标题在末尾，只读两端即可，被截断的行按无效 JSON 跳过
const SESSION_EDGE_BYTES = 1024 * 1024

const sessionLines = async function* (filePath: string, size: number) {
  const ranges =
    size <= SESSION_EDGE_BYTES * 2
      ? [{}]
      : [{ end: SESSION_EDGE_BYTES }, { start: size - SESSION_EDGE_BYTES }]

  for (const range of ranges)
    yield* createInterface({ input: createReadStream(filePath, range) })
}

const sessionFiles = async (
  directory: string,
  names: string[],
): Promise<SessionFile[]> => {
  const files = await Promise.all(
    names.map(async (name) => {
      const filePath = join(directory, name)
      return { filePath, metadata: await stat(filePath) }
    }),
  )

  return files.sort(
    (left, right) =>
      right.metadata.mtime.getTime() - left.metadata.mtime.getTime(),
  )
}

// 逐行扫一份会话 JSONL，提取会话 ID、标题（ai-title > last-prompt > 首条用户消息）和文件修改时间。
// 会话文件按项目目录存放但仍可能串目录，所以必须校验记录里的 cwd 与目标一致，串目录的直接丢弃。
const readClaudeSession = async (
  { filePath, metadata }: SessionFile,
  expectedCwd: string,
): Promise<CliSessionSummary | undefined> => {
  let sessionId: string | undefined
  let observedCwd: string | undefined
  let firstPrompt: string | undefined
  let lastPrompt: string | undefined
  let title: string | undefined

  for await (const line of sessionLines(filePath, metadata.size)) {
    let row: unknown
    try {
      row = JSON.parse(line)
    } catch {
      continue
    }
    if (!isRecord(row)) continue
    if (typeof row.sessionId === 'string') sessionId = row.sessionId
    if (typeof row.cwd === 'string') observedCwd = row.cwd
    if (row.type === 'ai-title') title = shortText(row.aiTitle) ?? title
    if (row.type === 'last-prompt') {
      lastPrompt = shortText(row.lastPrompt) ?? lastPrompt
    }
    if (row.type === 'user' && !firstPrompt) {
      firstPrompt = userPrompt(row.message)
    }
  }

  if (!sessionId || observedCwd !== expectedCwd) return undefined
  return {
    id: sessionId,
    title: title ?? lastPrompt ?? firstPrompt ?? '未命名会话',
    updatedAt: metadata.mtime.toISOString(),
  }
}

// 对于 Claude Code ，我们这里读取它按项目保存的本地 JSONL 文件拿到 session 列表
const listClaudeSessions = async (
  options: ListNativeCliSessionsOptions,
): Promise<CliSessionSummary[]> => {
  const configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude')
  const projectDir = claudeProjectDirectory(configDir, options.cwd)
  let names: string[]
  try {
    names = await readdir(projectDir)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }

  const files = await sessionFiles(
    projectDir,
    names.filter((name) => name.endsWith('.jsonl')),
  )

  // 从最近的开始读，够数即止，不必扫完整个项目的历史
  const sessions: CliSessionSummary[] = []
  for (const file of files) {
    if (sessions.length >= (options.limit ?? SESSION_LIMIT)) break
    const session = await readClaudeSession(file, options.cwd)
    if (session) sessions.push(session)
  }
  return sessions
}

const protocolError = (message: JsonMessage): string | undefined => {
  if (!isRecord(message.error)) return undefined
  return typeof message.error.message === 'string'
    ? message.error.message
    : 'Codex 会话列表读取失败'
}

// Codex启动 app-server，完成 initialize 后调用 thread/list，并把当前 cwd 作为精确过滤条件，把之前创建的会话找出来。
const listCodexSessions = (
  options: ListNativeCliSessionsOptions,
): Promise<CliSessionSummary[]> => {
  return new Promise((resolve, reject) => {
    const child = spawnCli(options.adapter.command, ['app-server', '--stdio'], {
      cwd: options.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const lines = createInterface({ input: child.stdout })
    let stderr = ''
    let settled = false

    const send = (message: Record<string, unknown>) => {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    }

    const cleanup = () => clearTimeout(timer)

    const fail = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      killCli(child)
      reject(error)
    }

    const succeed = (sessions: CliSessionSummary[]) => {
      if (settled) return
      settled = true
      cleanup()
      killCli(child)
      resolve(sessions)
    }

    const timer = setTimeout(
      () => fail(new Error('Codex 会话列表读取超时')),
      REQUEST_TIMEOUT_MS,
    )

    lines.on('line', (line) => {
      let message: JsonMessage
      try {
        message = JSON.parse(line) as JsonMessage
      } catch {
        return
      }
      const error = protocolError(message)
      if (error) {
        fail(new Error(error))
        return
      }
      if (message.id === 1) {
        send({ method: 'initialized', params: {} })
        send({
          id: 2,
          method: 'thread/list',
          params: {
            cwd: options.cwd,
            limit: options.limit ?? SESSION_LIMIT,
            ...(options.allProviders ? { modelProviders: [] } : {}),
            sortKey: 'updated_at',
            sortDirection: 'desc',
            sourceKinds: ['cli', 'vscode', 'exec', 'appServer'],
          },
        })
        return
      }
      if (message.id !== 2 || !isRecord(message.result)) return

      const data = Array.isArray(message.result.data)
        ? message.result.data.filter(isRecord)
        : []

      succeed(
        data.flatMap((thread): CliSessionSummary[] => {
          if (typeof thread.id !== 'string') return []

          const updatedAt =
            typeof thread.updatedAt === 'number'
              ? new Date(thread.updatedAt * 1000).toISOString()
              : new Date().toISOString()

          return [
            {
              id: thread.id,
              title:
                shortText(thread.name) ??
                shortText(thread.preview) ??
                '未命名会话',
              updatedAt,
              ...(typeof thread.modelProvider === 'string'
                ? { provider: thread.modelProvider }
                : {}),
            },
          ]
        }),
      )
    })
    child.stderr.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    child.once('error', (error) => fail(error))
    child.once('close', (code) => {
      if (settled) return
      fail(
        new Error(stderr.trim() || `Codex app-server 提前退出，状态码 ${code}`),
      )
    })

    send({
      id: 1,
      method: 'initialize',
      params: {
        clientInfo: {
          name: 'agent_team',
          title: 'Agent Team',
          version: '0.1.0',
        },
      },
    })
  })
}

export const listNativeCliSessions = (
  options: ListNativeCliSessionsOptions,
): Promise<CliSessionSummary[]> => {
  if (options.adapter.id === 'agy') return listAgySessions(options)
  return options.adapter.id === 'claude'
    ? listClaudeSessions(options)
    : listCodexSessions(options)
}
