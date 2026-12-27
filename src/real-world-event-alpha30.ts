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
      return { date: value.slice(0, 10), time: value, source };
    }
  }
  return null;
}

function shiftDate(date: string, days: number): string {
  const at = new Date(`${date}T00:00:00Z`);
  at.setUTCDate(at.getUTCDate() + days);
  return at.toISOString().slice(0, 10);
}

function extractGroundedTime(evidence: string, memory: Memory, requested?: string | null): EventTime {
  if (requested && !evidence.includes(requested)) return emptyTime();
  const explicit: Array<{ text: string; date: string; precision: EventTime["precision"] }> = [];
  for (const match of evidence.matchAll(/\b(20\d{2})-(0[1-9]|1[0-2])-([0-2]\d|3[01])\b/g)) {
    explicit.push({ text: match[0], date: `${match[1]}-${match[2]}-${match[3]}`, precision: "day" });
  }
  for (const match of evidence.matchAll(/(20\d{2})年(1[0-2]|0?[1-9])月(3[01]|[12]\d|0?[1-9])日?/g)) {
    explicit.push({
      text: match[0],
      date: `${match[1]}-${String(Number(match[2])).padStart(2, "0")}-${String(Number(match[3])).padStart(2, "0")}`,
      precision: "day",
    });
  }
  if (explicit.length > 1 && new Set(explicit.map((item) => item.date)).size > 1) return emptyTime();
  if (explicit[0]) return civilTime(explicit[0].date, explicit[0].precision, "explicit", explicit[0].text);

  const month = evidence.match(/\b(20\d{2})-(0[1-9]|1[0-2])\b/)
    ?? evidence.match(/(20\d{2})年(1[0-2]|0?[1-9])月/);
  if (month) {
    return civilTime(
      `${month[1]}-${String(Number(month[2])).padStart(2, "0")}-01`,
      "month",
      "explicit",
      month[0],
    );
  }
  const year = evidence.match(/(?<!\d)(20\d{2})(?![-年\d])/) ?? evidence.match(/(20\d{2})年(?!\d{1,2}月)/);
  if (year) return civilTime(`${year[1]}-01-01`, "year", "explicit", year[0]);

  const relative = evidence.match(/\b(day before yesterday|yesterday|today|tomorrow)\b/i)
    ?? evidence.match(/前天|昨天|今天|明天/);
  if (relative) {
    const anchor = anchorDate(memory);
    if (!anchor) return emptyTime(relative[0]);
    const normalized = relative[0].toLowerCase();
    const delta = normalized === "day before yesterday" || normalized === "前天"
      ? -2 : normalized === "yesterday" || normalized === "昨天"
        ? -1 : normalized === "tomorrow" || normalized === "明天" ? 1 : 0;
    return civilTime(
      shiftDate(anchor.date, delta),
      "day",
      "contextual",
      relative[0],
      { time: anchor.time, source: anchor.source },
    );
  }
  return emptyTime();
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
  const en = evidence.match(/\b(\d{1,3})\s+times?\b/i);
  const zh = evidence.match(/([一二两三四五六七八九十]|\d{1,3})次/);
  const words: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const grounded = en ? Number(en[1]) : zh ? (words[zh[1]!] ?? Number(zh[1])) : 1;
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

function subjectRelationGrounded(evidence: string, subject: string, surface: string): boolean {
  const subjectAt = evidence.indexOf(subject);
  const predicateAt = evidence.toLocaleLowerCase().indexOf(surface.toLocaleLowerCase());
  if (subjectAt < 0 || predicateAt < 0) return false;
  if (subjectAt <= predicateAt) return true;
  const between = evidence.slice(predicateAt + surface.length, subjectAt);
  return /\bby\s*$/i.test(between) || /(?:由|被)\s*$/.test(between);
}

function exactQuoteLocation(content: string, evidence: string): {
  span: { start: number; end: number } | null;
  code: "evidence_not_exact" | "evidence_not_unique" | null;
} {
  if (!evidence) return { span: null, code: "evidence_not_exact" };
  const start = content.indexOf(evidence);
  if (start < 0) return { span: null, code: "evidence_not_exact" };
  if (content.indexOf(evidence, start + 1) >= 0) return { span: null, code: "evidence_not_unique" };
  return { span: { start, end: start + evidence.length }, code: null };
}

function rawShapeError(raw: RawSemanticCandidate): string | null {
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
    if (typeof raw.time_text !== "string" || !raw.time_text.trim()) return "time_invalid";
  }
  return null;
}

function nonAssertive(evidence: string): boolean {
  return /[?？]\s*$/.test(evidence) || /\b(?:if|whether|maybe|perhaps)\b/i.test(evidence) || /如果|假如|是否|也许|可能会/.test(evidence);
}

function sameSpan(left: SemanticEventCandidate, right: SemanticEventCandidate): boolean {
  if (left.fragment.start === right.fragment.start && left.fragment.end === right.fragment.end) return true;
  const normalizeQuote = (value: string): string => value.trim().replace(/[.!?。！？]+$/u, "").trim();
  return normalizeQuote(left.evidence) === normalizeQuote(right.evidence);
}

function sameEventKind(left: SemanticEventCandidate, right: SemanticEventCandidate): boolean {
  return left.eventType === right.eventType
    || left.predicate === right.predicate;
}

function candidateConflict(left: SemanticEventCandidate, right: SemanticEventCandidate): boolean {
  if (left.occurrenceState !== right.occurrenceState || left.quantity !== right.quantity) return true;
  if (left.time.start && right.time.start && left.time.start !== right.time.start) return true;
  if (left.time.end && right.time.end && left.time.end !== right.time.end) return true;
  return false;
}

function fusionRelation(
  existing: SemanticEventCandidate[],
  candidate: SemanticEventCandidate,
): "append" | "duplicate" | "conflict" {
  for (const item of existing) {
    if (!sameSpan(item, candidate) || entityLabel(item.subject) !== entityLabel(candidate.subject)) continue;
    if (!sameEventKind(item, candidate)) continue;
    if (candidateConflict(item, candidate)) return "conflict";
    return "duplicate";
  }
  return "append";
}

function fuseCandidates(
  base: SemanticEventCandidate[],
  checked: Array<{ candidate?: SemanticEventCandidate; diagnostic: SemanticEventExtractionDiagnostic }>,
  duplicateCode: string,
  conflictCode: string,
  suppressCoveredSpan = false,
): { candidates: SemanticEventCandidate[]; diagnostics: SemanticEventExtractionDiagnostic[] } {
  const candidates = [...base];
  const diagnostics: SemanticEventExtractionDiagnostic[] = [];
  for (const item of checked) {
    if (!item.candidate) {
      diagnostics.push(item.diagnostic);
      continue;
    }
    const coveredIndex = suppressCoveredSpan
      ? candidates.findIndex((candidate) => sameSpan(candidate, item.candidate!))
      : -1;
    if (coveredIndex >= 0) {
      const covered = candidates[coveredIndex]!;
      const coveredResolution = covered.aliases[GROUNDING_ALIAS_KEYS.subjectResolution]?.[0] ?? "explicit";
      const incomingResolution = item.candidate.aliases[GROUNDING_ALIAS_KEYS.subjectResolution]?.[0] ?? "explicit";
      if (coveredResolution === "unknown" && incomingResolution !== "unknown") {
        candidates[coveredIndex] = {
          ...covered,
          predicate: item.candidate.predicate,
          subject: item.candidate.subject,
          objects: item.candidate.objects,
          participants: item.candidate.participants,
          aliases: { ...covered.aliases, ...item.candidate.aliases },
          identityAnchor: item.candidate.identityAnchor,
        };
        diagnostics.push({ ...item.diagnostic, codes: ["enriched_local_candidate"] });
        continue;
      }
    }
    const relation = coveredIndex >= 0 ? "duplicate" : fusionRelation(candidates, item.candidate);
    if (relation === "append") {
      candidates.push(item.candidate);
      diagnostics.push(item.diagnostic);
      continue;
    }
    diagnostics.push({
      ...item.diagnostic,
      accepted: false,
      codes: [relation === "conflict" ? conflictCode : duplicateCode],
    });
  }
  return { candidates, diagnostics };
}

function locateLegacySpan(content: string, raw: RawSemanticCandidate): { start: number; end: number } | null {
  if (!Number.isInteger(raw.start) || !Number.isInteger(raw.end)) return null;
  if (raw.start! < 0 || raw.end! <= raw.start! || raw.end! > content.length) return null;
  return content.slice(raw.start, raw.end) === raw.evidence ? { start: raw.start!, end: raw.end! } : null;
}

function exactSpan(content: string, raw: RawSemanticCandidate, channel: "local" | "llm"): {
  span: { start: number; end: number } | null;
  code: string | null;
} {
  const located = exactQuoteLocation(content, raw.evidence);
  if (located.span || channel === "llm") return located;
  const legacy = locateLegacySpan(content, raw);
  return legacy ? { span: legacy, code: null } : located;
}

function validateRaw(
  raw: RawSemanticCandidate,
  memory: Memory,
  context: SemanticEventExtractionContext,
  channel: "local" | "llm",
  index: number,
): { candidate?: SemanticEventCandidate; diagnostic: SemanticEventExtractionDiagnostic } {
  const reject = (code: string): { diagnostic: SemanticEventExtractionDiagnostic } => ({
    diagnostic: { channel, candidate_index: index, accepted: false, codes: [code], fragment: null },
  });
  const shapeError = rawShapeError(raw);
  if (shapeError) return reject(shapeError);
  const located = exactSpan(memory.content, raw, channel);
  if (!located.span) return reject(located.code ?? "evidence_not_exact");
  const span = located.span;
  if (nonAssertive(raw.evidence)) return reject("non_assertive_evidence");
  const predicateSurface = raw.predicate.normalize("NFKC").trim();
  const predicate = canonicalPredicateKey(predicateSurface);
  if (!predicate) return reject("predicate_invalid");
  if (!raw.evidence.normalize("NFKC").toLowerCase().includes(predicateSurface.toLowerCase())) {
    return reject("predicate_not_grounded");
  }
  const subjectResolution: GroundedSubjectResolution = channel === "llm"
    ? (raw.subject ? "explicit" : "unknown")
    : raw.subject_resolution ?? (raw.subject ? "explicit" : "unknown");
  if (subjectResolution === "explicit" && (!raw.subject || !subjectRelationGrounded(raw.evidence, raw.subject, predicateSurface))) {
    return reject("subject_not_grounded");
  }
  if (subjectResolution === "implicit" && (channel !== "local" || raw.subject || raw.subject_key !== "user:self")) {
    return reject("subject_not_grounded");
  }
  if (subjectResolution === "unknown" && (raw.subject || raw.subject_key)) return reject("subject_not_grounded");
  const objects = [...new Set(raw.objects ?? [])];
  const predicateAt = raw.evidence.toLocaleLowerCase().indexOf(predicateSurface.toLocaleLowerCase());
  if (objects.some((object) => !object || !raw.evidence.includes(object) || raw.evidence.indexOf(object) < predicateAt)) {
    return reject("object_not_grounded");
  }
  const quantity = quantityFromEvidence(raw.evidence, raw.quantity);
  if (quantity === null) return reject("quantity_not_grounded");
  const state = stateFromEvidence(raw.evidence, predicateSurface, raw.state, raw.negated);
  if (state === "unknown") return reject("state_conflict");
  const time = extractGroundedTime(raw.evidence, memory, raw.time_text);
  if (raw.time_text && time.original_text !== raw.time_text) return reject("time_not_grounded");
  const actor = subjectResolution === "explicit"
    ? participant(raw.subject, "actor", context, memory)
    : subjectResolution === "implicit"
      ? { entity_id: `user:${context.userId}`, role: "actor", resolution: "resolved" as const }
      : null;
  const participants = [
    ...(actor ? [actor] : []),
    ...objects.map((object) => participant(object, "object", context, memory)),
  ];
  const subjectKey = actor && actor.resolution !== "ambiguous" ? actor.entity_id : null;
  const identityLabels = [raw.subject, ...objects].filter(Boolean);
  const identityAnchor = actor && actor.resolution !== "ambiguous" && identityLabels.length > 0 && time.start
    ? hash({ predicate, subjectKey, entities: identityLabels.map(entityLabel).sort(), start: time.start, state })
    : null;
  const candidate: SemanticEventCandidate = {
    fragment: span,
    evidence: raw.evidence,
    predicate,
    eventType: eventTypeForPredicate(predicate),
    occurrenceState: state,
    direction: state === "negated" ? "contradicts" : state === "cancelled" ? "updates" : "supports",
    time,
    participants,
    subject: raw.subject,
    objects,
    quantity,
    occurrenceOrdinal: null,
    actionKey: hash({ predicate, state, time, participants }),
    identityAnchor,
    aliases: {
      ...aliases([raw.subject, ...objects]),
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
    diagnostic: { channel, candidate_index: index, accepted: true, codes: ["accepted"], fragment: span },
  };
}

function fromLegacy(candidate: ExtractedEventCandidate, memory: Memory, context: SemanticEventExtractionContext): SemanticEventCandidate {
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
  return {
    ...candidate,
    time: extractGroundedTime(evidence, memory),
    evidence,
    predicate,
    subject,
    objects: [],
    quantity: 1,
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

function parseModelResponse(value: string): RawSemanticCandidate[] {
  const cleaned = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const parsed = JSON.parse(cleaned) as { events?: unknown };
  if (!Array.isArray(parsed.events) || parsed.events.length > 100) throw new Error("invalid semantic event response");
  return parsed.events.filter((item): item is RawSemanticCandidate => {
    if (!item || typeof item !== "object") return false;
    const value = item as Record<string, unknown>;
    return typeof value.evidence === "string" && typeof value.predicate === "string" && typeof value.subject === "string";
  });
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

function dedupe(candidates: SemanticEventCandidate[]): SemanticEventCandidate[] {
  const seen = new Set<string>();
  return candidates.filter((candidate) => {
    const key = canonicalJson({
      fragment: candidate.fragment,
      eventType: candidate.eventType,
      state: candidate.occurrenceState,
      predicate: candidate.predicate,
      occurrenceOrdinal: candidate.occurrenceOrdinal,
    });
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function expandQuantities(candidates: SemanticEventCandidate[]): SemanticEventCandidate[] {
  return candidates.flatMap((candidate) => {
    if (candidate.occurrenceOrdinal !== null || candidate.quantity <= 1) return [candidate];
    return Array.from({ length: candidate.quantity }, (_, index) => ({
      ...candidate,
      occurrenceOrdinal: index + 1,
      actionKey: hash({ actionKey: candidate.actionKey, occurrenceOrdinal: index + 1 }),
    }));
  });
}

export async function extractSemanticEventCandidates(
  memory: Memory,
  context: SemanticEventExtractionContext,
  options: SemanticEventExtractionOptions = {},
): Promise<SemanticEventExtractionResult> {
  assertAuthorizedContext(memory, context);
  if (memory.layer !== "archival") return { candidates: [], diagnostics: [] };
  const legacy = extractEventCandidates(memory, context.userId).map((candidate) => fromLegacy(candidate, memory, context));
  const localChecked = localOpenCandidates(memory)
    .map((candidate, index) => validateRaw(candidate, memory, context, "local", index));
  const localFusion = fuseCandidates(
    legacy,
    localChecked,
    "duplicate_local_candidate",
    "conflicts_with_local_candidate",
    true,
  );
  const localCandidates = dedupe(localFusion.candidates);
  const sensitiveBlocked = memory.sensitive === true && options.provider !== undefined && options.allowSensitive !== true;
  const provider = sensitiveBlocked ? undefined : options.provider;
  const baseDiagnostics: SemanticEventExtractionDiagnostic[] = [
    ...localFusion.diagnostics,
    ...(sensitiveBlocked ? [{
      channel: "llm" as const,
      candidate_index: -1,
      accepted: false,
      codes: ["sensitive_external_blocked"],
      fragment: null,
    }] : []),
  ];
  if (!provider) {
    return {
      candidates: expandQuantities(localCandidates),
      diagnostics: baseDiagnostics,
    };
  }
  let llmRaw: RawSemanticCandidate[];
  try {
    llmRaw = parseModelResponse(await boundedChat(
      provider,
      SYSTEM_PROMPT,
      JSON.stringify({ text: memory.content }),
      options.timeoutMs,
    ));
  } catch (error) {
    return {
      candidates: expandQuantities(localCandidates),
      diagnostics: [...baseDiagnostics, {
        channel: "llm",
        candidate_index: -1,
        accepted: false,
        codes: ["channel_failure"],
        fragment: null,
        detail: error instanceof Error ? error.message.slice(0, 160) : "unknown failure",
      }],
    };
  }
  const llmChecked = llmRaw.map((candidate, index) => validateRaw(candidate, memory, context, "llm", index));
  const llmFusion = fuseCandidates(
    localCandidates,
    llmChecked,
    "duplicate_local_candidate",
    "conflicts_with_local_candidate",
  );
  return {
    candidates: expandQuantities(dedupe(llmFusion.candidates)),
    diagnostics: [...baseDiagnostics, ...llmFusion.diagnostics],
  };
}
