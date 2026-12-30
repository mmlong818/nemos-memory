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
  RealWorldEventCandidateWrite,
  RealWorldEventOperation,
  RealWorldEvent,
  RealWorldEventMode,
  SemanticEventExtractionDiagnostic,
  SemanticEventExtractionResult,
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
  extractTemporalShadowEventCandidates,
  replayPreOverlapEventCandidates,
  semanticObservationFragment,
  type SemanticEventExtractionOptions,
  type TemporalShadowExtractionOptions,
} from "./real-world-event-alpha30.js";
import { replayAlpha36EventCandidates } from "./real-world-event-alpha36-replay.js";
import { makeShadowStateReviewer } from "./real-world-event-state-review.js";
import { compareText } from "./real-world-event-extraction-stability.js";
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
import { canView, visibilityKey } from "./visibility.js";
import { observeStatementShadow } from "./statement-shadow-audit.js";
import { resolveStatementReviewPolicy, StatementReviewWorker } from "./statement-review-worker.js";

export const REAL_WORLD_EVENT_SCHEMA_VERSION = 1;
export const REAL_WORLD_EVENT_EXTRACTOR_VERSION = "0.7.5-alpha.28";
export const DEFAULT_REAL_WORLD_EVENT_RESOLVER_VERSION = "identity-shadow-v2";

const MAX_RELATION_PAIRS_PER_WRITE = 4;
const SEMANTIC_EXTRACTION_FORMAT = "overlap-v2";
const TEMPORAL_EXTRACTION_FORMAT = "temporal-v1";
const HISTORICAL_OBSERVATION_SCAN_LIMIT = 500;

type HistoricalContract = "pre-overlap" | "alpha36";
type HistoricalPlan = {
  extraction: SemanticEventExtractionResult;
  writes: RealWorldEventCandidateWrite[];
  prefix: number;
};

function digest(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function isModelCandidateDiagnostic(diagnostic: SemanticEventExtractionDiagnostic): boolean {
  return diagnostic.channel === "llm" && diagnostic.candidate_index >= 0;
}

function canonicalSourceDiagnostics(diagnostics: SemanticEventExtractionDiagnostic[]): SemanticEventExtractionDiagnostic[] {
  const ordered = diagnostics.filter(isModelCandidateDiagnostic).map((item) => ({ ...item, candidate_index: 0 }));
  const sorted = ordered.map((item) => ({ item, key: canonicalJson(item) }))
    .sort((a, b) => compareText(a.key, b.key));
  let index = 0;
  return diagnostics.map((item) => {
    if (!isModelCandidateDiagnostic(item)) return item;
    const next = { ...sorted[index]!.item, candidate_index: index };
    index++;
    return next;
  });
}

function isHistoricalDiagnosticSequence(value: unknown): value is SemanticEventExtractionDiagnostic[] {
  let modelIndex = 0;
  return Array.isArray(value) && value.every((item) => item !== null && typeof item === "object"
    && (item.channel === "local" || item.channel === "llm")
    && Number.isInteger(item.candidate_index) && item.candidate_index >= -1
    && (!isModelCandidateDiagnostic(item) || item.candidate_index === modelIndex++));
}

function singleReplayResponse(options: SemanticEventExtractionOptions): SemanticEventExtractionOptions {
  const original = options.provider;
  if (!original) return options;
  let pending: Promise<string> | undefined;
  return { ...options, provider: {
    name: original.name,
    modelId: original.modelId,
    chat: (...args) => pending ??= Promise.resolve().then(() => original.chat(...args)),
  } };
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
  private readonly stateReview?: Pick<TemporalShadowExtractionOptions, "reviewState" | "stateReviewTimeoutMs">;

  constructor(
    private readonly storage: Storage,
    config: NemosConfig,
    private readonly llm: LLMProvider,
    private readonly log: (level: LogLevel, msg: string, meta?: Record<string, unknown>) => void,
    internalStateReview?: Pick<TemporalShadowExtractionOptions, "reviewState" | "stateReviewTimeoutMs">,
  ) {
    this.config = config;
    this.mode = resolveRealWorldEventMode(config);
    const extraction = config.features?.realWorldEvents?.semanticExtraction;
    const review = extraction?.stateReview;
    if (this.mode === "shadow" && extraction?.mode === "llm") {
      if (review?.mode === "llm") {
        this.stateReview = {
          reviewState: makeShadowStateReviewer(review.provider ?? extraction.provider ?? llm),
          stateReviewTimeoutMs: review.timeoutMs,
        };
      } else if (review?.mode === "custom") {
        this.stateReview = { reviewState: review.review, stateReviewTimeoutMs: review.timeoutMs };
      } else if (!review) {
        this.stateReview = internalStateReview;
      }
    }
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
      await this.observeEventSource(tenantId, userId, memory);
    } catch (error) {
      this.warnShadow("[nemos real-world-events] shadow observation failed", {
        err: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Operator-only repair. Supply the original transcript and its independently recorded digest. */
  async repairHistoricalProjection(tenantId: string, userId: string, memory: Memory, evidence: {
    contract: HistoricalContract;
    response: string;
    responseSha256: string;
  }): Promise<number> {
    if (this.mode !== "shadow" || memory.layer !== "archival"
      || (evidence.contract !== "pre-overlap" && evidence.contract !== "alpha36")
      || typeof evidence.response !== "string"
      || createHash("sha256").update(evidence.response).digest("hex") !== evidence.responseSha256) {
      throw new Error("[nemos real-world-events] invalid historical repair evidence");
    }
    return this.observeEventSource(tenantId, userId, memory, evidence);
  }

  private assertLiveEventSource(access: ReturnType<typeof trustedAccessForMemory>, memory: Memory): void {
    const live = this.storage.get(access.tenantId, access.userId, memory.layer, memory.id);
    if (!live || live.content !== memory.content || live.scope !== access.spaceId || live.archival_ref !== memory.archival_ref
      || visibilityKey(live, access.userId) !== access.visibilityKey || !canView(live.visibility, access.viewer)
      || live.invalid_at != null || live.expired_at != null || (live.belief_state && live.belief_state !== "active")
      || this.storage.isStatementSourceRetracted(access.tenantId, access.userId, memory.id)
      || (live.archival_ref && live.archival_ref !== live.id
        && this.storage.isStatementSourceRetracted(access.tenantId, access.userId, live.archival_ref))) {
      throw new Error("[nemos real-world-events] repair refused: archival source is unavailable, changed or retracted");
    }
  }

  private liveEventProvider(
    access: ReturnType<typeof trustedAccessForMemory>, memory: Memory, provider: LLMProvider,
  ): LLMProvider {
    return {
      name: provider.name,
      modelId: provider.modelId,
      chat: (...args) => {
        this.assertLiveEventSource(access, memory);
        return provider.chat(...args);
      },
    };
  }

  private writeLiveEventSource<T>(
    access: ReturnType<typeof trustedAccessForMemory>, memory: Memory, write: () => T,
  ): T {
    return this.storage.transaction(() => {
      this.assertLiveEventSource(access, memory);
      return write();
    });
  }

  private async observeEventSource(tenantId: string, userId: string, memory: Memory, repair?: {
    contract: HistoricalContract;
    response: string;
  }): Promise<number> {
      const semanticConfig = this.config.features?.realWorldEvents?.semanticExtraction;
      const sourceWriteEventId = memory.archival_ref ?? memory.id;
      const idempotencyKey = digest({
        tenant_id: tenantId,
        user_id: userId,
        source_memory_id: memory.id,
        source_write_event_id: sourceWriteEventId,
        extractor_version: REAL_WORLD_EVENT_EXTRACTOR_VERSION,
      });
      const observationId = `rwo:${idempotencyKey}`;
      const operationId = `rwo-op:${digest({ kind: "APPEND_OBSERVATION", observation_id: observationId })}`;
      const createdAt = memory.created_at;
      const partition = visibilityKey(memory, userId);
      const access = trustedAccessForMemory(tenantId, userId, memory);
      this.assertLiveEventSource(access, memory);
      const existing = this.storage.getRealWorldObservation(access, observationId);
      const existingOperation = existing ? this.storage.getRealWorldEventOperation(access, operationId) : null;
      const unversioned = !!existing && existingOperation?.payload_json == null;
      const storedFormat: unknown = existingOperation?.payload_json == null
        ? undefined : (JSON.parse(existingOperation.payload_json) as { semantic_extraction_format?: unknown })?.semantic_extraction_format;
      if (existing && !unversioned && storedFormat !== SEMANTIC_EXTRACTION_FORMAT && storedFormat !== TEMPORAL_EXTRACTION_FORMAT) {
        throw new Error("[nemos real-world-events] idempotency key payload conflict");
      }
      const format = storedFormat === SEMANTIC_EXTRACTION_FORMAT ? SEMANTIC_EXTRACTION_FORMAT : TEMPORAL_EXTRACTION_FORMAT;
      if (repair && !unversioned) throw new Error("[nemos real-world-events] no unversioned source to repair");
      // Recompute the prior extraction contract rather than accepting a different payload or
      // migrating existing projection keys during ordinary source replay.
      const context = {
        tenantId, userId, spaceId: memory.scope, visibilityKey: partition,
      };
      const options = {
        ...(semanticConfig?.mode === "llm"
          ? { provider: this.liveEventProvider(access, memory, semanticConfig.provider ?? this.llm) } : {}),
        timeoutMs: semanticConfig?.timeoutMs,
        allowSensitive: semanticConfig?.allowSensitive,
      };
      let extraction: SemanticEventExtractionResult;
      let recovery: HistoricalPlan | undefined;
      if (unversioned) {
        const replayOptions = singleReplayResponse(repair
          ? { ...options, provider: { name: "historical-transcript", chat: async () => repair.response } }
          : options);
        const runners = {
          "pre-overlap": replayPreOverlapEventCandidates,
          alpha36: replayAlpha36EventCandidates,
        };
        const contracts: HistoricalContract[] = repair ? [repair.contract] : ["pre-overlap", "alpha36"];
        const proven: Array<HistoricalPlan & { contract: HistoricalContract }> = [];
        let partialFound = false;
        for (const contract of contracts) {
          const replay = await runners[contract](memory, context, replayOptions);
          const historical = existing.asserted_attributes.semantic_extraction_diagnostics ?? [];
          if (!isHistoricalDiagnosticSequence(historical)
            || canonicalJson(canonicalSourceDiagnostics(historical)) !== canonicalJson(canonicalSourceDiagnostics(replay.diagnostics))) continue;
          const plan = this.historicalPrefix(tenantId, userId, memory, replay);
          if (!plan) continue;
          if (plan.prefix === plan.writes.length) {
            proven.push({ ...plan, contract });
            break;
          }
          partialFound = true;
          proven.push({ ...plan, contract });
        }
        const chosen = proven[0];
        if (!chosen) throw new Error("[nemos real-world-events] idempotency key payload conflict");
        if (partialFound && (proven.some((other) => canonicalJson(other.writes) !== canonicalJson(chosen.writes))
          || chosen.prefix === 0)) {
          throw new Error("[nemos real-world-events] historical suffix is ambiguous; verified transcript repair required");
        }
        extraction = chosen.extraction;
        if (chosen.prefix < chosen.writes.length) {
          if (!repair) {
            // Old diagnostics do not record every semantic field. Auto-complete only
            // suffix candidates independently reproducible without a model transcript.
            const local = await runners[chosen.contract](memory, context, {});
            const localCandidates = new Set(local.candidates.map(canonicalJson));
            if (extraction.candidates.slice(chosen.prefix).some((candidate) => !localCandidates.has(canonicalJson(candidate)))) {
              throw new Error("[nemos real-world-events] historical suffix is not locally reproducible; verified transcript repair required");
            }
          }
          recovery = chosen;
        }
      } else {
        const reviewState = this.stateReview?.reviewState;
        const reviewOptions: TemporalShadowExtractionOptions = reviewState ? {
          ...options,
          stateReviewTimeoutMs: this.stateReview?.stateReviewTimeoutMs,
          reviewState: (request, signal) => {
            this.assertLiveEventSource(access, memory);
            return reviewState(request, signal);
          },
        } : options;
        extraction = format === SEMANTIC_EXTRACTION_FORMAT
          ? await extractSemanticEventCandidates(memory, context, options)
          : await extractTemporalShadowEventCandidates(memory, context, reviewOptions);
      }
      let diagnostics = canonicalSourceDiagnostics(extraction.diagnostics);
      if (diagnostics.some(isModelCandidateDiagnostic)) {
        const historical = existing?.asserted_attributes.semantic_extraction_diagnostics;
        if (isHistoricalDiagnosticSequence(historical)
          && canonicalJson(canonicalSourceDiagnostics(historical)) === canonicalJson(diagnostics)) {
          // Replay old ordering only for equivalent diagnostics. Storage still checks the
          // complete observation and operation, including every non-diagnostic field.
          diagnostics = historical;
        }
      }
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
        asserted_attributes: diagnostics.length > 0
          ? { semantic_extraction_diagnostics: diagnostics }
          : {},
        occurrence_ordinal: null,
        extractor: "nemos-source-shadow",
        extractor_version: REAL_WORLD_EVENT_EXTRACTOR_VERSION,
        source_trust_tier: memory.trust_tier ?? (memory.source.authoritative ? 2 : 1),
        idempotency_key: idempotencyKey,
        created_at: createdAt,
        retracted_at: null,
      };
      const candidateManifest = !unversioned && memory.layer === "archival"
        ? digest(extraction.candidates.map((candidate) => {
          const { observation: assertion } = this.candidateObservation(tenantId, userId, memory, candidate, 0);
          // Bind the persisted assertion and projection anchor, not the batch index or display quote.
          return canonicalJson({ assertion, identity_anchor: candidate.identityAnchor });
        }).sort(compareText))
        : undefined;
      const operation: RealWorldEventOperation = {
        id: operationId,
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
        ...(candidateManifest !== undefined
          ? { payload_json: canonicalJson({
            semantic_extraction_format: format,
            candidate_manifest_sha256: candidateManifest,
          }) }
          : {}),
      };
      if (recovery) {
        const plan = recovery;
        return this.writeLiveEventSource(access, memory, () => {
          const live = this.storage.get(tenantId, userId, "archival", memory.id);
          if (!live || live.content !== memory.content || live.archival_ref !== memory.archival_ref
            || live.event_at !== memory.event_at || live.valid_at !== memory.valid_at
            || !this.storage.canResumeHistoricalEventProjection?.(access, observation, operation, plan.writes, plan.prefix)) {
            throw new Error("[nemos real-world-events] historical prefix is not an intact append-only journal; repair refused");
          }
          this.storage.insertRealWorldObservation(observation, operation);
          for (const write of plan.writes.slice(plan.prefix)) {
            if (write.observation.direction === "contradicts") {
              this.storage.insertRealWorldObservation(write.observation, write.operation);
            } else {
              this.storage.insertRealWorldEventCandidate(write);
            }
          }
          return plan.writes.length - plan.prefix;
        });
      }
      this.writeLiveEventSource(access, memory, () => this.storage.insertRealWorldObservation(observation, operation));
      // Historical candidates and operations were already compared in full. Do not
      // re-run identity or relation work for a set proven identical to the stored one.
      if (!unversioned) await this.observeCandidates(tenantId, userId, memory, extraction.candidates);
      return 0;
  }

  private historicalPrefix(
    tenantId: string, userId: string, memory: Memory, extraction: SemanticEventExtractionResult,
  ): HistoricalPlan | undefined {
    const { candidates } = extraction;
    // The storage implementations cap a read at 500. Reserve space for the source
    // row and one extra candidate so a truncated history cannot satisfy equality.
    if (candidates.length > HISTORICAL_OBSERVATION_SCAN_LIMIT - 2) return;
    const access = trustedAccessForMemory(tenantId, userId, memory);
    const persisted = this.storage.listRealWorldObservations(access, {
      sourceMemoryId: memory.id, sourceWriteEventId: memory.archival_ref ?? memory.id,
      includeRetracted: true, limit: candidates.length + 2,
    }).filter((observation) => observation.source_fragment !== null);
    if (persisted.length > candidates.length) return;
    const byId = new Map(persisted.map((observation) => [observation.id, observation]));
    const eventSeq = this.storage.getEventMetadata(memory.archival_ref ?? memory.id)?.event_seq ?? 0;
    const writes: RealWorldEventCandidateWrite[] = candidates.map((candidate, index) => {
      const { observation, operation } = this.candidateObservation(tenantId, userId, memory, candidate, index);
      const event = buildCandidateEvent(observation, candidate, eventSeq, this.resolverVersion);
      return { observation, operation, event, revision: eventRevision(event, operation.id), membership: {
        observation_id: observation.id, event_id: event.id, tenant_id: tenantId, user_id: userId,
        valid_from_op: operation.id, valid_to_op: null,
      }, assessments: [], expected_event_revision: null };
    });
    if (!writes.slice(0, persisted.length).every(({ observation, operation }) => {
      const stored = byId.get(observation.id);
      return stored !== undefined && canonicalJson(stored) === canonicalJson(observation)
        && canonicalJson(this.storage.getRealWorldEventOperation(access, operation.id)) === canonicalJson(operation);
    })) return;
    return { extraction, writes, prefix: persisted.length };
  }

  private candidateObservation(
    tenantId: string,
    userId: string,
    memory: Memory,
    candidate: SemanticEventExtractionResult["candidates"][number],
    index: number,
  ): { observation: EventObservation; operation: RealWorldEventOperation } {
    const sourceWriteEventId = memory.archival_ref ?? memory.id;
    const fragment = semanticObservationFragment(candidate);
    const idempotencyKey = digest({
      tenant_id: tenantId, user_id: userId, source_memory_id: memory.id, source_write_event_id: sourceWriteEventId,
      fragment, event_type: candidate.eventType, action_key: candidate.actionKey,
      occurrence_ordinal: candidate.occurrenceOrdinal, extractor_version: REAL_WORLD_EVENT_ALPHA30_VERSION,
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
      source_fragment: fragment,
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
    return { observation, operation: {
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
    } };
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
    const outbound = identityModelEnabled || relationConfig?.mode === "llm"
      ? this.liveEventProvider(access, memory, extractionConfig?.provider ?? this.llm) : undefined;
    const relationProvider = relationConfig?.mode === "llm" ? outbound : undefined;
    let identityBudget = identityModelEnabled
      ? Math.max(0, Math.min(4, Math.floor(identityConfig.maxPairsPerWrite ?? 1)))
      : 0;
    let relationBudget = relationConfig?.mode === "llm"
      ? relationPairBudget(relationConfig.maxPairsPerWrite)
      : 0;
    for (const [index, candidate] of candidates.entries()) {
      const { observation, operation } = this.candidateObservation(tenantId, userId, memory, candidate, index);
      const event = buildCandidateEvent(observation, candidate, eventSeq, this.resolverVersion);
      const existingEvents = this.storage.listRealWorldEvents(access);
      if (candidate.occurrenceState === "negated") {
        this.writeLiveEventSource(access, memory, () => this.storage.insertRealWorldObservation(observation, operation));
        const relationResult = await this.observeRelations(
          access,
          memory,
          observation,
          event,
          existingEvents,
          relationBudget,
          relationProvider,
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
          identityModelEnabled ? outbound : undefined,
          identityConfig.mode === "llm" ? "adjudicate" : "diagnostic",
          identityConfig?.timeoutMs,
          extractionConfig?.allowSensitive,
        );
        assessments = result.assessments;
        identityBudget -= result.modelCalls;
      }
      this.writeLiveEventSource(access, memory, () => this.storage.insertRealWorldEventCandidate({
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
      }));
      const relationResult = await this.observeRelations(
        access,
        memory,
        observation,
        event,
        existingEvents,
        relationBudget,
        relationProvider,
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
        this.writeLiveEventSource(access, memory, () => this.storage.insertRealWorldEventRelation(useAdjudicator ? {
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
        } : audit));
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
      // An authorization exclusion needs no source lookup or semantic review.
      if (assessment.reasons.includes("partition_mismatch")) {
        resolved.push(assessment);
        continue;
      }
      const existingId = assessment.left_event_id === candidate.id
        ? assessment.right_event_id
        : assessment.left_event_id;
      const existing = byId.get(existingId);
      const existingSide = existing ? this.identitySideForEvent(access, existing) : null;
      if (!existingSide) {
        resolved.push({
          ...assessment,
          decision: "possible",
          score: assessment.decision === "possible" ? assessment.score : 0,
          reasons: [...assessment.reasons, "insufficient_identity_source"],
          resolver_version: `${assessment.resolver_version}+${REAL_WORLD_EVENT_ALPHA32_VERSION}`,
        });
        continue;
      }
      // Recheck coarse same/distinct locally without expanding the existing provider budget or eligibility.
      const effectiveMode: SemanticIdentityAdjudicationMode = assessment.decision === "possible"
        && mode === "adjudicate" && modelCalls < budget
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
