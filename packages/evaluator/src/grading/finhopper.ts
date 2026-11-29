import type { AgentAnswer, CaseRecord, CheckResult } from "../types.ts";

type Judge = (phase: "最终" | "过程", system: string, prompt: string) => Promise<string>;

function answerScore(text: string, phase: "最终" | "过程"): number {
  const scores = [...text.matchAll(/\{\s*"answer_score"\s*:\s*(\d+(?:\.\d+)?)\s*\}/gu)];
  if (scores.length !== 1) throw new Error("FinHopper " + phase + " Judge 必须返回一个 answer_score");
  const score = Number(scores[0][1]);
  if (phase === "最终" ? score !== 0 && score !== 1 : score > 0.5) {
    throw new Error("FinHopper " + phase + " Judge 返回的分数超出范围");
  }
  return score;
}

export async function scoreFinHopperOriginal(test: CaseRecord, answer: AgentAnswer, judge: Judge): Promise<CheckResult> {
  const check = test.checks.find(item => item.method === "finhopper_original_judge");
  const gold = test.gold.finhopper;
  if (!check || check.target !== "final_answer" || check.points !== 10 || check.expected_ref !== "#/gold/finhopper" ||
      !gold?.steps?.length || !gold.final_reference || !gold.reference_response || !gold.judge_prompt_template ||
      !gold.final_judge_system_prompt || !gold.process_judge_system_prompt) {
    throw new Error("FinHopper 原题评分配置缺失");
  }
  const prompt = (reference: string): string => {
    const values = { prompt: test.task.question, response_reference: reference, response: answer.answer };
    return gold.judge_prompt_template.replace(/\{(prompt|response_reference|response)\}/gu,
      (_: string, key: keyof typeof values) => values[key]);
  };
  const final = answerScore(await judge("最终", gold.final_judge_system_prompt, prompt(gold.final_reference)), "最终");
  const process = final === 0 && gold.steps.length > 1
    ? answerScore(await judge("过程", gold.process_judge_system_prompt, prompt(gold.reference_response)), "过程")
    : 0;
  const earned = 10 * (final + (1 - final) * process);
  return {
    check_id: check.check_id, method: check.method, target: check.target, points: 10, earned,
    status: earned === 10 ? "pass" : earned === 0 ? "fail" : "partial",
    detail: final === 1 ? "官方最终答案 Judge 判对。"
      : `官方最终答案 Judge 判错，过程答案得 ${earned}/10。`,
  };
}
