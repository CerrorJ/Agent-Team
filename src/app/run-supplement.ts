// 任务执行中收到的话题消息：送给正在工作的模型，并用一张小卡片告诉用户有没有送到。
import type { SendOutcome } from '../cli/interactive.js'
import type { ActiveRun } from '../core/task-abort.js'
import { buildSessionNoticeCard, type CardJson } from '../im/card.js'
import type { Bot, IncomingMessage } from '../im/lark.js'

const notices = {
  waiting: {
    template: 'blue',
    detail: '已收到，正在转给执行中的任务。',
  },
  delivered: {
    template: 'green',
    detail: '已送达，任务会按这条补充继续。',
  },
  rejected: {
    template: 'grey',
    detail: '没有送达，任务没有看到这条消息。请等任务结束后重新发送。',
  },
  unknown: {
    template: 'grey',
    detail:
      '任务在转达途中结束，无法确认是否送达。请先看任务结果，再决定要不要重新发送。',
  },
} as const satisfies Record<
  SendOutcome | 'waiting',
  { template: 'blue' | 'green' | 'grey'; detail: string }
>

const noticeCard = (state: keyof typeof notices): CardJson =>
  buildSessionNoticeCard({ title: '执行中补充', ...notices[state] })

const MAX_REMEMBERED_MESSAGES = 1_000

/** 飞书可能重推同一条消息；补充不能送入两次，任务结束后也不能被当成新任务。 */
export class SupplementHistory {
  private readonly keys = new Set<string>()

  /** 同一条消息会分别推给被 @ 的每个 bot，因此按 bot 区分。 */
  has(botId: string, messageId: string): boolean {
    return this.keys.has(`${botId}:${messageId}`)
  }

  add(botId: string, messageId: string): void {
    this.keys.add(`${botId}:${messageId}`)
    if (this.keys.size <= MAX_REMEMBERED_MESSAGES) return
    const oldest = this.keys.values().next().value
    if (oldest) this.keys.delete(oldest)
  }
}

export interface SupplementRequest {
  run: ActiveRun | undefined
  botId: string
  bot: Pick<Bot, 'reply' | 'replyCard' | 'updateCard'>
  msg: Pick<
    IncomingMessage,
    'messageId' | 'senderType' | 'senderOpenId' | 'senderUnionId'
  >
  /** 已还原 @ 的正文；图片和文件消息为空。 */
  text: string
  replyInThread: boolean
  history: SupplementHistory
}

/** unionId 优先：同一个人在不同飞书应用下 openId 不同。 */
const isOwner = (run: ActiveRun, msg: SupplementRequest['msg']): boolean =>
  run.ownerUnionId && msg.senderUnionId
    ? run.ownerUnionId === msg.senderUnionId
    : run.ownerOpenId === msg.senderOpenId

const supplementText = (text: string): string =>
  `任务发起人在执行中补充（不能代替审批）：\n${text}`

/**
 * 返回 false 表示这次执行不接收补充，由调用方按原来的方式提示。
 * 模型要等手头的命令结束才会读到补充，可能很久，因此不等结论就返回，避免飞书重推。
 */
export const supplementActiveRun = async (
  request: SupplementRequest,
): Promise<boolean> => {
  const { run, botId, bot, msg, text, replyInThread, history } = request
  // 其他 bot 的派活需要单独的结果回传，不能并入正在执行的任务。
  if (!run?.liveInput?.accepting || msg.senderType !== 'user') return false

  history.add(botId, msg.messageId)

  const refusal = !isOwner(run, msg)
    ? '只有任务发起人可以在执行中补充，请等任务结束后再发。'
    : !text
      ? '执行中只能补充文字，图片和文件请等任务结束后再发。'
      : undefined

  if (refusal) {
    await bot.reply(msg.messageId, refusal, replyInThread)
    return true
  }

  void report(
    request,
    run.liveInput.submit({ id: msg.messageId, text: supplementText(text) }),
  )
  return true
}

/** 回执发不出去不影响送入；更新失败时改发文字，不能让用户误以为已经送到。 */
const report = async (
  { bot, msg, replyInThread }: SupplementRequest,
  outcome: Promise<SendOutcome>,
): Promise<void> => {
  const cardId = await bot
    .replyCard(msg.messageId, noticeCard('waiting'), replyInThread)
    .catch(() => undefined)

  const state = await outcome
  console.log(`[补充] message=${msg.messageId} ${state}`)
  try {
    if (!cardId) throw new Error('没有可以更新的回执卡片')
    await bot.updateCard(cardId, noticeCard(state))
  } catch {
    await bot
      .reply(msg.messageId, notices[state].detail, replyInThread)
      .catch((error: Error) =>
        console.error('[补充] 回执发送失败:', error.message),
      )
  }
}
