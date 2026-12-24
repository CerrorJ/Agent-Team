import type { Task, Run } from './business-contracts.js'
import {
  canStopFromCard,
  runFailure,
  runStatusTemplate,
  runUsageLine,
  statusLabel,
} from './feishu-card-status.js'
import type { HumanRequest } from './human-contracts.js'

const text = (content: string) => ({
  tag: 'plain_text',
  content: content.slice(0, 4000),
})

const paragraph = (content: string) => ({ tag: 'div', text: text(content) })

/** 卡片是共享快照的投影；回调只能引用确切请求版本，不携带任意业务命令。 */
export const taskStatusCard = (input: {
  task: Task
  run?: Run
  request?: HumanRequest
  projectName?: string
  delivery?: string
  bindingVersion: number
  bindingId?: string
}) => {
  const { run, bindingId } = input
  const title = [input.projectName, input.task.title].filter(Boolean)
  const usage = runUsageLine(run)
  return {
    schema: '2.0',
    config: { update_multi: true },
    header: {
      title: text(title.join(' · ')),
      template: runStatusTemplate(run),
    },
    body: {
      elements: [
        paragraph(statusLine(input.task, run)),
        ...(runFailure(run) ? [paragraph(runFailure(run))] : []),
        ...(input.delivery ? answerElements(input.delivery) : []),
        // 已有结论的请求不再占用版面，交付正文优先。
        ...(input.delivery && input.request?.status !== 'pending'
          ? []
          : requestElements(input.request, input.bindingVersion, bindingId)),
        ...(usage ? [paragraph(usage)] : []),
        ...(bindingId && canStopFromCard(run)
          ? [stopButton(run.id, bindingId)]
          : []),
        paragraph(
          '回复这个话题可以继续对话；完整过程和代码改动请在拾线桌面查看。',
        ),
      ],
    },
  }
}

const statusLine = (task: Task, run: Run | undefined): string =>
  [
    statusLabel(task, run),
    ...(run ? [run.roleSnapshot.name, `第 ${String(run.attempt)} 次执行`] : []),
  ].join(' · ')

const answerLimit = 6000

/** 飞书卡片有大小上限；回答里的 @ 标签按原文显示，不能借此提醒群成员。 */
const answerElements = (answer: string): unknown[] => [
  {
    tag: 'markdown',
    content: answer.slice(0, answerLimit).replace(/<(?=\/?at\b)/gi, '&#60;'),
  },
  ...(answer.length > answerLimit
    ? [paragraph('回答较长，其余内容请在拾线桌面查看。')]
    : []),
]

const stopButton = (runId: string, bindingId: string) => ({
  tag: 'button',
  type: 'danger',
  text: text('停止任务'),
  behaviors: [
    { type: 'callback', value: { action: 'stop', runId, bindingId } },
  ],
})

const requestElements = (
  request: HumanRequest | undefined,
  bindingVersion: number,
  bindingId?: string,
): unknown[] => {
  if (!request) return []

  const summary = payloadSummary(request.payload)

  const content: unknown[] = [
    paragraph(
      `${summary.slice(0, 3500)}\n请求状态：${request.status}\n有效期：${request.expiresAt}`,
    ),
  ]

  if (request.status !== 'pending') return content
  if (request.payload.kind === 'operation')
    content.push(
      paragraph('批准只对本次操作有效；拒绝后会停下这项操作并汇报进展。'),
    )
  // 卡片尺寸有限，不能在截断操作范围或方案后仍提供批准按钮。
  if (summary.length > 3500)
    return [
      ...content,
      paragraph('原文较长，卡片仅展示摘要；请在拾线桌面完整查看并处理本请求。'),
    ]
  content.push(answerForm(request, bindingVersion, bindingId), {
    tag: 'form',
    name: 'reject_request',
    elements: [
      inputField(
        'reason',
        request.payload.kind === 'spec'
          ? '修改意见（必填）'
          : '拒绝原因（必填）',
      ),
      button(request, bindingVersion, 'rejected', bindingId),
    ],
  })
  return content
}

const payloadSummary = (payload: HumanRequest['payload']): string => {
  switch (payload.kind) {
    case 'clarification':
      return `${payload.request.title}\n${payload.request.intro}`
    case 'plan':
      return `${payload.title}\n${payload.summary}`
    case 'spec':
      return specSummary(payload)
    case 'operation':
      return `${payload.request.operation}\n${payload.request.detail}\n影响：${payload.request.impact}\n回滚：${payload.request.rollback}`
  }
}

/** 飞书里看不到本机文件，原文随卡片一起给出；放不下时按超长内容处理，只能到桌面确认。 */
const specSummary = (
  payload: Extract<HumanRequest['payload'], { kind: 'spec' }>,
): string =>
  [
    `产品方案：${payload.title}`,
    payload.summary,
    ...[payload.spec, ...payload.tickets].map(
      (document) => `【${document.path}】\n${document.content}`,
    ),
  ].join('\n\n')

const answerForm = (
  request: HumanRequest,
  bindingVersion: number,
  bindingId?: string,
) => ({
  tag: 'form',
  name: 'resolve_request',
  elements:
    request.payload.kind === 'clarification'
      ? [
          ...request.payload.request.questions.flatMap((question) => [
            paragraph(
              `${question.prompt}\n${question.options.map((option) => `${option.id}：${option.label}`).join('\n')}`,
            ),
            inputField(`answer_${question.id}`, '填写自己的答案或选项文字'),
          ]),
          button(request, bindingVersion, 'answered', bindingId),
        ]
      : [button(request, bindingVersion, 'approved', bindingId)],
})

const inputField = (name: string, label: string) => ({
  tag: 'input',
  name,
  required: true,
  input_type: 'multiline_text',
  max_length: 1000,
  placeholder: text(label),
  label: text(label),
})

const button = (
  request: HumanRequest,
  bindingVersion: number,
  decision: 'approved' | 'rejected' | 'answered',
  bindingId?: string,
) => ({
  tag: 'button',
  name: `decision_${decision}`,
  form_action_type: 'submit',
  type: 'default',
  text: text(buttonLabel(request, decision)),
  behaviors: [
    {
      type: 'callback',
      value: {
        bindingVersion,
        ...(bindingId ? { bindingId } : {}),
        requestId: request.id,
        expectedVersion: request.version,
        expectedDigest: request.digest,
        decision,
      },
    },
  ],
})

const buttonLabel = (
  request: HumanRequest,
  decision: 'approved' | 'rejected' | 'answered',
): string => {
  const spec = request.payload.kind === 'spec'
  if (decision === 'answered') return '提交回答并继续'
  if (decision === 'rejected') return spec ? '要求修改' : '拒绝'
  return spec ? '确认方案' : '确认本次请求'
}
