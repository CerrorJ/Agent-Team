import {
  createCliExecution,
  type InteractiveCli,
} from '../cli/interactive-execution.js'
import type { CliExecutionPort } from './run-execution.js'

export interface ExecutionOptions {
  /** 宿主可替换整个执行端口；桌面生产路径使用默认实现。 */
  execute?: CliExecutionPort
  /** 可写角色改用双向执行的 CLI；缺省全部使用一次性执行。 */
  interactiveClis?: readonly InteractiveCli[]
}

/** 宿主没有替换执行端口时，按开关选择执行方式。 */
export const executionPort = (options: ExecutionOptions): CliExecutionPort =>
  options.execute ?? createCliExecution(options.interactiveClis)
