import { homedir, tmpdir } from 'node:os'

/** GitHub 每个步骤最多显示 10 条错误注解，先给汇总，其余名额给明细。 */
const detailLimit = 9
const messageLimit = 3000

const escapeMessage = (text) =>
  text.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A')

const escapeTitle = (text) =>
  escapeMessage(text).replaceAll(':', '%3A').replaceAll(',', '%2C')

/** 断言输出里的反斜杠可能成对出现，三种写法都要匹配，不能改动 \r\n 这类转义。 */
const spellings = (path) => [
  path.replaceAll('\\', '\\\\'),
  path,
  path.replaceAll('\\', '/'),
]

/** 注解对所有人可见，去掉工作目录、临时目录和用户目录。 */
const withoutLocalPaths = (text) => {
  let result = text.replaceAll('file:///', '')
  for (const [path, label] of [
    [process.cwd(), '.'],
    [tmpdir(), '<tmp>'],
    [homedir(), '~'],
  ])
    for (const spelling of spellings(path))
      result = result.replaceAll(spelling, label)
  return result.replace(
    /(?:[A-Za-z]:)?[\\/]+(?:Users|home)[\\/]+[^\\/\s'"]+/g,
    '~',
  )
}

const describe = ({ name, details }) => {
  const error = details.error?.cause ?? details.error
  const message = error?.message ?? String(error)

  const frames = String(error?.stack ?? '')
    .split('\n')
    .filter((line) => /^\s+at .*[\\/](?:tests|src)[\\/]/.test(line))
    .slice(0, 4)

  return {
    name,
    text: withoutLocalPaths([message, ...frames].join('\n')).slice(
      0,
      messageLimit,
    ),
  }
}

const annotation = (title, text) =>
  `::error title=${escapeTitle(title)}::${escapeMessage(text)}\n`

/** 配合 spec 一起使用：未登录也能从运行页面看到失败的测试名和断言摘要。 */
export default async function* (source) {
  const failures = []
  for await (const { type, data } of source)
    if (
      type === 'test:fail' &&
      data.details.error?.failureType !== 'subtestsFailed'
    )
      failures.push(describe(data))

  if (!failures.length) return
  yield annotation(
    `${process.platform}: ${failures.length} failed`,
    failures.map(({ name }) => name).join('\n'),
  )
  for (const { name, text } of failures.slice(0, detailLimit))
    yield annotation(name, text)
}
