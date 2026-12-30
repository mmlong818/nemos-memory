import { createHash } from "node:crypto";
import { canonicalJson } from "./claims.js";
import type { Storage, RealWorldObservationAccess } from "./storage.js";
import type {
  EventIdentityAssessment,
  EventIdentityDecision,
  EventObservation,
  EventOccurrenceState,
  EventParticipant,
  EventTime,
  Memory,
  RealWorldEvent,
  RealWorldEventMembership,
  RealWorldEventMutation,
  RealWorldEventOperation,
  RealWorldEventRevision,
  RealWorldEventShadowDiagnostic,
} from "./types.js";
import { nowIso } from "./utils/id.js";
import { visibilityKey } from "./visibility.js";
import { listStatementAnalyses } from "./statement-shadow-audit.js";
import type { StatementAnalysisAudit, StatementAnalysisFilter } from "./statement-shadow-audit.js";

export const REAL_WORLD_EVENT_ALPHA29_VERSION = "0.7.5-alpha.29";
export const REAL_WORLD_EVENT_PROJECTION_VERSION = "shadow-projection-v1";

export interface ExtractedEventCandidate {
  fragment: { start: number; end: number };
  eventType: string;
  occurrenceState: EventOccurrenceState;
  direction: EventObservation["direction"];
  time: EventTime;
  participants: EventParticipant[];
  occurrenceOrdinal: number | null;
  actionKey: string;
  identityAnchor: string | null;
}

export interface ShadowMutationOptions {
  idempotencyKey: string;
  reason: string;
}

export interface ShadowMergeOptions extends ShadowMutationOptions {
  expectedRevisions: Record<string, number>;
}

export interface ShadowSplitOptions extends ShadowMutationOptions {
  expectedRevision: number;
}

export interface ShadowRevertOptions extends ShadowMutationOptions {
  expectedRevisions: Record<string, number>;
}

export interface ShadowDiagnosticOptions {
  /** Defaults to 100 and is clamped to 1..500. */
  limit?: number;
}

function auditLimit(value: number | undefined): number {
  return Math.max(1, Math.min(500, Number.isInteger(value) ? value! : 100));
}

function hash(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function emptyTime(): EventTime {
  return {
    start: null,
    end: null,
    precision: "unknown",
    timezone: null,
    resolution: "unknown",
    confidence: 0,
  };
}

function civilDay(date: string, resolution: EventTime["resolution"]): EventTime {
  const [year, month, day] = date.split("-").map(Number);
  const current = new Date(Date.UTC(year!, month! - 1, day!));
  if (
    current.getUTCFullYear() !== year
    || current.getUTCMonth() !== month! - 1
    || current.getUTCDate() !== day
  ) return emptyTime();
  const nextDate = new Date(current);
  nextDate.setUTCDate(nextDate.getUTCDate() + 1);
  const next = nextDate.toISOString().slice(0, 10);
  return {
    start: `${date}T00:00:00`,
    end: `${next}T00:00:00`,
    precision: "day",
    timezone: null,
    resolution,
    confidence: resolution === "explicit" ? 1 : 0.6,
  };
}

function extractTime(text: string, memory: Memory): EventTime {
  const iso = text.match(/\b(20\d{2})-(0[1-9]|1[0-2])-([0-2]\d|3[01])\b/);
  if (iso) return civilDay(`${iso[1]}-${iso[2]}-${iso[3]}`, "explicit");
  const zh = text.match(/\b(20\d{2})年(1[0-2]|0?[1-9])月(3[01]|[12]\d|0?[1-9])日?/);
  if (zh) {
    return civilDay(`${zh[1]}-${String(Number(zh[2])).padStart(2, "0")}-${String(Number(zh[3])).padStart(2, "0")}`, "explicit");
  }
  const anchorValue = memory.event_at ?? memory.valid_at ?? null;
  const anchorSource = memory.event_at ? "event_at" as const : memory.valid_at ? "valid_at" as const : null;
  const anchorDate = anchorValue && /^20\d{2}-\d{2}-\d{2}/.test(anchorValue)
    ? anchorValue.slice(0, 10)
    : null;
  const contextual = (date: string, originalText: string): EventTime => ({
    ...civilDay(date, "contextual"),
    original_text: originalText,
    ...(anchorValue && anchorSource ? { anchor_time: anchorValue, anchor_source: anchorSource } : {}),
  });
  if ((/\b(today)\b/i.test(text) || /今天/.test(text)) && anchorDate) {
    return contextual(anchorDate, /今天/.test(text) ? "今天" : "today");
  }
  if (/\b(yesterday)\b/i.test(text) || /昨天/.test(text)) {
    if (!anchorDate) return emptyTime();
    const at = new Date(`${anchorDate}T00:00:00Z`);
    at.setUTCDate(at.getUTCDate() - 1);
    return contextual(at.toISOString().slice(0, 10), /昨天/.test(text) ? "昨天" : "yesterday");
  }
  if (anchorDate && anchorValue && anchorSource) {
    return {
      ...civilDay(anchorDate, "contextual"),
      anchor_time: anchorValue,
      anchor_source: anchorSource,
    };
  }
  return emptyTime();
}

function occurrenceState(text: string): EventOccurrenceState {
  if (/\b(cancel(?:led|ed)?|called off)\b/i.test(text) || /取消|撤销|作废/.test(text)) return "cancelled";
  if (/\b(did not|didn't|never|not attend(?:ed)?|not visit(?:ed)?|no longer)\b/i.test(text)
    || /没有|没去|未参加|并未|从未/.test(text)) return "negated";
  if (/\b(plan(?:ned)?|intend(?:ed)?|will|going to|scheduled?|booked)\b/i.test(text)
    || /计划|打算|准备|将要|预计|预约/.test(text)) return "planned";
  return "completed";
}

function eventType(text: string): string | null {
  const rules: Array<[string, RegExp]> = [
    ["medical_encounter", /\b(hospital|clinic|doctor|medical appointment)\b|医院|门诊|就诊|看医生|体检/i],
    ["meeting", /\b(meeting|conference|workshop|met with)\b|会议|开会|会面|研讨会/i],
    ["purchase", /\b(bought|purchased|ordered|paid for)\b|购买|买了|下单|付款/i],
    ["travel", /\b(travel(?:led|ed)?|flew|flight|arrived|departed)\b|旅行|出发|抵达|飞往|航班/i],
    ["communication", /\b(called|emailed|contacted|messaged|spoke with)\b|通话|致电|联系|发邮件|发消息/i],
    ["visit", /\b(visited|went to|arrived at)\b|参观|拜访|去了|到访/i],
    ["task_execution", /\b(completed|finished|submitted|deployed|executed)\b|完成|执行|提交|部署/i],
  ];
  return rules.find(([, rule]) => rule.test(text))?.[0] ?? null;
}

function occurrenceCount(text: string): number {
  const numeric = text.match(/\b([2-9]|10)\s+times?\b/i);
  if (numeric) return Number(numeric[1]);
  const zh = text.match(/([二两三四五六七八九十])次/);
  if (!zh) return 1;
  return ({ 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 } as Record<string, number>)[zh[1]!] ?? 1;
}

function subjectParticipants(text: string, userId: string): EventParticipant[] {
  if (/\b(I|me|my|we|our)\b/i.test(text) || /我|我们/.test(text)) {
    return [{ entity_id: `user:${userId}`, role: "actor", resolution: "resolved" }];
  }
  return [];
}

function identityAnchor(text: string, type: string): string | null {
  const stripped = text.normalize("NFKC").toLowerCase()
    .replace(/\b20\d{2}-\d{2}-\d{2}\b/g, " ")
    .replace(/20\d{2}年\d{1,2}月\d{1,2}日?/g, " ")
    .replace(/\b(i|me|my|we|our|the|a|an|on|at|to|with|for|of|today|yesterday)\b/g, " ")
    .replace(/\b(attended|meeting|conference|workshop|met|visited|went|hospital|clinic|doctor|bought|purchased|ordered|travelled|traveled|flew|arrived|departed|called|emailed|contacted|messaged|completed|finished|submitted|deployed|planned|plan|will|cancelled|canceled|project)\b/g, " ")
    .replace(/我|我们|今天|昨天|参加了?|会议|开会|会面|研讨会|医院|门诊|就诊|看医生|体检|购买|买了?|下单|付款|旅行|出发|抵达|飞往|航班|通话|致电|联系|发邮件|发消息|参观|拜访|去了?|到访|完成|执行|提交|部署|计划|打算|准备|将要|预计|预约|取消|撤销|作废|项目/g, " ")
    .replace(/\b(?:[2-9]|10)\s+times?\b/g, " ")
    .replace(/[二两三四五六七八九十]次/g, " ");
  const tokens = [...new Set(stripped.match(/[\p{L}\p{N}]+/gu) ?? [])]
    .filter((token) => token.length >= 2)
    .sort();
  return tokens.length > 0 ? hash({ type, tokens }) : null;
}

function clauses(content: string): Array<{ text: string; start: number; end: number }> {
  const out: Array<{ text: string; start: number; end: number }> = [];
  const re = /[^\n。！？!?;；.]+/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(content)) !== null) {
    const leading = match[0].match(/^\s*/)?.[0].length ?? 0;
    const text = match[0].trim();
    if (!text) continue;
    const start = match.index + leading;
    out.push({ text, start, end: start + text.length });
  }
  return out;
}

export function extractEventCandidates(memory: Memory, userId: string): ExtractedEventCandidate[] {
  if (memory.layer !== "archival") return [];
  const result: ExtractedEventCandidate[] = [];
  for (const clause of clauses(memory.content)) {
    const type = eventType(clause.text);
    if (!type) continue;
    const state = occurrenceState(clause.text);
    const count = state === "negated" ? 1 : occurrenceCount(clause.text);
    const time = extractTime(clause.text, memory);
    const participants = subjectParticipants(clause.text, userId);
    const anchor = identityAnchor(clause.text, type);
    const actionKey = hash({ type, state, time, participants, anchor });
    for (let ordinal = 1; ordinal <= count; ordinal++) {
      result.push({
        fragment: { start: clause.start, end: clause.end },
        eventType: type,
        occurrenceState: state,
        direction: state === "negated" ? "contradicts" : state === "cancelled" ? "updates" : "supports",
        time,
        participants,
        occurrenceOrdinal: count > 1 ? ordinal : null,
        actionKey,
        identityAnchor: anchor,
      });
    }
  }
  return result;
}

function resolvedParticipantIds(event: RealWorldEvent): string[] {
  return event.participants
    .filter((participant) => participant.resolution === "resolved")
    .map((participant) => participant.entity_id)
    .sort();
}

export function assessEventIdentity(
  left: RealWorldEvent,
  right: RealWorldEvent,
): { decision: EventIdentityDecision; score: number; reasons: string[] } {
  const reasons: string[] = [];
  if (
    left.tenant_id !== right.tenant_id
    || left.user_id !== right.user_id
    || left.space_id !== right.space_id
    || left.visibility_key !== right.visibility_key
  ) return { decision: "distinct", score: 0, reasons: ["partition_mismatch"] };
  if (left.event_type !== right.event_type) {
    return { decision: "distinct", score: 0, reasons: ["event_type_mismatch"] };
  }
  reasons.push("event_type_match");
  const leftState = left.attributes.occurrence_state as EventOccurrenceState | undefined;
  const rightState = right.attributes.occurrence_state as EventOccurrenceState | undefined;
  const leftOrdinal = left.attributes.occurrence_ordinal as number | null | undefined;
  const rightOrdinal = right.attributes.occurrence_ordinal as number | null | undefined;
  const leftSource = left.attributes.source_write_event_id as string | undefined;
  const rightSource = right.attributes.source_write_event_id as string | undefined;
  if (
    leftSource && leftSource === rightSource
    && leftOrdinal !== null && leftOrdinal !== undefined
    && rightOrdinal !== null && rightOrdinal !== undefined
    && leftOrdinal !== rightOrdinal
  ) return { decision: "distinct", score: 0, reasons: [...reasons, "different_occurrence_ordinal"] };
  if (leftState === "negated" || rightState === "negated") {
    return { decision: "distinct", score: 0, reasons: [...reasons, "negated_observation"] };
  }
  if (leftState && rightState && leftState !== rightState) {
    return { decision: "possible", score: 0.35, reasons: [...reasons, "state_transition_requires_review"] };
  }
  if (left.time.start && right.time.start && left.time.end && right.time.end) {
    if (left.time.end <= right.time.start || right.time.end <= left.time.start) {
      return { decision: "distinct", score: 0, reasons: [...reasons, "non_overlapping_time"] };
    }
    if (left.time.start === right.time.start && left.time.end === right.time.end) reasons.push("exact_time_match");
    else reasons.push("time_overlap");
  }
  const leftSubjects = resolvedParticipantIds(left);
  const rightSubjects = resolvedParticipantIds(right);
  if (leftSubjects.length > 0 && rightSubjects.length > 0) {
    const overlap = leftSubjects.some((id) => rightSubjects.includes(id));
    if (!overlap) return { decision: "distinct", score: 0, reasons: [...reasons, "resolved_subject_mismatch"] };
    reasons.push("resolved_subject_match");
  }
  const exactTime = reasons.includes("exact_time_match");
  const exactSubject = reasons.includes("resolved_subject_match");
  const leftAnchor = left.attributes.identity_anchor as string | null | undefined;
  const rightAnchor = right.attributes.identity_anchor as string | null | undefined;
  if (leftAnchor && rightAnchor && leftAnchor === rightAnchor) reasons.push("identity_anchor_match");
  else if (leftAnchor && rightAnchor) reasons.push("identity_anchor_mismatch");
  else reasons.push("identity_anchor_missing");
  if (exactTime && exactSubject && leftState === rightState && reasons.includes("identity_anchor_match")) {
    return { decision: "same", score: 0.95, reasons };
  }
  return {
    decision: "possible",
    score: reasons.includes("time_overlap") || exactTime || exactSubject ? 0.6 : 0.3,
    reasons: [...reasons, "insufficient_strong_features"],
  };
}

export function eventRevision(
  event: RealWorldEvent,
  operationId: string,
): RealWorldEventRevision {
  const body = canonicalJson(event);
  return {
    event_id: event.id,
    tenant_id: event.tenant_id,
    user_id: event.user_id,
    revision: event.revision,
    canonical_json: body,
    revision_hash: createHash("sha256").update(body).digest("hex"),
    operation_id: operationId,
    created_at: event.updated_at,
  };
}

function stableParticipants(events: RealWorldEvent[]): EventParticipant[] {
  const values = new Map<string, EventParticipant>();
  for (const event of events) {
    for (const participant of event.participants) {
      values.set(canonicalJson(participant), participant);
    }
  }
  return [...values.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([, value]) => value);
}

function mergedTime(events: RealWorldEvent[]): EventTime {
  const first = canonicalJson(events[0]?.time ?? emptyTime());
  return events.every((event) => canonicalJson(event.time) === first)
    ? structuredClone(events[0]!.time)
    : emptyTime();
}

function parseManifest(operation: RealWorldEventOperation): {
  before: { events: RealWorldEvent[]; memberships: RealWorldEventMembership[] };
  after: { events: RealWorldEvent[]; memberships: RealWorldEventMembership[] };
} {
  if (!operation.payload_json) throw new Error("[nemos real-world-events] operation has no reversible manifest");
  const parsed = JSON.parse(operation.payload_json) as {
    before?: { events?: RealWorldEvent[]; memberships?: RealWorldEventMembership[] };
    after?: { events?: RealWorldEvent[]; memberships?: RealWorldEventMembership[] };
  };
  if (!parsed.before?.events || !parsed.before.memberships || !parsed.after?.events || !parsed.after.memberships) {
    throw new Error("[nemos real-world-events] invalid reversible manifest");
  }
  return parsed as ReturnType<typeof parseManifest>;
}

export class RealWorldEventShadowAudit {
  constructor(
    private readonly storage: Storage, private readonly resolverVersion: string,
    private readonly statementsEnabled = false,
    private readonly flushStatements?: () => Promise<void>,
  ) {}

  /** The trusted application supplies the caller's current viewer grants and source partition. */
  listStatementAnalyses(
    access: RealWorldObservationAccess, filter: StatementAnalysisFilter = {},
  ): StatementAnalysisAudit[] {
    return this.statementsEnabled ? listStatementAnalyses(this.storage, access, filter) : [];
  }

  /** Drain this SDK tenant's statement review queue; local/off statements have no queue. */
  async flushStatementReviews(): Promise<void> {
    await this.flushStatements?.();
  }

  diagnose(
    access: RealWorldObservationAccess,
    options: ShadowDiagnosticOptions = {},
  ): RealWorldEventShadowDiagnostic {
    const limit = auditLimit(options.limit);
    const events = this.storage.listRealWorldEvents(access, { limit });
    const eventIds = new Set(events.map((event) => event.id));
    const observations = this.storage.listRealWorldObservations(access, {
      includeRetracted: true,
      limit: Math.min(500, limit * 5),
    });
    return {
      events,
      observations,
      memberships: this.storage.listRealWorldEventMemberships(access, {
        includeInactive: true,
        limit: Math.min(500, limit * 5),
      }).filter((membership) => eventIds.has(membership.event_id)),
      identity_assessments: this.storage.listRealWorldEventIdentityAssessments(access, {
        limit: Math.min(500, limit * 5),
      }).filter((assessment) => eventIds.has(assessment.left_event_id)
        && eventIds.has(assessment.right_event_id)),
      relations: this.storage.listRealWorldEventRelations(access, {
        includeInvalidated: true,
        limit: Math.min(500, limit * 5),
      }),
      operations: this.storage.listRealWorldEventOperations(access, {
        limit: Math.min(500, limit * 5),
      }),
      projection_version: REAL_WORLD_EVENT_PROJECTION_VERSION,
      semantic_extractions: observations.flatMap((observation) => {
        const value = observation.asserted_attributes.semantic_extraction_diagnostics;
        return Array.isArray(value) ? value.filter((item): item is RealWorldEventShadowDiagnostic["semantic_extractions"][number] => (
          Boolean(item) && typeof item === "object" && "accepted" in item && "codes" in item
        )) : [];
      }),
    };
  }

  merge(
    access: RealWorldObservationAccess,
    eventIds: string[],
    options: ShadowMergeOptions,
  ): RealWorldEventOperation {
    const ids = [...new Set(eventIds)].sort();
    if (ids.length < 2) throw new Error("[nemos real-world-events] merge requires at least two events");
    const operationId = `rwo-op:merge:${hash({ ids, key: options.idempotencyKey })}`;
    const prior = this.storage.getRealWorldEventOperation(access, operationId);
    if (prior) return prior;
    const selected = ids.map((id) => this.storage.getRealWorldEvent(access, id));
    if (selected.some((event) => !event)) throw new Error("[nemos real-world-events] merge event access denied or missing");
    const events = selected as RealWorldEvent[];
    if (new Set(events.map((event) => event.event_type)).size !== 1) {
      throw new Error("[nemos real-world-events] cannot merge different event types");
    }
    for (const event of events) {
      if (options.expectedRevisions[event.id] !== event.revision) {
        throw new Error(`[nemos real-world-events] revision conflict for ${event.id}`);
      }
    }
    const memberships = ids.flatMap((id) => this.storage.listRealWorldEventMemberships(
      access, { eventId: id, limit: 500 },
    )).filter((item) => item.valid_to_op === null);
    if (memberships.length >= 500) {
      throw new Error("[nemos real-world-events] merge membership window exceeded");
    }
    if (memberships.length === 0) throw new Error("[nemos real-world-events] merge has no active observations");
    const now = nowIso();
    const mergedId = `rwe:merge:${hash({ ids, key: options.idempotencyKey })}`;
    const states = new Set(events.map((event) => event.attributes.occurrence_state));
    const merged: RealWorldEvent = {
      ...events[0]!,
      id: mergedId,
      status: "candidate",
      time: mergedTime(events),
      participants: stableParticipants(events),
      attributes: { occurrence_state: states.size === 1 ? [...states][0] : "unknown" },
      confidence: Math.min(...events.map((event) => event.confidence)),
      revision: 1,
      event_seq_min: Math.min(...events.map((event) => event.event_seq_min)),
      event_seq_max: Math.max(...events.map((event) => event.event_seq_max)),
      created_at: now,
      updated_at: now,
    };
    const superseded = events.map((event) => ({
      ...event, status: "superseded" as const, revision: event.revision + 1, updated_at: now,
    }));
    const nextMemberships = memberships.map((membership) => ({
      ...membership, event_id: mergedId, valid_from_op: operationId, valid_to_op: null,
    }));
    const afterEvents = [...superseded, merged];
    const operation = this.operation(
      access, "MERGE_EVENTS", operationId, options,
      memberships[0]!.observation_id,
      this.storage.getRealWorldObservation(access, memberships[0]!.observation_id)?.source_memory_id ?? "",
      { events, memberships }, { events: afterEvents, memberships: nextMemberships },
    );
    const mutation: RealWorldEventMutation = {
      operation,
      expected_revisions: { ...Object.fromEntries(events.map((event) => [event.id, event.revision])), [mergedId]: null },
      events: afterEvents,
      revisions: afterEvents.map((event) => eventRevision(event, operationId)),
      memberships: nextMemberships,
    };
    return this.storage.applyRealWorldEventMutation(access, mutation);
  }

  split(
    access: RealWorldObservationAccess,
    eventId: string,
    groups: string[][],
    options: ShadowSplitOptions,
  ): RealWorldEventOperation {
    if (groups.length < 2 || groups.some((group) => group.length === 0)) {
      throw new Error("[nemos real-world-events] split requires at least two non-empty groups");
    }
    const operationId = `rwo-op:split:${hash({ eventId, groups, key: options.idempotencyKey })}`;
    const prior = this.storage.getRealWorldEventOperation(access, operationId);
    if (prior) return prior;
    const event = this.storage.getRealWorldEvent(access, eventId);
    if (!event) throw new Error("[nemos real-world-events] split event access denied or missing");
    if (event.revision !== options.expectedRevision) {
      throw new Error(`[nemos real-world-events] revision conflict for ${event.id}`);
    }
    const active = this.storage.listRealWorldEventMemberships(
      access, { eventId, limit: 500 },
    ).filter((item) => item.valid_to_op === null);
    if (active.length >= 500) {
      throw new Error("[nemos real-world-events] split membership window exceeded");
    }
    const allowed = new Set(active.map((item) => item.observation_id));
    const assigned = groups.flat();
    if (new Set(assigned).size !== assigned.length || assigned.some((id) => !allowed.has(id))) {
      throw new Error("[nemos real-world-events] split groups contain duplicate or foreign observations");
    }
    const now = nowIso();
    const created = groups.map((group, index) => ({
      ...event,
      id: `rwe:split:${hash({ eventId, group: [...group].sort(), index, key: options.idempotencyKey })}`,
      status: "candidate" as const,
      revision: 1,
      created_at: now,
      updated_at: now,
    }));
    const unassigned = active.filter((item) => !assigned.includes(item.observation_id));
    const original = {
      ...event,
      status: unassigned.length > 0 ? "disputed" as const : "superseded" as const,
      revision: event.revision + 1,
      updated_at: now,
    };
    const nextMemberships = groups.flatMap((group, index) => group.map((observationId) => ({
      observation_id: observationId,
      event_id: created[index]!.id,
      tenant_id: access.tenantId,
      user_id: access.userId,
      valid_from_op: operationId,
      valid_to_op: null,
    })));
    const afterEvents = [original, ...created];
    const operation = this.operation(
      access, "SPLIT_EVENT", operationId, options,
      active[0]?.observation_id ?? "",
      active[0] ? this.storage.getRealWorldObservation(access, active[0].observation_id)?.source_memory_id ?? "" : "",
      { events: [event], memberships: active }, { events: afterEvents, memberships: [...unassigned, ...nextMemberships] },
    );
    return this.storage.applyRealWorldEventMutation(access, {
      operation,
      expected_revisions: { [event.id]: event.revision, ...Object.fromEntries(created.map((item) => [item.id, null])) },
      events: afterEvents,
      revisions: afterEvents.map((item) => eventRevision(item, operationId)),
      memberships: nextMemberships,
    });
  }

  revert(
    access: RealWorldObservationAccess,
    operationId: string,
    options: ShadowRevertOptions,
  ): RealWorldEventOperation {
    const revertId = `rwo-op:revert:${hash({ operationId, key: options.idempotencyKey })}`;
    const prior = this.storage.getRealWorldEventOperation(access, revertId);
    if (prior) return prior;
    const target = this.storage.getRealWorldEventOperation(access, operationId);
    if (!target || !["MERGE_EVENTS", "SPLIT_EVENT"].includes(target.kind)) {
      throw new Error("[nemos real-world-events] reversible operation access denied or missing");
    }
    const manifest = parseManifest(target);
    const currentById = new Map(manifest.after.events.map((event) => [
      event.id,
      this.storage.getRealWorldEvent(access, event.id),
    ]).filter((entry): entry is [string, RealWorldEvent] => entry[1] !== null));
    for (const after of manifest.after.events) {
      const current = currentById.get(after.id);
      if (!current || options.expectedRevisions[after.id] !== current.revision) {
        throw new Error(`[nemos real-world-events] revision conflict for ${after.id}`);
      }
    }
    const now = nowIso();
    const beforeIds = new Set(manifest.before.events.map((event) => event.id));
    const restored = manifest.before.events.map((event) => ({
      ...event,
      revision: (currentById.get(event.id)?.revision ?? event.revision) + 1,
      updated_at: now,
    }));
    const retired = manifest.after.events
      .filter((event) => !beforeIds.has(event.id))
      .map((event) => ({
        ...(currentById.get(event.id) ?? event),
        status: "superseded" as const,
        revision: (currentById.get(event.id)?.revision ?? event.revision) + 1,
        updated_at: now,
      }));
    const events = [...restored, ...retired];
    const memberships = manifest.before.memberships.map((membership) => ({
      ...membership, valid_from_op: revertId, valid_to_op: null,
    }));
    for (const membership of memberships) {
      const observation = this.storage.getRealWorldObservation(access, membership.observation_id);
      if (!observation || observation.retracted_at !== null) {
        throw new Error(`[nemos real-world-events] cannot revive retracted or inaccessible source: ${membership.observation_id}`);
      }
    }
    const operation = this.operation(
      access, "REVERT_OPERATION", revertId, options,
      memberships[0]?.observation_id ?? target.observation_id,
      target.source_memory_id,
      { events: manifest.after.events, memberships: manifest.after.memberships },
      { events, memberships },
    );
    return this.storage.applyRealWorldEventMutation(access, {
      operation: { ...operation, payload_json: operation.payload_json },
      expected_revisions: Object.fromEntries(manifest.after.events.map((event) => [
        event.id, currentById.get(event.id)?.revision ?? null,
      ])),
      events,
      revisions: events.map((event) => eventRevision(event, revertId)),
      memberships,
    });
  }

  private operation(
    access: RealWorldObservationAccess,
    kind: RealWorldEventOperation["kind"],
    id: string,
    options: ShadowMutationOptions,
    observationId: string,
    sourceMemoryId: string,
    before: { events: RealWorldEvent[]; memberships: RealWorldEventMembership[] },
    after: { events: RealWorldEvent[]; memberships: RealWorldEventMembership[] },
  ): RealWorldEventOperation {
    return {
      id,
      tenant_id: access.tenantId,
      user_id: access.userId,
      space_id: access.spaceId,
      visibility_key: access.visibilityKey,
      kind,
      observation_id: observationId,
      source_memory_id: sourceMemoryId,
      idempotency_key: options.idempotencyKey,
      resolver_version: this.resolverVersion,
      created_at: nowIso(),
      payload_json: canonicalJson({ reason: options.reason, before, after }),
    };
  }
}

export function buildCandidateEvent(
  observation: EventObservation,
  candidate: ExtractedEventCandidate,
  eventSeq: number,
  resolverVersion: string,
): RealWorldEvent {
  return {
    id: `rwe:${hash({ observation_id: observation.id, resolver_version: resolverVersion })}`,
    tenant_id: observation.tenant_id,
    user_id: observation.user_id,
    space_id: observation.space_id,
    visibility_key: observation.visibility_key,
    event_type: candidate.eventType,
    status: "candidate",
    time: candidate.time,
    location_entity_id: null,
    participants: candidate.participants,
    attributes: {
      occurrence_state: candidate.occurrenceState,
      occurrence_ordinal: candidate.occurrenceOrdinal,
      source_write_event_id: observation.source_write_event_id,
      identity_anchor: candidate.identityAnchor,
      action_key: candidate.actionKey,
    },
    confidence: candidate.time.start && candidate.participants.length > 0 ? 0.75 : 0.45,
    revision: 1,
    event_seq_min: eventSeq,
    event_seq_max: eventSeq,
    schema_version: 1,
    vocabulary_version: 1,
    resolver_version: resolverVersion,
    created_at: observation.created_at,
    updated_at: observation.created_at,
  };
}

export function buildIdentityAssessments(
  existing: RealWorldEvent[],
  candidate: RealWorldEvent,
  resolverVersion: string,
): EventIdentityAssessment[] {
  return existing
    .filter((event) => !["superseded", "deleted", "retracted"].includes(event.status))
    .map((event) => {
      const assessment = assessEventIdentity(event, candidate);
      const [leftEventId, rightEventId] = [event.id, candidate.id].sort();
      return {
        id: `rwi:${hash({ left: leftEventId, right: rightEventId, resolverVersion })}`,
        tenant_id: candidate.tenant_id,
        user_id: candidate.user_id,
        space_id: candidate.space_id,
        visibility_key: candidate.visibility_key,
        left_event_id: leftEventId!,
        right_event_id: rightEventId!,
        decision: assessment.decision,
        score: assessment.score,
        reasons: assessment.reasons,
        resolver_version: resolverVersion,
        created_at: event.created_at > candidate.created_at ? event.created_at : candidate.created_at,
      };
    }).sort((a, b) => a.id.localeCompare(b.id));
}

export function trustedAccessForMemory(
  tenantId: string,
  userId: string,
  memory: Memory,
): RealWorldObservationAccess {
  const owner = memory.visibility?.owner;
  const viewer: RealWorldObservationAccess["viewer"] = { userId };
  if (owner?.kind === "agent") viewer.agentId = owner.id;
  if (owner?.kind === "storyline") viewer.storylineId = owner.id;
  if (owner?.kind === "team" && owner.id) viewer.teamIds = [owner.id];
  return {
    tenantId,
    userId,
    spaceId: memory.scope,
    visibilityKey: visibilityKey(memory, userId),
    viewer,
    includeSensitive: true,
  };
}
