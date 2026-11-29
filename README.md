<h1 align="center">Fund Agent Eval</h1>

<p align="center">
  <strong>基金问答 Agent 的端到端评测与离线复评框架</strong><br>
  <sub>DSH 作答 · 基金 MCP 查询 · SQLite 数据快照 · 正文评分与 Trace 取证</sub>
</p>

<p align="center">
  <a href="https://github.com/HelloHaoWu/fund-agent-eval/actions/workflows/ci.yml"><img alt="GitHub Actions CI" src="https://github.com/HelloHaoWu/fund-agent-eval/actions/workflows/ci.yml/badge.svg"></a>
  <img alt="Node.js 24+" src="https://img.shields.io/badge/Node.js-24%2B-339933">
  <img alt="Language TypeScript" src="https://img.shields.io/badge/Language-TypeScript-3178C6">
</p>

<p align="center">
  <a href="#概览">中文</a> ·
  <a href="#english">English</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#研究过程">研究过程</a> ·
  <a href="#当前结果">实验结果</a> ·
  <a href="#文档">文档</a>
</p>

## 概览

Fund Agent Eval 用于评测基金筛选、基金分析和递进式问答。系统通过 DSH 运行 Agent，让 Agent 使用基金 MCP 查询冻结的 SQLite 数据，并保存原始答复和工具轨迹。评测分别核对**正文结论是否正确**，以及 **Trace 能否证明 Agent 取得了支撑结论的数据**。

### 核心能力

| 能力 | 实现 |
| --- | --- |
| **端到端执行** | 批量运行自然语言问答。基金 MCP 提供基金、基金经理和基金公司的只读筛选与分析查询。 |
| **递进式评测** | 逐轮向 Agent 提问，保留前序真实答复，检查结果是否传到下一轮，以及下一轮实际查了什么。 |
| **事实题与开放题评分** | 脚本核对名单、数值、时点及单位。开放题按量表评分，部分题另做关键数字核验。 |
| **工具取证** | 单独记录查询覆盖、实际取得的观测和跨轮查询对象。 |
| **离线复评** | 固定题库、原答复、Trace 和 Judge 返回，比较评分器修订前后的逐项结果。 |

### 工作流

```mermaid
flowchart LR
  Tasks["外部题库"] -->|问句和上下文| DSH["DSH 作答"]
  DSH <-->|工具调用与回包| MCP["基金 MCP"]
  MCP <-->|只读查询与观测| DB["SQLite 快照"]
  DSH -->|答复与 Trace| Grader["评分与取证"]
  Tasks -->|金标和检查项| Grader
  Grader --> Results["逐题得分与取证结果"]
```

Agent 接收问句、会话历史和工具定义。评分器在作答结束后读取单题金标与检查项。 [系统架构](docs/architecture.md) · [评分与取证](docs/scoring.md)

## 快速开始

### 1. 安装并运行合成测试

需要 Node.js 24+ 和 npm。测试会生成临时数据并调用基金 MCP，验证 SQLite 查询、Trace 记录、评分、续跑和离线复评。

```sh
git clone https://github.com/HelloHaoWu/fund-agent-eval.git
cd fund-agent-eval
npm ci --ignore-scripts
npm test
```

### 2. 接入题库与数据库

题库目录须包含 `题目/题目清单.json` 和各道题的 `题目/<case_id>.json`。清单列出题号及对应文件。单题记录提供作答输入、参考证据、金标和检查项。 [数据格式](docs/data.md) · [单题 JSON Schema](schemas/case.schema.json)

```sh
npm run data:validate -- /path/to/local-benchmark
npm run eval -- --batch /path/to/local-benchmark --plan
```

如果需要创建自己的快照库，可用下列命令导入观测 JSONL。 [SQLite 表结构](schemas/fund-db.sql) · [观测导入格式](docs/data.md#基金数据)

```sh
npm run db:init -- /path/to/local-fund.sqlite
npm run db:import -- /path/to/local-fund.sqlite /path/to/observations.jsonl
```

### 3. 运行端到端评测

实跑需要可运行 headless profile 的 DSH。运行器默认从本地配置和 `PATH` 查找 DSH，也可通过 `--dsh /path/to/dsh` 指定可执行文件或已构建目录。交互模式找不到 DSH 时会询问路径，验证后写入 Git 忽略的本地配置。

```sh
npm run eval -- \
  --batch /path/to/local-benchmark \
  --db /path/to/local-fund.sqlite \
  --output /path/to/local-results
```

默认沿用本机 DSH 的模型配置。使用百炼 Token Plan 时，可通过环境变量设置 `TOPIC9_MODEL_PROVIDER=aliyun-token-plan` 和 `TOPIC9_MODEL_API_KEY`。首次实跑使用空输出目录。使用相同输入续跑时加 `--resume`，接入已有录制时使用 `--recording /path/to/recording.json`。

### 4. 离线复评已有结果

```sh
npm run eval:review -- \
  /path/to/local-results \
  /path/to/local-benchmark \
  --output reviewed-scores.json
```

入口核对题库指纹，并使用结果目录中的原答复、Trace 和已保存的 Judge 返回。复评文件单独写入结果目录。这条命令无需启动 DSH 或调用模型。

## 研究过程

| 时间 | 研究问题 | 实施记录 |
| --- | --- | --- |
| **11 月 24 日** | 如何检验一个基金问答 Agent 的答案和证据？ | 建立事实题与开放题的评分约定，分别记录答案得分与工具取证。 [评测设计](docs/research/2026-11-24-eval-design.md) |
| **11 月 25–26 日** | 业务问句和公开基准能否使用相同的查询环境？ | 保留业务问句，按原任务考点迁移公开题，统一数据时间、基金实体、指标和单位。用冻结 SQLite 联调筛选、分页、阈值及多轮查表。 [数据与工具联调](docs/research/2026-11-26-data-and-tooling.md) |
| **11 月 28 日** | 失分来自取数、回答还是评分器？ | 合并版运行 110 题，106 题出分。逐题查看答复和 Trace，定位查询覆盖不足、跨轮对象错误、开放分析缺项和正文解析误扣。 [原本地版实测](docs/research/2026-11-28-eval-report.md) |
| **11 月 29 日** | 评分器修订能否在固定记录上验证？ | 发布版重新实跑 110 题。固定答复、Trace 和 Judge 返回后修复评分器，补充合成反例，再从 GitHub 独立检出验证分差。 [评分器修订](https://github.com/HelloHaoWu/fund-agent-eval/commit/986ee28520769d79ba8a240cb75f8fdf27caae2e) |

### 题目构成

合并版共 **110 题**，包含 **70 道事实题**和 **40 道开放分析题**。公开基准改造题保留各自的主要任务结构，并在统一的基金查询环境中运行。

| 来源 | 题数 | 保留的任务特征 |
| --- | ---: | --- |
| 业务留存题 | 50 | 真实业务问法及基金筛选、基金分析场景 |
| [FinHopper](https://github.com/justajustin/FinHopper) | 29 | 分步结果与跨轮依赖 |
| [REALFIN](https://openreview.net/pdf?id=0ni0z8Ttg6) | 17 | 按实体、指标与日期取数后进行比较和计算 |
| [AgenticFinBench](https://github.com/NashnovaResearch/AgenticFinBench) | 14 | 开放金融分析及逐题评分量表 |

### 评分器误扣案例

一次脱敏复核中，计算题的答复同时给出了正确的整数结论、取整前的中间值和超出条件的对照值。原评分器读取首句时给分，读取完整正文时扣分。固定原答复及取数记录后复现了误扣。修订后，评分器按数值在答复中的作用提取最终结论，并用错误结论和相互冲突的结论做反例验证。 [合成回归测试](packages/evaluator/test/verifier.test.mjs)

## 当前结果

截至 **2026 年 11 月 29 日**，验证配置为 `deepseek-v4.1-flash-1017`、DSH、基金 MCP 和同一份冻结 SQLite。每题正文满分 10，整批以逐题原始得分之和除以 10 折算，Trace 取证另记。

| 阶段 | 出分题数 | 正文结果 | 统计口径 |
| --- | ---: | ---: | --- |
| 原本地版实测 | 106 / 110 | 84.91% | 按已出分的 106 题计算 |
| GitHub 发布版实测 `5503dad` | 110 / 110 | 97.00 / 110 | 原流程出分 108 题，另两道开放题用同一模型补判，增加逐字核对引用的提醒 |
| 修订评分器后离线复评 | 110 / 110 | **101.38 / 110** | 沿用同一批答复、Trace 和 Judge 返回 |
| GitHub 干净检出 `986ee28` 离线复核 | 110 / 110 | **101.38 / 110** | 18 题的分差、其余 92 题的分数及全部评分与取证项均一致 |

复评后事实题 **68.86 / 70**，开放题 **32.52 / 40**。分差来自对同一批答复修正评分。开放题仍常见证据和机制解释不足，事实题仍可见多选、取错对象和跨轮衔接失误。 [原实测报告](docs/research/2026-11-28-eval-report.md) · [复现用代码版本](https://github.com/HelloHaoWu/fund-agent-eval/commit/986ee28520769d79ba8a240cb75f8fdf27caae2e)

## 仓库结构

| 路径 | 职责 |
| --- | --- |
| [`packages/evaluator/`](packages/evaluator/) | DSH 批跑、正文评分、Trace 核验和离线复评 |
| [`packages/fund-mcp/`](packages/fund-mcp/) | 基金相关工具及只读 SQLite 查询 |
| [`schemas/`](schemas/) | 单题契约和 SQLite 表结构 |
| [`tools/data/`](tools/data/) | 题库校验、数据库初始化和观测导入 |
| [`docs/research/`](docs/research/README.md) | 脱敏研究记录和实测分析 |

公开仓库包含系统代码、数据契约、合成测试和脱敏研究记录。实验题库、金标、SQLite 快照、真实 Trace、逐题结果和模型凭据保存在本地。

## 文档

| 想了解 | 入口 |
| --- | --- |
| Agent、评分器与数据库怎么连接 | [系统架构](docs/architecture.md) |
| 外部题库、观测与结果文件怎么组织 | [数据格式](docs/data.md) |
| 正文、Judge 与 Trace 怎么评分 | [评分与取证](docs/scoring.md) |
| 评测从设计走到实跑经历了什么 | [研究记录索引](docs/research/README.md) |

## English

**Fund Agent Eval** is a TypeScript framework for evaluating fund research agents. It runs natural-language tasks through DSH, gives the agent read-only access to snapshot data through an MCP server, and records answer scores alongside evidence from the tool trace.

The local benchmark contains **110 tasks**. Regrading the same saved runs after fixing the verifier changed 18 scores and produced **101.38 / 110**. A clean checkout of [`986ee28`](https://github.com/HelloHaoWu/fund-agent-eval/commit/986ee28520769d79ba8a240cb75f8fdf27caae2e) reproduced the result without calling the model again. The repository includes the evaluation code, schemas, synthetic tests, and redacted research notes. The benchmark and original run records are kept locally.
