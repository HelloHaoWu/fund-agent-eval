# 外部数据格式

## 评测题库

`题目/题目清单.json` 提供 `case_count` 和 `cases`，后者的每项包含 `case_id` 和同名 `file`。单题文件符合 [case.schema.json](../schemas/case.schema.json)。`task` 记录作答输入，`fixture` 保存参考证据，`gold` 保存参考答案或量表，`checks` 指定评分和取证。

## 基金数据

[fund-db.sql](../schemas/fund-db.sql) 定义 SQLite 的应用标识和空结构。基金历史数据由五类表组成：产品、指标、按日观测、观测来源、按日分类。数据库也支持按留存实体关联公司和经理观测。基金历史分支按代码或名称、指标和日期范围查表，筛选支持同日分类和数值条件。

`db:import` 读取每行一个 JSON 对象的 UTF-8 文件：

| 字段 | 类型 |
|---|---|
| `fund_code`、`name` | 字符串，代码保留前导零 |
| `series`、`label`、`unit`、`data_origin` | 指标 ID、展示名、单位、来源，均为字符串 |
| `observation_date` | YYYY-MM-DD |
| `value` | 有限数字或字符串 |
| `reported_as_of`、`fund_type` | 可选披露日及分类 |

同一基金代码的名称、同一指标的展示名和单位要一致。按基金、指标、观测日写入或更新观测。导入在一个事务中完成。留存实体相关表由持有相应来源数据的运行者按表结构自行准备。

## 结果

输出目录包含 `运行配置.json`、`汇总.json` 和每题的 `结果.json`。已有输出可在相同输入指纹下续跑。逐次尝试保留 Agent 与 Judge 的本地日志，递进题另保存每轮对话。
