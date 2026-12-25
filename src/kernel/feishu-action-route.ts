import { ProjectFeishuStore } from './project-feishu-store.js'
import { z } from 'zod'
import type { WorkspaceStore } from './workspace-store.js'
import type { FeishuBinding } from './feishu-contracts.js'
import { HumanStore } from './human-store.js'
import { runSchema, type Run } from './business-contracts.js'

/** 请求先找到所属Run，再取不可变路由；回调自报应用身份不能决定业务归属。 */
export const roleActionBinding = (input: {
  store: WorkspaceStore
  appId: string
  raw: unknown
}): FeishuBinding => {
  const parsed = z
    .object({
      action: z.object({ value: z.object({ requestId: z.string().uuid() }) }),
    })
    .parse(input.raw)

  const binding = requestBinding(input.store, parsed.action.value.requestId)
  if (!binding || binding.appId.toLowerCase() !== input.appId.toLowerCase())
    throw new Error('FEISHU_IDENTITY_MISMATCH')
  return binding
}

export const assertFeishuActionRoute = (input: {
  store: WorkspaceStore
  binding: FeishuBinding
  requestId: string
  bindingId: string | undefined
  messageId: string | undefined
}): void => {
  const route = requestBinding(input.store, input.requestId)
  const request = new HumanStore(input.store).get(input.requestId)
  const project = new ProjectFeishuStore(input.store).route(request.projectId)
  if (project) {
    const card = input.store.database
      .prepare(
        `SELECT 1 FROM project_cards WHERE scope=? AND version=? AND
      run_id=? AND task_id=? AND message_id=?`,
      )
      .get(
        project.scope,
        project.version,
        request.runId,
        request.taskId,
        input.messageId ?? '',
      )

    if (!card || project.chatId !== input.binding.chatId)
      throw new Error('FEISHU_IDENTITY_MISMATCH')
  }
  if (route === undefined && input.bindingId === undefined) return
  if (!route || route.id !== input.binding.id || input.bindingId !== route.id)
    throw new Error('FEISHU_IDENTITY_MISMATCH')
}

const requestBinding = (store: WorkspaceStore, requestId: string) => {
  const request = new HumanStore(store).get(requestId)
  return runBinding(store, store.get('runs', request.runId, runSchema))
}

/** 关联过话题群的项目只认该群，其余执行按角色当时的私聊绑定。 */
export const runBinding = (
  store: WorkspaceStore,
  run: Run,
): FeishuBinding | null | undefined => {
  const channel = new ProjectFeishuStore(store)
  if (channel.version(run.projectId) > 0) {
    const route = channel.route(run.projectId)
    if (!route) throw new Error('FEISHU_IDENTITY_MISMATCH')
    return channel.binding(route)
  }
  return run.roleSnapshot.feishuBinding
}
