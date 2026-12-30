import { createHash } from "node:crypto";
import { canonicalJson } from "./claims.js";
import type { Storage } from "./storage.js";
import type {
  EventObservation,
  EventIdentityAssessment,
  EventMetadata,
  EventTime,
  LLMProvider,
  LogLevel,
  Memory,
  NemosConfig,
  RealWorldEventOperation,
  RealWorldEvent,
  RealWorldEventMode,
} from "./types.js";
import {
  RealWorldEventShadowAudit,
  buildCandidateEvent,
  buildIdentityAssessments,
  eventRevision,
  trustedAccessForMemory,
} from "./real-world-event-alpha29.js";
import {
  REAL_WORLD_EVENT_ALPHA30_VERSION,
  extractSemanticEventCandidates,
} from "./real-world-event-alpha30.js";
import {
  type SemanticIdentityPairSide,
} from "./real-world-event-alpha31.js";
import {
  REAL_WORLD_EVENT_ALPHA32_VERSION,
  adjudicateSemanticIdentityPairWithDiagnostics,
  type SemanticIdentityAdjudicationMode,
} from "./real-world-event-alpha32.js";
import {
  buildEventRelationAudit,
  deriveEventRelations,
} from "./real-world-event-alpha33.js";
import {
  REAL_WORLD_EVENT_ALPHA34_VERSION,
  adjudicateEventRelations,
} from "./real-world-event-alpha34.js";
import { nowIso } from "./utils/id.js";
import { visibilityKey } from "./visibility.js";
import { observeStatementShadow } from "./statement-shadow-audit.js";
import { resolveStatementReviewPolicy, StatementReviewWorker } from "./statement-review-worker.js";

export const REAL_WORLD_EVENT_SCHEMA_VERSION = 1;
export const REAL_WORLD_EVENT_EXTRACTOR_VERSION = "0.7.5-alpha.28";
export const DEFAULT_REAL_WORLD_EVENT_RESOLVER_VERSION = "identity-shadow-v2";

const MAX_RELATION_PAIRS_PER_WRITE = 4;

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function relationPairBudget(value: number | undefined): number {
  if (!Number.isFinite(value)) return 1;
  return Math.max(0, Math.min(MAX_RELATION_PAIRS_PER_WRITE, Math.floor(value!)));
}

function observedTime(memory: Memory): EventTime {
  const value = memory.event_at ?? memory.valid_at ?? null;
  return {
    start: value,
    end: value,
    precision: "unknown",
    timezone: null,
    resolution: value === null ? "unknown" : "contextual",
    confidence: value === null ? 0 : 0.5,
  };
}

export function resolveRealWorldEventMode(config: NemosConfig): RealWorldEventMode {
  return config.features?.realWorldEvents?.mode ?? "off";
}

export class RealWorldEventShadowObserver {
  readonly mode: RealWorldEventMode;
  private readonly resolverVersion: string;
  private readonly audit: RealWorldEventShadowAudit;
  private readonly config: NemosConfig;
  private readonly statementWorker?: StatementReviewWorker;

  constructor(
    private readonly storage: Storage,
    config: NemosConfig,
    private readonly llm: LLMProvider,
    private readonly log: (level: LogLevel, msg: string, meta?: Record<string, unknown>) => void,
  ) {
    this.config = config;
    this.mode = resolveRealWorldEventMode(config);
    this.resolverVersion = config.features?.realWorldEvents?.resolverVersion
      ?? DEFAULT_REAL_WORLD_EVENT_RESOLVER_VERSION;
    const statements = config.features?.realWorldEvents?.semanticStatements;
    const statementMode = statements?.mode;
    if (this.mode === "shadow" && statements?.mode === "llm") {
      const policy = resolveStatementReviewPolicy(config.llm, llm.modelId, statements.providerPolicyId);
      this.statementWorker = new StatementReviewWorker(storage, config.tenantId || "default", statements, llm, policy,
        (message) => this.warnShadow(message));
      this.statementWorker.wake();
    }
    this.audit = new RealWorldEventShadowAudit(storage, this.resolverVersion,
      statementMode === "local" || statementMode === "llm", () => this.statementWorker?.flush() ?? Promise.resolve());
  }

  auditSurface(): RealWorldEventShadowAudit {
    if (this.mode !== "shadow") {
      throw new Error("[nemos real-world-events] shadow audit requires mode='shadow'");
    }
    return this.audit;
  }

  private warnShadow(message: string, meta?: Record<string, unknown>): void {
    try {
      this.log("warn", message, meta);
    } catch {
      // A caller-supplied logger must not fail an already committed write.
    }
  }

  /** Called inside archival append. The storage savepoint keeps job failures out of the source transaction. */
  reserveStatementReview(tenantId: string, userId: string, memory: Memory, event: EventMetadata): void {
    try {
      this.statementWorker?.reserve(tenantId, userId, memory, event);
    } catch {
      this.warnShadow("[nemos statement-shadow] queue reservation failed");
    }
  }

  stopStatementReviews(): Promise<void> | undefined {
    return this.statementWorker?.stop();
  }

  async observeCommitted(tenantId: string, userId: string, memory: Memory): Promise<void> {
    if (this.mode !== "shadow") return;
    const statements = this.config.features?.realWorldEvents?.semanticStatements;
    if (memory.layer === "archival" && statements?.mode === "llm") this.statementWorker?.wake();
    if (memory.layer === "archival" && statements?.mode === "local") {
      try {
        await observeStatementShadow(this.storage, trustedAccessForMemory(tenantId, userId, memory),
          memory, statements, this.llm);
      } catch {
        this.warnShadow("[nemos statement-shadow] analysis failed");
      }
    }
    try {
      const semanticConfig = this.config.features?.realWorldEvents?.semanticExtraction;
      const extraction = await extractSemanticEventCandidates(memory, {
        tenantId,
        userId,
        spaceId: memory.scope,
        visibilityKey: visibilityKey(memory, userId),
      }, {
        ...(semanticConfig?.mode === "llm"
          ? { provider: semanticConfig.provider ?? this.llm }
          : {}),
        timeoutMs: semanticConfig?.timeoutMs,
        allowSensitive: semanticConfig?.allowSensitive,
      });
      const sourceWriteEventId = memory.archival_ref ?? memory.id;
      const idempotencyKey = digest({
        tenant_id: tenantId,
        user_id: userId,
        source_memory_id: memory.id,
        source_write_event_id: sourceWriteEventId,
        extractor_version: REAL_WORLD_EVENT_EXTRACTOR_VERSION,
      });
      const observationId = `rwo:${idempotencyKey}`;
      const createdAt = memory.created_at;
      const partition = visibilityKey(memory, userId);
      const observation: EventObservation = {
        id: observationId,
        tenant_id: tenantId,
        user_id: userId,
        space_id: memory.scope,
        visibility_key: partition,
        source_memory_id: memory.id,
        source_write_event_id: sourceWriteEventId,
        source_fragment: null,
        direction: "supports",
        asserted_event_type: "other",
        asserted_time: observedTime(memory),
        asserted_participants: [],
        asserted_attributes: extraction.diagnostics.length > 0
          ? { semantic_extraction_diagnostics: extraction.diagnostics }
          : {},
        occurrence_ordinal: null,
        extractor: "nemos-source-shadow",
        extractor_version: REAL_WORLD_EVENT_EXTRACTOR_VERSION,
        source_trust_tier: memory.trust_tier ?? (memory.source.authoritative ? 2 : 1),
        idempotency_key: idempotencyKey,
        created_at: createdAt,
        retracted_at: null,
      };
      const operation: RealWorldEventOperation = {
        id: `rwo-op:${digest({ kind: "APPEND_OBSERVATION", observation_id: observationId })}`,
        tenant_id: tenantId,
        user_id: userId,
        space_id: memory.scope,
        visibility_key: partition,
        kind: "APPEND_OBSERVATION",
        observation_id: observationId,
        source_memory_id: memory.id,
        idempotency_key: `append:${idempotencyKey}`,
        resolver_version: this.resolverVersion,
        created_at: createdAt,
      };
      this.storage.insertRealWorldObservation(observation, operation);
      await this.observeCandidates(tenantId, userId, memory, extraction.candidates);
    } catch (error) {
      this.warnShadow("[nemos real-world-events] shadow observation failed", {
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async observeCandidates(
    tenantId: string,
    userId: string,
    memory: Memory,
    candidates: Awaited<ReturnType<typeof extractSemanticEventCandidates>>["candidates"],
  ): Promise<void> {
    if (candidates.length === 0) return;
    const access = trustedAccessForMemory(tenantId, userId, memory);
    const sourceWriteEventId = memory.archival_ref ?? memory.id;
    const eventSeq = this.storage.getEventMetadata(sourceWriteEventId)?.event_seq ?? 0;
    const identityConfig = this.config.features?.realWorldEvents?.semanticIdentity;
    const relationConfig = this.config.features?.realWorldEvents?.semanticRelations;
    const extractionConfig = this.config.features?.realWorldEvents?.semanticExtraction;
    const identityActive = identityConfig?.mode === "diagnostic" || identityConfig?.mode === "llm";
    const identityModelEnabled = identityConfig?.mode === "llm" && extractionConfig?.mode === "llm";
    let identityBudget = identityModelEnabled
      ? Math.max(0, Math.min(4, Math.floor(identityConfig.maxPairsPerWrite ?? 1)))
      : 0;
    let relationBudget = relationConfig?.mode === "llm"
      ? relationPairBudget(relationConfig.maxPairsPerWrite)
      : 0;
    for (const [index, candidate] of candidates.entries()) {
      const idempotencyKey = digest({
        tenant_id: tenantId,
        user_id: userId,
        source_memory_id: memory.id,
        source_write_event_id: sourceWriteEventId,
        fragment: candidate.fragment,
        event_type: candidate.eventType,
        action_key: candidate.actionKey,
        occurrence_ordinal: candidate.occurrenceOrdinal,
        extractor_version: REAL_WORLD_EVENT_ALPHA30_VERSION,
      });
      const observationId = `rwo:${idempotencyKey}`;
      const observation: EventObservation = {
        id: observationId,
        tenant_id: tenantId,
        user_id: userId,
        space_id: memory.scope,
        visibility_key: visibilityKey(memory, userId),
        source_memory_id: memory.id,
        source_write_event_id: sourceWriteEventId,
        source_fragment: candidate.fragment,
        direction: candidate.direction,
        asserted_event_type: candidate.eventType,
        asserted_time: candidate.time,
        asserted_participants: candidate.participants,
        asserted_attributes: {
          occurrence_state: candidate.occurrenceState,
          action_key: candidate.actionKey,
          predicate: candidate.predicate,
          subject: candidate.subject,
          objects: candidate.objects,
          quantity: candidate.quantity,
          aliases: candidate.aliases,
          extraction_channel: candidate.extractionChannel,
        },
        occurrence_ordinal: candidate.occurrenceOrdinal,
        extractor: candidate.extractionChannel === "llm"
          ? "nemos-structured-semantic-event-candidate"
          : "nemos-local-semantic-event-candidate",
        extractor_version: REAL_WORLD_EVENT_ALPHA30_VERSION,
        source_trust_tier: memory.trust_tier ?? 2,
        idempotency_key: idempotencyKey,
        created_at: memory.created_at,
        retracted_at: null,
      };
      const operation: RealWorldEventOperation = {
        id: `rwo-op:${digest({ kind: "APPEND_OBSERVATION", observation_id: observationId })}`,
        tenant_id: tenantId,
        user_id: userId,
        space_id: memory.scope,
        visibility_key: observation.visibility_key,
        kind: "APPEND_OBSERVATION",
        observation_id: observationId,
        source_memory_id: memory.id,
        idempotency_key: `append:${idempotencyKey}`,
        resolver_version: this.resolverVersion,
        created_at: memory.created_at,
        payload_json: canonicalJson({ candidate_index: index, occurrence_state: candidate.occurrenceState }),
      };
      const event = buildCandidateEvent(observation, candidate, eventSeq, this.resolverVersion);
      const existingEvents = this.storage.listRealWorldEvents(access);
      if (candidate.occurrenceState === "negated") {
        this.storage.insertRealWorldObservation(observation, operation);
        const relationResult = await this.observeRelations(
          access,
          memory,
          observation,
          event,
          existingEvents,
          relationBudget,
          relationConfig?.mode === "llm" ? extractionConfig?.provider ?? this.llm : undefined,
          relationConfig?.timeoutMs,
          extractionConfig?.allowSensitive,
        );
        relationBudget -= relationResult.modelCalls;
        continue;
      }
      let assessments = buildIdentityAssessments(
        existingEvents, event, this.resolverVersion,
      );
      if (identityActive) {
        const result = await this.adjudicatePossibleIdentities(
          access,
          memory,
          observation,
          event,
          existingEvents,
          assessments,
          identityBudget,
          identityModelEnabled ? extractionConfig?.provider ?? this.llm : undefined,
          identityConfig.mode === "llm" ? "adjudicate" : "diagnostic",
          identityConfig?.timeoutMs,
          extractionConfig?.allowSensitive,
        );
        assessments = result.assessments;
        identityBudget -= result.modelCalls;
      }
      this.storage.insertRealWorldEventCandidate({
        observation,
        operation,
        event,
        revision: eventRevision(event, operation.id),
        membership: {
          observation_id: observation.id,
          event_id: event.id,
          tenant_id: tenantId,
          user_id: userId,
          valid_from_op: operation.id,
          valid_to_op: null,
        },
        assessments,
        expected_event_revision: null,
      });
      const relationResult = await this.observeRelations(
        access,
        memory,
        observation,
        event,
        existingEvents,
        relationBudget,
        relationConfig?.mode === "llm" ? extractionConfig?.provider ?? this.llm : undefined,
        relationConfig?.timeoutMs,
        extractionConfig?.allowSensitive,
      );
      relationBudget -= relationResult.modelCalls;
    }
  }

  private async observeRelations(
    access: ReturnType<typeof trustedAccessForMemory>,
    memory: Memory,
    observation: EventObservation,
    candidate: RealWorldEvent,
    existingEvents: RealWorldEvent[],
    budget: number,
    provider: LLMProvider | undefined,
    timeoutMs: number | undefined,
    allowSensitive: boolean | undefined,
  ): Promise<{ modelCalls: number }> {
    const candidateSide: SemanticIdentityPairSide = {
      event: candidate,
      observation,
      source: { content: memory.content, sensitive: memory.sensitive },
    };
    let modelCalls = 0;
    for (const existing of existingEvents) {
      const existingSide = this.identitySideForEvent(access, existing);
      if (!existingSide) continue;
      if (existingSide.observation.source_write_event_id === observation.source_write_event_id) continue;
      const pair = { left: candidateSide, right: existingSide };
      const deterministic = deriveEventRelations(pair);
      const useAdjudicator = provider !== undefined
        && modelCalls < budget
        && deterministic.statementRelation === "unknown"
        && deterministic.eventRelation === "unknown";
      const derivation = useAdjudicator
        ? await adjudicateEventRelations(pair, { provider, timeoutMs, allowSensitive })
        : deterministic;
      if (useAdjudicator) modelCalls += 1;
      const audit = buildEventRelationAudit(pair, derivation, observation.created_at);
      if (audit) {
        this.storage.insertRealWorldEventRelation(useAdjudicator ? {
          ...audit,
          id: `rwr:${digest({
            left_event_id: audit.left_event_id,
            right_event_id: audit.right_event_id,
            left_observation_id: audit.left_observation_id,
            right_observation_id: audit.right_observation_id,
            statement_relation: audit.statement_relation,
            event_relation: audit.event_relation,
            evidence: audit.evidence,
            reasons: audit.reasons,
            resolver_version: REAL_WORLD_EVENT_ALPHA34_VERSION,
          })}`,
          resolver_version: REAL_WORLD_EVENT_ALPHA34_VERSION,
        } : audit);
      }
    }
    return { modelCalls };
  }

  private identitySideForEvent(
    access: ReturnType<typeof trustedAccessForMemory>,
    event: RealWorldEvent,
  ): SemanticIdentityPairSide | null {
    const memberships = this.storage.listRealWorldEventMemberships(access, {
      eventId: event.id,
      limit: 20,
    });
    for (const membership of memberships) {
      const observation = this.storage.getRealWorldObservation(access, membership.observation_id);
      if (!observation?.source_fragment || observation.retracted_at !== null) continue;
      const source = this.storage.get(
        event.tenant_id,
        event.user_id,
        "archival",
        observation.source_memory_id,
      );
      if (
        !source
        || source.scope !== event.space_id
        || visibilityKey(source, event.user_id) !== event.visibility_key
      ) continue;
      return {
        event,
        observation,
        source: { content: source.content, sensitive: source.sensitive },
      };
    }
    return null;
  }

  private async adjudicatePossibleIdentities(
    access: ReturnType<typeof trustedAccessForMemory>,
    memory: Memory,
    observation: EventObservation,
    candidate: RealWorldEvent,
    existingEvents: RealWorldEvent[],
    assessments: EventIdentityAssessment[],
    budget: number,
    provider: LLMProvider | undefined,
    mode: SemanticIdentityAdjudicationMode,
    timeoutMs: number | undefined,
    allowSensitive: boolean | undefined,
  ): Promise<{ assessments: EventIdentityAssessment[]; modelCalls: number }> {
    const candidateSide: SemanticIdentityPairSide = {
      event: candidate,
      observation,
      source: { content: memory.content, sensitive: memory.sensitive },
    };
    const byId = new Map(existingEvents.map((event) => [event.id, event]));
    let modelCalls = 0;
    const resolved: EventIdentityAssessment[] = [];
    for (const assessment of assessments) {
      if (assessment.decision !== "possible") {
        resolved.push(assessment);
        continue;
      }
      const existingId = assessment.left_event_id === candidate.id
        ? assessment.right_event_id
        : assessment.left_event_id;
      const existing = byId.get(existingId);
      const existingSide = existing ? this.identitySideForEvent(access, existing) : null;
      if (!existingSide) {
        resolved.push(assessment);
        continue;
      }
      const effectiveMode: SemanticIdentityAdjudicationMode = mode === "adjudicate" && modelCalls < budget
        ? "adjudicate"
        : "diagnostic";
      const result = await adjudicateSemanticIdentityPairWithDiagnostics({
        left: existingSide,
        right: candidateSide,
      }, { mode: effectiveMode, provider, timeoutMs, allowSensitive });
      if (result.usedModel) modelCalls += 1;
      resolved.push({
        ...assessment,
        decision: result.decision,
        score: result.confidence,
        reasons: [...assessment.reasons, ...result.reasons],
        resolver_version: `${assessment.resolver_version}+${REAL_WORLD_EVENT_ALPHA32_VERSION}`,
      });
    }
    return { assessments: resolved, modelCalls };
  }

  retractSource(tenantId: string, userId: string, sourceMemoryId: string): void {
    try {
      this.storage.retractRealWorldObservationsBySource(
        tenantId,
        userId,
        sourceMemoryId,
        nowIso(),
        this.resolverVersion,
      );
    } catch (error) {
      this.warnShadow("[nemos real-world-events] shadow retraction failed", {
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }

  retractInactive(tenantId: string, userId: string): void {
    try {
      this.storage.retractInactiveRealWorldObservations(
        tenantId,
        userId,
        nowIso(),
        this.resolverVersion,
      );
    } catch (error) {
      this.warnShadow("[nemos real-world-events] shadow reconciliation failed", {
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
