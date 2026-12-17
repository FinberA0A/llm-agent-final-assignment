# 第 12 节期末作业提交包：Pi coding agent (`v1.6.0`) 代码研读、故障复现与最小补丁

本目录是《大语言模型与应用实践》第 12 节作业的可复现交付包。实验以 **Pi coding agent (`earendil-works/pi`, `v1.6.0`, commit `faac585884ae2c013a6b1400f3e9e77f10b34bac`)** 为主项目，围绕 **DeepSeek Harness (`dsh-v0.2.3-alpha.2`)**、**OpenClaw (`v2026.11.7`)** 与 **Claude Code (`CLI v2.1.88` 历史分析 + Anthropic 官方文档)** 完成四方架构对读。

> **零外部 Token 消耗说明**：本实验全部使用 Pi 官方测试内置的 `createAssistantMessageEventStream` 本地模拟响应流驱动真实的循环、Schema 校验、钩子调度与事件派发代码，**不需要任何 API Key，外部模型 Token 消耗为 0**。

---

## 1. 交付目录结构与索引

```text
final-assignment/
├── README.md                                       # 本文件：环境准备、重放命令与产物索引
├── manifest.json                                   # 固定提交 SHA、运行环境、所有产物 SHA-256 校验清单
├── report.md                                       # 完整研读、实验、补丁复验与四方架构比较报告
├── fixtures/
│   ├── baseline-valid.json                         # 正常基线输入与预期（echo, arguments: { value: "hello" }）
│   ├── fault-missing-arg.json                      # 单变量故障输入与预期（echo, arguments: {}）
│   └── boundary-cases.json                         # 邻近边界反例（未知工具、beforeToolCall 拦截、执行期抛错）
├── patch/
│   ├── 00-pre-patch-reproduction.patch             # 步骤 1 补丁：仅引入旧版观测器与测试（用于稳定复现 3 failed）
│   ├── 02-fix-observer-to-tool-execution-end.patch # 步骤 2 最小修复补丁：仅改 1 个文件 (+19/-19)，迁移至 tool_execution_end
│   └── 01-full-experiment-from-faac585.patch       # 一步到位完整补丁（等价于 00 + 02，可直接应用于 faac585）
├── tests/
│   ├── tool-outcome-observer.ts                    # 修复后的观测器源码副本（便于免克隆直接审阅）
│   ├── tool-outcome-observer.test.ts               # 5 组固定夹具与边界回归测试副本
│   └── capture-traces.mts                          # 本地 0-token 事件迹线采集与自动对齐脚本
└── trace/
    ├── 01-baseline-existing.txt                    # faac585 官方基线单测输出（1 passed）
    ├── 02-fault-before-patch.txt                   # 补丁前旧观测器失败复现输出（3 failed | 2 passed）
    ├── 03-verified-after-patch.txt                 # 补丁后观测器复验输出（5 passed）
    ├── 04-full-agent-loop-regression.txt           # 全量回归输出（45 passed = 40 上游 + 5 新增）
    ├── 05-typecheck.txt                            # tsc / check:ts-imports / biome 静态检查记录
    ├── baseline-events.jsonl                       # 正常夹具完整 18 条 AgentEvent 迹线
    ├── fault-events.jsonl                          # 缺参故障夹具完整 18 条 AgentEvent 迹线
    └── event-alignment.json                        # 自动对齐结果（最后共同事件 seq 8 / 首处差异 seq 9）
```

---

## 2. 环境准备与固定版本检出

- **前置要求**：`Git`、`Node.js >= 22.19.0` 与 `npm`（本实验实测环境：Windows 10、`Node.js v22.24.0`、`npm 10.9.9`）。

```bash
# 1. 浅克隆 Pi 固定版本 v1.6.0
git clone --depth 1 --branch v1.6.0 https://github.com/earendil-works/pi.git pi-v1.6.0
cd pi-v1.6.0

# 2. 核对固定提交哈希（预期：faac585884ae2c013a6b1400f3e9e77f10b34bac）
git rev-parse HEAD

# 3. 按锁定依赖安装（无需编译 native 脚本）
npm ci --ignore-scripts
```

---

## 3. 重放步骤

以下 `<PKG>` 代表本提交包（`final-assignment`）的绝对路径。

### 3.1 重放官方正常基线（未改动 `faac585`）

```bash
npm test --workspace "@earendil-works/pi-agent-core" -- test/agent-loop.test.ts -t "should prepare tool arguments for validation"
```
- **预期结果**：`1 passed | 39 skipped (40)`，ExitCode `0`（参考 `trace/01-baseline-existing.txt`）。

### 3.2 方式 A（推荐）：两步重放“先暴露故障 -> 再应用最小修复补丁”

```bash
# Step 1: 在干净的 faac585 上应用旧版观测器与测试，复现预检失败漏计
git apply "<PKG>/patch/00-pre-patch-reproduction.patch"
npm test --workspace "@earendil-works/pi-agent-core" -- test/tool-outcome-observer.test.ts
# 预期结果：3 failed | 2 passed (5)，ExitCode 1（参考 trace/02-fault-before-patch.txt）

# Step 2: 应用最小修复补丁（仅修改 packages/agent/src/tool-outcome-observer.ts）
git apply "<PKG>/patch/02-fix-observer-to-tool-execution-end.patch"
npm test --workspace "@earendil-works/pi-agent-core" -- test/tool-outcome-observer.test.ts
# 预期结果：5 passed (5)，ExitCode 0（参考 trace/03-verified-after-patch.txt）
```

### 3.3 方式 B：一键应用完整实验补丁并运行全量回归与静态检查

若从干净 `faac585` 工作树开始，可直接应用合并补丁：

```bash
git apply "<PKG>/patch/01-full-experiment-from-faac585.patch"

# 运行全量回归（上游 40 用例 + 新增 5 用例 = 45/45）
npm test --workspace "@earendil-works/pi-agent-core" -- test/agent-loop.test.ts test/tool-outcome-observer.test.ts

# 运行范围化静态检查与代码格式校验
npm run check:ts-imports
npx biome check packages/agent/src/tool-outcome-observer.ts packages/agent/test/tool-outcome-observer.test.ts packages/agent/src/index.ts
```
- **预期结果**：测试 `45 passed (45)`、`check:ts-imports` 与 `biome check` 均为 ExitCode `0`（参考 `trace/04-full-agent-loop-regression.txt` 与 `trace/05-typecheck.txt`）。

### 3.4 重放事件迹线对齐采集（可选，0 API Token）

```bash
cp "<PKG>/tests/capture-traces.mts" packages/agent/test/capture-traces.mts
npx tsx packages/agent/test/capture-traces.mts ./tmp-trace
rm packages/agent/test/capture-traces.mts
```
- 将生成 `baseline-events.jsonl`、`fault-events.jsonl` 与 `event-alignment.json`，可与 `trace/` 中已保存的产物逐字段核对。

---

## 4. 产物完整性核验

`manifest.json` 记录了提交包内全部文件的 SHA-256 哈希，可使用以下命令快速核对（以 `trace/event-alignment.json` 为例）：

```powershell
Get-FileHash .\trace\event-alignment.json -Algorithm SHA256
```
