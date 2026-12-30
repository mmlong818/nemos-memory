import { evidenceCanonical, type EvidenceSpan } from "./key-evidence-shadow-scan.js";

export type EvidenceUpdateRequest = "transition" | "current";

export interface EvidenceUpdateLink {
  sourceMemoryId: string;
  /** Half-open UTF-16 value ranges within a returned fragment, in semantic order. */
  before: EvidenceSpan;
  after: EvidenceSpan;
  basis: "explicit_change" | "paired_statements";
}

interface Value {
  span: EvidenceSpan;
  key: string;
  qualifier: string;
  unit: string;
}

export interface EvidenceUpdateTarget {
  field: string;
  qualifier: string;
}

export interface EvidenceClaim {
  slot: string;
  value: Value;
  role: "prior" | "current" | "plain";
}

export interface EvidenceChange {
  slot: string;
  before: Value;
  after: Value;
  basis: EvidenceUpdateLink["basis"];
}

const QUESTION_CURRENT = /\b(?:now|current(?:ly)?|as of now|ahora|actuellement|aujourd'hui|derzeit|aktuell|atualmente)\b|现在|目前|当前|現時点|現在/iu;
const PREVIOUS = /\b(?:previously|formerly|originally|used to|before|antes|anteriormente|auparavant|anciennement|zuvor|früher)\b|原先|原来|曾经|此前|旧值|以前|従来/iu;
const CURRENT = QUESTION_CURRENT;
const SLOT_PREFIX = /^(?:(?:the|a|el|la|le|les|der|die|das|o)\s+)/iu;
const COMPLEX = /[,，;；:：()（）]|\b(?:and|or|but|which|that|while|if|o bien|mais|et|oder|und|oder auch)\b|\s+y\s+|以及|或者|但是|如果|など/iu;
const END = /[.!?。！？;；]+$/u;
const QUALIFIER = /\s+(?:per|for|par|por|para|pour|pro|je)\s+|\/(?=\p{L})|\s*(?:每|针对|針對|适用于|適用於|対象者)\s*/iu;
const CHANGE_VERB = /(?:chang(?:e|ed)|updat(?:e|ed)|revis(?:e|ed)|replac(?:e|ed))/;
const CJK_CHANGE = /(?:更新|变更|變更|改成|改为|改為|変更)/;
const TRANSITION_FRAME = [
  new RegExp(`^(?:how\\s+)?(?:did|does|has|have|was|were)\\s+(?<field>.+?)\\s+${CHANGE_VERB.source}$`, "iu"),
  /^(?:what\s+(?:changed|was (?:changed|updated|revised))|what is the (?:change|update))\s+(?:in|to|about)\s+(?<field>.+)$/iu,
  /^(?:c[oó]mo|qu[eé])\s+(?:cambi[oó]|pas[oó]|se actualiz[oó])\s+(?<field>.+)$/iu,
  /^(?:comment)\s+(?<field>.+?)\s+(?:a-t-il|a-t-elle|est-il|est-elle)\s+(?:chang[ée]|modifi[ée])$/iu,
  /^wie\s+(?:hat|wurde)\s+(?<field>.+?)\s+(?:sich\s+)?geändert$/iu,
  new RegExp(`^(?<field>.+?)(?:如何|怎么|怎麼)\\s*${CJK_CHANGE.source}(?:了|的|吗|嗎|呢)?$`, "u"),
  new RegExp(`^(?:如何|怎么|怎麼)\\s*${CJK_CHANGE.source}\\s*(?<field>.+)$`, "u"),
  /^(?<field>.+?)(?:は|が)(?:どう|どのように)変更(?:された|されました|した)?(?:か)?$/u,
];
const CURRENT_FRAME = [
  /^(?:what|which)\s+(?:is|are)\s+(?:the\s+)?(?:current|currently|now)\s+(?<field>.+)$/iu,
  /^(?:what|which)\s+(?:is|are)\s+(?<field>.+?)\s+(?:now|currently|as of now)$/iu,
  /^(?:cu[aá]l es|quelle est|wie ist)\s+(?<field>.+?)\s+(?:ahora|actuellement|derzeit|aktuell)$/iu,
  /^(?:请问|請問)?(?:现在|目前|当前|現時点|現在)\s*(?<field>.+?)(?:是(?:什么|什麼|多少)|是多少|为多少|是多少呢)$/u,
  /^(?<field>.+?)(?:现在|目前|当前|現時点|現在)(?:是(?:什么|什麼|多少)|是多少|为多少|是多少呢)$/u,
];

function splitQualifier(text: string): EvidenceUpdateTarget {
  const at = QUALIFIER.exec(text)?.index ?? text.length;
  return { field: text.slice(0, at).trim(), qualifier: text.slice(at).trim() };
}

/** Classify the question frame and extract the field together. Keywords inside nouns are not intent. */
export function readEvidenceUpdateQuestion(query: string): { request: EvidenceUpdateRequest; target?: EvidenceUpdateTarget } | undefined {
  const asked = evidenceCanonical(query).replace(/^[¿¡?？:\s]+|[?？.。!！\s]+$/gu, "");
  for (const [request, frames] of [["transition", TRANSITION_FRAME], ["current", CURRENT_FRAME]] as const) {
    for (const frame of frames) {
      const field = frame.exec(asked)?.groups?.field?.replace(SLOT_PREFIX, "").trim();
      if (field === undefined) continue;
      const target = splitQualifier(field);
      return { request, target: target.field && /\p{L}/u.test(target.field) && field.length <= 100 ? target : undefined };
    }
  }
  return undefined;
}

export function updateRequest(query: string): EvidenceUpdateRequest | undefined {
  return readEvidenceUpdateQuestion(query)?.request;
}

export function evidenceUpdateTarget(query: string, request: EvidenceUpdateRequest): EvidenceUpdateTarget | undefined {
  const parsed = readEvidenceUpdateQuestion(query);
  return parsed?.request === request ? parsed.target : undefined;
}

export function matchesEvidenceUpdate(target: EvidenceUpdateTarget, slot: string, qualifier: string): boolean {
  const assertion = splitQualifier(slot);
  return assertion.field === target.field
    && (!target.qualifier || assertion.qualifier === target.qualifier || qualifier === target.qualifier);
}

function scopeFitsSlot(slot: string, value: Value): boolean {
  const scope = splitQualifier(slot).qualifier;
  return !scope || !value.qualifier || scope === value.qualifier;
}

const CHANGES = [
  /^(?<slot>.{2,100}?)\s+(?:(?:has|was|is)\s+)?(?:changed|updated|revised|switched|moved)\s+from\s+(?<before>.{1,64}?)\s+to\s+(?<after>.{1,64})$/diu,
  /^(?<slot>.{2,100}?)\s+(?:cambi[oó]|pas[oó]|se actualiz[oó])\s+de\s+(?<before>.{1,64}?)\s+a\s+(?<after>.{1,64})$/diu,
  /^(?<slot>.{2,100}?)\s+(?:(?:est|a)\s+)?(?:pass[ée]|chang[ée])\s+de\s+(?<before>.{1,64}?)\s+[àa]\s+(?<after>.{1,64})$/diu,
  /^(?<slot>.{2,100}?)(?:由|从|從)\s*(?<before>.{1,64}?)\s*(?:改为|改為|改成|变更为|變更為|调整为|調整為|变为|變為|更新为|更新為|修改为|修改為)\s*(?<after>.{1,64})$/du,
  /^(?<slot>.{2,100}?)(?:は|が)\s*(?<before>.{1,64}?)\s*から\s*(?<after>.{1,64}?)\s*に変更(?:された|しました|した)?$/du,
];

const CLAIMS = [
  /^(?:(?<prefix>previously|formerly|originally|now|currently|antes|anteriormente|ahora|auparavant|anciennement|actuellement|zuvor|früher|derzeit|aktuell)[, ]+)?(?<slot>.{2,100}?)\s+(?<verb>is|was|were|uses|used|costs?|weighs?|est|[ée]tait|es|era|ist|war)\s+(?:(?<marker>previously|formerly|originally|now|currently|antes|anteriormente|ahora|auparavant|actuellement|zuvor|derzeit|aktuell)\s+)?(?<value>.{1,64})$/diu,
  /^(?<slot>.{2,100}?)\s*(?<marker>原先|原来|曾经|此前|现在|目前|当前|目前是|現在|従来)?\s*(?:为|為|是|采用|採用|使用|は)\s*(?<value>.{1,64})$/du,
  /^(?<slot>.{2,100}?)\s*[:：=]\s*(?<value>.{1,64})$/du,
];

function simpleSlot(raw: string, verb?: string): string | undefined {
  const key = evidenceCanonical(raw).replace(SLOT_PREFIX, "").trim();
  if (!/\p{L}/u.test(key) || COMPLEX.test(key) || PREVIOUS.test(key) || CURRENT.test(key)
    || /^(?:it|this|that|they|its|il|elle|esto)\b|^(?:它|该|這|这)|\b(?:said|says|mentions?|claims?)\b/iu.test(key)) return undefined;
  if (verb) {
    const predicate = evidenceCanonical(verb);
    if (/^costs?$/u.test(predicate) && !/\bcost$/u.test(key)) return `${key} cost`;
    if (/^weighs?$/u.test(predicate) && !/\bweight$/u.test(key)) return `${key} weight`;
    if (/^use[ds]$/u.test(predicate)) return `${key} use`;
  }
  return key;
}

function valueOf(text: string, range: [number, number], offset: number): Value | undefined {
  let [start, end] = range;
  const raw = text.slice(start, end);
  start += raw.length - raw.trimStart().length;
  end -= raw.length - raw.trimEnd().length;
  const key = text.slice(start, end).normalize("NFKC").replace(/\s+/gu, " ");
  if (!/[\p{L}\p{N}]/u.test(key) || COMPLEX.test(key) || PREVIOUS.test(key) || CURRENT.test(key)
    || /\b(?:on|since|until|because|following|after|confirmed|recorded|reported|effective|unknown|pending|beside|near|according to)\b|生效|开始|截止|记录|未知|待定/iu.test(key)) return undefined;
  const { field, qualifier } = splitQualifier(evidenceCanonical(key));
  if (!field) return undefined;
  // Compare the value's unit/denominator, not the number or the display span.
  const measured = /^(?<prefix>[$€£¥]\s*|[a-z]{3}\s+)?[+-]?\d+(?:[.,]\d+)*(?<suffix>\s*[%$€£¥]|\s+\p{L}[\p{L}\s]{0,24}|[\p{L}]{1,6})?$/u.exec(field);
  const unit = measured ? [measured.groups?.prefix?.trim(), measured.groups?.suffix?.trim()].filter(Boolean).join(" ") : "";
  return { key, qualifier, unit, span: { start: offset + start, end: offset + end } };
}

function comparableValues(before: Value, after: Value): boolean {
  return before.key !== after.key && before.qualifier === after.qualifier && before.unit === after.unit;
}

export function explicitChange(raw: string, offset: number): EvidenceChange | undefined {
  const text = raw.replace(END, "");
  for (const pattern of CHANGES) {
    const match = pattern.exec(text);
    if (!match) continue;
    const slot = simpleSlot(match.groups!.slot!);
    const before = valueOf(text, match.indices!.groups!.before!, offset);
    const after = valueOf(text, match.indices!.groups!.after!, offset);
    if (slot && before && after && scopeFitsSlot(slot, before) && scopeFitsSlot(slot, after) && comparableValues(before, after)) {
      return { slot, before, after, basis: "explicit_change" };
    }
  }
  return undefined;
}

export function evidenceClaim(raw: string, offset: number): EvidenceClaim | undefined {
  const text = raw.replace(END, "");
  for (const pattern of CLAIMS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const slot = simpleSlot(match.groups!.slot!, match.groups!.verb);
    const value = valueOf(text, match.indices!.groups!.value!, offset);
    if (!slot || !value || !scopeFitsSlot(slot, value)) continue;
    const marker = match.groups!.marker ?? match.groups!.prefix ?? "";
    if (match.groups!.marker && match.groups!.prefix) continue;
    return { slot, value, role: PREVIOUS.test(marker) ? "prior" : CURRENT.test(marker) ? "current" : "plain" };
  }
  return undefined;
}

export function pairedChange(left: EvidenceClaim, right: EvidenceClaim): EvidenceChange | undefined {
  if (left.slot !== right.slot || !comparableValues(left.value, right.value) || left.role === "plain"
    || right.role === "plain" || left.role === right.role) return undefined;
  return { slot: left.slot, before: (left.role === "prior" ? left : right).value,
    after: (left.role === "current" ? left : right).value, basis: "paired_statements" };
}
