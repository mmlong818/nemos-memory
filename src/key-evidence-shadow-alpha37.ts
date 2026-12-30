import { memorySearchTokens } from "./memory-text.js";
import { parseMemoryTimestamp } from "./memory-time.js";
import { evidenceCanonical as canonical, MAX_EVIDENCE_FRAGMENT } from "./key-evidence-shadow-scan.js";
import type { KeyEvidenceShadowFragment, KeyEvidenceShadowIntent, KeyEvidenceShadowResult } from "./key-evidence-shadow.js";
import type { Memory, MemoryPacket, RecallOptions, RecallTimeRange } from "./types.js";

/** Only selection semantics are frozen here. The caller owns grant capture and live authorization. */
export interface Alpha37KeyEvidencePlan {
  timeRange?: RecallTimeRange;
  intent: KeyEvidenceShadowIntent;
  facets: string[];
  metrics: string[];
  signals: Array<"time" | "measurement">;
  queryTerms: string[];
  countRequested: boolean;
  multipleTimes: boolean;
}

const MAX_SCAN_CHARS = 24_000;
const MAX_SENTENCES = 128;
const STOP = new Set("what which who whose where when why how did does do is are was were be been the of or to a an in on for by at with from and as it this that these those between about any all many much can would could should will have has had show give tell me you your please compare compared comparison difference versus vs total sum count average statistics earliest latest first last before after date time old new 什么 哪个 哪些 时间 何时 比较 对比 相比 差异 区别 多少 合计 总计 总数 次数 平均 最早 最晚 先后 之间 截至 分别 情况".split(" "));
const COMPARE = /\b(?:compar(?:e|ed|ison)|difference|versus|vs\.?|which.+(?:more|less))\b|比较|对比|相比|差异|区别|哪个更/iu;
const STAT = /\b(?:how many|how much|total|sum|count|average|median|statistics)\b|多少|合计|总计|总数|次数|平均/iu;
const TIME_QUESTION = /\b(?:when|earliest|latest|before|after|timeline|date|chronological)\b|何时|什么时候|日期|时间|最早|最晚|先后/iu;
const NON_ASSERTION = /[?？]|\b(?:maybe|might|perhaps|unsure|not sure|unknown|tbd|unconfirmed|estimated|unless|if|not|never)\b|未知|待定|可能|不确定|待确认|如果|除非|并非/iu;
const ASSERTION = /\b(?:is|are|was|were|has|have|uses?|supports?|requires?|costs?|contains?|includes?|offers?|became|opened|closed|began|ended|completed|shipped|launched|confirmed)\b|为|是|有|支持|使用|采用|完成|启动|结束|确认|价格|耗时/iu;
const CONTINUATION = /^(?:it|this|that|they|the same|its)\b|^(?:它|该|这项|这笔|同一)/iu;
const METRICS = [
  { id: "cost", query: /\b(?:cost|price|budget|spend|expense)\b|价格|成本|预算|费用/iu,
    value: /[$€£¥]\s*\d|\d[\d,.]*\s*(?:usd\b|eur\b|dollars?\b|元|亿元)/iu },
  { id: "duration", query: /\b(?:duration|how long|elapsed|runtime|latency)\b|时长|用时|耗时|持续/iu,
    value: /\d[\d,.]*\s*(?:milliseconds?\b|seconds?\b|minutes?\b|hours?\b|days?\b|ms\b|分钟|小时|毫秒|秒|天)/iu },
  { id: "weight", query: /\b(?:weight|weighs?|mass)\b|重量|称重/iu,
    value: /\d[\d,.]*\s*(?:kg\b|grams?\b|kilograms?\b|lbs?\b|pounds?\b|公斤|千克|克)/iu },
  { id: "distance", query: /\b(?:distance|length|how far)\b|距离|长度/iu,
    value: /\d[\d,.]*\s*(?:km\b|meters?\b|miles?\b|metres?\b|公里|千米|米)/iu },
  { id: "ratio", query: /\b(?:percentage|percent|ratio|rate)\b|百分比|比例|比率/iu,
    value: /\d[\d,.]*\s*(?:%|％|percent\b)/iu },
] as const;

export function alpha37Terms(text: string): string[] {
  return memorySearchTokens(text).filter((term) => !STOP.has(term) && !/^\d+$/u.test(term));
}

function literalFacet(text: string, facet: string): boolean {
  const at = text.indexOf(facet);
  if (at < 0) return false;
  if (!/^[a-z0-9]/u.test(facet)) return true;
  // Avoid matching short identifiers inside longer words.
  return text.split(facet).some((prefix, i, parts) => i < parts.length - 1
    && !/[a-z0-9]$/u.test(prefix) && !/^[a-z0-9]/u.test(parts[i + 1] ?? ""));
}

function comparisonFacets(query: string, entities: readonly string[] | undefined): string[] {
  const quoted = [...query.matchAll(/["“「]([^"”」]{2,64})["”」]/gu)].map((match) => match[1]!);
  const versus = /(?:^|[:：])\s*(.{1,64}?)\s+(?:vs\.?|versus)\s+(.{1,64}?)(?:\s+(?:on|for|by|in terms of)\b|[,?？。]|$)/iu.exec(query);
  const compare = /\bcompare\s+(.{1,64}?)\s+(?:and|with|to)\s+(.{1,64}?)(?:\s+(?:on|for|by|in terms of)\b|[,?？。]|$)/iu.exec(query);
  const pair = versus ?? compare;
  const known = (entities ?? []).slice(0, 8).filter((entity) => typeof entity === "string");
  return [...new Set([...known, ...quoted, ...(pair ? [pair[1]!, pair[2]!] : [])]
    .map(canonical).filter((facet) => facet.length >= 2 && facet.length <= 64 && alpha37Terms(facet).length > 0))].slice(0, 6);
}

/** Capture the original query semantics independently of the enhanced reader. */
export function prepareAlpha37KeyEvidence(plan: MemoryPacket["query_plan"], entities: RecallOptions["entities"]): Alpha37KeyEvidencePlan {
  const query = plan.query.slice(0, 2048);
  const temporal = !!plan.temporal_relation || !!plan.time_range || TIME_QUESTION.test(query);
  const metrics = METRICS.filter((entry) => entry.query.test(query)).map(({ id }) => id);
  const statistics = !!plan.event_count_requested || STAT.test(query) || metrics.length > 0;
  const comparison = COMPARE.test(query);
  return {
    ...(plan.time_range ? { timeRange: { ...plan.time_range } } : {}),
    intent: comparison ? "comparison" : statistics ? "statistics" : temporal ? "temporal" : "direct",
    facets: comparison ? comparisonFacets(query, entities) : [],
    metrics,
    signals: [...(temporal ? ["time" as const] : []), ...(statistics ? ["measurement" as const] : [])],
    queryTerms: alpha37Terms(query), countRequested: !!plan.event_count_requested,
    multipleTimes: plan.temporal_relation === "span" || plan.temporal_relation === "ordered",
  };
}

interface Span {
  start: number;
  end: number;
}

function sentences(text: string): Span[] {
  const spans: Span[] = [];
  const limit = Math.min(text.length, MAX_SCAN_CHARS);
  const boundedText = text.slice(0, limit);
  const ends = boundedText.matchAll(/[。！？!?]+|\.(?=\s|$)|\r?\n/gu);
  let start = 0;
  const add = (end: number) => {
    while (start < end && /\s/u.test(text[start]!)) start++;
    while (end > start && /\s/u.test(text[end - 1]!)) end--;
    if (end > start) spans.push({ start, end });
  };
  for (const end of ends) {
    const offset = end.index + end[0].length;
    add(offset);
    start = offset;
    if (spans.length >= MAX_SENTENCES) return spans;
  }
  // Do not emit a sentence truncated by the scan ceiling.
  if (limit === text.length) add(limit);
  return spans;
}

export function times(text: string): string[] {
  const normalized = canonical(text);
  const absolute = [...normalized.matchAll(/\b(\d{4})\s*[-年/]\s*(\d{1,2})\s*[-月/]\s*(\d{1,2})(?:日|\b)/gu)]
    .flatMap((m) => {
      const iso = `${m[1]}-${m[2]!.padStart(2, "0")}-${m[3]!.padStart(2, "0")}`;
      const date = parseMemoryTimestamp(iso);
      return date !== null && new Date(date).toISOString().slice(0, 10) === iso ? [iso] : [];
    });
  return [...new Set([...absolute, ...(normalized.match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/gu) ?? [])])];
}

export function measurement(text: string, countRequested: boolean): boolean {
  const normalized = canonical(text);
  if (countRequested) return /\d[\d,.]*\s*(?:times\b|occurrences?\b|events?\b|次|起|场|笔)/iu.test(normalized);
  return /(?:[$€£¥]\s*\d|\d[\d,.]*\s*(?:[%％元万亿元倍件项次人笔]|usd\b|eur\b|dollars?\b|minutes?\b|hours?\b|days?\b|kg\b|km\b|gb\b|ms\b|units?\b|visits?\b|orders?\b))/iu.test(normalized)
    || /(?:\b(?:total|count|average|median)\b|合计|总数|平均)\s*(?:is|was|为|[:：=])\s*\d/iu.test(normalized);
}

interface Candidate extends KeyEvidenceShadowFragment {
  hits: number;
  signals: string[];
}

function selectCandidates(source: Memory, input: Alpha37KeyEvidencePlan, includeAdjacent: boolean): Candidate[] {
  const spans = sentences(source.content);
  const out: Candidate[] = [];
  const examine = (span: Span, kind: Candidate["kind"], assertedText?: string) => {
    if (span.end - span.start > MAX_EVIDENCE_FRAGMENT) return;
    const text = source.content.slice(span.start, span.end);
    if (NON_ASSERTION.test(text)) return;
    const body = canonical(text);
    const foundTerms = new Set(alpha37Terms(body));
    const hits = input.queryTerms.filter((term) => foundTerms.has(term)).length;
    const matchedFacets = input.facets.filter((facet) => literalFacet(body, facet));
    if (hits < Math.min(2, input.queryTerms.length) && !matchedFacets.length) return;
    if (!hits && !matchedFacets.length) return;
    const dates = times(assertedText ?? text);
    const from = parseMemoryTimestamp(input.timeRange?.from);
    const to = parseMemoryTimestamp(input.timeRange?.to);
    if (dates.some((date) => {
      const at = date.includes("-") ? parseMemoryTimestamp(date) : null;
      return at !== null && ((from !== null && at < from) || (to !== null && at > to));
    })) return;
    const metricHits = METRICS.filter((metric) => input.metrics.includes(metric.id) && metric.value.test(assertedText ?? text));
    const measured = input.metrics.length ? metricHits.length > 0 : measurement(assertedText ?? text, input.countRequested);
    if (input.signals.length > 0 ? !input.signals.some((signal) => signal === "time" ? dates.length : measured)
      : !ASSERTION.test(assertedText ?? text) || ![...foundTerms].some((term) => !input.queryTerms.includes(term))) return;
    if (input.facets.length && !matchedFacets.length) return;
    out.push({ sourceMemoryId: source.id, ...span, kind, text, hits, matchedFacets,
      signals: [...matchedFacets.map((facet) => `facet:${facet}`), ...dates.map((date) => `time:${date}`),
        ...(measured ? ["measurement"] : []), ...metricHits.map(({ id }) => `metric:${id}`)] });
  };
  for (const [i, span] of spans.entries()) {
    examine(span, "sentence");
    const next = spans[i + 1];
    if (includeAdjacent && next && !/\n\s*\n/u.test(source.content.slice(span.end, next.start))) {
      const continuation = source.content.slice(next.start, next.end);
      if (CONTINUATION.test(continuation)) examine({ start: span.start, end: next.end }, "adjacent", continuation);
    }
  }
  return out;
}

/** Read the legacy prefix once, after shared authorization. */
export function readAlpha37KeyEvidence(
  sources: Iterable<Memory>, plan: Alpha37KeyEvidencePlan, maxChars: number, maxFragments: number, includeAdjacent: boolean,
): KeyEvidenceShadowResult {
  const candidates = [...sources].flatMap((source) =>
    selectCandidates(source, plan, includeAdjacent));
  const selected: Candidate[] = [];
  const covered = new Set<string>();
  let usedChars = 0;
  for (let slot = 0; slot < maxFragments; slot++) {
    const score = (candidate: Candidate) => candidate.signals.filter((signal) => !covered.has(signal)).length * 8
      + candidate.hits * 2 + (candidate.kind === "sentence" ? 1 : 0);
    const possible = candidates.filter((candidate) => candidate.text.length + usedChars <= maxChars
      && !selected.some((item) => item.sourceMemoryId === candidate.sourceMemoryId
        && item.start < candidate.end && candidate.start < item.end));
    possible.sort((a, b) => score(b) - score(a) || a.text.length - b.text.length || a.start - b.start);
    const best = possible[0];
    if (!best) break;
    selected.push(best);
    usedChars += best.text.length;
    for (const signal of best.signals) covered.add(signal);
  }
  const required = [...plan.facets.map((facet) => `facet:${facet}`), ...plan.signals,
    ...plan.metrics.map((metric) => `metric:${metric}`)];
  if (plan.intent === "comparison" && plan.facets.length < 2) required.push("comparison_facets");
  if (plan.multipleTimes) required.push("multiple_times");
  const dateCount = [...covered].filter((signal) => signal.startsWith("time:")).length;
  const matched = required.filter((key) => key === "time" ? dateCount > 0 : key === "multiple_times" ? dateCount >= 2 : covered.has(key));
  const missing = required.filter((key) => !matched.includes(key));
  return {
    status: !selected.length ? "no_evidence" : missing.length ? "partial" : "covered",
    intent: plan.intent, coverage: { matched, missing }, budget: { maxChars, usedChars },
    evidence: selected.map(({ sourceMemoryId, start, end, text, kind, matchedFacets }) =>
      ({ sourceMemoryId, start, end, text, kind, matchedFacets })),
  };
}
