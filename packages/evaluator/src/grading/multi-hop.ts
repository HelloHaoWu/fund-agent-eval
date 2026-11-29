export type HopChoice = { value: string; aliases?: string[]; percentage?: number };
export type HopComparison = {
  key: HopChoice;
  values: number[];
  metrics?: string[][];
  required_metrics?: number[];
  ranking?: [number, number];
  date?: string;
  release_date?: string;
};
export type HopSpec = {
  label: string;
  comparisons: HopComparison[];
  output: string[];
  choices: HopChoice[];
  input?: { choices: HopChoice[]; expected: string[]; reference_only?: boolean };
  response_style?: "natural";
};

const normalize = (text: string) => text.normalize("NFKC").replace(/[−–]/gu, "-")
  .replace(/\*\*|__|`/gu, "").replace(/\s+/gu, "");
const canon = (text: string) => normalize(text)
  .replace(/(\d{4})[-年/](\d{1,2})[-月/](\d{1,2})日?/gu, (_, y: string, m: string, d: string) =>
    y + "-" + m.padStart(2, "0") + "-" + d.padStart(2, "0"));
const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&").replaceAll("$", "\\$");

function mentions(text: string, choices: HopChoice[]): string[] {
  const canonical = canon(text.replace(/\r?\n/gu, "；"));
  return choices.filter(choice => choice.percentage === undefined ? [choice.value, ...(choice.aliases ?? [])].some(alias => {
    const key = canon(alias);
    return key.length > 0 && new RegExp((/^\d/u.test(key) ? "(?<!\\d)" : "") + escape(key)
      + (/\d$/u.test(key) ? "(?!\\d)" : ""), "u").test(canonical);
  }) : percentages(canonical).some(amount => equalPercentage(choice.percentage!, amount))).map(choice => choice.value);
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every(value => b.includes(value));

const ordinal = /^(?:#{1,6}\s*)?(?:\*\*)?\s*(?:第\s*([一二三四五六1-6])\s*(?:小问|[步跳问])|([一二三四五六1-6])\s*(?:[、)）]|\.(?!\d)))/u;
const summaryHeading = /^#{1,6}\s*(?:小结|总结|汇总|总览)/u;
const scopeLabel = /^\s*(?:[-*]\s+)?(?:\*\*)?[「“]?(?:比较范围|参与比较|比较对象|候选范围|沿用(?:对象|日期)?)[」”]?(?:\*\*)?\s*[:：]/u;
const resultLabel = /^\s*(?:[-*]\s+)?(?:\*\*)?[「“]?(?:本步结果|本步结论|本轮结果|本轮结论|筛选结果|结果|结论|答案)[」”]?(?:\*\*)?\s*[:：]/u;

function splitHops(answer: string): Map<number, string[]> {
  const sections = new Map<number, string[]>();
  let current: number | undefined;
  for (const line of answer.split(/\r?\n/u)) {
    if (summaryHeading.test(line)) {
      current = undefined;
      continue;
    }
    const match = ordinal.exec(line);
    if (match) {
      const marker = match[1] ?? match[2];
      const index = "一二三四五六".includes(marker) ? "一二三四五六".indexOf(marker) + 1 : Number(marker);
      current = sections.has(index) ? undefined : index;
      if (current !== undefined) sections.set(current, [line.slice(match[0].length)]);
    } else if (current !== undefined) {
      sections.get(current)!.push(line);
    }
  }
  return sections;
}

function percentages(text: string) {
  return [...text.matchAll(/(?<![\d.<>≤≥])([+-]?\d+(?:\.\d+)?)%/gu)].map(([, token]) => ({
    value: Number(token), decimals: token.split(".")[1]?.length ?? 0,
  }));
}

const equalPercentage = (expected: number, shown: ReturnType<typeof percentages>[number], minDecimals = 2) =>
  Math.abs(shown.value - expected) <= 0.5 * 10 ** -Math.max(minDecimals, shown.decimals) + 1e-10;

const tableCells = (line: string) => line.replace(/^\||\|$/gu, "").split("|");

function datedValueRow(lines: string[], headerIndex: number, inherited: HopSpec["input"]): [string, string] | undefined {
  if (!inherited || inherited.reference_only || inherited.expected.length !== 1) return undefined;
  let date: string | undefined;
  let value: string | undefined;
  const subjects: string[] = [];
  for (const line of lines.slice(headerIndex + 2)) {
    if (!/^\s*\|/u.test(line)) break;
    const cells = tableCells(normalize(line));
    if (cells.length !== 2) break;
    const [label, content] = cells;
    if (/^(?:基金(?:名称|代码)?|产品(?:名称|代码)?|标的)$/u.test(label)) subjects.push(content);
    if (/^(?:日期|统计日|统计日期|观测日期|数据日期|考察日|考察日期)$/u.test(label)) {
      if (date !== undefined) return undefined;
      date = canon(content);
    }
    if (/^(?:数值|指标值|回报率|收益率)$/u.test(label)) {
      if (value !== undefined) return undefined;
      value = content;
    }
  }
  if (date && /^\d{4}-\d{2}-\d{2}$/u.test(date) && value &&
      same(mentions(subjects.join("；"), inherited.choices), inherited.expected)) return [date, value];
}

function comparisonRows(lines: string[], choices: HopChoice[], step: HopSpec) {
  let percentColumns: boolean[] = [];
  let blockCandidate = "";
  return lines.flatMap((line, index) => {
    const clean = normalize(line);
    // The first column identifies the candidate. Later columns can contain a
    // different date (such as the next disclosure) or a fund used as context.
    const cells = tableCells(clean);
    const header = cells.length > 1 && /^\s*\|?[\s:|-]*--[\s:|-]*$/u.test(lines[index + 1] ?? "");
    let datedRow: [string, string] | undefined;
    if (header) {
      percentColumns = cells.map(cell => /%|日增长率|涨跌幅|回报率|收益率|净值变化率/u.test(cell));
      if (cells.length === 2 && /^(?:项目|字段|属性)$/u.test(cells[0]) && /^(?:内容|取值|值)$/u.test(cells[1])) {
        datedRow = datedValueRow(lines, index, step.input);
      }
      if (!datedRow) return [];
    }
    if (cells.length === 1) percentColumns = [];
    const candidateColumn = cells.length > 1 ? cells.findIndex(cell => mentions(cell, choices).length === 1) : -1;
    if (/^#{1,6}\s/u.test(line)) blockCandidate = mentions(line, choices).length === 1 ? line : "";
    const contents = cells.map((cell, i) => percentColumns[i] && /^[+-]?\d+(?:\.\d+)?$/u.test(cell)
      ? cell + "%" : cell).filter((_, i) => i !== candidateColumn);
    const rows = datedRow ? [datedRow]
      : cells.length > 1 ? candidateColumn < 0 ? [] : [[cells[candidateColumn], contents.join("|")]]
      : clean.split(";").flatMap(clause => {
        if (mentions(clause, choices).length <= 1) return [[mentions(clause, choices).length ? clause : blockCandidate, clause]];
        return clause.split(/[<>＜＞]|[，,、]/u).map(part => [part, part]);
      });
    return rows.flatMap(([candidate, content]) => {
      const [key, other] = mentions(candidate, choices);
      if (!key || other) return [];
      const text = content
        .replace(/\((?:未超|未达|超过?|大于|小于|低于|高于|不超过|不低于|[<>≤≥])[^()]*\)/gu, "")
        .replace(/\d{4}[-年/]\d{1,2}[-月/]\d{1,2}日?|\d{1,2}月\d{1,2}日|\d{1,2}-\d{2}(?!\d)/gu, "");
      const values = percentages(text);
      const dateOnly = step.comparisons.some(row => row.key.value === key && row.date);
      const rankOnly = step.comparisons.some(row => row.key.value === key && row.ranking);
      const numericText = text.replace(/,(?=\d{3}\b)/gu, "");
      return values.length || dateOnly && /\d{4}-\d{2}-\d{2}/u.test(canon(content)) ||
        rankOnly && /(?<![\d.])\d+(?![\d.])/u.test(numericText)
        ? [{ key, values, content, numericText }] : [];
    });
  });
}

type Quantity = ReturnType<typeof percentages>[number];
type ComparisonRow = ReturnType<typeof comparisonRows>[number] & {
  metrics?: { index: number; amount: Quantity }[];
  releaseDates?: string[];
  rankings?: [number, number][];
};

function attributedMetrics(rows: ComparisonRow[], candidate: HopComparison, index: number) {
  const named = rows.flatMap(row => row.metrics ?? []).filter(metric => metric.index === index);
  return named.length || candidate.values.length !== 1 ? named.map(metric => metric.amount) : rows.flatMap(row => row.values);
}

function comparisonValues(rows: ComparisonRow[], candidate: HopComparison, natural: boolean): boolean {
  const attributed = rows.filter(row => row.key === candidate.key.value);
  const values = attributed.flatMap(row => row.values);
  const amountsMatch = candidate.metrics || natural && candidate.required_metrics?.length ? candidate.values.every((value, index) => {
    const amounts = attributedMetrics(attributed, candidate, index);
    const required = !natural || candidate.required_metrics?.includes(index);
    return (!required || amounts.length > 0) && amounts.every(amount => equalPercentage(value, amount, candidate.ranking ? 1 : 2));
  }) : !candidate.values.length || values.some((_, offset) => candidate.values.every((value, i) =>
    values[offset + i] && equalPercentage(value, values[offset + i])));
  const rankings = attributed.flatMap(row => row.rankings ?? []);
  const rankMatches = !candidate.ranking || (attributed.some(row => row.rankings) ?
    (natural || rankings.length > 0) && rankings.every(([rank, size]) => rank === candidate.ranking![0] && size === candidate.ranking![1]) :
    attributed.some(row => candidate.ranking!.every(value =>
      new RegExp("(?<![\\d.])" + value + "(?![\\d.])", "u").test(row.numericText))));
  const dateMatches = !candidate.date || natural && !attributed.some(row => datesIn(row.content).length) ||
    attributed.some(row => canon(row.content).includes(candidate.date!));
  const releaseDates = attributed.flatMap(row => row.releaseDates ?? []);
  const releaseMatches = !candidate.release_date || (natural || releaseDates.length > 0) && releaseDates.every(date =>
    date === candidate.release_date || date.length === 5 && date === candidate.release_date!.slice(5));
  return amountsMatch && rankMatches && dateMatches && releaseMatches;
}

const releaseLabel = /(?:报告|公告)?(?:实际)?(?:发布|公布|披露)(?:日期|日|时间)/u;
const shortDate = String.raw`\d{1,2}月\d{1,2}[日号]`;
const datePattern = String.raw`(?:\d{4}-\d{2}-\d{2}|${shortDate})`;
const tentative = /(?:无法|不能|难以|不敢|还没法)(?:判断|确定|确认)|不确定|可能(?:是|为|首次|第一次|(?:最|更)[高低大小早晚])|假设|或许/u;
const negative = /并非|不是|不(?:符合|满足|达标|通过|入选|合格)|未(?:符合|满足|达标|通过|能(?:满足|达标))|尚未|没有(?:一个|一只|达标|满足|符合)/u;
const excluded = /不(?:参与|纳入|作比较|计入|采用|应使用|应采用)|未采用|仅供参考|^顺带(?:核对|查|看)/u;
const comparePredicate = /最(?:[高低大小多少早先强优好]|靠前)|更(?:[高低大小多少快早强优好]|靠前)|高(?:出|了)?(?=[+-]?\d+(?:\.\d+)?个百分点)|为正|[正负]增长|符合|满足|达标|入选|选中|选出|排名第一|排(?:名)?第[一二三123]|第[一二三123]名|(?:首(?:次|个)|第一次)(?:同时)?(?:出现|达到|超过|低于|满足|符合)/u;
const topGroup = /(?:前|最(?:高|低|早|好|多)的|最早成立的)([两二三四234])(?:名|位|只|个|家|天|日|款)/u;
const listBinding = /^的?(?:产品|基金|ETF|日期|交易日|候选)?(?:是|为|包括|分别是|分别为|依次是|依次为|[:=])[:=]?/iu;
const declaredList = /^的?(?:产品|基金|ETF|日期|交易日|候选)?的?(?:(?:如下|如下表|见下表|列在下面|是|为)[:=]?|(?:包括|分别是|分别为|依次是|依次为)?[:=])$/iu;
const proseParts = (line: string) => canon(line).replace(/^#{1,6}|^[-*](?!\d)/u, "")
  .split(/[；;。！!？?]/u).filter(Boolean);

function mainHopLines(lines: string[]): string[] {
  const result: string[] = [];
  let appendix = false;
  for (const line of lines) {
    const plain = canon(line).replace(/^#+/u, "");
    if (/^(?:顺便补充对照|补充对比(?:这|这几|这四|周边)|参考附近|我另外核对(?:了)?前几轮)/u.test(plain)) appendix = true;
    if (/^(?:最终(?:结论|答案)|更正(?:结论|答案)?|修正(?:结论|答案)?)(?:是|为|:)/u.test(plain) || resultLabel.test(line)) appendix = false;
    if (appendix) continue;
    if (/^(?:如果所指|若你问的其实是|如果你问的其实是)/u.test(plain)) continue;
    result.push(line.replace(/(?:如果所指|若你问的其实是|如果你问的其实是)[^。]*。?/gu, ""));
  }
  return result;
}

function mentionedSpans(text: string, choices: HopChoice[]) {
  return choices.flatMap(({ value, aliases }) => [value, ...(aliases ?? [])].flatMap(alias => {
    const token = canon(alias);
    if (!token) return [];
    const regex = new RegExp((/^\d/u.test(token) ? "(?<!\\d)" : "") + escape(token)
      + (/\d$/u.test(token) ? "(?!\\d)" : ""), "giu");
    return [...text.matchAll(regex)].map(match => ({ value, index: match.index, end: match.index + token.length }));
  })).sort((a, b) => a.index - b.index || b.end - a.end).filter((match, index, matches) =>
    !matches.slice(0, index).some(prior => prior.index <= match.index && prior.end >= match.end && prior.value === match.value));
}

const unique = (items: string[]) => [...new Set(items)];
const unavailableAside = /^(?:\d+[.)、])?(?:另一种情况(?:是)?|假如|如果|若)[^。]*(?:没有(?:留存|披露|记录|找到)|现有数据无法(?:判断|确认)|缺少[^，,]{0,18}数据)/u;
const endpointPrefix = /(?<!截)(?:至|到|→|->)$/u;
const releasePrefix = /(?:发布|公布|披露)(?:日期|日|时间)?(?:是|为|于|:)?$/u;
const releaseSuffix = /^(?:发布|公布|披露)(?:的|了|报告|公告|版|[，,。：:；;)]|$)/u;

function datesIn(text: string): string[] {
  return [...canon(text).matchAll(new RegExp(datePattern, "gu"))].map(([date]) =>
    date.includes("月") ? date.replace(/(\d{1,2})月(\d{1,2})[日号]/u, (_, m: string, d: string) =>
      m.padStart(2, "0") + "-" + d.padStart(2, "0")) : date);
}

function metricColumnDate(header: string): string | undefined {
  const match = /^(?:(\d{4})-)?(\d{1,2})-(\d{1,2})(?:当日|单日|日)?(?:涨跌幅|涨幅|跌幅|增长率)(?:\(%\))?$/u.exec(header);
  if (!match) return;
  return [match[1], match[2].padStart(2, "0"), match[3].padStart(2, "0")].filter(Boolean).join("-");
}

function dateRole(text: string, index: number, end: number) {
  const before = text.slice(0, index);
  return /(?:下一(?:次|个)?(?:公布|发布|披露)(?:净值)?|次日)\($/u.test(before) || endpointPrefix.test(before) ? "endpoint"
    : releasePrefix.test(before) || releaseSuffix.test(text.slice(end)) ? "release" : "candidate";
}

function primaryMentions(text: string, choices: HopChoice[], separateReleaseDates: boolean) {
  return mentionedSpans(text, choices).filter(({ value, index, end }) => {
    if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) return true;
    const role = dateRole(text, index, end);
    return role === "candidate" || role === "release" && !separateReleaseDates;
  });
}

function metricValues(text: string, labels: string[][], implicitPercentage = false) {
  const fields = labels.flatMap((aliases, index) => aliases.map(alias => ({ label: canon(alias), index })))
    .filter(field => field.label).sort((a, b) => b.label.length - a.label.length);
  if (!fields.length) return [];
  const labelPattern = new RegExp(fields.map(field => escape(field.label)).join("|"), "gu");
  const hits = [...text.matchAll(labelPattern)];
  return hits.flatMap((hit, position) => {
    const tail = text.slice(hit.index + hit[0].length, hits[position + 1]?.index);
    const expression = tail.match(/^(?:率|占比|比例|仓位)?(?:\(%\))?(?:分别|为|是|占|达到|为约|约为|约|前|[:=≈]|\(|上涨|下跌|下滑|负|下降)*([+-]?\d+(?:\.\d+)?)(%)?/u);
    if (!expression || !expression[2] && (!implicitPercentage || /^\d{4}-\d/u.test(tail.slice(expression.index)))) return [];
    const amount = percentages(expression[1] + "%")[0];
    if (/下跌|下降|下滑|负/u.test(expression[0]) && !expression[1].startsWith("+")) amount.value = -Math.abs(amount.value);
    return [{ index: fields.find(field => field.label === hit[0])!.index, amount }];
  });
}

function rankPairs(text: string): [number, number][] {
  return [
    ...[...text.matchAll(/(?:第)?(\d+)(?:名)?(?:\/|[,，(]?(?:同类)?(?:一共|总计|共有|共))(\d+)(?![\d.%])/gu)]
      .map(([, rank, count]): [number, number] => [Number(rank), Number(count)]),
    ...[...text.matchAll(/(\d+)只(?:同类基金|基金)?(?:里|中)排(?:在|名)?第?(\d+)(?!\d)/gu)]
      .map(([, count, rank]): [number, number] => [Number(rank), Number(count)]),
  ];
}

function naturalRows(lines: string[], choices: HopChoice[], step: HopSpec, inheritedSubject?: string) {
  const rows: ComparisonRow[] = [];
  const compared: string[] = [];
  const tableSubjects: string[] = [];
  const separateReleaseDates = step.comparisons.some(candidate => candidate.release_date);
  const answerDate = step.input?.expected.length === 1 && /^\d{4}-\d{2}-\d{2}$/u.test(step.input.expected[0])
    ? step.input.expected[0] : undefined;
  let headers: string[] = [];
  let block: string | undefined;
  const add = (key: string, cells: string[], tableHeaders?: string[]) => {
    const spec = step.comparisons.find(candidate => candidate.key.value === key);
    const content = cells.join("、");
    const releaseDates = tableHeaders ? cells.flatMap((cell, index) =>
      releaseLabel.test(tableHeaders[index]) ? datesIn(cell) : []) :
      [...content.matchAll(new RegExp(`${releasePrefix.source.replace(/\$$/u, "")}(${datePattern})|(${datePattern})(?=${releaseSuffix.source.replace(/^\^/u, "")})`, "gu"))]
        .flatMap(match => datesIn(match[1] ?? match[2]));
    const metricClaims = spec?.metrics && (tableHeaders ? cells.flatMap((cell, index) => {
      const header = tableHeaders[index];
      const date = metricColumnDate(header);
      if (answerDate && date) {
        if (date !== answerDate && date !== answerDate.slice(5)) return [];
        return metricValues("日涨跌幅:" + cell, spec.metrics!, true);
      }
      const label = header.replace(/\([^()]+\)/gu, "").replace(/^期间(?=收益)/u, "区间");
      const rankLabel = spec.ranking && /^(?:相对位置|同类分位|排名分位|名次占比)$/u.test(label) ? spec.metrics?.at(-1)?.[0] : undefined;
      const nextMetric = spec.metrics!.flat().find(alias => /到下一次公布净值时的涨幅|到下一披露日的净值变化/u.test(alias));
      const nextLabel = nextMetric && /^(?:次日(?:日)?增长率|下一次公布时|下一次公布净值|区间涨幅)$/u.test(label)
        ? nextMetric : undefined;
      const datePrefix = nextLabel ? new RegExp("^" + datePattern, "u") : undefined;
      const periodLabels = /^(?:(?:近|过去)[一二三四五六七八九十\d]+(?:个?月|年)|今年以来|年初至今)$/u.test(label)
        ? spec.metrics!.flatMap(aliases => {
          const matching = aliases.find(alias => canon(alias).startsWith(label));
          return matching ? [matching] : [];
        }) : [];
      if (/→|⟶|⇒|->|←|⟵|⇐|<-/u.test(cell)) return [];
      return metricValues((nextLabel ?? rankLabel ?? (periodLabels.length === 1 ? periodLabels[0] : label)) + ":" +
        (datePrefix ? cell.replace(datePrefix, "") : cell), spec.metrics!, true);
    }) : metricValues(content, spec.metrics));
    const rankColumn = tableHeaders?.findIndex(header => /名次|排名/u.test(header)) ?? -1;
    const sizeColumn = tableHeaders?.findIndex(header => /总数|(?:同类|样本|产品|基金)(?:数量|只数|样本量)/u.test(header)) ?? -1;
    const rankCell = cells[rankColumn];
    const sizeCell = cells[sizeColumn]?.match(/^(\d+)(?:只|家|个)?$/u)?.[1];
    const rank = rankCell?.match(/^第?(\d+)名?$/u)?.[1];
    const rankings: [number, number][] = rank && sizeCell ? [[Number(rank), Number(sizeCell)]]
      : rankPairs(rankCell ?? content);
    rows.push({
      key, content, numericText: content, values: percentages(content.replace(
        /(?:不低于|不高于|不超过|高于|低于|大于|小于|未超过?|超过?|至少|至多|不到|[<>≥≤]=?)[+-]?\d+(?:\.\d+)?%/gu, "",
      ).replace(/(?:下跌|下滑|跌幅)(?:了|为|约|:)*?(\d+(?:\.\d+)?)%/gu, "、-$1%")), metrics: metricClaims,
      releaseDates, rankings,
    });
  };
  lines.forEach((line, index) => {
    const text = canon(line);
    const cells = tableCells(text);
    if (cells.length > 1 && /^[\s:|-]*--[\s:|-]*$/u.test(lines[index + 1] ?? "")) {
      headers = cells;
      return;
    }
    if (cells.length > 1 && headers.length === cells.length) {
      const preferred = headers.map((header, column) => ({ header, column })).filter(({ header }) =>
        !(separateReleaseDates && releaseLabel.test(header)) && !/下一(?:次|个)?(?:公布|发布|披露)|次日|期末|终止|结束|报告期|截止/u.test(header));
      const byColumn = preferred.flatMap(({ column }) => {
        const keys = mentions(cells[column], choices);
        return keys.length === 1 ? [{ column, key: keys[0] }] : [];
      });
      const [match] = byColumn;
      if (match) {
        compared.push(match.key);
        const subjectColumns = inheritedSubject && step.input ? headers.map(header => mentions(header, step.input!.choices)) : [];
        const subjects = inheritedSubject && step.input
          ? unique([...subjectColumns.flat(), ...cells.flatMap(cell => mentions(cell, step.input!.choices))]) : [];
        if (subjects.length && !subjects.includes(inheritedSubject!)) tableSubjects.push(...subjects);
        add(match.key, cells.map((cell, column) => column === match.column ||
          subjectColumns[column]?.length && !subjectColumns[column].includes(inheritedSubject!) ? "" : cell), headers);
      }
      return;
    }
    headers = [];
    const keys = unique(primaryMentions(text, choices, separateReleaseDates).map(match => match.value));
    if (/^\s*#/u.test(line) || keys.length === 1 && /^(?:\*\*[^*]+\*\*[:：]?|[^。！？；,，]+[:：])\s*$/u.test(line)) {
      block = keys.length === 1 ? keys[0] : undefined;
    } else if (!text) {
      block = undefined;
    }
    for (const sentence of proseParts(line)) {
      if (unavailableAside.test(sentence)) continue;
      if (inheritedSubject && step.input) {
        const subjects = mentions(sentence, step.input.choices);
        if (subjects.some(key => key !== inheritedSubject) && /^(?:补充(?:说明)?|如果|假如)/u.test(sentence)) continue;
        if (subjects.length && !subjects.includes(inheritedSubject) && percentages(sentence).length &&
            primaryMentions(sentence, choices, separateReleaseDates).length) tableSubjects.push(...subjects);
      }
      let subject = block;
      for (const clause of sentence.split(/[,，、]/u)) {
        if (excluded.test(clause)) continue;
        const named = primaryMentions(clause, choices, separateReleaseDates);
        const keys = unique(named.map(match => match.value));
        compared.push(...keys);
        if (keys.length === 1) {
          if (!/^(?:比|较|相比|相较|而非)/u.test(clause)) subject = keys[0];
        } else if (keys.length > 1) {
          subject = undefined;
        }
        if (subject) add(subject, [clause]);
      }
    }
  });
  return { rows, compared: unique(compared), tableSubjects: unique(tableSubjects) };
}

function namedHandoff(lines: string[], choices: HopChoice[]) {
  return unique(lines.flatMap(proseParts).flatMap(line => line.split(/[,，]/u)).flatMap(clause => {
    const binding = /(?:沿用|承接|按上文指的|(?:刚才|上(?:一)?[轮题问]|前一轮)(?:的)?(?:获得(?:的)?结论|筛选出|挑出|选出|选定|选中|胜出|获胜|选了|选的|确定出))(.*)/u.exec(clause);
    return binding ? mentions(binding[1].split(/和|与|及|对比|相比|同时|另外/u)[0], choices) : [];
  }));
}

function declaredGroup(lines: string[], count: number, candidatesIn: (text: string) => ReturnType<typeof mentionedSpans>) {
  const content = lines.slice(lines.findIndex(line => Boolean(line.trim())));
  const rankedTable = /^\s*\|/u.test(content[0] ?? "") && /^[\s:|-]*--[\s:|-]*$/u.test(content[1] ?? "");
  const rankColumn = rankedTable ? tableCells(canon(content[0])).findIndex(cell => /^(?:序号|名次|排名|位次|排序)$/u.test(cell)) : -1;
  if (rankedTable && (rankColumn < 0 || /^\s*\|/u.test(content[count + 2] ?? ""))) return [];
  const block = rankedTable ? content.slice(2, count + 2) : content.slice(0, count);
  if (block.length !== count || !rankedTable && /^\s*\d+[.)、]\s/u.test(content[count] ?? "")) return [];
  const items = block.flatMap((line, index) => {
    const text = canon(line);
    if (rankedTable) {
      const cells = tableCells(text);
      if (!/^\s*\|/u.test(line) || cells[rankColumn] !== String(index + 1)) return [];
      const keys = unique(candidatesIn(cells.filter((_, column) => column !== rankColumn).join("|")).map(key => key.value));
      return keys.length === 1 ? keys : [];
    }
    const entry = text.match(/^(\d+)[.)、](.*)$/u);
    if (!entry || Number(entry[1]) !== index + 1) return [];
    const keys = unique(candidatesIn(entry[2].split(/[,，。]/u)[0]).map(key => key.value));
    return keys.length === 1 ? keys : [];
  });
  return unique(items).length === count ? items : [];
}

function explicitDateSelection(sentence: string, candidatesIn: (text: string) => ReturnType<typeof mentionedSpans>) {
  const isDate = (value: string) => /^\d{4}(?:年|-\d{2}-\d{2})$/u.test(value);
  if (!candidatesIn(sentence).some(key => isDate(key.value))) return undefined;
  const dates = (text: string) => unique(candidatesIn(text).filter(key => isDate(key.value)).map(key => key.value));
  const start = /^(?:如果|若)?(?:以|从)([^，,。]{2,20}?)(?:为起始日|算起|开始)/u.exec(sentence);
  if (start && !negative.test(sentence) && /(?:上涨(?:幅度|幅)?|涨幅|净值变化)[^，,。]{0,12}?最[高大]/u.test(sentence)) {
    return dates(start[1]);
  }
  let handled = false;
  const selected = sentence.split(/[,，]/u).flatMap(clause => {
    if (negative.test(clause)) return [];
    if (/未(?:能|曾)?(?:首次|第一次|超过|达到)|不算/u.test(clause)) {
      handled ||= dates(clause).length > 0;
      return [];
    }
    const first = /(?:首次|第一次|第[一1]个)[“"「]?(?:单日|当日|当天)?(?:日)?(?:涨跌|涨|跌|回撤|收益|回报)?(?:幅|率)?(?:达到|超过|低于|高于|突破|满足)/u.exec(clause);
    if (first) {
      const before = clause.slice(0, first.index);
      const subject = before.split(/(?:才)?是/u)[0];
      const keys = dates(subject);
      handled ||= keys.length > 0;
      if (keys.length === 1) return keys;
    }
    const only = /(?:只有|仅有|唯有)([^；;。]{2,35}?)(?:低于|不到|高于|超过|达到|不低于|不超过)[+-]?\d+(?:\.\d+)?%/u.exec(clause);
    if (!only) return [];
    const keys = dates(only[1]);
    handled ||= keys.length > 0;
    return keys.length === 1 ? keys : [];
  });
  return handled ? selected : undefined;
}

function naturalSelection(lines: string[], choices: HopChoice[], separateReleaseDates = false) {
  const candidatesIn = (text: string) => primaryMentions(text, choices, separateReleaseDates);
  const statements = lines.filter(line => !/^\s*[|>]/u.test(line))
    .flatMap(line => proseParts(line.replace(/[^。；;！!?？]*[?？]/gu, "")))
    .filter(statement => !tentative.test(statement));
  if (choices.length > 0 && choices.every(choice => choice.percentage !== undefined)) {
    const amounts = statements.filter(statement => !negative.test(statement)).flatMap(percentages);
    return choices.filter(choice => amounts.length > 0 && amounts.every(amount =>
      equalPercentage(choice.percentage!, amount))).map(choice => choice.value);
  }
  const selected: string[][] = [[], [], [], []];
  for (const [index, line] of lines.entries()) {
    const heading = canon(line);
    const group = topGroup.exec(heading);
    if (!group || negative.test(heading) || tentative.test(heading) ||
        !declaredList.test(heading.slice(group.index + group[0].length))) continue;
    const count = ({ 两: 2, 二: 2, 三: 3, 四: 4 } as Record<string, number>)[group[1]] ?? Number(group[1]);
    selected[3].push(...declaredGroup(lines.slice(index + 1), count, candidatesIn));
  }
  for (const raw of statements) {
    const sentence = /(?:不是|并非).+而是/u.test(raw) ? raw.replace(/^.*而是/u, "答案是") : raw;
    const dateSelection = explicitDateSelection(sentence, candidatesIn);
    if (dateSelection !== undefined) {
      selected[3].push(...dateSelection);
      continue;
    }
    const explicitWeek = /^第[一二三四五六七八九十\d]+周\((.+)\)$/u.exec(sentence);
    const justChoice = explicitWeek?.[1] ?? sentence.replace(/\([^()]*\)\s*$/u, "");
    const standalone = candidatesIn(justChoice);
    if (!negative.test(sentence) && standalone.length === 1 &&
        /^(?:是|为|所以(?:是)?|选择|选)?$/u.test(justChoice.slice(0, standalone[0].index)) &&
        /^:?(?:开头|开始)?(?:那|这一?)?(?:一)?周(?:[:(]?[\d月日号至~～—/-]+\)?)?$|^:?(?:(?:至|到)[\d月日号-]+)?$/u
          .test(justChoice.slice(standalone[0].end))) {
      selected[0].push(standalone[0].value);
      continue;
    }
    const whole = candidatesIn(sentence);
    if (whole.length && /^(?:是|为|所以(?:是)?|选择|选)?$/u.test(sentence.slice(0, whole[0].index)) &&
        whole.slice(1).every((key, index) => /^(?:[、,，和与及]|以及|还有)$/u.test(sentence.slice(whole[index].end, key.index))) &&
        /^:?$/u.test(sentence.slice(whole.at(-1)!.end))) {
      selected[0].push(...whole.map(key => key.value));
      continue;
    }
    const group = topGroup.exec(sentence);
    if (group && !negative.test(sentence)) {
      const after = sentence.slice(group.index + group[0].length);
      const declared = listBinding.test(after);
      const list = declared
        ? after.replace(listBinding, "").split(/[,，](?:其[中余他]|分别(?:为|是)|而|比)/u)[0] : sentence.slice(0, group.index);
      const picks = candidatesIn(list);
      if (picks.length) selected[declared ? 3 : 2].push(...picks.map(match => match.value));
      continue;
    }
    let namedSubject: string | undefined;
    let namedAlternatives: string[] = [];
    for (const clause of sentence.split(/[,，]/u)) {
      if (negative.test(clause) || excluded.test(clause)) {
        namedSubject = undefined;
        continue;
      }
      const background = /^(?:在|于)(?:\d{4}-\d{2}-\d{2}|\d{1,2}月\d{1,2}[日号])(?:至|到)[^:]{0,22}?(?:期间|范围内|区间(?:内|中))/u.exec(clause);
      const keys = candidatesIn(clause).filter(key => key.index >= (background?.[0].length ?? 0));
      const seen = unique(keys.map(key => key.value));
      const startsAt = /(?:首次|第一次)(?:出现)?(?:单日|当日)?(?:下跌|上涨|负增长|正增长)(?:在|的日期(?:是|为)|是在)/u.exec(clause);
      if (startsAt) {
        const pick = candidatesIn(clause.slice(startsAt.index + startsAt[0].length));
        selected[3].push(...pick.map(key => key.value));
        continue;
      }
      const leading = keys[0];
      if (leading) {
        const before = clause.slice(0, leading.index);
        const after = clause.slice(leading.end).replace(/^\([^()]*\)/u, "");
        if (/^(?:是|为|答案是|结论:)?$/u.test(before) &&
            /^(?:(?:当[天日]|单日)(?:涨了|上涨了)$|的[^,，:]{0,26}(?:不到|低于|超过|高于)\d+(?:\.\d+)?%$)/u.test(after)) {
          selected[2].push(leading.value);
          continue;
        }
        if (!before && /^(?:符合条件|满足(?:这|两|双)?(?:个|项)?条件)$|^的(?:日|当日|单日)?(?:涨跌幅|涨幅|跌幅|回报|净值)?更[高低]$/u.test(after)) {
          selected[3].push(leading.value);
          continue;
        }
      }
      if (seen.length) {
        namedAlternatives = unique([...namedAlternatives, ...seen]).slice(-2);
      }
      const binding = /(?:首选|建议选|应选|可以选|选的是|(?:(?:本步|本轮)?(?:答案|结果|结论)|起点|起始日)(?:是|为|:)|所以是|(?:最高|最低|最多|最早|最前|最靠前|最强|最好|首次(?:满足|达到|符合))(?:的(?:[日期基金产品天两三四二1234]+)?)?(?:是|为|[:=]))/u.exec(clause);
      if (binding) {
        if (/(?:上(?:一)?轮|前一轮|刚才|此前)(?:的)?$/u.test(clause.slice(0, binding.index))) continue;
        const following = clause.slice(binding.index + binding[0].length)
          .replace(/^(?:只有|仅有|唯有)(?:一|1)(?:只|个|天|家|项)[^:]{0,12}[:=]/u, "")
          .replace(/\([^()]*(?:\d%|百分点)[^()]*\)/gu, "").split(/(?:[:;]|因为|相比|相较|比起)/u)[0];
        const explicit = /^(?:(?:本步|本轮)?(?:答案|结果|结论)|选的是|所以是)/u.test(binding[0]) ||
          /最高的(?:两|三|四|二|[2-4])(?:天|日|只|家)/u.test(binding[0]);
        const selectedKeys = candidatesIn(following);
        if (selectedKeys.length || explicit) {
          const target = unique(selectedKeys.map(key => key.value));
          selected[explicit || target.length > 1 && /最好:|最高:|最低:/u.test(binding[0]) ? 3 : 2].push(...target);
          continue;
        }
      }
      const predicate = comparePredicate.exec(clause);
      if (!predicate) {
        const mention = keys[0];
        if (seen.length === 1) {
          namedSubject = mention.value;
        } else if (seen.length > 1) {
          namedSubject = undefined;
        }
        continue;
      }
      const left = clause.slice(0, predicate.index);
      const relation = /(?:比起|相比于|相较于|(?<![占对相])比(?!例|较|重|为|率|值|对))/u.exec(left);
      const before = keys.filter(key => key.end <= (relation?.index ?? predicate.index));
      const referred = namedAlternatives.length === 2
        ? /前者/u.test(left) ? namedAlternatives[0] : /后者/u.test(left) ? namedAlternatives[1] : undefined : undefined;
      const candidate = before.at(-1)?.value ?? referred ?? namedSubject ??
        keys.find(key => key.index >= predicate.index + predicate[0].length)?.value;
      if (candidate) {
        const strong = /最|第一|前|首次|首个|第[一二三123]/u.test(predicate[0]);
        selected[strong ? 2 : 1].push(candidate);
        namedSubject = candidate;
      }
    }
  }
  return unique(selected.findLast(group => group.length) ?? []);
}

export function readNaturalHopResult(answer: string, choices: HopChoice[]): string[] {
  return naturalSelection(mainHopLines(answer.split(/\r?\n/u)), choices);
}

function naturalConclusion(lines: string[]): string {
  const candidates = lines.filter(line => !/^\s*(?:\||>|#)/u.test(line));
  const assertion = /最高|最低|更高|更低|更靠前|(?<![不未])符合|(?<![不未])满足|(?<![不未])达标|选中|选出|首次(?:达到|超过|低于)|唯一/u;
  const emphasized = candidates.flatMap(line => [...line.matchAll(/\*\*([^*]+)\*\*/gu)].map(match => match[1]));
  const clauses = candidates.flatMap(line => line.split(/[。；;！]/u));
  const explicit = emphasized.filter(text => assertion.test(text));
  return (explicit.length ? explicit : clauses.filter(text => assertion.test(text))).join("\n");
}

function selectedConclusion(text: string, choices: HopChoice[], scopeSize: number) {
  const full = mentions(text, choices);
  if (full.length <= scopeSize) return full;
  const plain = text.replace(/\*\*/gu, "");
  const selection = plain.split(/[，,；;。]\s*(?:成立最晚|成立较晚|排名最后)/u)[0];
  const afterBinding = selection.split(/(?:仅有|只有|日期(?:是|为)|的[，,]?\s*是|依次是|分别是|是在)/u).at(-1)!
    .replace(/^.+?(?:两只|两个|两家|两天|[二三四五六2-6](?:只|个|家|天))候选中的/u, "");
  const cutoff = /(?:明显)?[高低]于|(?:更高|更低|最高|最低|更靠前)(?=\s*[（(，,。；;为]|$)|[；;。]|[，,]\s*(?:而|相比|成立最晚|最低的是)/u;
  const emphasized = [...text.matchAll(/\*\*([^*]+)\*\*/gu)].map(match => match[1]).filter(part => !resultLabel.test(part + "："));
  const candidates = [afterBinding.split(cutoff)[0], afterBinding.split(/[，,；;。]/u)[0], emphasized.join("、")];
  if (scopeSize === 1) {
    const startDate = /以\s*([^，,；;。]+?)\s*为起始日/u.exec(plain)?.[1];
    if (startDate) candidates.unshift(startDate);
    const dateClause = canon(plain);
    const rankedDates = [...dateClause.matchAll(/(\d{4}-\d{2}-\d{2})(?:更高|更低|最高|最低)(?=[,。；;为(]|$)/gu)];
    const disclosureStarts = [...dateClause.matchAll(/(\d{4}-\d{2}-\d{2})(?:到|至)下一披露日(?:\(\d{4}-\d{2}-\d{2}\))?的净值变化(?:最高|最低|最大|最小)/gu)];
    const explicitDates = [...rankedDates, ...disclosureStarts].map(match => match[1]);
    if (explicitDates.length) candidates.unshift(explicitDates.join("、"));
    const predicateIndex = plain.search(/(?:的)?(?:日增长率|回报率|净值变化)(?:最高|最低|更高|更低)/u);
    if (predicateIndex > 0) candidates.push(plain.slice(0, predicateIndex).split(/[，,；;。]/u).at(-1)!);
  }
  return candidates.map(candidate => mentions(candidate, choices)).find(selected => selected.length === scopeSize) ?? full;
}

export function scoreMultiHop(answer: string | string[], steps: HopSpec[]) {
  if (!Array.isArray(steps) || steps.length < 2) throw new Error("多跳评分缺少分步金标");
  const sections = typeof answer === "string" ? splitHops(answer) : undefined;
  if (Array.isArray(answer) && answer.length !== steps.length) throw new Error("实际对话轮数与逐跳金标不符");
  let previous: string[] = [];
  const hops = steps.map((step, index) => {
    const lines = Array.isArray(answer) ? answer[index].split(/\r?\n/u) : sections!.get(index + 1) ?? [];
    if (step.response_style === "natural" && Array.isArray(answer)) {
      const relevantLines = mainHopLines(lines).filter(line => !/^\s*>/u.test(line));
      const observedResult = naturalSelection(relevantLines, step.choices, step.comparisons.some(candidate => candidate.release_date));
      const input = step.input;
      const peers = step.comparisons.map(row => row.key);
      const inheritedArePeers = input && !input.reference_only && peers.every(peer =>
        input.choices.some(choice => choice.value === peer.value));
      const expectedCandidates = peers.map(choice => choice.value);
      const expectedScope = input?.expected ?? expectedCandidates;
      const references = input && namedHandoff(relevantLines, input.choices);
      const pinnedSubject = references?.length === 1 && !input?.reference_only && !inheritedArePeers &&
        !/^\d{4}-\d{2}-\d{2}$/u.test(references[0]) ? references[0] : undefined;
      const { rows, compared, tableSubjects } = naturalRows(relevantLines, inheritedArePeers ? input.choices : peers, step, pinnedSubject);
      const tableDateScope = input && input.choices.every(choice => /^\d{4}-\d{2}-\d{2}$/u.test(choice.value))
        ? unique(relevantLines.flatMap((line, index) => /^\s*\|[\s:|-]+$/u.test(relevantLines[index + 1] ?? "") ?
          tableCells(canon(line)).flatMap(cell => {
            const date = metricColumnDate(cell);
            return input.choices.filter(choice => date === choice.value || date === choice.value.slice(5)).map(choice => choice.value);
          }) : [])) : [];
      const observedScope = input?.reference_only ? references! : !input || inheritedArePeers ? compared :
        pinnedSubject ? unique([pinnedSubject, ...tableSubjects]) : tableDateScope.length ? unique([...tableDateScope, ...references!])
          : naturalRows(relevantLines, input.choices, step).compared;
      // A compact answer can leave surrounding candidates and inherited context implicit.
      // Missing text supplies no handoff proof; the independent tool trace can verify it.
      const scope = (observedResult.length > 0 || compared.length > 0 || observedScope.length > 0) &&
        observedScope.every(value => expectedScope.includes(value)) && compared.every(value => expectedCandidates.includes(value));
      const handoff = input && observedScope.length > 0 && previous.length > 0
        ? observedScope.some(value => !previous.includes(value)) ? false : same(observedScope, previous) ? true : null
        : null;
      const resultCredit = observedResult.filter(value => step.output.includes(value)).length
        / new Set([...observedResult, ...step.output]).size;
      const claimed = step.comparisons.filter(candidate => candidate.required_metrics?.length || rows.some(row => row.key === candidate.key.value &&
        (row.metrics?.length || row.values.length && (!candidate.metrics || candidate.metrics.length === 1) ||
          row.releaseDates?.length || row.rankings?.length || candidate.date && datesIn(row.content).length)));
      const valueCount = (!input || inheritedArePeers || observedScope.every(value => expectedScope.includes(value)))
        ? claimed.filter(row => comparisonValues(rows, row, true)).length : 0;
      previous = observedResult;
      return {
        hop: index + 1, label: step.label, scope_ok: scope, handoff_ok: handoff,
        values_ok: valueCount === claimed.length && (claimed.length > 0 || observedResult.length > 0),
        result_ok: resultCredit === 1, result_credit: resultCredit,
        observed_scope: observedScope, observed_compared: compared, observed_result: observedResult,
        expected_scope: expectedScope, expected_result: step.output, verified_values: valueCount, expected_values: claimed.length,
      };
    }
    const sectionIndex = Array.isArray(answer) ? lines.findIndex(line => /^#{1,6}\s*(?:结论|答案)\s*$/u.test(line)) : -1;
    const conclusions = lines.filter(line => resultLabel.test(line));
    if (!conclusions.length && sectionIndex >= 0) {
      const next = lines.slice(sectionIndex + 1).find(line => line.trim());
      if (next && !/^#/u.test(next)) conclusions.push(next);
    }
    const comparison = (sectionIndex < 0 ? lines : lines.slice(0, sectionIndex))
      .filter(line => !resultLabel.test(line) && !/^\s*>|^\s*(?:\*\*)?补充(?:说明|核对)?[：:]/u.test(line));
    const peers = step.comparisons.map(row => row.key);
    const scopeLines = comparison.filter(line => scopeLabel.test(line));
    const inheritedLead = comparison.find(line => /^\s*(?:\*\*)?[「“]?沿用/u.test(line));
    const dataLines = comparison.filter(line => !scopeLabel.test(line));
    const expectedCandidates = peers.map(choice => choice.value);
    const inheritedCandidates = step.input?.choices;
    const comparisonPool = !step.input?.reference_only && inheritedCandidates && peers.every(peer =>
      inheritedCandidates.some(item => item.value === peer.value)) ? inheritedCandidates : peers;
    const rows = comparisonRows(dataLines, comparisonPool, step);
    const observedCompared = [...new Set(rows.map(row => row.key))];
    const trimReference = (line: string) => line.split(/。|[，,；;]\s*另一只(?:基金)?是|\*\*[（(](?=(?:上一轮|上轮|上一步)(?:的)?(?:比较|对比)|[^\n]*(?:不参与|不纳入|不比较))/u)[0];
    const leadWithoutExcluded = inheritedLead && trimReference(inheritedLead);
    const scopeText = scopeLines.length ? Array.isArray(answer) && inheritedCandidates ? scopeLines.map(trimReference).join("\n") : scopeLines.join("\n")
      : Array.isArray(answer) && inheritedCandidates && leadWithoutExcluded ? leadWithoutExcluded : comparison.join("\n");
    const expectedScope = step.input?.expected ?? expectedCandidates;
    const observedScope = Array.isArray(answer) && !scopeLines.length && comparisonPool === (inheritedCandidates ?? peers) &&
      observedCompared.length ? observedCompared : mentions(scopeText, inheritedCandidates ?? peers);
    const scope = same(observedScope, expectedScope) && observedCompared.every(value => expectedCandidates.includes(value));
    const handoff = step.input ? previous.length > 0 && same(observedScope, previous) &&
      (comparisonPool !== inheritedCandidates || observedCompared.every(value => previous.includes(value))) : null;
    const resultText = conclusions.length ? conclusions.map(line => line.replace(resultLabel, "")).join("\n")
      : Array.isArray(answer) ? naturalConclusion(lines) : "";
    const tentative = /[?？]|(?:不是|并非|不确定|无法确定|可能(?:是|为)|假设|或许)/u.test(resultText);
    const observedResult = tentative ? [] : Array.isArray(answer)
      ? selectedConclusion(resultText, step.choices, step.output.length) : mentions(resultText, step.choices);
    const matchedOutputs = observedResult.filter(value => step.output.includes(value)).length;
    const resultCredit = matchedOutputs / new Set([...observedResult, ...step.output]).size;
    const valueCount = step.comparisons.filter(row => comparisonValues(rows, row, false)).length;
    const data = step.comparisons.length > 0 && valueCount === step.comparisons.length;
    previous = observedResult;
    return {
      hop: index + 1, label: step.label, scope_ok: scope, handoff_ok: handoff, values_ok: data,
      result_ok: resultCredit === 1, result_credit: resultCredit,
      observed_scope: observedScope, observed_compared: observedCompared, observed_result: observedResult,
      expected_scope: expectedScope, expected_result: step.output,
      verified_values: valueCount, expected_values: step.comparisons.length,
    };
  });
  const earned = hops.reduce((total, hop) => total + 0.5 * hop.result_credit
    + 0.3 * Number(hop.scope_ok && hop.handoff_ok !== false)
    + 0.2 * (hop.expected_values ? hop.verified_values / hop.expected_values : Number(hop.values_ok)), 0);
  const scopeCount = hops.filter(hop => hop.scope_ok && hop.handoff_ok !== false).length;
  const detail = steps.some(step => step.response_style === "natural") && Array.isArray(answer)
    ? `中间结果正确 ${hops.filter(hop => hop.result_ok).length}/${hops.length}，正文未发现范围或传递错误 ${scopeCount}/${hops.length}，正文明确确认传递 ${hops.filter(hop => hop.handoff_ok === true).length} 轮，已陈述数值或报告发布日期核对正确 ${hops.reduce((count, hop) => count + hop.verified_values, 0)}/${hops.reduce((count, hop) => count + hop.expected_values, 0)}。`
    : `中间结果正确 ${hops.filter(hop => hop.result_ok).length}/${hops.length}，比较范围与传递均正确 ${scopeCount}/${hops.length}，数值正确 ${hops.filter(hop => hop.values_ok).length}/${hops.length}。`;
  return { ratio: earned / hops.length, hops, detail };
}
