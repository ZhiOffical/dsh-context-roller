# 滚动上下文窗口（Context roller）

一个会话不用换窗口也能一直聊下去：它把**最新 N 个 token** 留在模型的视野里，更早的对话滚动出上下文窗口。

和「压缩摘要」不同，它不摘要、不调用模型、不改写内容——只是把最早的一截从**注入**里摘掉。被摘掉的消息**仍然完整留在会话日志里**（可回放、可 fork、可以在会话记录里翻），只是不再进入模型的 prompt。

## 安装

```bash
dsh plugin --profile desktop add dsh-context-roller
还没有 npm 包时，直接从仓库装：

bash


dsh plugin --profile desktop add https://github.com/ZhiOffical/dsh-context-roller

## 行为

- 每次调用模型之前（`agent/pre-step`）检查一次当前注入压力。
- 从**最新一条**往上累计，累计到 `maxContextTokens` 为止；超过这条线的更早消息整段移出窗口。
- 移出的位置放一条说明消息，告诉模型「更早的 X 条消息已移出窗口」，避免模型以为自己漏看了什么。
- 系统提示词、工具增删通知永远不滚出；**切点一定落在工具配对平衡的位置**——保留段里不会出现没有对应调用的工具结果，也不会出现没有结果的工具调用（否则请求会被直接拒掉，见下）。
- 切了也没用的时候会停手：如果保留段自己就装满了预算（比如刚读了个超大文件），替换消息不比它便宜，插件就不动它，只记一条警告，而不是每一步都重写一遍说明消息。
- 裁剪失败只记一条警告，绝不打断对话。

## 调预算

两种方式，改完都是**下一步就生效**，不用重载插件、不用重启。

**设置页**（推荐）：设置 → 滚动上下文窗口。整页是我们自己画的（这一版 DSH 的设置外壳没有「按 schema 自动生成插件页」这回事，只给插槽），五个字段：启用滚动、每会话预算、至少保留最新几条、替换说明的文案、历史思考是否发给模型。读写都走官方设置接口，改完立即生效，同时落进 profile 的 patch 文件。

> 装好或升级插件后**要刷新一次页面**（客户端那一半是随页面加载的）。之后改配置不需要再刷新。

**斜杠命令**（在当前会话里顺手调）：

| 命令 | 作用 |
| --- | --- |
| `/roller` | 看当前状态：本会话多少 token、预算多少、还剩多少余量 |
| `/roller 300k` | 把每会话预算改成 30 万（也认 `500000`、`1.5m`） |
| `/roller off` / `/roller on` | 暂停 / 恢复裁剪（暂停时历史原样保留） |
| `/roller think on` / `think off` | 控制历史思考过程是否发给模型（不带参数=取反） |
| `/roller default` | 把预算复位成默认的 10 万 |

命令走的是和设置页同一份配置（插件行的 `config`），两边永远一致，不会出现「页面上显示 30 万、实际按 50 万裁」这种事。

## 配置

写在插件行的 `config` 里，设置页改的就是这里（也可以直接编辑 `cordis.patch.yml`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxContextTokens` | `100000` | 注入预算。数字，或 `"100k"` / `"1m"` 这类写法。从最新一条往前累计到这个数为止。要按你的模型窗口给：10 万适合 128k 的模型，1m 的模型可以给到 `800k`。 |
| `keepRecentNodes` | `1` | 最新多少个消息节点绝对不滚出（`1` = 至少保住当前这一轮）。 |
| `enabled` | `true` | 关掉后完全不动任何会话。 |
| `marker` | 见下 | 替换消息的文案，可用 `{count}` `{tokens}` `{budget}` 占位。 |
| `stripReasoning` | `false` | 开启后，发给模型的历史消息里不再包含思考过程（只影响注入，不改会话记录），这些思考块也不再计入窗口占用。 |

默认文案：

```
[上下文窗口滚动] 为把上下文控制在 {budget} tokens 以内，更早的 {count} 条消息（约 {tokens} tokens）已移出当前上下文窗口，不再注入模型。以下是它们之后的内容。
```

## 怎么实现的

用框架自己的「影子定价 + 表面替换」协议，和内置的 `dsh-compaction-tool-result-pruner` / `dsh-compaction-basic` 是同一套：

1. `ctx.tokenMeter.measure(session)` 拿到当前表面的逐节点定价（`nodes[].tokens` 路由价 / `heuristicTokens` 启发式价）；
2. 从尾部往前累加**路由价**，算出要移出的前缀——超支量 `totalTokens` 是路由价汇总，两边必须同一单位；影子定价仍用启发式价，和内置压缩一致；
3. `session.append('compaction/prune', { shadowedRange, shadowedSeqs, shadowedTokenCount })` —— log-only 的影子定价，让 token 统计能 O(1) 扣减；
4. 紧接着同步 `session.append('user/message', 说明消息, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs })` —— 真正改写模型看到的历史。

因为 `deriveMessages()` 是在请求组装时按 surface 推导的，而 pre-step 发生在那之前，所以同一步的请求里就能看到裁剪结果。

## 首次加载清洗

早期版本的滑动裁剪可能在会话历史里留下「工具结果没有对应调用」或「调用没有对应结果」的段——那是在应用启动之前就写坏的，之后每一步请求都会被供应商拒（`DeepSeek Messages tool result has no matching call`）。切点修正只看切点，救不了这种落在历史中段的坏段。

所以插件在**第一次遇到某个会话**时（每个会话对象只做一次，记在 `WeakSet` 里）先做一遍只读审计，再修：

1. `auditHistory()` 逐条重放表面，完全按供应商适配器的 wire 规则判：`tool` 并入 `user`、相邻同角色合并、空 user/assistant 跳过；遇到 assistant 无条件重置「未应答调用」集合；合并后的 user 消息处理完其中的工具结果后集合必须为空；结尾也必须为空。第一处违规就返回 `orphan`（结果找不到调用）/ `unanswered`（调用没有结果）/ `duplicate`（同一消息里 callId 重复）/ `tail`（结尾还没结果）。
2. 对 `orphan` / `unanswered` / `duplicate`，把整段（调用所在的助手消息 + 紧跟的那串工具结果）用一条说明消息 replace 掉；原始事件仍留在会话日志里，界面照旧能回看。
3. 每次最多修 8 轮，修完再审计一遍；结果写一行 `SANITIZE session=… nodes=… violations=… orphans=… dangling=… ok=…` 到诊断日志。

`tail`（结尾还挂着一个没结果的调用）**故意不修**：那通常是一步正在跑、结果还在路上，或者是框架自己的崩溃收口还没补完；插件抢着补结果会打乱正在执行的一轮，这部分继续交给 `dsh-session/repair`。

## 忽略历史思考（请求边界）

「历史思考不发给模型」不是改写历史，而是在请求离开进程之前把思考块拿掉：插件监听 `llm/stream`，开关开着时复制一份请求，滤掉 assistant 消息里的 `reasoning` 块，给副本打上进程内标记后重新派发；带标记的副本再进监听器时直接放行，所以不会递归。原请求、会话日志、界面回看、fork 都不变，随时开关都行。

为什么不从会话侧改：`assistant/message` 不能带 `sourceEventSeqs`，而 surface replace 又必须用它覆盖全部被遮蔽节点——两条规则叠加，历史助手消息在 DSH 里无法被合法改写。消息投影是唯一入口，但它会让节点退出 surface（见上一节），所以也不能用。

限制：只作用于 agent loop 自己发出的请求（带 `markAgentLoopRequest` 标记）；别的插件手工拼的请求不会被改写。思考块拿掉后，供应商那边的「思考延续」也随之中断，回答质量可能略降——这是省 token 的代价。

**预算口径**：开关开着时，滚动预算和 `/roller` 显示的用量也按剥离后的内容算——助手消息里的思考块不再计入窗口占用（按 token-meter 同样的启发式 `ceil(字符数 / 4) + 4` 估算）。否则会出现「开着忽略思考、却还是因为思考块提前滚动」的怪事。关掉开关即恢复原口径。

**关于重派发**：副本会从头再走一遍 `llm/stream` 瀑布，所以排在插件之前的监听器会多经过一次。本机 DSH 只有两个：会话标题服务（`prepend`，`onMainRequest` 第一句就按 `isAgentLoopRequest` 放行未标记的副本，不会重复生成标题）和检查点策略（flush 写在返回的 async generator 里，而原请求那条链没被消费，所以只 flush 一次）。将来若装了「在监听器体内直接做副作用」的插件，它可能每个请求跑两次——真遇到时给那份插件加幂等，或只在开启时注册本监听器。

## 边界与限制

- **预算必须小于模型的真实上下文窗口**。它管的是「你愿意给多少」，不是「模型能吃多少」；给 500k 而模型只有 128k，供应商会先报错。
- 被滚掉的那一段，在按 surface 渲染的界面里会收成一条说明消息；原始事件永远留在会话日志（JSONL）里，可回放、可 fork。
- 滚出去的内容不会再自动回来。需要时可以在会话记录里翻，或重新贴给模型。
- 每次滚动都会改变 prompt 前缀，供应商的 prompt 缓存前缀随之失效（滚动本身很便宜：不调模型、只写两个事件）。
- 和内置的自动压缩可以共存：两者都用 surface 替换，谁先谁后都会重新量一遍表面（本机 profile 的 patch 里没有单独开启 `compaction-basic` 的行）。
- 说明消息的 `source.kind` 是 `context-roller`；聊天界面遇到未知来源按普通用户消息渲染。
- **切点必须落在工具配对平衡处**：每个工具结果都要有对应的调用，反过来每个调用也要有结果，否则整次请求被拒（DeepSeek 报 `Messages tool result has no matching call`；校验在客户端适配器里就做，还会报 `tool calls need immediate results`）。配对**按 `source.callId` 算**，和框架 `@deepseek-ai/dsh-compaction/tool-pairing` 同一套规则——不能看「相邻事件是不是 assistant 消息」：一条助手消息可以一次开多个调用（并行工具调用），调用和结果之间也可以隔着工具增删通知、inbox 消息等别的事件。插件切之前先按 callId 算好平衡表、把切点退到平衡位置；每一步开始还会扫一遍表面，把历史遗留的「结果没有调用」或「调用没有结果」的那一小段换成说明消息，所以已经坏掉的会话可以自动恢复，不用新建窗口，`/roller off` 之后也照样会修。
- **调用还是表面最后一条时不动手**：那可能正是当前这一步、结果还在路上，收口交给框架自己的 `dsh-session/repair`，插件抢着改会擦掉正在执行的一轮。
- **预算压得太狠会丢掉当前任务**：窗口里只剩下说明消息 + 最近几轮，模型可能不记得最初要做什么。留够余量，或者把 `keepRecentNodes` 调大。
- **预算比单条消息还小时，插件会停手**：一条工具结果自己就超过预算时，切掉别的也腾不出空间，插件不再反复重写说明消息，只在日志里警告一次（提示调大预算或调小 `keepRecentNodes`）。这时候该开新会话，而不是继续聊。
- **第一次试建议开个新会话**，先 `/roller 20k` 聊几句看它滚，确认观感对了再调回大预算——别在正在进行的会话里直接试。
- **历史思考块默认照原样发送**：打开 `stripReasoning`（或 `/roller think on`）后才会在请求边界拿掉；会话记录里的 reasoning 永远不会被改写（DSH 也不允许）。

## 搭配记忆插件（建议）

滚动只做一件事：把最早的一截从**注入**里摘掉。它不负责记住滚出去的东西——消息还在日志里，模型却看不见了。

所以建议同时装一个记忆类插件，让窗口外的事仍然能被召回：

- `billion-context`：把长会话压成摘要，仍在同一条会话里往下聊；
- `engramory` / `dsh-auto-memory` / 记忆涌现：把对话写成可检索的本地记忆，需要时再取回来。

两者不打架：滚动管「这一轮给模型看什么」，记忆插件管「以前发生过什么、怎么找回来」。滚动从不删日志，记忆插件读的正是日志与档案。只装滚动不装记忆，你会得到一条永远聊得下去、但只记得最近几十轮的会话。

## 打不开的会话

有些更早的会话会被 DSH 直接拒之门外，报的是 `sourceEventSeqs must densely contain non-negative safe integers` 之类——那是旧版滚动实现把 `sourceEventSeqs` 写成了嵌套数组（`[[9,12]]`），日志本身读不出来，插件根本没机会加载。这种情况只能离线改文件：

```bash
node tools/repair-session.mjs <会话目录>/session.v4.jsonl.zstd --dry-run   # 先看要改哪几条
node tools/repair-session.mjs <会话目录>/session.v4.jsonl.zstd             # 真改，原文件备份为 .bak
```

它只重算每个 `replace` 事件的 `sourceEventSeqs`（用实际被遮蔽的表面节点），不改别的内容；改完先 `foldSurface` 能读、配对审计通过再装回去。

## 文件

- `index.js`：插件本体（Host 端，只用 `node:*` 内置模块 + 配置 schema 用的 `@deepseek-ai/schemastery`）。
- `tools/repair-session.mjs`：离线修坏掉的会话日志（只修 `sourceEventSeqs`）。
- `lib/client.js`：浏览器端一半。手写的 client bundle（`window.__ModuleLoader__.load`），往设置面板注册「滚动上下文窗口」页；只 require `react`，读写走插件自己在宿主上挂的 `/context-roller/api`。
- `cordis.patch.yml`：bundle 补丁，插入 `context-roller` 行。
- `tests/roll.test.mjs`：离线自检，`node tests/roll.test.mjs`，用假 Session 驱动真实的 `apply()`，覆盖裁剪、幂等、按 callId 配对（并行调用、调用与结果之间夹事件）、两类配对损坏的自愈、关闭开关时仍自愈、切点配对、设置页改值、`/roller` 命令、按路由价定裁多少、切不动时停手、首载清洗（孤儿结果 / 不抢结尾悬空调用 / 只洗一次）、不再注册消息投影、忽略思考（请求边界剥离、不递归、关着时放行）等 32 个场景。
- `tests/client.test.mjs`：浏览器端的装载自检，`node tests/client.test.mjs`，用 vm 造一个假外壳，确认 bundle 能被模块加载器接手、能注册插槽、字典和注入面都对、清单里的客户端依赖都真实存在。
- `locale/*.json`：Plugins 页面里的标题与描述。
- `icon.svg`：插件图标。
