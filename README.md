# 滚动上下文窗口（Context roller）

一个会话不用换窗口，也能一直聊下去。

开启后你会惊讶的发现以前提示让你换新对话的窗口又可以使用了。

先说清楚它不摘要、不调模型。因此不会额外花费你的token。它只把超出预算大小的部分，从注入里摘掉。

## 作用

- 每次调用模型之前量一次注入压力。超出预算，就从最早的一条开始整段移出窗口，最新 N（你设置的预算） 个 token 留在视野里。
- 移出的位置放一条说明消息，告诉模型"更早的 X 条消息已移出窗口"，免得它以为自己漏看了什么。
- 被移出的消息会完整留在会话日志里：可回放、可 fork、可以在会话记录里翻，只是不再进入 prompt。
- 系统提示词、工具增删通知永远不被滚出。

和"压缩摘要"的区别：压缩要调模型、会改写内容、有失真；滚动只写两个事件，不产生新文本，所以便宜、可逆、内容不失真。

### 建议搭配记忆插件

滚动只负责"这一轮给模型看什么"，不负责"以前发生过什么"。滚出去的东西还在日志里，但模型看不见了。

所以建议同时装一个记忆类插件：

把对话写成可检索的本地记忆，需要时再取回来。

只装滚动不装记忆，你会得到一条永远聊得下去、但只记得最近几十轮的会话。

## 注意事项

- 预算必须小于模型的真实上下文窗口。10 万适合 128k 的模型；1m 的模型可以给到 800k。超出了供应商会报错。

- 预算压得太狠会丢掉当前任务：窗口里只剩说明消息和最近几轮，模型可能不记得最初要做什么。留够余量，或者把 `keepRecentNodes` 调大。

- 预算比单条消息还小时，插件会停手：一条工具结果自己就超预算，切别的也腾不出空间，它只警告一次，不反复重写说明消息。这时候该开新会话或提供预算。

- 滚出去的内容不会自动回来。需要时去会话记录里翻，或重新贴给模型。

- 调用还是表面最后一条时不会动手截断：那可能正是当前这一步、结果还在路上，插件改会导致擦掉正在执行的一轮。

- 历史思考块默认照原样发送。打开 `stripReasoning`（或 `/roller think on`）才会在请求边界拿掉；拿掉后供应商那边的思考延续也随之中断，回答质量可能略降。

- 和内置自动压缩可以共存：两者都用表面替换，谁先谁后都会重新量一遍表面。

```bash
node tools/repair-session.mjs <会话目录>/session.v4.jsonl.zstd --dry-run   # 先看要改哪几条
node tools/repair-session.mjs <会话目录>/session.v4.jsonl.zstd             # 真改，原文件备份为 .bak
```

## 安装方法

```bash
dsh plugin --profile desktop add dsh-context-roller
```

还没有 npm 包时，直接从仓库装：

```bash
dsh plugin --profile desktop add https://github.com/ZhiOffical/dsh-context-roller
```

也可以走图形界面：插件中心 → 搜名字 → 安装。

装好或升级插件后**刷新一次页面**（客户端那一半随页面加载）。之后改配置不用再刷新。

### 调预算

两种方式，改完都是下一步就生效，不用重载插件重启。

设置页：设置 → 滚动上下文窗口。整页是插件自己画的（这一版 DSH 的设置外壳没有按 schema 自动生成插件页，只给插槽），五个字段：启用滚动、每会话预算、至少保留最新几条、替换说明的文案、历史思考是否发给模型。读写都走官方设置接口，改完立即生效，同时落进 profile 的 patch 文件。

斜杠命令：

| 命令 | 作用 |
| --- | --- |
| `/roller` | 看当前状态：本会话多少 token、预算多少、还剩多少余量 |
| `/roller 300k` | 把每会话预算改成 30 万（也认 `500000`、`1.5m`） |
| `/roller off` / `/roller on` | 暂停 / 恢复裁剪（暂停时历史原样保留） |
| `/roller think on` / `think off` | 控制历史思考过程是否发给模型（不带参数=取反） |
| `/roller default` | 把预算复位成默认的 10 万 |

命令和设置页走的是同一份配置（插件行的 `config`），两边永远一致。

### 配置字段

写在插件行的 `config` 里，设置页改的就是这里（也可以直接编辑 `cordis.patch.yml`）：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `maxContextTokens` | `100000` | 注入预算。数字，或 `100k` / `1m` 这类写法。从最新一条往前累计到这个数为止。 |
| `keepRecentNodes` | `1` | 最新多少个消息节点绝对不滚出（1 = 至少保住当前这一轮）。 |
| `enabled` | `true` | 关掉后完全不动任何会话。 |
| `marker` | 见下 | 替换消息的文案，可用 `{count}` `{tokens}` `{budget}` 占位。 |
| `stripReasoning` | `false` | 开启后，发给模型的历史消息里不再包含思考过程（只影响注入，不改会话记录），这些思考块也不再计入窗口占用。 |

默认文案：

```
[上下文窗口滚动] 为把上下文控制在 {budget} tokens 以内，更早的 {count} 条消息（约 {tokens} tokens）已移出当前上下文窗口，不再注入模型。以下是它们之后的内容。
```

## 构造原理

用框架自己的影子定价 + 表面替换协议，和内置的 `dsh-compaction-tool-result-pruner` / `dsh-compaction-basic` 是同一套：

1. `ctx.tokenMeter.measure(session)` 拿到当前表面的逐节点定价（`nodes[].tokens` 是路由价，`heuristicTokens` 是启发式价）。
2. 从尾部往前累加**路由价**，算出要移出的前缀。超支量 `totalTokens` 也是路由价汇总，两边必须同一单位；写进影子定价的仍是启发式价，和内置压缩一致。
3. `session.append('compaction/prune', { shadowedRange, shadowedSeqs, shadowedTokenCount })`：log-only 的影子定价，让 token 统计能 O(1) 扣减。
4. 紧接着同步 `session.append('user/message', 说明消息, { surfaceOp: { op: 'replace', startSeq, endSeq }, sourceEventSeqs })`：真正改写模型看到的历史。

`deriveMessages()` 在请求组装时按 surface 推导，而 pre-step 发生在那之前，所以同一步的请求里就能看到裁剪结果。

切了也没用的时候（保留段自己就装满了预算），插件算一下替换消息的代价，发现不比被替换的便宜就停手，只记一条警告。这是为了防止每一步都重写一遍说明消息的死循环。

### 首次加载清洗

早期版本的滑动裁剪可能在历史中段留下"工具结果没有对应调用"的坏段，之后每一步请求都会被供应商拒。切点修正只看切点，救不了这种中段的坏段。

所以插件第一次遇到某个会话（每个会话对象只做一次，记在 `WeakSet` 里）先做一遍只读审计，再修：

1. `auditHistory()` 逐条重放表面，完全按供应商适配器的 wire 规则判：`tool` 并入 `user`、相邻同角色合并、空消息跳过；遇到 assistant 无条件重置未应答调用集合；合并后的 user 消息处理完其中的工具结果后集合必须为空，结尾也必须为空。第一处违规就返回 `orphan` / `unanswered` / `duplicate` / `tail`。
2. 对前三类，把整段（调用所在的助手消息 + 紧跟的那串工具结果）用一条说明消息 replace 掉；原始事件仍在日志里，界面照旧能回看。
3. 每次最多修 8 轮，修完再审计一遍；结果写一行 `SANITIZE session=… nodes=… violations=…` 到诊断日志。

`tail`（结尾还挂着一个没结果的调用）**故意不修**：那通常是一步正在跑、结果还在路上，抢着补会打乱正在执行的一轮，收口交给 `dsh-session/repair`。

### 忽略历史思考

这不是改写历史，是在请求离开进程之前把思考块拿掉：插件监听 `llm/stream`，开关开着时复制一份请求，滤掉 assistant 消息里的 `reasoning` 块，给副本打上进程内标记后重新派发；带标记的副本再进监听器时直接放行，所以不会递归。原请求、会话日志、界面回看、fork 都不变。

为什么不从会话侧改：`assistant/message` 不能带 `sourceEventSeqs`，而表面替换又必须用它覆盖全部被遮蔽节点，两条规则叠加，历史助手消息在 DSH 里无法被合法改写。

限制：只作用于 agent loop 自己发出的请求；别的插件手工拼的请求不会被改写。副本会再走一遍 `llm/stream` 瀑布，排在插件之前的监听器会多经过一次——真遇到重复副作用的插件，给它加幂等，或只在开启时才注册本监听器。

**预算口径**：开关开着时，滚动预算和 `/roller` 显示的用量按剥离后的内容算（按 token-meter 同样的启发式 `ceil(字符数 / 4) + 4` 估算），否则会出现开着忽略思考、却还是因为思考块提前滚动的情况。

### 文件

- `index.js`：插件本体（Host 端，只用 `node:*` 内置模块，外加配置 schema 用的 `@deepseek-ai/schemastery`）。
- `lib/client.js`：浏览器端一半。手写的 client bundle，往设置面板注册"滚动上下文窗口"页，读写走插件自己挂的 `/context-roller/api`。
- `tools/repair-session.mjs`：离线修坏掉的会话日志（只重算 `sourceEventSeqs`）。
- `cordis.patch.yml`：bundle 补丁，插入 `context-roller` 行。
- `locale/*.json`：插件页里的标题与描述。`icon.svg`：图标。
- `tests/roll.test.mjs`：离线自检，用假 Session 驱动真实的 `apply()`，覆盖裁剪、幂等、按 callId 配对、两类配对损坏的自愈、切点配对、设置页改值、`/roller` 命令、按路由价定裁多少、切不动时停手、首载清洗、忽略思考等 33 个场景。
- `tests/client.test.mjs`：浏览器端装载自检，用 vm 造假外壳，确认 bundle 能被模块加载器接手、插槽与字典都对。

自检：

```bash
ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe" tests/roll.test.mjs
ELECTRON_RUN_AS_NODE=1 "DeepSeek Harness.exe" tests/client.test.mjs
```

（PATH 里没有 node 时，DSH 自带的 Electron 可以当 node 用。）
