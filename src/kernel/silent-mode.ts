import type { KernelRequest } from './protocol.js'

const readOnlyMethods = new Set<KernelRequest['method']>([
  'kernel.handshake',
  'kernel.health',
  'kernel.diagnostics',
  'kernel.events',
  'kernel.activate',
  'kernel.shutdown',
  'workspace.snapshot',
  'workspace.delivery',
  'workspace.run',
  'workspace.runPreview',
  'workspace.activity',
  'workspace.taskTimeline',
  'workspace.backup.inspect',
])

/**
 * 静默内核只供宿主核验候选数据；激活失败时候选会被放弃，因此不受理任何写入或外联。
 * 使用允许名单，新增请求默认拒绝。
 */
export const allowedWhileSilent = (request: KernelRequest): boolean =>
  readOnlyMethods.has(request.method) ||
  (request.method === 'feishu.restore' && request.input.action === 'status')
