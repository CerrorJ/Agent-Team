/** 会话会绑定创建时的服务名，因此固定不变；只换地址时旧会话仍可续接。 */
const providerId = 'agent_team'

const officialBaseUrl = 'https://api.openai.com/v1'

export interface CodexProvider {
  id: string
  args: string[]
}

/**
 * 角色单独配置的模型服务。Codex 不读取 OPENAI_BASE_URL 与 OPENAI_API_KEY，
 * 必须明确定义服务；参数里只写变量名，密钥仍只经环境变量传递。
 * 只看角色自己的配置：宿主里碰巧存在的密钥不能把本机登录换成按量计费。
 */
export const codexRoleProvider = (
  env: Record<string, string> | undefined,
): CodexProvider | undefined => {
  const { OPENAI_BASE_URL, OPENAI_API_KEY } = env ?? {}
  const baseUrl = OPENAI_BASE_URL?.trim()
  const roleKey = OPENAI_API_KEY?.trim()
  if (!baseUrl && !roleKey) return undefined
  const hasKey = Boolean(roleKey || process.env.OPENAI_API_KEY?.trim())

  const fields = [
    'name="Agent Team"',
    `base_url=${JSON.stringify(baseUrl || officialBaseUrl)}`,
    // 没有密钥时不能声明变量名，否则 Codex 会因缺少变量而拒绝启动。
    ...(hasKey ? ['env_key="OPENAI_API_KEY"'] : []),
    'wire_api="responses"',
    'requires_openai_auth=false',
  ]

  return {
    id: providerId,
    args: [
      '-c',
      `model_provider="${providerId}"`,
      '-c',
      `model_providers.${providerId}={${fields.join(',')}}`,
    ],
  }
}
