// @ts-check
/**
 * context-roller — 在单个会话里滚动上下文窗口。
 *
 * 机制：每一步调用模型之前（agent/pre-step），从会话表面（surface）的**最新
 * 一条**往上累计 token 价，累计到 maxContextTokens 就把这条线之前的节点整体
 * 换成一则说明消息。被换掉的内容仍然完整留在会话日志里（可回放、可 fork、
 * 可检索），只是不再注入模型上下文。
 *
 * 用的是框架自己的「影子定价 + 表面替换」协议（和内置的
 * dsh-compaction-tool-result-pruner / dsh-compaction-basic 同一套）：
 *   1. append 一个 log-only 的 `compaction/prune`，声明被替换区间的启发式价；
 *   2. 紧接着同步 append 那条替换消息，带 surfaceOp: replace(startSeq,endSeq)
 *      与 sourceEventSeqs（必须覆盖全部被遮蔽节点）。
 * 两个事件必须紧邻，否则 token-meter 的投影折叠会因为「没有相邻的影子定价」
 * 报错。
 *
 * 预算只有一个来源：插件行的 config。所有字段都声明成 schemastery 的
 * `.volatile()` —— 于是它们会出现在「设置 → 插件 → 滚动上下文窗口」的表单里，
 * 改完立即生效、不重启插件；`/roller` 命令写的是同一份 config（走
 * configEditor），所以命令和设置页永远看到同一个值。
 */

import { randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import z from '@deepseek-ai/schemastery'

/**
 * 临时诊断：把每步 pre-step 的配对扫描/修复/抛错写到一个固定文件，用于在真实
 * 会话上判断修复到底有没有跑、有没有被静默吞掉。全程 try/catch，绝不影响主流程。
 * 定位问题后会移除。
 */
const DIAG_FILE = 'D:/滚动上下文项目/_roller-diag.log'
function diag(msg) {
  try { appendFileSync(DIAG_FILE, `${new Date().toISOString()} ${msg}\n`) } catch {}
}

/** 稳定的 Cordis 插件名。 */
export const name = 'context-roller'

/**
 * 依赖 tokenMeter 服务（ctx.tokenMeter.measure 提供每个表面节点的定价）。
 * @type {string[]}
 */
export const inject = ['tokenMeter']

/** 默认替换消息的文案；{count} {tokens} {budget} 会被替换。 */
const DEFAULT_MARKER
  = '[上下文窗口滚动] 为把上下文控制在 {budget} tokens 以内，更早的 {count} 条消息'
  + '（约 {tokens} tokens）已移出当前上下文窗口，不再注入模型。以下是它们之后的内容。'

/** 插件默认配置（也是 `/roller default` 的复位值）。 */
const DEFAULTS = Object.freeze({
  enabled: true,
  maxContextTokens: 100000,
  keepRecentNodes: 1,
  stripReasoning: false,
})

/**
 * 插件配置。全部字段 `.volatile()`：设置页能改、改完不重启、`config.x.get()`
 * 立刻读到新值。非 volatile 字段不会出现在表单里，所以这里一个都不留。
 */
export const Config = z.object({
  enabled: z.boolean()
    .default(DEFAULTS.enabled)
    .volatile()
    .description('开启后每个模型步之前检查用量，超出预算就把最早的对话滚出上下文窗口。'),
  maxContextTokens: z.number()
    .min(1000)
    .max(10000000)
    .default(DEFAULTS.maxContextTokens)
    .volatile()
    .description('单个会话注入模型的最大 token 数：从最新一条往上累计，到达这个数就截断。'),
  keepRecentNodes: z.number()
    .min(0)
    .max(100)
    .default(DEFAULTS.keepRecentNodes)
    .volatile()
    .description('无论如何都保留的最新消息条数（0 表示只按 token 预算裁）。'),
  marker: z.string()
    .default(DEFAULT_MARKER)
    .volatile()
    .description('替换消息的说明文案，可用 {count}、{tokens}、{budget} 三个占位符。'),
  stripReasoning: z.boolean()
    .default(DEFAULTS.stripReasoning)
    .volatile()
    .description('开启后发给模型的历史消息里不再包含思考过程（只影响注入，不改会话记录）。'),
})

/** `/roller` 的用法说明。 */
const USAGE
  = '用法：/roller <预算> 设置每会话预算（500000、500k、1.5m）；/roller 看当前状态；'
  + '/roller off 暂停；/roller on 恢复；/roller default 复位成默认预算；'
  + '/roller think on|off 控制历史思考是否发给模型。'
  + '也可以在「设置 → 插件 → 滚动上下文窗口」里改。'

/**
 * 把 "500000" / "500k" / "1.5m" 解析成正整数 token 预算。
 * @param {unknown} value 配置里写的值。
 * @param {string} field 出错时用于报错的字段名。
 * @returns {number} 正整数。
 */
function parseTokens(value, field) {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 1) return Math.floor(value)
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase().replace(/[_,\s]/g, '')
    const match = /^(\d+(?:\.\d+)?)([km])?$/.exec(text)
    if (match !== null) {
      const base = Number(match[1])
      const scale = match[2] === 'k' ? 1e3 : match[2] === 'm' ? 1e6 : 1
      const tokens = Math.floor(base * scale)
      if (tokens >= 1) return tokens
    }
  }
  throw new Error(`${name}: ${field} 必须是正整数或 "500k" / "1m" 这类写法，收到 ${JSON.stringify(value)}`)
}

/**
 * 读一个配置字段。声明成 `.volatile()` 的字段在 apply 收到的是
 * `{ get(): T }` 引用（cosmokit 的 volatile 单元），普通字段就是裸值。
 * @param {Record<string, unknown> | undefined} config 插件行的 config。
 * @param {string} key 字段名。
 * @param {unknown} fallback 缺省值。
 * @returns {unknown} 当前值。
 */
function readField(config, key, fallback) {
  const raw = config?.[key]
  if (raw === undefined || raw === null) return fallback
  if (typeof raw === 'object' && typeof (/** @type {any} */ (raw).get) === 'function') {
    const value = /** @type {any} */ (raw).get()
    return value === undefined ? fallback : value
  }
  return raw
}

/**
 * 读插件行在 profile 里的当前原始 config。volatile 单元本来就会原地更新，这里
 * 再读一遍 configEditor 的原始行，是为了让「设置页 / /roller 刚写完、volatile
 * 引用还没被推到运行实例上」的那个瞬间也不会读到旧值。
 * @param {any} ctx 插件上下文。
 * @returns {Record<string, unknown> | undefined} 原始 config，拿不到时 undefined。
 */
function readEditorConfig(ctx) {
  try {
    const entry = ctx?.fiber?.entry
    const editor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined
    if (entry === undefined || typeof editor?.entries !== 'function') return undefined
    const id = entry.options?.id
    if (id === undefined) return undefined
    const row = editor.entries().find((/** @type {any} */ candidate) => candidate.options?.id === id)
    const raw = row?.options?.config
    return raw !== null && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : undefined
  } catch {
    return undefined
  }
}

/**
 * 校验并补全 config 行。每一步都重新读一遍：volatile 字段是活引用，设置页改完
 * 下一个模型步就生效，不需要重载插件；原始行里显式写过的值优先。
 * @param {Record<string, unknown> | undefined} config 插件行的 config（volatile 引用）。
 * @param {Record<string, unknown> | undefined} [raw] configEditor 里的原始 config。
 * @returns {{ enabled: boolean, maxContextTokens: number, keepRecentNodes: number, marker: string }} 解析结果。
 */
function resolveConfig(config, raw) {
  /**
   * @param {string} key
   * @param {unknown} fallback
   */
  const read = (key, fallback) => {
    const explicit = raw?.[key]
    if (explicit !== undefined) return explicit
    return readField(config, key, fallback)
  }
  const enabled = read('enabled', DEFAULTS.enabled) !== false
  const maxContextTokens = parseTokens(
    read('maxContextTokens', DEFAULTS.maxContextTokens),
    'maxContextTokens',
  )
  const keepRaw = Number(read('keepRecentNodes', DEFAULTS.keepRecentNodes))
  if (!Number.isFinite(keepRaw) || keepRaw < 0) {
    throw new Error(`${name}: keepRecentNodes 必须是 >= 0 的整数，收到 ${keepRaw}`)
  }
  const markerRaw = read('marker', DEFAULT_MARKER)
  const marker = typeof markerRaw === 'string' && markerRaw.trim().length > 0 ? markerRaw : DEFAULT_MARKER
  const stripReasoning = read('stripReasoning', DEFAULTS.stripReasoning) === true
  return { enabled, maxContextTokens, keepRecentNodes: Math.floor(keepRaw), marker, stripReasoning }
}

/**
 * 读一个表面节点的会话事件类型。
 * @param {any} session 会话。
 * @param {number} seq 事件序号。
 * @returns {string | undefined} 事件类型，读不到时返回 undefined。
 */
function typeOfNode(session, seq) {
  try {
    return session.eventAt(seq)?.type
  } catch {
    return undefined
  }
}

/**
 * 一个表面节点的**路由价**：压缩触发、范围选择、保留量都读这个价，
 * 和 `totalTokens`（同样是路由价汇总）同一个单位。老版本 meter 没有这个字段时
 * 退回启发式价。
 * @param {{ tokens?: number, heuristicTokens: number }} node 表面节点。
 * @returns {number} 路由价。
 */
function routeTokens(node) {
  return typeof node.tokens === 'number' ? node.tokens : node.heuristicTokens
}

/**
 * 估一条消息自己的 token 价。说明消息是纯文本，它的启发式价就是路由价。
 * @param {any} meter tokenMeter 服务。
 * @param {Record<string, unknown>} message 消息。
 * @returns {number} 估价；meter 不支持时返回 0。
 */
function estimateTokens(meter, message) {
  try {
    if (typeof meter?.estimateMessage === 'function') return Number(meter.estimateMessage(message)) || 0
  } catch {
    // 估不出来就不拦，按原逻辑继续切。
  }
  return 0
}

/**
 * 已经警告过「切不动」的会话。WeakSet 不阻止会话被回收。
 * @type {WeakSet<object>}
 */
const stalled = new WeakSet()

/**
 * 最近一次实际改动的痕迹，只给设置页和 `GET /api` 看（排查「开关开了到底有没有
 * 生效」时比翻日志快）。进程内内存，重启即丢，不做持久化。
 * @type {{ roll: { at: number, session: string, count: number, tokens: number } | null, tick?: number, flags?: { enabled: boolean, stripReasoning: boolean }, stripped?: { at: number, messages: number, blocks: number }, error?: { at: number, message: string } }}
 */
const lastRun = { roll: null }

/**
 * 头部永久保留的节点：系统提示词与工具增删通知。它们不是「对话」，滚出去会
 * 破坏提示词装配与工具历史，所以裁剪范围从它们之后开始。
 * @param {string | undefined} type 节点事件类型。
 * @returns {boolean} 是否必须留在窗口最前面。
 */
function isHeadPinned(type) {
  return type === 'system/message' || type === 'developer/message'
}

/**
 * 读一个表面节点对应的会话事件（含 data）。
 * @param {any} session 会话。
 * @param {number} seq 事件序号。
 * @returns {any} 事件，读不到时 undefined。
 */
function eventOf(session, seq) {
  try {
    return session.eventAt(seq)
  } catch {
    return undefined
  }
}

/**
 * 一条助手消息 content 里的工具调用块。
 * @param {any} event 会话事件。
 * @returns {any[]} tool-call 块数组，非助手消息返回空表。
 */
function toolCallBlocks(event) {
  if (event?.type !== 'assistant/message') return []
  const content = event.data?.message?.content
  if (!Array.isArray(content)) return []
  return content.filter((/** @type {any} */ block) => block?.type === 'tool-call')
}

/**
 * 按框架的配对规则扫一遍表面（与 `@deepseek-ai/dsh-compaction/tool-pairing` 同规则）：
 * 助手消息里每个 `tool-call` 块开一个待应答调用，`tool/result` 按
 * `message.source.callId` 关掉对应的那个。
 *
 * **不能只看相邻事件的类型**。真实会话里：一条助手消息可以一次开好几个调用
 * （并行工具调用），助手消息和它的结果之间也可以隔着别的事件（工具增删的
 * `developer/message`、inbox 拼接进来的 `user/message`、上一次滚动留下的说明
 * 消息）。按相邻类型判断会双向出错：把配得好的一对误判成孤立、连带把内容删掉
 * （留下没有结果的悬空调用）；又把真正孤立的一对判成正常、让切点照切下去——
 * 保留段第一条就是没有主人的工具结果，供应商拒绝整次请求（DeepSeek：
 * "Messages tool result has no matching call"），而且错误已经写进日志，每一步
 * 都会再坏一次。所以这里严格按 callId 配对。
 * @param {any} session 会话。
 * @param {readonly number[]} seqs 表面节点序号（表面顺序）。
 * @returns {{ cutBalanced: boolean[], orphans: { start: number, end: number }[], open: { seq: number, callId: string }[] }}
 *   `cutBalanced[i]` = 第 i 个节点之前的切点是否平衡（没有待应答的调用跨过它）；
 *   `orphans` = 结果找不到对应调用的连续区间（表面下标）；
 *   `open` = 扫到结尾仍未收到结果的调用（悬空调用）。
 */
export function scanToolPairing(session, seqs) {
  /** @type {Map<string, { seq: number, callId: string }>} */
  const open = new Map()
  /** @type {boolean[]} */
  const cutBalanced = [true]
  /** @type {number[]} */
  const orphanIndex = []

  for (let index = 0; index < seqs.length; index += 1) {
    const event = eventOf(session, seqs[index])
    for (const block of toolCallBlocks(event)) {
      const callId = String(block?.id ?? '')
      // 同一个 id 重复出现（重试/重放）时以最后一次为准，不累加，否则永远配不平。
      open.set(callId, { seq: seqs[index], callId })
    }
    if (event?.type === 'tool/result') {
      const callId = String(event.data?.message?.source?.callId ?? '')
      if (!open.delete(callId)) orphanIndex.push(index)
    }
    cutBalanced.push(open.size === 0)
  }

  /** @type {{ start: number, end: number }[]} */
  const orphans = []
  for (const index of orphanIndex) {
    const last = orphans[orphans.length - 1]
    if (last !== undefined && last.end + 1 === index) last.end = index
    else orphans.push({ start: index, end: index })
  }
  return { cutBalanced, orphans, open: [...open.values()] }
}

/**
 * 找出下一处需要修的工具配对问题（表面下标区间）。
 *
 * 两类形态供应商都会拒绝整次请求（校验在客户端适配器里就做掉了，DeepSeek：
 * "Messages tool result has no matching call" / "tool calls need immediate
 * results"）：
 *   1. 结果没有对应的调用 —— 换掉这段连续结果；
 *   2. 调用没有对应的结果 —— 换掉「那条助手消息 + 紧跟其后的连续结果」，
 *      保留之后的正常对话。
 *
 * 第 2 类只出现在**不是**表面最后一条的调用上：最后一条正是助手消息时，这一
 * 步的结果可能还在路上，收口是框架 dsh-session/repair 的职责，插件抢着改会把
 * 正在执行的那一轮擦掉。
 * @param {ReturnType<typeof scanToolPairing>} pairing 配对扫描结果。
 * @param {readonly number[]} seqs 表面节点序号。
 * @param {number} head 头部保留区之后的第一个索引。
 * @param {any} session 会话。
 * @returns {{ start: number, end: number, kind: 'orphan' | 'dangling' } | null} 下一处问题。
 */
function nextBrokenRun(pairing, seqs, head, session) {
  for (const run of pairing.orphans) {
    const start = Math.max(run.start, head)
    if (start <= run.end) return { start, end: run.end, kind: 'orphan' }
  }
  for (const call of pairing.open) {
    const index = seqs.indexOf(call.seq)
    if (index < head || index < 0) continue
    // 紧跟在这条助手消息后面的连续结果一起收掉：它们应答的是同一条消息里的
    // 其它调用，单独留下就变成新的「结果没有调用」。同一条消息开的其它悬空
    // 调用也会随这段一起被替换掉，所以每轮只需挑第一个可修的调用点。
    let end = index
    while (end + 1 < seqs.length && typeOfNode(session, seqs[end + 1]) === 'tool/result') end += 1
    if (end >= seqs.length - 1) {
      // 一路到结尾都还是这条调用的残局：交给框架的收口路径，插件不动。
      continue
    }
    return { start: index, end, kind: 'dangling' }
  }
  return null
}

/**
 * 自愈：把工具配对里坏掉的那一小段换成一条说明消息，循环到表面配平为止。
 *
 * 每次替换都必须紧邻一条 `compaction/prune` 影子定价事件——框架的
 * token-meter 投影会检查「replace 没有相邻影子定价」并直接报错。
 * 每修一处就重新扫一遍：修完一处可能暴露下一处（例如删掉结果后调用变成悬空）。
 * 循环有上限，任何异常都由调用方兜住，不会把整步拖坏。
 * @param {any} session 会话。
 * @param {readonly number[]} inputSeqs 表面节点序号。
 * @param {number} head 头部保留区之后的第一个索引。
 * @param {(seq: number) => number} priceOf 节点的启发式价（影子定价用）。
 * @returns {{ orphans: number, dangling: number }} 两类各修了多少个节点。
 */
function repairToolPairing(session, inputSeqs, head, priceOf) {
  let seqs = [...inputSeqs]
  let orphans = 0
  let dangling = 0
  for (let round = 0; round < 8; round += 1) {
    const pairing = scanToolPairing(session, seqs)
    const broken = nextBrokenRun(pairing, seqs, head, session)
    if (broken === null) break
    const target = seqs.slice(broken.start, broken.end + 1)
    if (target.length === 0) break
    const text
      = broken.kind === 'orphan'
        ? `[滚动上下文] 这里有 ${target.length} 条工具结果找不到对应的调用记录，已把它们移出上下文，`
          + '会话可以继续；原始记录仍保存在会话日志里。'
        : `[滚动上下文] 这里有 ${target.length} 条消息里的工具调用没有留下结果记录（切点落在了配对中间），`
          + '已把它们移出上下文以避免请求被拒绝，会话可以继续；原始记录仍保存在会话日志里。'
    replaceWithMarker(session, target, text, priceOf)
    if (broken.kind === 'orphan') orphans += target.length
    else dangling += target.length
    seqs = [...session.surface.nodes]
  }
  return { orphans, dangling }
}

/**
 * 会话级修复入口：量一次表面，把工具配对里坏掉的那几段修掉。
 *
 * 给「滚动关着但会话已经坏了」那条路用——`rollSession` 自己已经量过了，会直接
 * 用 `repairToolPairing`，不走这个入口，所以每一步仍然只 measure 一次。
 * @param {any} ctx 插件上下文。
 * @param {any} session 会话。
 * @returns {{ orphans: number, dangling: number }} 两类各修了多少个节点。
 */
export function repairSession(ctx, session) {
  const nodes = ctx.tokenMeter.measure(session).nodes
  if (nodes.length === 0) return { orphans: 0, dangling: 0 }
  let head = 0
  while (head < nodes.length - 1 && isHeadPinned(typeOfNode(session, nodes[head].seq))) head += 1
  const price = new Map(nodes.map(node => [node.seq, node.heuristicTokens]))
  return repairToolPairing(
    session,
    nodes.map(node => node.seq),
    head,
    seq => price.get(seq) ?? 0,
  )
}

/**
 * 把一段表面节点换成一条说明消息：先记一条 compaction/prune（只进日志、不改表面），
 * 再追加一条带 surfaceOp: replace 的 user 消息（真正改变注入视图）。所有修复路径
 * 都走这一处，免得两条 append 的字段各自漂移。
 * @param {any} session 会话。
 * @param {readonly number[]} target 被遮蔽的连续节点序号。
 * @param {string} text 说明正文。
 * @param {(seq: number) => number} priceOf 节点价。
 * @returns {void}
 */
function replaceWithMarker(session, target, text, priceOf) {
  session.append('compaction/prune', {
    shadowedRange: { start: target[0], end: target[target.length - 1] },
    shadowedSeqs: [...target],
    shadowedTokenCount: target.reduce((sum, seq) => sum + priceOf(seq), 0),
  })
  session.append('user/message', createRollerMessage(text), {
    surfaceOp: { op: 'replace', startSeq: target[0], endSeq: target[target.length - 1] },
    sourceEventSeqs: [...target],
  })
}

/**
 * 一条工具调用的身份：assistant 里 tool-call 块的 id，和 tool/result 里
 * `message.source.callId`（适配器发 wire 时用 `message.toolCallId`，二者同值）。
 * @param {any} message 消息。
 * @returns {string} callId，读不到时为空串。
 */
function resultCallId(message) {
  return String(message?.source?.callId ?? message?.toolCallId ?? '')
}

/**
 * 只读审计：按 dsh-llm-deepseek 适配器真实的 wire 规则重放整段表面，找出第一处会
 * 让请求被拒的地方。规则逐条对齐适配器（不是「全局 callId 配对」那套更严的近似）：
 *
 * - 组装：`tool` 结果并入 `user`；相邻同角色的 wire 消息**合并**；空的 user/assistant
 *   消息被跳过（assistant 空内容在 deriveEventMessage 里也会变成 null）；system 与
 *   developer 不进 `messages`，所以不影响 pending。
 * - 每条 assistant 消息**无条件重置** pending（同一消息里 callId 重复才算错）。
 * - 合并后的 user 消息处理完其中的 tool_result 之后，pending 必须为空。
 * - 结尾 pending 必须为空。
 *
 * 注意：因为相邻 user 会合并，「助手调用 → 说明消息 → 工具结果」其实是合法的，
 * 只有「整段都没有对应结果」才会被拒——修复时要按这个语义判断，别误删。
 * @param {any} session 会话。
 * @param {readonly number[]} seqs 表面节点序号。
 * @returns {{ kind: 'orphan'|'unanswered'|'tail'|'duplicate', seq?: number, seqs: number[], callIds: string[], detail: string } | null} 第一处违规，配平时为 null。
 */
export function auditHistory(session, seqs) {
  /** @type {Map<string, number>} callId → 发起它的 assistant 节点序号 */
  let pending = new Map()
  /** 当前是否正在一条还没结束的 wire user 消息里（连续的 user/tool 节点）。 */
  let inUser = false
  /** 把 pending 里剩下的调用收成一条违规。 */
  const unanswered = (/** @type {'unanswered'|'tail'} */ kind, /** @type {number|undefined} */ seq) => {
    const callIds = [...pending.keys()]
    return {
      kind,
      ...seq === undefined ? {} : { seq },
      seqs: [...new Set(pending.values())],
      callIds,
      detail: `有 ${callIds.length} 个工具调用没有结果记录（${callIds.join(', ')}）`,
    }
  }
  for (const seq of seqs) {
    const event = eventOf(session, seq)
    if (event === undefined || event === null) continue
    const type = event.type
    if (type !== 'assistant/message' && type !== 'user/message' && type !== 'tool/result') continue
    const message = event.data?.message
    const content = Array.isArray(message?.content) ? message.content : []
    if (type === 'assistant/message') {
      // 空助手消息不进注入视图，也就不重置 pending。
      if (content.length === 0) continue
      if (inUser) {
        // 又遇到助手消息，说明上一条合并后的 user wire 消息已经结束。
        if (pending.size > 0) return unanswered('unanswered', seq)
        inUser = false
      }
      const ids = content.filter((/** @type {any} */ block) => block?.type === 'tool-call')
        .map((/** @type {any} */ block) => String(block?.id ?? ''))
      if (new Set(ids).size !== ids.length) {
        return {
          kind: 'duplicate',
          seq,
          seqs: [seq],
          callIds: ids,
          detail: `seq ${seq} 的同一条助手消息里 callId 重复`,
        }
      }
      pending = new Map(ids.map(id => [id, seq]))
      continue
    }
    if (type === 'tool/result') {
      const callId = resultCallId(message)
      if (!pending.delete(callId)) {
        return {
          kind: 'orphan',
          seq,
          seqs: [seq],
          callIds: [callId],
          detail: `seq ${seq} 的工具结果 ${callId || '(空 id)'} 找不到对应的调用记录`,
        }
      }
      inUser = true
      continue
    }
    // user/message：role 不是 user 的（例如被误写成 tool 的）仍按 user 并入 wire。
    if (content.length === 0) continue
    inUser = true
  }
  if (pending.size > 0) return unanswered('tail', undefined)
  return null
}

/**
 * 把审计结果换算成一段可以整段遮蔽的表面节点区间。
 * @param {{ kind: string, seq?: number, seqs: number[] }} finding 审计结果。
 * @param {any} session 会话。
 * @param {readonly number[]} seqs 表面节点序号。
 * @param {number} head 头部永久保留区之后的第一个下标。
 * @returns {{ start: number, end: number } | null} 区间下标；修不了时为 null。
 */
function brokenRunFor(finding, session, seqs, head) {
  const anchorSeq = finding.kind === 'orphan' || finding.kind === 'duplicate'
    ? finding.seq
    : Math.min(...finding.seqs)
  if (anchorSeq === undefined) return null
  let start = seqs.indexOf(anchorSeq)
  if (start < 0) return null
  if (start < head) start = head
  // 调用与它后面那串结果必须一起走，否则会留下新的孤立结果。
  let end = start
  while (end + 1 < seqs.length && typeOfNode(session, seqs[end + 1]) === 'tool/result') end += 1
  return { start, end }
}

/**
 * 首载清洗只对每个会话对象做一次。热载插件后当前进程里的会话对象会再洗一遍，
 * 正好把已经被旧版本写坏的老会话救回来。
 * @type {WeakSet<object>}
 */
const sanitizedSessions = new WeakSet()

/**
 * 首次加载时把已有历史清洗一遍：老会话里可能残留「有结果没调用」「有调用没结果」
 * 的段，供应商每一步都会拒，而滚动边界修正只看切点、救不了这种落在历史里的坏段。
 *
 * 幂等：只动第一处能定位的违规，修完重新审一遍，最多 8 轮；每次都用说明消息整段
 * 替换（原始记录仍留在会话日志里，界面照旧能回看）。
 * @param {any} ctx 插件上下文。
 * @param {any} session 会话。
 * 结尾还挂着一个没结果的调用时不在这里补：那通常是一步正在跑（或框架自己的崩溃收口
 * 还没补完），插件抢先补结果会打乱它。只记 report.tail 交给调用方展示。
 * @returns {{ nodes: number, orphans: number, dangling: number, violations: number, tail: boolean, ok: boolean }} 清洗结果。
 */
export function sanitizeSession(ctx, session) {
  /** @type {{ nodes: number, orphans: number, dangling: number, violations: number, tail: boolean, ok: boolean }} */
  const report = { nodes: 0, orphans: 0, dangling: 0, violations: 0, tail: false, ok: true }
  const measured = ctx.tokenMeter.measure(session)
  const nodes = measured?.nodes ?? []
  report.nodes = nodes.length
  if (nodes.length === 0) return report
  const price = new Map(nodes.map((/** @type {any} */ node) => [node.seq, node.heuristicTokens]))
  /** @param {number} seq */
  const priceOf = seq => price.get(seq) ?? 0
  for (let round = 0; round < 8; round += 1) {
    const seqs = [...session.surface.nodes]
    let head = 0
    while (head < seqs.length - 1 && isHeadPinned(typeOfNode(session, seqs[head]))) head += 1
    const finding = auditHistory(session, seqs)
    if (finding === null) break
    if (finding.kind === 'tail') {
      report.tail = true
      break
    }
    report.violations += 1
    const run = brokenRunFor(finding, session, seqs, head)
    if (run === null) break
    const target = seqs.slice(run.start, run.end + 1)
    if (target.length === 0) break
    const text
      = finding.kind === 'orphan'
        ? `[滚动上下文] 这里有 ${target.length} 条工具结果找不到对应的调用记录，已把它们移出上下文，`
          + '会话可以继续；原始记录仍保存在会话日志里。'
        : `[滚动上下文] 这里有 ${target.length} 条消息里的工具调用没有留下结果记录，`
          + '已把它们移出上下文以避免请求被拒绝，会话可以继续；原始记录仍保存在会话日志里。'
    replaceWithMarker(session, target, text, priceOf)
    if (finding.kind === 'orphan') report.orphans += target.length
    else report.dangling += target.length
  }
  report.ok = auditHistory(session, [...session.surface.nodes]) === null
  return report
}

/**
 * 只读诊断：把审计结果变成一句人话，配平时返回 'ok'。给日志和测试用。
 * @param {any} session 会话。
 * @param {readonly number[]} seqs 表面节点序号。
 * @returns {string} 违规描述。
 */
export function diagnoseWire(session, seqs) {
  const finding = auditHistory(session, seqs)
  if (finding === null) return 'ok'
  return `${finding.kind}: ${finding.detail}`
}

/**
 * 请求已被本插件改写过的标记。用 Symbol 挂在请求副本上：副本还会再进一次
 * `llm/stream` 瀑布，但带着这个标记，监听器直接放行——天然防递归。
 */
const STRIPPED_REQUEST = Symbol.for('dsh-context-roller.stripped-request')

/**
 * 从一组注入用的消息里剔掉助手的思考块（`type === 'reasoning'`）。
 *
 * 为什么只能在请求边界改：会话里的助手消息一旦落盘就不能被改写——表面替换要求
 * `sourceEventSeqs` 覆盖全部被遮蔽节点，而 assistant/message 恰恰禁止携带它；
 * 消息投影又会让整条消息退出表面（老会话因此炸过），所以只能在「已经派生好、
 * 正要交给适配器」的这一刻复制一份、把思考块滤掉。
 *
 * 只丢 reasoning，不动 text / tool-call：工具调用与结果的配对关系原样保留，
 * 因此不会引入新的孤儿消息。
 * @param {readonly any[]} messages 派生出来的消息。
 * @returns {{ messages: readonly any[], dropped: number }} 过滤后的消息与被丢掉的块数。
 */
export function stripReasoningBlocks(messages) {
  if (!Array.isArray(messages)) return { messages: [], dropped: 0 }
  let dropped = 0
  let changed = false
  const out = messages.map((message) => {
    if (message === null || typeof message !== 'object') return message
    if (message.role !== 'assistant' || !Array.isArray(message.content)) return message
    const kept = message.content.filter((/** @type {any} */ block) => block?.type !== 'reasoning')
    if (kept.length === message.content.length) return message
    dropped += message.content.length - kept.length
    changed = true
    return { ...message, content: kept }
  })
  return changed ? { messages: out, dropped } : { messages, dropped: 0 }
}

/**
 * 在模型调用边界改写请求：把历史里的思考块从**发给模型**的内容里拿掉。
 *
 * 接在 `llm/stream` 瀑布上（LlmRuntime 每次 dispatch 都经过这里）。请求对象和
 * 消息都被框架深冻结了，改不了，只能造一份副本、标上 {@link STRIPPED_REQUEST}
 * 再调一次 `llm.stream()`：
 *  - 副本会再进一次瀑布，但那时已带标记，直接 `next()`，不会无限递归；
 *  - 会话标题服务在瀑布最前面（`prepend`），它先在**原始**请求上跑完，
 *    所以自动标题不受影响；检查点策略只看 `sessionId`，副本里原样保留；
 *  - 只改发出去的内容，会话日志、界面回看、fork 全都不受影响，开关可以随时来回切。
 *
 * 关于「重派发会重跑瀑布」：排在本监听器**之前**的监听器会在原始请求上跑一遍，
 * 再在副本上跑一遍。本机 DSH（2026-12）只有两个 `llm/stream` 监听器，都不受
 * 影响——标题服务的 `onMainRequest` 第一句就是 `if (!isAgentLoopRequest(options))
 * return`，副本没有 agent-loop 标记，等于空转（`dsh-session-title/src/index.ts`）；
 * 检查点策略把 flush 放在返回的 async generator 里，而我们在原始请求上没有
 * `next()`，那条链根本不会被消费，所以只 flush 一次（`dsh-session-checkpoint-
 * policy/src/index.ts` 的 `afterCheckpoint`）。将来若出现「在监听器体内直接做
 * 副作用」的新监听器，它会跟着跑两次——真遇到再决定是给它加幂等，还是让本插件
 * 只在开关开启时注册。
 * @param {any} ctx 插件上下文。
 * @param {any} config 插件行 config（volatile 引用）。
 * @returns {void}
 */
export function registerReasoningStripper(ctx, config) {
  ctx.on('llm/stream', (/** @type {any} */ options, /** @type {() => any} */ next) => {
    if (options === null || typeof options !== 'object') return next()
    if (options[STRIPPED_REQUEST] === true) return next()
    let current
    try {
      current = resolveConfig(config, readEditorConfig(ctx))
    } catch {
      return next()
    }
    if (!current.stripReasoning) return next()
    let llm
    try {
      llm = typeof ctx.get === 'function' ? ctx.get('llm') : undefined
    } catch {
      return next()
    }
    if (llm === undefined || llm === null || typeof llm.stream !== 'function') return next()
    const stripped = stripReasoningBlocks(options.messages)
    if (stripped.dropped === 0) return next()
    const copy = { ...options, messages: stripped.messages }
    copy[STRIPPED_REQUEST] = true
    lastRun.stripped = { at: Date.now(), messages: stripped.messages.length, blocks: stripped.dropped }
    try {
      return llm.stream(copy)
    } catch (error) {
      // 崩在这里会连累整轮对话；退回原请求，至少还能聊。
      ctx.logger?.warn?.(`${name}: 剥离历史思考失败（${error instanceof Error ? error.message : String(error)}），本次按原文发送`)
      return next()
    }
  })
}

/** 千分位。 */
function formatCount(value) {
  return String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
}

/**
 * 生成替换消息的正文。
 * @param {string} template 文案模板。
 * @param {number} count 移出的节点数。
 * @param {number} tokens 移出的启发式 token 数。
 * @param {number} budget 预算。
 * @returns {string} 正文。
 */
function renderMarker(template, count, tokens, budget) {
  return template
    .replaceAll('{count}', formatCount(count))
    .replaceAll('{tokens}', formatCount(tokens))
    .replaceAll('{budget}', formatCount(budget))
}

/**
 * 构造一条 user 角色的替换消息。
 *
 * 会话层只校验 id / role / source.kind / content，source.kind 是
 * merge-extensible 的生产者标签（这里用 'context-roller'，UI 遇到未知 kind
 * 按普通用户消息渲染）。
 * @param {string} text 正文。
 * @returns {Record<string, unknown>} 可直接 append 的 user/message 数据。
 */
function createRollerMessage(text) {
  return {
    id: randomUUID(),
    role: 'user',
    source: { kind: 'context-roller' },
    content: [{ type: 'text', text }],
  }
}

/**
 * 一条助手消息里思考块的启发式价，口径与 token-meter 的 `estimateContent`
 * 一致（每块 `ceil(text.length / 4) + 4`）。
 *
 * 开启「历史思考不发给模型」后，这些块在请求边界就被拿掉了，实际不再占模型
 * 的上下文窗口；滚动预算如果还按含思考的价格算，就会比实际更早滚动。所以
 * 预算也按剥离后的内容计，两边口径一致。
 * @param {any} session 会话。
 * @param {number} seq 节点事件序号。
 * @returns {number} 该节点里思考块的启发式价；不是助手消息或没有思考块时为 0。
 */
function reasoningTokensOf(session, seq) {
  const event = eventOf(session, seq)
  if (event?.type !== 'assistant/message') return 0
  const message = event.data?.message
  if (message === null || typeof message !== 'object' || !Array.isArray(message.content)) return 0
  let tokens = 0
  for (const block of message.content) {
    if (block?.type === 'reasoning' && typeof block.text === 'string') {
      tokens += Math.ceil(block.text.length / 4) + 4
    }
  }
  return tokens
}

/**
 * 按预算算出要裁掉的前缀，裁剪后立即 append 影子定价与替换事件。
 *
 * 全程同步：measure() 与两次 append() 之间没有 await，所以不会与同一轮里
 * 其他 pre-step 监听器（例如内置压缩）交错，避免拿到过期表面。
 * @param {any} ctx 插件上下文。
 * @param {any} session 会话。
 * @param {{ maxContextTokens: number, keepRecentNodes: number, marker: string, stripReasoning?: boolean }} config 配置。
 * @returns {{ count: number, tokens: number, repaired?: number, repairedOrphans?: number, repairedDangling?: number } | null} 发生滚动时返回规模，否则 null。
 */
export function rollSession(ctx, session, config) {
  const meter = ctx.tokenMeter
  // measure() 是 O(surface)：每步一次，和内置压力显示同量级。
  const measurement = meter.measure(session)
  const nodes = measurement.nodes
  if (nodes.length === 0) return null

  // 开「历史思考不发给模型」时，预算按剥离后的内容算：思考块不再发给模型，
  // 就不该继续占窗口。每节点扣掉它自己思考块的启发式价（token-meter 的
  // heuristicTokens 本来就含这部分），总价也同比扣减。
  /** @type {Map<number, number>} */
  const reasoningPrice = new Map()
  let strippedTotal = 0
  if (config.stripReasoning === true) {
    for (const node of nodes) {
      const saved = reasoningTokensOf(session, node.seq)
      if (saved > 0) {
        reasoningPrice.set(node.seq, saved)
        strippedTotal += saved
      }
    }
  }
  const totalTokens = Math.max(0, measurement.totalTokens - strippedTotal)
  /** 节点在「实际会发出去的内容」里的启发式价。 */
  const pricedNode = (/** @type {any} */ node) =>
    Math.max(0, node.heuristicTokens - (reasoningPrice.get(node.seq) ?? 0))
  /** 同上，但用路由价（超支量按路由价累加）。 */
  const pricedRoute = (/** @type {any} */ node) =>
    Math.max(0, routeTokens(node) - (reasoningPrice.get(node.seq) ?? 0))

  // 头部保留：系统提示词 / 工具通知。
  let head = 0
  while (head < nodes.length - 1 && isHeadPinned(typeOfNode(session, nodes[head].seq))) head += 1

  const seqs = nodes.map(node => node.seq)
  const price = new Map(nodes.map(node => [node.seq, pricedNode(node)]))
  // 先按 callId 修一遍配对：结果没有调用的、调用没有结果的，两类都会被拒绝。
  // 坏掉的历史已经写进日志，不修的话每一步都会再坏一次，所以这一步放在预算
  // 判断之前，跟超不超预算无关。
  const fixed = repairToolPairing(session, seqs, head, seq => price.get(seq) ?? 0)
  const repairedBefore = fixed.orphans + fixed.dangling
  if (repairedBefore > 0) {
    return { count: 0, tokens: 0, repaired: repairedBefore, repairedOrphans: fixed.orphans, repairedDangling: fixed.dangling }
  }

  if (totalTokens <= config.maxContextTokens) return null

  // 尾部保留：至少 keepRecentNodes 个最新节点不动。
  const limit = nodes.length - Math.min(config.keepRecentNodes, nodes.length)
  if (limit <= head) return null

  // 从既有的最旧一条开始累加，直到补上超出的部分。累加用路由价：超支量
  // `totalTokens` 是路由价汇总，用启发式价去补会算错该切多少（框架的
  // compaction-basic 选范围时也只读 `nodes[].tokens`）。
  const excess = totalTokens - config.maxContextTokens
  let cut = head
  let freed = 0
  while (cut < limit && freed < excess) {
    freed += pricedRoute(nodes[cut])
    cut += 1
  }

  // 边界修正：切点必须落在「工具配对平衡」的位置——保留段的第一条之前不能有待应
  // 答的调用跨过，否则被滚掉的那段里有开了没关的调用，或者保留段开头出现没有
  // 主人的结果，供应商都会拒绝整次请求（DeepSeek：
  // "Messages tool result has no matching call"）。
  //
  // 这里读的是按 callId 算出来的平衡表（同框架 `tool-pairing` 的
  // `toolPairingBalancedBefore`，`compaction-basic` 选范围用的也是它）。
  // 判据不能用「保留段第一条是不是 tool/result」：一条助手消息可以一次开多个调
  // 用，并行结果的最后一个并不紧跟在助手消息后面，按类型判会切错。
  const pairing = scanToolPairing(session, seqs)
  while (cut > head && pairing.cutBalanced[cut] !== true) cut -= 1

  if (cut <= head) return null

  const shadowed = nodes.slice(head, cut)
  const startSeq = shadowed[0].seq
  const endSeq = shadowed[shadowed.length - 1].seq
  const shadowedSeqs = shadowed.map(node => node.seq)
  // 影子定价必须用固定启发式价（heuristicTokens），折叠用同一套价格。
  const shadowedTokenCount = shadowed.reduce((sum, node) => sum + pricedNode(node), 0)
  const shadowedRouteTokenCount = shadowed.reduce((sum, node) => sum + pricedRoute(node), 0)
  const message = createRollerMessage(
    renderMarker(config.marker, shadowed.length, shadowedTokenCount, config.maxContextTokens),
  )

  // 收益检查：说明消息自己也占 token。切掉的整段如果不比它贵，切完压力一点
  // 没降，下一步会算出同一个区间——于是每步重写一条新说明消息，事件无限增长、
  // prompt 缓存每步失效，而上下文永远收不进去（尾巴单独超预算时必然如此）。
  // 框架的 compaction-basic 在这种情况直接抛错；这里选择停手，警告一次。
  const markerTokens = estimateTokens(meter, message)
  if (markerTokens >= shadowedRouteTokenCount) {
    if (!stalled.has(session)) {
      stalled.add(session)
      ctx.logger?.warn?.(
        `${name}: 会话 ${session.id} 的保留段自己就装满了预算`
        + `（当前 ${formatCount(totalTokens)} tokens，预算 ${formatCount(config.maxContextTokens)}），`
        + '再滚也没有收益，本次停手；请调大预算、调小 keepRecentNodes，或开个新会话',
      )
    }
    return null
  }
  stalled.delete(session)

  session.append('compaction/prune', {
    shadowedRange: { start: startSeq, end: endSeq },
    shadowedSeqs,
    shadowedTokenCount,
  })
  session.append('user/message', message, {
    surfaceOp: { op: 'replace', startSeq, endSeq },
    sourceEventSeqs: shadowedSeqs,
  })

  // 切完再自查一次：跨 step 的滚动最容易切在「调用 + 结果」的配对中间，
  // 这一次就算漏了，也在这里把它抹平，不让会话卡死在下一步。
  // 注意上面两条 append 已经落盘：这里失败只影响自查，不能说「本次不裁剪」。
  let repairedAfter = 0
  let repairedOrphans = 0
  let repairedDangling = 0
  try {
    const check = repairSession(ctx, session)
    repairedOrphans = check.orphans
    repairedDangling = check.dangling
    repairedAfter = repairedOrphans + repairedDangling
  } catch (error) {
    ctx.logger?.warn?.(
      `${name}: 滚动后的配对自查失败（${error instanceof Error ? error.message : String(error)}），`
      + '已写入的滚动仍然生效',
    )
  }

  return {
    count: shadowed.length,
    tokens: shadowedTokenCount,
    repaired: repairedAfter,
    repairedOrphans,
    repairedDangling,
  }
}


/**
 * 汇报当前会话的用量与预算。
 *
 * 开启「历史思考不发给模型」时，思考块不算进窗口占用（与滚动预算同一口径），
 * 这样这里显示的余量才和真正发出去的请求对得上。
 * @param {any} ctx 插件上下文。
 * @param {any} session 会话。
 * @param {{ enabled: boolean, maxContextTokens: number, stripReasoning?: boolean }} config 生效配置。
 * @returns {{ kind: 'success', text: string }} 结果。
 */
function statusResult(ctx, session, config) {
  const measurement = ctx.tokenMeter.measure(session)
  let stripped = 0
  if (config.stripReasoning === true) {
    for (const node of measurement.nodes) stripped += reasoningTokensOf(session, node.seq)
  }
  const total = Math.max(0, measurement.totalTokens - stripped)
  const budget = config.maxContextTokens
  const state = config.enabled ? '开启' : '暂停'
  const reasoning = config.stripReasoning ? '历史思考不发送' : '历史思考照常发送'
  const verdict = !config.enabled
    ? '裁剪已暂停，不做任何替换'
    : total > budget
      ? `超出 ${formatCount(total - budget)} tokens，下一个模型步之前会滚动`
      : `还有 ${formatCount(budget - total)} tokens 余量`
  return {
    kind: 'success',
    text: `${name}：${state}｜本会话 ${formatCount(total)} tokens，`
      + `${formatCount(measurement.nodes.length)} 个表面节点｜预算 ${formatCount(budget)}｜${reasoning}｜${verdict}`,
  }
}

/**
 * 把改动写回插件行 config。走框架的 configEditor：volatile 字段原地更新，
 * 不重启插件；同时落进 profile 的 patch 文件，重启后还在。
 * @param {any} ctx 插件上下文。
 * @param {Record<string, unknown>} patch 要改的字段。
 * @returns {Promise<void>} 写完 resolve。
 */
async function persist(ctx, patch) {
  const entry = ctx?.fiber?.entry
  const editor = typeof ctx?.get === 'function' ? ctx.get('configEditor') : undefined
  if (entry === undefined || editor === undefined || typeof editor.edit !== 'function') {
    throw new Error('当前 profile 不支持写插件配置，请到「设置 → 插件 → 滚动上下文窗口」里改')
  }
  await editor.edit(entry, (/** @type {Record<string, unknown>} */ current) => ({ ...current, ...patch }))
}

/**
 * 处理 `/roller` 的一行参数。
 * @param {any} ctx 插件上下文。
 * @param {any} invocation 命令调用（含 agent / rawInput）。
 * @param {any} config 插件行的 config（volatile 引用，可直接读最新值）。
 * @returns {Promise<{ kind: 'success' | 'error', text: string }>} 结果。
 */
async function runCommand(ctx, invocation, config) {
  const args = String(invocation.rawInput ?? '').trim()
  const lower = args.toLowerCase()
  const session = invocation.agent?.session
  const current = resolveConfig(config, readEditorConfig(ctx))

  if (args.length === 0 || lower === 'status') {
    return statusResult(ctx, session, current)
  }

  /** @type {Record<string, unknown>} */
  let patch
  const speak = /^(?:think|thinking|reasoning)(?:\s+(on|off))?$/.exec(lower)
  if (speak !== null) {
    const value = speak[1] === undefined ? !current.stripReasoning : speak[1] === 'on'
    patch = { stripReasoning: value }
    try {
      await persist(ctx, patch)
    } catch (error) {
      return { kind: 'error', text: `${name}: 保存失败（${error instanceof Error ? error.message : String(error)}）` }
    }
    return {
      kind: 'success',
      text: value
        ? `${name}: 已开启，之后发给模型的历史消息不再包含思考过程（会话记录原样保留，随时可关）`
        : `${name}: 已关闭，历史思考过程会照原样发给模型`,
    }
  }
  if (lower === 'off' || lower === 'on') {
    patch = { enabled: lower === 'on' }
  } else if (lower === 'default' || lower === 'reset') {
    patch = { enabled: true, maxContextTokens: DEFAULTS.maxContextTokens }
  } else {
    try {
      patch = { enabled: true, maxContextTokens: parseTokens(args, '/roller 的参数') }
    } catch {
      return { kind: 'error', text: USAGE }
    }
  }

  try {
    await persist(ctx, patch)
  } catch (error) {
    return { kind: 'error', text: `${name}: 保存失败（${error instanceof Error ? error.message : String(error)}）` }
  }

  const next = resolveConfig(config, readEditorConfig(ctx))
  if (lower === 'off') return { kind: 'success', text: `${name}: 已暂停，不再替换任何会话（历史保持在原处）` }
  if (lower === 'on') return { kind: 'success', text: `${name}: 已恢复，按 ${formatCount(next.maxContextTokens)} tokens 预算滚动上下文` }
  return {
    kind: 'success',
    text: `${name}: 每会话预算已设为 ${formatCount(next.maxContextTokens)} tokens，所有会话立即生效`,
  }
}

/**
 * 注册 `/roller`，让预算可以当场调，不必重载插件。
 * @param {any} ctx 插件上下文。
 * @param {any} config 插件行的 config。
 */
function registerCommand(ctx, config) {
  const warn = (/** @type {string} */ text) => ctx.logger?.warn?.(text)
  const definition = {
    definitionId: 'dsh-context-roller',
    name: 'roller',
    description: '查看或调整滚动上下文窗口的 token 预算',
    input: { hint: '500k / 1.5m / off / on / default' },
    handler: (/** @type {any} */ invocation) => runCommand(ctx, invocation, config),
  }
  try {
    ctx.inject(['commands'], (/** @type {any} */ inner) => {
      try {
        if (typeof inner.effect === 'function') inner.effect(() => inner.commands.register(definition))
        else inner.commands.register(definition)
      } catch (error) {
        warn(`${name}: 注册 /roller 失败（${error instanceof Error ? error.message : String(error)}）`)
      }
    })
  } catch (error) {
    warn(`${name}: 拿不到 commands 服务（${error instanceof Error ? error.message : String(error)}），预算只能改插件行配置`)
  }
}

/**
 * 挂载插件。
 * @param {any} ctx Cordis 上下文。
 * @param {Record<string, unknown> | undefined} config 插件行的 config。
 */
/** 设置页读写用的 HTTP 接口路径（root-relative，浏览器/桌面桥都按同源可达）。 */
const API_PATH = '/context-roller/api'

/** 接口请求体上限：只收几个标量字段，几百字节足够。 */
const API_BODY_LIMIT = 8192

/** 回环主机名别名，三个写法指向同一台机器的同一个端口。 */
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * 判断 `host[:port]` 是不是本机回环地址。
 * @param {unknown} authority Host 头。
 * @returns {boolean} 是回环才 true。
 */
function isLoopbackAuthority(authority) {
  if (typeof authority !== 'string' || authority === '') return false
  try {
    return LOOPBACK_HOSTNAMES.has(new URL(`http://${authority}`).hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * 同源校验：服务只绑本机回环，所以 Host 必须是回环；带 Origin 时还必须是回环
 * 或宿主自己的 `dsh-app://` 协议（桌面端页面跑在自定义协议下，同源必然不等于 Host）。
 * @param {any} request node 请求。
 * @returns {boolean} 可信才 true。
 */
function isTrustedRequest(request) {
  if (!isLoopbackAuthority(request?.headers?.host)) return false
  const origin = request?.headers?.origin
  // 原生客户端（桌面桥）转发时不带 Origin，能省略它的本来就能伪造任意值。
  if (origin === undefined || origin === '') return true
  try {
    const url = new URL(origin)
    return LOOPBACK_HOSTNAMES.has(url.hostname.toLowerCase()) || url.protocol === 'dsh-app:'
  } catch {
    return false
  }
}

/**
 * 读完请求体并解析成 JSON（空体当 `{}`）。
 * @param {any} request node 请求。
 * @returns {Promise<Record<string, unknown>>} 解析结果。
 */
async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > API_BODY_LIMIT) throw new Error('请求体太大')
    chunks.push(buffer)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  return text === '' ? {} : JSON.parse(text)
}

/**
 * 当前配置快照：既给设置页回显，也告诉它能不能写。
 * @param {any} ctx 插件上下文。
 * @param {any} config 插件行 config（volatile 引用）。
 * @returns {Record<string, unknown>} 快照。
 */
function snapshotConfig(ctx, config) {
  const current = resolveConfig(config, readEditorConfig(ctx))
  let writable = false
  try {
    writable = typeof ctx.get('configEditor')?.edit === 'function' && ctx.fiber?.entry !== undefined
  } catch {
    writable = false
  }
  return {
    config: {
      enabled: current.enabled,
      maxContextTokens: current.maxContextTokens,
      keepRecentNodes: current.keepRecentNodes,
      marker: current.marker,
      stripReasoning: current.stripReasoning,
    },
    defaults: { ...DEFAULTS, marker: DEFAULT_MARKER },
    writable,
    lastRun,
  }
}

/**
 * 把接口收到的 JSON 收敛成允许改的几个字段，越界直接抛错交给调用方回 400。
 * @param {Record<string, unknown>} body 请求体。
 * @returns {Record<string, unknown>} 待写入的 patch。
 */
function sanitizePatch(body) {
  /** @type {Record<string, unknown>} */
  const patch = {}
  if (body.enabled !== undefined) {
    if (typeof body.enabled !== 'boolean') throw new Error('enabled 必须是 true 或 false')
    patch.enabled = body.enabled
  }
  if (body.maxContextTokens !== undefined) {
    const tokens = parseTokens(body.maxContextTokens, 'maxContextTokens')
    if (tokens < 1000 || tokens > 10000000) throw new Error('预算必须是 1000 到 10000000 之间的整数')
    patch.maxContextTokens = tokens
  }
  if (body.keepRecentNodes !== undefined) {
    const recent = Number(body.keepRecentNodes)
    if (!Number.isInteger(recent) || recent < 0 || recent > 100) throw new Error('保留条数必须是 0 到 100 之间的整数')
    patch.keepRecentNodes = recent
  }
  if (body.marker !== undefined) {
    if (typeof body.marker !== 'string' || body.marker.trim() === '') throw new Error('说明文案必须是非空字符串')
    patch.marker = body.marker
  }
  if (body.stripReasoning !== undefined) {
    if (typeof body.stripReasoning !== 'boolean') throw new Error('stripReasoning 必须是 true 或 false')
    patch.stripReasoning = body.stripReasoning
  }
  return patch
}

/**
 * 写回响应。
 * @param {any} response node 响应。
 * @param {number} status 状态码。
 * @param {unknown} value 响应体。
 * @returns {void}
 */
function sendJson(response, status, value) {
  response.writeHead(status, {
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  })
  response.end(JSON.stringify(value))
}

/**
 * 在宿主 web server 上挂 `/context-roller/api`：GET 读配置，POST 改配置。
 * `webServer` 是可选依赖——纯终端 profile 里没有它，插件照常工作（只是没有设置页）。
 * @param {any} ctx 插件上下文。
 * @param {any} config 插件行 config（volatile 引用）。
 * @returns {void}
 */
function mountHttpApi(ctx, config) {
  const attach = (/** @type {any} */ webServer) => {
    if (webServer === undefined || webServer === null || typeof webServer.register !== 'function') {
      return undefined
    }
    return webServer.register({
      kind: 'prefix',
      path: API_PATH,
      handler: async (/** @type {any} */ request, /** @type {any} */ response) => {
        if (!isTrustedRequest(request)) {
          sendJson(response, 403, { error: 'untrusted origin' })
          return
        }
        if (request.method === 'GET' || request.method === 'HEAD') {
          sendJson(response, 200, snapshotConfig(ctx, config))
          return
        }
        if (request.method !== 'POST') {
          sendJson(response, 405, { error: 'method not allowed' })
          return
        }
        /** @type {Record<string, unknown>} */
        let patch
        try {
          patch = sanitizePatch(await readJsonBody(request))
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) })
          return
        }
        try {
          if (Object.keys(patch).length > 0) await persist(ctx, patch)
        } catch (error) {
          sendJson(response, 501, { error: error instanceof Error ? error.message : String(error) })
          return
        }
        sendJson(response, 200, snapshotConfig(ctx, config))
      },
    })
  }

  const immediate = typeof ctx?.get === 'function' ? ctx.get('webServer') : undefined
  if (immediate !== undefined && immediate !== null) {
    ctx.effect(() => attach(immediate), `${name}: http`)
    return
  }
  // webServer 晚到（或在子上下文里才可见）时再挂，不阻塞插件本体。
  // `get` 没有注入要求，所以这里始终从插件自己的 ctx 取服务。
  if (typeof ctx?.inject === 'function') {
    ctx.inject(['webServer'], () => {
      ctx.effect(() => attach(ctx.get('webServer')), `${name}: http`)
    })
  }
}

/**
 * 插件入口。
 * @param {any} ctx 插件上下文。
 * @param {any} config 插件行 config（volatile 引用）。
 * @returns {void}
 */
export function apply(ctx, config) {
  const warn = (/** @type {string} */ text) => ctx.logger?.warn?.(text)
  const initial = resolveConfig(config, readEditorConfig(ctx))
  diag(`APPLY v2026-12-07-C enabled=${initial.enabled} budget=${initial.maxContextTokens} stripReasoning=${initial.stripReasoning}`)

  if (!initial.enabled) {
    ctx.logger?.info?.(`${name}: 已在配置里关闭，不裁剪任何会话`)
  } else {
    ctx.logger?.info?.(
      `${name}: 每个会话只注入最新 ${initial.maxContextTokens} tokens，更早的内容滚动出窗口`,
    )
  }

  // 每一步调用模型之前检查一次：pre-step 发生在本轮新消息入库、请求组装之前，
  // 所以这里写入的替换事件会立刻反映到同一步的 deriveMessages()。
  ctx.on('agent/pre-step', ({ agent, signal }, next) => {
    if (!signal.aborted) {
      // 留一份「这一轮到底跑没跑」的痕迹，排查时不用翻日志。
      lastRun.tick = Date.now()
      try {
        // 每步重读：volatile 引用 + configEditor 原始行，设置页改完下一步就按新预算裁。
        const current = resolveConfig(config, readEditorConfig(ctx))
        lastRun.flags = { enabled: current.enabled, stripReasoning: current.stripReasoning }
        // 首次加载清洗：老会话的历史里可能残留「有结果没调用 / 有调用没结果」的段，
        // 那是应用启动前就写坏的，之后每一步都会被供应商拒；先在注入前清掉一遍。
        // 每个会话只做一次（WeakSet），避免每步重复 measure 和重复写替换事件。
        if (!sanitizedSessions.has(agent.session)) {
          sanitizedSessions.add(agent.session)
          const washed = sanitizeSession(ctx, agent.session)
          diag(
            `SANITIZE session=${agent.session.id} nodes=${washed.nodes} violations=${washed.violations}`
            + ` orphans=${washed.orphans} dangling=${washed.dangling} tail=${washed.tail} ok=${washed.ok}`,
          )
          if (!washed.ok && !washed.tail) {
            warn(`${name}: 会话 ${agent.session.id} 的历史清洗后仍有工具配对问题，可能在更早的段里`)
          } else if (washed.violations > 0) {
            ctx.logger?.info?.(
              `${name}: 会话 ${agent.session.id} 首次加载清洗，移出 ${washed.orphans} 条无主结果、`
              + `${washed.dangling} 条无结果调用（原记录仍在会话日志里）`,
            )
          }
        }
        // 先修工具配对，这一步与开关无关：已经被供应商拒绝的会话，光把滚动关掉
        // 是不会自己好的——坏掉的历史已经写进日志，每一步都会再拒一次，所以
        // `/roller off` 之后照样要能救活。开着滚动时由 rollSession 顺带修（它本来
        // 就要量一次表面），关着的时候这里单独量一次，两条路每步都只 measure 一次。
        const report = (orphans, dangling) => {
          lastRun.roll = { at: Date.now(), session: agent.session.id, count: orphans + dangling, tokens: 0 }
          ctx.logger?.info?.(
            `${name}: 会话 ${agent.session.id} 修复工具配对，移出 ${orphans} 条没有调用记录的工具结果`
            + `、${dangling} 条没有结果记录的调用（原记录仍在会话日志里）`,
          )
        }
        if (current.enabled) {
          const rolled = rollSession(ctx, agent.session, current)
          if (rolled !== null && rolled.repaired) {
            report(rolled.repairedOrphans, rolled.repairedDangling)
          } else if (rolled !== null) {
            lastRun.roll = { at: Date.now(), session: agent.session.id, count: rolled.count, tokens: rolled.tokens }
            ctx.logger?.info?.(
              `${name}: 会话 ${agent.session.id} 移出 ${rolled.count} 条消息（约 ${rolled.tokens} tokens）`,
            )
          }
        } else {
          const fixed = repairSession(ctx, agent.session)
          if (fixed.orphans > 0 || fixed.dangling > 0) report(fixed.orphans, fixed.dangling)
        }
      } catch (error) {
        // 裁剪失败绝不打断对话：记录后照常继续这一步。
        lastRun.error = {
          at: Date.now(),
          message: error instanceof Error ? error.message : String(error),
        }
        warn(`${name}: 滚动上下文失败（${lastRun.error.message}），本次不裁剪`)
      }
    }
    return next()
  })

  registerCommand(ctx, config)
  registerReasoningStripper(ctx, config)
  mountHttpApi(ctx, config)
}
