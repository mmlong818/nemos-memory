import { deriveEventRelations } from "./real-world-event-alpha33.js";
import { groundEventObservation } from "./real-world-event-grounding.js";
import type { SemanticIdentityPairInput, SemanticIdentityPairSide } from "./real-world-event-alpha31.js";
import type {
  EventRelation,
  EventRelationDerivation,
  EventRelationEvidence,
  LLMProvider,
  StatementRelation,
} from "./types.js";

export const REAL_WORLD_EVENT_ALPHA34_VERSION = "0.7.5-alpha.34";

const DEFAULT_TIMEOUT_MS = 1_500;
const MAX_TIMEOUT_MS = 5_000;
const MAX_EVIDENCE_CHARS = 4_000;

export interface EventRelationAdjudicationOptions {
  provider: LLMProvider;
  timeoutMs?: number;
  allowSensitive?: boolean;
}

interface GroundedRelationSide {
  side: "left" | "right";
  value: SemanticIdentityPairSide;
  excerpt: string;
  supportTerms: string[];
  sensitive: boolean;
}

interface ModelProposal {
  statement_relation?: unknown;
  event_relation?: unknown;
  left_quote?: unknown;
  right_quote?: unknown;
}

const SYSTEM_PROMPT = `Propose semantic relations between two separately sourced, grounded event statements.
Return JSON only: {"statement_relation":"supports|negates|corrects|withdraws|updates|unknown","event_relation":"causes|caused_by|precedes|follows|cancels|cancelled_by|replaces|replaced_by|unknown","left_quote":"exact substring from left evidence","right_quote":"exact substring from right evidence"}.
Relation direction is always left event relative to right event. Use both source excerpts independently. Quotes must be exact substrings and must directly support the proposed direction. Do not infer missing referents, people, dates, or causal links. Use unknown when evidence is insufficient.`;

const STATEMENT_RELATIONS = new Set<StatementRelation>([
  "supports", "negates", "corrects", "withdraws", "updates", "unknown",
]);
const EVENT_RELATIONS = new Set<EventRelation>([
  "causes", "caused_by", "precedes", "follows", "cancels", "cancelled_by",
  "replaces", "replaced_by", "unknown",
]);

function appendReason(base: EventRelationDerivation, reason: string): EventRelationDerivation {
  return { ...base, reasons: [...new Set([...base.reasons, reason])] };
}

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

function groundedSide(
  side: "left" | "right",
  value: SemanticIdentityPairSide,
): GroundedRelationSide | null {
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
  const originalTime = observation.asserted_time.original_text;
  const supportTerms = [
    typeof observation.asserted_attributes.predicate === "string"
      ? observation.asserted_attributes.predicate
      : grounded.predicateKey,
    grounded.surface,
    event.event_type,
    ...objects,
    ...event.participants.map((participant) => participant.entity_id),
    originalTime,
  ].filter((item): item is string => typeof item === "string" && item.trim().length >= 2);
  if (supportTerms.length === 0) return null;
  return { side, value, excerpt, supportTerms, sensitive: source.sensitive === true };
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
          reject(new Error(`event relation timeout after ${timeout}ms`));
        }, timeout);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function parseProposal(value: string): ModelProposal {
  const cleaned = value.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  const parsed = JSON.parse(cleaned) as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("invalid event relation response");
  }
  return parsed as ModelProposal;
}

function groundedQuote(side: GroundedRelationSide, quote: unknown): quote is string {
  return typeof quote === "string"
    && quote.trim().length >= 2
    && side.excerpt.includes(quote)
    && side.supportTerms.some((term) => quote.toLocaleLowerCase().includes(term.toLocaleLowerCase()));
}

function statementSignal(text: string): StatementRelation {
  if (/\b(?:withdraw|retract|rescind|take back)\b|撤回|收回/iu.test(text)) return "withdraws";
  if (/\b(?:correct|correction|amend|clarif(?:y|ies|ied))\b|更正|纠正|澄清/iu.test(text)) return "corrects";
  if (/\b(?:update|revise|reschedule|postpone|latest)\b|更新|修订|改期|延期/iu.test(text)) return "updates";
  if (/\b(?:deny|denies|denied|dispute|contradict|incorrect|false|not|never)\b|否认|不实|错误|并未|没有|从未/iu.test(text)) return "negates";
  if (/\b(?:confirm|confirmed|corroborate|agrees? with|is true)\b|确认|证实|属实/iu.test(text)) return "supports";
  return "unknown";
}

function eventSignalForSide(text: string): { selfToOther: EventRelation; otherToSelf: EventRelation } | null {
  if (/\b(?:was|were|is|are)?\s*(?:caused|triggered) by\b|\b(?:due to|because of|attributable to|resulted from)\b|由.{1,80}(?:导致|造成|引发)/iu.test(text)) {
    return { selfToOther: "caused_by", otherToSelf: "causes" };
  }
  if (/\b(?:caused|triggered|led to|resulted in|was responsible for)\b|导致|造成|引发|促使/iu.test(text)) {
    if (/^\s*(?:(?:that|this|it)\s+(?:caused|triggered|led to|resulted in|was responsible for)|(?:这|那|上述|此前|前述)(?:导致|造成|引发|促使))/iu.test(text)) {
      return { selfToOther: "caused_by", otherToSelf: "causes" };
    }
    return { selfToOther: "causes", otherToSelf: "caused_by" };
  }
  if (/\b(?:was|were|is|are)?\s*(?:replaced|superseded) by\b|被.{1,80}(?:替代|取代|代替)/iu.test(text)) {
    return { selfToOther: "replaced_by", otherToSelf: "replaces" };
  }
  if (/\b(?:replace|replaced|supersede|superseded|in place of)\b|替代|取代|代替/iu.test(text)) {
    if (/^\s*(?:(?:that|this|it)\s+(?:replace|replaced|supersede|superseded)|(?:这|那|上述|此前|前述)(?:替代|取代|代替))/iu.test(text)) {
      return { selfToOther: "replaced_by", otherToSelf: "replaces" };
    }
    return { selfToOther: "replaces", otherToSelf: "replaced_by" };
  }
  if (/\b(?:was|were|is|are)?\s*cancelled by\b|被.{1,80}取消/iu.test(text)) {
    return { selfToOther: "cancelled_by", otherToSelf: "cancels" };
  }
  if (/\b(?:cancel|cancelled|canceled|called off)\b|取消|作废/iu.test(text)) {
    if (/^\s*(?:(?:that|this|it)\s+(?:cancel|cancelled|canceled|called off)|(?:这|那|上述|此前|前述)(?:取消|作废))/iu.test(text)) {
      return { selfToOther: "cancelled_by", otherToSelf: "cancels" };
    }
    return { selfToOther: "cancels", otherToSelf: "cancelled_by" };
  }
  return null;
}

function independentlyVerifiedEventRelation(
  leftQuote: string,
  rightQuote: string,
  proposed: EventRelation,
): boolean {
  if (proposed === "unknown") return true;
  const leftSignal = eventSignalForSide(leftQuote);
  if (leftSignal?.selfToOther === proposed) return true;
  const rightSignal = eventSignalForSide(rightQuote);
  if (rightSignal?.otherToSelf === proposed) return true;
  return false;
}

function independentlyVerifiedStatementRelation(
  leftQuote: string,
  proposed: StatementRelation,
): boolean {
  return proposed === "unknown" || statementSignal(leftQuote) === proposed;
}

function quoteEvidence(
  side: GroundedRelationSide,
  quote: string,
  code: string,
): EventRelationEvidence {
  const fragment = side.value.observation.source_fragment!;
  const offset = side.excerpt.indexOf(quote);
  return {
    side: side.side,
    source_id: side.value.observation.source_memory_id,
    start: fragment.start + offset,
    end: fragment.start + offset + quote.length,
    excerpt: quote,
    code,
  };
}

/**
 * Requests a semantic relation proposal, then independently verifies its
 * direction and both exact source quotes before returning it.
 */
export async function adjudicateEventRelations(
  pair: SemanticIdentityPairInput,
  options: EventRelationAdjudicationOptions,
): Promise<EventRelationDerivation> {
  const deterministic = deriveEventRelations(pair);
  if (deterministic.statementRelation !== "unknown" || deterministic.eventRelation !== "unknown") {
    return deterministic;
  }
  if (!samePartition(pair)) return deterministic;
  const left = groundedSide("left", pair.left);
  const right = groundedSide("right", pair.right);
  if (!left || !right) return deterministic;
  if ((left.sensitive || right.sensitive) && options.allowSensitive !== true) {
    return appendReason(deterministic, "semantic_relation_sensitive_external_blocked");
  }

  let proposal: ModelProposal;
  try {
    proposal = parseProposal(await boundedChat(options.provider, SYSTEM_PROMPT, JSON.stringify({
      direction: "left_relative_to_right",
      left: {
        evidence: left.excerpt,
        event_type: left.value.event.event_type,
        time: left.value.event.time,
        participants: left.value.event.participants,
        attributes: left.value.observation.asserted_attributes,
      },
      right: {
        evidence: right.excerpt,
        event_type: right.value.event.event_type,
        time: right.value.event.time,
        participants: right.value.event.participants,
        attributes: right.value.observation.asserted_attributes,
      },
    }), options.timeoutMs));
  } catch {
    return appendReason(deterministic, "semantic_relation_channel_failure");
  }

  if (
    typeof proposal.statement_relation !== "string"
    || !STATEMENT_RELATIONS.has(proposal.statement_relation as StatementRelation)
    || typeof proposal.event_relation !== "string"
    || !EVENT_RELATIONS.has(proposal.event_relation as EventRelation)
    || !groundedQuote(left, proposal.left_quote)
    || !groundedQuote(right, proposal.right_quote)
  ) return appendReason(deterministic, "semantic_relation_proposal_not_grounded");

  const statement = proposal.statement_relation as StatementRelation;
  const event = proposal.event_relation as EventRelation;
  if (
    !independentlyVerifiedStatementRelation(proposal.left_quote, statement)
    || !independentlyVerifiedEventRelation(proposal.left_quote, proposal.right_quote, event)
  ) return appendReason(deterministic, "semantic_relation_direction_not_verified");
  if (statement === "unknown" && event === "unknown") {
    return appendReason(deterministic, "semantic_relation_model_unknown");
  }

  return {
    statementRelation: statement,
    eventRelation: event,
    evidence: [
      quoteEvidence(left, proposal.left_quote, "semantic_relation_left_quote"),
      quoteEvidence(right, proposal.right_quote, "semantic_relation_right_quote"),
    ],
    reasons: [
      `semantic_relation_${statement}`,
      `semantic_relation_${event}`,
      "semantic_relation_quotes_grounded",
      "semantic_relation_independently_verified",
    ],
  };
}
