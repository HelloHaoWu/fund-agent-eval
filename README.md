# Fund Agent Eval · 基金问答 Agent 评测

这个项目研究基金问答 Agent 在真实工具链上的三件事：**能不能查到对应的数据，能不能用正确口径回答，能不能在下一轮沿用上一轮选出的对象。** 系统用 DSH 运行 Agent，基金 MCP 查询本地冻结的 SQLite，评测器保存自然语言答复、逐项得分和工具轨迹。

截至 **2026 年 11 月 29 日**，合并版 **110 题**已完成真实模型实跑和离线复评。修正正文评分器的 18 道误扣后，同一批答复的正文总分由 **97.00 / 110** 更新为 **101.38 / 110**。从 GitHub 独立检出 [`986ee28`](https://github.com/HelloHaoWu/fund-agent-eval/commit/986ee28520769d79ba8a240cb75f8fdf27caae2e)，用相同本地记录离线复评，完整结果逐字节一致。

[研究记录](#研究过程) · [当前结果](#当前结果) · [仓库结构](#仓库结构) · [运行与复评](#运行与复评)

## 研究过程

| 阶段 | 当时的问题 | 做法和验证 |
| --- | --- | --- |
| **11 月 24 日 · 评测设计** | 基金筛选或分析给出很流畅的答复，怎样检验它是否回答正确、是否查到了证据？ | 将正文评分和工具取证分别记录。事实题由脚本核对名单、数值、单位、周期或比较结果。开放题用量表评估分析，并对部分题的关键数值单独核验。 [评测设计记录](docs/research/2026-11-24-eval-design.md) |
| **11 月 25–26 日 · 数据准备与 MCP 联调** | 简短的业务问句、不同设计的公开基准，怎样放到同一个基金查询环境？ | 保留业务问句。公开题逐题迁移到基金场景，保留各自主要考点。冻结数据时间、实体、指标和单位，将查询观测写入 SQLite，用同一个 MCP 接口验证单跳查询、严格阈值、分页及多轮取数。 [数据与工具联调记录](docs/research/2026-11-26-data-and-tooling.md) |
| **11 月 28 日 · 合并版实测** | 答错通常发生在查表、作答还是评分环节？ | 用 DeepSeek、DSH 和基金 MCP 运行合并版 110 题，首批 106 题出分。逐题对照原答复和工具轨迹，定位到候选覆盖不足、跨轮对象传错、分析边界不清，以及评分器的正文解析误扣。 [原本地版实测报告](docs/research/2026-11-28-eval-report.md) |
| **11 月 29 日 · 发布版复测与评分器修正** | 分数变化能否归因到评分器，并由公开代码复现？ | 用发布版 `5503dad` 接入同一份题库和 SQLite，重跑真实模型，获得 110 道答复和 Trace。随后固定这些答复、Trace 和 Judge 返回，只修评分器，增加合成回归测试。用新的 GitHub 检出复评同一批记录，确认 18 题的分差和完整结果一致。 [verifier 修复提交](https://github.com/HelloHaoWu/fund-agent-eval/commit/986ee28520769d79ba8a240cb75f8fdf27caae2e) |

### 题目从哪里来

合并版包含 **50 道业务留存题**和 **60 道公开基准改造题**，共 **70 道事实题、40 道开放分析题**。这三个公开来源分别提供了不同的题目设计：

| 来源 | 改造题数 | 迁移到基金场景的能力 |
| --- | ---: | --- |
| [FinHopper](https://github.com/justajustin/FinHopper) | 29 | 保留步骤依赖。递进题逐轮发问，分别核对每轮结论和下一轮实际查询的范围。 |
| [REALFIN](https://openreview.net/pdf?id=0ni0z8Ttg6) | 17 | 保留按对象、指标和日期取数，再做比较或计算的任务结构。用冻结的基金观测核对结果与取证。 |
| [AgenticFinBench](https://github.com/NashnovaResearch/AgenticFinBench) | 14 | 采用逐题量表评证据、比较和解释，部分改造题另用脚本核对关键数值。 |

Agent 作答时接收问句、上文和工具定义，参考答案和检查项由评分器在作答后读取。基金 MCP 根据输入条件在 SQLite 查表。递进题使用上一轮实际答复作为对话上文，Trace 检查会核对下一轮选了什么查询范围。 [数据契约](docs/data.md) · [系统架构](docs/architecture.md) · [评分和取证](docs/scoring.md)

### 一次评分误扣是怎么定位的

**脱敏示例。** 一道计算题在首句给出了正确的整数答案，后面同时列出了取整前的数值和一个不满足条件的对照值。原评分器对首句给分，读完整答复却扣分。固定同一份答复和取数记录后，复现了问题。修复让评分器区分最终结论与其他数字，并用「最终真写错」和「正文存在两个冲突的最终结论」作反例验证。

同一轮复核还修了基金简称、表格中的产品与日期归属，以及多轮答复中比较对象与入选对象混淆的问题。真实的错选基金、漏查目标观测和多轮对象错传仍能从原 Trace 定位。 [合成回归测试](packages/evaluator/test/verifier.test.mjs)

## 当前结果

实跑配置为 **`deepseek-v4.1-flash-1017` + DSH + 基金 MCP + 冻结 SQLite**。每题正文满分 10，整批按原始得分之和除以 10 折算。工具取证单独报告。

| 阶段 | 出分题数 | 正文结果 | 说明 |
| --- | ---: | ---: | --- |
| 原本地版实测 | 106 / 110 | 84.91% | 按已出分的 106 题统计；4 道开放题有答复，判分未完成。 |
| GitHub 发布版重新实测 | 110 / 110 | 97.00 / 110 | 原判分流程共出分 108 题。另两道开放题用同一模型补判，仅增加逐字核对引用的提醒，沿用发布版校验规则。 |
| 修复 verifier 后离线复评 | 110 / 110 | **101.38 / 110** | 固定发布版的答复、Trace 和 Judge 返回。18 题修正、92 题分数相同。 |
| GitHub 干净检出 `986ee28` 离线复核 | 110 / 110 | **101.38 / 110** | 18 道题的逐题分差、各评分项和 Trace 判定均与上次离线复评一致。 |

修复后事实题 **68.86 / 70**，开放题 **32.52 / 40**。剩余失分主要集中在开放分析的证据、比较口径与解释。事实题仍可见多选、查询对象错误和多轮衔接错误。**97.00 到 101.38 这段分差衡量的是同一批答复在修正评分器后的变化。**

## 仓库结构

| 路径 | 内容 |
| --- | --- |
| [`docs/research/`](docs/research/README.md) | 脱敏的设计、数据联调、实测及误扣分析 |
| [`packages/evaluator/`](packages/evaluator/) | DSH 运行、逐题评分、Trace 取证和离线复评 |
| [`packages/fund-mcp/`](packages/fund-mcp/) | 基金、基金经理和基金公司的筛选与分析接口，以及只读查询实现 |
| [`schemas/`](schemas/) | 单题 JSON Schema 和 SQLite 表结构 |
| [`tools/data/`](tools/data/) | 校验外部题库、初始化 SQLite、导入观测 |

公开仓库提供系统代码、数据格式、合成测试和脱敏研究记录。实际使用的题库、金标、SQLite、真实 Trace、逐题结果及模型凭据由本地评测环境保存。

## 运行与复评

需要 **Node.js 24+** 和 npm。真实模型实跑还需要可运行 headless profile 的 DSH。

```sh
npm ci --ignore-scripts
npm test
```

集成测试在临时目录里生成合成数据，通过替代 DSH 进程调用实际基金 MCP，覆盖 SQLite 查表、Trace、评分、续跑和离线复评。

### 接入自己的题库和数据库

```text
/path/to/local-benchmark/
└── 题目/
    ├── 题目清单.json
    └── <case_id>.json
```

清单提供 `case_count` 和 `cases`。每项的 `file` 为对应的 `<case_id>.json`。单题文件按 [JSON Schema](schemas/case.schema.json) 提供作答输入、参考证据、金标和检查项。

```sh
npm run data:validate -- /path/to/local-benchmark
npm run eval -- --batch /path/to/local-benchmark --plan
```

如需建库，可用 [SQLite 表结构](schemas/fund-db.sql) 和 [观测导入格式](docs/data.md) 初始化自己的数据。

```sh
npm run db:init -- /path/to/local-fund.sqlite
npm run db:import -- /path/to/local-fund.sqlite /path/to/observations.jsonl
```

### 端到端实跑

```sh
npm run eval -- \
  --batch /path/to/local-benchmark \
  --db /path/to/local-fund.sqlite \
  --output /path/to/local-results
```

用 `--dsh /path/to/dsh` 指定 DSH 可执行文件或已构建目录。省略时先检查本地配置和 `PATH`。交互模式找不到可用 DSH 时会询问路径，并将验证后的路径保存在 Git 忽略的本地配置。非交互环境可显式提供路径。

默认使用本机 DSH 的模型配置。使用百炼 Token Plan 时，在环境中配置 `TOPIC9_MODEL_PROVIDER=aliyun-token-plan` 和 `TOPIC9_MODEL_API_KEY`。首次实跑使用空输出目录。相同输入续跑时加 `--resume`。已有外部录制可通过 `--recording /path/to/recording.json` 接入。

### 用保存的记录离线复评

```sh
npm run eval:review -- /path/to/local-results /path/to/local-benchmark --output reviewed-scores.json
```

复评入口先检查题库指纹，再读取原答复、Trace 和已保存的 Judge 返回。新的逐题复评结果写入结果目录，原始运行记录仍可独立核对。此步骤无需启动 DSH 或再次调用模型。
