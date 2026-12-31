import { projectFiles, pullStatus } from './developer-context.js'
import { mergePreview } from './merge-preview.js'
import { deliverySchema, runSchema } from './business-contracts.js'
import type { KernelRequest } from './protocol.js'
import type { WorkspaceService } from './workspace-service.js'
import { inspectWorkspaceStorage } from './workspace-storage.js'
import type { WorkspaceStore } from './workspace-store.js'

/** 按编号读取单个对象，以及内核自有目录的查询；未识别的请求一律拒绝。 */
export const readWorkspaceObject = (
  store: WorkspaceStore,
  service: WorkspaceService,
  request: KernelRequest,
): unknown => {
  switch (request.method) {
    case 'workspace.delivery':
      return store.get('deliveries', request.id, deliverySchema)
    case 'workspace.run':
      return store.get('runs', request.id, runSchema)
    case 'workspace.activity':
      store.get('runs', request.id, runSchema)
      return store.activity(request.id)
    case 'workspace.projectFiles':
      return projectFiles(store, request.id)
    case 'workspace.pullStatus':
      return pullStatus(store, request.id)
    case 'workspace.mergePreview':
      return mergePreview(store, request.id)
    case 'workspace.storage':
      return inspectWorkspaceStorage(store)
    case 'workspace.attachment.add':
      return service.addAttachment(request.input)
    default:
      throw new Error('VALIDATION_FAILED')
  }
}
