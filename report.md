# 智能体系统的代码研读与改造实验报告

> **课程**：2026 年秋季《大语言模型与应用实践》第 12 节综合实验  
> **主研系统**：Pi coding agent（`earendil-works/pi`，`v1.6.0`，提交 `faac585884ae2c013a6b1400f3e9e77f10b34bac`，MIT）  
> **对读系统与材料**：  
> 1. DeepSeek Harness（`deepseek-ai/deepseek-harness`，`dsh-v0.2.3-alpha.2`，提交 `4b399c39a6d1479cd84ca591b4d7c88e24d38a96`，MIT）  
> 2. OpenClaw（`openclaw/openclaw`，`v2026.11.7`，提交 `e31bbf056de321127988ec5c1a36ff1b59297de0`，MIT）  
> 3. Claude Code 公开材料（`catyans/claude-code-source-analysis` 提交 `80caeac20d00885688cda5b953310da579ac37cb`、Liu et al. *Dive into Claude Code* `arXiv:2604.14228v1` 对 `CLI v2.1.88` 的历史分析，以及 Anthropic 现行官方文档）  
> **实验开销**：外部 LLM API 调用次数为 0，外部 Token 消耗为 0（全程采用 Pi 官方测试内置的 `createAssistantMessageEventStream` 本地替身响应流驱动真实运行时代码）。

---

## 1. 任务目标、形式化边界与证据索引

### 1.1 问题定义与切面选取

本实验选取编码智能体中最基础、也最容易产生观测盲区的一条执行切面：**模型发起单次工具调用（Tool Call）后，运行时经过参数准备、Schema 校验、策略拦截、工具执行到终态事件派发与上下文回写的完整闭环**。

在静态研读 Pi `v1.6.0` 核心循环 `packages/agent/src/agent-loop.ts` 时，我们定位到一个明确的事件边界差异：
1. 调度函数 `executeToolCallsSequential` / `executeToolCallsParallel` 在调用 `prepareToolCall()` 执行参数校验**之前**就已发出 `tool_execution_start`；
2. 若请求在 `prepareToolCall()` 内因 **信号中止（aborted）**、**未知工具**、**Schema 校验失败** 或 **`beforeToolCall` 策略阻断** 而终止，循环直接返回 `kind: "immediate"`，跳过 `executePreparedToolCall()` 与 `finalizeExecutedToolCall()`——这意味着执行后钩子 `afterToolCall`（在上层 `AgentSession` 中桥接为扩展事件 `tool_result`）**不会被调用**；
3. 与此同时，循环仍会通过 `emitToolExecutionEnd()` 为所有终态路径统一发出 `tool_execution_end`（携带 `toolCallId`、`isError` 及可选 `durationMs`），并生成 `ToolResultMessage` 写回会话历史。

将工具调用的所有可能终态集合记为 $$\mathcal{T} = \mathcal{T}_{\text{exec}} \cup \mathcal{T}_{\text{imm}}$$，其中 $$\mathcal{T}_{\text{exec}}$$ 表示进入工具体 `execute()` 后结束的调用集合（含正常成功与执行期抛错），$$\mathcal{T}_{\text{imm}}$$ 表示在 `prepareToolCall()` 阶段即被拒绝的调用集合（含缺参/类型错误、未知工具、`beforeToolCall` 阻断与提前取消）。若某观测器仅订阅执行后回调 `afterToolCall`（`tool_result`），则其可观测集合满足：

$$\mathcal{O}_{\text{afterToolCall}} = \mathcal{T}_{\text{exec}} \subsetneq \mathcal{T}, \qquad \mathcal{T}_{\text{missed}} = \mathcal{T} \setminus \mathcal{O}_{\text{afterToolCall}} = \mathcal{T}_{\text{imm}}$$

而订阅终态事件 `tool_execution_end` 的观测器则满足全覆盖条件：

$$\mathcal{O}_{\text{end}} = \mathcal{T}_{\text{exec}} \cup \mathcal{T}_{\text{imm}} = \mathcal{T}$$

并且可以依据是否携带 `durationMs` 精确判定工具体是否真正启动：

$$\text{bodyExecuted}(c) \iff \text{durationMs}(c) \neq \text{undefined}$$

### 1.2 实验验收条件

1. **上游基线复现**：在未改动的固定提交 `faac585` 上，通过官方单测 `should prepare tool arguments for validation`（证据 `E1`）。
2. **单变量对照与迹线对齐**：固定工具 `echo`（Schema 要求必填字符串 `value`，无副作用）、调用标识 `toolCallId = "tool-1"` 与模拟响应流，仅将输入参数由 `{ value: "hello" }` 改为 `{}`；验证故障路径下工具执行计数 $$N_{\text{exec}} = 0$$，并通过完整事件流定位最后一条结构共同事件与第一处结果差异事件（证据 `E6`、`E7`、`E8`）。
3. **补丁前缺口稳定复现**：旧版 `ToolOutcomeObserver`（仅挂 `afterToolCall`）在 5 组用例中稳定失败于所有 $$\mathcal{T}_{\text{imm}}$$ 用例（`3 failed | 2 passed`，证据 `E2`）。
4. **最小补丁修复与全面回归**：仅修改观测器接入边界（迁至 `tool_execution_end`，保持 `agent-loop.ts` 零改动），实现 5/5 专项用例通过、45/45 全量回归通过（含上游 `agent-loop.test.ts` 全部 40 个用例），且改动文件在 `check:ts-imports`、`biome check` 与根级 `tsc --noEmit` 中均保持 0 报错（证据 `E3`、`E4`、`E5`、`E9`）。
5. **四方架构比较**：围绕同一工程问题，将 Pi（实跑证据）与 DeepSeek Harness、OpenClaw（固定提交静态读码）及 Claude Code 公开材料（历史二手分析与官方文档分层核对）并排比较。

### 1.3 可核查证据清单

| 证据编号 | 产物路径（相对 `final-assignment/`） | 证据来源 | 核心核查结论 |
| :--- | :--- | :--- | :--- |
| `E1` | `trace/01-baseline-existing.txt` | 真实运行输出 | `faac585` 官方基线单测通过（`1 passed \| 39 skipped`，ExitCode 0） |
| `E2` | `trace/02-fault-before-patch.txt` | 真实运行输出 | 补丁前旧观测器失败实录（`3 failed \| 2 passed`，ExitCode 1） |
| `E3` | `trace/03-verified-after-patch.txt` | 真实运行输出 | 补丁后观测器 5 组用例全部通过（`5 passed`，ExitCode 0） |
| `E4` | `trace/04-full-agent-loop-regression.txt` | 真实运行输出 | 上游 40 用例 + 新增 5 用例共 `45 passed`（ExitCode 0） |
| `E5` | `trace/05-typecheck.txt` | 静态检查输出 | 3 个改动文件通过 `check:ts-imports`、`biome check` 与 `tsc --noEmit` 零报错 |
| `E6` | `trace/baseline-events.jsonl` | 真实事件迹线 | 正常夹具 `F1` 的 18 条 `AgentEvent` 完整序列（`seq 0..17`） |
| `E7` | `trace/fault-events.jsonl` | 真实事件迹线 | 缺参故障夹具 `F2` 的 18 条 `AgentEvent` 完整序列（`seq 0..17`） |
| `E8` | `trace/event-alignment.json` | 自动对齐结果 | 最后共同结构事件 `seq 8`，首处结果差异 `seq 9`，含钩子与执行计数器 |
| `E9` | `patch/02-fix-observer-to-tool-execution-end.patch` | Git Diff 补丁 | 最小修复差异（1 文件，`+19 / -19`）；完整补丁见 `patch/01-full-experiment-from-faac585.patch` |

> 上述全部文件的字节大小与 SHA-256 哈希值均登记在 `manifest.json` 中（运行环境：Windows 10、Node.js `v22.24.0`、npm `10.9.9`、Vitest `4.1.12`）。

---

## 2. Pi `v1.6.0` 执行路径、数据流与状态持久化

### 2.1 五站代码定位

沿固定提交 `faac585884ae2c013a6b1400f3e9e77f10b34bac`，一次工具调用经过如下五个核心站点：

| 站点 | 源码路径与符号 | 输入 | 输出 | 关键分支 / 异常出口 |
| :--- | :--- | :--- | :--- | :--- |
| **1. CLI 与模式分发** | `packages/coding-agent/src/cli.ts` (`setupCli`, `main`) → `packages/coding-agent/src/main.ts` (`createAgentSessionServices:814`, `createAgentSessionFromServices:911`, `createAgentSessionRuntime:941`) | `process.argv.slice(2)` | `AgentSessionRuntime`，分发至 `runRpcMode(:1031)`、`InteractiveMode(:1034)` 或 `runPrintMode(:1070)`；嵌入入口为 `core/sdk.ts::createAgentSession` | 参数非法或初始化失败提前退出 |
| **2. 扩展钩子桥接** | `packages/coding-agent/src/core/agent-session.ts` (`_installAgentToolHooks:718`, `_beforeToolCall:723`, `_afterToolCall:749`, 转发 `:1439`) | `Agent` 钩子上下文与事件流 | `beforeToolCall` ↦ 扩展 `tool_call`；`afterToolCall` ↦ 扩展 `tool_result` + 图像归一化；`tool_execution_end` 原样派发至扩展 | `_beforeToolCall` 异常按 fail-safe 阻断执行；未执行工具时 `_afterToolCall` 永不触发 |
| **3. 循环调度与预检** | `packages/agent/src/agent-loop.ts` (`agentLoop:47` → `runAgentLoop:111` → `runLoop:172` → `executeToolCalls:518` → `prepareToolCall:708`) + `packages/ai/src/utils/validation.ts` (`validateToolArguments:54`) | `prompts`, `AgentContext`, `AgentLoopConfig`, `streamFn` | 先派发 `tool_execution_start`，再执行 `signal.aborted` → 工具查找 → `prepareToolCallArguments()` → `validateToolArguments()` → `beforeToolCall()` | 任一预检失败均由 `prepareToolCall` 捕获并返回 `{ kind: "immediate", isError: true }`，直接跳过工具体与 `afterToolCall` |
| **4. 执行、终态与回填** | `packages/agent/src/agent-loop.ts` (`executePreparedToolCall:824`, `finalizeExecutedToolCall:862`, `emitToolExecutionEnd:922`, `createToolResultMessage:933`, `emitToolResultMessage:949`) | `PreparedToolCall` 或 `ImmediateToolCallOutcome` | 仅 `prepared` 调用执行 `tool.execute()`（计时 `durationMs`）并触发 `afterToolCall`；所有路径最终均发出 `tool_execution_end` 与 `ToolResultMessage`（压入 `currentContext.messages`） | `execute()` 抛错被捕获为 `{ isError: true, durationMs }`，仍进入 `afterToolCall` 与 `tool_execution_end`；并行模式下 `tool_execution_end` 按完成顺序发出，但 `ToolResultMessage` 按源顺序回填（`:646-654`） |
| **5. JSONL 持久化与断言** | `packages/coding-agent/src/core/session-manager.ts` (`appendMessage:1222`, `buildSessionContext:577,1515`)；实验窄入口 `packages/agent/test/tool-outcome-observer.test.ts` | `message_end` 消息对象 / 模拟 `streamFn` | 以 `{ id, parentId: leafId, timestamp, message }` 追加 JSONL 树节点；重开会话时沿当前叶节点反向回溯 `parentId` 重建上下文 | 仅在 `message_end` 落盘，不含进程崩溃前的半截工具执行态 |

### 2.2 调用图（标注真实代码与测试替身边界）

```mermaid
flowchart TB
    subgraph Entry["入口层（静态核对）"]
        CLI["cli.ts::main()"] --> Main["main.ts::createAgentSessionRuntime()"]
        Main --> Modes["runPrintMode / InteractiveMode / runRpcMode"]
        Modes --> Session["agent-session.ts::AgentSession"]
    end

    subgraph TestEntry["本次实验窄入口（真实运行）"]
        Test["tool-outcome-observer.test.ts::runSingleToolFixture()"]
        MockStream["【测试替身】createAssistantMessageEventStream()\n固定产出 1 次 toolCall + 1 次 stop 文本\n(0 外部 LLM API Token)"]
    end

    subgraph CoreLoop["Pi 真实核心代码（packages/agent & packages/ai）"]
        Loop["agent-loop.ts::agentLoop() -> runLoop()"]
        StreamResp["streamAssistantResponse()"]
        ExecCalls["executeToolCalls() -> Sequential / Parallel"]
        EmitStart["emit('tool_execution_start')  ← 早于参数校验"]
        Prep["prepareToolCall()"]
        Val["validation.ts::validateToolArguments()\n(pi-schema parse + coerce)"]
        Before["config.beforeToolCall()\n(桥接扩展 tool_call)"]
        Exec["executePreparedToolCall()\ntool.execute() + durationMs"]
        After["finalizeExecutedToolCall()\nconfig.afterToolCall()\n(桥接扩展 tool_result)"]
        EmitEnd["emitToolExecutionEnd()\nemit('tool_execution_end')  ← 全部终态统一出口"]
        EmitMsg["createToolResultMessage()\nemit('message_start' / 'message_end')"]
    end

    subgraph Obs["观测与持久化层"]
        OldObs["旧版 ToolOutcomeObserver\n(仅挂 afterToolCall：漏计预检失败)"]
        NewObs["补丁后 ToolOutcomeObserver\n(订阅 tool_execution_end：全覆盖)"]
        SM["session-manager.ts::appendMessage()\nJSONL 树 (id / parentId)"]
    end

    Test --> Loop
    Loop --> StreamResp
    StreamResp -.调用替身.-> MockStream
    Loop --> ExecCalls --> EmitStart --> Prep
    Prep --> Val
    Val -- "通过" --> Before
    Val -- "缺参/类型错\nkind='immediate'" --> EmitEnd
    Before -- "allow" --> Exec --> After --> EmitEnd
    Before -- "block=true\nkind='immediate'" --> EmitEnd
    EmitEnd --> EmitMsg
    After -.旧版订阅.-> OldObs
    EmitEnd -.补丁后订阅.-> NewObs
    EmitMsg -.message_end 持久化.-> SM
```

### 2.3 标识数据流与状态顺序

单一调用标识 `toolCallId = "tool-1"` 在整条执行路径中的传递链条为：

1. **产生**：模型响应（或模拟流）在 `AssistantMessage.content` 中产出 `{ type: "toolCall", id: "tool-1", name: "echo", arguments }`；
2. **开始广播**：`executeToolCallsParallel`（默认模式，`agent-loop.ts:603`）在调用 `prepareToolCall` 前即携带 `toolCallId: "tool-1"` 发出 `tool_execution_start`；
3. **无污染校验**：`validateToolArguments()`（`validation.ts:59`）先对 `toolCall.arguments` 执行 `structuredClone()` 再交由 `pi-schema` 校验和类型强制转换，防止工具或 coercion 篡改会话记录中的原始参数；
4. **终态收敛**：无论走 `immediate` 路径还是 `prepared -> executed -> finalized` 路径，最终均收敛至同一 `FinalizedToolCallOutcome`，携带相同 `toolCall.id = "tool-1"`，先发 `tool_execution_end`，再以 `createToolResultMessage()` 构造 `ToolResultMessage` 压入 `currentContext.messages` 供下一轮推理读取，并在 `message_end` 经 `SessionManager.appendMessage()` 落盘为 JSONL 条目。

```mermaid
stateDiagram-v2
    [*] --> ToolCallReceived: AssistantMessage (stopReason="toolUse")
    ToolCallReceived --> StartEmitted: emit tool_execution_start (seq 8)
    StartEmitted --> Preparing: prepareToolCall()
    Preparing --> ImmediateError: signal.aborted / 未找到工具 / validateToolArguments抛错 / beforeToolCall.block
    Preparing --> Executing: 校验与策略均通过 (kind="prepared")
    Executing --> PostHook: executePreparedToolCall() 返回或捕获异常 (含 durationMs)
    PostHook --> EndEmitted: finalizeExecutedToolCall() 触发 afterToolCall (tool_result)
    ImmediateError --> EndEmitted: 跳过 execute() 与 afterToolCall (无 durationMs)
    EndEmitted --> ResultPersisted: emit tool_execution_end (seq 9) -> createToolResultMessage (seq 10-11)
    ResultPersisted --> NextTurn: 写入 currentContext.messages 进入下一轮推理
```

---

## 3. 单变量对照实验：正常基线与缺参故障复现

### 3.1 实验变量控制与运行前预测

首先在未改动的固定提交 `faac585` 上运行上游基线单测 `should prepare tool arguments for validation`（`E1`：`1 passed | 39 skipped`，耗时 2.45s，ExitCode 0），确认环境与源码入口完全正常。

随后固定夹具条件（详见 `fixtures/baseline-valid.json` 与 `fixtures/fault-missing-arg.json`）：
- 工具定义：`echo`，Schema 为 `obj({ value: str() })`（必填字符串字段 `value`，无外部副作用）；
- 固定标识与替身：`toolCallId = "tool-1"`、`toolName = "echo"`，第 1 轮返回该 `toolCall`，第 2 轮返回文本 `"done"`；
- **单变量扰动**：

$$\Delta_{\text{input}} : \quad \text{args}_{\text{F1}} = \{\,\text{"value"}: \text{"hello"}\,\} \;\longrightarrow\; \text{args}_{\text{F2}} = \{\,\}$$

**运行前预测**：
- 在 `F1`（正常基线）中，参数通过 `validateToolArguments()`，应观测到 $$N_{\text{exec}} = 1,\; N_{\text{before}} = 1,\; N_{\text{after}} = 1$$，`tool_execution_end` 含 `isError: false` 与 `durationMs`，补丁前后的观测器均能记录 `tool-1`。
- 在 `F2`（缺参故障）中，`tool_execution_start` 仍会先发出，但 `prepareToolCall()` 捕获校验异常返回 `kind: "immediate"`，因此应观测到 $$N_{\text{exec}} = 0,\; N_{\text{before}} = 0,\; N_{\text{after}} = 0$$；`tool_execution_end` 成为第一处结果差异（`isError: true`、`durationMs: undefined`），且**旧版观测器在断言 `expect(observer.getByToolCallId("tool-1")).toBeDefined()` 处必然失败**。

### 3.2 完整事件序列对齐（证据 `E6`、`E7`、`E8`）

记正常基线事件序列为 $$E^{(1)} = (e^{(1)}_0, e^{(1)}_1, \dots, e^{(1)}_{17})$$，缺参故障事件序列为 $$E^{(2)} = (e^{(2)}_0, e^{(2)}_1, \dots, e^{(2)}_{17})$$。在剥离受控输入字段 `tool_execution_start.args` 后，定义最后一条结构共同事件下标 $$k_{\text{common}}$$ 与第一处结果差异事件下标 $$k_{\text{div}}$$：

$$k_{\text{common}} = \max\{\, k \mid \forall i \le k,\; \widetilde{e}^{(1)}_i = \widetilde{e}^{(2)}_i \,\}, \qquad k_{\text{div}} = k_{\text{common}} + 1$$

运行 `tests/capture-traces.mts` 实测得到 $$k_{\text{common}} = 8,\; k_{\text{div}} = 9$$，完整对齐如下：

| `seq` | 事件类型 (`type`) | 正常基线 `F1` (`{ value: "hello" }`) | 缺参故障 `F2` (`{}`) | 对齐判定 |
| :---: | :--- | :--- | :--- | :--- |
| 0 | `agent_start` | `{}` | `{}` | 完全一致 |
| 1 | `turn_start` | `{}` | `{}` | 完全一致 |
| 2–3 | `message_start/end` | `role: "system"`（`declareToolChanges` 注入工具集） | `role: "system"` | 完全一致 |
| 4–5 | `message_start/end` | `role: "user"` | `role: "user"` | 完全一致 |
| 6–7 | `message_start/end` | `role: "assistant", stopReason: "toolUse"` | `role: "assistant", stopReason: "toolUse"` | 完全一致 |
| **8** | **`tool_execution_start`** | `toolCallId: "tool-1", toolName: "echo", args: { value: "hello" }` | `toolCallId: "tool-1", toolName: "echo", args: {}` | **最后一条共同结构事件**（实证该事件早于参数校验发出） |
| **9** | **`tool_execution_end`** | **`isError: false, hasDurationMs: true, resultText: "echoed: hello"`** | **`isError: true, hasDurationMs: false, resultText: "Validation failed for tool \"echo\":\n  - value: missing\n\nReceived arguments:\n{}"`** | **★ 第一处结果差异事件** |
| 10–11 | `message_start/end` | `role: "toolResult", toolCallId: "tool-1", isError: false` | `role: "toolResult", toolCallId: "tool-1", isError: true` | 错误结果写回上下文 |
| 12 | `turn_end` | `toolResultErrors: [{ toolCallId: "tool-1", isError: false }]` | `toolResultErrors: [{ toolCallId: "tool-1", isError: true }]` | 轮次汇总反映失败 |
| 13–17 | 第 2 轮 `turn_start` → `agent_end` | 模型收尾，`totalNewMessages: 5` | 模型收到校验错误后收尾，`totalNewMessages: 5` | 会话闭环无悬空 |

关键计数实测（取自 `trace/event-alignment.json`）：

| 计数器 | 正常基线 `F1` | 缺参故障 `F2` | 工程含义 |
| :--- | :---: | :---: | :--- |
| $$N_{\text{exec}}$$（`tool.execute` 次数） | `1` | **`0`** | 缺参调用在校验层被拦截，零副作用 |
| $$N_{\text{before}}$$（`beforeToolCall` 次数） | `1` | **`0`** | 校验失败早于策略钩子 |
| $$N_{\text{after}}$$（`afterToolCall` 次数） | `1` | **`0`** | 执行后钩子被跳过，无法统计预检失败 |
| 补丁前观测器记录数 | `1` | **`0`（漏计）** | 漏计率 $$\frac{1 - 0}{1} = 100\%$$ |
| 补丁后观测器记录数 | `1` | **`1`（`isError: true`）** | 全覆盖，精确按 `toolCallId` 归因 |

### 3.3 改动前失败断言实录（证据 `E2`）

在补丁前（`ToolOutcomeObserver` 仅挂 `afterToolCall`）执行：

```bash
npm test --workspace "@earendil-works/pi-agent-core" -- test/tool-outcome-observer.test.ts
```

真实测试结果（完整输出见 `trace/02-fault-before-patch.txt`，ExitCode `1`）：
- **2 passed**：`F1`（正常合法参数）与 `B3`（合法参数但 `execute()` 抛错）通过，二者均属于 $$\mathcal{T}_{\text{exec}}$$；
- **3 failed**：`F2`（缺必填参数）、`B1`（未知工具）与 `B2`（`beforeToolCall` 拦截）全部失败在 `expect(observed).toBeDefined()`（`AssertionError: expected undefined to be defined`），而它们之前的 `executeCount === 0` 和 `tool_execution_end.isError === true` 断言均已通过。这以 5 组用例实证了补丁前观测覆盖率仅为：

$$\text{Coverage}_{\text{before}} = \frac{|\mathcal{T}_{\text{exec}}|}{|\mathcal{T}|} = \frac{2}{5} = 40\%$$

---

## 4. 最小补丁设计、选址理由与回归复验

### 4.1 边界选址：为何修改观测器而非 `agent-loop.ts`？

若试图通过修改 `packages/agent/src/agent-loop.ts` 强行在 `prepareToolCall()` 返回 `immediate` 时也触发 `afterToolCall()`，会直接破坏三项上游契约：
1. **类型与数据契约**：`AfterToolCallContext` 期望接收已通过 Schema 校验的 `prepared.args` 并支持中间件式修改输出（`agent-loop.ts:878-900`）；
2. **上游回归契约**：`packages/agent/test/agent-loop.test.ts:2333` 已明确断言 *“Validation failures and unknown tools never reach the hooks; blocked calls skip afterToolCall”*；
3. **官方扩展文档契约**：`packages/coding-agent/docs/extensions.md:369` 明文规定 *“An unknown tool or invalid arguments skip `tool_call`; a blocked or aborted call skips execution and `tool_result`. Each of these still gets `tool_execution_end` with an error result, so use `tool_execution_end` to observe every finalized call.”*

因此，符合项目约定的最小改动边界是**保持 `agent-loop.ts` 零修改，仅将 `ToolOutcomeObserver` 的事件采集入口从 `afterToolCall` 迁移至 `tool_execution_end`**。

### 4.2 最小补丁差异（证据 `E9`）

以下为 `patch/02-fix-observer-to-tool-execution-end.patch` 的核心差异（仅修改 `packages/agent/src/tool-outcome-observer.ts` 1 个文件，`+19 / -19`）：

```diff
 export class ToolOutcomeObserver {
 	private readonly records = new Map<string, ToolOutcomeRecord>();
 
 	attachHooks(): Pick<AgentLoopConfig, "afterToolCall"> {
-		return {
-			afterToolCall: async ({ toolCall, result, isError }) => {
-				this.records.set(toolCall.id, {
-					toolCallId: toolCall.id,
-					toolName: toolCall.name,
-					isError,
-					...(isError ? { errorMessage: extractText(result) } : {}),
-				});
-				return undefined;
-			},
-		};
+		// Do not record outcomes in `afterToolCall` (`tool_result`), because calls
+		// rejected during `prepareToolCall()` never execute or fire `afterToolCall`.
+		return {};
 	}
 
-	onEvent(_event: AgentEvent): void {
-		// Intentionally unused in the pre-patch baseline: outcomes are only
-		// collected from the post-execution `afterToolCall` hook.
+	onEvent(event: AgentEvent): void {
+		if (event.type !== "tool_execution_end") {
+			return;
+		}
+		this.records.set(event.toolCallId, {
+			toolCallId: event.toolCallId,
+			toolName: event.toolName,
+			isError: event.isError,
+			...(event.isError ? { errorMessage: extractText(event.result) } : {}),
+			...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
+		});
 	}
```

### 4.3 新旧行为对照与回归复验

| 用例编号 | 输入与路径类别 | $$N_{\text{exec}}$$ | 补丁前（`afterToolCall`） | 补丁后（`tool_execution_end`） | 验证结果 |
| :--- | :--- | :---: | :--- | :--- | :---: |
| `F1` | 合法参数 `{ value: "hello" }`（$$\mathcal{T}_{\text{exec}}$$） | `1` | 记录 `tool-1, isError: false` | 记录 `tool-1, isError: false, durationMs >= 0` | **PASS** (`E3`) |
| `F2` | **缺必填参数 `{}`**（主故障，$$\mathcal{T}_{\text{imm}}$$） | `0` | **漏计 (`undefined`)** | **记录 `tool-1, isError: true, durationMs: undefined`** | **PASS** (`E3`) |
| `B1` | 未知工具 `nonexistent`（$$\mathcal{T}_{\text{imm}}$$） | `0` | **漏计 (`undefined`)** | **记录 `tool-unknown, isError: true`** | **PASS** (`E3`) |
| `B2` | `beforeToolCall` 阻断（$$\mathcal{T}_{\text{imm}}$$） | `0` | **漏计 (`undefined`)** | **记录 `tool-blocked, isError: true`** | **PASS** (`E3`) |
| `B3` | `execute()` 执行期抛错（$$\mathcal{T}_{\text{exec}}$$） | `1` | 记录 `tool-runtime-err, isError: true` | 记录 1 条 `tool-runtime-err, isError: true`（无重复计数） | **PASS** (`E3`) |
| 上游回归 | `test/agent-loop.test.ts` 全量 40 用例 | — | `40/40 passed` | **`40/40 passed`（总计 `45/45 passed`，耗时 1.98s）** | **PASS** (`E4`) |

补丁后观测覆盖率提升至：

$$\text{Coverage}_{\text{after}} = \frac{|\mathcal{T}_{\text{exec}} \cup \mathcal{T}_{\text{imm}}|}{|\mathcal{T}|} = \frac{5}{5} = 100\%$$

**范围化静态检查与代码约定验证（证据 `E5`）**：
- `npm run check:ts-imports`：ExitCode `0`；
- `npx biome check`（针对 3 个改动文件）：`Checked 3 files in 48ms. No fixes applied.`，ExitCode `0`；
- 根级 `npx tsc --noEmit`：对新增/改动的 3 个文件（`tool-outcome-observer.ts`、`tool-outcome-observer.test.ts`、`packages/agent/src/index.ts`）均为 **0 报错**（完整日志中保留的其余 `TS2344` 来自未联网生成模型目录时的 `packages/ai` 既有基线，与本补丁无关）。

**设计取舍**：`tool_execution_end` 是只读通知事件，无法像 `afterToolCall` (`tool_result`) 那样修改返回给模型的 `content`/`details`。因此系统扩展应将**结果改写**留在 `tool_result`，将**全量审计、计费与错误率观测**置于 `tool_execution_end`。

---

## 5. 四方架构对读：围绕“工具调用拒绝或中断时的状态表达与观测边界”

### 5.1 共同工程问题

> *当一次工具调用在执行前被拒绝（参数错误/策略拦截），或在执行中因异常/崩溃中断时：系统在哪里留下“是否已经启动”的证据？用什么状态字段或事件表达终态？观测方与下一轮调用据此如何决策？*

### 5.2 四系统横向比较（严格标注证据层级与核查范围）

| 维度 | **Pi coding agent** (`v1.6.0 · faac585`) | **DeepSeek Harness** (`dsh-v0.2.3-alpha.2 · 4b399c3`) | **OpenClaw** (`v2026.11.7 · e31bbf0`) | **Claude Code 公开材料** (`CLI v2.1.88 历史分析 + 官方文档`) |
| :--- | :--- | :--- | :--- | :--- |
| **证据层级与核查范围** | **主系统真实运行 + 补丁复验**（`agent-loop.ts`、`validation.ts`、`agent-session.ts`、`session-manager.ts`） | **固定提交静态源码对读**（`pipeline.ts`、`repair.ts`、`types.ts`、`agent-loop/src/index.ts`、`agent.ts`） | **固定提交静态源码对读**（限定 Gateway Cron 调度与写回：`timer-trigger.ts`、`timer-outcomes.ts`、`run-recovery.ts`、`timer-execution.ts`） | **二手历史静态分析**（`catyans/claude-code-source-analysis@80caeac` 第 2–3 章、Liu et al. `arXiv:2604.14228v1` §4.1–4.3, §7, §16）+ **Anthropic 官方文档**（`how-claude-code-works.md`, `context-window.md`） |
| **执行前校验与拒绝边界** | `prepareToolCall()` 依次检查 abort → 工具存在 → `prepareArguments` → `validateToolArguments()` (`pi-schema`) → `beforeToolCall()`；失败返回 `kind: "immediate"` | `ToolExecutionPipeline.prepare()`（`pipeline.ts:191`）返回 `final-result` / `post-result` / `dispatch`；`tools/pre-execute` 支持 `allow`/`ask`/`cancel`/guard denial；分发前取消记为 `TOOL_ABORTED_BEFORE_DISPATCH` | 任务运行级分类：`resolveTransientCronRetryDecision()`（`timer-trigger.ts:129`）区分 `aborted`、`permanent`、`session-conflict` 与结构化 `reason`（如 `overloaded`）；*未覆盖独立会话内单工具校验* | **[历史分析]** `Tool.ts` 结合 Zod `inputSchema` + `validateInput?()` + `checkPermissions()`，`buildTool()` 采用 fail-closed 默认值（`isConcurrencySafe: false`, `isReadOnly: false`）。**[官方文档]** 确认权限门控保护工具调用 |
| **是否启动的证据** | 内存态：`tool_execution_start` 早于校验发出（不可作启动证明），唯 `durationMs !== undefined` 证明执行过工具体；JSONL 仅在 `message_end` 落盘，无崩溃前启动日志 | **运行时 + 持久化双层区分**：内存态以 `cancellationStates.bodyInvoked` 区分 `TOOL_ABORTED` 与 `TOOL_ABORTED_BEFORE_DISPATCH`；持久化 JSONL 将 `assistant/message` 与 `tool/call`（带 `callSeq`）分离落盘 | **任务级显式标志 + SQLite**：传入 `executionStarted?: boolean`；启动恢复时 `recoverCronRuns()`（`run-recovery.ts:10`）通过 SQLite 状态库与 `liveReceiptIds` 隔离活跃运行与崩溃遗留运行 | **[历史分析]** `StreamingToolExecutor.ts` 维护内存状态机 `queued → executing → completed/error → yielded`，并按 `isConcurrencySafe && isReadOnly` 分区并发（并发上限 10），写操作串行 |
| **失败/中断终态表达与观测入口** | 统一派发 `tool_execution_end`（`isError: true`）并按源顺序回填 `ToolResultMessage`；`afterToolCall` (`tool_result`) 会漏计 `immediate` 失败，审计须订阅 `tool_execution_end` | `ToolExecutionPipeline.finish()` 末尾对所有分支统一调用只读通道 `notifyResult()` 派发 `tools/result`（`pipeline.ts:420`，隔离观测异常）；崩溃恢复由 `ToolCallRecovery.results()`（`repair.ts:157`）合成 `TOOL_OUTCOME_UNKNOWN`（有 `callSeq`）或 `TOOL_NOT_STARTED`（无 `callSeq`） | **执行与交付双字段解耦**：`resolveDeliveryState()`（`timer-trigger.ts:191`）与 `applyJobResult()` 分别持久化 `lastRunStatus` 与 `lastDeliveryStatus`（`delivered`/`not-delivered`/`unknown`/`not-requested` + `deliverySuppressionReason`） | **[历史分析]** 同批单工具失败触发 **Sibling Abort**（`onToolError` 中止其余正在执行的兄弟工具），`queuedContextModifiers` 按 `toolUseID` 排序串行修改消息；超过 50,000 字符的输出写盘仅保留 2KB 预览。**[官方文档]** 确认上下文溢出时自动压缩保留关键信息 |
| **下一步决策与重试规则** | 错误 `ToolResultMessage` 交回下一轮 LLM 自行修正；若同批全部结果设 `terminate: true` 则停止循环 | 恢复文本 `CLOSER_TEXT` 对两类错误给出不同约束：`TOOL_OUTCOME_UNKNOWN` 禁止盲目重试有副作用操作；`TOOL_NOT_STARTED` 允许按需重试 | 调度器自动决策：瞬态故障按退避公式安排下一次触发时间；`session-conflict` 分支按 `executionStarted !== true` 放行重试（上限 `DEFAULT_MAX_TRANSIENT_RETRIES = 3`） | **[历史分析]** `query.ts` 状态机按 `Transition`（`tool_use` / `max_tokens` / `error_recovery` / `abort` 等）驱动恢复或终止，兄弟中止后交由下一轮模型重判 |

以 OpenClaw 的退避与会话冲突重试规则为例（`src/cron/service/timer-trigger.ts:150-188`），其当前版本的瞬态重试资格与下一次调度下界可分别形式化为：

$$\text{retryable}_{\text{conflict}}(\text{v2026.11.7}) \iff \bigl(\text{executionStarted} \neq \text{true}\bigr) \land \bigl(n_{\text{err}} \le 3\bigr)$$

$$t_{\text{next}} = \max\!\bigl(t_{\text{natural}},\; t_{\text{ended}} + \text{backoff}(n_{\text{err}})\bigr)$$

其中当 `executionStarted` 为 `undefined`（缺乏启动证据）时，原规则仍放行重试；若业务要求更保守的防重放语义，则须将其收紧为 $$\text{executionStarted} = \text{false}$$。这与 DSH 中依据是否存在 `callSeq` 将不确定状态显式降级为 `TOOL_OUTCOME_UNKNOWN`（拒绝盲目重试）形成了清晰的工程对照。

### 5.3 Cordis 插件机制与外部副作用边界（DeepSeek Harness 补充）

依据 Cordis 论文《A Programming Paradigm for Spatiotemporal Composability》（`arXiv:2608.25512v1`，§1.1–1.3、§5–5.1 表 2、§5.3），DeepSeek Harness 将模型适配、会话存储、工具注册与循环装配为插件：`packages/core/agent-loop/src/index.ts` 中的 `AgentLoop` 通过 `static inject` 声明对 `agents`/`sessions`/`llm`/`tools`/`systemPrompt`/`sessionProjections` 等服务的响应式依赖（空间可组合性），通过 `ctx.effect` 管理自身所有权与工厂清理动作（时间可组合性）。论文 §5.3 的 Koishi 案例说明运行时可可靠撤销已登记的内存监听与资源注册，但**无法自动撤回外部工具已造成的物理/业务副作用**——这也正是 DSH 必须在会话事件流中持久化 `tool/call` 并在崩溃恢复时保守合成 `TOOL_OUTCOME_UNKNOWN` 的根本原因。

### 5.4 从四方比较反推主系统 Pi 的架构取舍

1. **轻量内核与恢复责任划分**：与 DSH 的事件回放修复和 OpenClaw 的 SQLite 调度持久化不同，Pi 定位为低依赖、可嵌入的终端 Coding Agent 内核，它仅通过 JSONL 树（`id`/`parentId`）持久化已提交消息，把进程中途崩溃后的外部状态核对留给终端用户或工作区检查（如 `git status` / 单元测试），以此换取极简实现与毫秒级启动开销。
2. **改写钩子与只读观测解耦**：Pi 允许扩展在 `tool_result`（`afterToolCall`）中链式改写工具输出，因此必须把该钩子置于参数校验与执行之后；而 DSH 在 `ToolExecutionPipeline` 中显式分离了可改写阶段 `tools/post-execute` 与全覆盖只读终点 `notifyResult() -> tools/result`。本次实验对 Pi 观测器所做的最小补丁（从 `afterToolCall` 迁移至 `tool_execution_end`），本质上正是在不改变 Pi 内核的前提下对齐这一解耦原则。

---

## 6. 个人工程判断与模型辅助分工反思

在本实验中，AI 助手主要用于加速多仓库源码符号检索、搭建 Vitest 固定夹具脚手架、编写事件迹线对齐脚本与梳理对照表格；以下关键工程决策与排错均经过人工逐行核对源码和真实运行证据加以确认：

1. **主项目选型与零 Token 最小实验设计**：横向核对三套开源仓的运行门槛（OpenClaw 需特定 Bun fork + pnpm 12、DSH 需 Node 24/26 + pnpm 11 + native 构建、Pi 仅需 Node >= 22.19 + `npm ci --ignore-scripts`）后，确定以 Pi `v1.6.0` 为实跑主项目，并利用内置 `createAssistantMessageEventStream` 实现 **0 外部 API Token**、秒级可重放的最小实验闭环。
2. **否决侵入内核的直觉改动**：通过交叉核对 `agent-loop.test.ts:2333` 与 `extensions.md:369`，确认预检失败跳过 `afterToolCall` 是上游刻意维护的契约，从而放弃修改 `agent-loop.ts`，将补丁收束在 `ToolOutcomeObserver` 单文件（`+19 / -19`）。
3. **验证阶段捕获并修复两处真实工程问题**：
   - 根级 `npx tsc --noEmit` 暴露了测试辅助类型 `Record<string, unknown>` 与 `JsonObject` 的细微不兼容，经收窄修正后所有改动文件实现 `tsc`、`check:ts-imports` 与 `biome check` 三项零报错；
   - 在干净的 `faac585` 临时 worktree 上执行 `git apply --check` 时，发现 PowerShell `>` 重定向生成的 UTF-16LE 编码导致补丁无法被 `git apply` 识别，随即改为原生 UTF-8 二进制导出，并实测验证了“两步复现+修复（`00` → `02`）”与“一步完整应用（`01`）”两条路径均 100% 通过。
