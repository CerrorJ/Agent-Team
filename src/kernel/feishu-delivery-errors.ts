import axios from 'axios'
import { z } from 'zod'

/**
 * connection：请求未得到消息接口的明确答复，或应用级凭据/频控问题，不归咎于某条消息；
 * transient：消息接口答复了未知或可恢复的失败；
 * rejected：平台明确拒绝当前投递，状态变化或重新连接后才值得再试；
 * gone：目标消息已不可更新，同一连接内不再尝试。
 */
export type FeishuFailureKind = 'connection' | 'transient' | 'rejected' | 'gone'

/** 只携带分类，不保留 SDK 原始异常：其中可能含请求头或 secret。 */
export class FeishuTransportError extends Error {
  constructor(readonly kind: FeishuFailureKind) {
    super('FEISHU_NETWORK_FAILED')
  }
}

// 错误码取自飞书开放平台「发送消息」「更新已发送的消息卡片」两页的错误码表。
// 未列出的一律只退避，不推断为永久失败。
const goneCodes = new Set([
  230011, // 消息已撤回
  230031, // 超过发送后 14 天的可更新期限
  230110, // 消息已删除
  232009, // 会话已解散
])

const rejectedCodes = new Set([
  230001, // 参数无效
  230002, // 机器人不在群中
  230006, // 未启用机器人能力
  230013, // 用户不在机器人可用范围
  230018, // 群设置禁止该操作
  230022, // 含敏感内容
  230025, // 内容超长
  230027, // 缺少权限
  230028, // 未通过数据防泄漏审核
  230029, // 用户已离职
  230034, // 接收者无效
  230035, // 无发送权限
  230038, // 禁止跨租户私聊
  230053, // 用户已停用机器人消息
  230054, // 会话不支持该消息类型
  230075, // 不支持加密会话
  230099, // 卡片内容创建失败
])

// 通用错误码：频控，以及缺少、失效的访问令牌。
const connectionCodes = new Set([99991400, 99991661, 99991663, 99991665])
const codeSchema = z.object({ code: z.number() })

export const failureKindOfCode = (code: number): FeishuFailureKind => {
  if (goneCodes.has(code)) return 'gone'
  if (rejectedCodes.has(code)) return 'rejected'
  return connectionCodes.has(code) ? 'connection' : 'transient'
}

/** 平台业务失败以 HTTP 400 返回，axios 会抛错；取令牌失败则由 SDK 抛普通 Error。 */
export const toTransportError = (error: unknown): FeishuTransportError => {
  if (error instanceof FeishuTransportError) return error
  if (!axios.isAxiosError(error) || !error.response)
    return new FeishuTransportError('connection')
  // 令牌接口与消息接口共用客户端，前者的答复不能算到消息头上。
  const fromMessageApi = error.config?.url?.includes('/im/v1/messages')
  return new FeishuTransportError(
    fromMessageApi ? failureKindOfResponse(error.response) : 'connection',
  )
}

const failureKindOfResponse = (response: {
  status: number
  data: unknown
}): FeishuFailureKind => {
  const parsed = codeSchema.safeParse(response.data)
  if (parsed.success) return failureKindOfCode(parsed.data.code)
  const { status } = response
  return status === 401 || status === 429 || status >= 500
    ? 'connection'
    : 'transient'
}
