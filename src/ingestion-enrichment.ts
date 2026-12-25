import { buildDerived } from "./analyzer.js";
import { canonicalJson, inferControlledAssertions } from "./claims.js";
import type { Memory, MemorySource, ScenarioProfile } from "./types.js";

export interface IngestionEnrichmentInput {
  content: string;
  analyzedDerived: Memory[];
  scope: string;
  originAgent?: string;
  archivalId: string;
  archivalSource?: MemorySource;
  visibility: Memory["visibility"];
  contentDate?: string;
  profile?: ScenarioProfile;
}

/** Apply deterministic assertions and common ingest metadata before extraction is cached. */
export function enrichIngestionDerived(input: IngestionEnrichmentInput): Memory[] {
  const deterministicAllowed =
    !input.profile?.exclude?.layers?.includes("personal_semantic") &&
    (input.profile?.utteranceMode === undefined || input.profile.utteranceMode === "literal");
  const deterministicCandidates = deterministicAllowed
    ? inferControlledAssertions(input.content).map((candidate) => buildDerived({
        layer: "personal_semantic",
        content: input.content,
        type: "user",
        source: {
          authoritative: false,
          origin: "deterministic-controlled-claim",
          chain_depth: 1,
          extractor: "deterministic_normalizer",
        },
        subject: candidate.subject,
        predicate: candidate.predicate,
        object: candidate.object,
        context_dimensions: candidate.contextDimensions,
        utterance_mode: candidate.utteranceMode,
        specificity: candidate.specificity,
        trust_tier: candidate.trustTier,
        event_at: input.contentDate,
        valid_from: input.contentDate,
      }, input.scope, input.originAgent, input.archivalId, 1, input.profile))
    : [];
  const existingAssertionKeys = new Set(
    input.analyzedDerived
      .map(stableAssertionKey)
      .filter((key): key is string => key !== null),
  );
  const deterministic = deterministicCandidates.filter((memory) => {
    const key = stableAssertionKey(memory);
    if (!key || existingAssertionKeys.has(key)) return false;
    existingAssertionKeys.add(key);
    return true;
  });

  return [...deterministic, ...input.analyzedDerived].map((memory) => ({
    ...memory,
    visibility: input.visibility,
    archival_ref: input.archivalId,
    generation: 1,
    event_at: memory.event_at ?? input.contentDate,
    source: input.archivalSource
      ? {
          ...memory.source,
          speaker_id: input.archivalSource.speaker_id,
          subject_id: input.archivalSource.subject_id,
          conversation_id: input.archivalSource.conversation_id,
          source_message_id: input.archivalSource.source_message_id,
        }
      : memory.source,
  }));
}

function stableAssertionKey(memory: Memory): string | null {
  if (!memory.predicate || memory.object_json === undefined) return null;
  return canonicalJson({
    subject_id: memory.subject_id ?? "user:self",
    predicate: memory.predicate,
    object: memory.object_json,
    context_dimensions: memory.context_dimensions ?? {},
  });
}
