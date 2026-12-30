import { assessEventIdentity } from "./real-world-event-alpha29.js";
import {
  adjudicateSemanticIdentityPair,
  type SemanticIdentityPairInput,
  type SemanticIdentityPairResult,
} from "./real-world-event-alpha31.js";
import { recoverEventContext, type RecoveredEventContext } from "./real-world-event-context.js";
import { groundEventObservation } from "./real-world-event-grounding.js";
import type { EventIdentityDecision, LLMProvider } from "./types.js";

export const REAL_WORLD_EVENT_ALPHA32_VERSION = "0.7.5-alpha.32";
export const REAL_WORLD_EVENT_ALPHA33_VERSION = "0.7.5-alpha.33";
export const REAL_WORLD_EVENT_ALPHA34_VERSION = "0.7.5-alpha.34";

const MAX_EVIDENCE_CHARS = 4_000;

export type SemanticIdentityGateClass =
  | "hard_conflict"
  | "information_insufficient"
  | "soft_difference"
  | "compatible";

export type SemanticIdentityAdjudicationMode = "diagnostic" | "adjudicate";

export interface SemanticIdentityGateDiagnostic {
  classification: SemanticIdentityGateClass;
  modelEligible: boolean;
  codes: string[];
  deterministicDecision: EventIdentityDecision;
  grounding: {
    leftTrusted: boolean;
    rightTrusted: boolean;
    leftSubjectKey: string | null;
    rightSubjectKey: string | null;
    leftPredicateKey: string | null;
    rightPredicateKey: string | null;
  };
  context: RecoveredEventContext;
}

export interface SemanticIdentityAdjudicationOptions {
  mode?: SemanticIdentityAdjudicationMode;
  provider?: LLMProvider;
  timeoutMs?: number;
  allowSensitive?: boolean;
}

export interface SemanticIdentityAdjudicationResult extends SemanticIdentityPairResult {
  diagnostic: SemanticIdentityGateDiagnostic;
}

interface GateSide {
  subjectKey: string | null;
  predicateKey: string;
}

function sourceEvidence(side: SemanticIdentityPairInput["left"]): string | null {
  const fragment = side.observation.source_fragment;
  if (
    fragment === null
    || !Number.isInteger(fragment.start)
    || !Number.isInteger(fragment.end)
    || fragment.start < 0
    || fragment.end <= fragment.start
    || fragment.end > side.source.content.length
  ) return null;
  const evidence = side.source.content.slice(fragment.start, fragment.end);
  return evidence.trim() && evidence.length <= MAX_EVIDENCE_CHARS ? evidence : null;
}

function gateSide(side: SemanticIdentityPairInput["left"]): GateSide | null {
  const evidence = sourceEvidence(side);
  if (!evidence) return null;
  if (
    side.event.tenant_id !== side.observation.tenant_id
    || side.event.user_id !== side.observation.user_id
    || side.event.space_id !== side.observation.space_id
    || side.event.visibility_key !== side.observation.visibility_key
    || side.observation.retracted_at !== null
    || side.observation.asserted_event_type !== side.event.event_type
  ) return null;
  const grounded = groundEventObservation(side.observation, evidence);
  return grounded ? { subjectKey: grounded.subjectKey, predicateKey: grounded.predicateKey } : null;
}

function grounding(left: GateSide | null, right: GateSide | null): SemanticIdentityGateDiagnostic["grounding"] {
  return {
    leftTrusted: left !== null,
    rightTrusted: right !== null,
    leftSubjectKey: left?.subjectKey ?? null,
    rightSubjectKey: right?.subjectKey ?? null,
    leftPredicateKey: left?.predicateKey ?? null,
    rightPredicateKey: right?.predicateKey ?? null,
  };
}

/** Classifies hard conflicts, evidence gaps, and reviewable soft differences without model use. */
export function diagnoseSemanticIdentityPair(
  input: SemanticIdentityPairInput,
): SemanticIdentityGateDiagnostic {
  const context = recoverEventContext(input);
  const deterministic = assessEventIdentity(input.left.event, input.right.event);
  const left = gateSide(input.left);
  const right = gateSide(input.right);
  const grounded = grounding(left, right);
  if (context.hardConflicts.length > 0) {
    return {
      classification: "hard_conflict",
      modelEligible: false,
      codes: context.hardConflicts.map((reason) => `hard_${reason}`),
      deterministicDecision: "distinct",
      grounding: grounded,
      context,
    };
  }
  if (!left || !right) {
    return {
      classification: "information_insufficient",
      modelEligible: false,
      codes: ["insufficient_untrusted_evidence"],
      deterministicDecision: deterministic.decision,
      grounding: grounded,
      context,
    };
  }
  if (deterministic.decision === "same") {
    if (context.shared.sameEligible) {
      return {
        classification: "compatible",
        modelEligible: false,
        codes: ["compatible_deterministic_same", "discriminating_identity_evidence"],
        deterministicDecision: "same",
        grounding: grounded,
        context,
      };
    }
  }

  const codes: string[] = [];
  const exactTime = context.shared.time;
  const leftSubjectKey = context.left.subjectKey ?? left.subjectKey;
  const rightSubjectKey = context.right.subjectKey ?? right.subjectKey;
  const subjectsKnown = leftSubjectKey !== null && rightSubjectKey !== null;
  const subjectMatch = subjectsKnown && leftSubjectKey === rightSubjectKey;
  const predicateMatch = context.left.predicateKey === context.right.predicateKey;
  if (!subjectsKnown) codes.push("insufficient_subject");
  else if (!subjectMatch) codes.push("soft_subject_difference");
  else codes.push("subject_match");
  if (!predicateMatch) codes.push("soft_predicate_difference");
  else codes.push("predicate_match");
  if (!context.left.timeKey || !context.right.timeKey) codes.push("insufficient_time");
  else if (exactTime) codes.push("exact_time_match");
  else codes.push("soft_time_overlap");
  if (context.shared.uniqueIdentifierMatch) codes.push("unique_identifier_match");
  if (context.shared.coreObjectMatch) codes.push("core_object_match");
  if (context.shared.coreObjectConflict) codes.push("soft_core_object_difference");
  if (context.shared.polarityDifference) codes.push("soft_polarity_difference");
  if (context.shared.exactRepetition) codes.push("exact_statement_repetition");
  if (context.shared.explicitRepetition) codes.push("soft_explicit_repetition");
  if (context.shared.explicitDistinct) codes.push("soft_explicit_distinct_occurrence");
  if (context.shared.pairedReference) codes.push("paired_source_reference");
  for (const reason of deterministic.reasons) {
    if (reason === "identity_anchor_mismatch" || reason === "state_transition_requires_review") {
      codes.push(`soft_${reason}`);
    } else if (reason === "identity_anchor_missing") {
      codes.push("insufficient_identity_anchor");
    } else if (reason === "negated_observation") {
      codes.push("soft_negated_observation");
    }
  }
  const hasSoftDifference = codes.some((code) => code.startsWith("soft_"));
  const modelEligible = (context.shared.sameEligible || context.shared.distinctEligible)
    && !(subjectsKnown && !subjectMatch);
  return {
    classification: hasSoftDifference ? "soft_difference" : "information_insufficient",
    modelEligible,
    codes: [...new Set(codes)],
    deterministicDecision: "possible",
    grounding: grounded,
    context,
  };
}

function withDiagnostic(
  diagnostic: SemanticIdentityGateDiagnostic,
  pair: SemanticIdentityPairResult,
): SemanticIdentityAdjudicationResult {
  return { ...pair, diagnostic };
}

/** Runs the gate and optionally one bounded alpha.31 semantic review. It never mutates storage. */
export async function adjudicateSemanticIdentityPairWithDiagnostics(
  input: SemanticIdentityPairInput,
  options: SemanticIdentityAdjudicationOptions = {},
): Promise<SemanticIdentityAdjudicationResult> {
  const diagnostic = diagnoseSemanticIdentityPair(input);
  const deterministic = assessEventIdentity(input.left.event, input.right.event);
  if (diagnostic.classification === "hard_conflict" || diagnostic.classification === "compatible") {
    return withDiagnostic(diagnostic, {
      decision: diagnostic.classification === "hard_conflict" ? "distinct" : "same",
      confidence: diagnostic.classification === "hard_conflict" ? 1 : deterministic.score,
      reasons: diagnostic.codes,
      usedModel: false,
      evidence: null,
    });
  }
  if (options.mode !== "adjudicate") {
    return withDiagnostic(diagnostic, {
      decision: "possible",
      confidence: deterministic.score,
      reasons: diagnostic.codes,
      usedModel: false,
      evidence: null,
    });
  }
  if (!diagnostic.modelEligible || !options.provider) {
    return withDiagnostic(diagnostic, {
      decision: "possible",
      confidence: deterministic.score,
      reasons: [...diagnostic.codes, diagnostic.modelEligible ? "provider_unavailable" : "model_ineligible"],
      usedModel: false,
      evidence: null,
    });
  }
  const pair = await adjudicateSemanticIdentityPair(input, {
    provider: options.provider,
    timeoutMs: options.timeoutMs,
    allowSensitive: options.allowSensitive,
  });
  return withDiagnostic(diagnostic, {
    ...pair,
    reasons: [...diagnostic.codes, ...pair.reasons],
  });
}
