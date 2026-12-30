import {
  evidenceCanonical as canonical, evidenceLiteral as literalFacet, evidenceWords, MAX_EVIDENCE_FRAGMENT, scanEvidence,
  type EvidenceSpan,
} from "./key-evidence-shadow-scan.js";
import {
  evidenceClaim, explicitChange, matchesEvidenceUpdate, pairedChange, readEvidenceUpdateQuestion,
  type EvidenceChange, type EvidenceClaim, type EvidenceUpdateLink, type EvidenceUpdateRequest, type EvidenceUpdateTarget,
} from "./key-evidence-shadow-update.js";
import { parseMemoryTimestamp } from "./memory-time.js";
import { alpha37Terms, measurement, prepareAlpha37KeyEvidence, readAlpha37KeyEvidence, times,
  type Alpha37KeyEvidencePlan } from "./key-evidence-shadow-alpha37.js";
import type { Storage } from "./storage.js";
import type { Layer, Memory, MemoryPacket, RecallOptions, RecallTimeRange } from "./types.js";
import { canView, visibilityKey, type MemoryViewer } from "./visibility.js";

export type KeyEvidenceShadowIntent = "direct" | "comparison" | "statistics" | "temporal";
export type KeyEvidenceShadowStatus = "disabled" | "unrecognized_packet" | "no_evidence" | "partial" | "covered";

export interface KeyEvidenceShadowOptions {
  /** Defaults to the released alpha.37 selector. Enhanced collection must be requested explicitly. */
  strategy?: "legacy" | "enhanced";
  /** Present current application-authenticated grants to retain access to agent, team or storyline sources. */
  viewer?: MemoryViewer;
  /** UTF-16 code units of returned text. Default 900, capped at 2400. */
  maxChars?: number;
  /** Default 4, capped at 8. */
  maxFragments?: number;
  /** Allow adjacent sentences in the same paragraph. Default true. */
  includeAdjacent?: boolean;
}

export interface KeyEvidenceShadowFragment {
  sourceMemoryId: string;
  /** Half-open UTF-16 range in the immutable archival content. */
  start: number;
  end: number;
  text: string;
  kind: "sentence" | "adjacent";
  matchedFacets: string[];
}

/** A source-grounded lead for review, not evidence that the requested answer is established. */
export interface KeyEvidenceShadowWeakFragment extends KeyEvidenceShadowFragment {
  confidence: "low";
  basis: "lexical_signal" | "adjacent_subject" | "alpha37_candidate";
}

export interface KeyEvidenceShadowResult {
  status: KeyEvidenceShadowStatus;
  intent: KeyEvidenceShadowIntent;
  evidence: KeyEvidenceShadowFragment[];
  /** Shares the evidence budget. Never contributes to coverage or update transitions. */
  weakEvidence?: KeyEvidenceShadowWeakFragment[];
  coverage: { matched: string[]; missing: string[] };
  budget: { maxChars: number; usedChars: number };
  /** Aggregate counts only, after live authorization. Contains no query or source data. */
  diagnostics?: ShadowDiagnostics;
  /** Updates are evidence annotations, not changes to stored beliefs. */
  update?: {
    status: "not_detected" | "unresolved" | "explicit" | "ambiguous";
    transitions: EvidenceUpdateLink[];
  };
}

interface ShadowDiagnostics {
  scan: { sources: number; chars: number; windows: number; clippedSources: number; spans: number; skippedSpans: number; prefixSpans: number };
  candidates: { considered: number; eligible: number; adjacent: number; relaxed: number;
    rejected: Record<"size" | "uncertainty" | "topic" | "binding" | "time_range" | "signal", number> };
  ranking: { selected: number; duplicate: number; overlap: number; overBudget: number; slotLimited: number };
  weak: { considered: number; eligible: number; selected: number; legacyEligible: number; legacySelected: number };
  update: { claims: number; explicit: number; ambiguousGroups: number };
}

interface GrantSeed {
  id: string;
  layer: Layer;
  sourceIds: string[];
}

interface GrantInputs {
  userId: string;
  scopes: string[];
  timeRange?: RecallTimeRange;
  viewer: MemoryViewer;
  intent: KeyEvidenceShadowIntent;
  facets: string[];
  anchors: string[];
  metrics: string[];
  signals: Array<"time" | "measurement">;
  queryTerms: string[];
  weakQueryTerms: string[];
  legacyQueryTerms: string[];
  legacyNames: string[];
  countRequested: boolean;
  multipleTimes: boolean;
  updateRequested?: EvidenceUpdateRequest;
  updateTarget?: EvidenceUpdateTarget;
}

export interface KeyEvidenceGrant extends GrantInputs {
  seeds: GrantSeed[];
  legacy: Alpha37KeyEvidencePlan;
}

const MAX_SOURCES = 16;
const STOP = new Set(("what which who whose where when why how did does do is are was were be been the of or to a an in on for by at with from and as it this that these those between about any all many much can would could should will have has had show give tell me you your please compare compared comparison difference versus vs total sum count average statistics earliest latest first last before after date dates time old new now currently current changed change updated update revised revise previous previously value"
  + " quel quelle quels quelles combien est le la les de des du un une en et pour que qui qué cuál cuáles cuanto cuánto cuántos como cómo es el los las del al y por con ahora était avant après cambio cambió pasó actual actualmente actuellement ancien ancienne modifié changement der die das den dem ist war wie was von zur zum und jetzt aktuell geändert alteração agora qual quanto"
  + " 的 和 与 是 为 吗 什么 哪个 哪些 时间 何时 比较 对比 相比 差异 区别 多少 合计 总计 总数 次数 平均 最早 最晚 先后 之间 截至 分别 情况 更新 变更 现在 目前 当前 之前 之后 原来 值是").split(" "));
const WEAK_TOPIC = new Set("project proposal plan report record version system service information value result item notes projet proyecto rapport rapporteur projeto projekt 方案 项目 计划 记录 报告 数据 信息 系统 服务".split(" "));
const COMPARE = /\b(?:compar(?:e|ed|ison)|difference|versus|vs\.?|which.+(?:more|less))\b|比较|对比|相比|差异|区别|哪个更/iu;
const STAT = /\b(?:how many|how much|total|sum|count|average|median|statistics)\b|多少|合计|总计|总数|次数|平均/iu;
const TIME_QUESTION = /\b(?:when|earliest|latest|before|after|timeline|dates?|chronological)\b|何时|什么时候|日期|时间|最早|最晚|先后/iu;
const NON_ASSERTION = /[?？]|\b(?:maybe|might|perhaps|unsure|unknown|tbd|unconfirmed|estimated|unless|if|not|never|possibly|allegedly|hypothetical|supposedly|quiz|rumor|rumour|unverified|draft|podr[ií]a|quiz[aá]s?|tal vez|no confirmado|estimado|si|peut[- ]être|pourrait|incertain|estim[ée]|non confirm[ée]|vielleicht|geschätzt|falls|nicht|nunca|talvez)\b|\b(?:je crois|se cree|i think|i guess|i heard)\b|\b(?:do|does|did|is|was|were|has|have|could|would|should|ca)n['’]t\b|\bn['’](?:est|a)\b|未知|待定|可能|不确定|待确认|如果|除非|并非|并不是|尚未|传闻|传言|草案|拟定|暂定|未確認|かもしれない/iu;
const NEGATED_PREDICATE = /\b(?:no\s+(?:es|era|cuesta|cambi[oó]|pas[oó])|ne\s+(?:co[uû]te|change|co[uû]tait)|não\s+(?:é|era|custa|mudou))\b|(?:不是|没有|未曾|未变更|未変更|ではない)/iu;
const ASSERTION = /\b(?:is|are|was|were|has|have|uses?|supports?|requires?|costs?|contains?|includes?|offers?|became|opened|closed|began|ended|completed|shipped|launched|confirmed|est|[ée]tait|es|era|usa|utilise|co[uû]te|cuesta|ist|war|kostet|custa)\b|为|是|有|支持|使用|采用|完成|启动|结束|确认|价格|耗时|です|でした/iu;
const CONTINUATION = /^(?:it\s+(?:is|was|costs?|weighs?|lasts?|takes?|opened|closed|began|ended|completed)\b|its\s+(?:cost|price|budget|duration|weight|distance|rate|date|total)\b|(?:il|elle)\s+(?:est|co[uû]te|p[eè]se|dure)\b|(?:su|son|sa)\s+(?:precio|co[uû]t|costo|dur[eé]e|duraci[oó]n|poids|peso)\b|(?:它|该项|该|这项|这笔|其)(?:为|是|价格|成本|费用|耗时|用时|重量|日期|于))/iu;
const BINDING_BREAK = /[,，:：](?!\d)|\b(?:but|whereas|while|although|unlike|instead|according to|alongside|beside|next to|by comparison|compared (?:to|with)|pero|mientras|junto a|seg[uú]n|mais|alors que|[àa] c[oô]t[ée] de|w[aä]hrend|jedoch)\b|但(?:是)?|然而|相比|旁边|而非/iu;
const AMBIGUOUS_ANTECEDENT = /[,，:：/]|\b(?:and|or|with|beside|near|mentions?|references?|for|et|avec|con|junto|und|mit)\b|以及|和|与|及其|提到|旁边/iu;
const METRIC_LABEL = /^(?:(?:approved|final|total)\s+)?(?:cost|price|budget|duration|weight|distance|rate|total|co[uû]t|prix|precio|costo|poids|peso|dur[eé]e|duraci[oó]n)\s*[:=]|^(?:费用|成本|价格|预算|用时|时长|重量|总计)\s*[:=]/iu;
const LOCAL_QUALIFIER = /^(?:(?:this|that|the)\s+(?:change|update|amount|figure|value|claim|estimate)\b|(?:this|that|it)\s+(?:is|was|has)\b|(?:but\s+)?(?:unconfirmed|not confirmed|pending confirmation|estimated|sin confirmar|non confirm[ée])\b|(?:ce|cet|cette)\s+(?:changement|montant|valeur)\b|(?:este|esta)\s+(?:cambio|importe|valor)\b|(?:此|该|这个)(?:变更|更新|数值|金额)|待确认|尚未确认)/iu;
const ALTERNATE_VALUE_OWNER = /\b(?:and|plus|including|excluding|whereas|respectively|costing|priced at|on behalf of|in contrast)\b|以及|分别|另有|不含|其中另/iu;
const METRICS = [
  { id: "cost", query: /\b(?:costs?|price|budget|spend|expense|co[uû]t|prix|tarif|precio|cost[eo]|presupuesto|kosten|preis|custo)\b|价格|成本|预算|费用|費用|価格/iu,
    value: /[$€£¥]\s*\d|\d[\d,.]*\s*(?:[$€£¥]|usd\b|eur\b|dollars?\b|euros?\b|元|亿元|円)/iu },
  { id: "duration", query: /\b(?:duration|how long|elapsed|runtime|latency|dur[eé]e|duraci[oó]n|dauer|duraç[aã]o)\b|时长|用时|耗时|持续|所要時間/iu,
    value: /\d[\d,.]*\s*(?:milliseconds?\b|seconds?\b|minutes?\b|hours?\b|days?\b|heures?\b|jours?\b|horas?\b|d[ií]as?\b|stunden?\b|ms\b|分钟|小时|毫秒|秒|天|分|時間)/iu },
  { id: "weight", query: /\b(?:weight|weighs?|mass|poids|peso|gewicht)\b|重量|称重/iu,
    value: /\d[\d,.]*\s*(?:kg\b|grams?\b|kilograms?\b|lbs?\b|pounds?\b|公斤|千克|克)/iu },
  { id: "distance", query: /\b(?:distance|length|how far|distancia|longueur|dist[aâ]ncia|l[aä]nge)\b|距离|长度/iu,
    value: /\d[\d,.]*\s*(?:km\b|meters?\b|miles?\b|metres?\b|公里|千米|米)/iu },
  { id: "ratio", query: /\b(?:percentage|percent|ratio|rate|pourcentage|porcentaje|prozent|percentagem)\b|百分比|比例|比率/iu,
    value: /\d[\d,.]*\s*(?:%|％|percent\b)/iu },
] as const;

function bounded(value: number | undefined, fallback: number, max: number): number {
  return Number.isFinite(value) ? Math.min(max, Math.max(0, Math.floor(value!))) : fallback;
}

function terms(text: string): string[] {
  return [...evidenceWords(canonical(text))].filter((term) => !STOP.has(term)).slice(0, 64);
}


function explicitNames(text: string): string[] {
  return [...new Set([...text.matchAll(/(?<![\p{L}\p{M}])\p{Lu}[\p{Ll}\p{M}]+/gu)]
    .map(([value]) => canonical(value)).filter((name) => !STOP.has(name) && !WEAK_TOPIC.has(name)))].slice(0, 8);
}

function quotedFacets(query: string): string[] {
  return [...query.matchAll(/["“「]([^"”」]{2,64})["”」]/gu)].map((match) => match[1]!);
}

function normalizeFacets(entities: readonly string[]): string[] {
  return [...new Set(entities.filter((entity) => entity.length <= 128).map(canonical)
    .filter((facet) => facet.length >= 2 && facet.length <= 64 && terms(facet).length > 0))].slice(0, 6);
}

function comparisonFacets(query: string, entities: readonly string[] | undefined): string[] {
  const versus = /(?:^|[:：])\s*(.{1,64}?)\s+(?:vs\.?|versus)\s+(.{1,64}?)(?:\s+(?:on|for|by|in terms of)\b|[,?？。]|$)/iu.exec(query);
  const compare = /\bcompare\s+(.{1,64}?)\s+(?:and|with|to)\s+(.{1,64}?)(?:\s+(?:on|for|by|in terms of)\b|[,?？。]|$)/iu.exec(query);
  const pair = versus ?? compare;
  const known = (entities ?? []).slice(0, 8).filter((entity) => typeof entity === "string");
  return normalizeFacets([...known, ...quotedFacets(query), ...(pair ? [pair[1]!, pair[2]!] : [])]);
}

function allowed(memory: Memory | null, input: GrantInputs, viewer: MemoryViewer): memory is Memory {
  if (!memory || memory.sensitive || memory.cold || memory.invalid_at != null || memory.expired_at != null
    || (memory.belief_state && memory.belief_state !== "active")
    || (memory.utterance_mode && memory.utterance_mode !== "literal")
    || (input.scopes.length && !input.scopes.includes(memory.scope))
    || !canView(memory.visibility, input.viewer) || !canView(memory.visibility, viewer)) return false;
  const from = parseMemoryTimestamp(input.timeRange?.from);
  const to = parseMemoryTimestamp(input.timeRange?.to);
  const at = parseMemoryTimestamp(memory.event_at ?? memory.valid_at ?? memory.created_at);
  return (from === null || (at !== null && at >= from)) && (to === null || (at !== null && at <= to));
}

function provenance(memory: Memory): string[] {
  return memory.layer === "archival" ? [memory.id]
    : [...new Set([memory.archival_ref, ...(memory.source_event_ids ?? []).slice(0, MAX_SOURCES)]
      .filter((id): id is string => !!id && id !== memory.id))];
}

function allowedArchive(
  storage: Storage, tenantId: string, input: GrantInputs, viewer: MemoryViewer, seed: Memory, id: string,
): Memory | null {
  const source = storage.get(tenantId, input.userId, "archival", id);
  return allowed(source, input, viewer) && source.source.authoritative && seed.scope === source.scope
    && visibilityKey(seed, input.userId) === visibilityKey(source, input.userId)
    && !storage.isStatementSourceRetracted(tenantId, input.userId, id) ? source : null;
}

export function captureKeyEvidenceGrant(
  storage: Storage, tenantId: string, userId: string, packet: MemoryPacket, options: RecallOptions,
): KeyEvidenceGrant | null {
  const plan = packet.query_plan;
  if (options.viewer && options.viewer.userId !== userId) return null;
  const legacy = prepareAlpha37KeyEvidence(plan, options.entities);
  const query = canonical(plan.query.slice(0, 2048));
  const update = readEvidenceUpdateQuestion(query);
  const updateRequested = update?.request;
  const metrics = METRICS.filter((entry) => entry.query.test(query)).map(({ id }) => id);
  const temporal = !!plan.time_range || (updateRequested !== "transition"
    ? TIME_QUESTION.test(query) || (!!plan.temporal_relation
      && !(plan.temporal_relation === "span" && metrics.includes("duration")))
    : /\b(?:when|date|timeline)\b|何时|什么时候|日期/u.test(query));
  const statistics = !!plan.event_count_requested || STAT.test(query) || metrics.length > 0;
  const comparison = COMPARE.test(query);
  const input: GrantInputs = {
    userId, scopes: [...plan.scopes],
    ...(plan.time_range ? { timeRange: { ...plan.time_range } } : {}),
    viewer: options.viewer ? { ...options.viewer, teamIds: [...(options.viewer.teamIds ?? [])] } : { userId },
    intent: comparison ? "comparison" : statistics ? "statistics" : temporal ? "temporal" : "direct",
    facets: comparison ? comparisonFacets(query, options.entities) : [],
    anchors: !comparison ? normalizeFacets((options.entities ?? []).slice(0, 8).filter((value) =>
      typeof value === "string")) : [],
    metrics,
    signals: [...(temporal ? ["time" as const] : []), ...(statistics ? ["measurement" as const] : [])],
    queryTerms: terms(METRICS.reduce((body, metric) => body.replace(new RegExp(metric.query.source, "giu"), " "), query)),
    weakQueryTerms: terms(query),
    legacyQueryTerms: legacy.queryTerms,
    legacyNames: explicitNames(plan.query.slice(0, 2048)),
    countRequested: !!plan.event_count_requested,
    multipleTimes: temporal && (plan.temporal_relation === "span" || plan.temporal_relation === "ordered"),
    updateRequested,
    updateTarget: update?.target,
  };
  const seeds: GrantSeed[] = [];
  if (!packet.reliable || !plan.include_evidence || options.sensitiveOnly) return { ...input, legacy, seeds };
  const admitted = new Set<string>();
  for (const item of packet.items) {
    const memory = storage.get(tenantId, userId, item.memory.layer, item.memory.id);
    if (!allowed(memory, input, input.viewer)) continue;
    const issuedIds = new Set(provenance(item.memory));
    const sourceIds = provenance(memory).filter((id) => {
      if (!issuedIds.has(id)) return false;
      if (!admitted.has(id) && admitted.size >= MAX_SOURCES) return false;
      if (!allowedArchive(storage, tenantId, input, input.viewer, memory, id)) return false;
      admitted.add(id);
      return true;
    });
    if (sourceIds.length) seeds.push({ id: memory.id, layer: memory.layer, sourceIds });
  }
  return { ...input, legacy, seeds };
}


interface Candidate extends KeyEvidenceShadowFragment {
  hits: number;
  anchored: boolean;
  signals: string[];
  claim?: EvidenceClaim;
  change?: EvidenceChange;
  namespace: string;
}

interface WeakCandidate extends KeyEvidenceShadowWeakFragment {
  hits: number;
  namespace: string;
}

function newDiagnostics(): ShadowDiagnostics {
  return {
    scan: { sources: 0, chars: 0, windows: 0, clippedSources: 0, spans: 0, skippedSpans: 0, prefixSpans: 0 },
    candidates: { considered: 0, eligible: 0, adjacent: 0, relaxed: 0,
      rejected: { size: 0, uncertainty: 0, topic: 0, binding: 0, time_range: 0, signal: 0 } },
    ranking: { selected: 0, duplicate: 0, overlap: 0, overBudget: 0, slotLimited: 0 },
    weak: { considered: 0, eligible: 0, selected: 0, legacyEligible: 0, legacySelected: 0 },
    update: { claims: 0, explicit: 0, ambiguousGroups: 0 },
  };
}

// A single Chinese term can yield several overlapping bigrams. Those are not independent hits.
function independentHits(text: string, query: readonly string[]): number {
  const words = evidenceWords(text);
  const ranges = [...new Set(query)].flatMap((term) => {
    if (!words.has(term) || !literalFacet(text, term)) return [];
    const start = text.indexOf(term);
    return [{ start, end: start + term.length }];
  }).sort((a, b) => a.end - b.end || a.start - b.start);
  let end = 0;
  let count = 0;
  for (const range of ranges) if (range.start >= end) { end = range.end; count++; }
  return count;
}

const WEAK_LITERAL_TIME = /\b\d{4}\s*[-年/]\s*\d{1,2}\s*[-月/]\s*\d{1,2}(?:日|\b)|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/gu;
const LEGACY_REPORTED = /\b(?:rumou?red|speculated|unsubstantiated|believed to be|said to be|reported possibility)\b|传闻|据传|据说|伝聞/iu;

/** Look through a single non-assertive label, without counting it as the assertion's subject. */
function legacyAssertion(fact: string): string {
  const label = /^([^:：,，;；.!?。！？\d]{1,48})[:：]\s*/u.exec(fact);
  return label && !ASSERTION.test(label[1]!) && !AMBIGUOUS_ANTECEDENT.test(label[1]!) ? fact.slice(label[0].length) : fact;
}

const OWNER_INSERT = /(?:[,，]\s*(?:after|before|during|following)\s+[^,，;；()]{1,48}[,，]|\(\s*(?:after|before|during|following)\s+[^,，;；()]{1,48}\))\s*$/iu;
const OBJECT_SEPARATOR = /[,，]\s*(?:(?:and|et|und)\s+|以及\s*)?|\s+(?:and|et|und)\s+|以及/iu;
const COMPETING_OBJECT = /\b(?:another|other|it|its|they|their|whereas|respectively|including|excluding|plus|but|while|with|by|for|per|from|beside|near|priced|costing)\b|分别|另有|不含|其中另|旁边|而非/iu;

/** Recognize a bounded single-owner assertion, not just the absence of a second anchor in the query. */
function singleOwnerAssertion(body: string, matchesOwner: (owner: string) => boolean, temporal: boolean): boolean {
  const predicate = ASSERTION.exec(body);
  if (!predicate) return false;
  const prefix = body.slice(0, predicate.index).trim();
  const insert = OWNER_INSERT.exec(prefix);
  if (insert && (ASSERTION.test(insert[0]) || AMBIGUOUS_ANTECEDENT.test(insert[0].replace(/[,，()]/gu, ""))
    || times(insert[0]).length > 0 || measurement(insert[0], false))) return false;
  const owner = (insert ? prefix.slice(0, insert.index) : prefix).trim();
  if (!owner || !matchesOwner(owner) || AMBIGUOUS_ANTECEDENT.test(owner) || CONTINUATION.test(owner)) return false;
  let tail = body.slice(predicate.index + predicate[0].length).replace(/[.!?。！？]+$/u, "").trim();
  if (ASSERTION.test(tail) || COMPETING_OBJECT.test(tail)) return false;
  if (!OBJECT_SEPARATOR.test(tail)) return !!insert && !BINDING_BREAK.test(tail) && !ALTERNATE_VALUE_OWNER.test(tail);
  // One shared date is admissible; dates or measurements attached to individual items are not.
  if (temporal) tail = tail.replace(/\s+on\s+20\d{2}-\d{2}-\d{2}$/iu, "");
  if (times(tail).length > 0 || measurement(tail, false)) return false;
  const objects = tail.split(OBJECT_SEPARATOR).map((value) => value.trim());
  if (objects.length < 2 || objects.length > 6) return false;
  return objects.every((value) => {
    if (!value || value.length > 48 || /\b\d+\b/u.test(value)) return false;
    const unadorned = value.replace(/^(?:a|an|the)\s+/iu, "");
    // This is a nominal list recognizer, not a general clause parser.
    const nominal = unadorned === value ? /^[\p{L}\p{M}\p{N}_-]+$/u : /^[\p{L}\p{M}\p{N}_-]+(?:\s+[\p{L}\p{M}\p{N}_-]+)?$/u;
    return nominal.test(unadorned)
      && !/\b(?:had|did|said|says|took|went|ran|owns?|sells?|pays?|gives?|draws?)\b|\b[a-z]+ed\s+/iu.test(unadorned);
  });
}

function selectCandidates(
  source: Memory, input: GrantInputs, includeAdjacent: boolean, diagnostics: ShadowDiagnostics,
): { strong: Candidate[]; weak: WeakCandidate[] } {
  const topic = input.queryTerms.filter((term) => !WEAK_TOPIC.has(term));
  const anchors = [...input.facets, ...input.anchors];
  const namespace = JSON.stringify([source.scope, visibilityKey(source, input.userId)]);
  const from = parseMemoryTimestamp(input.timeRange?.from);
  const to = parseMemoryTimestamp(input.timeRange?.to);
  const requestedMetrics = METRICS.filter((metric) => input.metrics.includes(metric.id));
  const matching = (body: string) => {
    const words = evidenceWords(body);
    const hits = topic.filter((term) => words.has(term));
    const exact = anchors.filter((anchor) => literalFacet(body, anchor));
    return { hits, exact };
  };
  const relevance = (body: string) => {
    const { hits, exact } = matching(body);
    return {
      hits, exact, strong: exact.length > 0 || hits.length >= Math.min(2, Math.max(1, topic.length)),
    };
  };
  const scan = scanEvidence(source.content, (raw) => {
    const body = canonical(raw);
    const { hits, exact } = matching(body);
    const assertive = !NON_ASSERTION.test(body) && !NEGATED_PREDICATE.test(body);
    const hasMetric = requestedMetrics.some((metric) => metric.value.test(body));
    const hasTime = input.signals.includes("time") && times(body).length > 0;
    return exact.length * 20 + hits.length * 4 + (assertive ? 2 + Number(hasMetric || hasTime) * 4 : 0);
  });
  const counts = diagnostics.candidates;
  diagnostics.scan.sources++;
  diagnostics.scan.chars += scan.chars;
  diagnostics.scan.windows += scan.windows;
  diagnostics.scan.clippedSources += scan.clippedSources;
  diagnostics.scan.spans += scan.discovered;
  diagnostics.scan.skippedSpans += scan.skipped;
  diagnostics.scan.prefixSpans += scan.prefixSpans;
  const out: Candidate[] = [];
  const weak: WeakCandidate[] = [];
  const outOfRange = (dates: string[]) => dates.some((date) => {
    const at = date.includes("-") ? parseMemoryTimestamp(date) : null;
    return at !== null && ((from !== null && at < from) || (to !== null && at > to));
  });
  const pushWeak = (span: EvidenceSpan, text: string, exact: string[], hits: number, basis: WeakCandidate["basis"], antecedent?: EvidenceSpan) => {
    diagnostics.weak.eligible++;
    if (basis === "alpha37_candidate") diagnostics.weak.legacyEligible++;
    weak.push({ sourceMemoryId: source.id, start: antecedent?.start ?? span.start, end: span.end, text, kind: antecedent ? "adjacent" : "sentence",
      matchedFacets: input.facets.filter((facet) => exact.includes(facet)), confidence: "low", basis, hits: hits + exact.length * 2, namespace });
  };
  const modernWeak = (span: EvidenceSpan, text: string, body: string, fact: string, antecedent?: EvidenceSpan) => {
    const predicate = ASSERTION.exec(fact);
    const label = /[:：](?=\s|[$€£¥\d])|[,，](?=\s*(?:20\d{2}[-年/]|[$€£¥]\s*\d))/u.exec(fact);
    // A label is useful only as a single predicate boundary, not as punctuation between claims.
    const edge = label && (!predicate || label.index < predicate.index) ? label : predicate;
    if (!edge) return;
    const value = fact.slice(edge.index + edge[0].length).trim();
    const head = antecedent ? canonical(source.content.slice(antecedent.start, antecedent.end)) : fact.slice(0, edge.index).trim();
    if (antecedent ? !(CONTINUATION.test(fact) || (label === edge && METRIC_LABEL.test(fact) && !ASSERTION.test(head)))
      : CONTINUATION.test(fact)) return;
    if (!head || AMBIGUOUS_ANTECEDENT.test(head) || BINDING_BREAK.test(value) || COMPETING_OBJECT.test(value) || ASSERTION.test(value)) return;
    // Require a single unambiguous literal value. A quote may not combine two owners or values.
    const dates = times(value);
    const measured = measurement(value, input.countRequested) || METRICS.some((metric) => metric.value.test(value));
    if (dates.length > 1 || (dates.length && measured) || outOfRange(times(body)) || (input.timeRange && !dates.some((date) => date.includes("-")))
      || (value.replace(WEAK_LITERAL_TIME, "").match(/\d+(?:[.,]\d+)*/gu)?.length ?? 0) > 1) return;
    const matchesMetric = input.countRequested ? measurement(value, true) : input.metrics.length
      ? requestedMetrics.some((metric) => metric.value.test(value)) : measured;
    if (input.signals.length ? !((input.signals.includes("time") && dates.length)
      || (input.signals.includes("measurement") && matchesMetric)) : !dates.length && !measured) return;
    const exact = anchors.filter((anchor) => literalFacet(head, anchor));
    if (anchors.filter((anchor) => literalFacet(body, anchor)).length > exact.length || exact.length > 1) return;
    const hits = independentHits(head, input.weakQueryTerms);
    if (anchors.length ? exact.length !== 1 : hits < 2 || !topic.some((term) => literalFacet(head, term))) return;
    pushWeak(span, text, exact, hits, antecedent ? "adjacent_subject" : "lexical_signal", antecedent);
  };
  const examineWeak = (span: EvidenceSpan, qualified: boolean, antecedent?: EvidenceSpan) => {
    if (input.updateRequested) return;
    diagnostics.weak.considered++;
    const start = antecedent?.start ?? span.start;
    if (span.end - start > MAX_EVIDENCE_FRAGMENT || qualified) return;
    const text = source.content.slice(start, span.end);
    const body = canonical(text);
    const rawFact = source.content.slice(span.start, span.end);
    const fact = canonical(rawFact);
    if (NON_ASSERTION.test(body) || NEGATED_PREDICATE.test(body) || ALTERNATE_VALUE_OWNER.test(body) || LEGACY_REPORTED.test(body)
      || explicitChange(text, start)) return;
    const previousCount = weak.length;
    modernWeak(span, text, body, fact, antecedent);
    if (weak.length !== previousCount) return;

    const asserted = legacyAssertion(fact);
    const previous = antecedent ? canonical(source.content.slice(antecedent.start, antecedent.end)) : "";
    if (antecedent ? !CONTINUATION.test(asserted) || AMBIGUOUS_ANTECEDENT.test(previous) : CONTINUATION.test(asserted)) return;
    const predicates = [...asserted.matchAll(new RegExp(ASSERTION.source, "giu"))];
    const predicate = predicates[0];
    const subject = predicate ? asserted.slice(0, predicate.index) : asserted;
    const value = predicate ? asserted.slice(predicate.index + predicate[0].length) : asserted;
    if (!subject.trim() || BINDING_BREAK.test(asserted) || AMBIGUOUS_ANTECEDENT.test(subject)
      || COMPETING_OBJECT.test(value) || predicates.length > 1) return;

    const dates = times(asserted);
    const kinds = METRICS.filter((metric) => metric.value.test(asserted));
    const measured = measurement(asserted, input.countRequested) || kinds.length > 0;
    if (dates.length > 1 || kinds.length > 1 || (dates.length && measured) || outOfRange(times(body))
      || (input.timeRange && !dates.some((date) => date.includes("-")))
      || (asserted.replace(WEAK_LITERAL_TIME, "").match(/\d+(?:[.,]\d+)*/gu)?.length ?? 0) > 1) return;
    const metricMatches = input.countRequested ? measurement(asserted, true)
      : input.metrics.length ? kinds.some(({ id }) => input.metrics.includes(id)) : measured;
    const relevant = previous ? `${previous} ${asserted}` : asserted;
    const exact = anchors.filter((anchor) => literalFacet(relevant, anchor));
    if (exact.length > 1 || (anchors.length && exact.length !== 1)
      || anchors.filter((anchor) => literalFacet(body, anchor)).length > exact.length) return;
    if (!anchors.length) {
      const sourceNames = explicitNames(legacyAssertion(rawFact));
      if ((input.legacyNames.length && !input.legacyNames.some((name) => literalFacet(relevant, name)))
        || (!antecedent && !input.legacyNames.length && sourceNames.length
          && !sourceNames.some((name) => input.legacyQueryTerms.includes(name)))) return;
    }
    const found = new Set(alpha37Terms(relevant));
    const hits = input.legacyQueryTerms.filter((term) => found.has(term));
    if (!exact.length && (hits.length < Math.min(2, input.legacyQueryTerms.length) || !hits.some((term) => !WEAK_TOPIC.has(term)))) return;
    if (input.signals.length ? !((input.signals.includes("time") && dates.length) || (input.signals.includes("measurement") && metricMatches))
      : !predicate || ![...found].some((term) => !input.legacyQueryTerms.includes(term))) return;
    pushWeak(span, text, exact, hits.length, "alpha37_candidate", antecedent);
  };
  const reject = (reason: keyof ShadowDiagnostics["candidates"]["rejected"]) => { counts.rejected[reason]++; };
  const examine = (
    span: EvidenceSpan,
    kind: Candidate["kind"],
    context?: { left: string; right: string; pair?: EvidenceChange },
    qualified = false,
  ) => {
    counts.considered++;
    if (span.end - span.start > MAX_EVIDENCE_FRAGMENT) return reject("size");
    const text = source.content.slice(span.start, span.end);
    const body = canonical(text);
    if (qualified || NON_ASSERTION.test(body) || NEGATED_PREDICATE.test(body)) return reject("uncertainty");
    if (!context && CONTINUATION.test(body)) return reject("binding");
    const asserted = canonical(context?.pair ? text : context?.right ?? text);
    const parsedChange = context?.pair ?? (!context ? explicitChange(text, span.start) : undefined);
    // An ordinary quote can contain a change, but does not authorize a field-bound transition.
    const change = input.updateRequested ? parsedChange : undefined;
    const claim = !context && !parsedChange ? evidenceClaim(text, span.start) : undefined;
    if (input.updateRequested) {
      const slot = change?.slot ?? claim?.slot;
      const scope = change?.before.qualifier ?? claim?.value.qualifier ?? "";
      if (!input.updateTarget || !slot || !matchesEvidenceUpdate(input.updateTarget, slot, scope)) return reject("binding");
    }
    const bound = canonical(parsedChange?.slot ?? claim?.slot ?? context?.left ?? text);
    const { hits, exact, strong } = relevance(bound);
    // A typed value can rescue a single topic hit only when the rest of the query
    // matches the assertion itself. A metric word or pronoun is not a topic.
    const relaxed = !strong && hits.length === 1 && !!(claim || change)
      && input.queryTerms.some((term) => WEAK_TOPIC.has(term) && literalFacet(bound, term));
    if ((!strong && !relaxed) || (anchors.length && !exact.length)) return reject("topic");
    if (exact.length > 1) return reject("binding");
    if (!change && ((!context && BINDING_BREAK.test(claim ? bound : asserted)) || ALTERNATE_VALUE_OWNER.test(asserted))) {
      if (context || claim || input.updateRequested || input.signals.includes("measurement")
        || !singleOwnerAssertion(asserted, (owner) => {
          const match = relevance(owner);
          return match.strong && (!anchors.length || match.exact.length === 1);
        }, input.signals.includes("time"))) return reject("binding");
    }
    const dates = times(asserted);
    if (outOfRange(context && !context.pair ? times(body) : dates)) return reject("time_range");
    const metricHits = requestedMetrics.filter((metric) => metric.value.test(asserted));
    const measured = input.metrics.length ? metricHits.length > 0 : measurement(asserted, input.countRequested);
    const hasAssertion = !!(claim || change) || (ASSERTION.test(asserted)
      && [...evidenceWords(asserted)].some((term) => !STOP.has(term) && !input.queryTerms.includes(term)));
    if (input.signals.length > 0 ? !input.signals.some((signal) => signal === "time" ? dates.length : measured)
      : !hasAssertion) return reject("signal");
    const matchedFacets = input.facets.filter((facet) => exact.includes(facet));
    counts.eligible++;
    if (kind === "adjacent") counts.adjacent++;
    if (relaxed) counts.relaxed++;
    out.push({ sourceMemoryId: source.id, ...span, kind, text, hits: Math.min(6, hits.length),
      anchored: exact.length > 0, matchedFacets, claim, change, namespace,
      signals: [...matchedFacets.map((facet) => `facet:${facet}`), ...dates.map((date) => `time:${date}`),
        ...(measured ? ["measurement"] : []), ...metricHits.map(({ id }) => `metric:${id}`)] });
  };
  for (const { spans, selected } of scan.regions) {
    const sameParagraph = (left: EvidenceSpan, right: EvidenceSpan) =>
      right.start - left.end <= MAX_EVIDENCE_FRAGMENT
      && !/\n\s*\n/u.test(source.content.slice(left.end, right.start));
    const qualified = (index: number) => {
      const next = spans[index + 1];
      if (!next || !sameParagraph(spans[index]!, next)) return false;
      const note = canonical(source.content.slice(next.start, Math.min(next.end, next.start + MAX_EVIDENCE_FRAGMENT)));
      return LOCAL_QUALIFIER.test(note) && (NON_ASSERTION.test(note) || NEGATED_PREDICATE.test(note)
        || /pending confirmation|sin confirmar/iu.test(note));
    };
    for (const index of selected) {
      const uncertain = qualified(index);
      examine(spans[index]!, "sentence", undefined, uncertain);
      examineWeak(spans[index]!, uncertain);
    }
    if (!includeAdjacent) continue;
    const pairs = new Set(selected.flatMap((index) => index > 0 ? [index - 1, index] : [index]));
    for (const index of pairs) {
      const span = spans[index]!;
      const next = spans[index + 1];
      if (!next || next.end - span.start > MAX_EVIDENCE_FRAGMENT || !sameParagraph(span, next)) continue;
      examineWeak(next, qualified(index + 1), span);
      const left = source.content.slice(span.start, span.end);
      const right = source.content.slice(next.start, next.end);
      const leftClaim = evidenceClaim(left, span.start);
      const rightClaim = evidenceClaim(right, next.start);
      const pair = leftClaim && rightClaim ? pairedChange(leftClaim, rightClaim) : undefined;
      const rightBody = canonical(right);
      const leftBody = canonical(left);
      const metricLabel = METRIC_LABEL.test(rightBody) && !!rightClaim && !ASSERTION.test(leftBody)
        && !leftClaim && !explicitChange(left, span.start);
      if (pair || ((CONTINUATION.test(rightBody) || metricLabel)
        && !CONTINUATION.test(leftBody) && !AMBIGUOUS_ANTECEDENT.test(leftBody)
        && (metricLabel || !BINDING_BREAK.test(rightBody)))) {
        examine({ start: span.start, end: next.end }, "adjacent", { left, right, pair }, qualified(index + 1));
      }
    }
  }
  return { strong: out, weak };
}

function claimGroup(candidate: Candidate): string | undefined {
  const slot = candidate.change?.slot ?? candidate.claim?.slot;
  const value = candidate.change?.before ?? candidate.claim?.value;
  return slot && value ? JSON.stringify([candidate.namespace, slot, value.qualifier, value.unit]) : undefined;
}

function ambiguousGroups(candidates: readonly Candidate[], diagnostics: ShadowDiagnostics): Set<string> {
  const groups = new Map<string, {
    values: Set<string>; current: Set<string>; prior: Set<string>; edges: Map<string, EvidenceChange>;
  }>();
  for (const candidate of candidates) {
    const key = claimGroup(candidate);
    if (!key) continue;
    let group = groups.get(key);
    if (!group) {
      group = { values: new Set(), current: new Set(), prior: new Set(), edges: new Map() };
      groups.set(key, group);
    }
    if (candidate.claim) {
      const { value, role } = candidate.claim;
      diagnostics.update.claims++;
      group.values.add(value.key);
      if (role === "current") group.current.add(value.key);
      if (role === "prior") group.prior.add(value.key);
    }
    if (candidate.change) {
      const { before, after } = candidate.change;
      diagnostics.update.explicit++;
      group.values.add(before.key).add(after.key);
      group.edges.set(JSON.stringify([before.key, after.key]), candidate.change);
    }
  }
  const ambiguous = new Set<string>();
  for (const [key, group] of groups) {
    if (group.values.size <= 1) continue;
    const edge = group.edges.values().next().value;
    // Agreement on a single direction is required; storage and mention dates do not break ties.
    if (group.edges.size !== 1 || group.values.size !== 2 || !edge
      || [...group.current].some((value) => value !== edge.after.key)
      || [...group.prior].some((value) => value !== edge.before.key)) ambiguous.add(key);
  }
  diagnostics.update.ambiguousGroups = ambiguous.size;
  return ambiguous;
}

export function keyEvidenceShadowResult(
  storage: Storage, tenantId: string, userId: string, enabled: boolean, grant: KeyEvidenceGrant | undefined,
  options: KeyEvidenceShadowOptions,
): KeyEvidenceShadowResult {
  const maxChars = bounded(options.maxChars, 900, 2400);
  const maxFragments = bounded(options.maxFragments, 4, 8);
  const enhanced = options.strategy === "enhanced";
  const includeAdjacent = options.includeAdjacent !== false;
  const diagnostics = newDiagnostics();
  const empty = (status: KeyEvidenceShadowStatus): KeyEvidenceShadowResult => ({
    status, intent: (enhanced ? grant?.intent : grant?.legacy.intent) ?? "direct",
    evidence: [], coverage: { matched: [], missing: [] }, budget: { maxChars, usedChars: 0 },
    ...(enhanced ? { weakEvidence: [], diagnostics, update: { status: "not_detected", transitions: [] } } : {}),
  });
  if (!enabled) return empty("disabled");
  if (!grant || grant.userId !== userId || (options.viewer && options.viewer.userId !== userId)) {
    return empty("unrecognized_packet");
  }
  const viewer = options.viewer ?? { userId };
  const sources = new Map<string, Memory>();
  for (const seed of grant.seeds) {
    const live = storage.get(tenantId, userId, seed.layer, seed.id);
    if (!allowed(live, grant, viewer)) continue;
    const currentIds = new Set(provenance(live));
    for (const id of seed.sourceIds) {
      if (!currentIds.has(id) || sources.has(id)) continue;
      const source = allowedArchive(storage, tenantId, grant, viewer, live, id);
      if (source) sources.set(id, source);
    }
  }
  if (!enhanced) return readAlpha37KeyEvidence(sources.values(), grant.legacy, maxChars, maxFragments, includeAdjacent);
  const pools = [...sources.values()].map((source) => selectCandidates(source, grant, includeAdjacent, diagnostics));
  const candidates = pools.flatMap(({ strong }) => strong);
  const ambiguous = ambiguousGroups(candidates, diagnostics);
  const selected: Candidate[] = [];
  const covered = new Set<string>();
  const usedSources = new Set<string>();
  const usedText = new Set<string>();
  const representedClaims = new Set<string>();
  const canonicalKey = (candidate: Candidate | WeakCandidate) => JSON.stringify([candidate.namespace, candidate.text]);
  const alternative = (candidate: Candidate) => {
    const key = claimGroup(candidate);
    return candidate.claim && key && ambiguous.has(key) ? JSON.stringify([key, candidate.claim.value.key]) : undefined;
  };
  const overlaps = (candidate: Candidate | WeakCandidate) => selected.some((item) => item.sourceMemoryId === candidate.sourceMemoryId
    && item.start < candidate.end && candidate.start < item.end);
  const ranked = candidates.map((candidate) => ({ candidate, textKey: canonicalKey(candidate), alternative: alternative(candidate) }));
  const requiredSignals = new Set([...grant.facets.map((facet) => `facet:${facet}`), ...grant.signals,
    ...grant.metrics.map((metric) => `metric:${metric}`)]);
  let unselectedChange = false;
  let usedChars = 0;
  for (let slot = 0; slot < maxFragments; slot++) {
    let best: typeof ranked[number] | undefined;
    let bestScore = -Infinity;
    const datesCovered = [...covered].filter((signal) => signal.startsWith("time:")).length;
    for (const entry of ranked) {
      const { candidate, textKey } = entry;
      if (usedText.has(textKey) || overlaps(candidate) || candidate.text.length + usedChars > maxChars) continue;
      const addsTime = candidate.signals.some((signal) => signal.startsWith("time:") && !covered.has(signal));
      const score = candidate.signals.filter((signal) => requiredSignals.has(signal) && !covered.has(signal)).length * 12
        + (requiredSignals.has("time") && datesCovered < (grant.multipleTimes ? 2 : 1) && addsTime ? 12 : 0)
        + (candidate.change ? (grant.updateRequested ? 20 : 8) : 0)
        + (entry.alternative && !representedClaims.has(entry.alternative) ? 8 : 0)
        + (grant.updateRequested === "current" && candidate.claim?.role === "prior" ? -8 : 0)
        + (candidate.anchored ? 5 : 0) + candidate.hits * 2
        + (usedSources.has(candidate.sourceMemoryId) ? 0 : 2) + (candidate.kind === "sentence" ? 1 : 0);
      if (!best || score > bestScore || (score === bestScore && candidate.text.length < best.candidate.text.length)) {
        best = entry;
        bestScore = score;
      }
    }
    if (!best) break;
    const { candidate, textKey } = best;
    selected.push(candidate);
    usedText.add(textKey);
    usedSources.add(candidate.sourceMemoryId);
    if (best.alternative) representedClaims.add(best.alternative);
    usedChars += candidate.text.length;
    for (const signal of candidate.signals) {
      covered.add(signal);
      if (signal.startsWith("time:")) covered.add("time");
    }
  }
  const selectedSet = new Set(selected);
  diagnostics.ranking.selected = selected.length;
  for (const { candidate, textKey } of ranked) {
    if (selectedSet.has(candidate)) continue;
    if (usedText.has(textKey)) diagnostics.ranking.duplicate++;
    else if (overlaps(candidate)) diagnostics.ranking.overlap++;
    else if (usedChars + candidate.text.length > maxChars) diagnostics.ranking.overBudget++;
    else diagnostics.ranking.slotLimited++;
    if (candidate.change) unselectedChange = true;
  }
  const weakEvidence: KeyEvidenceShadowWeakFragment[] = [];
  // Sources remain in formal recall order; use only the slots and characters left by confirmed evidence.
  for (const pool of pools) {
    for (const candidate of pool.weak.sort((a, b) => Number(a.basis === "alpha37_candidate") - Number(b.basis === "alpha37_candidate")
      || b.hits - a.hits || a.start - b.start)) {
      if (selected.length + weakEvidence.length >= maxFragments) break;
      const key = canonicalKey(candidate);
      if (usedText.has(key) || overlaps(candidate) || usedChars + candidate.text.length > maxChars
        || weakEvidence.some((item) => item.sourceMemoryId === candidate.sourceMemoryId
          && item.start < candidate.end && candidate.start < item.end)) continue;
      const { sourceMemoryId, start, end, text, kind, matchedFacets, confidence, basis } = candidate;
      weakEvidence.push({ sourceMemoryId, start, end, text, kind, matchedFacets, confidence, basis });
      if (basis === "alpha37_candidate") diagnostics.weak.legacySelected++;
      usedText.add(key);
      usedChars += text.length;
    }
  }
  diagnostics.weak.selected = weakEvidence.length;
  const transitions = selected.flatMap(({ sourceMemoryId, change }): EvidenceUpdateLink[] =>
    change ? [{ sourceMemoryId, before: change.before.span, after: change.after.span, basis: change.basis }] : []);
  const updateStatus = ambiguous.size ? "ambiguous" : transitions.length ? "explicit"
    : grant.updateRequested || unselectedChange ? "unresolved" : "not_detected";
  const required = [...requiredSignals];
  if (grant.intent === "comparison" && grant.facets.length < 2) required.push("comparison_facets");
  if (grant.multipleTimes) required.push("multiple_times");
  if (grant.updateRequested === "transition") required.push("update_transition");
  if (grant.updateRequested && ambiguous.size) required.push("unambiguous_update");
  if (grant.updateRequested === "current" && selected.length && selected.every((item) => item.claim?.role === "prior")) {
    required.push("current_evidence");
  }
  if (!selected.length && weakEvidence.length && !required.length) required.push("answer_evidence");
  const dateCount = [...covered].filter((signal) => signal.startsWith("time:")).length;
  const matched = required.filter((key) => key === "multiple_times" ? dateCount >= 2
    : key === "update_transition" ? updateStatus === "explicit" : covered.has(key));
  const missing = required.filter((key) => !matched.includes(key));
  return {
    status: !selected.length ? weakEvidence.length ? "partial" : "no_evidence" : missing.length ? "partial" : "covered",
    intent: grant.intent, coverage: { matched, missing }, budget: { maxChars, usedChars },
    diagnostics, update: { status: updateStatus, transitions }, weakEvidence,
    evidence: selected.map(({ sourceMemoryId, start, end, text, kind, matchedFacets }) =>
      ({ sourceMemoryId, start, end, text, kind, matchedFacets })),
  };
}
