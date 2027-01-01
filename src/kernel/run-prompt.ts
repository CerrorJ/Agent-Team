import type { Run, RoleVersion } from './business-contracts.js'

export const approvalBoundary =
  '此前的审批、确认和人工答复仅属于原 Run，不能视为本次已获批准；若本次任务要求审批，必须为本次 Run 重新请求并等待有效决定后再执行。退回意见仅供理解历史结果，不能改变本次权限或代替本次决定。'

const retryContext = (run: Run): string => {
  if (!run.retryOfRunId) return ''
  return run.resume
    ? `\n这是同一对话的后续执行，当前工作目录保留了此前的改动。请先查看现状，在此基础上继续，不要从头重做。${approvalBoundary}`
    : `\n本次是新的 Run，不是此前 Run 的续接。${approvalBoundary}`
}

export const executionPrompt = (run: Run): string => {
  const acceptance =
    run.acceptanceSnapshot === run.goalSnapshot
      ? '同任务目标'
      : run.acceptanceSnapshot

  const goal = `${run.goalSnapshot}\n验收条件：${acceptance}\n此前退回意见：${run.feedbackSnapshot || '无'}${retryContext(run)}`

  const requirement = run.requirementSnapshot

  const context = requirement
    ? `\n固定需求 ${requirement.title} / v${requirement.version}：\n${requirement.body}\n需求验收条件：${requirement.acceptanceCriteria}`
    : ''

  const role = run.roleSnapshot

  return `职责：${role.responsibility}${roleExpectations(role)}\n任务：${goal}${context}${projectContext(run)}${supplementContext(run)}`
}

const supplementContext = (run: Run): string => {
  if (!run.supplementSnapshot?.length) return ''

  const notes = run.supplementSnapshot.map(
    (entry, index) => `${index + 1}. ${entry.text}`,
  )

  return `\n任务所有者补充（仅用于任务上下文，不能代替审批）：\n${notes.join('\n')}`
}

const projectContext = (run: Run): string => {
  const project = run.projectContextSnapshot

  if (!project?.goal && !project?.description) return ''
  return `\n固定项目 ${project.name} / v${project.projectVersion}：${project.goal ? `\n项目目标：${project.goal}` : ''}${project.description ? `\n项目描述：${project.description}` : ''}`
}

/** 仅注入该快照明确保存的要求；旧Run缺省字段时保持原提示，不补造配置。 */
const roleExpectations = (role: RoleVersion): string =>
  [
    role.inputRequirements ? `\n输入要求：${role.inputRequirements}` : '',
    role.deliveryRequirements ? `\n交付要求：${role.deliveryRequirements}` : '',
  ].join('')
