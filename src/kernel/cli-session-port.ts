import {
  compactCliSession,
  type CompactCliSessionOptions,
  type CompactCliSessionResult,
} from '../cli/native-compact.js'
import {
  listNativeCliSessions,
  type ListNativeCliSessionsOptions,
} from '../cli/native-sessions.js'
import type { CliSessionSummary } from '../cli/types.js'

/** CLI 自身的会话能力；测试用替身覆盖，桌面始终使用真实 CLI。 */
export interface CliSessionPort {
  compact(options: CompactCliSessionOptions): Promise<CompactCliSessionResult>
  list(options: ListNativeCliSessionsOptions): Promise<CliSessionSummary[]>
}

export const nativeCliSessions: CliSessionPort = {
  compact: compactCliSession,
  list: listNativeCliSessions,
}
