import type {
  EventIdentityDecision,
  EventObservation,
  LLMProvider,
  RealWorldEvent,
} from "./types.js";
import { assessEventIdentity } from "./real-world-event-alpha29.js";
import { recoverEventContext } from "./real-world-event-context.js";
import { groundEventObservation } from "./real-world-event-grounding.js";

export const REAL_WORLD_EVENT_ALPHA31_VERSION = "0.7.5-alpha.31";

const DEFAULT_TIMEOUT_MS = 1_500;
const MAX_TIMEOUT_MS = 5_000;
const MAX_EVIDENCE_CHARS = 4_000;

export interface SemanticIdentityPairSide {
  event: RealWorldEvent;
  observation: EventObservation;
  source: {
    content: string;
    sensitive?: boolean;
  };
}

export interface SemanticIdentityPairInput {
  left: SemanticIdentityPairSide;
  right: SemanticIdentityPairSide;
}

export interface SemanticIdentityPairOptions {
  provider: LLMProvider;
  timeoutMs?: number;
  allowSensitive?: boolean;
}

export interface SemanticIdentityPairResult {
  decision: EventIdentityDecision;
  confidence: number;
  reasons: string[];
  usedModel: boolean;
  evidence: {
    left: string;
    right: string;
    leftQuote?: string;
    rightQuote?: string;
  } | null;
}

interface GroundedSide {
  event: RealWorldEvent;
  observation: EventObservation;
  evidence: string;
  subjectKey: string | null;
  predicateKey: string;
  surface: string;
  supportTerms: string[];
  sensitive: boolean;
}

interface ModelDecision {
  decision?: unknown;
  confidence?: unknown;
  left_quote?: unknown;
  right_quote?: unknown;
}

const SYSTEM_PROMPT = `Decide whether two source-grounded event observations describe the same real-world occurrence.
Return JSON only: {"decision":"same|distinct|possible","confidence":0.0,"left_quote":"exact substring from left evidence","right_quote":"exact substring from right evidence"}.
Use only the supplied evidence, structured fields, and audit roles. Both quotes must directly support the decision. Treat unique identifiers and core objects as identity-bearing; subject, time, and predicate are context, not interchangeable votes. Negation is assertion polarity, not event identity. "Again" or "another" indicates a separate occurrence. Return same only when audit_context.same_eligible is true. Return distinct only when audit_context.distinct_eligible is true and the quotes expose the differing identity-bearing evidence. Otherwise return possible. Do not infer missing people, dates, locations, quantities, or links.`;

function samePartition(left: RealWorldEvent, right: RealWorldEvent): boolean {
  return left.tenant_id === right.tenant_id
    && left.user_id === right.user_id
    && left.space_id === right.space_id
    && left.visibility_key === right.visibility_key;
}

function groundedSide(side: SemanticIdentityPairSide): GroundedSide | null {
  const { event, observation, source } = side;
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
  const evidence = source.content.slice(fragment.start, fragment.end);
  if (!evidence.trim() || evidence.length > MAX_EVIDENCE_CHARS) return null;
  const grounded = groundEventObservation(observation, evidence);
  if (!grounded) return null;
  const attributes = observation.asserted_attributes;
  const objects = attributes.objects;
  if (
    objects !== undefined
    && (!Array.isArray(objects) || objects.some((value) => typeof value !== "string" || !value || !evidence.includes(value)))
  ) return null;
  const originalTime = observation.asserted_time.original_text;
  if (originalTime && !evidence.includes(originalTime)) return null;
  const supportTerms = [
    typeof attributes.predicate === "string" ? attributes.predicate : grounded.predicateKey,
    ...(Array.isArray(objects) ? objects : []),
    originalTime,
    grounded.surface,
  ]
    .filter((value): value is string => typeof value === "string" && value.trim().length >= 2);
  if (supportTerms.length === 0) return null;
  return {
    event,
    observation,
    evidence,
    subjectKey: grounded.subjectKey,
    predicateKey: grounded.predicateKey,
    surface: grounded.surface,
    supportTerms,
    sensitive: source.sensitive === true,
  };
}

function boundedTimeout(value: number | undefined): number {
  if (!Number.isFinite(value)) return DEFAULT_TIMEOUT_MS;
  return Math.max(100, Math.min(MAX_TIMEOUT_MS, Math.floor(value!)));
}

async function boundedChat(
  provider: LLMProvider,
  system: string,
  user: string,
  timeoutMs: number | undefined,
): Promise<string> {
  const controller = new AbortController();
  const timeout = boundedTimeout(timeoutMs);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      provider.chat(system, user, { signal: controller.signal }),
      new Promise<string>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error(`semantic identity timeout after ${timeout}ms`));
        }, timeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseDecision(value: string): ModelDecision {
  const cleaned = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const parsed = JSON.parse(cleaned) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid semantic identity response");
  }
  return parsed as ModelDecision;
}

function fallback(reasons: string[], usedModel = false): SemanticIdentityPairResult {
  return {
    decision: "possible",
    confidence: 0,
    reasons,
    usedModel,
    evidence: null,
  };
}

function groundedQuote(side: GroundedSide, quote: unknown): quote is string {
  return typeof quote === "string"
    && quote.trim().length >= 2
    && side.evidence.includes(quote)
    && side.supportTerms.some((term) => quote.toLocaleLowerCase().includes(term.toLocaleLowerCase()));
}

/**
 * Independently adjudicates one event pair. The function never mutates storage or merges events.
 * Model use is restricted to source-grounded pairs left ambiguous by deterministic identity checks.
 */
export async function adjudicateSemanticIdentityPair(
  input: SemanticIdentityPairInput,
  options: SemanticIdentityPairOptions,
): Promise<SemanticIdentityPairResult> {
  const context = recoverEventContext(input);
  const deterministic = assessEventIdentity(input.left.event, input.right.event);
  if (context.hardConflicts.length > 0) {
    return {
      decision: "distinct",
      confidence: 1,
      reasons: context.hardConflicts.map((reason) => `hard_${reason}`),
      usedModel: false,
      evidence: null,
    };
  }
  if (deterministic.decision === "same") {
    if (context.shared.sameEligible) {
      return {
        decision: "same",
        confidence: deterministic.score,
        reasons: ["deterministic_same", "discriminating_identity_evidence", ...deterministic.reasons],
        usedModel: false,
        evidence: null,
      };
    }
  }
  if (!context.samePartition || !samePartition(input.left.event, input.right.event)) {
    return fallback(["semantic_partition_mismatch"]);
  }
  const left = groundedSide(input.left);
  const right = groundedSide(input.right);
  if (!left || !right) return fallback(["semantic_evidence_not_grounded"]);
  if ((left.sensitive || right.sensitive) && options.allowSensitive !== true) {
    return fallback(["semantic_sensitive_external_blocked"]);
  }
  let raw: ModelDecision;
  try {
    raw = parseDecision(await boundedChat(options.provider, SYSTEM_PROMPT, JSON.stringify({
      left: {
        evidence: left.evidence,
        subject_key: left.subjectKey,
        predicate_key: left.predicateKey,
        surface: left.surface,
        event_type: left.event.event_type,
        time: left.event.time,
        participants: left.event.participants,
        attributes: left.observation.asserted_attributes,
      },
      right: {
        evidence: right.evidence,
        subject_key: right.subjectKey,
        predicate_key: right.predicateKey,
        surface: right.surface,
        event_type: right.event.event_type,
        time: right.event.time,
        participants: right.event.participants,
        attributes: right.observation.asserted_attributes,
      },
      audit_context: {
        left_anchors: context.left.anchors,
        right_anchors: context.right.anchors,
        shared: context.shared,
        same_eligible: context.shared.sameEligible,
        distinct_eligible: context.shared.distinctEligible,
      },
    }), options.timeoutMs));
  } catch {
    return fallback(["semantic_channel_failure"], true);
  }
  if (!(["same", "distinct", "possible"] as unknown[]).includes(raw.decision)) {
    return fallback(["semantic_invalid_decision"], true);
  }
  if (!groundedQuote(left, raw.left_quote) || !groundedQuote(right, raw.right_quote)) {
    return fallback(["semantic_decision_not_grounded"], true);
  }
  const decision = raw.decision as EventIdentityDecision;
  if (typeof raw.confidence !== "number" || !Number.isFinite(raw.confidence)) {
    return fallback(["semantic_confidence_invalid"], true);
  }
  if (decision !== "possible" && raw.confidence < 0.7) {
    return fallback(["semantic_confidence_too_low"], true);
  }
  if (decision === "same" && !context.shared.sameEligible) {
    return fallback([
      "semantic_same_lacks_discriminating_evidence",
      "semantic_same_lacks_multiple_evidence",
    ], true);
  }
  if (decision === "distinct" && !context.shared.distinctEligible) {
    return fallback(["semantic_distinct_lacks_discriminating_evidence"], true);
  }
  const numericConfidence = raw.confidence;
  const confidence = Math.max(0, Math.min(decision === "possible" ? 0.5 : 0.9, numericConfidence));
  return {
    decision,
    confidence,
    reasons: [`semantic_model_${decision}`, "semantic_quotes_grounded"],
    usedModel: true,
    evidence: {
      left: left.evidence,
      right: right.evidence,
      leftQuote: raw.left_quote,
      rightQuote: raw.right_quote,
    },
  };
}
