import type { Task, Run } from './business-contracts.js'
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
}) => ({
  schema: '2.0',
  config: { update_multi: true },
  header: {
    title: text(`${input.projectName ?? '拾线'} · ${input.task.title}`),
    template: 'blue',
  },
  body: {
    elements: [
      paragraph(
        `任务状态：${input.task.status}\n执行状态：${input.run?.status ?? '未执行'}\n任务 ID：${input.task.id}`,
      ),
      ...(input.projectName && input.run
        ? [
            paragraph(
              `执行者：${input.run.roleSnapshot.name} · 第 ${input.run.attempt} 次执行`,
            ),
          ]
        : []),
      ...(input.delivery
        ? [paragraph(`交付摘要：${input.delivery.slice(0, 500)}`)]
        : []),
      ...requestElements(input.request, input.bindingVersion, input.bindingId),
      paragraph('执行成功与验收分开。完整日志、交付与验收请在拾线桌面查看。'),
    ],
  },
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
      paragraph('确认只针对本次操作请求，原有工具权限保持，不放行其他操作。'),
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
  if (decision === 'rejected') return spec ? '要求修改' : '拒绝并结束'
  return spec ? '确认方案' : '确认本次请求'
}
