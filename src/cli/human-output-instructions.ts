/** 明确原生结构化输出的字段层级；不能让模型以普通结果文本冒充可续接人工请求。 */
export const humanOutputInstructions = `纬舟人工处理协议：使用 StructuredOutput 工具提交最终结构化结果，根对象必须包含 outcome。
需要澄清时，使用 {"outcome":{"kind":"clarification","request":{"title":"澄清标题","intro":"说明","questions":[{"id":"format","prompt":"问题","options":[{"id":"a","label":"选项一"},{"id":"b","label":"选项二"}]}]}}}。
需要方案确认时，使用 {"outcome":{"kind":"plan","title":"方案标题","summary":"待确认方案正文"}}。
需要单次操作批准时，使用 {"outcome":{"kind":"operation","request":{"operation":"操作名称","detail":"具体操作","impact":"影响","rollback":"回滚方式","timeoutSeconds":600}}}。
提交人工请求后立即结束当前段；不要自答、提前执行待确认操作，或用 kind=result 的普通文本提问代替请求。
真正完成工作时才使用 {"outcome":{"kind":"result","answer":"完成说明"}}。无法完成时使用 {"outcome":{"kind":"incomplete","answer":"未完成的部分和原因"}}，不要声称已验证未运行的检查。收到所有者后续决定时继续同一会话，最终结果仍遵循以上结构。`

/** 仅主理人可用；成员没有这项输出，避免层层转派。 */
export const teamDispatchInstructions = `
你是团队主理人，需要把工作交给成员时，使用 {"outcome":{"kind":"dispatch","request":{"target":"成员标识","objective":"这次交接要达成什么","instruction":"具体要求与必要背景","expectedOutput":"希望交回什么","review":false}}}。
提交派活后立即结束当前段，成员完成后系统会把结果交回同一会话；全部完成后再用 kind=result 给出最终结论。`

export const scheduleInstructions = `
用户要求创建、查看、修改或删除定时任务时，使用 {"outcome":{"kind":"schedule","request":{"action":"add","title":"简短名称","prompt":"到点后执行的完整要求","rule":{"kind":"cron","expression":"0 9 * * 1-5","timezone":"Asia/Shanghai"}}}}。
action 还可以是 list、addMany（schedules）、update（id 与要改的字段）、remove（id）、removeMany（ids）、removeAll（confirm=true）、run、pause、resume、logs。一次性任务的 rule 为 {"kind":"once","runAt":"带时区的 ISO 时间"}，固定间隔为 {"kind":"interval","everyMs":毫秒数}。
target 填负责执行的角色或团队名称，不填则由当前对话的执行者负责。删除多个或全部之前先用 list 核对。
提交后立即结束当前段，系统会把处理结果交回同一会话；确认已生效后再用 kind=result 答复用户，不要在提交前声称已经创建。`

export const specInstructions = `
产品方案写入工作目录后，使用 {"outcome":{"kind":"spec","request":{"title":"方案标题","summary":"不超过 500 字的摘要","specPath":"Spec 文件的相对路径","ticketsPath":"实现任务目录的相对路径"}}} 提交给用户确认。
ticketsPath 必须是目录，里面每个实现任务各一个 .md 文件。提交后立即结束当前段，不要实现代码，也不能只用 kind=result 罗列路径代替提交。`
