import type { EventObservation, RealWorldEvent } from "./types.js";
import { groundEventObservation } from "./real-world-event-grounding.js";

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
  kind: "subject" | "time" | "predicate" | "object";
  value: string;
  quote: string;
  sourceMemoryId: string;
  fragment: { start: number; end: number };
  origin: "observation" | "same_source_context";
}

export interface RecoveredEventSideContext {
  trusted: boolean;
  subjectKey: string | null;
  predicateKey: string | null;
  timeKey: string | null;
  objectKeys: string[];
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
  if (!fragment) return { trusted: false, subjectKey: null, predicateKey: null, timeKey: null, objectKeys: [], anchors: [] };
  if (
    side.event.tenant_id !== side.observation.tenant_id
    || side.event.user_id !== side.observation.user_id
    || side.event.space_id !== side.observation.space_id
    || side.event.visibility_key !== side.observation.visibility_key
    || side.observation.asserted_event_type !== side.event.event_type
  ) return { trusted: false, subjectKey: null, predicateKey: null, timeKey: null, objectKeys: [], anchors: [] };
  const grounded = groundEventObservation(side.observation, fragment.text);
  if (!grounded) return { trusted: false, subjectKey: null, predicateKey: null, timeKey: null, objectKeys: [], anchors: [] };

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
    ? [...new Set(objectsValue.filter((value): value is string => typeof value === "string" && fragment.text.includes(value)).map(normalized))]
    : [];
  for (const value of objectKeys) {
    const original = (objectsValue as string[]).find((item) => normalized(item) === value)!;
    anchors.push(anchor(side, "object", value, original, fragment.start + fragment.text.indexOf(original), "observation"));
  }
  return { trusted: true, subjectKey, predicateKey: grounded.predicateKey, timeKey, objectKeys, anchors };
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
  const left = sideContext(pair.left);
  const right = sideContext(pair.right);
  const subject = Boolean(left.subjectKey && right.subjectKey && left.subjectKey === right.subjectKey);
  const predicate = Boolean(left.predicateKey && left.predicateKey === right.predicateKey);
  const time = Boolean(left.timeKey && right.timeKey && left.timeKey === right.timeKey);
  const objects = left.objectKeys.filter((value) => right.objectKeys.includes(value));
  const evidenceCount = Number(subject) + Number(predicate) + Number(time) + Number(objects.length > 0);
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
      hasDiscriminatingEvidence: subject || time || objects.length > 0,
    },
    hardConflicts,
  };
}
