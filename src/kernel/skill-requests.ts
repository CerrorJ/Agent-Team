import { z } from 'zod'
import { requestBase } from './request-base.js'
import {
  skillLocateInputSchema,
  skillSearchInputSchema,
} from './skill-discovery-contracts.js'

/** 只读的技能查询；登记来源、下载和安装仍是业务命令。 */
export const skillRequestSchemas = [
  z
    .object({ ...requestBase, method: z.literal('workspace.localSkills') })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.skillSearch'),
      input: skillSearchInputSchema,
    })
    .strict(),
  z
    .object({
      ...requestBase,
      method: z.literal('workspace.skillLocate'),
      input: skillLocateInputSchema,
    })
    .strict(),
] as const
