import type { CliEvent } from './types.js'

/**
 * 双向执行的共用接口。三家 CLI 的协议不同（Codex app-server、Claude stream-json、
 * Google ACP），差别都收在 InteractiveConnection 里；进程、停止、超时和结果归并由
 * interactive-runner 统一负责，输出仍是 CliEvent。
 */

export interface CliMessage {
  /** 由调用方生成，用于核对 CLI 的回显；重复提交由调用方拦截。 */
  id: string
  text: string
}

/**
 * - delivered：CLI 已把消息写入会话；
 * - rejected：可以确定没有写入，可留给下次执行；
 * - unknown：连接在得到结论前断开，可能已写入也可能没有。
 */
export type SendOutcome = 'delivered' | 'rejected' | 'unknown'

export interface InputImage {
  path: string
  mimeType: string
  bytes: Buffer
}
export interface OpenRequest {
  images?: readonly InputImage[] | undefined
  prompt: string
  cwd: string
  /** 缺省为新会话。 */
  sessionId?: string
  model?: string
  reasoningEffort?: string
}

/** 首条消息肯定没有交给模型，改用其他方式执行不会重复。其余失败一律不得改道。 */
export class WorkNotStartedError extends Error {
  /** 改道时应续接的会话，由执行器补上。 */
  sessionId: string | undefined

  constructor(readonly reason: string) {
    super(reason)
    this.name = 'WorkNotStartedError'
  }
}

export interface InteractiveConnection {
  /** 启动或续接会话并送入首条消息；返回即表示模型已开始工作。 */
  open(request: OpenRequest): Promise<void>
  /** 向正在进行的工作追加一条消息；连接须按调用顺序送入，尚未写出就断开时返回 rejected。 */
  send(message: CliMessage): Promise<SendOutcome>
  /** 请求中断；true 只表示 CLI 报告工作已停下，不能代替进程结束的证据。 */
  interrupt(): Promise<boolean>
  /** 收到一行输出。 */
  receive(line: string): void
  /** 连接已不可用：未决的请求和消息立即得出结论。 */
  close(): void
}

export type NativePurpose = 'host-query' | 'host-request'
export interface NativeOperation {
  tool: string
  detail: string
  purpose?: NativePurpose
}
export type NativePrompt = (
  operation: NativeOperation,
  signal: AbortSignal,
) => Promise<boolean>
export type Observation =
  | { kind: 'threadEffort'; effort: string }
  | { kind: 'handshake' }
  | { kind: 'plan'; items: string[] }
  | { kind: 'diff'; text: string }
  | { kind: 'worker'; id: string; state: 'running' | 'ended' }
export interface ConnectionHost {
  observe?: ((event: Observation) => void) | undefined
  askQuestions?: import('./native-questions.js').AskQuestions | undefined
  approve?: NativePrompt | undefined
  signal?: AbortSignal
  write(line: string): void
  emit(event: CliEvent): void
  /**
   * 本段工作全部完成，可以关闭输入。由连接判断，不等同于出现一个 result：
   * 中途插话后，有的 CLI 会先后给出多个结果。
   * stop：CLI 手里还有没读到的消息，但不能再继续，直接终止而不等它自行退出。
   */
  finished(how?: 'exit' | 'stop'): void
  /** 不再送入消息，但后台任务还没结束：只关闭输入，由 CLI 自行收尾后退出。 */
  drain(): void
}

export interface InteractivePlan {
  args: string[]
  /** 会话与模型只能在启动时指定的 CLI 用它补充参数。 */
  sessionArgs?: (request: OpenRequest) => string[]
  connect(
    host: ConnectionHost,
    env?: Record<string, string>,
  ): InteractiveConnection
}

export type LiveSession = Pick<InteractiveConnection, 'send'>

/** waiting：暂时没有进行中的工作（重试间隔、正在收尾）；unsupported：本段不接收中途消息。 */
export type LiveInputState = LiveSession | 'waiting' | 'unsupported'
