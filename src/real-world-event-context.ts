import type { EventObservation, RealWorldEvent } from "./types.js";
import {
  canonicalEventObjectKey,
  eventObjectKeysRelated,
  extractEventUniqueIdentifiers,
  groundEventObservation,
} from "./real-world-event-grounding.js";

const MAX_CONTEXT_CHARS = 240;

export interface EventContextPairSide {
  event: RealWorldEvent;
  observation: EventObservation;
  source: { content: string; sensitive?: boolean };
}

export interface EventContextPair {
  left: EventContextPairSide;
  right: EventContextPairSide;
}

export interface EventContextAnchor {
  kind: "subject" | "time" | "predicate" | "object" | "identifier" | "reference";
  value: string;
  quote: string;
  sourceMemoryId: string;
  fragment: { start: number; end: number };
  origin: "observation" | "same_source_context" | "paired_source_reference";
}

export interface RecoveredEventSideContext {
  trusted: boolean;
  subjectKey: string | null;
  predicateKey: string | null;
  timeKey: string | null;
  objectKeys: string[];
  uniqueIdentifiers: string[];
  occurrenceState: string | null;
  anchors: EventContextAnchor[];
}

export interface RecoveredEventContext {
  samePartition: boolean;
  left: RecoveredEventSideContext;
  right: RecoveredEventSideContext;
  shared: {
    subject: boolean;
    predicate: boolean;
    time: boolean;
    objects: string[];
    evidenceCount: number;
    hasDiscriminatingEvidence: boolean;
    coreObjectMatch: boolean;
    coreObjectConflict: boolean;
    uniqueIdentifierMatch: boolean;
    uniqueIdentifierConflict: boolean;
    polarityDifference: boolean;
    exactRepetition: boolean;
    explicitRepetition: boolean;
    explicitDistinct: boolean;
    pairedReference: boolean;
    sameEligible: boolean;
    distinctEligible: boolean;
  };
  hardConflicts: string[];
}

function samePartition(left: RealWorldEvent, right: RealWorldEvent): boolean {
  return left.tenant_id === right.tenant_id
    && left.user_id === right.user_id
    && left.space_id === right.space_id
    && left.visibility_key === right.visibility_key;
}

function normalized(value: string): string {
  return value.normalize("NFKC").toLocaleLowerCase().trim().replace(/\s+/g, " ");
}

function emptySideContext(): RecoveredEventSideContext {
  return {
    trusted: false,
    subjectKey: null,
    predicateKey: null,
    timeKey: null,
    objectKeys: [],
    uniqueIdentifiers: [],
    occurrenceState: null,
    anchors: [],
  };
}

function sourceFragment(side: EventContextPairSide): { text: string; start: number; end: number } | null {
  const fragment = side.observation.source_fragment;
  if (
    fragment === null
    || !Number.isInteger(fragment.start)
    || !Number.isInteger(fragment.end)
    || fragment.start < 0
    || fragment.end <= fragment.start
    || fragment.end > side.source.content.length
  ) return null;
  return {
    text: side.source.content.slice(fragment.start, fragment.end),
    start: fragment.start,
    end: fragment.end,
  };
}

function anchor(
  side: EventContextPairSide,
  kind: EventContextAnchor["kind"],
  value: string,
  quote: string,
  start: number,
  origin: EventContextAnchor["origin"],
): EventContextAnchor {
  return {
    kind,
    value,
    quote,
    sourceMemoryId: side.observation.source_memory_id,
    fragment: { start, end: start + quote.length },
    origin,
  };
}

function directDate(text: string): { key: string; quote: string; index: number } | null {
  const iso = text.match(/\b(20\d{2})-(0[1-9]|1[0-2])-([0-2]\d|3[01])\b/);
  if (iso?.index !== undefined && validCivilDate(iso[0])) {
    return { key: iso[0], quote: iso[0], index: iso.index };
  }
  const zh = text.match(/(20\d{2})年(1[0-2]|0?[1-9])月(3[01]|[12]\d|0?[1-9])日?/);
  if (!zh || zh.index === undefined) return null;
  const key = `${zh[1]}-${String(Number(zh[2])).padStart(2, "0")}-${String(Number(zh[3])).padStart(2, "0")}`;
  if (!validCivilDate(key)) return null;
  return {
    key,
    quote: zh[0],
    index: zh.index,
  };
}

function validCivilDate(value: string): boolean {
  const [year, month, day] = value.split("-").map(Number);
  const parsed = new Date(Date.UTC(year!, month! - 1, day!));
  return parsed.getUTCFullYear() === year
    && parsed.getUTCMonth() === month! - 1
    && parsed.getUTCDate() === day;
}

function previousContext(side: EventContextPairSide, start: number): { text: string; start: number } | null {
  const prefixStart = Math.max(0, start - MAX_CONTEXT_CHARS);
  const prefix = side.source.content.slice(prefixStart, start);
  if (!prefix || /\n\s*\n/.test(prefix)) return null;
  const trimmed = prefix.replace(/\s+$/, "");
  const boundary = Math.max(
    trimmed.lastIndexOf("."), trimmed.lastIndexOf("。"), trimmed.lastIndexOf("!"),
    trimmed.lastIndexOf("！"), trimmed.lastIndexOf("?"), trimmed.lastIndexOf("？"),
    trimmed.lastIndexOf(";"), trimmed.lastIndexOf("；"),
  );
  const prior = trimmed.slice(0, boundary >= 0 ? boundary : trimmed.length);
  const priorBoundary = Math.max(
    prior.lastIndexOf("."), prior.lastIndexOf("。"), prior.lastIndexOf("!"),
    prior.lastIndexOf("！"), prior.lastIndexOf("?"), prior.lastIndexOf("？"),
    prior.lastIndexOf(";"), prior.lastIndexOf("；"), prior.lastIndexOf("\n"),
  );
  const text = prior.slice(priorBoundary + 1).trim();
  if (!text) return null;
  const localAt = prefix.lastIndexOf(text);
  return { text, start: prefixStart + localAt };
}

function continuation(text: string): boolean {
  const value = text.trim();
  return /^(?:then|afterwards|subsequently|later(?: that day)?)\b/i.test(value)
    || /^(?:随后|然后|接着|之后|同日)/.test(value);
}

function firstPerson(text: string): { quote: string; index: number } | null {
  const match = text.match(/\b(?:I|we)\b|我(?:们)?/i);
  return match?.index === undefined ? null : { quote: match[0], index: match.index };
}

function sideContext(side: EventContextPairSide): RecoveredEventSideContext {
  const fragment = sourceFragment(side);
  if (!fragment) return emptySideContext();
  if (
    side.event.tenant_id !== side.observation.tenant_id
    || side.event.user_id !== side.observation.user_id
    || side.event.space_id !== side.observation.space_id
    || side.event.visibility_key !== side.observation.visibility_key
    || side.observation.asserted_event_type !== side.event.event_type
  ) return emptySideContext();
  const grounded = groundEventObservation(side.observation, fragment.text);
  if (!grounded) return emptySideContext();

  const anchors: EventContextAnchor[] = [];
  let subjectKey = grounded.subjectKey;
  const subject = side.observation.asserted_attributes.subject;
  if (subjectKey && typeof subject === "string" && subject && fragment.text.includes(subject)) {
    anchors.push(anchor(side, "subject", subjectKey, subject, fragment.start + fragment.text.indexOf(subject), "observation"));
  }
  const date = directDate(fragment.text);
  let timeKey = date?.key ?? null;
  if (date) anchors.push(anchor(side, "time", date.key, date.quote, fragment.start + date.index, "observation"));

  if ((!subjectKey || !timeKey) && continuation(fragment.text)) {
    const prior = previousContext(side, fragment.start);
    if (prior) {
      if (!subjectKey) {
        const person = firstPerson(prior.text);
        if (person) {
          subjectKey = `user:${side.event.user_id}`;
          anchors.push(anchor(side, "subject", subjectKey, person.quote, prior.start + person.index, "same_source_context"));
        }
      }
      if (!timeKey) {
        const priorDate = directDate(prior.text);
        if (priorDate) {
          timeKey = priorDate.key;
          anchors.push(anchor(side, "time", timeKey, priorDate.quote, prior.start + priorDate.index, "same_source_context"));
        }
      }
    }
  }

  const surfaceAt = fragment.text.toLocaleLowerCase().indexOf(grounded.surface.toLocaleLowerCase());
  anchors.push(anchor(
    side, "predicate", grounded.predicateKey, grounded.surface,
    fragment.start + surfaceAt, "observation",
  ));
  const objectsValue = side.observation.asserted_attributes.objects;
  const objectKeys = Array.isArray(objectsValue)
    ? [...new Set(objectsValue
      .filter((value): value is string => typeof value === "string" && fragment.text.includes(value))
      .map(canonicalEventObjectKey)
      .filter((value): value is string => value !== null))]
    : [];
  for (const value of objectKeys) {
    const original = (objectsValue as string[]).find((item) => canonicalEventObjectKey(item) === value)!;
    anchors.push(anchor(side, "object", value, original, fragment.start + fragment.text.indexOf(original), "observation"));
  }
  const identifiers = extractEventUniqueIdentifiers(fragment.text);
  for (const identifier of identifiers) {
    anchors.push(anchor(
      side, "identifier", identifier.key, identifier.quote,
      fragment.start + identifier.index, "observation",
    ));
  }
  const state = side.observation.asserted_attributes.occurrence_state;
  return {
    trusted: true,
    subjectKey,
    predicateKey: grounded.predicateKey,
    timeKey,
    objectKeys,
    uniqueIdentifiers: identifiers.map((value) => value.key),
    occurrenceState: typeof state === "string" ? state : null,
    anchors,
  };
}

function explicitReference(text: string): { quote: string; index: number; subject: boolean; time: boolean } | null {
  const event = text.match(/\b(?:same|that|this|previous|prior)\s+(?:event|meeting|incident|order|appointment|trip|occurrence)\b|(?:同一|这次|那次|上述|前述)(?:事件|会议|事故|订单|预约|行程)/iu);
  if (event?.index !== undefined) return { quote: event[0], index: event.index, subject: true, time: true };
  const subject = text.match(/\b(?:same|that|this)\s+(?:person|user|customer|patient|speaker)\b|(?:同一个|这个|那个|上述)(?:人|用户|客户|患者|说话者)/iu);
  if (subject?.index !== undefined) return { quote: subject[0], index: subject.index, subject: true, time: false };
  const time = text.match(/\b(?:same|that)\s+(?:day|date|time)\b|(?:同一天|同日|当天|那天|这个时间|同一时间)/iu);
  return time?.index === undefined ? null : { quote: time[0], index: time.index, subject: false, time: true };
}

function hasAmbiguousReference(text: string): boolean {
  return /\b(?:maybe|perhaps|possibly|either|one of|he or she|they or someone)\b|(?:可能|也许|或许|其中一个|某一个|不确定|他或她)/iu.test(text);
}

function hasExplicitRepetition(text: string): boolean {
  return /\b(?:again|once more|another time|repeatedly)\b|(?:再次|又一次|再一次|重新|重复)/iu.test(text);
}

function hasExplicitDistinct(text: string): boolean {
  return /\b(?:another|different|separate|other)\s+(?:event|meeting|incident|order|appointment|trip|occurrence)\b|(?:另一个|另一次|不同的|另外的)(?:事件|会议|事故|订单|预约|行程)/iu.test(text);
}

function recoverFromPairedReference(
  side: EventContextPairSide,
  current: RecoveredEventSideContext,
  antecedentSide: EventContextPairSide,
  antecedent: RecoveredEventSideContext,
): RecoveredEventSideContext {
  if (!current.trusted || !antecedent.trusted) return current;
  if (side.observation.source_memory_id === antecedentSide.observation.source_memory_id) return current;
  if (side.observation.direction === "retracts" || antecedentSide.observation.direction === "retracts") return current;
  const fragment = sourceFragment(side);
  if (!fragment || hasAmbiguousReference(fragment.text) || hasExplicitRepetition(fragment.text) || hasExplicitDistinct(fragment.text)) {
    return current;
  }
  const reference = explicitReference(fragment.text);
  if (!reference) return current;
  if (side.observation.direction === "updates" && !(reference.subject && reference.time)) return current;
  const next: RecoveredEventSideContext = { ...current, anchors: [...current.anchors] };
  if (!next.subjectKey && reference.subject && antecedent.subjectKey) {
    next.subjectKey = antecedent.subjectKey;
    next.anchors.push(anchor(
      side, "reference", antecedent.subjectKey, reference.quote,
      fragment.start + reference.index, "paired_source_reference",
    ));
  }
  if (!next.timeKey && reference.time && antecedent.timeKey) {
    next.timeKey = antecedent.timeKey;
    next.anchors.push(anchor(
      side, "reference", antecedent.timeKey, reference.quote,
      fragment.start + reference.index, "paired_source_reference",
    ));
  }
  return next;
}

function sameSourceDifferentOrdinal(pair: EventContextPair): boolean {
  const left = pair.left.observation;
  const right = pair.right.observation;
  return left.source_write_event_id === right.source_write_event_id
    && left.occurrence_ordinal !== null
    && right.occurrence_ordinal !== null
    && left.occurrence_ordinal !== right.occurrence_ordinal;
}

/** Recovers only auditable, same-partition context from each side's own source text. */
export function recoverEventContext(pair: EventContextPair): RecoveredEventContext {
  const partition = samePartition(pair.left.event, pair.right.event);
  const initialLeft = sideContext(pair.left);
  const initialRight = sideContext(pair.right);
  const left = partition
    ? recoverFromPairedReference(pair.left, initialLeft, pair.right, initialRight)
    : initialLeft;
  const right = partition
    ? recoverFromPairedReference(pair.right, initialRight, pair.left, initialLeft)
    : initialRight;
  const subject = Boolean(left.subjectKey && right.subjectKey && left.subjectKey === right.subjectKey);
  const predicate = Boolean(left.predicateKey && left.predicateKey === right.predicateKey);
  const time = Boolean(left.timeKey && right.timeKey && left.timeKey === right.timeKey);
  const objects = left.objectKeys.filter((value) => right.objectKeys.some((other) => eventObjectKeysRelated(value, other)));
  const coreObjectMatch = objects.length > 0;
  const coreObjectConflict = left.objectKeys.length > 0 && right.objectKeys.length > 0 && !coreObjectMatch;
  const uniqueIdentifiers = left.uniqueIdentifiers.filter((value) => right.uniqueIdentifiers.includes(value));
  const uniqueIdentifierMatch = uniqueIdentifiers.length > 0;
  const uniqueIdentifierConflict = left.uniqueIdentifiers.length > 0
    && right.uniqueIdentifiers.length > 0
    && !uniqueIdentifierMatch;
  const leftFragment = sourceFragment(pair.left)?.text ?? "";
  const rightFragment = sourceFragment(pair.right)?.text ?? "";
  const exactRepetition = pair.left.observation.source_memory_id !== pair.right.observation.source_memory_id
    && normalized(leftFragment) === normalized(rightFragment);
  const explicitRepetition = hasExplicitRepetition(leftFragment) || hasExplicitRepetition(rightFragment);
  const explicitDistinct = hasExplicitDistinct(leftFragment) || hasExplicitDistinct(rightFragment);
  const polarityDifference = (left.occurrenceState === "negated") !== (right.occurrenceState === "negated");
  const pairedReference = [...left.anchors, ...right.anchors]
    .some((value) => value.origin === "paired_source_reference");
  const evidenceCount = Number(subject) + Number(predicate) + Number(time) + Number(objects.length > 0);
  const anchoredCoreObject = coreObjectMatch && (
    (subject && time)
    || (subject && predicate)
    || (time && predicate)
  );
  const repeatedClaim = exactRepetition && predicate && (subject || time || coreObjectMatch);
  const sameEligible = !explicitRepetition
    && !explicitDistinct
    && (uniqueIdentifierMatch || anchoredCoreObject || repeatedClaim || (pairedReference && predicate && subject && time));
  const distinctEligible = uniqueIdentifierConflict
    || ((explicitRepetition || explicitDistinct) && (predicate || coreObjectMatch || uniqueIdentifierMatch))
    || (coreObjectConflict && subject && time && predicate)
    || (!predicate && coreObjectMatch && subject && time);
  const hardConflicts: string[] = [];
  if (!partition) hardConflicts.push("partition_mismatch");
  else if (pair.left.event.event_type !== pair.right.event.event_type) hardConflicts.push("event_type_mismatch");
  if (partition && sameSourceDifferentOrdinal(pair)) hardConflicts.push("different_occurrence_ordinal");
  if (partition && left.subjectKey && right.subjectKey && left.subjectKey !== right.subjectKey) {
    hardConflicts.push("grounded_subject_mismatch");
  }
  if (partition && left.timeKey && right.timeKey && left.timeKey !== right.timeKey) {
    hardConflicts.push("grounded_time_mismatch");
  }
  if (partition && uniqueIdentifierConflict) hardConflicts.push("unique_identifier_mismatch");
  return {
    samePartition: partition,
    left,
    right,
    shared: {
      subject,
      predicate,
      time,
      objects,
      evidenceCount,
      hasDiscriminatingEvidence: sameEligible,
      coreObjectMatch,
      coreObjectConflict,
      uniqueIdentifierMatch,
      uniqueIdentifierConflict,
      polarityDifference,
      exactRepetition,
      explicitRepetition,
      explicitDistinct,
      pairedReference,
      sameEligible,
      distinctEligible,
    },
    hardConflicts,
  };
}
