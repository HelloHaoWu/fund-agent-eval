type HoldingCostTarget = { field: string; entityId: string; name: string; label: string };

const periods = {
  cost_3m_pct: /(?<!\d)(?:90|九十)\s*(?:个\s*)?(?:自然\s*)?[天日]|(?<!\d)(?:3|三)\s*个\s*月/u,
  cost_3y_pct: /(?<!\d)(?:3|三)\s*年(?!化|度)/u,
};

const moneyOrPercent = "[+-]?(?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?\\s*(?:万元|元|%)";
const costTotal = new RegExp(
  `(?:^|[，,；;。])\\s*(总成本率?|总费用|总开支|费用(?:合计|共计)|成本(?:合计|共计)|合计?|共计?)` +
  `\\s*[:=≈]?\\s*(?:(?:是|为|预计|估计|估算|需要|需|要花|花费)\\s*){0,2}` +
  `(?:(?:约为|大约|大概|约)\\s*)?(${moneyOrPercent})` +
  "(?:\\s*\\(\\s*(?:占(?:本金|投入金额))?\\s*(?:约|大约)?\\s*([+-]?\\d+(?:\\.\\d+)?\\s*%)\\s*\\))?",
  "gu",
);
const feeComponents = [/佣金/u, /价差|滑点/u, /运作费|管理费|托管费/u, /申购|认购/u, /赎回/u, /销售服务费/u];
const comparison = /比[^，,；;。]{1,32}(?:多|少|贵|便宜)|多花|少花|差额|相差/u;

function overallAmounts(body: string): string[] {
  return [...body.matchAll(costTotal)].flatMap(match => {
    const [, marker, amount, proportion] = match;
    if (/^(?:合计?|共计?)$/u.test(marker)) {
      const before = body.slice(0, match.index);
      const after = body.slice(match.index + match[0].length);
      // An unqualified subtotal for only one named fee is not the holding cost.
      if (feeComponents.filter(component => component.test(before)).length === 1 ||
          feeComponents.some(component => component.test(after)) || comparison.test(before)) return [];
    }
    return [proportion ? `${amount}（${proportion}）` : amount];
  });
}

export function renderHoldingCostClaims(text: string, target: HoldingCostTarget): string {
  if (!Object.hasOwn(periods, target.field)) return "";
  const period = periods[target.field as keyof typeof periods];
  const shareClass = /(?:^|-)(ETF|[AC])$/iu.exec(target.entityId)?.[1].toUpperCase();
  const name = target.name.normalize("NFKC").replace(/\s+/gu, "");
  const shortLabels = shareClass === "ETF" ? ["ETF", "场内ETF"]
    : shareClass ? [shareClass, shareClass + "类", shareClass + "份额", shareClass + "类份额", "场外" + shareClass + "类"] : [];
  const names = new Set([target.entityId, name, ...shortLabels].map(label => label.toUpperCase()));
  const claims: string[] = [];
  let inPeriod = false;
  for (const source of text.normalize("NFKC").replace(/\*\*|__|`/gu, "").split(/\r?\n/u)) {
    const line = source.trim();
    if (/^#{1,6}\s+/u.test(line)) {
      inPeriod = period.test(line) && Object.values(periods).filter(pattern => pattern.test(line)).length === 1;
      continue;
    }
    if (!inPeriod) continue;
    const item = /^(?:(?:[-*+]|\d+[.)])\s+)?([^:|]+):\s*(\S.*)$/u.exec(line);
    if (!item) continue;
    const label = item[1].replace(/\s+/gu, "").replace(/\([^()]*\)$/u, "").toUpperCase();
    if (!names.has(label)) continue;
    for (const amount of overallAmounts(item[2])) claims.push(`${target.name} ${target.label} ${amount}`);
  }
  return claims.join("\n");
}
