import { createHash } from "node:crypto";
import { canonicalJson } from "./claims.js";
import { recoverEventContext, type RecoveredEventContext } from "./real-world-event-context.js";
import { groundEventObservation } from "./real-world-event-grounding.js";
import type { SemanticIdentityPairInput, SemanticIdentityPairSide } from "./real-world-event-alpha31.js";
import type {
  EventRelation,
  EventRelationAudit,
  EventRelationDerivation,
  EventRelationEvidence,
  StatementRelation,
} from "./types.js";

export const REAL_WORLD_EVENT_ALPHA33_VERSION = "0.7.5-alpha.33";

const MAX_EVIDENCE_CHARS = 4_000;

interface TrustedSide {
  side: "left" | "right";
  value: SemanticIdentityPairSide;
  excerpt: string;
  predicateKey: string;
  subjectKey: string | null;
  objects: string[];
  occurrenceState: string;
}

const STATEMENT_PATTERNS: ReadonlyArray<{
  relation: Exclude<StatementRelation, "supports" | "unknown">;
  code: string;
  pattern: RegExp;
}> = [
  { relation: "withdraws", code: "explicit_withdrawal", pattern: /\b(?:withdraw|withdrawing|withdrew|retract|retracted|take back|took back)\b|撤回|收回(?:之前|先前|此前)?(?:的)?(?:说法|陈述|声明)/iu },
  { relation: "corrects", code: "explicit_correction", pattern: /\b(?:correction|correcting|corrected|to correct|rather than|not .{1,80} but)\b|更正|纠正|改正|不是.{1,40}而是|应为/iu },
  { relation: "updates", code: "explicit_update", pattern: /\b(?:update|updated|latest|now scheduled|rescheduled|postponed|moved (?:to|from))\b|更新|最新|改期|改为|推迟|延期|现定于/iu },
  { relation: "negates", code: "explicit_negation", pattern: /\b(?:did not|does not|do not|never|is not|isn't|was not|wasn't|will not|won't|no longer|wrong|incorrect|false)\b|并未|没有|未曾|从未|不再|并不是|错误|不实/iu },
];

const EVENT_RELATION_PATTERNS: ReadonlyArray<{
  forward: EventRelation;
  reverse: EventRelation;
  code: string;
  pattern: RegExp;
  passive: RegExp;
}> = [
  {
    forward: "causes",
    reverse: "caused_by",
    code: "explicit_causation",
    pattern: /\b(?:caused|causes|causing|led to|leads to|resulted in|results in|triggered|triggers)\b|导致|造成|引发|促使/iu,
    passive: /\b(?:caused|triggered) by\b|由.{1,80}(?:导致|造成|引发)/iu,
  },
  {
    forward: "replaces",
    reverse: "replaced_by",
    code: "explicit_replacement",
    pattern: /\b(?:replace|replaces|replaced|instead of|in place of|supersede|supersedes|superseded)\b|替代|取代|代替|而不是/iu,
    passive: /\b(?:replaced|superseded) by\b|被.{1,80}(?:替代|取代|代替)/iu,
  },
];

function samePartition(pair: SemanticIdentityPairInput): boolean {
  const left = pair.left.event;
  const right = pair.right.event;
  return left.tenant_id === right.tenant_id
    && left.user_id === right.user_id
    && left.space_id === right.space_id
    && left.visibility_key === right.visibility_key;
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
    : [];
}

function trustedSide(side: "left" | "right", value: SemanticIdentityPairSide): TrustedSide | null {
  const { event, observation, source } = value;
  if (
    event.tenant_id !== observation.tenant_id
    || event.user_id !== observation.user_id
    || event.space_id !== observation.space_id
    || event.visibility_key !== observation.visibility_key
    || observation.retracted_at !== null
    || observation.asserted_event_type !== event.event_type
  ) return null;
  const fragment = observation.source_fragment;
  if (
    fragment === null
    || !Number.isInteger(fragment.start)
    || !Number.isInteger(fragment.end)
    || fragment.start < 0
    || fragment.end <= fragment.start
    || fragment.end > source.content.length
  ) return null;
  const excerpt = source.content.slice(fragment.start, fragment.end);
  if (!excerpt.trim() || excerpt.length > MAX_EVIDENCE_CHARS) return null;
  const state = observation.asserted_attributes.occurrence_state;
  const groundingObservation = (observation.direction === "updates" && state !== "cancelled")
    || observation.direction === "retracts"
    ? { ...observation, direction: "supports" as const }
    : observation;
  const grounded = groundEventObservation(groundingObservation, excerpt);
  if (!grounded) return null;
  const objects = strings(observation.asserted_attributes.objects);
  if (objects.some((item) => !excerpt.toLocaleLowerCase().includes(item.toLocaleLowerCase()))) return null;
  const originalTime = observation.asserted_time.original_text;
  if (originalTime && !excerpt.includes(originalTime)) return null;
  return {
    side,
    value,
    excerpt,
    predicateKey: grounded.predicateKey,
    subjectKey: grounded.subjectKey,
    objects,
    occurrenceState: typeof state === "string"
      ? state
      : "unknown",
  };
}

function evidence(side: TrustedSide, code: string): EventRelationEvidence {
  const fragment = side.value.observation.source_fragment!;
  return {
    side: side.side,
    source_id: side.value.observation.source_memory_id,
    start: fragment.start,
    end: fragment.end,
    excerpt: side.excerpt,
    code,
  };
}

function normalizedTerms(side: TrustedSide): Set<string> {
  return new Set([
    side.predicateKey,
    side.value.event.event_type,
    ...side.objects,
    ...side.value.event.participants.map((participant) => participant.entity_id),
  ].map((item) => item.trim().toLocaleLowerCase()).filter(Boolean));
}

function compatibleClaim(
  left: TrustedSide,
  right: TrustedSide,
  context: RecoveredEventContext,
): boolean {
  if (left.value.event.event_type !== right.value.event.event_type) return false;
  if (context.hardConflicts.some((code) => code !== "grounded_time_mismatch")) return false;
  const leftAnchor = left.value.event.attributes.identity_anchor;
  const rightAnchor = right.value.event.attributes.identity_anchor;
  const anchorMatch = typeof leftAnchor === "string" && leftAnchor.length > 0 && leftAnchor === rightAnchor;
  const contextMatch = context.left.trusted
    && context.right.trusted
    && context.shared.predicate
    && context.shared.hasDiscriminatingEvidence;
  return contextMatch || anchorMatch;
}

function statementRelation(left: TrustedSide, right: TrustedSide, context: RecoveredEventContext): {
  relation: StatementRelation;
  evidence: EventRelationEvidence[];
  reasons: string[];
} {
  const crossSource = crossSourceReference(left, right);
  for (const item of STATEMENT_PATTERNS) {
    if (item.pattern.test(left.excerpt) && (compatibleClaim(left, right, context) || crossSource)) {
      return {
        relation: item.relation,
        evidence: crossSource
          ? [evidence(left, `${item.code}_cross_source_reference`), evidence(right, "cross_source_referent")]
          : [evidence(left, item.code)],
        reasons: [crossSource ? `${item.code}_cross_source_reference` : item.code],
      };
    }
  }
  if (crossSource && /\b(?:correct|true|confirmed|accurate)\b|正确|属实|确认|准确/iu.test(left.excerpt)) {
    return {
      relation: "supports",
      evidence: [evidence(left, "explicit_support_cross_source_reference"), evidence(right, "cross_source_referent")],
      reasons: ["explicit_support_cross_source_reference"],
    };
  }
  const direction = left.value.observation.direction;
  if (compatibleClaim(left, right, context)) {
    if (direction === "retracts") {
      return { relation: "withdraws", evidence: [evidence(left, "structured_retraction")], reasons: ["structured_retraction"] };
    }
    if (direction === "contradicts" || left.occurrenceState === "negated") {
      return { relation: "negates", evidence: [evidence(left, "structured_negation")], reasons: ["structured_negation"] };
    }
    if (direction === "updates") {
      return { relation: "updates", evidence: [evidence(left, "structured_update")], reasons: ["structured_update"] };
    }
    if (
      direction === "supports"
      && right.value.observation.direction === "supports"
      && left.predicateKey === right.predicateKey
      && !context.hardConflicts.includes("grounded_time_mismatch")
    ) {
      return {
        relation: "supports",
        evidence: [evidence(left, "grounded_claim_match"), evidence(right, "grounded_claim_match")],
        reasons: ["grounded_claim_match"],
      };
    }
  }
  return { relation: "unknown", evidence: [], reasons: ["statement_relation_not_grounded"] };
}

function mentionsOtherSide(subject: TrustedSide, other: TrustedSide): boolean {
  const text = subject.excerpt.toLocaleLowerCase();
  const otherTerms = normalizedTerms(other);
  return [...otherTerms].some((term) => term.length >= 3 && text.includes(term));
}

function crossSourceReference(subject: TrustedSide, other: TrustedSide): boolean {
  if (subject.value.observation.source_memory_id === other.value.observation.source_memory_id) return false;
  if (subject.value.observation.created_at < other.value.observation.created_at) return false;
  if (!/^\s*(?:that|this|it|those|these|the earlier|the previous)\b|^\s*(?:这|那|上述|此前|前述)/iu.test(subject.excerpt)) {
    return false;
  }
  const subjectTerms = normalizedTerms(subject);
  return [...normalizedTerms(other)].some((term) => term.length >= 3 && subjectTerms.has(term));
}

function explicitEventRelation(left: TrustedSide, right: TrustedSide): {
  relation: EventRelation;
  evidence: EventRelationEvidence[];
  reasons: string[];
} | null {
  for (const item of EVENT_RELATION_PATTERNS) {
    if (item.pattern.test(left.excerpt) && crossSourceReference(left, right)) {
      return {
        relation: item.reverse,
        evidence: [evidence(left, `${item.code}_cross_source_reference`), evidence(right, "cross_source_referent")],
        reasons: [`${item.code}_cross_source_reference`],
      };
    }
    if (item.pattern.test(left.excerpt) && mentionsOtherSide(left, right)) {
      const relation = item.passive.test(left.excerpt) ? item.reverse : item.forward;
      return { relation, evidence: [evidence(left, item.code)], reasons: [item.code] };
    }
    if (item.pattern.test(right.excerpt) && crossSourceReference(right, left)) {
      return {
        relation: item.forward,
        evidence: [evidence(left, "cross_source_referent"), evidence(right, `${item.code}_cross_source_reference`)],
        reasons: [`${item.code}_cross_source_reference`],
      };
    }
    if (item.pattern.test(right.excerpt) && mentionsOtherSide(right, left)) {
      const relation = item.passive.test(right.excerpt) ? item.forward : item.reverse;
      return { relation, evidence: [evidence(right, item.code)], reasons: [item.code] };
    }
  }
  return null;
}

function explicitTime(side: TrustedSide): number | null {
  const time = side.value.observation.asserted_time;
  if (!time.start || time.resolution !== "explicit" || !time.original_text || !side.excerpt.includes(time.original_text)) {
    return null;
  }
  const value = Date.parse(time.start);
  return Number.isFinite(value) ? value : null;
}

function eventRelation(left: TrustedSide, right: TrustedSide, context: RecoveredEventContext): {
  relation: EventRelation;
  evidence: EventRelationEvidence[];
  reasons: string[];
} {
  const explicit = explicitEventRelation(left, right);
  if (explicit) return explicit;
  if (compatibleClaim(left, right, context)) {
    if (left.occurrenceState === "cancelled" && /\b(?:cancelled|canceled|called off)\b|取消|作废/iu.test(left.excerpt)) {
      return { relation: "cancels", evidence: [evidence(left, "explicit_cancellation")], reasons: ["explicit_cancellation"] };
    }
    if (right.occurrenceState === "cancelled" && /\b(?:cancelled|canceled|called off)\b|取消|作废/iu.test(right.excerpt)) {
      return { relation: "cancelled_by", evidence: [evidence(right, "explicit_cancellation")], reasons: ["explicit_cancellation"] };
    }
  }
  const leftTime = explicitTime(left);
  const rightTime = explicitTime(right);
  if (leftTime !== null && rightTime !== null && leftTime !== rightTime) {
    const relation = leftTime < rightTime ? "precedes" : "follows";
    return {
      relation,
      evidence: [evidence(left, "explicit_temporal_order"), evidence(right, "explicit_temporal_order")],
      reasons: ["explicit_temporal_order"],
    };
  }
  return { relation: "unknown", evidence: [], reasons: ["event_relation_not_grounded"] };
}

/** Pure, deterministic relation derivation. It never writes storage or merges events. */
export function deriveEventRelations(pair: SemanticIdentityPairInput): EventRelationDerivation {
  if (!samePartition(pair)) {
    return {
      statementRelation: "unknown",
      eventRelation: "unknown",
      evidence: [],
      reasons: ["relation_partition_mismatch"],
    };
  }
  const left = trustedSide("left", pair.left);
  const right = trustedSide("right", pair.right);
  if (!left || !right) {
    return {
      statementRelation: "unknown",
      eventRelation: "unknown",
      evidence: [],
      reasons: ["relation_evidence_not_grounded"],
    };
  }
  const context = recoverEventContext(pair);
  const statement = statementRelation(left, right, context);
  const event = eventRelation(left, right, context);
  const contextEvidence: EventRelationEvidence[] = (
    statement.relation !== "unknown" || event.relation !== "unknown"
  ) ? [
      ...context.left.anchors.map((anchor) => ({ side: "left" as const, anchor })),
      ...context.right.anchors.map((anchor) => ({ side: "right" as const, anchor })),
    ]
      .filter(({ anchor }) => anchor.origin === "same_source_context")
      .map(({ side, anchor }) => ({
        side,
        source_id: anchor.sourceMemoryId,
        start: anchor.fragment.start,
        end: anchor.fragment.end,
        excerpt: anchor.quote,
        code: `context_${anchor.kind}`,
      }))
    : [];
  const allEvidence = [...statement.evidence, ...event.evidence, ...contextEvidence];
  const uniqueEvidence = [...new Map(allEvidence.map((item) => [canonicalJson(item), item])).values()];
  return {
    statementRelation: statement.relation,
    eventRelation: event.relation,
    evidence: uniqueEvidence,
    reasons: [...new Set([...statement.reasons, ...event.reasons])],
  };
}

export function buildEventRelationAudit(
  pair: SemanticIdentityPairInput,
  derivation: EventRelationDerivation,
  createdAt: string,
): EventRelationAudit | null {
  if (derivation.statementRelation === "unknown" && derivation.eventRelation === "unknown") return null;
  const left = pair.left;
  const right = pair.right;
  if (!samePartition(pair)) return null;
  const body = {
    left_event_id: left.event.id,
    right_event_id: right.event.id,
    left_observation_id: left.observation.id,
    right_observation_id: right.observation.id,
    statement_relation: derivation.statementRelation,
    event_relation: derivation.eventRelation,
    evidence: derivation.evidence,
    reasons: derivation.reasons,
    resolver_version: REAL_WORLD_EVENT_ALPHA33_VERSION,
  };
  const id = `rwr:${createHash("sha256").update(canonicalJson(body)).digest("hex")}`;
  return {
    id,
    tenant_id: left.event.tenant_id,
    user_id: left.event.user_id,
    space_id: left.event.space_id,
    visibility_key: left.event.visibility_key,
    ...body,
    created_at: createdAt,
    invalidated_at: null,
  };
}
