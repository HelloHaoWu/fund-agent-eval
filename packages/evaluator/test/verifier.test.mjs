import assert from "node:assert/strict";
import { test } from "node:test";
import { scoreFactual } from "../src/grading/factual.ts";
import { readNaturalHopResult, scoreMultiHop } from "../src/grading/multi-hop.ts";
import { readNumericClaims } from "../src/grading/numeric-claims.ts";

function capturedList(category, records, method, expected) {
  return {
    task: { category, origin: { kind: "synthetic" } },
    fixture: { records },
    gold: { ids: expected },
    checks: [{
      check_id: "list", target: "final_answer", points: 4, method,
      expected_ref: "#/gold/ids", parameters: { source: "prose" },
    }],
  };
}

test("a grouped selection uses both the abbreviated name and stated size", () => {
  const records = [
    { fund_id: "701001", name: "青桥债券A", metrics: { size: 15.24 } },
    { fund_id: "701002", name: "新河稳健纯债债券A", metrics: { size: 13.032 } },
    { fund_id: "701003", name: "云岸定期开放债券A", metrics: { size: 12.55 } },
    { fund_id: "701004", name: "松湾指数(LOF)A", metrics: { size: 10.14 } },
    { fund_id: "701005", name: "新河稳健纯债债券C", metrics: { size: 13.032 } },
  ];
  const record = capturedList("fund_selection", records, "list_recall", records.slice(0, 4).map(row => row.fund_id));
  const answer = [
    "| 代码 | 基金名称 |",
    "| --- | --- |",
    "| 701001 | 青桥债券A |",
    "",
    "**其余（3 只）**：新河稳健A 13.03、云岸定开A 12.55、松湾LOF 10.14",
  ].join("\n");
  const earned = body => scoreFactual(record, { answer: body }, [])[0].earned;
  assert.equal(earned(answer), 4);
  assert.equal(earned(answer.replace("新河稳健A", "新河稳健C")), 3);
  assert.equal(earned(answer.replace("新河稳健A", "新河稳健")), 3);
  assert.equal(earned(answer.replace("13.03", "13.07")), 3);
});

test("a proposal to check complete coverage does not assert full coverage", () => {
  const record = capturedList("manager_analysis", [{ fund_id: "702001", name: "晴湖混合" }],
    "answer_capture_partial_coverage", ["702001"]);
  const answer = "晴湖混合（702001）只是留存样本，不能据此认定为完整清单。\n1. 换用其他资料，核对在管基金完整清单。";
  const earned = body => scoreFactual(record, { answer: body }, [])[0].earned;
  assert.equal(earned(answer), 4);
  assert.equal(earned(answer + "\n以下是全部在管基金。"), 0);
  assert.equal(earned(answer.replace("核对在管基金完整清单", "确认完整清单如下")), 0);
});

test("a budget computation distinguishes its proposed maximum from arithmetic and counterexamples", () => {
  const record = {
    case_id: "realfin-max_shares_from_budget_at_close",
    task: { origin: { benchmark: "RealFin" } },
    fixture: { records: [] },
    gold: { facts: [{ entity_id: "703001", field: "recomputed_result_1", value: 1428, unit: "份" }] },
    checks: [{ check_id: "maximum", target: "final_answer", method: "answer_capture_claim", points: 10,
      expected_ref: "#/gold/facts/0", parameters: { response_style: "natural" } }],
  };
  const answer = "最多能买 1,428 份。\n2000 ÷ 1.4 ≈ 1428.57 份。\n若买 1,429 份则超过预算。\n向下取整后为 1,428 份。";
  const earned = body => scoreFactual(record, { answer: body }, [])[0].earned;
  assert.equal(earned(answer), 10);
  assert.equal(earned(answer.replace("最多能买 1,428", "最多能买 1,429")), 0);
  assert.equal(earned(answer + "\n最终最多申购 1,429 份。"), 0);
});

test("a daily percentage is tied to the list's date, product and metric", () => {
  const scope = { labels: /日增长率/u, datedListMetric: /日增长率/u, entity: /青桥/u, otherEntity: /云岸/u,
    periodMarker: /\d{1,2}月\d{1,2}日/gu, periods: ["4月7日"] };
  const answer = "**4月7日当日（日增长率）：**\n- 青桥：**−0.72%**（净值 1.4）\n- 云岸：0.35%\n\n附注。";
  const values = body => readNumericClaims(body, scope).map(item => item.value);
  assert.deepEqual(values(answer), [-0.72]);
  assert.deepEqual(values(answer.replace("4月7日", "4月8日")), []);
  assert.deepEqual(values(answer.replace("−0.72%", "1.4元")), []);
  assert.deepEqual(values(answer.replace("青桥：", "其他产品：")), []);
});

test("a dated ownership table binds each sector to the correct product and column", () => {
  const scope = { labels: /软件(?:行业)?占比/u, entity: /青桥ETF/u, otherEntity: /云岸ETF/u,
    tableDate: "2030-09-30", periods: ["2030-09-30"], periodMarker: /\d{4}-\d{2}-\d{2}/gu };
  const answer = [
    "## 2030 年行业权重",
    "| 行业占比 | 青桥ETF 6/30 | 9/30 | 变化 | 云岸ETF 6/30 | 9/30 | 变化 |",
    "| --- | --- | --- | --- | --- | --- | --- |",
    "| 软件 | 44% | 47% | +3pp | 65% | 70% | +5pp |",
    "| 硬件 | 56% | 53% | -3pp | 35% | 30% | -5pp |",
  ].join("\n");
  const values = body => readNumericClaims(body, scope).map(item => item.value);
  assert.deepEqual(values(answer), [47]);
  assert.deepEqual(values(answer.replace("2030 年", "2029 年")), []);
  assert.deepEqual(values(answer.replace("47% | +3pp", "+3pp | 47%")), []);
  assert.deepEqual(values(answer.replace("青桥ETF 6/30 | 9/30", "青桥ETF 6/30 | 石桥ETF 9/30")), []);
});

test("a table header identifies the date used in a multi-round comparison", () => {
  const dates = ["2030-04-02", "2030-04-03"].map(value => ({ value }));
  const funds = ["示例基金甲", "示例基金乙"].map(value => ({ value }));
  const steps = [
    { label: "选日期", response_style: "natural", choices: dates, output: [dates[0].value],
      comparisons: dates.map(key => ({ key, values: [] })) },
    { label: "比较两只", response_style: "natural", choices: funds, output: [funds[0].value],
      input: { choices: dates, expected: [dates[0].value] },
      comparisons: funds.map((key, i) => ({ key, values: [1 - i], metrics: [["日涨跌幅"]] })) },
  ];
  const result = [
    "答案是2030-04-02。",
    "| 基金 | 4-2 日涨跌幅 |\n| --- | --- |\n| 示例基金甲 | +1.00% |\n| 示例基金乙 | 0.00% |\n答案是示例基金甲。",
  ];
  assert.equal(scoreMultiHop(result, steps).hops[1].scope_ok, true);
  assert.equal(scoreMultiHop(result, steps).hops[1].verified_values, 2);
  const wrongDate = [result[0], result[1].replace("4-2 日涨跌幅", "4-3 日涨跌幅")];
  assert.equal(scoreMultiHop(wrongDate, steps).hops[1].scope_ok, false);
  assert.equal(scoreMultiHop(wrongDate, steps).hops[1].verified_values, 0);
});

test("a selected round result excludes losing subjects and comparison dates", () => {
  const funds = ["示例基金甲", "示例基金乙", "示例基金丙"].map(value => ({ value }));
  assert.deepEqual(readNaturalHopResult("示例基金乙的日涨幅更高，为 +1.7%，示例基金甲为 +0.9%。", funds), ["示例基金乙"]);
  assert.deepEqual(readNaturalHopResult("答案是示例基金乙和示例基金甲。", funds), ["示例基金乙", "示例基金甲"]);
  const dates = [2, 3, 4].map(day => ({ value: "2030-04-0" + day, aliases: ["4月" + day + "日"] }));
  assert.deepEqual(readNaturalHopResult("最高的两天是 4月2日 和 4月4日：分别为 0.9% 和 0.7%。\n补充：4月3日最低。", dates),
    ["2030-04-02", "2030-04-04"]);
  assert.deepEqual(readNaturalHopResult("最高的两天是 4月2日、4月3日和4月4日。", dates),
    ["2030-04-02", "2030-04-03", "2030-04-04"]);
});
