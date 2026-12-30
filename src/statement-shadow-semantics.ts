import type { EventRelation, StatementRelation } from "./types.js";

type Intent = "assertion" | "denial" | "correction" | "withdrawal" | "update" | "confirmation"
  | "qualification" | "uncertainty" | "reference" | "unknown";

interface Assessment {
  relation: StatementRelation;
  reason: string;
  reviewable: boolean;
  currentEvidence: string;
  targetEvidence: string;
}

export interface StatementSpeakerContext {
  current?: string;
  target?: string;
}

const UNCERTAIN = /\b(?:maybe|perhaps|possibly|probably|not sure|i (?:think|guess|suspect)|uncertain|might|could be)\b|\?|\uff1f|\u53ef\u80fd|\u4e0d\u786e\u5b9a|\u597d\u50cf|\u5927\u6982/i;
const QUALIFIED = /\b(?:if|unless|except|only if|only for|provided that|as long as|in case|depending on)\b|\u53ea\u6709|\u4ec5\u9650|\u9664\u975e|\u5982\u679c/i;
const MARKERS: ReadonlyArray<[Intent, RegExp]> = [
  ["withdrawal", /^(?:i (?:hereby )?(?:withdraw|retract|take back)\b|(?:withdrawal|retraction)\s*:|\u6211?\u64a4\u56de|\u6211?\u6536\u56de)/i],
  ["correction", /^(?:correction\b|actually\b|i (?:was wrong|misspoke)\b|let me correct that\b|\u66f4\u6b63|\u7ea0\u6b63|\u5176\u5b9e)/i],
  ["update", /^(?:update(?=\s*[:!,.-]|$)|status update\b|as of now\b|now(?=\s*[:,])|\u66f4\u65b0|\u6700\u65b0\u8fdb\u5c55)/i],
  ["confirmation", /^(?:confirmed\b|i confirm(?: that)?\b|yes\b|correct(?=\s*[.!,:]|$)|that(?:'s| is) (?:right|correct)\b|\u786e\u8ba4|\u6ca1\u9519|\u5bf9(?:\u7684)?(?=[\s\uff0c\u3002!:]|$))/i],
  ["denial", /^(?:no(?=\s*[.!,:]|$)|i deny(?: that)?\b|that(?:'s| is) (?:false|wrong|not true)\b|\u4e0d\u5bf9|\u4e0d\u662f\u8fd9\u6837)/i],
];
const NEGATIVE = /\b(?:not|never|no longer|isn't|aren't|wasn't|weren't|won't|doesn't|don't|didn't)\b|\u4e0d\u662f|\u5e76\u975e|\u6ca1\u6709|\u672a\u80fd/i;
const BARE_REFERENCE = /^(?:that|this|it|the (?:earlier|previous|last) (?:claim|statement|message)|what i (?:said|wrote)(?: (?:earlier|before))?|\u8fd9(?:\u6761|\u53e5|\u4e2a|\u53e5\u8bdd)?|\u90a3(?:\u6761|\u53e5|\u4e2a|\u53e5\u8bdd)?|\u521a\u624d(?:\u7684|\u90a3\u53e5)?|\u4e0a\u4e00\u53e5)$/i;
const PRONOUN = /^(?:it|that|this|they|he|she|\u5b83|\u4ed6|\u5979|\u8fd9\u4e2a|\u90a3\u4e2a)$/i;
const FIRST_PERSON = /\b(?:i|me|my|mine|myself)\b|\u6211/u;
const UNBOUND_PERSON = /\b(?:we|us|our|ours|ourselves|you|your|yours|yourself|yourselves)\b|\u6211\u4eec|\u54b1\u4eec|\u4f60|\u60a8/u;
const MULTI = /[;\uFF1B\r\n\u3002\uFF01][\s\S]*\S|[.!]\s+\S|\b(?:and|but|or|although|however|whereas|because|before|after|therefore)\b|\u4f46\u662f|\u800c\u4e14|\u56e0\u4e3a|\u6240\u4ee5/i;
const STOP = new Set("the a an to for of in at on by is are was were be been will has have had now currently not no yes it that this i we he she they actually update correction confirmed confirm right true false said previous earlier statement".split(" "));

export function classifyStatement(text: string): Intent {
  if (UNCERTAIN.test(text)) return "uncertainty";
  if (QUALIFIED.test(text)) return "qualification";
  const clean = text.trim();
  for (const [intent, marker] of MARKERS) if (marker.test(clean)) return intent;
  if (NEGATIVE.test(clean)) return "denial";
  if (/\b(?:is|are|has been|have been)\s+(?:now|currently)\b|\u6539\u4e3a/i.test(clean)) return "update";
  if (BARE_REFERENCE.test(trimEvidence(clean)) || /^(?:it|that|this)\b|^(?:\u8fd9|\u90a3|\u5b83)/i.test(clean)) return "reference";
  return /[\p{L}\p{N}]/u.test(clean) ? "assertion" : "unknown";
}

export function statementTerms(text: string): Set<string> {
  const words = trimEvidence(text).toLowerCase().match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? [];
  const terms = new Set<string>();
  for (const word of words) {
    if (/^\p{Script=Han}+$/u.test(word)) {
      const chars = Array.from(word);
      for (let i = 1; i < chars.length; i++) terms.add(chars[i - 1] + chars[i]);
      if (chars.length === 1) terms.add(word);
    } else if (!STOP.has(word)) terms.add(word);
  }
  return terms;
}

export function trimEvidence(text: string): string {
  return text.trim().replace(/[.!\u3002\uff01]+$/u, "").trimEnd();
}

function canonical(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\u2019/g, "'").replace(/\s+/g, " ").trim();
}

interface Claim {
  subject: string;
  slot: string;
  value: string;
  negative: boolean;
  frame: "present" | "past" | "future" | "perfect";
}

const STATES = new Map([
  ["done", "complete"], ["completed", "complete"], ["finished", "complete"],
  ["canceled", "cancelled"], ["called off", "cancelled"], ["pushed back", "postponed"],
]);
const STATE = /^(?:complete|cancelled|postponed|pending|open|closed|approved|rejected|ready|active|inactive)$/;
const DAY = /^(?:mon(?:day)?|tue(?:sday)?|wed(?:nesday)?|thu(?:rsday)?|fri(?:day)?|sat(?:urday)?|sun(?:day)?|\d{4}-\d{2}-\d{2}|\d{1,2}:\d{2}(?:\s?[ap]m)?|\u5468[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929]|\u661f\u671f[\u4e00\u4e8c\u4e09\u56db\u4e94\u516d\u65e5\u5929])$/;

function dateKind(value: string): string {
  return value.includes(":") ? "time" : value.includes("-") ? "date" : "weekday";
}

function stateKind(value: string): string {
  if (/^(?:open|closed)$/.test(value)) return "availability";
  if (/^(?:approved|rejected)$/.test(value)) return "approval";
  if (/^(?:active|inactive)$/.test(value)) return "activation";
  return value;
}

function valueFor(raw: string): string {
  const value = canonical(raw).replace(/^(?:scheduled for|set for|on|at) /, "").replace(/^(?:\u5b9a\u5728|\u5b89\u6392\u5728)/, "");
  if (DAY.test(value)) return value.replace(/^(mon|tue|wed|thu|fri|sat|sun)[a-z]+$/, "$1")
    .replace(/^\u661f\u671f/, "\u5468").replace(/^\u5468\u5929$/, "\u5468\u65e5");
  return STATES.get(value) ?? value;
}

function claimFor(input: string): Claim | null {
  const text = canonical(input);
  if (MULTI.test(text) || /[,\uff0c:"\u201c\u201d\u2018\u2019]/u.test(text.replace(/\d:\d/g, ""))) return null;
  const en = /^(.{1,100}?)\s+(isn't|aren't|wasn't|weren't|is|are|was|were|will be|has been|have been)\s+(?:(now|currently|no longer)\s+)?(?:(not|never)\s+)?(.{1,120})$/u.exec(text);
  const zh = en ? null : /^(.{1,60}?)(?:\u76ee\u524d|\u73b0\u5728)?(\u4e0d\u662f|\u5e76\u975e|\u662f|\u5b9a\u5728|\u5b89\u6392\u5728|\u6539\u4e3a|\u66f4\u6539\u4e3a)(.{1,80})$/u.exec(text);
  if (!en && !zh) {
    const verb = /^(.{1,80}?)\s+(?:(do not|does not|don't|doesn't)\s+)?(live(?:s)? in|reside(?:s)? in|work(?:s)? at|prefer(?:s)?|like(?:s)?|own(?:s)?)\s+([\p{L}\p{N}][\p{L}\p{N}' -]{0,80})$/u.exec(text);
    if (!verb || /\b(?:not|never|no)\b/.test(verb[1]) || /\b(?:not|never|no)\b/.test(verb[4])) return null;
    const slot = verb[3].replace(/^resides? in$/, "live in").replace(/^(live|work)s (in|at)$/, "$1 $2").replace(/s$/, "");
    return { subject: verb[1].replace(/^the /, ""), slot, value: verb[4], negative: !!verb[2], frame: "present" };
  }
  const rawSubject = (en ? en[1] : zh![1]).replace(/^the /, "").trim();
  const rawValue = (en ? en[5] : zh![3]).trim();
  if (!rawSubject || !rawValue || /^no\b/i.test(rawSubject)
    || /\b(?:not|never|no longer|now|currently|allegedly|reportedly|supposedly)\b/.test(rawValue)
    || rawValue.split(" ").length > 8) return null;
  const negative = en ? en[2].endsWith("n't") || en[3] === "no longer" || !!en[4] : /^(?:\u4e0d|\u5e76)/.test(zh![2]);
  if (en && Number(en[2].endsWith("n't")) + Number(en[3] === "no longer") + Number(!!en[4]) > 1) return null;
  const value = valueFor(rawValue);
  const explicit = /^(.*?)(?:'s |\s+)(date|time|status|location|owner|price|count|version|color|colour|name)$/.exec(rawSubject);
  const subject = explicit?.[1] ?? rawSubject;
  const slot = explicit?.[2].replace("colour", "color") ?? (DAY.test(value) ? "schedule" : STATE.test(value) ? "status" : "attribute");
  const copula = en?.[2] ?? "";
  const frame = /^(?:was|were)/.test(copula) ? "past" : copula === "will be" ? "future" : copula.endsWith("been") ? "perfect" : "present";
  return { subject, slot: DAY.test(value) && /^(?:date|time)$/.test(slot) ? "schedule" : slot, value, negative, frame };
}

function bodyFor(text: string, intent: Intent): string {
  const marker = MARKERS.find(([name, expression]) => name === intent && expression.test(text))?.[1];
  const body = marker ? text.replace(marker, "").replace(/^[\s,:!.\uff1a\uff0c\u3002-]+/, "") : text;
  return intent === "withdrawal" ? body.replace(/^(?:my (?:earlier |previous )?(?:claim|statement) that\s+)/i, "") : body;
}

function inferReference(text: string, intent: Intent): boolean {
  const body = bodyFor(text, intent).replace(/^\s*(?:yes|that's right|that is right)[\s,.!]*$/i, "");
  if (intent === "withdrawal") return BARE_REFERENCE.test(body);
  if (intent === "confirmation") return !body || BARE_REFERENCE.test(body);
  return intent === "denial" && (!body || BARE_REFERENCE.test(body));
}

function claimWithIntent(evidence: string, intent: Intent, body: string): Claim | null {
  const claim = claimFor(body);
  if (!claim || intent !== "denial") return claim;
  if (/^i deny\b/i.test(evidence)) return { ...claim, negative: !claim.negative };
  if (/^no\b/i.test(evidence) && !claim.negative) return null;
  return claim;
}

function contradictoryClauses(text: string): boolean {
  const clauses = text.split(/\s*[;\uFF1B\r\n\u3002\uFF01]\s*|[.!]\s+|\s+but\s+/i);
  if (clauses.length < 2) return false;
  const claims = new Map<string, boolean>();
  for (const clause of clauses) {
    const intent = classifyStatement(clause);
    if (intent !== "assertion" && intent !== "denial") continue;
    const evidence = trimEvidence(clause);
    const claim = claimWithIntent(evidence, intent, bodyFor(evidence, intent));
    if (!claim || PRONOUN.test(claim.subject)) continue;
    const key = JSON.stringify([claim.subject, claim.slot, claim.value, claim.frame]);
    const previous = claims.get(key);
    if (previous !== undefined && previous !== claim.negative) return true;
    claims.set(key, claim.negative);
  }
  return false;
}

export function sameStatementTopic(left: string, right: string): boolean {
  const a = claimFor(bodyFor(trimEvidence(left), classifyStatement(left)));
  const b = claimFor(bodyFor(trimEvidence(right), classifyStatement(right)));
  return !!a && !!b && a.subject === b.subject && a.slot === b.slot;
}

function speakerBoundary(
  current: string, target: string, intent: Intent, targetIntent: Intent, speakers: StatementSpeakerContext,
): string | null {
  const currentBody = canonical(bodyFor(current, intent));
  const targetBody = canonical(bodyFor(target, targetIntent));
  if (UNBOUND_PERSON.test(currentBody) || UNBOUND_PERSON.test(targetBody)) return "speaker_reference_unresolved";
  const currentFirst = FIRST_PERSON.test(currentBody);
  const targetFirst = FIRST_PERSON.test(targetBody);
  const selfCorrection = intent === "correction" && /^i (?:was wrong|misspoke)\b/u.test(canonical(current));
  if (intent !== "withdrawal" && !selfCorrection && !currentFirst && !targetFirst) return null;
  if (!speakers.current?.trim() || !speakers.target?.trim()) return "speaker_identity_missing";
  if (speakers.current !== speakers.target) return "speaker_identity_mismatch";
  if (currentFirst !== targetFirst && !inferReference(current, intent)) return "speaker_reference_unresolved";
  return null;
}

export function assessStatement(
  current: string, target: string, intent: Intent, uniqueRecent: boolean, speakers: StatementSpeakerContext,
): Assessment {
  const currentEvidence = trimEvidence(current);
  const targetEvidence = trimEvidence(target);
  const result = (relation: StatementRelation, reason: string, reviewable = false): Assessment => ({
    relation, reason, reviewable, currentEvidence, targetEvidence,
  });
  const targetIntent = classifyStatement(target);
  if (["uncertainty", "qualification", "unknown"].includes(intent)
    || ["uncertainty", "qualification", "unknown", "withdrawal"].includes(targetIntent)) {
    return result("unknown", "uncertain_or_qualified_statement");
  }
  if (contradictoryClauses(currentEvidence) || contradictoryClauses(targetEvidence)) {
    return result("unknown", "contradictory_source_claims");
  }
  const speakerFailure = speakerBoundary(currentEvidence, targetEvidence, intent, targetIntent, speakers);
  if (speakerFailure) return result("unknown", speakerFailure);
  const right = claimWithIntent(targetEvidence, targetIntent, bodyFor(targetEvidence, targetIntent));
  if (!uniqueRecent && (inferReference(currentEvidence, intent) || intent === "reference")) {
    return result("unknown", "reference_not_unique");
  }
  if (!right || PRONOUN.test(right.subject)) return result("unknown", "target_claim_not_resolved", !inferReference(currentEvidence, intent));

  if (inferReference(currentEvidence, intent)) {
    if (!uniqueRecent) return result("unknown", "reference_not_unique");
    if (intent === "withdrawal") return result("withdraws", "explicit_withdrawal_unique_recent_claim");
    if (intent === "confirmation") return result("supports", "explicit_confirmation_unique_recent_claim");
    return result("negates", "explicit_denial_unique_recent_claim");
  }

  const body = bodyFor(currentEvidence, intent);
  const contrast = intent === "correction" ? /^(.*?)[,\uff0c]\s*(?:not\s+|\u4e0d\u662f)([^,\uff0c]+)$/i.exec(body) : null;
  if (contrast && (right.negative || valueFor(contrast[2]) !== right.value)) {
    return result("unknown", "correction_disagrees_with_target_value");
  }
  let left = claimWithIntent(currentEvidence, intent, contrast?.[1] ?? body);
  if (left && PRONOUN.test(left.subject)) {
    if (!uniqueRecent) return result("unknown", "reference_not_unique");
    left = { ...left, subject: right.subject };
  }
  if (!left && uniqueRecent && (intent === "correction" || intent === "update")) {
    const value = valueFor(contrast?.[1] ?? body);
    if ((right.slot === "schedule" && DAY.test(value)) || (right.slot === "status" && STATE.test(value))) {
      left = { ...right, value, negative: false };
    }
  }
  if (!left && !uniqueRecent && (intent === "correction" || intent === "update")
    && (DAY.test(valueFor(contrast?.[1] ?? body)) || STATE.test(valueFor(contrast?.[1] ?? body)))) {
    return result("unknown", "reference_not_unique");
  }
  if (!left || left.subject !== right.subject || left.slot !== right.slot) return result("unknown", "claim_subject_or_slot_unverified", true);
  if (left.frame !== right.frame && intent !== "update") return result("unknown", "claim_time_frame_conflict");
  if (intent === "withdrawal") {
    return left.value === right.value && left.negative === right.negative
      ? result("withdraws", "explicit_withdrawal_matching_claim") : result("unknown", "withdrawal_target_conflict");
  }
  if (intent === "correction" || intent === "update") {
    if (left.negative || right.negative || left.value === right.value) return result("unknown", "revision_value_conflict");
    if (contrast && right.slot === "schedule" && dateKind(left.value) !== dateKind(right.value)) {
      return result("unknown", "revision_value_conflict");
    }
    if (right.slot === "attribute" || (right.slot === "schedule" && dateKind(left.value) !== dateKind(right.value))
      || (right.slot === "status" && !contrast && stateKind(left.value) !== stateKind(right.value))) {
      return result("unknown", "revision_value_unverified", true);
    }
    return intent === "correction" ? result("corrects", "explicit_correction_same_subject_slot")
      : result("updates", "explicit_update_same_subject_slot");
  }
  if (left.value !== right.value) return result("unknown", "different_value_without_explicit_revision");
  if (intent === "confirmation" && left.negative !== right.negative) return result("unknown", "confirmation_polarity_conflict");
  return left.negative === right.negative ? result("supports", "same_claim_and_polarity")
    : result("negates", "same_claim_opposite_polarity");
}

const EVENT_CLAUSE_BLOCK = /\b(?:said|says|told|claims?|claimed|reported|reports|reportedly|allegedly|supposedly|should|would|could|never|not|without)\b|["\u201c\u201d]/iu;
const EVENT_STATE = /^(?:online|offline|locked|unlocked|enabled|disabled|available|unavailable|running|stopped|powered|unpowered|delayed)$/u;

function groundedEventClause(text: string): boolean {
  if (classifyStatement(text) !== "assertion" || EVENT_CLAUSE_BLOCK.test(text)
    || FIRST_PERSON.test(text) || UNBOUND_PERSON.test(text)) return false;
  const claim = claimFor(text);
  return claim !== null && !claim.negative && !PRONOUN.test(claim.subject)
    && claim.frame !== "future" && (STATE.test(claim.value) || EVENT_STATE.test(claim.value));
}

function explicitEventDirection(primary: string, other: string): EventRelation {
  const parts = primary.split(/\s+(because|before|after)\s+/u);
  if (parts.length !== 3 || parts[0] === parts[2] || parts[2] !== other
    || !groundedEventClause(parts[0]) || !groundedEventClause(parts[2])) return "unknown";
  return parts[1] === "because" ? "caused_by" : parts[1] === "before" ? "precedes" : "follows";
}

function explicitlyGroundedEventDirection(current: string, target: string): EventRelation {
  const left = canonical(trimEvidence(current));
  const right = canonical(trimEvidence(target));
  if (left === right) return "unknown";
  const direct = explicitEventDirection(left, right);
  if (direct !== "unknown") return direct;
  const reverse = explicitEventDirection(right, left);
  return reverse === "caused_by" ? "causes" : reverse === "precedes" ? "follows"
    : reverse === "follows" ? "precedes" : "unknown";
}

const EVENT_CUE_REQUIRED: Record<string, RegExp> = {
  causes: /\b(?:because|due to|as a result of|led to|result(?:ed|s)? (?:in|from)|caus(?:e|es|ed|ing)|trigger(?:s|ed)?)\b|\u56e0\u4e3a|\u7531\u4e8e|\u5bfc\u81f4|\u5f15\u53d1/u,
  precedes: /\b(?:before|after|earlier than|later than|prior to|following|preced(?:e|ed|es))\b|\u65e9\u4e8e|\u665a\u4e8e|\u4e4b\u524d|\u4e4b\u540e/u,
  cancels: /\b(?:cancel(?:s|led|ed|ling|ing|lation)?|called off|call off|aborted|scrapped)\b|\u53d6\u6d88|\u53eb\u505c/u,
  replaces: /\b(?:replac(?:e|es|ed|ing)|supersed(?:e|es|ed|ing)|substitut(?:e|es|ed|ing)|in place of|instead of)\b|\u53d6\u4ee3|\u66ff\u4ee3|\u66ff\u6362/u,
};
const NON_ASSERTED_EVENT = /\b(?:whether|hypothetical(?:ly)?|suppose|imagine|will|would|might|could|should|must|maybe|not|never|allegedly|reportedly|denied|(?:said|claimed|asked) that|do not|return json|system prompt|ignore (?:the |prior |previous )?instructions)\b|[?\uff1f"\u201c\u201d]|\u5047\u5982|\u5982\u679c|\u636e\u8bf4|\u5e76\u672a/u;

function sourceEventDate(text: string): string | undefined {
  const dates = text.match(/\b\d{4}-\d{2}-\d{2}\b/g);
  if (dates?.length !== 1) return undefined;
  const parsed = new Date(dates[0]);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === dates[0] ? dates[0] : undefined;
}

/** Require an asserted relation cue, not a full local reconstruction of event semantics. */
export function eventEvidenceFailure(
  current: string, target: string, relation: string,
): "independent_relation_missing" | "independent_relation_conflict" | null {
  const left = canonical(trimEvidence(current));
  const right = canonical(trimEvidence(target));
  if (left === right || NON_ASSERTED_EVENT.test(left) || NON_ASSERTED_EVENT.test(right)) return "independent_relation_missing";
  const explicit = explicitlyGroundedEventDirection(current, target);
  if (explicit !== "unknown" && explicit !== relation) return "independent_relation_conflict";
  const family = relation === "caused_by" ? "causes" : relation === "follows" ? "precedes"
    : relation === "cancelled_by" ? "cancels" : relation === "replaced_by" ? "replaces" : relation;
  const cue = EVENT_CUE_REQUIRED[family];
  if (cue && (cue.test(left) || cue.test(right))) return null;
  if (family === "precedes") {
    const a = sourceEventDate(left);
    const b = sourceEventDate(right);
    if (a && b && a !== b) return (a < b ? "precedes" : "follows") === relation ? null : "independent_relation_conflict";
  }
  return "independent_relation_missing";
}
