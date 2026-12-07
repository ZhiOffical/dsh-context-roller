/**
 * context-roller 的最小集成测试：用假的 Session / tokenMeter / configEditor
 * 驱动真实的 apply()，验证预算裁剪、边界修正、热改配置和 /roller 命令。
 *
 * 跑法：node tests/roll.test.mjs
 */

import assert from 'node:assert/strict'
import { apply, auditHistory, Config, name, scanToolPairing, stripReasoningBlocks } from '../index.js'

let passed = 0
const failures = []

/**
 * @param {string} label
 * @param {() => void | Promise<void>} fn
 */
async function test(label, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ok  ${label}`)
  } catch (error) {
    failures.push({ label, error })
    console.log(`FAIL  ${label}`)
    console.log(`      ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** 每个对话节点固定 100 tokens；system/message 免费。 */
const COST = 100

/** 会进入 surface 的事件类型；其余（compaction/* 等）只进日志。 */
const SURFACE_TYPES = new Set([
  'system/message',
  'developer/message',
  'user/message',
  'assistant/message',
  'tool/result',
])

/**
 * 表面节点的价：system/message 0，其余 COST。
 * @param {any} session
 * @param {number} seq
 */
function costOf(session, seq) {
  return session.eventAt(seq)?.type === 'system/message' ? 0 : COST
}

/**
 * 造一个够真的会话：surface 是 seq 顺序表，append() 按 surfaceOp 折叠，
 * 事件按 seq 存在一个数组里。
 * @param {{ kinds: string[] }} options
 */
function createSession({ kinds, data = [] }) {
  /** @type {{ seq: number, type: string, data: any }[]} */
  const events = []
  /** @type {number[]} */
  const surface = []
  for (const [index, kind] of kinds.entries()) {
    events.push({ seq: events.length + 1, type: kind, data: data[index] ?? {} })
    surface.push(events.length)
  }

  const session = {
    id: 'session-1',
    surface: { nodes: surface },
    events,
    eventAt(/** @type {number} */ seq) {
      return events[seq - 1]
    },
    append(/** @type {string} */ type, /** @type {any} */ data, /** @type {any} */ opts) {
      const seq = events.length + 1
      events.push({ seq, type, data, surface: opts })
      const op = opts?.surfaceOp
      if (op !== undefined && op.op === 'replace') {
        const from = surface.indexOf(op.startSeq)
        const to = surface.indexOf(op.endSeq)
        assert.ok(from >= 0 && to >= from, `replace 落空：${op.startSeq}-${op.endSeq}`)
        // 照抄 dsh-session 的两条硬规矩，免得写错到线上才发现。
        if (type === 'assistant/message' && opts?.sourceEventSeqs !== undefined) {
          throw new Error('assistant/message embeds its source stream and cannot carry sourceEventSeqs')
        }
        const shadowed = surface.slice(from, to + 1)
        if (type !== 'assistant/message') {
          const cited = new Set(opts?.sourceEventSeqs ?? [])
          const missing = shadowed.filter(seq => !cited.has(seq))
          assert.equal(missing.length, 0, `sourceEventSeqs 漏了 ${missing.join(', ')}`)
        }
        surface.splice(from, to - from + 1, seq)
      } else if (SURFACE_TYPES.has(type)) {
        surface.push(seq)
      }
      return events[seq - 1]
    },    /** tokenMeter.measure 的替身：按 surface 求和，路由价与启发式价可分别指定。 */
    measure() {
      const nodes = surface.map((seq) => {
        const data = session.eventAt(seq)?.data
        return {
          seq,
          tokens: data?.tokens ?? costOf(session, seq),
          heuristicTokens: data?.heuristicTokens ?? costOf(session, seq),
        }
      })
      return { nodes, totalTokens: nodes.reduce((sum, node) => sum + node.tokens, 0) }
    },
  }
  return session
}

/**
 * 一份「活的」配置：字段都是 volatile 引用（get()），configEditor 把改动写回
 * 同一份 store —— 和框架里 updateVolatile 原地更新 volatile 单元一致。
 * @param {Record<string, unknown>} [initial]
 */
function createConfig(initial = {}) {
  const store = { enabled: true, maxContextTokens: 500000, keepRecentNodes: 1, marker: '已移出 {count} 条（约 {tokens} tokens）', stripReasoning: false, ...initial }
  /** @type {Record<string, { get: () => unknown }>} */
  const refs = {}
  for (const key of Object.keys(store)) refs[key] = { get: () => store[key] }
  const editor = {
    /** @type {any[]} */
    edits: [],
    /**
     * @param {any} entry
     * @param {(current: Record<string, unknown>) => Record<string, unknown>} change
     */
    async edit(entry, change) {
      this.edits.push(entry)
      Object.assign(store, change({ ...store }))
    },
  }
  return { store, refs, editor }
}

/**
 * 假 ctx：记下 pre-step 监听器和注册的 /roller 命令。
 * @param {{ config: any, editor: any }} deps
 */
function createCtx({ config, editor }) {
  /** @type {((payload: any, next: () => any) => any)[]} */
  const listeners = []
  /** @type {((options: any, next: () => any) => any)[]} */
  const streamListeners = []
  /** @type {any[]} */
  const llmCalls = []
  /** @type {any} */
  let command
  /** @type {any} */
  let projection
  /** @type {string[]} */
  const warnings = []
  const ctx = {
    tokenMeter: {
      measure: (/** @type {any} */ session) => session.measure(),
      // 说明消息是纯文本，按字符数粗估（真实 meter 的 estimateMessage 同义）。
      estimateMessage: (/** @type {any} */ message) =>
        Math.ceil(String(message?.content?.[0]?.text ?? '').length / 2),
    },
    logger: {
      info() {},
      warn(/** @type {string} */ text) {
        warnings.push(text)
      },
    },
    fiber: { entry: { id: 'include:context-roller' } },
    effect(/** @type {any} */ register) {
      return register()
    },
    get(/** @type {string} */ service) {
      if (service === 'configEditor') return editor
      if (service === 'sessions') {
        // 插件不该再碰消息投影：注册 assistant/message 的投影会让它整条退出表面。
        return {
          registerMessageProjection(/** @type {any} */ candidate) {
            projection = candidate
            return () => {}
          },
        }
      }
      if (service === 'llm') {
        // 插件在 llm/stream 里重派发请求；这里记下来给测试断言。
        return {
          stream(/** @type {any} */ options) {
            llmCalls.push(options)
            return (async function* () {})()
          },
        }
      }
      return undefined
    },
    on(/** @type {string} */ event, /** @type {any} */ fn) {
      if (event === 'agent/pre-step') listeners.push(fn)
      if (event === 'llm/stream') streamListeners.push(fn)
    },
    inject(/** @type {string[]} */ _deps, /** @type {any} */ fn) {
      fn({
        commands: {
          register(/** @type {any} */ definition) {
            command = definition
            return () => {}
          },
        },
        effect(/** @type {any} */ register) {
          return register()
        },
      })
    },
  }
  return {
    ctx,
    warnings,
    /** 跑一步 pre-step。 */
    async step(/** @type {any} */ session) {
      for (const listener of listeners) {
        await listener({ agent: { session }, signal: { aborted: false } }, () => ({ kind: 'enter' }))
      }
    },
    /** 调 /roller。 */
    async roll(/** @type {string} */ rawInput, /** @type {any} */ session) {
      assert.ok(command !== undefined, '/roller 没有注册')
      return command.handler({ commandId: 'roller', agent: { session }, rawInput, attachments: [], signal: undefined })
    },
    get command() {
      return command
    },
    get projection() {
      return projection
    },
    get listenerCount() {
      return listeners.length
    },
    /**
     * 派发一次 llm/stream：返回监听器的返回值，以及下游（next）有没有被调用。
     * 语义照抄 cordis waterfall：某个监听器返回非 undefined 就不再往下走。
     * @param {any} options
     */
    async stream(options) {
      let downstreamCalled = false
      const next = () => {
        downstreamCalled = true
        return { kind: 'downstream' }
      }
      let value
      for (const listener of streamListeners) {
        value = await listener(options, next)
        if (value !== undefined) break
      }
      return { value, downstreamCalled }
    },
    get llmCalls() {
      return llmCalls
    },
    get streamListenerCount() {
      return streamListeners.length
    },
  }
}

/**
 * 造一条带工具调用的助手消息事件数据（真实形状：content 里有 tool-call 块）。
 * @param {string[]} callIds
 */
function assistantCalls(callIds, turn = 1, step = 1) {
  return {
    turn,
    step,
    message: {
      id: `a-${callIds.join('-')}`,
      role: 'assistant',
      content: callIds.map(id => ({ type: 'tool-call', id, name: 't', arguments: {} })),
    },
  }
}

/**
 * 造一条工具结果事件数据（真实形状：source.callId 指向调用）。
 * @param {string} callId
 */
function toolResult(callId, turn = 1, step = 1) {
  return {
    turn,
    step,
    message: {
      id: `r-${callId}`,
      role: 'tool',
      toolCallId: callId,
      source: { kind: 'tool', callId },
      content: [{ type: 'text', text: 'ok' }],
    },
  }
}

/**
 * 表面是否按 callId 配平：没有无主人的结果，也没有没结果的调用。
 * @param {any} session
 */
function pairingState(session) {
  const scan = scanToolPairing(session, [...session.surface.nodes])
  return {
    orphans: scan.orphans.reduce((sum, run) => sum + (run.end - run.start + 1), 0),
    open: scan.open.length,
  }
}

console.log(`${name} 测试`)

await test('导出 Config schema，五个字段都能在设置页改', () => {
  const json = Config.toJSON()
  // schemastery 的 toJSON() 是 { uid, refs }：根节点在 refs[uid]。
  const root = json.refs?.[json.uid] ?? json
  assert.equal(root.type, 'object')
  const fields = root.dict ?? root.properties ?? {}
  for (const key of ['enabled', 'maxContextTokens', 'keepRecentNodes', 'marker', 'stripReasoning']) {
    assert.ok(Object.hasOwn(fields, key), `缺少字段 ${key}`)
  }
})

await test('没超预算时不动会话', async () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: Array.from({ length: 5 }, () => 'user/message') })
  await harness.step(session)
  assert.equal(session.events.length, 5, '不该 append 任何事件')
})

await test('超预算时把最旧的一段换成一条说明消息', async () => {
  const { refs, editor } = createConfig({ maxContextTokens: 1000, keepRecentNodes: 1 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: Array.from({ length: 30 }, () => 'user/message') })
  await harness.step(session)

  const appended = session.events.slice(30)
  assert.deepEqual(appended.map(event => event.type), ['compaction/prune', 'user/message'])
  const prune = appended[0].data
  assert.equal(prune.shadowedSeqs.length, 20, '3000 - 1000 = 2000，要移出 20 条')
  assert.equal(prune.shadowedTokenCount, 2000)
  assert.equal(prune.shadowedRange.start, 1)
  assert.equal(prune.shadowedRange.end, 20)
  assert.match(appended[1].data.content[0].text, /20 条/)
  assert.equal(appended[1].data.source.kind, 'context-roller')
  assert.equal(appended[1].data.role, 'user')
  assert.equal(session.surface.nodes.length, 11, '一条说明 + 保留的最新 1 条')
  // 影子定价事件也占一个 seq，所以替换消息是 32。
  assert.equal(appended[0].seq, 31)
  assert.equal(session.surface.nodes[0], 32)
})

await test('头部 system/message 永远留在最前面', async () => {
  const { refs, editor } = createConfig({ maxContextTokens: 400, keepRecentNodes: 0 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: ['system/message', ...Array.from({ length: 10 }, () => 'user/message')] })
  await harness.step(session)
  const prune = session.events.find(event => event.type === 'compaction/prune')
  assert.ok(prune !== undefined, '应该裁剪')
  assert.equal(prune.data.shadowedRange.start, 2, '从 system 之后开始裁')
  assert.equal(session.surface.nodes[0], 1, 'system 还在第 0 位')
})

await test('保留段首不能是无主人的 tool/result', async () => {
  const { refs, editor } = createConfig({ maxContextTokens: 1200, keepRecentNodes: 0 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const kinds = [
    ...Array.from({ length: 10 }, () => 'user/message'),
    'assistant/message',
    ...Array.from({ length: 5 }, () => 'tool/result'),
    ...Array.from({ length: 10 }, () => 'user/message'),
  ]
  const session = createSession({ kinds })
  await harness.step(session)
  const firstKept = session.surface.nodes[1]
  assert.notEqual(session.eventAt(firstKept)?.type, 'tool/result', '保留段的第一条不能是 tool/result')
})

await test('边界落在工具配对中间时，把整组调用与结果一起留下', async () => {
  // 真实踩过的坑：DeepSeek 会说 "Messages tool result has no matching call"。
  const { refs, editor } = createConfig({ maxContextTokens: 2100, keepRecentNodes: 1 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const kinds = [
    ...Array.from({ length: 9 }, () => 'user/message'),
    'assistant/message',
    'tool/result',
    ...Array.from({ length: 20 }, () => 'user/message'),
  ]
  const data = new Array(kinds.length)
  data[9] = assistantCalls(['c1'])
  data[10] = toolResult('c1')
  const session = createSession({ kinds, data })
  await harness.step(session)
  const nodes = [...session.surface.nodes]
  const firstKept = nodes[1]
  assert.equal(session.eventAt(firstKept)?.type, 'assistant/message', 'assistant 必须和它的 tool/result 一起保留')
  assert.equal(session.eventAt(nodes[2])?.type, 'tool/result', 'tool/result 紧跟在 assistant 后面')
  assert.deepEqual(pairingState(session), { orphans: 0, open: 0 }, '滚动后表面必须配平')
})

await test('并行工具调用：切点不能落在同一组多个结果的中间', async () => {
  // 一条助手消息一次开 3 个调用，结果是连续 3 条 tool/result——最后一个并不紧跟
  // 在助手消息后面。按「相邻事件类型」判配对会切错，这正是把会话搞坏的原始 bug。
  const { refs, editor } = createConfig({ maxContextTokens: 1600, keepRecentNodes: 0 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const kinds = [
    ...Array.from({ length: 8 }, () => 'user/message'),
    'assistant/message',
    'tool/result',
    'tool/result',
    'tool/result',
    ...Array.from({ length: 8 }, () => 'user/message'),
  ]
  const data = new Array(kinds.length)
  data[8] = assistantCalls(['c1', 'c2', 'c3'])
  data[9] = toolResult('c1')
  data[10] = toolResult('c2')
  data[11] = toolResult('c3')
  const session = createSession({ kinds, data })
  await harness.step(session)
  assert.deepEqual(pairingState(session), { orphans: 0, open: 0 }, '并行调用滚动后仍要配平')
  const seqs = [...session.surface.nodes]
  const scan = scanToolPairing(session, seqs)
  assert.equal(scan.cutBalanced[1], true, '说明消息之后的切点必须平衡')
})

await test('调用与结果之间夹着别的事件时，仍按 callId 配对不误判', async () => {
  // 助手消息和结果之间插入 developer/message（工具增删）与 user/message（inbox），
  // 旧判据会认为结果没有主人，把它连同内容一起删掉。
  const { refs, editor } = createConfig({ maxContextTokens: 1200, keepRecentNodes: 0 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const kinds = [
    ...Array.from({ length: 8 }, () => 'user/message'),
    'assistant/message',
    'developer/message',
    'tool/result',
    ...Array.from({ length: 6 }, () => 'user/message'),
  ]
  const data = new Array(kinds.length)
  data[8] = assistantCalls(['c1'])
  data[9] = { message: { id: 'dev', role: 'developer', content: [{ type: 'text', text: '工具变更' }] } }
  data[10] = toolResult('c1')
  const session = createSession({ kinds, data })
  await harness.step(session)
  assert.deepEqual(pairingState(session), { orphans: 0, open: 0 }, '不应把配好的一对误判成孤立')
  const survived = [...session.surface.nodes].filter(seq => session.eventAt(seq)?.type === 'tool/result')
  assert.equal(survived.length, 1, '结果本身被保留，没有被当成孤立内容删掉')
})

await test('结果没有调用的会话自动修好', async () => {
  const { refs, editor } = createConfig({ maxContextTokens: 500000 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: ['system/message', 'tool/result', 'tool/result', 'user/message'] })
  await harness.step(session)
  const types = [...session.surface.nodes].map(seq => session.eventAt(seq)?.type)
  assert.deepEqual(types, ['system/message', 'user/message', 'user/message'], '两条孤立结果被换成一条说明消息')
  assert.deepEqual(pairingState(session), { orphans: 0, open: 0 })
})

await test('调用没有结果的会话自动修好（已坏会话可恢复）', async () => {
  // 上一版误删结果留下的形态：助手消息还挂着没应答的调用，适配器直接拒绝整次请求
  // （"DeepSeek Messages tool calls need immediate results"）。
  const { refs, editor } = createConfig({ maxContextTokens: 500000 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({
    kinds: ['system/message', 'user/message', 'assistant/message', 'user/message'],
    data: [undefined, undefined, assistantCalls(['c1', 'c2']), undefined],
  })
  await harness.step(session)
  const appended = session.events.slice(4)
  assert.deepEqual(appended.map(event => event.type), ['compaction/prune', 'user/message'], '按影子定价 + 替换的成对协议写')
  assert.deepEqual(appended[0].data.shadowedSeqs, [3], '只把出问题的那条助手消息移出')
  assert.equal(appended[1].data.source.kind, 'context-roller')
  const types = [...session.surface.nodes].map(seq => session.eventAt(seq)?.type)
  assert.deepEqual(types, ['system/message', 'user/message', 'user/message', 'user/message'], '其后的正常对话原样保留')
  assert.deepEqual(pairingState(session), { orphans: 0, open: 0 }, '修完就配平')
  // 幂等：再走一步不该重复写事件。
  const before = session.events.length
  await harness.step(session)
  assert.equal(session.events.length, before, '已经配平就不再写事件')
})

await test('悬空调用后面已有的结果一起收掉，不留新的孤立结果', async () => {
  // 一条助手消息开了 3 个调用，只有前 2 个结果在表面上。留着这 2 条结果，切点
  // 修完会变成「结果没有调用」，所以要连着助手消息一起移出。
  const { refs, editor } = createConfig({ maxContextTokens: 500000 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({
    kinds: ['system/message', 'assistant/message', 'tool/result', 'tool/result', 'user/message'],
    data: [undefined, assistantCalls(['c1', 'c2', 'c3']), toolResult('c1'), toolResult('c2'), undefined],
  })
  await harness.step(session)
  const types = [...session.surface.nodes].map(seq => session.eventAt(seq)?.type)
  assert.deepEqual(types, ['system/message', 'user/message', 'user/message'])
  assert.deepEqual(pairingState(session), { orphans: 0, open: 0 })
})

await test('关闭滚动时照样修复已坏的会话', async () => {
  // 止血手段不能只是 /roller off —— 坏掉的历史已经写进日志，关掉裁剪不会自己好。
  const { refs, editor } = createConfig({ maxContextTokens: 500000, enabled: false })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: ['system/message', 'tool/result', 'user/message'] })
  await harness.step(session)
  const types = [...session.surface.nodes].map(seq => session.eventAt(seq)?.type)
  assert.deepEqual(types, ['system/message', 'user/message', 'user/message'], '开关关着也会把孤立结果换掉')
  assert.deepEqual(pairingState(session), { orphans: 0, open: 0 })
})

await test('调用还是表面最后一条时不抢先补结果', async () => {
  // pre-step 可能正好卡在同一步里，结果还在路上，这时候补会和真结果撞车。
  const { refs, editor } = createConfig({ maxContextTokens: 500000 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({
    kinds: ['system/message', 'user/message', 'assistant/message'],
    data: [undefined, undefined, assistantCalls(['c1'])],
  })
  await harness.step(session)
  assert.equal(session.events.length, 3, '最后一条是调用方时不动')
})


await test('设置页改预算后，下一步就用新值（不重启插件）', async () => {
  const { refs, store, editor } = createConfig({ maxContextTokens: 500000 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)

  const session = createSession({ kinds: Array.from({ length: 3 }, () => 'user/message') })
  await harness.step(session)
  assert.equal(session.events.length, 3, '预算大，不动')

  store.maxContextTokens = 150 // 模拟设置页写入 volatile 单元
  await harness.step(session)
  assert.equal(session.events.length, 5, '改成 150 之后，300 tokens 会超，应该滚动')
})

await test('/roller 300k 解析单位并写回插件行 config', async () => {
  const { refs, store, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: Array.from({ length: 5 }, () => 'user/message') })

  const result = await harness.roll('300k', session)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /300,000/)
  assert.equal(store.maxContextTokens, 300000)
  assert.equal(editor.edits.length, 1, '应该走 configEditor 写回插件行')
})

await test('/roller 300 之后立刻按新预算裁', async () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: Array.from({ length: 5 }, () => 'user/message') })

  await harness.roll('300', session)
  await harness.step(session)
  assert.equal(session.events.length, 7, '500 tokens 超过 300，应该滚动')
})

await test('/roller off 暂停、/roller on 恢复', async () => {
  const { refs, store, editor } = createConfig({ maxContextTokens: 100 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: Array.from({ length: 5 }, () => 'user/message') })

  assert.equal((await harness.roll('off', session)).kind, 'success')
  assert.equal(store.enabled, false)
  await harness.step(session)
  assert.equal(session.events.length, 5, '暂停时不动')

  assert.equal((await harness.roll('on', session)).kind, 'success')
  assert.equal(store.enabled, true)
  await harness.step(session)
  assert.equal(session.events.length, 7, '恢复后按 100 预算裁')
})

await test('/roller default 复位到默认预算', async () => {
  const { refs, store, editor } = createConfig({ maxContextTokens: 300 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: ['user/message'] })
  assert.equal((await harness.roll('default', session)).kind, 'success')
  assert.equal(store.maxContextTokens, 100000)
})

await test('/roller 不带参数只报告状态，不写配置、不碰会话', async () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: Array.from({ length: 3 }, () => 'user/message') })
  const result = await harness.roll('', session)
  assert.equal(result.kind, 'success')
  assert.match(result.text, /500,000/)
  assert.equal(editor.edits.length, 0)
  assert.equal(session.events.length, 3)
})

await test('/roller 非法参数报错且不改配置', async () => {
  const { refs, store, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: ['user/message'] })
  const result = await harness.roll('lots', session)
  assert.equal(result.kind, 'error')
  assert.equal(store.maxContextTokens, 500000)
})

await test('配置非法时抛错而不是静默乱裁', async () => {
  const { refs, editor } = createConfig({ keepRecentNodes: -1 })
  const harness = createCtx({ config: refs, editor })
  assert.throws(() => apply(harness.ctx, refs), /keepRecentNodes/)
})

await test('只有一个 pre-step 监听器、一个 llm/stream 监听器、一条 /roller 命令', async () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  assert.equal(harness.listenerCount, 1)
  assert.equal(harness.streamListenerCount, 1)
  assert.equal(harness.command.name, 'roller')
})

await test('按路由价补足超支量，而不是启发式价', async () => {
  // 10 条各 1000 路由价 / 10 启发式价：预算 8500，只该切 2 条（2000）。
  // 用启发式价去补会一路切到 9 条，白丢 7 条内容。
  const { refs, editor } = createConfig({ maxContextTokens: 8500, keepRecentNodes: 1 })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const kinds = Array.from({ length: 10 }, () => 'user/message')
  const data = kinds.map(() => ({ tokens: 1000, heuristicTokens: 10 }))
  const session = createSession({ kinds, data })
  await harness.step(session)
  const prune = session.events.find(event => event.type === 'compaction/prune')
  assert.ok(prune !== undefined, '应该裁剪')
  assert.equal(prune.data.shadowedSeqs.length, 2, '2000 路由价已经补上 1500 的超支')
})

await test('切了也没用的时候停手，不每步重写说明消息', async () => {
  // 最新一条自己 4000 tokens，预算 2500：第一次还能把前面 5 条滚掉，之后
  // 只剩「说明消息 + 那条」——再切就是把说明消息换成一条同样贵的说明消息，
  // 压力一点不降。旧实现会每步追加两条事件、每步打断 prompt 缓存。
  const { refs, editor } = createConfig({ maxContextTokens: 2500, keepRecentNodes: 1, marker: 'x'.repeat(200) })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const kinds = Array.from({ length: 6 }, () => 'user/message')
  const data = kinds.map((_, index) => (index === 5 ? { tokens: 4000, heuristicTokens: 4000 } : {}))
  const session = createSession({ kinds, data })

  await harness.step(session)
  assert.equal(session.events.length, 8, '第一步应该滚掉前面 5 条')
  const settled = session.events.length

  await harness.step(session)
  await harness.step(session)
  assert.equal(session.events.length, settled, '装不下的时候不该再追加事件')
  assert.ok(harness.warnings.some(text => /装满了预算/.test(text)), '应该警告一次')
})

await test('不再注册消息投影（投影会让助手节点整条消失，工具结果随之失去配对）', () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  assert.equal(harness.projection, undefined, '不能再注册 assistant/message 的消息投影')
})

await test('首载清洗：孤儿工具结果第一次加载就被移出', async () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({
    kinds: ['user/message', 'assistant/message', 'tool/result', 'tool/result', 'user/message'],
    data: [{}, assistantCalls(['a']), toolResult('a'), toolResult('b'), {}],
  })

  await harness.step(session)

  assert.equal(auditHistory(session, [...session.surface.nodes]), null, '清洗后应当没有配对问题')
  const marker = session.events.find(event => event.type === 'user/message'
    && event.surface?.surfaceOp?.op === 'replace')
  assert.ok(marker !== undefined, '应当写一条替换说明消息')
  assert.deepEqual(marker.surface.surfaceOp, { op: 'replace', startSeq: 4, endSeq: 4 }, '只换掉孤儿结果那一条')
  const text = marker.data.content[0].text
  assert.match(text, /找不到对应的调用/)
})

await test('首载清洗不抢结尾的悬空调用（可能是一步还在跑，交给框架收口）', async () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({
    kinds: ['user/message', 'assistant/message'],
    data: [{}, assistantCalls(['only'])],
  })

  await harness.step(session)

  assert.equal(session.events.length, 2, '结尾未应答的调用不该被插件替换掉')
  assert.ok(harness.warnings.every(text => !/失败|问题/.test(text)), '不该报错或报剩余问题')
})

await test('首载清洗每个会话只做一次，之后各步不再追加事件', async () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({
    kinds: ['user/message', 'assistant/message'],
    data: [{}, assistantCalls(['only'])],
  })

  await harness.step(session)
  const settled = session.events.length
  await harness.step(session)
  await harness.step(session)
  assert.equal(session.events.length, settled, '同一个会话不该反复清洗')
})

await test('stripReasoningBlocks 只拿掉助手消息里的思考块，工具调用原样保留', () => {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    { role: 'assistant', content: [
      { type: 'reasoning', text: '想一想' },
      { type: 'tool-call', id: 'c1', name: 't', arguments: {} },
    ] },
    { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: 'ok' }] },
  ]
  const result = stripReasoningBlocks(messages)
  assert.equal(result.dropped, 1)
  assert.deepEqual(result.messages[1].content.map(block => block.type), ['tool-call'])
  assert.equal(result.messages[0], messages[0], '没有思考块的消息原样复用')
  assert.equal(messages[1].content.length, 2, '不改原数组')
})

await test('/roller think on 打开、think off 关闭，不带参数取反', async () => {
  const { refs, editor, store } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const session = createSession({ kinds: ['user/message'] })

  assert.equal((await harness.roll('think on', session)).kind, 'success')
  assert.equal(store.stripReasoning, true)
  assert.equal((await harness.roll('think off', session)).kind, 'success')
  assert.equal(store.stripReasoning, false)
  assert.equal((await harness.roll('thinking', session)).kind, 'success')
  assert.equal(store.stripReasoning, true)
})

await test('忽略思考：开关开着时请求里的历史思考块被拿掉，且不递归', async () => {
  const { refs, editor } = createConfig({ stripReasoning: true })
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const messages = [
    { role: 'assistant', content: [
      { type: 'reasoning', text: '想一想' },
      { type: 'tool-call', id: 'c1', name: 't', arguments: {} },
    ] },
  ]
  const first = await harness.stream({ model: 'deepseek', sessionId: 'session-1', messages })
  assert.equal(first.downstreamCalled, false, '重派发时不该再把原请求交给下游')
  assert.equal(harness.llmCalls.length, 1, '重派发一次')
  const sent = harness.llmCalls[0]
  assert.deepEqual(sent.messages[0].content.map(block => block.type), ['tool-call'])
  assert.equal(sent.model, 'deepseek', '其余字段原样带上')
  assert.equal(sent.sessionId, 'session-1', '检查点策略靠 sessionId 生效，副本必须保留')
  assert.equal(messages[0].content.length, 2, '原请求不被改动')

  // 副本带标记再进来时直接放行，避免无限重派发。
  const second = await harness.stream(sent)
  assert.equal(second.downstreamCalled, true)
  assert.equal(harness.llmCalls.length, 1)
})

await test('忽略思考：开关关着时请求原样交给下游', async () => {
  const { refs, editor } = createConfig()
  const harness = createCtx({ config: refs, editor })
  apply(harness.ctx, refs)
  const messages = [
    { role: 'assistant', content: [{ type: 'reasoning', text: '想一想' }, { type: 'text', text: '好' }] },
  ]
  const result = await harness.stream({ model: 'deepseek', messages })
  assert.equal(result.downstreamCalled, true)
  assert.equal(harness.llmCalls.length, 0)
})

await test('开启「历史思考不发给模型」后，思考块不再占用滚动预算', async () => {
  // 5 条各 1000 tokens，其中 3 条助手消息各带约 1004 tokens 的思考块。
  // 预算 2000：关着时 5000 超支、要滚；开着时思考块不算占用，剩 1988，不滚。
  const build = () => createSession({
    kinds: ['user/message', 'assistant/message', 'assistant/message', 'assistant/message', 'user/message'],
    data: [
      { tokens: 1000, heuristicTokens: 1000 },
      ...Array.from({ length: 3 }, () => ({
        tokens: 1000,
        heuristicTokens: 1000,
        message: {
          id: 'a',
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'x'.repeat(4000) },
            { type: 'text', text: '好' },
          ],
        },
      })),
      { tokens: 1000, heuristicTokens: 1000 },
    ],
  })

  const off = createConfig({ maxContextTokens: 2000, keepRecentNodes: 1 })
  const offHarness = createCtx({ config: off.refs, editor: off.editor })
  apply(offHarness.ctx, off.refs)
  const offSession = build()
  await offHarness.step(offSession)
  assert.ok(offSession.events.some(event => event.type === 'compaction/prune'), '关着时按原价滚动')

  const on = createConfig({ maxContextTokens: 2000, keepRecentNodes: 1, stripReasoning: true })
  const onHarness = createCtx({ config: on.refs, editor: on.editor })
  apply(onHarness.ctx, on.refs)
  const onSession = build()
  await onHarness.step(onSession)
  assert.equal(onSession.events.length, 5, '开着时思考块不计入占用，不该滚动')
})

if (failures.length > 0) {
  console.error(`\n${failures.length} 个测试失败`)
  process.exit(1)
}
console.log(`\n全部通过（${passed}）`)
