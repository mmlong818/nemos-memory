import type { EventObservation } from "./types.js";

export type GroundedSubjectResolution = "explicit" | "implicit" | "unknown";

export const GROUNDING_ALIAS_KEYS = {
  predicateSurface: "$grounding:predicate_surface",
  predicateKey: "$grounding:predicate_key",
  subjectResolution: "$grounding:subject_resolution",
  subjectKey: "$grounding:subject_key",
} as const;

const PREDICATE_ALIASES: Record<string, string> = {
  attended: "attend",
  attending: "attend",
  bought: "buy",
  buying: "buy",
  built: "build",
  building: "build",
  called: "call",
  calling: "call",
  completed: "complete",
  completing: "complete",
  contacted: "contact",
  deployed: "deploy",
  deploying: "deploy",
  emailed: "email",
  finished: "finish",
  fixed: "fix",
  fixing: "fix",
  flew: "fly",
  gave: "give",
  joined: "join",
  launched: "launch",
  launching: "launch",
  left: "leave",
  lost: "lose",
  made: "make",
  messaged: "message",
  met: "meet",
  ordered: "order",
  occurred: "occur",
  paid: "pay",
  purchased: "buy",
  ran: "run",
  repaired: "repair",
  repairing: "repair",
  sent: "send",
  signed: "sign",
  submitted: "submit",
  took: "take",
  traveled: "travel",
  travelled: "travel",
  visited: "visit",
  visiting: "visit",
  went: "go",
  won: "win",
  wrote: "write",
  下单: "order",
  买: "buy",
  买了: "buy",
  付款: "pay",
  体检: "medical_encounter",
  修复: "repair",
  写: "write",
  出发: "depart",
  到访: "visit",
  参加: "attend",
  完成: "complete",
  就诊: "medical_encounter",
  开会: "meeting",
  拜访: "visit",
  提交: "submit",
  旅行: "travel",
  联系: "contact",
  部署: "deploy",
  购买: "buy",
  飞往: "fly",
};

function normalizedSurface(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim()
    .replace(/^(?:did not|didn't|will|planned to|plans to|plan to)\s+/i, "")
    .replace(/^(?:没有|并未|未|计划|打算|准备|将要)/, "")
    .replace(/[^\p{L}\p{N}_ -]+/gu, " ")
    .replace(/\s+/g, " ");
}

export function canonicalPredicateKey(surface: string): string | null {
  const normalized = normalizedSurface(surface);
  if (!normalized || normalized.length > 64) return null;
  const blocked = new Set([
    "is", "are", "was", "were", "be", "have", "has", "had", "say", "said", "think", "thought",
    "是", "有", "说", "觉得",
  ]);
  if (blocked.has(normalized)) return null;
  const aliased = PREDICATE_ALIASES[normalized];
  if (aliased) return aliased;
  if (/^[a-z][a-z -]+$/.test(normalized)) {
    if (normalized.endsWith("ies") && normalized.length > 4) return `${normalized.slice(0, -3)}y`;
    if (normalized.endsWith("es") && normalized.length > 4) return normalized.slice(0, -2);
    if (normalized.endsWith("s") && normalized.length > 3) return normalized.slice(0, -1);
  }
  return normalized.replace(/\s+/g, "_");
}

export function canonicalEventObjectKey(value: string): string | null {
  const normalized = value.normalize("NFKC").toLocaleLowerCase().trim()
    .replace(/^(?:the|a|an)\s+/i, "")
    .replace(/[^\p{L}\p{N}_#-]+/gu, " ")
    .replace(/\s+/g, " ");
  return normalized && normalized.length <= 160 ? normalized : null;
}

export function eventObjectKeysRelated(left: string, right: string): boolean {
  const a = canonicalEventObjectKey(left);
  const b = canonicalEventObjectKey(right);
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 3 && (
    longer.startsWith(`${shorter} `)
    || longer.endsWith(` ${shorter}`)
    || longer.includes(` ${shorter} `)
  );
}

/** Extracts only explicit identifier-like values that include a digit. */
export function extractEventUniqueIdentifiers(fragment: string): Array<{ key: string; quote: string; index: number }> {
  const patterns = [
    /\b(?:ticket|order|case|incident|invoice|booking|flight|task|issue)\s*(?:id|number|no\.?|#)?\s*[:#-]?\s*([A-Z0-9][A-Z0-9_-]{2,})\b/giu,
    /(?:订单号|工单号|事件号|发票号|预订号|航班号|任务号|编号)\s*[:：#-]?\s*([A-Z0-9][A-Z0-9_-]{2,})/giu,
    /#([A-Z0-9][A-Z0-9_-]{2,})\b/giu,
    /\b([0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\b/giu,
  ];
  const found = new Map<string, { key: string; quote: string; index: number }>();
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(fragment)) !== null) {
      const value = match[1]!;
      if (!/\d/.test(value)) continue;
      const key = value.normalize("NFKC").toLocaleUpperCase();
      if (!found.has(key)) {
        const relative = match[0].indexOf(value);
        found.set(key, { key, quote: value, index: match.index + Math.max(0, relative) });
      }
    }
  }
  return [...found.values()];
}

export function makeGroundingAliases(input: {
  predicateSurface: string;
  predicateKey: string;
  subjectResolution: GroundedSubjectResolution;
  subjectKey: string | null;
}): Record<string, string[]> {
  return {
    [GROUNDING_ALIAS_KEYS.predicateSurface]: [input.predicateSurface],
    [GROUNDING_ALIAS_KEYS.predicateKey]: [input.predicateKey],
    [GROUNDING_ALIAS_KEYS.subjectResolution]: [input.subjectResolution],
    ...(input.subjectKey ? { [GROUNDING_ALIAS_KEYS.subjectKey]: [input.subjectKey] } : {}),
  };
}

function aliasesFromObservation(observation: EventObservation): Record<string, string[]> {
  const value = observation.asserted_attributes.aliases;
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).filter(
    (entry): entry is [string, string[]] => Array.isArray(entry[1]) && entry[1].every((item) => typeof item === "string"),
  ));
}

function firstAlias(aliases: Record<string, string[]>, key: string): string | null {
  return aliases[key]?.[0]?.trim() || null;
}

function subjectRelationGrounded(fragment: string, subject: string, surface: string): boolean {
  const subjectAt = fragment.indexOf(subject);
  const predicateAt = fragment.toLocaleLowerCase().indexOf(surface.toLocaleLowerCase());
  if (subjectAt < 0 || predicateAt < 0) return false;
  if (subjectAt <= predicateAt) return true;
  const between = fragment.slice(predicateAt + surface.length, subjectAt);
  return /\bby\s*$/i.test(between) || /(?:由|被)\s*$/.test(between);
}

export function groundedOccurrenceState(fragment: string, surface: string): "completed" | "planned" | "cancelled" | "negated" {
  const predicateAt = fragment.toLocaleLowerCase().indexOf(surface.toLocaleLowerCase());
  const prefix = predicateAt >= 0 ? fragment.slice(Math.max(0, predicateAt - 32), predicateAt) : "";
  if (/\b(?:did not|didn't|never|not)\s*$/i.test(prefix) || /(?:没有|没|未|并未|从未)[^，,。.!?！？]{0,8}$/.test(prefix)) {
    return "negated";
  }
  if (/^(?:cancelled|canceled|called off)$/i.test(surface.trim()) || /^(?:取消|撤销|作废)$/.test(surface.trim())
    || /\b(?:cancelled|canceled|called off)\s*$/i.test(prefix) || /(?:取消|撤销|作废)[^，,。.!?！？]{0,8}$/.test(prefix)) {
    return "cancelled";
  }
  if (/\b(?:plan(?:ned)? to|intend(?:ed)? to|will|going to|scheduled to)\s*$/i.test(prefix)
    || /(?:计划|打算|准备|将要|预计)[^，,。.!?！？]{0,8}$/.test(prefix)) {
    return "planned";
  }
  return "completed";
}

function groundedQuantity(fragment: string): number {
  const en = fragment.match(/\b(\d{1,3})\s+times?\b/i);
  const zh = fragment.match(/([一二两三四五六七八九十]|\d{1,3})次/);
  const words: Record<string, number> = {
    一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
  };
  return en ? Number(en[1]) : zh ? (words[zh[1]!] ?? Number(zh[1])) : 1;
}

/**
 * Grounds persisted event semantics against the exact source fragment.
 * A null subjectKey represents a valid event with unknown subject; null return means untrusted evidence.
 */
export function groundEventObservation(
  observation: EventObservation,
  fragment: string,
): { subjectKey: string | null; predicateKey: string; surface: string } | null {
  if (!fragment || observation.retracted_at !== null) return null;
  const aliases = aliasesFromObservation(observation);
  const predicateValue = observation.asserted_attributes.predicate;
  if (typeof predicateValue !== "string" || !predicateValue.trim()) return null;
  const surface = firstAlias(aliases, GROUNDING_ALIAS_KEYS.predicateSurface) ?? predicateValue.trim();
  const predicateKey = firstAlias(aliases, GROUNDING_ALIAS_KEYS.predicateKey)
    ?? canonicalPredicateKey(predicateValue);
  if (!predicateKey || !fragment.toLocaleLowerCase().includes(surface.toLocaleLowerCase())) return null;
  if (canonicalPredicateKey(predicateValue) !== predicateKey) return null;
  if (canonicalPredicateKey(surface) !== predicateKey) return null;
  const state = observation.asserted_attributes.occurrence_state;
  if (typeof state !== "string" || state === "unknown" || groundedOccurrenceState(fragment, surface) !== state) return null;
  const expectedDirection = state === "negated" ? "contradicts" : state === "cancelled" ? "updates" : "supports";
  if (observation.direction !== expectedDirection) return null;
  const quantity = observation.asserted_attributes.quantity;
  const sourceQuantity = groundedQuantity(fragment);
  if (quantity === undefined) {
    if (sourceQuantity !== 1) return null;
  } else if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity !== sourceQuantity) {
    return null;
  }
  const originalTime = observation.asserted_time.original_text;
  if (originalTime && !fragment.includes(originalTime)) return null;
  const objects = observation.asserted_attributes.objects;
  if (objects !== undefined) {
    if (!Array.isArray(objects) || objects.some((value) => typeof value !== "string" || !value || !fragment.includes(value))) {
      return null;
    }
    const predicateAt = fragment.toLocaleLowerCase().indexOf(surface.toLocaleLowerCase());
    if (objects.some((value) => fragment.indexOf(value) < predicateAt)) return null;
  }

  const resolutionValue = firstAlias(aliases, GROUNDING_ALIAS_KEYS.subjectResolution);
  const resolution: GroundedSubjectResolution = resolutionValue === "implicit" || resolutionValue === "unknown"
    ? resolutionValue
    : "explicit";
  const subjectValue = observation.asserted_attributes.subject;
  const subject = typeof subjectValue === "string" ? subjectValue.trim() : "";
  const actor = observation.asserted_participants.find((participant) => participant.role === "actor");
  const metadataSubjectKey = firstAlias(aliases, GROUNDING_ALIAS_KEYS.subjectKey);

  if (resolution === "unknown") {
    if (subject || metadataSubjectKey || actor) return null;
    return { subjectKey: null, predicateKey, surface };
  }
  if (resolution === "implicit") {
    if (subject || !metadataSubjectKey || actor?.entity_id !== metadataSubjectKey || actor.resolution !== "resolved") return null;
    return { subjectKey: metadataSubjectKey, predicateKey, surface };
  }
  if (!subject || !subjectRelationGrounded(fragment, subject, surface) || !actor) return null;
  if (metadataSubjectKey && metadataSubjectKey !== actor.entity_id) return null;
  return { subjectKey: actor.resolution === "ambiguous" ? null : actor.entity_id, predicateKey, surface };
}
