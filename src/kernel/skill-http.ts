import {
  SkillDownloadFailure,
  skillHttpFailure,
  skillTransportFailure,
} from './skill-download-errors.js'

export type SkillFetch = typeof fetch
interface SkillRequest {
  url: string
  signal: AbortSignal
  fetcher: SkillFetch
}

export const downloadBytes = (
  input: SkillRequest & { limit: number },
): Promise<Buffer> =>
  request(input, async (body) => {
    const chunks: Uint8Array[] = []
    let size = 0
    for await (const chunk of body) {
      size += chunk.length
      if (size > input.limit) throw new SkillDownloadFailure('SKILL_SIZE_LIMIT')
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  })

/** 只读到匹配为止就断开；大仓库的引用列表可达数兆，而需要的内容在开头。 */
export const downloadMatch = (
  input: SkillRequest & { pattern: RegExp; limit: number },
): Promise<RegExpExecArray | null> =>
  request(input, async (body) => {
    let text = ''
    for await (const chunk of body) {
      text += Buffer.from(chunk).toString('latin1')
      const match = input.pattern.exec(text)
      if (match) return match
      if (text.length > input.limit) break
    }
    return null
  })

/** 只发送匿名请求，不跟随重定向，也不携带任何凭据。 */
const request = async <T>(
  input: SkillRequest,
  read: (body: ReadableStream<Uint8Array>) => Promise<T>,
): Promise<T> => {
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(15_000)])

  try {
    const response = await input.fetcher(input.url, {
      redirect: 'error',
      signal,
      credentials: 'omit',
      headers: {
        accept: 'application/vnd.github+json, application/json, */*',
        'user-agent': 'WeftPilot-Skill-Importer',
      },
    })

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined)
      throw skillHttpFailure(response)
    }
    if (!response.body) throw new SkillDownloadFailure('SKILL_DOWNLOAD_FAILED')
    return await read(response.body)
  } catch (error) {
    throw skillTransportFailure(error)
  }
}
