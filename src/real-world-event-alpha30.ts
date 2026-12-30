import { createHash } from "node:crypto";
import { canonicalJson } from "./claims.js";
import { extractEventCandidates, type ExtractedEventCandidate } from "./real-world-event-alpha29.js";
import {
  GROUNDING_ALIAS_KEYS,
  canonicalPredicateKey,
  groundedOccurrenceState,
  makeGroundingAliases,
  type GroundedSubjectResolution,
} from "./real-world-event-grounding.js";
import { compareText, locateQuote, quoteCore, sourceQuote, stabilizeCandidates, type ExtractionEntry } from "./real-world-event-extraction-stability.js";
import {
  adjudicateShadowState, readShadowSourceState, type ShadowSourceState,
  type ShadowStateReviewer, type ShadowStateReviewRequest,
} from "./real-world-event-state-review.js";
import { resolveEventTemporal, unknownEventTime } from "./real-world-event-temporal-semantics.js";
import type {
  EventOccurrenceState,
  EventParticipant,
  EventTime,
  LLMProvider,
  Memory,
  SemanticEventCandidate,
  SemanticEventExtractionDiagnostic,
  SemanticEventExtractionResult,
} from "./types.js";
import { visibilityKey } from "./visibility.js";

export const REAL_WORLD_EVENT_ALPHA32_VERSION = "0.7.5-alpha.32";
/** @deprecated Use REAL_WORLD_EVENT_ALPHA32_VERSION. */
export const REAL_WORLD_EVENT_ALPHA31_VERSION = REAL_WORLD_EVENT_ALPHA32_VERSION;
/** @deprecated Use REAL_WORLD_EVENT_ALPHA32_VERSION. */
export const REAL_WORLD_EVENT_ALPHA30_VERSION = REAL_WORLD_EVENT_ALPHA32_VERSION;

export interface SemanticEventExtractionContext {
  tenantId: string;
  userId: string;
  spaceId: string;
  visibilityKey: string;
}

export interface SemanticEventExtractionOptions {
  provider?: LLMProvider;
  timeoutMs?: number;
  allowSensitive?: boolean;
}

export interface TemporalShadowExtractionOptions extends SemanticEventExtractionOptions {
  reviewState?: ShadowStateReviewer;
  stateReviewTimeoutMs?: number;
}

type StateApproval = { state: Exclude<EventOccurrenceState, "unknown">; codes: string[] };
const stateConflicts = new WeakMap<ExtractionEntry, {
  request: ShadowStateReviewRequest;
  source: ShadowSourceState;
  accept: (approval: StateApproval) => ExtractionEntry;
}>();

interface Clause {
  text: string;
  start: number;
  end: number;
}

interface RawSemanticCandidate {
  evidence: string;
  start?: number;
  end?: number;
  predicate: string;
  subject: string;
  objects?: string[];
  state?: EventOccurrenceState;
  negated?: boolean;
  quantity?: number;
  time_text?: string | null;
  subject_resolution?: GroundedSubjectResolution;
  subject_key?: string;
}

const SYSTEM_PROMPT = `Extract asserted real-world events from Chinese or English.
JSON only: {"events":[{"evidence":"unique exact quote","predicate":"exact verb phrase","subject":"exact quote or empty","objects":["exact quote"],"state":"completed|planned|cancelled|negated|unknown","quantity":1,"time_text":"exact quote or null"}]}.
Use only source text. Empty subject means unknown; never guess one. Never infer identity, time, quantity, state, or events. No offsets. Empty events is valid.`;

function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function clauses(content: string): Clause[] {
  const result: Clause[] = [];
  const pattern = /[^\n。！？!?;；.]+/g;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(content)) !== null) {
    const leading = match[0].match(/^\s*/)?.[0].length ?? 0;
    const text = match[0].trim();
    if (text) result.push({ text, start: match.index + leading, end: match.index + leading + text.length });
  }
  return result;
}

function emptyTime(originalText?: string): EventTime {
  return {
    start: null,
    end: null,
    precision: "unknown",
    timezone: null,
    ...(originalText ? { original_text: originalText } : {}),
    resolution: "unknown",
    confidence: 0,
  };
}

function civilTime(
  date: string,
  precision: EventTime["precision"],
  resolution: EventTime["resolution"],
  originalText: string,
  anchor?: { time: string; source: "event_at" | "valid_at" },
): EventTime {
  const parts = date.split("-").map(Number);
  const year = parts[0]!;
  const month = parts[1] ?? 1;
  const day = parts[2] ?? 1;
  const at = new Date(Date.UTC(year, month - 1, day));
  if (at.getUTCFullYear() !== year || at.getUTCMonth() !== month - 1 || at.getUTCDate() !== day) {
    return emptyTime(originalText);
  }
  const end = new Date(at);
  if (precision === "year") end.setUTCFullYear(end.getUTCFullYear() + 1);
  else if (precision === "month") end.setUTCMonth(end.getUTCMonth() + 1);
  else end.setUTCDate(end.getUTCDate() + 1);
  const format = (value: Date): string => value.toISOString().slice(0, 19);
  return {
    start: format(at),
    end: format(end),
    precision,
    timezone: null,
    original_text: originalText,
    resolution,
    confidence: resolution === "explicit" ? 1 : 0.65,
    ...(anchor ? { anchor_time: anchor.time, anchor_source: anchor.source } : {}),
  };
}

function anchorDate(memory: Memory): { date: string; time: string; source: "event_at" | "valid_at" } | null {
  for (const [source, value] of [["event_at", memory.event_at], ["valid_at", memory.valid_at]] as const) {
    if (value && /^\d{4}-\d{2}-\d{2}/.test(value)) {
      const date = value.slice(0, 10);
      const parsed = new Date(`${date}T00:00:00Z`);
      if (Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date) {
        return { date, time: value, source };
      }
    }
  }
  return null;
}

function shiftDate(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

function extractGroundedTime(evidence: string, memory: Memory, requested?: string): {
  time: EventTime;
  recognizedRequest: boolean;
  ambiguous?: true;
  singleMentionAt?: number;
} {
  const mentions: Array<{ text: string; index: number; time: EventTime }> = [];
  for (const [pattern, precision] of [
    [/(?<!\d)(20\d{2})-(\d{2})-(\d{2})(?!\d)/g, "day"],
    [/(?<!\d)(20\d{2})年(\d{1,2})月(\d{1,2})(?:日|号)?(?!\d)/g, "day"],
    [/(?<!\d)(20\d{2})-(\d{2})(?!\d|-\d)/g, "month"],
    [/(?<!\d)(20\d{2})年(\d{1,2})月(?!\d)/g, "month"],
    [/(?<![\p{L}\p{N}])(20\d{2})(?![-\p{L}\p{N}])/gu, "year"],
    [/(?<!\d)(20\d{2})年(?!\d{1,2}月)/g, "year"],
  ] as const) {
    for (const match of evidence.matchAll(pattern)) {
      const date = `${match[1]}-${(match[2] ?? "1").padStart(2, "0")}-${(match[3] ?? "1").padStart(2, "0")}`;
      mentions.push({ text: match[0], index: match.index, time: civilTime(date, precision, "explicit", match[0]) });
    }
  }
  const anchor = anchorDate(memory);
  for (const match of evidence.matchAll(/\b(day before yesterday|yesterday|today|tomorrow)\b|前天|昨天|今天|明天/gi)) {
    const normalized = match[0].toLowerCase();
    const delta = normalized === "day before yesterday" || normalized === "前天"
      ? -2 : normalized === "yesterday" || normalized === "昨天"
        ? -1 : normalized === "tomorrow" || normalized === "明天" ? 1 : 0;
    const time = anchor ? civilTime(shiftDate(anchor.date, delta), "day", "contextual", match[0], anchor) : emptyTime(match[0]);
    mentions.push({ text: match[0], index: match.index, time });
  }
  const recognizedRequest = requested === undefined || mentions.some(({ text }) => text === requested);
  mentions.sort((a, b) => a.index - b.index);
  const first = mentions[0];
  if (!first) return { time: emptyTime(), recognizedRequest };
  const interval = (time: EventTime): string => canonicalJson([time.start, time.end, time.precision]);
  if (mentions.some(({ time }) => interval(time) !== interval(first.time))) {
    return { time: emptyTime(), recognizedRequest, ambiguous: true };
  }
  const best = mentions.find(({ time }) => time.resolution === "explicit") ?? first;
  return { time: best.time, recognizedRequest, ...(mentions.length === 1 ? { singleMentionAt: first.index } : {}) };
}

function stateFromEvidence(
  evidence: string,
  predicateSurface: string,
  supplied?: EventOccurrenceState,
  negated?: boolean,
): EventOccurrenceState {
  const detected = groundedOccurrenceState(evidence, predicateSurface);
  if (negated !== undefined && negated !== (detected === "negated")) return "unknown";
  if (supplied && supplied !== "unknown" && supplied !== detected) return "unknown";
  return detected;
}

function quantityFromEvidence(evidence: string, supplied?: number): number | null {
  const words: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const counts = new Set([
    ...Array.from(evidence.matchAll(/\b(\d+)\s+times?\b/gi), (match) => Number(match[1])),
    ...Array.from(evidence.matchAll(/([零〇一二两三四五六七八九十百千万亿]+|\d+)次/g), (match) => words[match[1]!] ?? Number(match[1])),
  ]);
  if (counts.size > 1) return null;
  const grounded = counts.values().next().value ?? 1;
  if (!Number.isInteger(grounded) || grounded < 1 || grounded > 100) return null;
  if (supplied !== undefined && supplied !== grounded) return null;
  return grounded;
}

function eventTypeForPredicate(predicate: string): string {
  const mappings: Array<[string, RegExp]> = [
    ["medical_encounter", /hospital|clinic|doctor|就诊|看医生|体检|医院/],
    ["meeting", /attend|meeting|conference|workshop|meet/],
    ["purchase", /buy|purchase|order|pay/],
    ["travel", /travel|fly|flight|depart/],
    ["communication", /call|email|contact|message/],
    ["visit", /visit|go/],
    ["task_execution", /complete|finish|submit|deploy|repair|fix/],
  ];
  return mappings.find(([, pattern]) => pattern.test(predicate))?.[0] ?? `predicate:${predicate.replace(/\s+/g, "_")}`;
}

function entityLabel(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[\s'’"“”.,，。]+/g, "").trim();
}

function participant(
  label: string,
  role: string,
  context: SemanticEventExtractionContext,
  memory: Memory,
): EventParticipant {
  if (/^(i|me|my|we|our|我|我们)$/i.test(label.trim())) {
    return { entity_id: `user:${context.userId}`, role, resolution: "resolved" };
  }
  const normalized = entityLabel(label);
  const partition = hash({
    tenant: context.tenantId,
    user: context.userId,
    space: memory.scope,
    visibility: context.visibilityKey,
  }).slice(0, 16);
  const ambiguous = /^(he|she|they|him|her|them|他|她|他们|她们|对方|那个人)$/i.test(label.trim());
  return {
    entity_id: `entity:${partition}:${hash(normalized).slice(0, 20)}`,
    role,
    resolution: ambiguous ? "ambiguous" : "provisional",
  };
}

function aliases(labels: string[]): Record<string, string[]> {
  const result: Record<string, string[]> = {};
  for (const label of labels) {
    const canonical = entityLabel(label);
    if (!canonical) continue;
    result[canonical] = [...new Set([label, label.normalize("NFKC")])];
  }
  return result;
}

function subjectRelationGrounded(evidence: string, subject: RegExpExecArray, predicateAt: number, predicateLength: number): boolean {
  const subjectAt = subject.index;
  if (subjectAt < 0 || predicateAt < 0) return false;
  if (subjectAt + subject[0].length <= predicateAt) return true;
  if (subjectAt < predicateAt + predicateLength) return false;
  const between = evidence.slice(predicateAt + predicateLength, subjectAt);
  return /\bby\s*$/i.test(between) || /(?:由|被)\s*$/.test(between);
}

function rawShapeError(raw: RawSemanticCandidate, enhanced: boolean): string | null {
  if (!Array.isArray(raw.objects) && raw.objects !== undefined) return "objects_invalid";
  if (raw.objects?.some((value) => typeof value !== "string")) return "objects_invalid";
  if (raw.state !== undefined && !["completed", "planned", "cancelled", "negated", "unknown"].includes(raw.state)) {
    return "state_invalid";
  }
  if (raw.negated !== undefined && typeof raw.negated !== "boolean") return "state_invalid";
  if (raw.quantity !== undefined && (!Number.isInteger(raw.quantity) || raw.quantity < 1 || raw.quantity > 100)) {
    return "quantity_invalid";
  }
  if (raw.time_text !== undefined && raw.time_text !== null) {
    if (typeof raw.time_text !== "string" || (!enhanced && !raw.time_text.trim())) return "time_invalid";
  }
  return null;
}

function nonAssertive(evidence: string, historical = false): boolean {
  return /[?？]\s*$/.test(evidence) || /\b(?:if|whether|maybe|perhaps)\b/i.test(evidence)
    || /如果|假如|是否|也许|可能会/.test(evidence) || (!historical && /もし/.test(evidence));
}

function questionSuffix(content: string, end: number): boolean {
  return /^[^\S\r\n]*[?？]/u.test(content.slice(end));
}

const clauseTimeToken = /(?:20\d{2}(?:-\d{2}(?:-\d{2})?)?|[Dd]ay before yesterday|[Yy]esterday|[Tt]oday|[Tt]omorrow)/;
const coordinatedTimeLead = `(?:(?:[Oo]n|[Ii]n)[^\\S\\r\\n]+)?${clauseTimeToken.source}(?:[^\\S\\r\\n]*[,，][^\\S\\r\\n]*|[^\\S\\r\\n]+)`;
const coordinatedSubject = /(?:[A-Z][a-z]+|[Ii]|[Ww]e|[Tt]hey|[Hh]e|[Ss]he)[^\S\r\n]+/;
const coordinator = /(?:[,，][^\S\r\n]*|[^\S\r\n]+)(?:and|but|yet|then)[^\S\r\n]+/;
const actionClauseBoundaries = new RegExp([
  /[\r\n;；!?！？。]|\.(?=\s|$)|[,，]\s*(?:(?:[Bb]ut|[Yy]et|[Tt]hen)\b|随后|接着|然后|但是|不过)/.source,
  // A time lead belongs to the next action only when a subject and action follow it.
  `${coordinator.source}(?=(?:${coordinatedTimeLead})?${coordinatedSubject.source}(?!(?:on|in|at|by|with|for|to|yesterday|today|tomorrow)\\b)[a-z])`,
  `[,，]\\s*(?=${coordinatedSubject.source}[a-z]+(?:ed|ing)\\b)`,
].join("|"), "gu");
const sharedPastAction = /(?:[a-z]+ed|took|sent|went|made|wrote|built|bought|left|held|stood|sat|spoke|ate|slept|rose|fell|broke|found|kept|sold|wore)\b/;
const relativeActionLead = /(?:[Ll]ast (?:night|week|month|year)|[Tt]his (?:morning|afternoon|evening)|[Aa]t (?:noon|dawn|dusk)|(?:\d{1,3}|[A-Za-z]+) days? ago)[^\S\r\n]*[,，]?[^\S\r\n]+/;
const temporalActionBoundaries = new RegExp([
  actionClauseBoundaries.source,
  // Two coordinated actions can share a subject. Do not let the first action
  // borrow an argument or time that follows the second action's verb.
  `${coordinator.source}(?=(?:${relativeActionLead.source}(?:${coordinatedSubject.source})?)?${sharedPastAction.source})`,
  /(?:\u5e76\u4e14|\u5e76|\u7136\u540e)(?=[\p{Script=Han}]{1,8}(?:\u4e86|\u8fc7))/u.source,
].join("|"), "gu");
const unboundCoordinatedTime = new RegExp(`${coordinator.source}(?=${coordinatedTimeLead})`, "iu");
const leadingRangeStart = new RegExp(`\\bbetween\\s+${clauseTimeToken.source}\\s*$`, "iu");
const leadingRangeEnd = new RegExp(`^${clauseTimeToken.source}(?=\\s|[,，])`, "iu");

function actionClause(evidence: string, predicate: RegExpExecArray, enhanced = false): { start: number; end: number } | null {
  const predicateEnd = predicate.index + predicate[0].length;
  let start = 0;
  let end = evidence.length;
  for (const boundary of evidence.matchAll(enhanced ? temporalActionBoundaries : actionClauseBoundaries)) {
    const at = boundary.index;
    const next = at + boundary[0].length;
    if (enhanced && boundary[0].trim() === "yet" && /\b(?:not|hadn['\u2019]t|hasn['\u2019]t)\s*$/iu.test(evidence.slice(start, at))) continue;
    // "between <time> and <time>, <subject>" has no action boundary at "and".
    if (boundary[0].trim() === "and" && leadingRangeEnd.test(evidence.slice(next))
      && leadingRangeStart.test(evidence.slice(start, at))) continue;
    if (at >= predicateEnd) {
      end = at;
      break;
    }
    if (at > predicate.index) return null;
    // Do not separate a leading date or location from its subject at a bare comma.
    if (next <= predicate.index && (!/^[,，]\s*$/u.test(boundary[0])
      || /(?:^|[,，])\s*(?:[A-Z][a-z]+|[Ii]|[Ww]e|[Tt]hey|[Hh]e|[Ss]he)\s+[a-z]+(?:ed|ing)\b/u.test(evidence.slice(start, at)))) start = next;
  }
  return { start, end };
}

function isScheduleDestination(evidence: string, predicate: string, offset: number, timeQuote?: string): boolean {
  if (!timeQuote) return false;
  const quoteAt = evidence.indexOf(timeQuote);
  const actionEnd = offset + predicate.length;
  if (quoteAt < actionEnd || evidence.indexOf(timeQuote, quoteAt + 1) >= 0) return false;
  const between = evidence.slice(actionEnd, quoteAt);
  return (/^(?:rescheduled|postponed|deferred|moved)\b/iu.test(predicate) && /\b(?:for|to|until)\s*$/iu.test(between))
    || (/^(?:\u6539|\u8c03|\u5ef6)(?:\u5230|\u81f3|\u671f\u81f3)$/u.test(predicate) && !between.trim());
}

function unanchoredLegacyTime(evidence: string, memory: Memory): EventTime {
  const { time, singleMentionAt } = extractGroundedTime(evidence, memory);
  if (singleMentionAt === undefined || !time.start || !time.original_text) return emptyTime();

  // Without an action site, allow only a single clause; a leading date's comma is not a boundary.
  const afterTime = singleMentionAt + time.original_text.length;
  const clause = /^(?:(?:on|in)\s+)?$/i.test(evidence.slice(0, singleMentionAt).trimStart())
    ? evidence.slice(0, afterTime) + evidence.slice(afterTime).replace(/^\s*[,，]/u, " ")
    : evidence;
  if (/[，,]|\b(?:but|yet|then)\b|随后|接着|然后|但是|不过/iu.test(clause)
    || unboundCoordinatedTime.test(clause) || !clause.matchAll(actionClauseBoundaries).next().done) {
    return emptyTime();
  }
  return time;
}

function groundedObject(
  evidence: string, object: string, predicate: RegExpExecArray, clause: { start: number; end: number },
): RegExpExecArray | null {
  const predicateEnd = predicate.index + predicate[0].length;
  const after = sourceQuote(evidence, object, false, predicateEnd);
  if (after) {
    const nextAction = sourceQuote(evidence, predicate[0], true, predicateEnd);
    return after.index + after[0].length > clause.end || (nextAction && nextAction.index < after.index) ? null : after;
  }

  // A verb phrase can include its argument ("traveled to Kyoto"). Require one exact,
  // proper interior match and do not infer an argument from an ambiguous predicate site.
  if (sourceQuote(evidence, predicate[0], true, predicate.index + 1)) return null;
  const inside = sourceQuote(evidence, object, false, predicate.index);
  if (!inside || inside[0] !== object.trim()) return null;
  const objectEnd = inside.index + inside[0].length;
  if (objectEnd > predicateEnd || inside[0].length === predicate[0].length) return null;
  const markedArgument = /^[をにへで]/u.test(evidence.slice(objectEnd, predicateEnd))
    && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(inside[0]);
  if (!markedArgument && (inside.index === predicate.index || /^\p{Script=Han}$/u.test(inside[0]))) return null;
  if (sourceQuote(evidence, object, false, 0)?.index !== inside.index
    || sourceQuote(evidence, object, false, inside.index + 1)) return null;
  return inside;
}

function validateRaw(
  raw: RawSemanticCandidate,
  memory: Memory,
  context: SemanticEventExtractionContext,
  channel: "local" | "llm",
  index: number,
  historical = false,
  enhanced = false,
  approval?: StateApproval,
): ExtractionEntry {
  const reject = (code: string): { diagnostic: SemanticEventExtractionDiagnostic } => ({
    diagnostic: { channel, candidate_index: index, accepted: false, codes: [code], fragment: null },
  });
  const shapeError = rawShapeError(raw, enhanced);
  if (shapeError) return reject(shapeError);
  const trimmed = raw.evidence.trim();
  const localSpan = channel === "local" && raw.start !== undefined && raw.end !== undefined
    ? { start: raw.start, end: raw.end } : undefined;
  let evidence = historical ? trimmed : raw.evidence;
  let located = locateQuote(memory.content, evidence, localSpan);
  if (located.code === "evidence_not_exact" && evidence !== trimmed) {
    evidence = trimmed;
    located = locateQuote(memory.content, evidence, localSpan);
  }
  if (!located.span) return reject(located.code ?? "evidence_not_exact");
  if (historical) {
    // Preserve the pre-overlap evidence/ID rules only when revalidating unversioned observations.
    const core = quoteCore(trimmed);
    const fields = [raw.predicate, raw.subject, ...(raw.objects ?? []), raw.time_text ?? ""];
    if (core && !fields.some((field) => quoteCore(field.trim()) !== field.trim())
      && (core === trimmed || locateQuote(memory.content, core).span?.start === located.span.start)) evidence = core;
  }
  const span = { start: located.span.start, end: located.span.start + evidence.length };
  const clausePrefix = memory.content.slice(Math.max(0, span.start - 256), span.start).split(/[\n。！？!?;；.]/u).at(-1)!;
  if (nonAssertive(historical ? trimmed : clausePrefix + evidence, historical)
    || questionSuffix(memory.content, located.span.end)) return reject("non_assertive_evidence");
  const predicateMatch = sourceQuote(evidence, raw.predicate, true);
  if (!predicateMatch) return reject("predicate_not_grounded");
  const predicateSurface = predicateMatch[0];
  const predicate = canonicalPredicateKey(predicateSurface);
  if (!predicate) return reject("predicate_invalid");
  const clause = historical ? { start: 0, end: evidence.length } : actionClause(evidence, predicateMatch, enhanced);
  if (!clause) return reject("predicate_not_grounded");
  const actionEvidence = evidence.slice(clause.start, clause.end);
  const requestedSubject = raw.subject.trim();
  const subjectMatch = sourceQuote(actionEvidence, requestedSubject);
  const subject = subjectMatch?.[0] ?? "";
  const subjectResolution: GroundedSubjectResolution = channel === "llm"
    ? (requestedSubject ? "explicit" : "unknown")
    : raw.subject_resolution ?? (requestedSubject ? "explicit" : "unknown");
  if (subjectResolution === "explicit" && (!subjectMatch
    || !subjectRelationGrounded(actionEvidence, subjectMatch, predicateMatch.index - clause.start, predicateSurface.length))) {
    return reject("subject_not_grounded");
  }
  if (subjectResolution === "implicit" && (channel !== "local" || requestedSubject || raw.subject_key !== "user:self")) {
    return reject("subject_not_grounded");
  }
  if (subjectResolution === "unknown" && (requestedSubject || raw.subject_key)) return reject("subject_not_grounded");
  const objectMatches = (raw.objects ?? []).map((object) => {
    if (channel === "llm" && !historical) return groundedObject(evidence, object, predicateMatch, clause);
    const match = sourceQuote(evidence, object, false, predicateMatch.index + predicateSurface.length);
    if (!match || historical || match.index + match[0].length <= clause.end) return match;
    const portion = evidence.slice(match.index, clause.end).trimEnd();
    return portion ? sourceQuote(evidence.slice(0, clause.end), portion, false, match.index) : null;
  });
  if (objectMatches.some((match) => !match)) return reject("object_not_grounded");
  const sortedObjects = objectMatches.sort((a, b) => a!.index - b!.index || compareText(a![0], b![0]));
  const objects = [...new Set(sortedObjects.map((match) => match![0]))];
  const groundedQuantity = quantityFromEvidence(evidence, raw.quantity);
  if (groundedQuantity === null) return reject("quantity_not_grounded");
  const timeText = raw.time_text?.trim();
  const requestedTime = timeText && (actionEvidence.includes(timeText) ? timeText : sourceQuote(actionEvidence, timeText)?.[0]);
  const temporal = enhanced ? resolveEventTemporal(actionEvidence, memory, requestedTime || undefined) : undefined;
  if (enhanced && ((timeText && !requestedTime) || !temporal?.recognizedRequest)) return reject("time_not_grounded");
  if (temporal && isScheduleDestination(actionEvidence, predicateSurface, predicateMatch.index - clause.start, temporal.time.original_text)) {
    temporal.time = unknownEventTime();
    temporal.codes = ["time_unresolved", "time_schedule_destination"];
  }
  // Read the immediate source prefix so a clipped model quote cannot erase negation.
  const predicateAt = span.start + predicateMatch.index;
  const prefix = memory.content.slice(Math.max(0, predicateAt - 32), predicateAt).split(/[\n。！？!?;；.,，]/u).at(-1)!;
  const earlierSurface = prefix.toLowerCase().lastIndexOf(predicateSurface.toLowerCase());
  const stateEvidence = prefix.slice(earlierSurface < 0 ? 0 : earlierSurface + predicateSurface.length) + predicateSurface;
  const quotePrefix = evidence.slice(Math.max(0, predicateMatch.index - 32), predicateMatch.index);
  const stateInQuote = groundedOccurrenceState(quotePrefix + predicateSurface, predicateSurface);
  if (!enhanced && groundedOccurrenceState(stateEvidence, predicateSurface) !== stateInQuote) return reject("state_not_in_quote");
  let state = stateFromEvidence(stateEvidence, predicateSurface, raw.state, raw.negated);
  let stateCodes: string[] = [];
  if (enhanced) {
    const request = { evidence: actionEvidence, predicate: predicateSurface, predicateOffset: predicateMatch.index - clause.start };
    let original = readShadowSourceState(request);
    const observedDay = /^\d{4}-\d{2}-\d{2}(?=T|$)/.exec(memory.created_at ?? "")?.[0];
    // A dated historical report can state a completed occurrence in the simple present.
    // The record timestamp only limits that reading; it never supplies an event date.
    if (original.state === "unknown" && !original.blocked && observedDay
      && temporal?.time.resolution === "explicit" && temporal.time.end
      && temporal.time.end.slice(0, 10) <= observedDay && /^[a-z]+(?:s|es)$/i.test(predicateSurface)) {
      original = { state: "completed", cue: predicateSurface };
    }
    const windowStart = Math.max(0, span.start - 256);
    const window = memory.content.slice(windowStart, Math.min(memory.content.length, span.end + 256));
    const sourceSite = { ...predicateMatch, index: predicateAt - windowStart } as RegExpExecArray;
    const originalClause = actionClause(window, sourceSite, true);
    const scopedSource = originalClause && readShadowSourceState({
      evidence: window.slice(originalClause.start, originalClause.end),
      predicate: predicateSurface,
      predicateOffset: sourceSite.index - originalClause.start,
    });
    const audit = (code: string, codes: string[]): ExtractionEntry => ({
      diagnostic: { channel, candidate_index: index, accepted: false, codes: [code, ...codes], fragment: span },
    });
    stateCodes = [`state_source_${original.state}`, `state_proposal_${raw.state ?? (raw.negated === true ? "negated" : "absent")}`];
    if (original.blocked || scopedSource?.blocked) return audit("non_assertive_evidence", stateCodes);
    if (sourceQuote(actionEvidence, predicateSurface, true, request.predicateOffset + predicateSurface.length)) {
      return audit("predicate_not_unique_in_scope", stateCodes);
    }
    if (!scopedSource || (scopedSource.state !== "unknown" && scopedSource.state !== original.state)) {
      return audit("state_not_in_quote", stateCodes);
    }
    if (original.state === "unknown") return audit("state_uncertain", stateCodes);
    const conflict = (!!raw.state && raw.state !== "unknown" && raw.state !== original.state)
      || (raw.negated !== undefined && raw.negated !== (original.state === "negated"));
    if (conflict && approval?.state !== original.state) {
      const rejected = audit("state_conflict", [...stateCodes, "state_review_required", "state_uncertain"]);
      if (channel === "llm") stateConflicts.set(rejected, {
        request,
        source: original,
        accept: (proof) => validateRaw(raw, memory, context, channel, index, historical, enhanced, proof),
      });
      return rejected;
    }
    stateCodes = approval?.codes ?? [...stateCodes, "state_review_not_needed"];
    state = original.state;
  }
  if (state === "unknown") return reject("state_conflict");
  const quantity = groundedQuantity;
  if (!enhanced && raw.time_text && !requestedTime) return reject("time_not_grounded");
  const { time, recognizedRequest, ambiguous, codes: timeCodes } = temporal
    ? { ...temporal, ambiguous: false }
    : { ...extractGroundedTime(actionEvidence, memory, requestedTime), codes: [] as string[] };
  if (!recognizedRequest) return reject("time_not_grounded");
  const actor = subjectResolution === "explicit"
    ? participant(subject, "actor", context, memory)
    : subjectResolution === "implicit"
      ? { entity_id: `user:${context.userId}`, role: "actor", resolution: "resolved" as const }
      : null;
  const participants = [
    ...(actor ? [actor] : []),
    ...objects.map((object) => participant(object, "object", context, memory)),
  ];
  const subjectKey = actor && actor.resolution !== "ambiguous" ? actor.entity_id : null;
  const identityLabels = [subject, ...objects].filter(Boolean);
  const identityAnchor = actor && actor.resolution !== "ambiguous" && identityLabels.length > 0 && time.start
    ? hash({ predicate, subjectKey, entities: identityLabels.map(entityLabel).sort(), start: time.start, state })
    : null;
  const candidate: SemanticEventCandidate = {
    fragment: span,
    evidence,
    predicate,
    eventType: eventTypeForPredicate(predicate),
    occurrenceState: state,
    direction: state === "negated" ? "contradicts" : state === "cancelled" ? "updates" : "supports",
    time,
    participants,
    subject,
    objects,
    quantity,
    occurrenceOrdinal: null,
    actionKey: hash({ predicate, state, time, participants }),
    identityAnchor,
    aliases: {
      ...aliases([subject, ...objects]),
      ...makeGroundingAliases({
        predicateSurface,
        predicateKey: predicate,
        subjectResolution,
        subjectKey,
      }),
    },
    extractionChannel: channel,
  };
  return {
    candidate,
    ...(historical || approval ? {} : {
      revalidate: ({ start, end }: SemanticEventCandidate["fragment"]) => validateRaw({
        ...raw, evidence: memory.content.slice(start, end), start, end,
      }, memory, context, channel, index, historical, enhanced),
    }),
    diagnostic: {
      channel, candidate_index: index, accepted: true,
      codes: [...new Set([
        (!historical && ambiguous) || (requestedTime && !time.start) || timeCodes.includes("time_unresolved") ? "time_unresolved" : "accepted",
        ...stateCodes, ...timeCodes,
      ])], fragment: span,
    },
  };
}

function fromLegacy(
  candidate: ExtractedEventCandidate,
  memory: Memory,
  context: SemanticEventExtractionContext,
  quantity: number,
  historical: boolean,
): ExtractionEntry {
  const evidence = memory.content.slice(candidate.fragment.start, candidate.fragment.end);
  const subject = /\b(I|me|my|we|our)\b/i.exec(evidence)?.[0] ?? /我(?:们)?/.exec(evidence)?.[0] ?? "";
  const surfaces: Record<string, RegExp> = {
    medical_encounter: /\b(?:visited|hospital|clinic|doctor)\b|就诊|看医生|体检|医院/i,
    meeting: /\b(?:attended|meeting|conference|workshop|met)\b|参加|开会|会议|研讨会/i,
    purchase: /\b(?:bought|purchased|ordered|paid)\b|购买|买了?|下单|付款/i,
    travel: /\b(?:traveled|travelled|flew|departed)\b|旅行|出发|飞往|航班/i,
    communication: /\b(?:called|emailed|contacted|messaged)\b|通话|致电|联系|发邮件|发消息/i,
    visit: /\b(?:visited|went|arrived)\b|参观|拜访|去了?|到访/i,
    task_execution: /\b(?:completed|finished|submitted|deployed|executed)\b|完成|执行|提交|部署/i,
  };
  const predicateSurface = evidence.match(surfaces[candidate.eventType] ?? /$^/)?.[0] ?? candidate.eventType;
  const predicate = canonicalPredicateKey(predicateSurface) ?? candidate.eventType;
  const actor = candidate.participants.find((item) => item.role === "actor");
  const subjectResolution: GroundedSubjectResolution = subject && actor ? "explicit" : "unknown";
  const nominalFallback = /^(?:hospital|clinic|doctor|meeting|conference|workshop|医院|会议|研讨会|航班)$/iu.test(predicateSurface);
  const site = historical ? null : sourceQuote(evidence, predicateSurface, true);
  const clause = site ? actionClause(evidence, site) : null;
  const semantic: SemanticEventCandidate = {
    ...candidate,
    time: historical || clause
      ? extractGroundedTime(clause ? evidence.slice(clause.start, clause.end) : evidence, memory).time
      : site ? emptyTime() : unanchoredLegacyTime(evidence, memory),
    evidence,
    predicate,
    subject,
    objects: [],
    quantity,
    occurrenceOrdinal: null,
    aliases: {
      ...(subject ? aliases([subject]) : {}),
      ...makeGroundingAliases({
        predicateSurface,
        predicateKey: predicate,
        subjectResolution,
        subjectKey: actor?.entity_id ?? null,
      }),
    },
    extractionChannel: "local",
    participants: candidate.participants.length > 0
      ? candidate.participants
      : subject ? [participant(subject, "actor", context, memory)] : [],
  };
  return { legacy: true, ...(nominalFallback ? { nominalFallback: true as const } : {}), candidate: semantic };
}

function localOpenCandidates(memory: Memory): RawSemanticCandidate[] {
  const result: RawSemanticCandidate[] = [];
  let priorExplicitUser = false;
  for (const clause of clauses(memory.content)) {
    const english = clause.text.match(/^\s*(I|We|He|She|They|i|we|he|she|they|[A-Z][\p{L}'’-]*(?:\s+[A-Z][\p{L}'’-]*)?)\s+(did not\s+|didn't\s+|never\s+|will\s+|planned to\s+|plans to\s+)?([a-z][a-z'-]{2,})(?:\s+)(.+)$/u);
    if (english) {
      const verb = english[3]!;
      const eventive = Boolean(english[2]) || /(?:ed|ing|en)$/.test(verb) || /^(?:went|made|took|gave|sent|built|fixed|wrote|ran|won|lost|left|joined|created|repaired|signed|launched)$/i.test(verb);
      if (eventive) {
        const object = english[4]!.replace(/\s+(?:on|at|yesterday|today|tomorrow)\b.*$/i, "").trim();
        result.push({ evidence: clause.text, start: clause.start, end: clause.end, predicate: verb, subject: english[1]!, objects: object ? [object] : [], subject_resolution: "explicit" });
      }
      priorExplicitUser = /^(?:i|we)$/i.test(english[1]!);
      continue;
    }
    const connectorOmitted = clause.text.match(/^\s*(随后|然后|接着)[，,]?([\p{Script=Han}]{1,6}?)(?:了|过)([^，,]{1,40})$/u);
    const temporalOmitted = clause.text.match(/^\s*(前天|昨天|今天|明天|20\d{2}年\d{1,2}月\d{1,2}日?)([\p{Script=Han}]{1,6}?)(?:了|过)([^，,]{1,40})$/u);
    if (connectorOmitted || temporalOmitted) {
      const implicit = Boolean(connectorOmitted) && priorExplicitUser;
      const predicate = connectorOmitted?.[2] ?? temporalOmitted![2]!;
      const object = connectorOmitted?.[3] ?? temporalOmitted![3]!;
      result.push({
        evidence: clause.text,
        start: clause.start,
        end: clause.end,
        predicate,
        subject: "",
        objects: object.trim() ? [object.trim()] : [],
        subject_resolution: implicit ? "implicit" : "unknown",
        ...(implicit ? { subject_key: "user:self" } : {}),
      });
      priorExplicitUser = implicit;
      continue;
    }
    const chineseAspect = clause.text.match(/^\s*([\p{Script=Han}]{2,10})(?:了|过)([^，,]{1,40})$/u);
    const chineseModal = clause.text.match(/^\s*(我(?:们)?|他(?:们)?|她(?:们)?|[\p{Script=Han}]{2,4})(没有|没|未|计划|打算|准备|将要)([\p{Script=Han}]{1,6})([^，,]{1,40})$/u);
    if (chineseAspect) {
      const prefix = chineseAspect[1]!;
      const pronoun = /^(我们|他们|她们|我|他|她)/.exec(prefix)?.[0];
      const subjectLength = pronoun?.length ?? 2;
      const subject = prefix.slice(0, subjectLength);
      const predicate = prefix.slice(subjectLength);
      const object = chineseAspect[2]!.replace(/(?:前天|昨天|今天|明天|20\d{2}年\d{1,2}月\d{1,2}日?).*$/, "").trim();
      if (predicate) result.push({ evidence: clause.text, start: clause.start, end: clause.end, predicate, subject, objects: object ? [object] : [], subject_resolution: "explicit" });
      priorExplicitUser = /^(?:我|我们)$/.test(subject);
    } else if (chineseModal) {
      const object = chineseModal[4]!.replace(/(?:前天|昨天|今天|明天|20\d{2}年\d{1,2}月\d{1,2}日?).*$/, "").trim();
      result.push({ evidence: clause.text, start: clause.start, end: clause.end, predicate: chineseModal[3]!, subject: chineseModal[1]!, objects: object ? [object] : [], subject_resolution: "explicit" });
      priorExplicitUser = /^(?:我|我们)$/.test(chineseModal[1]!);
    } else {
      const omitted = clause.text.match(/^\s*(?:(随后|然后|接着)[，,]?)?(?:(?:前天|昨天|今天|明天|20\d{2}年\d{1,2}月\d{1,2}日?))?([\p{Script=Han}]{1,6}?)(?:了|过)([^，,]{1,40})$/u);
      if (omitted) {
        const implicit = Boolean(omitted[1]) && priorExplicitUser;
        result.push({
          evidence: clause.text,
          start: clause.start,
          end: clause.end,
          predicate: omitted[2]!,
          subject: "",
          objects: omitted[3]!.trim() ? [omitted[3]!.trim()] : [],
          subject_resolution: implicit ? "implicit" : "unknown",
          ...(implicit ? { subject_key: "user:self" } : {}),
        });
        priorExplicitUser = implicit;
      } else {
        priorExplicitUser = false;
      }
    }
  }
  return result;
}

function parseModelResponse(value: string): unknown[] {
  const cleaned = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const parsed = JSON.parse(cleaned) as { events?: unknown };
  if (!Array.isArray(parsed.events) || parsed.events.length > 100) throw new Error("invalid semantic event response");
  return parsed.events;
}

function isRawCandidate(item: unknown): item is RawSemanticCandidate {
  if (!item || typeof item !== "object") return false;
  const value = item as Record<string, unknown>;
  return typeof value.evidence === "string" && typeof value.predicate === "string" && typeof value.subject === "string";
}

function assertAuthorizedContext(memory: Memory, context: SemanticEventExtractionContext): void {
  if (!context.tenantId || !context.userId) throw new Error("[nemos real-world-events] extraction namespace is incomplete");
  if (context.spaceId !== memory.scope || context.visibilityKey !== visibilityKey(memory, context.userId)) {
    throw new Error("[nemos real-world-events] extraction context does not match memory partition");
  }
}

async function boundedChat(provider: LLMProvider, system: string, user: string, timeoutMs: number | undefined): Promise<string> {
  const bounded = Math.max(100, Math.min(30_000, Number.isFinite(timeoutMs) ? timeoutMs! : 3_000));
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      provider.chat(system, user, { signal: controller.signal }),
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`semantic provider timeout after ${bounded}ms`));
        }, bounded);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const observationFragments = new WeakMap<SemanticEventCandidate, SemanticEventCandidate["fragment"]>();

/** Expanded display evidence must not change the identity of an existing local assertion. */
export function semanticObservationFragment(candidate: SemanticEventCandidate): SemanticEventCandidate["fragment"] {
  return observationFragments.get(candidate) ?? candidate.fragment;
}

function materialize(entries: ExtractionEntry[], historical: boolean, enhanced: boolean): SemanticEventExtractionResult {
  const { selected, diagnostics } = stabilizeCandidates(entries, historical, enhanced);
  const candidates = selected.flatMap(({ candidate, legacy, observationFragment }) => {
    const expanded = candidate.quantity <= 1 || candidate.occurrenceState === "negated" ? [candidate]
      : Array.from({ length: candidate.quantity }, (_, index) => ({
        ...candidate,
        occurrenceOrdinal: index + 1,
        actionKey: legacy ? candidate.actionKey : hash({ actionKey: candidate.actionKey, occurrenceOrdinal: index + 1 }),
      }));
    if (observationFragment) for (const item of expanded) observationFragments.set(item, observationFragment);
    return expanded;
  });
  return { candidates, diagnostics };
}

export async function extractSemanticEventCandidates(
  memory: Memory,
  context: SemanticEventExtractionContext,
  options: SemanticEventExtractionOptions = {},
): Promise<SemanticEventExtractionResult> {
  return extractCandidates(memory, context, options, false);
}

/** Opt-in alpha.38 extraction surface for shadow observers and offline replay. */
export async function extractTemporalShadowEventCandidates(
  memory: Memory,
  context: SemanticEventExtractionContext,
  options: TemporalShadowExtractionOptions = {},
): Promise<SemanticEventExtractionResult> {
  return extractCandidates(memory, context, options, false, true);
}

/** Observer-only compatibility path for rows written before extraction diagnostics were versioned. */
export async function replayPreOverlapEventCandidates(
  memory: Memory,
  context: SemanticEventExtractionContext,
  options: SemanticEventExtractionOptions,
): Promise<SemanticEventExtractionResult> {
  return extractCandidates(memory, context, options, true);
}

async function extractCandidates(
  memory: Memory,
  context: SemanticEventExtractionContext,
  options: TemporalShadowExtractionOptions,
  historical: boolean,
  enhanced = false,
): Promise<SemanticEventExtractionResult> {
  assertAuthorizedContext(memory, context);
  if (memory.layer !== "archival") return { candidates: [], diagnostics: [] };
  const legacy = new Map<number, ExtractionEntry>();
  for (const extracted of extractEventCandidates(memory, context.userId)) {
    const { start, end } = extracted.fragment;
    if (legacy.has(start)) continue;
    const evidence = memory.content.slice(start, end);
    if (nonAssertive(evidence, historical) || questionSuffix(memory.content, end)) continue;
    const quantity = quantityFromEvidence(evidence);
    if (quantity === null) continue;
    const entry = fromLegacy(extracted, memory, context, quantity, historical);
    if (enhanced && entry.candidate) {
      const surface = entry.candidate.aliases[GROUNDING_ALIAS_KEYS.predicateSurface]?.[0];
      const site = surface && sourceQuote(evidence, surface, true);
      const clause = site && actionClause(evidence, site, true);
      const bounded = clause ? evidence.slice(clause.start, clause.end) : evidence;
      const original = readShadowSourceState({
        evidence: bounded, predicate: site ? site[0] : "", predicateOffset: site && clause ? site.index - clause.start : 0,
      });
      // Legacy taxonomy can classify nouns. Preserve an action split from its category only
      // with a stated occurrence or a lexical operator that supports the legacy state.
      const supportedFallback = entry.candidate.occurrenceState === "completed"
        ? /\b(?:checked in|spoke with|went|went to|arrived|attended|visited|flew|traveled)\b|(?:\u53bb|\u5230|\u53c2\u52a0|\u6267\u884c|\u8054\u7cfb)(?:\u4e86|\u8fc7)/iu.test(bounded)
        : entry.candidate.occurrenceState === "planned"
          ? /\b(?:plan(?:ned|s)?|intend(?:ed|s)?|will|going to|scheduled|booked)\b|\u8ba1\u5212|\u6253\u7b97|\u51c6\u5907|\u9884\u7ea6/iu.test(bounded)
          : entry.candidate.occurrenceState === "negated"
            ? /\b(?:did not|didn't|never|no longer)\b|\u6ca1\u6709|\u672a|\u4ece\u672a/iu.test(bounded)
            : /\b(?:cancel(?:led|ed)?|called off)\b|\u53d6\u6d88|\u64a4\u9500|\u4f5c\u5e9f/iu.test(bounded);
      if (original.blocked || (original.state === "unknown" ? !supportedFallback : original.state !== entry.candidate.occurrenceState)) {
        legacy.set(start, { diagnostic: {
          channel: "local", candidate_index: -1, fragment: entry.candidate.fragment, accepted: false,
          codes: [original.blocked ? "non_assertive_evidence" : "state_uncertain", `state_source_${original.state}`, "state_legacy_unconfirmed"],
        } });
        continue;
      }
      if (clause) entry.candidate.time = resolveEventTemporal(bounded, memory).time;
    }
    legacy.set(start, entry);
  }
  const localEntries: ExtractionEntry[] = [
    ...legacy.values(),
    ...localOpenCandidates(memory).map((candidate, index) => validateRaw(candidate, memory, context, "local", index, historical, enhanced)),
  ];
  const sensitiveBlocked = memory.sensitive === true && options.provider !== undefined && options.allowSensitive !== true;
  const provider = sensitiveBlocked ? undefined : options.provider;
  if (sensitiveBlocked) localEntries.push({
    diagnostic: { channel: "llm", candidate_index: -1, accepted: false, codes: ["sensitive_external_blocked"], fragment: null },
  });
  if (!provider) {
    return materialize(localEntries, historical, enhanced);
  }
  let llmRaw: unknown[];
  try {
    llmRaw = parseModelResponse(await boundedChat(
      provider,
      SYSTEM_PROMPT,
      JSON.stringify({ text: memory.content }),
      options.timeoutMs,
    ));
  } catch {
    return materialize([...localEntries, {
      diagnostic: {
        channel: "llm",
        candidate_index: -1,
        accepted: false,
        codes: ["channel_failure"],
        fragment: null,
      },
    }], historical, enhanced);
  }
  const llmChecked: ExtractionEntry[] = llmRaw.map((candidate, index) => isRawCandidate(candidate)
    ? validateRaw(candidate, memory, context, "llm", index, historical, enhanced)
    : { diagnostic: { channel: "llm", candidate_index: index, accepted: false, codes: ["candidate_invalid"], fragment: null } });
  if (enhanced) {
    let budget = 2;
    const conflicts = llmChecked.flatMap((entry, index) => {
      const pending = stateConflicts.get(entry);
      return pending ? [{ index, pending, entry }] : [];
    }).sort((a, b) => compareText(canonicalJson(a.pending.request), canonicalJson(b.pending.request))
      || compareText(canonicalJson(a.entry.diagnostic?.codes ?? []), canonicalJson(b.entry.diagnostic?.codes ?? [])));
    for (const { index, pending, entry } of conflicts) {
      const diagnostic = entry.diagnostic!;
      const codes = diagnostic.codes.filter((code) => code !== "state_review_required");
      if (!options.reviewState || budget === 0) {
        diagnostic.codes = [...codes, options.reviewState ? "state_review_budget_exhausted" : "state_review_unavailable"];
        continue;
      }
      budget--;
      const verdict = await adjudicateShadowState(options.reviewState, pending.request, pending.source, options.stateReviewTimeoutMs);
      if (verdict.state) {
        llmChecked[index] = pending.accept({ state: verdict.state, codes: [
          ...codes.filter((code) => code !== "state_uncertain"), verdict.code,
        ] });
      } else {
        diagnostic.codes = [...codes, verdict.code];
      }
    }
  }
  return materialize([...localEntries, ...llmChecked], historical, enhanced);
}
