# Fund Agent Eval

面向基金问答 Agent 的评测系统。评测器通过 DSH 调用模型，基金 MCP 提供只读 SQLite 查询，评分器分别记录正文得分和工具取证。

| 模块 | 职责 |
|---|---|
| `packages/evaluator` | 批跑、DSH 会话、多轮问答、评分、取证和离线复核 |
| `packages/fund-mcp` | 基金、基金经理和基金公司的筛选与分析 |
| `schemas` | 单题 JSON 合约和 SQLite 表结构 |
| `tools/data` | 校验外部题库、初始化 SQLite、导入观测 |
| `docs/research` | 脱敏的研究记录、实验结果和评分误判分析 |

## 安装与测试

需要 Node.js 24 或更新版本及 npm。真实模型实跑需要能够启动 headless profile 的 DSH。

```sh
npm ci --ignore-scripts
npm test
```

离线集成测试在临时目录里构造数据，使用替代 DSH 进程启动真实基金 MCP，覆盖查表、Trace、判分、续跑和离线复核。

## 外部数据接入

```text
/path/to/local-benchmark/
└── 题目/
    ├── 题目清单.json
    └── <case_id>.json
```

清单提供 `case_count` 和 `cases`。每项包含 `case_id` 和等于 `<case_id>.json` 的 `file`。按单题 Schema 准备题面、参考证据、金标和检查项。看不到证据引用、分数预算或轮次不一致时，运行器会在作答前报错。

```sh
npm run data:validate -- /path/to/local-benchmark
npm run eval -- --batch /path/to/local-benchmark --plan
```

如需初始化自己的数据库，准备符合 [观测导入格式](docs/data.md) 的 JSONL 后执行：

```sh
npm run db:init -- /path/to/local-fund.sqlite
npm run db:import -- /path/to/local-fund.sqlite /path/to/observations.jsonl
```

## 运行评测

```sh
npm run eval -- \
  --batch /path/to/local-benchmark \
  --db /path/to/local-fund.sqlite \
  --output /path/to/local-results
```

`--dsh /path/to/dsh` 可显式选定可执行文件。未指定时，运行器依次检查本地配置和 `PATH`。交互模式找不到可用文件时会询问路径，验证后保存在 Git 忽略的本地配置。非交互环境应通过参数指定路径。已构建的目录也可以传入，探测器会检查其中的 `bin/dsh` 和 `dsh`。

默认使用本机 DSH 的模型配置。若使用此前实验的百炼 Token Plan 配置，在运行环境设置 `TOPIC9_MODEL_PROVIDER=aliyun-token-plan` 和 `TOPIC9_MODEL_API_KEY`。外部录制回放可用 `--recording /path/to/recording.json`。首次实跑使用空输出目录，续跑使用相同输入并追加 `--resume`。

```sh
npm run eval:review -- /path/to/local-results /path/to/local-benchmark
```

[数据格式](docs/data.md) · [系统架构](docs/architecture.md) · [评分和取证](docs/scoring.md) · [研究记录](docs/research/README.md)
