import { scanLocalSkills } from './local-skills.js'
import type { KernelRequest } from './protocol.js'
import type { WorkspaceService } from './workspace-service.js'

export type SkillRequest = Extract<
  KernelRequest,
  {
    method:
      | 'workspace.localSkills'
      | 'workspace.skillSearch'
      | 'workspace.skillLocate'
  }
>

export const isSkillRequest = (
  request: KernelRequest,
): request is SkillRequest =>
  request.method === 'workspace.localSkills' ||
  request.method === 'workspace.skillSearch' ||
  request.method === 'workspace.skillLocate'

export const querySkills = (
  service: Pick<WorkspaceService, 'skillDiscovery'>,
  request: SkillRequest,
): Promise<unknown> => {
  switch (request.method) {
    case 'workspace.localSkills':
      return scanLocalSkills()
    case 'workspace.skillSearch':
      return service.skillDiscovery().search(request.input)
    case 'workspace.skillLocate':
      return service.skillDiscovery().locate(request.input)
  }
}
