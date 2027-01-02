# agent-team

把飞书变成 AI 编程 CLI（Claude Code / Codex）的指挥台。
一个话题 = 一个任务；bot 之间可互相 @ 协作；cron 定时巡检。

## 运行

pnpm dev（tsx watch）/ pnpm start / pnpm build

## 约定

- ESM only，Node 22+，pnpm
- 凭证只放 .env（已 gitignore），绝不硬编码、绝不提交
- bot 在 `config/bots.json` 注册（模板见 `config/bots.example.json`）：id、凭证环境变量名、`defaultCli`（该 bot 新话题的默认引擎）、`systemPrompt`
- `/claude <任务>` 与 `/codex <任务>` 可以为新话题显式选择引擎
- Claude Code 与 Codex 的模型服务使用各自的用户级配置，不把模型密钥写进项目 `.env`

## 代码风格

- 格式以 `.prettierrc` 为准；提交前 `pnpm format:check`，不过就 `pnpm format`
- 箭头函数（不用 `function` 声明）、声明间空一行由 ESLint 强制（规则见 `eslint.config.js`）；提交前 `pnpm lint`，可自动修复的用 `pnpm lint:fix`

## 错题本

> 踩坑后追加一行：现象 → 原因 → 正确做法。给未来的 AI 和人看。

- pnpm v11 默认拒绝依赖的构建脚本（esbuild 装完不可用）→ 在 `pnpm-workspace.yaml` 写 `allowBuilds: { esbuild: true }` 放行
- 在 `example-project/` 里 `pnpm install` 显示 "Already up to date" 但 node_modules 始终缺失 → 根目录 `pnpm-workspace.yaml` 未列 packages，pnpm 把子目录安装吸附到根项目 → 独立子项目安装要加 `--ignore-workspace`
- `example-project/` 用 TypeScript 7 原生编译器时报 TS2591 找不到 `node:test`（`@types/node` 明明已装）→ TS7 不自动引入 `node_modules/@types` → tsconfig 显式写 `"types": ["node"]`
- `node --test dist/`（目录作位置参数）报 "Cannot find module .../dist" → Node 22+ 把 `--test` 位置参数当 glob，目录本身被当模块加载 → 改用 `"dist/*.test.js"` 这类文件 glob
- 给 `setTimeout` 传超大毫秒数（如 `100000 * 60 * 1000`）想"禁用超时"，只收到 TimeoutOverflowWarning → Node 把超过 2^31-1（约 24.8 天）的延迟改成 1ms 立即触发，任务秒挂 → 不限时传 0 并跳过布防；有限时长用 `armTimeout`（`src/cli/timeout.ts`）钳制
- 跨副本分批粘贴一批 .ts 文件后 `tsc --noEmit` 报一堆 TS2554/TS2305 → 各批粘贴的版本不对齐（新签名函数配了旧调用方），还有文件粘成了另一文件的副本（codex-adapter 与 mcp/app-tools-server 内容一模一样）→ 每批粘完立即 `pnpm exec tsc --noEmit`；报 TS2305/TS2554 先怀疑文件张冠李戴，`git diff` 核对文件内容，误粘文件从源副本整份重粘，别手工拼
- 产品方案报"尚未完整写入工作区，不能展示"且 Tickets 指向单个 answer.md → 工具 schema 写的是"Tickets Markdown 文件路径"，校验却要求目录，提示与校验口径不一致；MCP 拒绝后 runner 还把被拒调用直接丢弃，应用层误报"没有调用工具" → 提示、schema、校验三处口径保持一致；被拒的应用层调用放进 `rejectedToolCalls`，重试与报错都带上真实原因
- 角色模型配置同时注入 ANTHROPIC_* 与 OPENAI_* 导致 /codex 协议错误 → 角色配置未按引擎区分，Claude 的 Anthropic 兼容端点（如 /api/anthropic）被写入 OPENAI_BASE_URL → 配置按 (botId, cliId) 独立持久化，Claude 仅注入 ANTHROPIC__，Codex 仅注入 OPENAI__，Runner 依据 adapter.id 选择模型变量
- 用 `codex app-server` 新建会话后，用户的 `~/.codex/config.toml` 多出一条 `trust_level = "trusted"` → 在 Git 目录里给 `thread/start` 传 `cwd` 并使用 danger-full-access，Codex 会自动登记信任 → 新建会话不传 `cwd`，由子进程的当前目录决定；续接时才传
- `turn/steer` 返回成功但模型没看到消息 → 成功只表示受理，紧接着中断就会丢失；答复还可能与 `turn/completed` 在同一批数据里到达 → 以带同一 `clientId` 的 userMessage 回显为送达依据，没有回显时按 turn 的结局判断
- 给 `codex app-server` 传 `--profile` 直接退出并报 “--profile only applies to runtime commands” → profile 只对 exec、resume 等命令有效 → 需要的配置改用 `-c key=value` 传入
- 本机测试全过、CI 却报 “Unable to deserialize cloned data”，整个测试文件失败 → `node --test` 用子进程的标准输出传结果，被测代码的 `console.log` 混在其中，机器繁忙时解析出错 → 测试里用 `mock.method(console, 'log', …)` 屏蔽，可加 CPU 压力重复跑来重现
- 给 Codex 设置 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 不生效 → Codex 不读这两个变量 → 用 `-c model_providers.…` 定义服务，密钥用 `env_key` 指定变量名；续接时要明确传 `modelProvider`，否则 app-server 会沿用旧会话的服务而不报错
- Codex 的 MCP 工具读不到传给 Codex 的环境变量 → 启动 MCP 时只保留少数系统变量 → 在 MCP 配置的 `env_vars` 里列出变量名
- 本机测试全过、Windows CI 上文件内容断言失败（`\r\n` 对 `\n`） → Git for Windows 默认开启 `core.autocrlf`，检出时改写换行 → 临时仓库在 `.git/info/attributes` 写 `* -text`；本机用 `GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=core.autocrlf GIT_CONFIG_VALUE_0=true pnpm test` 重现，这种注入会盖过仓库级配置，所以写 `core.autocrlf=false` 验证不了
- 本机测试全过、Windows CI 报 `GIT_IDENTITY_REQUIRED` → CI 机器没有 Git 全局身份，macOS 会用主机名自动补一个，所以只在 Windows 失败 → 测试仓库自己写 `user.name`、`user.email`；本机用 `GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null` 加 `user.useConfigOnly=true` 重现
- macOS 上 CLI 启动即退出后报 `STATE_UNCERTAIN` → 进程组只剩尚未回收的僵尸进程时，`kill(-pid)` 返回 `EPERM` 而不是 `ESRCH`，无权终止的存活进程也返回 `EPERM` → 不能凭 `EPERM` 下结论，限时轮询到 `ESRCH` 才算已结束；测试里同步阻塞到 `ps` 状态为 Z 可稳定重现

<!-- OPENWIKI:START -->

## OpenWiki

This repository uses OpenWiki for recurring code documentation. Start with `openwiki/quickstart.md`, then follow its links to architecture, workflows, domain concepts, operations, integrations, testing guidance, and source maps.

The scheduled OpenWiki GitHub Actions workflow refreshes the repository wiki. Do not hand-edit generated OpenWiki pages unless explicitly asked; prefer updating source code/docs and letting OpenWiki regenerate.

<!-- OPENWIKI:END -->
