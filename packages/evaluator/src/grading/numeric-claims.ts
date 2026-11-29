type Amount = { value: number; precision: number; unit: string };
export type NumericScope = {
  labels: RegExp;
  periods?: readonly string[];
  periodMarker?: RegExp;
  entity?: RegExp;
  otherEntity?: RegExp;
  strictEntity?: boolean;
  exclude?: RegExp;
  holderRow?: RegExp;
  datedListMetric?: RegExp;
  tableDate?: string;
};

const quantityUnit = /万亿元?|亿元?|万元|元(?:\s*\/\s*(?:份|天|日))?|个百分点|%|bp|基点|[年只人星天份]/iu;
const amount = new RegExp(`(?<![\\d.+-])([+-]?\\d+(?:\\.\\d+)?)(?:\\s*(${quantityUnit.source}))?(?![\\d.])`, "giu");
const normalize = (text: string) => text.normalize("NFKC").replaceAll("−", "-")
  .replace(/\*\*|__|`|,(?=\d{3}(?:\D|$))/gu, "");
const date = /\d{4}[-年/]\d{1,2}[-月/]\d{1,2}日?|\d{1,2}月\d{1,2}日/gu;
const arrow = /→|⟶|⇒|->|←|⟵|⇐|<-/u;
const fullDate = "\\d{4}(?:[-/]\\d{1,2}[-/]\\d{1,2}|年\\d{1,2}月\\d{1,2}日)";
const dateArrow = new RegExp(`(?<!\\d)(${fullDate})\\s*(${arrow.source})\\s*(${fullDate})(?!\\d)`, "gu");
const direction = (mark: string) => /^(?:←|⟵|⇐|<-)$/u.test(mark) ? -1 : 1;

function canonicalDate(text: string): string {
  const [year, month, day] = text.trim().match(/\d+/gu) ?? [];
  return year?.length === 4 && month && day ? `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}` : "";
}

function parseAmounts(text: string, inheritedUnit = ""): Amount[] {
  const clean = text.replace(date, "").replace(/\(\s*(?:统计日|日期|截至)[^)]*\)/gu, "");
  return [...clean.matchAll(amount)].flatMap(match => {
    const [, number, unit] = match;
    if (!unit && !inheritedUnit) return [];
    const prefix = clean.slice(Math.max(0, match.index - 15), match.index);
    if (unit === "%" && Number(number) === 100 && /[×*]\s*$/u.test(prefix)) return [];
    if (/(?:不足|不到|低于|高于|不超过|不低于)\s*$/u.test(prefix)) return [];
    const sign = /(?:负|下跌|下降|跌幅|下滑|减少)(?:约|了|为|:|=|\s)*$/u.test(prefix) && !number.startsWith("+") ? -1 : 1;
    const value = sign === -1 ? -Math.abs(Number(number)) : Number(number);
    return [{ value, precision: number.split(".")[1]?.length ?? 0, unit: (unit ?? inheritedUnit).replace(/\s+/gu, "") }];
  });
}

function contextMatches(text: string, scope: NumericScope): boolean {
  const compact = text.replace(/\s+/gu, "");
  return (!scope.periods?.length || scope.periods.some(period => compact.includes(period))) &&
    (!scope.entity || scope.entity.test(compact)) && !scope.exclude?.test(compact);
}

function cells(line: string): string[] {
  return line.replace(/^\s*\||\|\s*$/gu, "").split("|").map(cell => cell.trim());
}

function datedArrowAmount(cell: string, header: string, row: string[], headers: string[], scope: NumericScope, heading: string): Amount[] {
  const ranges = [...`${heading}\n${header}`.matchAll(dateArrow)].map(([, left, mark, right]) => ({
    dates: [canonicalDate(left), canonicalDate(right)], direction: direction(mark),
  }));
  const period = ranges[0];
  if (!period || period.dates[0] === period.dates[1] || ranges.some(range =>
    range.direction !== period.direction || range.dates.some((value, index) => value !== period.dates[index]))) return [];
  const dates = new Set(scope.periods?.map(canonicalDate).filter(Boolean));
  const selected = period.dates.map((day, index) => dates.has(day) ? index : -1).filter(index => index >= 0);
  if (selected.length !== 1) return [];

  const entity = header.replace(/\s+/gu, "");
  if (scope.entity && (!scope.entity.test(entity) || scope.otherEntity?.test(entity))) return [];
  const qualifiers = headers.flatMap((label, index) => {
    const value = row[index].trim();
    if (!value || arrow.test(value) || /^[\s(+\-≈约大概]*\d/u.test(value)) return [];
    const metric = /^(?:所属)?(?:行业|板块)(?:分类)?$/u.test(label)
      ? [`${value}占比`, `${value}权重`, `${value}行业占比`, `${value}行业权重`]
      : [];
    return [value, ...metric];
  });
  if (![header, ...qualifiers].some(label => scope.labels.test(label)) ||
      scope.exclude?.test([heading, header, ...qualifiers].join(" "))) return [];

  // Parenthetical deltas and other notes are not dated endpoint values.
  const endpoints = cell.replace(/\([^()]*\)/gu, "");
  const mark = arrow.exec(endpoints)?.[0];
  const parts = endpoints.split(arrow);
  if (!mark || parts.length !== 2 || direction(mark) !== period.direction ||
      !parts.every(part => /^[\s+\-≈约大概]*\d/u.test(part))) return [];
  const explicitUnit = /(?:\(|单位\s*:?)\s*(万亿元?|亿元?|万元|元(?:\s*\/\s*(?:份|天|日))?|个百分点|%|bp|基点|[年只人星天份])/iu.exec(header)?.[1];
  const units = parts.map(part => parseAmounts(part)[0]?.unit);
  const values = parts.map((part, index) => parseAmounts(part, explicitUnit || units[1 - index]));
  return values.every(value => value.length === 1 && value[0].unit === values[0][0]?.unit) ? values[selected[0]] : [];
}

function tableAmounts(headers: string[], rows: string[][], scope: NumericScope, heading: string): Amount[] {
  return rows.flatMap(row => row.flatMap((cell, index) => {
    const header = headers[index] ?? "";
    if (scope.periods?.length && scope.periodMarker && arrow.test(cell)) {
      return datedArrowAmount(cell, header, row, headers, scope, heading);
    }
    // Non-value cells hold dimensions such as the date, product, or indicator name.
    const siblings = row.filter((value, other) => other !== index && (!/^\s*[+-]?\d+(?:\.\d+)?\s*(?:[%元份]|$)/u.test(value) || /\D[-年月/]\d/u.test(value)));
    const labels = [header, ...siblings].join(" ");
    if (scope.strictEntity) {
      const rowLabels = siblings.join(" ").replace(/\s+/gu, "");
      const compactHeading = heading.replace(/\s+/gu, "");
      if (scope.otherEntity?.test(rowLabels) ||
          (!scope.entity?.test(rowLabels) && scope.otherEntity?.test(compactHeading))) return [];
      const rowDates = scope.periodMarker ? rowLabels.match(scope.periodMarker) ?? [] : [];
      if (scope.periods?.length && rowDates.length && !rowDates.some(period => scope.periods!.includes(period))) return [];
    }
    if (!scope.labels.test(labels)) return [];
    if (!contextMatches(heading + " " + labels, { ...scope, periods: undefined })) return [];
    if (!contextMatches([heading, labels, headers[0]].join(" "), { labels: scope.labels, periods: scope.periods })) return [];
    if (!/^[\s(+\-≈约大概]*\d/u.test(cell)) return [];
    // Only headers or dimension cells can supply a missing unit.
    const explicit = /(?:\(|单位\s*:?)\s*(万亿元?|亿元?|万元|元(?:\s*\/\s*(?:份|天|日))?|个百分点|%|bp|基点|[年只人星天份])\s*\)?/iu.exec(labels)?.[1];
    return parseAmounts(cell, explicit);
  }));
}

function groupedDateAmounts(headers: string[], rows: string[][], scope: NumericScope, heading: string): Amount[] | undefined {
  if (!scope.tableDate || !scope.entity) return;
  const shortDate = /(?<![\d/-])(\d{1,2})[/-](\d{1,2})(?![\d/-])|(?<!\d)(\d{1,2})月(\d{1,2})[日号]/u;
  let product: "target" | "other" | undefined;
  const datedColumns = headers.flatMap((header, index) => {
    if (!index) return [];
    const name = header.replace(/\s+/gu, "");
    const long = header.match(date)?.[0];
    const full = long && canonicalDate(long);
    const short = shortDate.exec(header);
    const suffix = short && [short[1] ?? short[3], short[2] ?? short[4]].map(value => value.padStart(2, "0")).join("-");
    if (scope.otherEntity?.test(name)) product = "other";
    else if (scope.entity!.test(name)) product = "target";
    else if (full ? header.trim() !== long : short && header.trim() !== short[0]) product = undefined;
    if (!product || !full && !suffix) return [];
    const year = /\b(\d{4})\s*年/u.exec(heading)?.[1];
    return [{ index, product, matches: full ? full === scope.tableDate :
      (!year || scope.tableDate!.startsWith(year + "-")) && suffix === scope.tableDate!.slice(5) }];
  });
  if (!datedColumns.length) return;
  return rows.flatMap(row => {
    const metric = /^(?:行业|板块)占比$/u.test(headers[0]) ? row[0] + "行业占比" : row[0];
    if (!scope.labels.test(metric)) return [];
    return datedColumns.flatMap(column =>
      column.product === "target" && column.matches ? parseAmounts(row[column.index]) : []);
  });
}

export function readNumericClaims(answer: string, scope: NumericScope): Amount[] {
  const lines = normalize(answer).split(/\r?\n/u);
  const claims: Amount[] = [];
  const periods = scope.periods?.map(period => period.replace(/\s+/gu, ""));
  const markers = (text: string) => scope.periodMarker
    ? (text.replace(/\s+/gu, "").match(scope.periodMarker) ?? []) : [];
  const expectedPeriod = (text: string) => {
    const explicit = markers(text);
    return explicit.length > 0 && explicit.every(value => periods?.includes(value));
  };
  let heading = "";
  let tableIntro = "";
  let datedList = false;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (/^#{1,6}\s/u.test(line)) {
      heading = line.replace(/^#+\s+/u, "");
      datedList = false;
      if (!scope.datedListMetric?.test(heading) || !expectedPeriod(heading)) continue;
    }
    if (scope.datedListMetric && expectedPeriod(line) && scope.datedListMetric.test(line) &&
        (/[:：]$/u.test(line) || /^#{1,6}\s/u.test(line))) {
      datedList = true;
      continue;
    }
    if (datedList && /^[-*+]\s+/u.test(line)) {
      const [subject, tail] = line.split(/[:：]/u, 2);
      if (tail && (!scope.entity || scope.entity.test(subject.replace(/\s+/gu, ""))) &&
          !scope.otherEntity?.test(subject.replace(/\s+/gu, "")) &&
          (!markers(line).length || expectedPeriod(line))) {
        const value = /^\s*(?:约|大约)?\s*[+-]?\d+(?:\.\d+)?\s*%/u.exec(tail)?.[0];
        if (value) claims.push(...parseAmounts(value));
      }
    } else if (datedList && line) {
      datedList = false;
    }
    if (line.includes("|") && /^\s*\|?[\s:|-]+\s*$/u.test(lines[index + 1] ?? "") &&
      (lines[index + 1] ?? "").includes("--")) {
      const headers = cells(line);
      const rows: string[][] = [];
      index++;
      while (index + 1 < lines.length && lines[index + 1].includes("|") && lines[index + 1].trim()) {
        const row = cells(lines[++index]);
        if (row.length === headers.length) rows.push(row);
      }
      const grouped = groupedDateAmounts(headers, rows, scope, heading);
      if (grouped) claims.push(...grouped);
      else claims.push(...tableAmounts(headers, rows, scope, heading));
      if (scope.holderRow && /持有人结构/u.test(tableIntro) &&
          (!scope.entity || scope.entity.test(tableIntro.replace(/\s+/gu, ""))) &&
          !scope.otherEntity?.test(tableIntro.replace(/\s+/gu, ""))) {
        const column = headers.findIndex(label => /^(?:持有|持仓)(?:比例|占比)$/u.test(label));
        if (column > 0) claims.push(...rows.flatMap(row =>
          scope.holderRow!.test(row[0]) ? parseAmounts(row[column]) : []));
      }
      continue;
    }
    if (line) tableIntro = line;
    for (const sentence of line.split(/[。；;!！]/u)) {
      if (!sentence || !contextMatches(sentence, { ...scope, periods: undefined, entity: undefined })) continue;
      let followsEntity = !scope.entity || (scope.entity.test(heading) &&
        (!scope.strictEntity || !scope.otherEntity?.test(heading)));
      let followsPeriod = !periods?.length || !scope.periodMarker || markers(heading).some(period => periods.includes(period));
      for (const clause of sentence.split(/[,，、]/u)) {
        if (scope.otherEntity?.test(clause)) followsEntity = false;
        if (scope.entity?.test(clause)) followsEntity = !scope.otherEntity?.test(clause);
        const explicitPeriods = markers(clause);
        if (periods?.length && explicitPeriods.length) followsPeriod = explicitPeriods.some(period => periods.includes(period));
        const label = scope.labels.exec(clause);
        // Short values under a metric heading often have no inline label.
        const inHeading = !label && scope.labels.test(heading) && /^[-* >]*\s*(?:约|大概)?\s*[+-]?\d/u.test(clause);
        if (!label && !inHeading) continue;
        if (!followsEntity || !followsPeriod || !contextMatches(heading + " " + sentence,
          { ...scope, entity: undefined, ...(scope.periodMarker && { periods: undefined }) })) continue;
        const tail = label ? clause.slice(label.index + label[0].length) : clause;
        const expression = tail.split(/[=≈]/u).at(-1)!;
        const direction = label && /(?:下跌|下滑|下降|减少了|减值了)$/u.test(label[0]) ? "负" : "";
        const stated = parseAmounts(direction + expression);
        const inside = label ? parseAmounts(label[0]) : [];
        const before = label && !stated.length && !inside.length
          ? parseAmounts(clause.slice(0, label.index).split(/[=≈]/u).at(-1)! +
            (/^元\/(?:天|日)$/u.test(label[0]) ? label[0] : "")) : [];
        claims.push(...stated, ...inside, ...before);
      }
    }
  }
  return claims;
}
