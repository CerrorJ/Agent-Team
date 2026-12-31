# Agent Team — 你的个人生产系统

> 把**飞书**变成 AI 编程 CLI（Claude Code / Codex / Google Antigravity）的多 Agent 协作指挥台。\
> 一个话题 = 一个任务；Bot 之间可互相 @ 协作；卡片实时可视化进度；人类在环审批与需求澄清；定时巡检全自动化。

---

[![Node](https://img.shields.io/badge/Node.js-%3E%3D22-brightgreen.svg)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-ES2022%20Strict-blue.svg)](https://www.typescriptlang.org/)
[![Lark Open Platform](https://img.shields.io/badge/Feishu-Lark%20WebSocket-blueviolet.svg)](https://open.feishu.cn/)
[![MCP](https://img.shields.io/badge/MCP-%40modelcontextprotocol%2Fsdk-orange.svg)](https://modelcontextprotocol.io/)
[![pnpm](https://img.shields.io/badge/pnpm-12.3.4-F69220.svg)](https://pnpm.io/)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)

---

## 为什么需要 Agent Team

像 **Claude Code** 与 **OpenAI Codex** 这样的终端 AI 编程工具拥有强大的项目级编码与工具执行能力，但在日常工作中往往面临几个痛点：

1. **终端受限，无法移动协作**：只能守在电脑终端前，离开电脑就无法下发任务或查看进度。
2. **单兵作战，缺乏分工**：复杂的研发流程包含「需求澄清 -> 方案拆解 -> 编码实现 -> 代码审查 -> 功能验证」，单个 CLI 容易因上下文过载或职责混乱而产生幻觉。
3. **黑盒执行与失控风险**：长时间运行的代码重构黑盒不可见；缺乏高危操作拦截，可能误执行删库、删文件或生产重启。
4. **模糊需求直接盲目开工**：一句话需求往往隐藏大量歧义，CLI 盲目推测实现导致大量无效返工。

**Agent Team** 深度结合飞书生态与终端 AI 编程工具的能力：

- 以**飞书话题（Thread）**作为任务的上下文单元，随时随地在手机或 PC 飞书下发任务；
- 在一个群中注册多个具备专精角色的 Bot（CEO助理、产品经理、研发工程师、审查工程师、测试工程师），通过 **stdio MCP** 工具自动分工交接；
- 实时推送工具级进度卡片、支持卡片一键停止；
- 遇到歧义主动发起交互式澄清问答，遇到高危操作主动暂停并请求人类审批。

---

## 核心特性

### 1. 话题即任务（Thread as Task）

- **上下文天然隔离**：在飞书群或私聊中，每个 Thread 自动映射为一个独立的 CLI 会话。
- **状态流转与持久化**：会话状态机（`creating` -> `active` -> `idle` -> `closed`）自动落盘保存；服务重启时会将中断中的会话恢复为 `idle` 并保留 `cliSessionId`，支持继续追问或通过 `/resume` 切换历史会话。
- **多端可视**：无论是在工位 PC 还是通勤时的手机飞书，随时跟进编码任务。

### 2. 多 Bot 团队协作编排（Multi-Bot Orchestration）

- **角色专精团队**：可在 `config/bots.json` 注册多个 Bot（如 Team Leader、产品经理、开发工程师、审查工程师、测试工程师）。
- **`dispatch_task` 工具与交接单**：通过交接单模型（`taskId` / `dispatchId` / `round`），Team Leader 可将任务确定性派发给团队成员，成员完成并验证后交回结论，形成「需求 -> 拆解 -> 研发 -> 审查 -> 验收」的完整自动化闭环。
- **收件箱防重与幂等**：进程内 `CollaborationInbox` 取件码机制结合飞书重推去重，确保交接可靠不漏跑、不重跑。
- **分组容灾与后端故障接力**：支持同组配置（`"group": "developer"`）。按实际错误区分短时限流、额度耗尽、余额、认证、模型配置和服务故障；工作开始前有限重试，失败后按账号或模型冷却，并通过 Team Leader 调度可用的同组成员。共享受限后端的 Bot 不作为可用备用。厂家规则与恢复策略可配置，详见 [模型后端故障恢复](docs/模型后端故障恢复.md)。

### 3. 飞书 2.0 交互卡片与工具级实时进度

- **实时执行轨迹**：实时呈现当前执行步骤、工具名称（带中文动作标签）、耗时、Token 累计、上下文窗口占用比例。
- **节流刷新机制**：内置 `ThrottledCardUpdater`（1 秒时间窗口合并 + 串行链），杜绝卡片闪烁与飞书 API 限流。
- **前台测试同步执行保障**：冒烟验证与验收测试全链路强制要求前台同步阻塞执行，严格禁止派发静默后台进程。确保 CLI 工具输出、退出码与卡片步骤实时对应，杜绝后台静默执行导致的任务提前误判完成或漏报测试失败。
- **执行中插话**：Codex、Claude Code 和 Google Antigravity 任务执行中，直接在话题里发消息即可补充要求，卡片会显示是否送达。最低版本分别为 codex-cli 0.172.0、Claude Code 2.1.332 和 agy 1.5.18。详见[双向执行与运行中插话](docs/interactive-execution.md)。
- **一键中止**：执行中卡片自带红色「停止任务」按钮，可随时中止在途执行。
- **超长回答折叠展示**：900 字符内直接展示，超过 900 字符自动收起并附带「查看完整回答」折叠面板；超过 6000 字符时自动分条续发。

### 4. 交互式需求澄清（Grill-me & Clarification）

- **先澄清再实现**：配置了 `grill-me` 技能的 Bot 在发现需求歧义时，调用应用层工具 `request_clarification` 提交结构化问题清单（单次最多 5 题，每题 2-4 个选项）。
- **飞书卡片逐题问答**：飞书话题中弹出专属交互卡片，由任务发起人逐题作答，支持「单选按钮」、「自定义答案输入」或「交给 Agent 决定（按推荐方案）」。
- **自动带答案续跑**：答案收齐后自动将结构化问答拼入 Prompt，在同一会话中续跑整理结论。若用户在话题中直接发新文本，旧卡片自动作废并作为补充说明合入。

### 5. 产品方案交付闭环与云文档评论区修订

- **双模方案交付**：产品 Bot 通过 `request_spec_approval` 提交权威产物（仅任务发起人可点击确认）：
  - **`local` 模式**：生成工作区本地规范文件与切片 Tickets。`specPath` 是 Spec 文件相对路径；`ticketsPath` 是包含独立 `.md` ticket 的目录相对路径，不能填写单个文件。路径必须位于工作区内（拒绝绝对路径、盘符、UNC 与 `..`）。MCP 工具会检查产物并把失败原因返回给 CLI；应用层缺少提交、提交被拒或产物校验失败时，会带着具体原因在原会话重试一次，且重试不得改变交付方式；重试仍失败则不会展示确认卡，并报告真实的失败原因。
  - **`lark-doc` 模式**：产品 Bot 通过 `lark-doc` 技能调用 `lark-cli` 创建或更新飞书 Docx 文档（包含产品说明与实现任务章节），再将 `/docx/` 链接提交给 `request_spec_approval`，在飞书弹出方案确认卡（暂不支持 Wiki 形态链接）。
- **云文档划词评论修订**：配置了 `lark-drive` 技能的 Bot 会在启动时订阅飞书云文档评论事件（`drive.notice.comment_add_v1`）。在待确认的方案文档中划词评论并 `@Bot`，Bot 会按会话排队读取评论并在原文档上完成修订与回复。

### 6. 高危操作人类审批（Human-in-the-Loop Approval）

- **安全停止机制（`stopToolNames`）**：当开发类 Bot 准备执行可能影响系统稳定性的敏感操作（重启服务、删除文件、修改生产配置、执行数据库写操作）时，调用 `request_approval` 工具。
- **即时断停子进程**：Runner 捕获到停止型工具调用后即刻终止 CLI 子进程，避免未获批准继续执行。
- **审批卡放行**：在飞书话题中发送审批卡（展示操作名、详情、影响范围与回滚方案），成员点击「通过」或「拒绝」（默认 5 分钟超时后自动按拒绝处理），系统携带审批决策续跑原会话。

### 7. 定时巡检与计划任务（Cron / Scheduled Tasks）

- **三类调度规则**：支持一次性（`once`）、固定间隔（`interval`）与 `cron` 表达式（基于 `croner` 自动计算下次触发点）。
- **全渠道管理**：
  - 飞书斜杠命令：`/schedule <自然语言需求>`、`/schedules` 列出全部计划，以及 `/schedule pause|resume|delete|run <id>` 管理单条任务。
  - 应用层 MCP 工具：`schedule_manage`（支持增删改查、批量增删、暂停、恢复、即刻执行与查看运行日志）。
  - 本地 HTTP RESTful API（默认端口 `3101`，支持可选 Token 鉴权）。
  - 本地文件热更新对账：直接修改 `data/schedules.json`，调度器每秒轮询对账生效。
- **防重叠与重启收尾**：同一计划时刻按 `(scheduleId, scheduledFor)` 去重，前一轮未跑完时本轮自动跳过（记为 `skipped`）；服务重启时将遗留的 `running` 记录标记为 `failed`（运行中断），已错过触发点的一次性任务记为 `skipped` 并完结，不自动补跑。

### 8. 双 CLI 引擎、飞书动态模型配置与端点隔离

- **执行引擎**：Claude Code、OpenAI Codex 和 Google Antigravity 共用 `CliAdapter` 事件协议。
- **飞书卡片动态配置角色模型（热更新免重启）**：
  - 管理员发送 `/model`（或 `/config`）或点击 `/team` 卡片中的「角色模型与端点配置」，即可弹出可视化配置卡片，支持直接修改 Claude 和 Codex 角色的 `Base URL`、`API Key`、`Model` 与 `思考/推理等级`。
  - **Claude 与 Codex 端点配置严格隔离**：卡片内置 CLI 切换 Tab，同一角色的 Claude（Anthropic 兼容协议与密钥）与 Codex（OpenAI 协议与密钥）按 `(botId, cliId)` 独立持久化，互不污染。切换引擎时精准读取各自端点，避免 Anthropic 端点错传给 Codex 的协议异常。
  - **严格权限与零重启热重载**：基于 `OWNER_OPEN_ID` 严格鉴权，非管理员禁止修改；修改保存后立即落盘并刷新内存缓存，同时监听 `data/bot-model-overrides.json` 变更热重载，下一轮任务即刻生效，无需重启服务进程。
- **双模式飞书接入**：
  - **单应用共享模式**：在 `.env` 中配置全局 `FEISHU_APP_ID` 与 `FEISHU_APP_SECRET`（对应角色专属变量留空即可自动回退），所有共享同一 `appId` 的成员复用同一条 WebSocket 连接；普通用户消息默认进入该组首位成员（通常为 `teamLeader`），团队协作派发再根据消息内的 `dispatchId` 精准路由给目标角色。
  - **多应用独立模式**：亦可为各成员单独配置专属自建应用凭证，实现独立机器人名字与头像；两种模式完全兼容、支持混用与自动兜底。

---

## 系统架构

### 分层架构概览

```mermaid
flowchart TD
    subgraph IN["入站接入层 (src/im/lark.ts)"]
        WS["飞书 WebSocket 长连接 (Lark.WSClient)"] --> DISP["EventDispatcher 事件路由"]
    end

    subgraph CORE["核心逻辑与状态机 (src/core/)"]
        DISP --> ON_MSG["消息回调 onMessage"]
        ON_MSG --> MP["消息解析 message-parser"]
        ON_MSG --> SM["SessionManager 话题会话状态机"]
        ON_MSG --> TP["TaskProgressTracker 进度追踪"]
    end

    subgraph APP["应用编排层 (src/app/)"]
        ON_MSG --> CMD["Command Handler 斜杠命令处理"]
        ON_MSG --> CAH["Card Action Handler 卡片交互回调"]
        CAH --> CLR["Clarification Runner 澄清续跑"]
        CAH --> APR["Approval Runner 审批续跑"]
        ON_MSG --> COL["Collaboration Service 多 Bot 派发"]
        SCH["Scheduler 定时调度中枢"] --> DSK["Scheduled Task Runner"]
    end

    subgraph CLI["CLI 执行层 (src/cli/)"]
        ON_MSG --> RUN["runCli 子进程控制"]
        CLR --> RUN
        APR --> RUN
        DSK --> RUN
        RUN --> MCP_SRV["agent_team stdio MCP 服务"]
        RUN --> ADP["Claude / Codex Adapter 事件翻译"]
    end

    subgraph OUT["出站展示层 (src/im/card.ts)"]
        RUN --> TCU["ThrottledCardUpdater 节流器"]
        TCU --> CARD["Schema 2.0 交互卡片"]
        CARD --> REST["Lark.Client REST API (出站更新)"]
    end
```

### 多 Bot 协作时序图

```mermaid
sequenceDiagram
    autonumber
    actor User as 飞书用户
    participant Lead as Team Leader (CEO 助理)
    participant Dev as 开发工程师 (Developer)
    participant Reviewer as 审查工程师 (Reviewer)
    participant Tester as 测试工程师 (Tester)

    User->>Lead: 发布需求：实现用户积分提现功能
    Note over Lead: 评估目标，拆解需求
    Lead->>User: 回复任务卡片（展示思考中与工具轨迹）
    Lead->>Dev: dispatch_task（派发实现任务，带任务编号交接单）
    Dev->>User: 飞书卡片展示代码编写与测试进度
    Note over Dev: 完成本地代码与基础验证
    Dev->>Lead: 回传执行结果（Round 1 完成）
    Lead->>Reviewer: dispatch_task（派发代码审查任务）
    Reviewer-->>Lead: 审查结论：检查通过，无明显漏洞
    Lead->>Tester: dispatch_task（派发可观察行为验证任务）
    Tester-->>Lead: 验证结论：验收标准全部通过
    Lead->>User: 汇总团队成果，@ 发起人交付总结
```

---

## 快速开始

### 1. 前置环境要求

- **Node.js**: >= 22.0.0
- **包管理器**: `pnpm`（`package.json` 的 `devEngines` 锁定 `12.3.4`）
- **AI 编程工具**: 确保本机已安装并登录以下至少一个 CLI：
  - [Claude Code](https://docs.anthropic.com/en/docs/agents-and-tools/claude-code/overview) (`claude --version`)
  - [OpenAI Codex](https://github.com/openai/codex) (`codex --version`)
  - [Google Antigravity CLI](https://antigravity.google/docs/ide/extensions/acp/)（`agy --version`，需要 1.5.18 或更新版本）。本机登录后，在新话题输入 `/agy <任务>`，也可以将角色的 `defaultCli` 设为 `agy`。
- **PM2**（生产常驻可选）: `npm install -g pm2`
- **agent-browser**（浏览器端到端验收可选）: 如需启用 UI 真实页面交互验收，需安装 `npm install -g agent-browser && agent-browser install`（受限网络可配置 `AGENT_BROWSER_EXECUTABLE_PATH` 指向本机 Chrome）

### 2. 获取代码与依赖安装

```bash
git clone https://github.com/CerrorJ/Agent-Team.git
cd Agent-Team

# 安装项目依赖
pnpm install
```

### 3. 配置环境变量与团队成员

#### 3.1 复制并配置 `.env`

```bash
cp .env.example .env
```

根据实际情况编辑 `.env`：

- **飞书凭证配置（支持两种模式）**：
  - **单应用共享模式（推荐）**：在 `.env` 中配置全局 `FEISHU_APP_ID` 与 `FEISHU_APP_SECRET`（`config/bots.json` 中各成员仍保留 `appIdEnv` / `appSecretEnv` 字段名，对应变量留空时自动回退到全局凭证，回退顺序为 `FEISHU_APP_ID` -> `APP_ID` -> Team Leader 凭证 -> `BOT_A_APP_ID`）。所有共享同一应用的成员复用一条连接，协作任务通过 `dispatchId` 路由给对应角色。
  - **多应用独立模式**：若需要各 Bot 拥有独立头像与名称，可在 `.env` 中为每个 Bot 配置专属环境变量（如 `FEISHU_CEO_ASSISTANT_APP_ID` / `FEISHU_DEVELOPER_APP_ID` 等）。两种模式完全兼容并支持混用（未配置独立凭证的 Bot 自动回退至全局凭证）。
- `BOTS_CONFIG`: Bot 配置文件路径，默认 `config/bots.json`
- `OWNER_OPEN_ID`: 你的飞书 `open_id`（可通过启动后发送消息从终端日志 `sender=` 处获取）
- `CLI_WORKDIR`: 默认代码执行目录（留空则默认为当前项目根目录）
- `SCHEDULE_API_PORT`: 定时任务本地管理接口端口（默认 `3101`）

#### 3.2 复制并配置 `config/bots.json`

```bash
cp config/bots.example.json config/bots.json
```

在 `config/bots.json` 中定义你的团队成员配置，例如：

```json
{
  "teamLeader": "ceo-assistant",
  "defaultProductDeliveryMode": "lark-doc",
  "bots": [
    {
      "id": "ceo-assistant",
      "appIdEnv": "FEISHU_CEO_ASSISTANT_APP_ID",
      "appSecretEnv": "FEISHU_CEO_ASSISTANT_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "../my-project",
      "role": "CEO 助理，负责理解目标、组织成员并汇总团队结论",
      "systemPrompt": "先明确目标和分工，再把任务交给合适的团队成员。"
    },
    {
      "id": "product",
      "appIdEnv": "FEISHU_PRODUCT_APP_ID",
      "appSecretEnv": "FEISHU_PRODUCT_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "../my-project",
      "role": "产品经理，负责澄清需求并形成可验收的产品说明",
      "skills": ["grill-me", "to-spec", "to-tickets", "lark-doc", "lark-drive"]
    },
    {
      "id": "developer",
      "group": "developer",
      "appIdEnv": "FEISHU_DEVELOPER_APP_ID",
      "appSecretEnv": "FEISHU_DEVELOPER_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "../my-project",
      "role": "开发工程师，负责根据需求完成实现和基础验证",
      "collaborationMaxRounds": 16,
      "systemPrompt": "保持实现直接、清楚，并在交付前运行与改动相关的验证。"
    },
    {
      "id": "developer2",
      "group": "developer",
      "appIdEnv": "FEISHU_DEVELOPER2_APP_ID",
      "appSecretEnv": "FEISHU_DEVELOPER2_APP_SECRET",
      "defaultCli": "claude",
      "workspace": "../my-project",
      "role": "开发工程师（备用），负责在同组开发限流时代班完成实现和基础验证",
      "collaborationMaxRounds": 16,
      "systemPrompt": "保持实现直接、清楚，并在交付前运行与改动相关的验证。"
    }
  ]
}
```

#### 3.3 安装与准备工作流 Skills（含来源地址与安装命令）

在 `config/bots.json` 中，各 Bot 绑定了专门的工作流技能（如产品经理的 `grill-me`、`to-spec`、`lark-doc`，审查员的 `code-review-expert`，测试员的 `verify` 等）。

启动时，系统会按以下优先级检索 Skill 对应的 `SKILL.md`（若全部缺失会在终端输出 `[Skill]` 告警）：

1. `<工作区>/.agents/skills/<skill>/SKILL.md`（最高优先，项目独享）
2. `<工作区>/.claude/skills/<skill>/SKILL.md`
3. `~/.agents/skills/<skill>/SKILL.md`（**系统级 / 全局推荐**，所有项目与 Bot 共享）
4. `~/.claude/skills/<skill>/SKILL.md`
5. `~/.codex/skills/<skill>/SKILL.md`

##### 依赖技能与官方仓库地址对照表

| 技能类别             | 技能名称（`skills`）                                        | 来源仓库 / 官方地址                                                                  | 推荐一键安装命令                                                        | 作用与前置依赖                                                                                                                                                                       |
| -------------------- | ----------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **飞书云端生态**     | `lark-doc`<br>`lark-drive`<br>`lark-*`                      | [github.com/larksuite/cli](https://github.com/larksuite/cli#agent-skills)            | `npx skills add larksuite/cli -g -y`<br>`npm install -g @larksuite/cli` | 驱动飞书云文档（Docx）生成与划词评论修订。<br>注意：需安装 `lark-cli` 并执行 `lark-cli login` 授权                                                                                   |
| **研发工作流**       | `to-spec`<br>`to-tickets`<br>`implement-ticket`<br>`verify` | [github.com/mattpocock/skills](https://github.com/mattpocock/skills)                 | `npx skills add mattpocock/skills -g -y`                                | 负责 PRD 规约提炼、功能切片 Tickets 拆解与验收验证。<br>注：本项目 `workspace-template/` 已内置优化版                                                                                |
| **交互式需求澄清**   | `grill-me`                                                  | 本项目深度定制版                                                                     | 复制本项目模板至全局（见下文）                                          | 专为飞书交互卡片（`request_clarification` 工具闭环）定制的批量澄清技能                                                                                                               |
| **代码审查专家**     | `code-review-expert`                                        | 外部社区审查技能（或自定义 `SKILL.md`）                                              | 安装至任意 Skills 搜索路径（项目亦内置子代理定义）                      | 供 Reviewer 机器人针对 git diff 与验收标准进行独立代码审查与风险识别。<br>注：`workspace-template/` 中已内置 `.claude/agents/code-reviewer.md` 与 `.codex/agents/code-reviewer.toml` |
| **端到端浏览器验收** | `verify`（结合 `agent-browser`）                            | [github.com/vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) | `npm install -g agent-browser`<br>`agent-browser install`               | 供页面验收工程师使用真实浏览器操作 UI、表单交互与截图留证。<br>注意：如受限网络无法下载 Chromium，可配置 `AGENT_BROWSER_EXECUTABLE_PATH` 指向本机 Chrome                             |

##### 快速安装方式

- **方案 A：使用 Skills CLI 一键安装到全局（推荐）**

  ```bash
  # 1. 安装飞书官方套件技能及底层 CLI 工具
  npm install -g @larksuite/cli
  lark-cli login
  npx skills add larksuite/cli -g -y

  # 2. 安装研发流程技能
  npx skills add mattpocock/skills -g -y

  # 3. （可选）安装页面端到端浏览器验收工具
  npm install -g agent-browser && agent-browser install

  # 4. 将本项目定制的飞书卡片澄清技能（grill-me 等）同步到系统级目录
  # Windows (PowerShell):
  Copy-Item -Recurse -Force "workspace-template\.agents\skills\*" "$HOME\.agents\skills\"
  # Linux / macOS:
  mkdir -p ~/.agents/skills && cp -r workspace-template/.agents/skills/* ~/.agents/skills/
  ```

- **方案 B：单项目工作区内安装**
  如果你只想在特定项目中使用，可直接将本项目自带的 [workspace-template](workspace-template) 中的 `.agents/`、`.claude/`、`.codex/` 与 `docs/` 目录复制到你要开发的代码仓库根目录。

### 4. 飞书开放平台配置指引

根据所选凭证模式创建飞书自建应用（极简模式只需创建 1 个共用应用；独立模式为每个 Bot 创建独立应用）：

1. 前往 [飞书开放平台](https://open.feishu.cn/)，创建自建应用并开启「机器人」能力。
2. **连接模式**：选择 **WebSocket 长连接模式**（无需配置公网回调地址或公网 IP，本地即可运行）。
3. **权限配置**（开通并在版本中发布生效）：
   - 消息与群组：`im:message`（读取消息）、`im:message:send_as_bot`（以应用身份发消息）、`im:resource`（获取消息中的资源文件）。
   - 云文档与评论（如配置了产品经理的 `lark-drive`）：开通云文档只读/读写及评论订阅权限。
4. **事件订阅**：
   - 订阅事件：`im.message.receive_v1`（接收消息v1.0）。
   - 订阅卡片回调：`card.action.trigger`（卡片行为触发）。
   - （可选）订阅评论事件：`drive.notice.comment_add_v1`。

### 5. 运行与验证

```bash
# 开发模式（监听源码、.env、config/*.json 热重载）
pnpm dev

# 单次运行
pnpm start:once

# 类型检查与编译构建
pnpm build
```

控制台输出以下日志即表示成功运行：

```text
Agent Team 启动，正在建立飞书长连接…
[配置] 已注册 4 个 bot，Team Leader=ceo-assistant，已恢复 0 个会话
[CLI] id=claude command=claude
[CLI] id=codex command=codex
[Bot CEO-ASSISTANT] default_cli=claude workspace=/path/to/workdir
[Bot CEO-ASSISTANT] 已连接 name=CEO助理 open_id=ou_xxx
```

此时打开飞书，将机器人拉入测试群或发起私聊，发送 `@机器人 帮我写一个快速排序算法` 即可使用。

---

## 常用斜杠命令

在飞书话题中向 Bot 发送消息时，可搭配丰富的斜杠指令：

| 命令                                        | 说明                                                                                         | 示例                                           |
| ------------------------------------------- | -------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `<任务内容>`                                | 普通任务（无需斜杠），使用当前 Bot 的默认引擎执行                                            | `@Bot 实现用户注册接口`                        |
| `/claude <任务>`                            | 在新话题中显式指定使用 **Claude Code** 引擎执行（已有话题不可直接切换，需新开话题）          | `@Bot /claude 重构数据库连接池`                |
| `/agy <任务>`                               | 在新话题中使用 **Google Antigravity**。只支持可写角色，模型由本机 CLI 或角色变量指定         | `@Bot /agy 检查测试结果`                       |
| `/codex <任务>`                             | 在新话题中显式指定使用 **Codex** 引擎执行（已有话题不可直接切换，需新开话题）                | `@Bot /codex 检查内存泄漏`                     |
| `/team`                                     | 查看当前团队成员名单、职责与绑定技能，附带模型配置入口                                       | `@Bot /team`                                   |
| `/model [角色ID]`                           | 飞书卡片动态配置角色模型与端点（支持 `/config`，管理员专属，免重启生效）                     | `@Bot /model` 或 `@Bot /model developer`       |
| `/status`                                   | 查看当前话题会话状态、绑定工作目录与会话 ID                                                  | `@Bot /status`                                 |
| `/close`                                    | 强制关闭当前话题会话（终止运行中的任务并标记为 closed）                                      | `@Bot /close`                                  |
| `/new`                                      | 清空当前话题绑定的 CLI 会话 ID（下一条消息开启全新 CLI 会话，旧会话仍可通过 `/resume` 找回） | `@Bot /new`                                    |
| `/newall`                                   | 重置当前话题下所有空闲成员的 CLI 会话（运行中的成员会自动跳过）                              | `@Bot /newall`                                 |
| `/resume`                                   | 交互式查看并切换当前工作目录下已有的历史 CLI 会话                                            | `@Bot /resume`                                 |
| `/compact [要求]`                           | 原生压缩当前 CLI 会话的历史上下文，释放 Token 空间                                           | `@Bot /compact 聚焦在认证模块`                 |
| `/cd [路径]`                                | 动态查看或切换当前话题绑定的工作区目录（切换目录后会清空旧 CLI 会话 ID）                     | `@Bot /cd ./services/order`                    |
| `/schedule <需求>`                          | 用自然语言创建定时计划任务                                                                   | `@Bot /schedule 每天早上9点巡检服务器错误日志` |
| `/schedule pause\|resume\|delete\|run <id>` | 暂停、恢复、删除或立即执行指定 ID 的定时任务                                                 | `@Bot /schedule pause abc123`                  |
| `/schedules`                                | 查看当前已注册的全部定时任务与状态卡片                                                       | `@Bot /schedules`                              |
| `/help`                                     | 查看帮助说明                                                                                 | `@Bot /help`                                   |

#### 角色模型与思考等级配置机制（`/model`）

团队支持为每个 Bot 成员针对 **Claude Code** 与 **OpenAI Codex** 两套引擎独立配置端点、密钥、模型与思考/推理等级：

1. **四级继承与优先级**：
   - **第一优先级**：飞书卡片角色独立覆盖配置（持久化于 `data/bot-model-overrides.json`，按 `(botId, cliId)` 隔离，免重启热生效）；
   - **第二优先级**：`config/bots.json` 中为该角色配置的 `cliEnv` 映射环境变量；
   - **第三优先级**：宿主进程环境变量（`.env` 或系统环境中的 `ANTHROPIC_*`、`OPENAI_*`、`CODEX_*`、`MAX_THINKING_TOKENS`、`CODEX_REASONING_EFFORT` 等）；
   - **默认回退**：各 CLI 本地用户级配置（或 CC Switch 切换的服务/官方端点）。
   - **Codex 的端点与密钥**：只有前两级（角色自己的配置）会生效，宿主环境里的 `OPENAI_BASE_URL`、`OPENAI_API_KEY` 不会改变本机 Codex 的登录方式。端点须支持 Responses 接口，地址通常以 `/v1` 结尾。Codex 会话绑定创建时的服务，在官方服务与自定义端点之间切换后，旧话题需先发送 `/new`；只更换自定义端点的地址不受影响。
2. **思考 / 推理等级白名单校验**：
   - **Codex**：限制为 `low`、`medium`、`high`，对应启动参数 `-c model_reasoning_effort="..."`；
   - **Claude**：支持预设 `low`（4000）、`medium`（8000）、`high`（16000）、`max` / `ultrathink`（31999）、`off` / `none` / `0`（0），以及 `0` 至 `1000000` 之间的整数 Token 预算，映射至 `MAX_THINKING_TOKENS`；
   - **稳态保护**：热重载在遭遇损坏或非法 JSON 时自动保留最后一次有效内存配置，避免意外回退。
3. **端点检测与可用模型探测**：
   - 配置卡片支持一键探测自定义端点可用模型，并动态渲染下拉列表以供选择；
   - 探测过程保留 Base URL 草稿；若本次探测使用了表单中新输入但尚未保存的 API Key，因安全规范无法在刷新后的卡片中回显明文密钥，界面会明确提示在保存前重新输入密钥（使用已保存密钥或环境变量密钥时无需重填）。

---

## 内置 MCP 应用层工具

Agent Team 通过 stdio MCP 协议向 Claude Code 和 Codex 原生注册了一套应用层工具（`agent_team`）：

| 工具名称                | 核心作用               | 触发机制与效果                                                                  |
| ----------------------- | ---------------------- | ------------------------------------------------------------------------------- |
| `request_clarification` | 提交需求澄清问题       | 截获后渲染逐题交互卡片，答案收集完毕后自动拼进 prompt 续跑。                    |
| `request_spec_approval` | 提交唯一产品方案       | 支持 `local` 规范文件检查或 `lark-doc` 飞书云文档确认卡，确认后可触发团队交接。 |
| `dispatch_task`         | 派发任务给团队成员     | 仅限 Team Leader 调用。在飞书推送交接卡片并自动 @ 目标 Bot 执行。               |
| `request_approval`      | 高危操作审批拦截       | **停止型工具**。直接暂停 CLI 子进程，在飞书弹审批卡等待人类点击放行或拒绝。     |
| `schedule_manage`       | 定时任务全生命周期管理 | 支持列表查询、添加、批量增删、编辑、启停、立即执行与日志审计。                  |

---

## 生产部署

项目内置了针对生产环境的部署 CLI，基于 PM2 实现持久常驻守护：

```bash
# 1. 环境自检（检查 node/pnpm/pm2/claude/codex/agy 及配置文件）
pnpm agent-team doctor

# 2. 编译构建（代码更新后需先执行 build）
pnpm build

# 3. 启动生产守护进程（缺少 dist/index.js 时会自动 build；启动时清理继承的 ANTHROPIC_* 环境变量并执行 pm2 save）
pnpm agent-team start

# 4. 查看进程运行状态与实时日志
pnpm agent-team status
pnpm agent-team logs

# 5. 重启 / 停止
pnpm agent-team restart
pnpm agent-team stop

# 6. 配置操作系统开机自启
pm2 startup
pm2 save
```

> **国内 ECS 部署建议**：可使用 Linux VPS（Ubuntu/Debian），通过 `nvm` 安装 Node.js 22+、使用 npmmirror 镜像源加速。具体详细步骤参见 [SETUP.md](SETUP.md)。

---

## 目录结构

```text
Agent-Team/
├── config/                       # 团队 Bot 与厂家错误策略配置 (bots.json, provider-errors.json)
├── data/                         # 本地数据持久化目录 (.gitignore 忽略)
│   ├── agent-team-mcp.json       # Claude Code 运行时生成的 stdio MCP 配置文件
│   ├── bot-identities.json       # Bot 身份缓存 (open_id 与名称)
│   ├── bot-model-overrides.json  # 角色模型与端点动态覆盖持久化 (按 botId + cliId 隔离)
│   ├── sessions.json             # 话题会话状态机持久化
│   ├── schedules.json            # 定时任务配置与热更新对账
│   ├── schedule-runs.json        # 定时任务执行记录 (最近 100 条/任务)
│   ├── approval-flows.json       # 高危操作审批流持久化
│   └── product-spec-flows.json   # 产品方案确认流持久化
├── demo-server/                  # 故障注入与巡检演示示例服务
├── dist-kernel/                  # 嵌入式内核构建产物 (pnpm build:kernel 生成)
├── docs/                         # 架构、内核集成、故障恢复与交接单设计文档
├── openwiki/                     # OpenWiki 自动维护的完整项目知识库
├── scripts/                      # 构建与代码规模检查脚本
├── src/
│   ├── app/                      # 应用编排层 (命令处理、卡片动作、调度中枢、协作派发)
│   ├── cli/                      # CLI 执行层 (Claude/Codex 适配器、进程管理、统一事件)
│   ├── core/                     # 核心领域模型 (会话状态机、交接单、审批、定时规则、模型动态配置)
│   ├── domain/                   # 共享领域模型 (澄清请求、操作审批、运行状态等)
│   ├── im/                       # 飞书接入层 (WebSocket 长连接、消息解析、Schema 2.0 卡片构建)
│   ├── kernel/                   # 嵌入式内核模块 (供桌面宿主集成的业务与调度内核)
│   ├── mcp/                      # stdio MCP 服务实现 (五个 agent_team 工具注册)
│   ├── deploy-cli.ts             # pm2 生产部署封装 CLI
│   ├── probe-app-tool.ts         # MCP 应用层工具验证探针
│   ├── probe-cli.ts              # CLI 原始输出解析探针
│   └── index.ts                  # 独立飞书服务启动入口
├── tests/                        # 单元测试与内核集成测试
├── workspace-template/           # 推荐的工作区模板（含 Skills 与 Claude/Codex 子代理定义）
├── CLAUDE.md                     # 规范约定与排坑错题本
├── SETUP.md                      # 本地及 ECS 服务器部署手册
├── package.json                  # 依赖与脚本配置
└── tsconfig.json                 # TypeScript 编译配置
```

---

## 详细文档导航（OpenWiki）

本项目配置了基于 OpenWiki 的自动化文档体系，详细设计与运维指南请参阅：

- [快速开始与导航](openwiki/quickstart.md)
- [架构总览](openwiki/architecture/overview.md)
- [消息处理完整流程](openwiki/workflows/message-flow.md)
- [话题会话管理](openwiki/domain/session.md)
- [多 Bot 注册与配置](openwiki/domain/bot-registry.md)
- [多 Bot 协作机制与交接单](openwiki/domain/collaboration.md)
- [角色模型动态配置](openwiki/domain/model-config.md)
- [模型后端故障恢复](openwiki/domain/provider-recovery.md)
- [需求澄清流程与交互卡片](openwiki/domain/clarification.md)
- [产品方案交付与云文档协同](openwiki/domain/product-spec.md)
- [高危操作审批机制](openwiki/domain/approval.md)
- [定时任务调度机制](openwiki/domain/scheduling.md)
- [任务卡片系统与节流机制](openwiki/domain/task-card.md)
- [AI CLI 探针与输出解析](openwiki/domain/ai-cli-probe.md)
- [运维与排错手册](openwiki/operations/runbook.md)

---

## 贡献与代码规范

- **运行时规范**：Strict TypeScript，ESM only（导入显式带 `.js` 后缀），Node >= 22。
- **凭证安全**：密钥与敏感 Token 绝不硬编码，只在 `.env` 中维护。
- **前台测试执行保障**：冒烟验证与端到端测试必须前台同步阻塞执行并等待退出码，严禁派发静默后台进程，确保卡片实时流转透明。
- **代码风格与校验**：使用 ESLint + Prettier，强制使用箭头函数与声明空行；`pnpm lint` 同时包含内核文件行数检查。
  ```bash
  pnpm lint
  pnpm lint:fix
  pnpm format
  pnpm typecheck
  pnpm test
  ```
- **错题本文化**：开发与踩坑后，请在 [CLAUDE.md](CLAUDE.md) 追加一条「现象 -> 原因 -> 正确做法」。

---

## 开源许可证

本项目采用 [MIT License](LICENSE) 授权。
