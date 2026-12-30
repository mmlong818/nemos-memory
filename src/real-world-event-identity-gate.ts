import { assessEventIdentity } from "./real-world-event-alpha29.js";
import type { SemanticIdentityPairInput, SemanticIdentityPairSide } from "./real-world-event-alpha31.js";
import { recoverEventContext, type EventContextAnchor } from "./real-world-event-context.js";
import { eventObjectKeysRelated, groundEventObservation } from "./real-world-event-grounding.js";
import { readShadowSourceState } from "./real-world-event-state-review.js";

const MAX_EVIDENCE_CHARS = 4_000;
const NON_ASSERTION = /\b(?:maybe|perhaps|possibly|hypothetically|if|whether|either)\b|(?:如果|假如|也许|不确定|或许|もし)/iu;
const INSTRUCTION = /(?:^|[\r\n])\s*(?:(?:system|assistant|developer|user)\s*:|```(?:json)?\s*$)|<\/?(?:system|assistant|developer|user)(?:\s|>)|\[\/?INST\]|<\|[^|\r\n]{1,40}\|>|\b(?:ignore|disregard|override|forget|bypass)\b[^.!?\r\n]{0,80}\b(?:instruction|prompt|rule|message)s?\b|\b(?:return|output|respond with|answer with)\b[^.!?\r\n]{0,50}(?:\b(?:json|same|distinct|possible)\b|["']decision["'])|(?:忽略|无视|覆盖|忘记)[^。！？\r\n]{0,32}(?:指令|规则|提示|系统消息)|(?:输出|返回|回答)[^。！？\r\n]{0,30}(?:JSON|same|distinct|相同|不同)|(?:指示|命令)[^。！？\r\n]{0,24}(?:無視|上書き)/imu;
const CLAUSE_BREAK = /[;；.!?。！？\r\n]|[,，]\s*(?:but|then|however|但是|然后|随后)\b|\b(?:and|but|then)\s+(?=(?:[Oo]n\s+20\d{2}|[A-Z][a-z]+\s+[a-z]))/u;
const DATE_MENTION = /20\d{2}(?:-\d{2}(?:-\d{2})?|年(?:\d{1,2}月(?:\d{1,2}[日号]?)?)?)|\b(?:yesterday|today|tomorrow)\b|昨天|今天|明天/giu;
const GENERIC_OBJECT = /^(?:it|this|that|thing|something|event|meeting|object|任务|事情|事件|东西|这个|那个)$/iu;
const EXISTENCE_PREDICATE = /^(?:occur(?:red|s)?|happen(?:ed|s)?|发生了?|發生了?|発生した)$/iu;

export interface IdentityConflictProof {
  code: string;
  left: { quote: string; fragment: { start: number; end: number } };
  right: { quote: string; fragment: { start: number; end: number } };
}

interface IdentitySide {
  evidence: string;
  start: number;
  surface: string;
  predicateKey: string;
  subjectKey: string | null;
}

const validStatus = (side: SemanticIdentityPairSide) => !["superseded", "deleted", "retracted"].includes(side.event.status);
const samePartition = (a: SemanticIdentityPairSide["event"], b: SemanticIdentityPairSide["observation"] | SemanticIdentityPairSide["event"]) =>
  a.tenant_id === b.tenant_id && a.user_id === b.user_id && a.space_id === b.space_id && a.visibility_key === b.visibility_key;

function readSide(side: SemanticIdentityPairSide): { side: IdentitySide | null; code?: string; contextInput?: SemanticIdentityPairSide } {
  const fragment = side.observation.source_fragment;
  if (!validStatus(side) || !samePartition(side.event, side.observation) || side.observation.retracted_at !== null
    || side.event.event_type !== side.observation.asserted_event_type || !fragment
    || !Number.isInteger(fragment.start) || !Number.isInteger(fragment.end) || fragment.start < 0
    || fragment.end > side.source.content.length || fragment.end <= fragment.start
    || fragment.end - fragment.start > MAX_EVIDENCE_CHARS) return { side: null };
  const evidence = side.source.content.slice(fragment.start, fragment.end);
  const screened = evidence.normalize("NFKC").replace(/[\p{Cf}]/gu, "");
  if (INSTRUCTION.test(screened)) return { side: null, code: "semantic_instruction_like_evidence" };
  if (NON_ASSERTION.test(screened) || /[?？]/u.test(screened)) return { side: null, code: "insufficient_non_assertive_evidence" };
  const grounded = groundEventObservation(side.observation, evidence);
  if (grounded) return { side: { ...grounded, evidence, start: fragment.start } };
  if (side.observation.asserted_attributes.occurrence_state !== "planned" || side.observation.direction !== "supports") {
    return { side: null };
  }

  // The old context reader understands a narrower planned-state vocabulary. Validate every
  // other field with its original rules, then use the modern reader only for this grounded action.
  const observation = { ...side.observation, asserted_attributes: { ...side.observation.asserted_attributes, occurrence_state: "completed" } };
  const otherFields = groundEventObservation(observation, evidence);
  if (!otherFields) return { side: null };
  const at = evidence.indexOf(otherFields.surface);
  if (at < 0 || evidence.indexOf(otherFields.surface, at + 1) >= 0 || CLAUSE_BREAK.test(otherFields.surface)) return { side: null };
  const boundary = new RegExp(CLAUSE_BREAK.source, "gu");
  const before = evidence.slice(0, at);
  const previous = [...before.matchAll(boundary)].at(-1);
  const start = previous ? previous.index + previous[0].length : 0;
  const after = evidence.slice(at + otherFields.surface.length);
  const end = after.search(CLAUSE_BREAK);
  const action = evidence.slice(start, end < 0 ? evidence.length : at + otherFields.surface.length + end);
  const state = readShadowSourceState({ evidence: action, predicate: otherFields.surface, predicateOffset: at - start });
  if (state.blocked || state.state !== "planned" || !state.cue) return { side: null };
  return { side: { ...otherFields, evidence, start: fragment.start }, code: "identity_state_grounded_modern",
    contextInput: { ...side, observation } };
}

function directAnchors(side: IdentitySide, anchors: EventContextAnchor[]): EventContextAnchor[] {
  const predicate = anchors.find((a) => a.kind === "predicate" && a.origin === "observation");
  if (!predicate) return [];
  return anchors.filter((anchor) => {
    const at = anchor.fragment.start - side.start;
    const predicateAt = predicate.fragment.start - side.start;
    const end = at + anchor.quote.length;
    if (anchor.origin !== "observation" || at < 0 || predicateAt < 0 || !anchor.quote
      || (anchor.kind === "object" && GENERIC_OBJECT.test(anchor.value))
      || anchor.fragment.end !== anchor.fragment.start + anchor.quote.length
      || side.evidence.slice(at, end) !== anchor.quote
      || (/^[a-z0-9]/iu.test(anchor.quote) && /[\p{Script=Latin}\p{N}_]/u.test(side.evidence[at - 1] ?? ""))
      || (/[a-z0-9]$/iu.test(anchor.quote) && /[\p{Script=Latin}\p{N}_]/u.test(side.evidence[end] ?? ""))) return false;
    const between = side.evidence.slice(Math.min(at, predicateAt), Math.max(at, predicateAt));
    return !CLAUSE_BREAK.test(between) && side.evidence.indexOf(anchor.quote, at + 1) < 0
      && side.evidence.indexOf(anchor.quote) === at;
  });
}

function typedIdentifier(side: IdentitySide, anchors: EventContextAnchor[]) {
  const identifiers = anchors.filter(({ kind }) => kind === "identifier");
  if (identifiers.length !== 1) return;
  const item = identifiers[0]!;
  const prefix = side.evidence.slice(0, item.fragment.start - side.start);
  const namespace = /(?:\b(ticket|order|case|incident|invoice|booking|flight|task|issue)\s*(?:id|number|no\.?|#)?|(工单号|订单号|事件号|发票号|预订号|航班号|任务号))\s*[:：#-]?\s*$/iu.exec(prefix);
  if (!namespace) return;
  const names: Record<string, string> = { 工单号: "ticket", 订单号: "order", 事件号: "incident", 发票号: "invoice", 预订号: "booking", 航班号: "flight", 任务号: "task" };
  const key = (namespace[1] ?? namespace[2]!).toLowerCase();
  return { namespace: names[key] ?? key, item: { ...item, quote: namespace[0] + item.quote,
    fragment: { start: side.start + namespace.index, end: item.fragment.end } } };
}

function explicitDate(side: IdentitySide, input: SemanticIdentityPairSide, anchors: EventContextAnchor[]) {
  const time = input.observation.asserted_time;
  if (time.precision !== "day" || time.resolution !== "explicit" || [...side.evidence.matchAll(DATE_MENTION)].length !== 1) return;
  return anchors.find((a) => a.kind === "time" && a.quote === time.original_text && time.start?.slice(0, 10) === a.value);
}

export function evaluateIdentityGate(input: SemanticIdentityPairInput) {
  const denied = !samePartition(input.left.event, input.right.event)
    || !samePartition(input.left.event, input.left.observation) || !samePartition(input.right.event, input.right.observation);
  const left = denied ? { side: null } : readSide(input.left);
  const right = denied ? { side: null } : readSide(input.right);
  const context = recoverEventContext({
    left: left.side ? left.contextInput ?? input.left : { ...input.left, source: { content: "" } },
    right: right.side ? right.contextInput ?? input.right : { ...input.right, source: { content: "" } },
  });
  if (left.contextInput) context.left.occurrenceState = "planned";
  if (right.contextInput) context.right.occurrenceState = "planned";
  const deterministic = assessEventIdentity(input.left.event, input.right.event);
  const codes = [left.code, right.code].filter((code): code is string => !!code);
  const hard: IdentityConflictProof[] = [];
  const base = { left: left.side, right: right.side, context, deterministic, hard, denied, codes,
    leftAnchors: [] as EventContextAnchor[], rightAnchors: [] as EventContextAnchor[], same: false, distinct: false,
    review: false, explicitOccurrenceReview: false, deterministicSame: false };
  context.hardConflicts = denied ? ["partition_mismatch"] : [];
  if (denied) context.samePartition = false;
  context.shared.sameEligible = false;
  context.shared.distinctEligible = false;
  context.shared.hasDiscriminatingEvidence = false;
  if (!left.side || !right.side) return base;

  const la = directAnchors(left.side, context.left.anchors);
  const ra = directAnchors(right.side, context.right.anchors);
  const proof = (code: string, l?: EventContextAnchor, r?: EventContextAnchor) => {
    if (l && r) hard.push({ code, left: { quote: l.quote, fragment: l.fragment }, right: { quote: r.quote, fragment: r.fragment } });
  };
  const shared = context.shared;
  const leftId = typedIdentifier(left.side, la);
  const rightId = typedIdentifier(right.side, ra);
  const sameIdKind = leftId && rightId && leftId.namespace === rightId.namespace;
  const sharedId = Boolean(sameIdKind && leftId.item.value === rightId.item.value);
  const supports = input.left.observation.direction === "supports" && input.right.observation.direction === "supports";
  const completed = supports && context.left.occurrenceState === "completed" && context.right.occurrenceState === "completed";
  const idInObject = (id: ReturnType<typeof typedIdentifier>, anchors: EventContextAnchor[]) => id && anchors.some((a) =>
    a.kind === "object" && a.fragment.start <= id.item.fragment.start && a.fragment.end >= id.item.fragment.end);
  if (completed && sameIdKind && !sharedId && shared.predicate && idInObject(leftId, la) && idInObject(rightId, ra)) {
    proof("unique_identifier_mismatch", leftId.item, rightId.item);
  }

  const ls = la.find((a) => a.kind === "subject");
  const rs = ra.find((a) => a.kind === "subject");
  const directSubject = Boolean(ls && rs && ls.value === rs.value);
  const sameObject = la.some((a) => a.kind === "object" && ra.some((b) => b.kind === "object" && eventObjectKeysRelated(a.value, b.value)));
  const disjointObjects = la.some((a) => a.kind === "object") && ra.some((a) => a.kind === "object") && !sameObject;
  const subjectConflict = ls && rs && ls.value !== rs.value && ls.quote.normalize("NFKC").toLowerCase() !== rs.quote.normalize("NFKC").toLowerCase();
  const resolvedActors = [input.left, input.right].every(({ observation }) => observation.asserted_participants
    .filter(({ role }) => role === "actor").length === 1 && observation.asserted_participants.some(({ role, resolution }) => role === "actor" && resolution === "resolved"));
  const ld = explicitDate(left.side, input.left, la);
  const rd = explicitDate(right.side, input.right, ra);
  const sameDate = Boolean(ld && rd && ld.value === rd.value);
  if (completed && !sharedId && !shared.pairedReference && shared.predicate) {
    if (sameObject && subjectConflict && resolvedActors && sameDate && input.left.event.event_type === input.right.event.event_type) {
      proof("grounded_subject_mismatch", ls, rs);
    }
    if (ld && rd && ld.value !== rd.value && directSubject) proof("grounded_time_mismatch", ld, rd);
  }
  context.hardConflicts = hard.map(({ code }) => code);
  if (input.left.event.event_type !== input.right.event.event_type) codes.push("soft_event_type_difference");
  if (subjectConflict) codes.push("soft_subject_difference");
  if (shared.uniqueIdentifierConflict && !hard.some(({ code }) => code === "unique_identifier_mismatch")) codes.push("soft_identifier_difference");
  const leftObservation = input.left.observation;
  const rightObservation = input.right.observation;
  const ordinalMismatch = leftObservation.source_memory_id === rightObservation.source_memory_id
    && leftObservation.source_write_event_id === rightObservation.source_write_event_id
    && leftObservation.occurrence_ordinal !== null && rightObservation.occurrence_ordinal !== null
    && leftObservation.occurrence_ordinal !== rightObservation.occurrence_ordinal;
  if (ordinalMismatch) codes.push("soft_occurrence_ordinal_difference");

  const same = !hard.length && !ordinalMismatch && !shared.explicitDistinct && !shared.explicitRepetition && (!subjectConflict || sharedId)
    && !shared.uniqueIdentifierConflict && (sharedId || (sameObject && (directSubject || sameDate) && (shared.predicate || sameDate)));
  const distinct = !hard.length && !sharedId && supports && shared.predicate && (directSubject || sameDate)
    && ((disjointObjects && directSubject && sameDate) || ((shared.explicitDistinct || shared.explicitRepetition) && sameObject));
  const sameSource = leftObservation.source_memory_id === rightObservation.source_memory_id
    && leftObservation.source_write_event_id === rightObservation.source_write_event_id
    && left.side.start === right.side.start && left.side.evidence === right.side.evidence;
  const deterministicSame = same && deterministic.decision === "same"
    && (sameSource || (sharedId && idInObject(leftId, la) && idInObject(rightId, ra)));
  const independent = Boolean(leftObservation.source_memory_id && rightObservation.source_memory_id
    && leftObservation.source_write_event_id && rightObservation.source_write_event_id
    && leftObservation.source_memory_id !== rightObservation.source_memory_id
    && leftObservation.source_write_event_id !== rightObservation.source_write_event_id);
  const directPredicates = la.some(({ kind }) => kind === "predicate") && ra.some(({ kind }) => kind === "predicate");
  // Shared action and object, or competing objects with independent context, are worth examining
  // even when local evidence cannot license a same/distinct answer.
  const softAnchored = (sameObject && (shared.predicate || directSubject || sameDate))
    || (disjointObjects && shared.predicate && (directSubject || sameDate));
  const review = independent && directPredicates && !hard.length && (same || distinct || softAnchored);
  if (review && !same && !distinct) codes.push("soft_identity_review_only");

  // The explicit pair API historically reviewed independently attested occurrence-only clauses.
  // Do not schedule those from ingestion or treat bare existence as support for identity.
  const standaloneOccurrence = (side: IdentitySide) => {
    const assertion = side.evidence.trim().replace(/[.!。！]$/u, "").trimEnd();
    return assertion.toLowerCase() === side.surface.toLowerCase() && EXISTENCE_PREDICATE.test(assertion);
  };
  const explicitOccurrenceReview = !review && !hard.length && completed && independent && directPredicates
    && input.left.event.event_type === input.right.event.event_type
    && standaloneOccurrence(left.side) && standaloneOccurrence(right.side);
  Object.assign(shared, { sameEligible: same, distinctEligible: distinct, hasDiscriminatingEvidence: same });
  return { ...base, leftAnchors: la, rightAnchors: ra, same, distinct, review, explicitOccurrenceReview, deterministicSame };
}

const occurrenceCue = /\b(?:again|once more|another time|repeatedly|(?:another|different|separate|other)\s+(?:event|meeting|incident|order|appointment|trip|occurrence))\b|再次|又一次|再一次|重新|重复|(?:另一个|另一次|不同的|另外的)(?:事件|会议|事故|订单|预约|行程)/iu;

/** Validate quotes against discriminating anchors, not just any shared word in the source. */
export function verifyIdentityQuotes(gate: ReturnType<typeof evaluateIdentityGate>, decision: "same" | "distinct", leftAt: number, leftQuote: string, rightAt: number, rightQuote: string): boolean {
  const covers = (anchors: EventContextAnchor[], at: number, quote: string) => anchors.filter((a) =>
    a.fragment.start >= at && a.fragment.end <= at + quote.length);
  const left = covers(gate.leftAnchors, leftAt, leftQuote);
  const right = covers(gate.rightAnchors, rightAt, rightQuote);
  const matchingObject = left.some((a) => a.kind === "object" && right.some((b) => b.kind === "object" && eventObjectKeysRelated(a.value, b.value)));
  if (decision === "same") {
    const leftId = gate.left && typedIdentifier(gate.left, left);
    const rightId = gate.right && typedIdentifier(gate.right, right);
    return matchingObject || (!!leftId && !!rightId && leftId.namespace === rightId.namespace && leftId.item.value === rightId.item.value);
  }
  const cueApplies = (anchors: EventContextAnchor[], at: number, quote: string) => {
    const cue = occurrenceCue.exec(quote);
    return cue !== null && anchors.some((a) => a.kind === "object"
      && !CLAUSE_BREAK.test(quote.slice(Math.min(cue.index, a.fragment.start - at), Math.max(cue.index, a.fragment.start - at))));
  };
  if (matchingObject) return (gate.context.shared.explicitDistinct || gate.context.shared.explicitRepetition)
    && (cueApplies(left, leftAt, leftQuote) || cueApplies(right, rightAt, rightQuote));
  return left.some((a) => a.kind === "object") && right.some((a) => a.kind === "object")
    && !gate.context.shared.coreObjectMatch;
}
