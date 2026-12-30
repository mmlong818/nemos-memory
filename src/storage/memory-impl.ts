// storage/memory-impl.ts — Storage 的纯内存实现（仅测试用）

import { createHash } from "node:crypto";
import { canView, defaultVisibility, visibilityKey } from "../visibility.js";
import { canonicalJson } from "../claims.js";
import {
  GLOBAL_DOMAIN_ID,
  LAYERS,
  type ClaimIndexEntry,
  type Domain,
  type EventMetadata,
  type EmbeddingIntegrityRecord,
  type DomainAffinity,
  type IngestStatus,
  type Layer,
  LIFECYCLE_ALGORITHM_VERSION,
  type LifecycleStage,
  type LifecycleStageRecord,
  type Memory,
  type MemoryDomain,
  type MemoryOperation,
  type ProvenanceEdge,
  type IdentityOperation,
  type Prospective,
  type EventObservation,
  type EventIdentityAssessment,
  type EventRelationAudit,
  type RealWorldEvent,
  type RealWorldEventCandidateWrite,
  type RealWorldEventMembership,
  type RealWorldEventMutation,
  type RealWorldEventRevision,
  type RealWorldEventOperation,
  type RecallTimeRange,
  type ReflectionState,
  type Storyline,
  type StorylinePatch,
} from "../types.js";
import type {
  DecayCandidate,
  ExtractionChunkCheckpoint,
  ExtractionChunkCheckpointKey,
  IdentityMemoryStateChange,
  IdentityMemoryStateChangeInput,
  IngestQueueRow,
  ProspectivePatch,
  PriorStatementSource,
  StatementReviewClaim,
  SearchFilter,
  Storage,
  StorageNamespace,
  RealWorldObservationAccess,
  RealWorldEventReadOptions,
  StorylineQuery,
} from "./types.js";
import { cosineSimLocal } from "./row-mapper.js";
import { nowIso } from "../utils/id.js";
import { ensureMemoryQualityMetadata } from "../salience.js";
import { memorySearchTokens } from "../memory-text.js";
import { parseMemoryTimestamp } from "../memory-time.js";
import type { StatementAnalysisFilter, StoredStatementAnalysis } from "../statement-shadow-audit.js";
import { STATEMENT_SHADOW_VERSION } from "../statement-shadow-audit.js";

function realWorldReadLimit(value: number | undefined): number {
  return Math.max(1, Math.min(500, Number.isInteger(value) ? value! : 200));
}

export class InMemoryStorage implements Storage {
  private readonly data = new Map<string, Memory>(); // key: tenant|user|layer|id
  private readonly embeddings = new Map<
    string,
    { vec: Float32Array; modelId: string; layer: Layer; scope: string }
  >();
  private readonly embeddingCheckpoints = new Map<string, Float32Array>();
  private readonly embeddingIntegrity = new Map<string, EmbeddingIntegrityRecord>();
  private readonly extractionChunkCheckpoints = new Map<string, ExtractionChunkCheckpoint>();
  private readonly extractionLeases = new Map<string, { owner: string; leaseUntil: string }>();
  private readonly eventMetadata = new Map<string, EventMetadata>();
  private readonly eventSequences = new Map<string, number>();
  private readonly lifecycleStages = new Map<string, LifecycleStageRecord>();
  private readonly reflectionStates = new Map<string, ReflectionState>();
  private readonly storylines = new Map<string, Storyline>();
  private readonly claims = new Map<string, ClaimIndexEntry>();
  private readonly operations = new Map<string, MemoryOperation>();
  private readonly provenance = new Map<string, ProvenanceEdge>();
  private readonly identities = new Map<string, string>();
  private readonly identityOperations = new Map<string, IdentityOperation>();
  private readonly memoryStateHistory: Array<{
    seq: number;
    tenantId: string;
    userId: string;
    layer: Layer;
    memoryId: string;
    changedState: NonNullable<Memory["belief_state"]>;
  }> = [];
  private readonly identityMemoryStateChanges = new Map<
    string,
    IdentityMemoryStateChangeInput & { historySeq: number }
  >();
  private memoryStateSequence = 0;
  private readonly claimAliases = new Map<string, string>();
  private readonly queue = new Map<string, IngestQueueRow>();
  // v0.5：领域轴 + 前瞻
  private readonly domains = new Map<string, Domain>(); // key: t|u|id
  private readonly memDomains = new Map<string, MemoryDomain[]>(); // key: t|u|memoryId
  private readonly affinity = new Map<string, DomainAffinity>(); // key: t|u|a|b
  private readonly prospectives = new Map<string, Prospective>(); // key: t|u|id
  private readonly realWorldObservations = new Map<string, EventObservation>();
  private readonly realWorldObservationKeys = new Map<string, string>();
  private readonly realWorldEventOperations = new Map<string, RealWorldEventOperation>();
  private readonly realWorldEvents = new Map<string, RealWorldEvent>();
  private readonly realWorldEventRevisions = new Map<string, RealWorldEventRevision>();
  private readonly realWorldEventMemberships = new Map<string, RealWorldEventMembership>();
  private readonly realWorldEventIdentityAssessments = new Map<string, EventIdentityAssessment>();
  private readonly realWorldEventRelations = new Map<string, EventRelationAudit>();
  private readonly statementAnalyses = new Map<string, StoredStatementAnalysis>();
  private readonly statementRevocations = new Set<string>();
  private readonly statementReviewJobs = new Map<string, {
    tenantId: string; userId: string; sourceId: string; version: string; policyKey: string;
    owner: string | null; leaseUntil: number;
  }>();

  listPriorStatementSources(
    tenantId: string, userId: string, spaceId: string, conversationId: string,
    beforeSeq: number, limit: number,
  ): PriorStatementSource[] {
    const events = [...this.eventMetadata.values()]
      .filter((event) => event.tenant_id === tenantId && event.user_id === userId
        && event.space_id === spaceId && event.event_seq < beforeSeq && event.generation === 0)
      .sort((left, right) => right.event_seq - left.event_seq);
    const sources: PriorStatementSource[] = [];
    for (const event of events) {
      const memory = this.get(tenantId, userId, "archival", event.event_id);
      if (memory?.source.conversation_id !== conversationId || memory.sensitive
        || this.isStatementSourceRetracted(tenantId, userId, memory.id)) continue;
      sources.push({ memory, eventSeq: event.event_seq });
      if (sources.length === limit) break;
    }
    return sources;
  }

  isStatementSourceRetracted(tenantId: string, userId: string, sourceId: string): boolean {
    return this.statementRevocations.has(JSON.stringify([tenantId, userId, sourceId]));
  }

  hasStatementAnalysis(tenantId: string, userId: string, sourceId: string, version: string): boolean {
    return this.statementAnalyses.has(JSON.stringify([tenantId, userId, sourceId, version]));
  }

  insertStatementAnalysis(record: StoredStatementAnalysis): void {
    const key = JSON.stringify([record.tenantId, record.userId, record.sourceId, record.version]);
    if (!this.statementAnalyses.has(key)) this.statementAnalyses.set(key, structuredClone(record));
  }

  enqueueStatementReview(record: StoredStatementAnalysis, policyKey: string, maxPending: number): boolean {
    const { tenantId, userId, sourceId, version } = record;
    const key = JSON.stringify([tenantId, userId, sourceId, version]);
    if (this.statementAnalyses.has(key)) return false;
    const full = [...this.statementReviewJobs.values()].filter((job) => job.tenantId === tenantId
      && job.version === version && job.policyKey === policyKey).length >= maxPending;
    if (full) {
      this.insertStatementAnalysis({ ...record, processingStatus: "failed", errorCode: "queue_full", reasons: ["queue_full"] });
      return false;
    }
    this.insertStatementAnalysis(record);
    this.statementReviewJobs.set(key, { tenantId, userId, sourceId, version, policyKey, owner: null, leaseUntil: 0 });
    return true;
  }

  claimStatementReview(
    tenantId: string, version: string, policyKey: string, owner: string, now: number, leaseUntil: number, concurrency: number,
  ): StatementReviewClaim | null {
    const jobs = [...this.statementReviewJobs.values()].filter((job) => job.tenantId === tenantId && job.version === version);
    if (jobs.filter((job) => job.leaseUntil > now).length >= concurrency) return null;
    const job = jobs.find((item) => item.policyKey === policyKey && item.leaseUntil <= now);
    if (!job) return null;
    job.owner = owner;
    job.leaseUntil = leaseUntil;
    return { tenantId, version, policyKey, userId: job.userId, sourceId: job.sourceId, owner };
  }

  hasPendingStatementReviews(tenantId: string, version: string, policyKey: string): boolean {
    return [...this.statementReviewJobs.values()].some((job) => job.tenantId === tenantId
      && job.version === version && job.policyKey === policyKey);
  }

  abandonStatementReviews(tenantId: string, version: string, policyKey: string): void {
    for (const [key, job] of this.statementReviewJobs) {
      if (job.tenantId !== tenantId || job.version !== version || job.policyKey !== policyKey) continue;
      const analysis = this.statementAnalyses.get(key);
      if (analysis) this.statementAnalyses.set(key, { ...analysis, processingStatus: "failed", errorCode: "worker_error",
        invalidatedReason: "statement_provider_instance_closed", reasons: ["statement_provider_instance_closed"] });
      this.statementReviewJobs.delete(key);
    }
  }

  settleStatementReview(claim: StatementReviewClaim, patch: Parameters<Storage["settleStatementReview"]>[1]): boolean {
    const { tenantId, userId, sourceId, version, owner } = claim;
    const key = JSON.stringify([tenantId, userId, sourceId, version]);
    const job = this.statementReviewJobs.get(key);
    const row = this.statementAnalyses.get(key);
    if (!job || !row || job.owner !== owner || job.policyKey !== claim.policyKey) return false;
    if (!patch) {
      job.owner = null;
      job.leaseUntil = 0;
    } else {
      this.statementAnalyses.set(key, structuredClone({ ...row, ...patch }));
      this.statementReviewJobs.delete(key);
    }
    return true;
  }

  listStatementAnalysisRecords(
    access: RealWorldObservationAccess, filter: StatementAnalysisFilter, limit: number,
  ): StoredStatementAnalysis[] {
    return [...this.statementAnalyses.values()]
      .filter((row) => row.tenantId === access.tenantId && row.userId === access.userId
        && row.spaceId === access.spaceId && row.visibilityKey === access.visibilityKey
        && (filter.sourceId === undefined || row.sourceId === filter.sourceId)
        && (filter.conversationId === undefined || row.conversationId === filter.conversationId))
      .sort((left, right) => right.eventSeq - left.eventSeq
        || Number(right.version === STATEMENT_SHADOW_VERSION) - Number(left.version === STATEMENT_SHADOW_VERSION)
        || Number(/-alpha\.(\d+)$/.exec(right.version)?.[1] ?? 0) - Number(/-alpha\.(\d+)$/.exec(left.version)?.[1] ?? 0)
        || right.version.localeCompare(left.version))
      .slice(0, limit)
      .map((row) => structuredClone(row));
  }

  private key(t: string, u: string, layer: Layer, id: string): string {
    return `${t}|${u}|${layer}|${id}`;
  }

  private canAccessRealWorldObservation(
    observation: EventObservation,
    access: RealWorldObservationAccess,
  ): boolean {
    if (
      observation.tenant_id !== access.tenantId
      || observation.user_id !== access.userId
      || observation.space_id !== access.spaceId
      || observation.visibility_key !== access.visibilityKey
      || access.viewer.userId !== access.userId
    ) return false;
    const source = this.findById(access.tenantId, access.userId, observation.source_memory_id);
    return source !== null
      && source.scope === access.spaceId
      && visibilityKey(source, access.userId) === access.visibilityKey
      && canView(source.visibility, access.viewer)
      && (access.includeSensitive === true || source.sensitive !== true);
  }

  private realWorldEventKey(tenantId: string, userId: string, eventId: string): string {
    return `${tenantId}|${userId}|${eventId}`;
  }

  private canAccessRealWorldEvent(event: RealWorldEvent, access: RealWorldObservationAccess): boolean {
    if (
      event.tenant_id !== access.tenantId
      || event.user_id !== access.userId
      || event.space_id !== access.spaceId
      || event.visibility_key !== access.visibilityKey
    ) return false;
    return [...this.realWorldEventMemberships.values()].some((membership) => {
      if (membership.event_id !== event.id) return false;
      const observation = this.realWorldObservations.get(
        `${membership.tenant_id}|${membership.user_id}|${membership.observation_id}`,
      );
      return observation !== undefined && this.canAccessRealWorldObservation(observation, access);
    });
  }

  /** 内存实现无回滚语义（仅测试用）；接口契约见 storage/types.ts。 */
  transaction<T>(fn: () => T): T {
    return fn();
  }

  insertRealWorldObservation(
    observation: EventObservation,
    operation: RealWorldEventOperation,
  ): EventObservation {
    if (
      observation.tenant_id !== operation.tenant_id
      || observation.user_id !== operation.user_id
      || observation.id !== operation.observation_id
      || observation.space_id !== operation.space_id
      || observation.visibility_key !== operation.visibility_key
      || observation.source_memory_id !== operation.source_memory_id
    ) {
      throw new Error("[nemos real-world-events] observation operation namespace mismatch");
    }
    const idempotencyScope = `${observation.tenant_id}|${observation.user_id}|${observation.idempotency_key}`;
    const existingId = this.realWorldObservationKeys.get(idempotencyScope);
    const operationKey = `${operation.tenant_id}|${operation.user_id}|${operation.idempotency_key}`;
    if (existingId) {
      const existing = this.realWorldObservations.get(existingId)!;
      const existingOperation = this.realWorldEventOperations.get(operationKey);
      if (
        canonicalJson(existing) !== canonicalJson(observation)
        || !existingOperation
        || canonicalJson(existingOperation) !== canonicalJson(operation)
      ) {
        throw new Error("[nemos real-world-events] idempotency key payload conflict");
      }
      return structuredClone(existing);
    }
    const key = `${observation.tenant_id}|${observation.user_id}|${observation.id}`;
    if (this.realWorldObservations.has(key)) {
      throw new Error("[nemos real-world-events] observation id conflicts with another idempotency key");
    }
    if (
      this.realWorldEventOperations.has(operationKey)
      || [...this.realWorldEventOperations.values()].some((item) => item.id === operation.id)
    ) {
      throw new Error("[nemos real-world-events] operation id conflicts with another idempotency key");
    }
    const stored = structuredClone(observation);
    this.realWorldObservations.set(key, stored);
    this.realWorldObservationKeys.set(idempotencyScope, key);
    this.realWorldEventOperations.set(
      operationKey,
      structuredClone(operation),
    );
    return structuredClone(stored);
  }

  insertRealWorldEventCandidate(write: RealWorldEventCandidateWrite): RealWorldEvent {
    const { observation, operation, event, revision, membership, assessments } = write;
    if (
      event.tenant_id !== observation.tenant_id
      || event.user_id !== observation.user_id
      || event.space_id !== observation.space_id
      || event.visibility_key !== observation.visibility_key
      || revision.event_id !== event.id
      || revision.revision !== event.revision
      || membership.observation_id !== observation.id
      || membership.event_id !== event.id
      || membership.tenant_id !== event.tenant_id
      || membership.user_id !== event.user_id
      || revision.canonical_json !== canonicalJson(event)
      || revision.revision_hash !== createHash("sha256").update(revision.canonical_json).digest("hex")
    ) throw new Error("[nemos real-world-events] candidate bundle mismatch");
    const eventKey = this.realWorldEventKey(event.tenant_id, event.user_id, event.id);
    const current = this.realWorldEvents.get(eventKey);
    const operationKey = `${operation.tenant_id}|${operation.user_id}|${operation.idempotency_key}`;
    const existingOperation = this.realWorldEventOperations.get(operationKey);
    if (existingOperation) {
      if (canonicalJson(existingOperation) !== canonicalJson(operation)) {
        throw new Error("[nemos real-world-events] idempotency key payload conflict");
      }
      this.insertRealWorldObservation(observation, operation);
      return structuredClone(current ?? event);
    }
    const currentRevision = current?.revision ?? null;
    if (currentRevision !== write.expected_event_revision) {
      throw new Error(`[nemos real-world-events] revision conflict for ${event.id}`);
    }
    for (const assessment of assessments) {
      if (
        assessment.tenant_id !== event.tenant_id
        || assessment.user_id !== event.user_id
        || assessment.space_id !== event.space_id
        || assessment.visibility_key !== event.visibility_key
      ) throw new Error("[nemos real-world-events] assessment partition mismatch");
    }
    this.insertRealWorldObservation(observation, operation);
    this.realWorldEvents.set(eventKey, structuredClone(event));
    this.realWorldEventRevisions.set(
      `${event.tenant_id}|${event.user_id}|${event.id}|${revision.revision}`,
      structuredClone(revision),
    );
    this.realWorldEventMemberships.set(
      `${membership.tenant_id}|${membership.user_id}|${membership.observation_id}|${membership.valid_from_op}`,
      structuredClone(membership),
    );
    for (const assessment of assessments) {
      this.realWorldEventIdentityAssessments.set(
        `${assessment.tenant_id}|${assessment.user_id}|${assessment.id}`,
        structuredClone(assessment),
      );
    }
    return structuredClone(event);
  }

  getRealWorldObservation(
    access: RealWorldObservationAccess,
    observationId: string,
  ): EventObservation | null {
    const value = this.realWorldObservations.get(
      `${access.tenantId}|${access.userId}|${observationId}`,
    );
    return value && this.canAccessRealWorldObservation(value, access)
      ? structuredClone(value)
      : null;
  }

  listRealWorldObservations(
    access: RealWorldObservationAccess,
    opts: {
      sourceMemoryId?: string;
      sourceWriteEventId?: string;
      includeRetracted?: boolean;
      limit?: number;
    } = {},
  ): EventObservation[] {
    return [...this.realWorldObservations.values()]
      .filter((item) => this.canAccessRealWorldObservation(item, access))
      .filter((item) => !opts.sourceMemoryId || item.source_memory_id === opts.sourceMemoryId)
      .filter((item) => !opts.sourceWriteEventId || item.source_write_event_id === opts.sourceWriteEventId)
      .filter((item) => opts.includeRetracted === true || item.retracted_at === null)
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, realWorldReadLimit(opts.limit))
      .map((item) => structuredClone(item));
  }

  listRealWorldEventOperations(
    access: RealWorldObservationAccess,
    opts: RealWorldEventReadOptions = {},
  ): RealWorldEventOperation[] {
    return [...this.realWorldEventOperations.values()]
      .filter((item) => {
        const observation = this.realWorldObservations.get(
          `${item.tenant_id}|${item.user_id}|${item.observation_id}`,
        );
        return observation !== undefined && this.canAccessRealWorldObservation(observation, access);
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, realWorldReadLimit(opts.limit))
      .map((item) => structuredClone(item));
  }

  getRealWorldEventOperation(
    access: RealWorldObservationAccess,
    operationId: string,
  ): RealWorldEventOperation | null {
    const operation = [...this.realWorldEventOperations.values()].find((item) =>
      item.tenant_id === access.tenantId
      && item.user_id === access.userId
      && item.id === operationId);
    if (!operation) return null;
    const observation = this.realWorldObservations.get(
      `${operation.tenant_id}|${operation.user_id}|${operation.observation_id}`,
    );
    return observation && this.canAccessRealWorldObservation(observation, access)
      ? structuredClone(operation)
      : null;
  }

  listRealWorldEvents(
    access: RealWorldObservationAccess,
    opts: RealWorldEventReadOptions = {},
  ): RealWorldEvent[] {
    return [...this.realWorldEvents.values()]
      .filter((event) => this.canAccessRealWorldEvent(event, access))
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, realWorldReadLimit(opts.limit))
      .map((event) => structuredClone(event));
  }

  getRealWorldEvent(
    access: RealWorldObservationAccess,
    eventId: string,
  ): RealWorldEvent | null {
    const event = this.realWorldEvents.get(
      this.realWorldEventKey(access.tenantId, access.userId, eventId),
    );
    return event && this.canAccessRealWorldEvent(event, access) ? structuredClone(event) : null;
  }

  listRealWorldEventMemberships(
    access: RealWorldObservationAccess,
    opts: { eventId?: string; includeInactive?: boolean; limit?: number } = {},
  ): RealWorldEventMembership[] {
    const selectedEvent = opts.eventId
      ? this.realWorldEvents.get(this.realWorldEventKey(access.tenantId, access.userId, opts.eventId))
      : undefined;
    const accessibleEvents = new Set(selectedEvent && this.canAccessRealWorldEvent(selectedEvent, access)
      ? [selectedEvent.id]
      : this.listRealWorldEvents(access, { limit: opts.limit }).map((event) => event.id));
    return [...this.realWorldEventMemberships.values()]
      .filter((membership) => accessibleEvents.has(membership.event_id))
      .filter((membership) => !opts.eventId || membership.event_id === opts.eventId)
      .filter((membership) => opts.includeInactive === true || membership.valid_to_op === null)
      .sort((a, b) => a.observation_id.localeCompare(b.observation_id)
        || a.valid_from_op.localeCompare(b.valid_from_op))
      .slice(0, realWorldReadLimit(opts.limit))
      .map((membership) => structuredClone(membership));
  }

  listRealWorldEventIdentityAssessments(
    access: RealWorldObservationAccess,
    opts: RealWorldEventReadOptions = {},
  ): EventIdentityAssessment[] {
    const accessibleEvents = new Set(this.listRealWorldEvents(access, opts).map((event) => event.id));
    return [...this.realWorldEventIdentityAssessments.values()]
      .filter((assessment) => assessment.tenant_id === access.tenantId
        && assessment.user_id === access.userId
        && assessment.space_id === access.spaceId
        && assessment.visibility_key === access.visibilityKey
        && accessibleEvents.has(assessment.left_event_id)
        && accessibleEvents.has(assessment.right_event_id))
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, realWorldReadLimit(opts.limit))
      .map((assessment) => structuredClone(assessment));
  }

  insertRealWorldEventRelation(relation: EventRelationAudit): EventRelationAudit {
    const left = this.realWorldObservations.get(
      `${relation.tenant_id}|${relation.user_id}|${relation.left_observation_id}`,
    );
    const right = this.realWorldObservations.get(
      `${relation.tenant_id}|${relation.user_id}|${relation.right_observation_id}`,
    );
    if (
      !left || !right
      || relation.space_id !== left.space_id || relation.space_id !== right.space_id
      || relation.visibility_key !== left.visibility_key || relation.visibility_key !== right.visibility_key
    ) throw new Error("[nemos real-world-events] relation source partition mismatch");
    const key = `${relation.tenant_id}|${relation.user_id}|${relation.id}`;
    const existing = this.realWorldEventRelations.get(key);
    if (existing && canonicalJson(existing) !== canonicalJson(relation)) {
      throw new Error("[nemos real-world-events] relation id payload conflict");
    }
    if (!existing) this.realWorldEventRelations.set(key, structuredClone(relation));
    return structuredClone(existing ?? relation);
  }

  listRealWorldEventRelations(
    access: RealWorldObservationAccess,
    opts: RealWorldEventReadOptions & { includeInvalidated?: boolean } = {},
  ): EventRelationAudit[] {
    return [...this.realWorldEventRelations.values()]
      .filter((relation) => relation.tenant_id === access.tenantId
        && relation.user_id === access.userId
        && relation.space_id === access.spaceId
        && relation.visibility_key === access.visibilityKey
        && (opts.includeInvalidated === true || relation.invalidated_at === null))
      .filter((relation) => {
        const left = this.realWorldObservations.get(
          `${relation.tenant_id}|${relation.user_id}|${relation.left_observation_id}`,
        );
        const right = this.realWorldObservations.get(
          `${relation.tenant_id}|${relation.user_id}|${relation.right_observation_id}`,
        );
        return left !== undefined && right !== undefined
          && this.canAccessRealWorldObservation(left, access)
          && this.canAccessRealWorldObservation(right, access);
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, realWorldReadLimit(opts.limit))
      .map((relation) => structuredClone(relation));
  }

  applyRealWorldEventMutation(
    access: RealWorldObservationAccess,
    mutation: RealWorldEventMutation,
  ): RealWorldEventOperation {
    if (
      mutation.operation.tenant_id !== access.tenantId
      || mutation.operation.user_id !== access.userId
      || mutation.operation.space_id !== access.spaceId
      || mutation.operation.visibility_key !== access.visibilityKey
    ) throw new Error("[nemos real-world-events] mutation operation partition mismatch");
    const operationKey = `${mutation.operation.tenant_id}|${mutation.operation.user_id}|${mutation.operation.idempotency_key}`;
    const existing = this.realWorldEventOperations.get(operationKey);
    if (existing) {
      if (canonicalJson(existing) !== canonicalJson(mutation.operation)) {
        throw new Error("[nemos real-world-events] idempotency key payload conflict");
      }
      return structuredClone(existing);
    }
    for (const [eventId, expected] of Object.entries(mutation.expected_revisions)) {
      const current = this.realWorldEvents.get(this.realWorldEventKey(access.tenantId, access.userId, eventId));
      if ((current?.revision ?? null) !== expected) {
        throw new Error(`[nemos real-world-events] revision conflict for ${eventId}`);
      }
      if (current && !this.canAccessRealWorldEvent(current, access)) {
        throw new Error(`[nemos real-world-events] event access denied: ${eventId}`);
      }
    }
    for (const event of mutation.events) {
      if (
        event.tenant_id !== access.tenantId
        || event.user_id !== access.userId
        || event.space_id !== access.spaceId
        || event.visibility_key !== access.visibilityKey
      ) throw new Error("[nemos real-world-events] mutation partition mismatch");
      if (!Object.prototype.hasOwnProperty.call(mutation.expected_revisions, event.id)) {
        throw new Error(`[nemos real-world-events] missing expected revision for ${event.id}`);
      }
    }
    const eventsById = new Map(mutation.events.map((event) => [event.id, event]));
    for (const revision of mutation.revisions) {
      const event = eventsById.get(revision.event_id);
      if (
        !event
        || revision.tenant_id !== access.tenantId
        || revision.user_id !== access.userId
        || revision.revision !== event.revision
        || revision.canonical_json !== canonicalJson(event)
        || revision.revision_hash !== createHash("sha256").update(revision.canonical_json).digest("hex")
      ) throw new Error(`[nemos real-world-events] invalid revision for ${revision.event_id}`);
    }
    if (mutation.revisions.length !== mutation.events.length) {
      throw new Error("[nemos real-world-events] every mutated event requires one revision");
    }
    for (const membership of mutation.memberships) {
      const target = eventsById.get(membership.event_id)
        ?? this.realWorldEvents.get(this.realWorldEventKey(access.tenantId, access.userId, membership.event_id));
      if (
        membership.tenant_id !== access.tenantId
        || membership.user_id !== access.userId
        || !target
        || target.space_id !== access.spaceId
        || target.visibility_key !== access.visibilityKey
      ) throw new Error(`[nemos real-world-events] membership target denied: ${membership.event_id}`);
      const observation = this.realWorldObservations.get(
        `${membership.tenant_id}|${membership.user_id}|${membership.observation_id}`,
      );
      if (
        !observation
        || observation.retracted_at !== null
        || !this.canAccessRealWorldObservation(observation, access)
      ) {
        throw new Error(`[nemos real-world-events] observation access denied: ${membership.observation_id}`);
      }
    }
    const eventBackup = structuredClone([...this.realWorldEvents.entries()]);
    const revisionBackup = structuredClone([...this.realWorldEventRevisions.entries()]);
    const membershipBackup = structuredClone([...this.realWorldEventMemberships.entries()]);
    const operationBackup = structuredClone([...this.realWorldEventOperations.entries()]);
    try {
      for (const event of mutation.events) {
        this.realWorldEvents.set(
          this.realWorldEventKey(event.tenant_id, event.user_id, event.id),
          structuredClone(event),
        );
      }
      for (const revision of mutation.revisions) {
        this.realWorldEventRevisions.set(
          `${revision.tenant_id}|${revision.user_id}|${revision.event_id}|${revision.revision}`,
          structuredClone(revision),
        );
      }
      const moved = new Set(mutation.memberships.map((membership) => membership.observation_id));
      for (const membership of this.realWorldEventMemberships.values()) {
        if (
          membership.tenant_id === access.tenantId
          && membership.user_id === access.userId
          && moved.has(membership.observation_id)
          && membership.valid_to_op === null
        ) membership.valid_to_op = mutation.operation.id;
      }
      for (const membership of mutation.memberships) {
        this.realWorldEventMemberships.set(
          `${membership.tenant_id}|${membership.user_id}|${membership.observation_id}|${membership.valid_from_op}`,
          structuredClone(membership),
        );
      }
      this.realWorldEventOperations.set(operationKey, structuredClone(mutation.operation));
      return structuredClone(mutation.operation);
    } catch (error) {
      this.realWorldEvents.clear();
      this.realWorldEventRevisions.clear();
      this.realWorldEventMemberships.clear();
      this.realWorldEventOperations.clear();
      for (const [key, value] of eventBackup) this.realWorldEvents.set(key, value);
      for (const [key, value] of revisionBackup) this.realWorldEventRevisions.set(key, value);
      for (const [key, value] of membershipBackup) this.realWorldEventMemberships.set(key, value);
      for (const [key, value] of operationBackup) this.realWorldEventOperations.set(key, value);
      throw error;
    }
  }

  retractRealWorldObservationsBySource(
    tenantId: string,
    userId: string,
    sourceMemoryId: string,
    retractedAt: string,
    resolverVersion: string,
  ): number {
    if (this.get(tenantId, userId, "archival", sourceMemoryId)) {
      this.statementRevocations.add(JSON.stringify([tenantId, userId, sourceMemoryId]));
    }
    let changed = 0;
    for (const observation of this.realWorldObservations.values()) {
      if (
        observation.tenant_id !== tenantId
        || observation.user_id !== userId
        || (observation.source_memory_id !== sourceMemoryId
          && observation.source_write_event_id !== sourceMemoryId)
        || observation.retracted_at !== null
      ) continue;
      observation.retracted_at = retractedAt;
      for (const relation of this.realWorldEventRelations.values()) {
        if (
          relation.tenant_id === tenantId
          && relation.user_id === userId
          && relation.invalidated_at === null
          && (relation.left_observation_id === observation.id
            || relation.right_observation_id === observation.id)
        ) relation.invalidated_at = retractedAt;
      }
      const operation: RealWorldEventOperation = {
        id: `rwo-op:retract:${observation.id}`,
        tenant_id: tenantId,
        user_id: userId,
        space_id: observation.space_id,
        visibility_key: observation.visibility_key,
        kind: "RETRACT_OBSERVATION",
        observation_id: observation.id,
        source_memory_id: sourceMemoryId,
        idempotency_key: `retract:${observation.id}`,
        resolver_version: resolverVersion,
        created_at: retractedAt,
      };
      this.realWorldEventOperations.set(
        `${tenantId}|${userId}|${operation.idempotency_key}`,
        operation,
      );
      const affectedEventIds = new Set<string>();
      for (const membership of this.realWorldEventMemberships.values()) {
        if (
          membership.tenant_id === tenantId
          && membership.user_id === userId
          && membership.observation_id === observation.id
          && membership.valid_to_op === null
        ) {
          membership.valid_to_op = operation.id;
          affectedEventIds.add(membership.event_id);
        }
      }
      for (const eventId of affectedEventIds) {
        const eventKey = this.realWorldEventKey(tenantId, userId, eventId);
        const event = this.realWorldEvents.get(eventKey);
        if (!event) continue;
        const hasActive = [...this.realWorldEventMemberships.values()].some((membership) => {
          if (membership.event_id !== eventId || membership.valid_to_op !== null) return false;
          const sourceObservation = this.realWorldObservations.get(
            `${tenantId}|${userId}|${membership.observation_id}`,
          );
          return sourceObservation?.retracted_at === null;
        });
        const next = {
          ...event,
          status: hasActive ? event.status : "retracted" as const,
          revision: event.revision + 1,
          updated_at: retractedAt,
        };
        this.realWorldEvents.set(eventKey, next);
        const body = canonicalJson(next);
        this.realWorldEventRevisions.set(
          `${tenantId}|${userId}|${eventId}|${next.revision}`,
          {
            event_id: eventId,
            tenant_id: tenantId,
            user_id: userId,
            revision: next.revision,
            canonical_json: body,
            revision_hash: createHash("sha256").update(body).digest("hex"),
            operation_id: operation.id,
            created_at: retractedAt,
          },
        );
      }
      changed += 1;
    }
    return changed;
  }

  retractInactiveRealWorldObservations(
    tenantId: string,
    userId: string,
    retractedAt: string,
    resolverVersion: string,
  ): number {
    const sourceIds = new Set<string>();
    for (const observation of this.realWorldObservations.values()) {
      if (
        observation.tenant_id !== tenantId
        || observation.user_id !== userId
        || observation.retracted_at !== null
      ) continue;
      const source = this.findById(tenantId, userId, observation.source_memory_id);
      if (!source || (source.belief_state !== undefined && source.belief_state !== "active")) {
        sourceIds.add(observation.source_memory_id);
      }
    }
    let changed = 0;
    for (const sourceId of sourceIds) {
      changed += this.retractRealWorldObservationsBySource(
        tenantId, userId, sourceId, retractedAt, resolverVersion,
      );
    }
    return changed;
  }

  insert(tenantId: string, userId: string, m: Memory): Memory {
    ensureMemoryQualityMetadata(m);
    // archival 自动 protected（hard rule）
    if (m.layer === "archival") {
      m.archival_protected = true;
    }
    // v0.6（RFC 0007）：derived 默认 valid_at=created_at；archival 不参与双时间。
    if (m.layer !== "archival" && m.valid_at === undefined) m.valid_at = m.created_at;
    // v0.8：与 SQLite 实现保持一致，未声明归属时落到「该用户私有」。
    if (!m.visibility) m.visibility = defaultVisibility(userId);
    this.data.set(this.key(tenantId, userId, m.layer, m.id), m);
    return m;
  }

  insertEmbedding(
    tenantId: string,
    userId: string,
    layer: Layer,
    recordId: string,
    embedding: Float32Array,
    modelId: string,
  ): void {
    const mem = this.data.get(this.key(tenantId, userId, layer, recordId));
    if (!mem) return;
    this.embeddings.set(`${tenantId}|${userId}|${layer}|${recordId}`, {
      vec: embedding,
      modelId,
      layer,
      scope: mem.scope,
    });
  }

  getEmbeddingMetadata(
    tenantId: string,
    userId: string,
    layer: Layer,
    recordId: string,
  ): { modelId: string; dim: number } | null {
    const row = this.embeddings.get(`${tenantId}|${userId}|${layer}|${recordId}`);
    return row ? { modelId: row.modelId, dim: row.vec.length } : null;
  }

  listArchivalIntegrityCandidates(
    tenantId: string,
    userId: string | undefined,
    modelId: string | undefined,
    dim: number | undefined,
    limit: number,
    filter: { activeOnly?: boolean; maxAttempts?: number } = {},
  ): Array<{ tenantId: string; userId: string; memory: Memory }> {
    const rows: Array<{ tenantId: string; userId: string; memory: Memory }> = [];
    const events = [...this.eventMetadata.values()]
      .filter((event) => event.tenant_id === tenantId && (userId === undefined || event.user_id === userId))
      .sort((left, right) => left.event_seq - right.event_seq || left.event_id.localeCompare(right.event_id));
    for (const event of events) {
      const memory = this.data.get(this.key(tenantId, event.user_id, "archival", event.event_id));
      if (!memory) continue;
      if (filter.activeOnly && memory.belief_state !== undefined && memory.belief_state !== "active") continue;
      const integrity = this.getEmbeddingIntegrityRecord(tenantId, event.user_id, event.event_id);
      if (filter.maxAttempts !== undefined && (integrity?.attempts ?? 0) > filter.maxAttempts) continue;
      if (modelId !== undefined && dim !== undefined) {
        const metadata = this.getEmbeddingMetadata(tenantId, event.user_id, "archival", event.event_id);
        if (metadata?.modelId === modelId && metadata.dim === dim) continue;
      }
      rows.push({ tenantId, userId: event.user_id, memory });
      if (rows.length >= limit) break;
    }
    return rows;
  }

  countArchivalEmbeddingHealth(
    tenantId: string,
    userId: string | undefined,
    modelId: string,
    dim: number,
  ): { total: number; healthy: number } {
    const rows = this.listArchivalIntegrityCandidates(
      tenantId, userId, undefined, undefined, Number.MAX_SAFE_INTEGER,
    );
    const healthy = rows.filter(({ userId: rowUserId, memory }) => {
      const metadata = this.getEmbeddingMetadata(tenantId, rowUserId, "archival", memory.id);
      return metadata?.modelId === modelId && metadata.dim === dim;
    }).length;
    return { total: rows.length, healthy };
  }

  getEmbeddingIntegrityRecord(tenantId: string, userId: string, eventId: string): EmbeddingIntegrityRecord | null {
    return this.embeddingIntegrity.get(JSON.stringify([tenantId, userId, eventId])) ?? null;
  }

  upsertEmbeddingIntegrityRecord(record: EmbeddingIntegrityRecord): void {
    const key = JSON.stringify([record.tenant_id, record.user_id, record.event_id]);
    const existing = this.embeddingIntegrity.get(key);
    this.embeddingIntegrity.set(key, { ...record, lease_owner: record.lease_owner ?? existing?.lease_owner ?? null,
      lease_until: record.lease_until ?? existing?.lease_until ?? null });
  }

  tryAcquireEmbeddingRepairLease(
    tenantId: string,
    userId: string,
    eventId: string,
    owner: string,
    leaseUntil: string,
    now: string,
  ): boolean {
    const key = JSON.stringify([tenantId, userId, eventId]);
    const current = this.embeddingIntegrity.get(key);
    if (current?.lease_owner && current.lease_owner !== owner && current.lease_until && current.lease_until > now) return false;
    this.embeddingIntegrity.set(key, current
      ? { ...current, lease_owner: owner, lease_until: leaseUntil }
      : {
          tenant_id: tenantId, user_id: userId, event_id: eventId, status: "pending",
          model_id: null, attempts: 0, last_error: null, updated_at: now,
          recovered_at: null, lease_owner: owner, lease_until: leaseUntil,
        });
    return true;
  }

  releaseEmbeddingRepairLease(tenantId: string, userId: string, eventId: string, owner: string): void {
    const key = JSON.stringify([tenantId, userId, eventId]);
    const current = this.embeddingIntegrity.get(key);
    if (current?.lease_owner === owner) {
      this.embeddingIntegrity.set(key, { ...current, lease_owner: null, lease_until: null });
    }
  }

  getEmbeddingCheckpoint(tenantId: string, userId: string, modelId: string, contentHash: string): Float32Array | null {
    return this.embeddingCheckpoints.get(JSON.stringify([tenantId, userId, modelId, contentHash])) ?? null;
  }

  putEmbeddingCheckpoint(tenantId: string, userId: string, modelId: string, contentHash: string, embedding: Float32Array): void {
    this.embeddingCheckpoints.set(JSON.stringify([tenantId, userId, modelId, contentHash]), embedding.slice());
  }

  deleteEmbeddingCheckpoint(tenantId: string, userId: string, modelId: string, contentHash: string): void {
    this.embeddingCheckpoints.delete(JSON.stringify([tenantId, userId, modelId, contentHash]));
  }

  getExtractionChunkCheckpoint(key: ExtractionChunkCheckpointKey): Memory[] | null {
    const storageKey = this.extractionChunkCheckpointKey(key);
    const value = this.extractionChunkCheckpoints.get(storageKey);
    if (!value) return null;
    if (value.expiresAt <= new Date().toISOString()) {
      this.extractionChunkCheckpoints.delete(storageKey);
      return null;
    }
    return structuredClone(value.result);
  }

  putExtractionChunkCheckpoint(checkpoint: ExtractionChunkCheckpoint): void {
    const key = this.extractionChunkCheckpointKey(checkpoint);
    this.extractionChunkCheckpoints.set(key, structuredClone(checkpoint));
  }

  deleteExtractionChunkCheckpoints(tenantId: string, userId: string, eventId: string): boolean {
    const prefix = JSON.stringify([tenantId, userId, eventId]).slice(0, -1) + ",";
    let deleted = false;
    for (const key of this.extractionChunkCheckpoints.keys()) {
      if (key.startsWith(prefix)) {
        this.extractionChunkCheckpoints.delete(key);
        deleted = true;
      }
    }
    return deleted;
  }

  deleteExpiredExtractionChunkCheckpoints(now: string): number {
    let deleted = 0;
    for (const [key, checkpoint] of this.extractionChunkCheckpoints) {
      if (checkpoint.expiresAt <= now) {
        this.extractionChunkCheckpoints.delete(key);
        deleted += 1;
      }
    }
    return deleted;
  }

  flushExtractionChunkDeletes(): void {
    // In-memory checkpoints disappear immediately on delete.
  }

  tryAcquireExtractionLease(
    tenantId: string,
    userId: string,
    eventId: string,
    owner: string,
    leaseUntil: string,
    now: string,
  ): boolean {
    const key = JSON.stringify([tenantId, userId, eventId]);
    const current = this.extractionLeases.get(key);
    if (current && current.leaseUntil > now) return false;
    this.extractionLeases.set(key, { owner, leaseUntil });
    return true;
  }

  renewExtractionLease(
    tenantId: string,
    userId: string,
    eventId: string,
    owner: string,
    leaseUntil: string,
  ): boolean {
    const key = JSON.stringify([tenantId, userId, eventId]);
    const current = this.extractionLeases.get(key);
    if (!current || current.owner !== owner) return false;
    this.extractionLeases.set(key, { owner, leaseUntil });
    return true;
  }

  releaseExtractionLease(tenantId: string, userId: string, eventId: string, owner: string): void {
    const key = JSON.stringify([tenantId, userId, eventId]);
    if (this.extractionLeases.get(key)?.owner === owner) this.extractionLeases.delete(key);
  }

  list(
    tenantId: string,
    userId: string,
    layer: Layer,
    opts: { scope?: string; limit?: number; offset?: number } = {},
  ): Memory[] {
    const prefix = `${tenantId}|${userId}|${layer}|`;
    const arr: Memory[] = [];
    for (const [k, v] of this.data) {
      if (!k.startsWith(prefix)) continue;
      if (opts.scope && v.scope !== opts.scope) continue;
      arr.push(v);
    }
    arr.sort((a, b) => b.created_at.localeCompare(a.created_at));
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? 100;
    return arr.slice(offset, offset + limit);
  }

  listAll(tenantId: string, userId: string): Memory[] {
    const out: Memory[] = [];
    for (const layer of LAYERS) {
      const prefix = `${tenantId}|${userId}|${layer}|`;
      const layerRows = [...this.data.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .map(([, value]) => value)
        .sort((left, right) =>
          right.created_at.localeCompare(left.created_at) || right.id.localeCompare(left.id));
      out.push(...layerRows);
    }
    return out;
  }

  get(tenantId: string, userId: string, layer: Layer, id: string): Memory | null {
    return this.data.get(this.key(tenantId, userId, layer, id)) ?? null;
  }

  searchFts(
    tenantId: string,
    userId: string,
    query: string,
    layers: Layer[],
    scope: string | string[] | undefined,
    topK: number,
    filter: SearchFilter = {},
  ): Memory[] {
    const tokens = /\p{Script=Han}/u.test(query)
      ? memorySearchTokens(query)
      : query.toLowerCase().split(/\s+/).filter((token) => token.length > 0);
    if (tokens.length === 0) return [];
    const scopeSet = Array.isArray(scope) && scope.length > 0 ? new Set(scope) : null;
    const singleScope = typeof scope === "string" ? scope : undefined;
    const scored: Array<{ memory: Memory; hits: number }> = [];
    for (const layer of layers) {
      const prefix = `${tenantId}|${userId}|${layer}|`;
      for (const [key, m] of this.data) {
        if (!key.startsWith(prefix)) continue;
        if (scopeSet && !scopeSet.has(m.scope)) continue;
        if (singleScope && m.scope !== singleScope) continue;
        if (filter.sensitiveOnly) {
          if (!m.sensitive) continue;
        } else if (!filter.includeSensitive && m.sensitive) {
          continue;
        }
        if (!filter.includeCold && m.cold) continue;
        // v0.6（RFC 0007/0008）：默认隐藏已失效记录
        if (!filter.includeInvalidated && m.belief_state && m.belief_state !== "active") continue;
        if (filter.viewer && !canView(m.visibility, filter.viewer)) continue;
        const lc = m.content.toLowerCase();
        let hits = 0;
        for (const t of tokens) {
          if (lc.includes(t)) hits++;
        }
        if (hits > 0) scored.push({ memory: m, hits });
      }
    }
    scored.sort((a, b) => b.hits - a.hits);
    return scored.slice(0, topK).map((s) => s.memory);
  }

  searchEmbedding(
    tenantId: string,
    userId: string,
    queryVec: Float32Array,
    layers: Layer[],
    scope: string | string[] | undefined,
    topK: number,
    filter: SearchFilter = {},
  ): Array<{ memory: Memory; score: number }> {
    const prefix = `${tenantId}|${userId}|`;
    const layerSet = new Set(layers);
    const scopeSet = Array.isArray(scope) && scope.length > 0 ? new Set(scope) : null;
    const singleScope = typeof scope === "string" ? scope : undefined;
    const scored: Array<{ key: string; score: number; layer: Layer; id: string }> = [];
    for (const [k, v] of this.embeddings) {
      if (!k.startsWith(prefix)) continue;
      if (!layerSet.has(v.layer)) continue;
      if (scopeSet && !scopeSet.has(v.scope)) continue;
      if (singleScope && v.scope !== singleScope) continue;
      const score = cosineSimLocal(queryVec, v.vec);
      const id = k.split("|").pop() as string;
      scored.push({ key: k, score, layer: v.layer, id });
    }
    scored.sort((a, b) => b.score - a.score);
    const out: Array<{ memory: Memory; score: number }> = [];
    for (const s of scored) {
      if (out.length >= topK) break;
      const mem = this.get(tenantId, userId, s.layer, s.id);
      if (!mem) continue;
      if (filter.sensitiveOnly && !mem.sensitive) continue;
      if (!filter.sensitiveOnly && !filter.includeSensitive && mem.sensitive) continue;
      if (!filter.includeCold && mem.cold) continue;
      // v0.6：默认隐藏已失效记录
      if (!filter.includeInvalidated && mem.belief_state && mem.belief_state !== "active") continue;
      if (filter.viewer && !canView(mem.visibility, filter.viewer)) continue;
      out.push({ memory: mem, score: s.score });
    }
    return out;
  }

  searchByTime(
    tenantId: string,
    userId: string,
    range: RecallTimeRange,
    layers: Layer[],
    scope: string | string[] | undefined,
    topK: number,
    filter: SearchFilter = {},
  ): Memory[] {
    const scopeSet = Array.isArray(scope) && scope.length > 0 ? new Set(scope) : null;
    const singleScope = typeof scope === "string" ? scope : undefined;
    const matches: Array<{ memory: Memory; timestamp: number }> = [];
    const from = parseMemoryTimestamp(range.from);
    const to = parseMemoryTimestamp(range.to);
    const layerSet = new Set(layers);
    for (const memory of this.listAll(tenantId, userId)) {
        if (!layerSet.has(memory.layer)) continue;
        if (scopeSet && !scopeSet.has(memory.scope)) continue;
        if (singleScope && memory.scope !== singleScope) continue;
        if (filter.sensitiveOnly && !memory.sensitive) continue;
        if (!filter.sensitiveOnly && !filter.includeSensitive && memory.sensitive) continue;
        if (!filter.includeCold && memory.cold) continue;
        if (!filter.includeInvalidated && memory.belief_state && memory.belief_state !== "active") continue;
        if (filter.viewer && !canView(memory.visibility, filter.viewer)) continue;
        const timestamp = parseMemoryTimestamp(memory.event_at ?? memory.valid_at ?? memory.created_at);
        if (timestamp === null) continue;
        if (from !== null && timestamp < from) continue;
        if (to !== null && timestamp > to) continue;
        matches.push({ memory, timestamp });
    }
    matches.sort((left, right) =>
      right.timestamp - left.timestamp || right.memory.id.localeCompare(left.memory.id));
    return matches.slice(0, topK).map((item) => item.memory);
  }
  delete(tenantId: string, userId: string, layer: Layer, id: string): void {
    if (layer === "archival") {
      throw new Error("[nemos] archival 不允许直接 delete（spec I3）");
    }
    this.data.delete(this.key(tenantId, userId, layer, id));
    this.embeddings.delete(`${tenantId}|${userId}|${layer}|${id}`);
    for (const [key, entry] of this.claims) {
      if (entry.tenant_id === tenantId && entry.user_id === userId && entry.memory_id === id) this.claims.delete(key);
    }
    for (const [key, edge] of this.provenance) {
      if (edge.tenant_id === tenantId && edge.user_id === userId && (edge.source_id === id || edge.derived_id === id)) this.provenance.delete(key);
    }
  }

  stats(tenantId: string, userId: string): {
    total: number;
    by_layer: Record<Layer, number>;
    by_scope: Record<string, number>;
  } {
    const byLayer: Record<Layer, number> = {
      archival: 0,
      episodic: 0,
      semantic: 0,
      personal_semantic: 0,
      procedural: 0,
    };
    const byScope: Record<string, number> = {};
    let total = 0;
    for (const layer of LAYERS) {
      const arr = this.list(tenantId, userId, layer, { limit: 100000 });
      byLayer[layer] = arr.length;
      total += arr.length;
      for (const m of arr) {
        byScope[m.scope] = (byScope[m.scope] || 0) + 1;
      }
    }
    return { total, by_layer: byLayer, by_scope: byScope };
  }

  ensureEventMetadata(input: Omit<EventMetadata, "event_seq">): EventMetadata {
    const existing = this.eventMetadata.get(input.event_id);
    if (existing) return existing;
    const sequenceKey = `${input.tenant_id}|${input.user_id}|${input.space_id}`;
    const event_seq = (this.eventSequences.get(sequenceKey) ?? 0) + 1;
    this.eventSequences.set(sequenceKey, event_seq);
    const event = { ...input, event_seq };
    this.eventMetadata.set(input.event_id, event);
    return event;
  }
  getEventMetadata(eventId: string): EventMetadata | null {
    return this.eventMetadata.get(eventId) ?? null;
  }
  getLatestEventSeq(tenantId: string, userId: string, spaceId: string): number {
    return this.eventSequences.get(`${tenantId}|${userId}|${spaceId}`) ?? 0;
  }
  upsertLifecycleStage(record: LifecycleStageRecord): void {
    this.lifecycleStages.set(`${record.event_id}|${record.stage}|${record.algorithm_version}`, { ...record });
  }
  getLifecycleStage(eventId: string, stage: LifecycleStage, algorithmVersion: string): LifecycleStageRecord | null {
    return this.lifecycleStages.get(`${eventId}|${stage}|${algorithmVersion}`) ?? null;
  }
  listLifecycleStages(eventId: string): LifecycleStageRecord[] {
    return [...this.lifecycleStages.values()].filter((row) => row.event_id === eventId);
  }
  getReflectionState(tenantId: string, userId: string, spaceId: string): ReflectionState {
    const key = `${tenantId}|${userId}|${spaceId}`;
    return this.reflectionStates.get(key) ?? {
      tenant_id: tenantId, user_id: userId, space_id: spaceId, last_event_seq: 0,
      last_run_at: null, algorithm_version: LIFECYCLE_ALGORITHM_VERSION,
      lease_owner: null, lease_until: null, last_error: null,
    };
  }
  tryAcquireReflectionLease(tenantId: string, userId: string, spaceId: string, owner: string, leaseUntil: string, now: string): boolean {
    const state = this.getReflectionState(tenantId, userId, spaceId);
    if (state.lease_owner && state.lease_until && state.lease_until > now && state.lease_owner !== owner) return false;
    this.updateReflectionState({ ...state, lease_owner: owner, lease_until: leaseUntil });
    return true;
  }
  updateReflectionState(state: ReflectionState): void {
    this.reflectionStates.set(`${state.tenant_id}|${state.user_id}|${state.space_id}`, { ...state });
  }
  // v0.7.1 事实收敛 -----------------------------------------------------------
  listClaimEntries(tenantId: string, userId: string, spaceId: string, claimKey: string): ClaimIndexEntry[] {
    const canonical = this.resolveCanonicalClaimKey(claimKey, { tenantId, userId });
    const prefix = `${tenantId}|${userId}|${spaceId}|${canonical}|`;
    return [...this.claims.entries()].filter(([key]) => key.startsWith(prefix)).map(([, value]) => ({ ...value }));
  }
  upsertClaimEntry(entry: ClaimIndexEntry): void {
    this.claims.set(`${entry.tenant_id}|${entry.user_id}|${entry.space_id}|${entry.claim_key}|${entry.memory_id}`, { ...entry });
  }
  updateMemoryBeliefState(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    state: Memory["belief_state"],
    opts: { invalidAt?: string; expiredAt?: string; correctedBy?: string; supersedes?: string } = {},
  ): void {
    if (layer === "archival") return;
    const memory = this.data.get(this.key(tenantId, userId, layer, id));
    if (!memory) return;
    const previousState = memory.belief_state ?? "active";
    const changedState = state ?? "active";
    if (state && state !== "active") memory.belief_state = state;
    else delete memory.belief_state;
    if (opts.invalidAt) memory.invalid_at = opts.invalidAt;
    if (opts.expiredAt) memory.expired_at = opts.expiredAt;
    if (opts.supersedes) memory.supersedes = opts.supersedes;
    if (opts.correctedBy) memory.corrected_by = [...new Set([...(memory.corrected_by ?? []), opts.correctedBy])];
    for (const entry of this.claims.values()) {
      if (entry.tenant_id === tenantId && entry.user_id === userId && entry.memory_id === id) {
        entry.status = state ?? "active";
        entry.updated_at = nowIso();
      }
    }
    if (previousState !== changedState) {
      this.memoryStateSequence += 1;
      this.memoryStateHistory.push({
        seq: this.memoryStateSequence,
        tenantId,
        userId,
        layer,
        memoryId: id,
        changedState,
      });
    }
  }
  addMemorySourceEvent(tenantId: string, userId: string, layer: Layer, id: string, sourceEventId: string): void {
    const memory = this.data.get(this.key(tenantId, userId, layer, id));
    if (!memory || layer === "archival") return;
    memory.source_event_ids = [...new Set([...(memory.source_event_ids ?? []), sourceEventId])];
    ensureMemoryQualityMetadata(memory);
  }
  rekeyMemoryClaim(tenantId: string, userId: string, layer: Layer, id: string, claimKey: string): void {
    const memory = this.data.get(this.key(tenantId, userId, layer, id));
    if (!memory || !memory.claim_key) return;
    const oldEntries = [...this.claims.entries()].filter(([, entry]) => entry.tenant_id === tenantId && entry.user_id === userId && entry.memory_id === id);
    for (const [key, entry] of oldEntries) {
      this.claims.delete(key);
      memory.claim_key = claimKey;
      this.upsertClaimEntry({ ...entry, claim_key: claimKey, updated_at: nowIso() });
    }
  }
  recordClaimKeyAlias(
    oldClaimKey: string,
    canonicalClaimKey: string,
    operationId: string,
    _createdAt: string,
    namespace?: StorageNamespace,
  ): void {
    const operationOwner = this.operations.get(operationId);
    if (operationOwner && namespace) {
      const userMismatch = namespace.userId !== undefined && namespace.userId !== operationOwner.user_id;
      if (namespace.tenantId !== operationOwner.tenant_id || userMismatch) {
        throw new Error(`[nemos] claim alias namespace does not match operation owner: ${operationId}`);
      }
    }
    const owner = operationOwner
      ? { tenantId: operationOwner.tenant_id, userId: operationOwner.user_id }
      : namespace;
    this.claimAliases.set(this.claimAliasKey(oldClaimKey, owner), canonicalClaimKey);
  }
  resolveCanonicalClaimKey(claimKey: string, namespace?: StorageNamespace): string {
    let current = claimKey;
    const visited = new Set<string>();
    while (!visited.has(current)) {
      visited.add(current);
      const next = namespace?.userId !== undefined
        ? this.claimAliases.get(this.claimAliasKey(current, namespace))
        : this.resolveUnambiguousMemoryAlias(current, namespace?.tenantId);
      if (!next) break;
      current = next;
    }
    return current;
  }
  private claimAliasKey(claimKey: string, namespace?: StorageNamespace): string {
    return JSON.stringify([namespace?.tenantId ?? null, namespace?.userId ?? null, claimKey]);
  }
  private resolveUnambiguousMemoryAlias(claimKey: string, tenantId?: string): string | undefined {
    const candidates = new Set<string>();
    for (const [rawKey, canonical] of this.claimAliases) {
      const parsed = JSON.parse(rawKey) as [string | null, string | null, string];
      if (parsed[2] !== claimKey) continue;
      if (tenantId !== undefined && parsed[0] !== tenantId) continue;
      candidates.add(canonical);
      if (candidates.size > 1) return undefined;
    }
    return candidates.values().next().value as string | undefined;
  }
  insertMemoryOperation(operation: MemoryOperation): void {
    if (!this.operations.has(operation.id)) this.operations.set(operation.id, { ...operation, subject_memory_ids: [...operation.subject_memory_ids] });
  }
  listMemoryOperations(tenantId: string, userId: string, claimKey?: string): MemoryOperation[] {
    return [...this.operations.values()]
      .filter((item) => item.tenant_id === tenantId && item.user_id === userId && (!claimKey || item.claim_key === claimKey))
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  }
  insertProvenanceEdge(edge: ProvenanceEdge): void {
    const key = `${edge.tenant_id}|${edge.user_id}|${edge.source_id}|${edge.derived_id}|${edge.relation}`;
    if (!this.provenance.has(key)) this.provenance.set(key, { ...edge });
  }
  listProvenanceFrom(tenantId: string, userId: string, sourceId: string): ProvenanceEdge[] {
    return [...this.provenance.values()].filter((edge) => edge.tenant_id === tenantId && edge.user_id === userId && edge.source_id === sourceId);
  }
  listProvenanceTo(tenantId: string, userId: string, derivedId: string): ProvenanceEdge[] {
    return [...this.provenance.values()].filter((edge) => edge.tenant_id === tenantId && edge.user_id === userId && edge.derived_id === derivedId);
  }
  resolveCanonicalSubject(tenantId: string, userId: string, spaceId: string, subjectId: string): string {
    return this.identities.get(`${tenantId}|${userId}|${spaceId}|${subjectId}`) ?? subjectId;
  }
  applyIdentityOperation(operation: IdentityOperation): void {
    this.identityOperations.set(operation.id, { ...operation, subject_ids: [...operation.subject_ids] });
    if (operation.kind === "MERGE") {
      for (const subjectId of operation.subject_ids) {
        this.identities.set(`${operation.tenant_id}|${operation.user_id}|${operation.space_id}|${subjectId}`, operation.canonical_subject_id);
      }
      return;
    }
    const reversed = operation.reverses_operation_id ? this.identityOperations.get(operation.reverses_operation_id) : null;
    for (const subjectId of reversed?.subject_ids ?? operation.subject_ids) {
      this.identities.delete(`${operation.tenant_id}|${operation.user_id}|${operation.space_id}|${subjectId}`);
    }
  }
  getIdentityOperation(tenantId: string, userId: string, operationId: string): IdentityOperation | null {
    const operation = this.identityOperations.get(operationId);
    return operation && operation.tenant_id === tenantId && operation.user_id === userId ? { ...operation, subject_ids: [...operation.subject_ids] } : null;
  }
  recordIdentityMemoryStateChange(change: IdentityMemoryStateChangeInput): void {
    const historySeq = this.memoryStateHistory
      .filter((entry) =>
        entry.tenantId === change.tenantId
        && entry.userId === change.userId
        && entry.layer === change.layer
        && entry.memoryId === change.memoryId
        && entry.changedState === change.changedState)
      .reduce((max, entry) => Math.max(max, entry.seq), 0);
    const key = JSON.stringify([
      change.tenantId,
      change.userId,
      change.operationId,
      change.layer,
      change.memoryId,
    ]);
    this.identityMemoryStateChanges.set(key, { ...change, historySeq });
  }
  listIdentityMemoryStateChanges(
    tenantId: string,
    userId: string,
    operationId: string,
  ): IdentityMemoryStateChange[] {
    return [...this.identityMemoryStateChanges.values()]
      .filter((change) =>
        change.tenantId === tenantId
        && change.userId === userId
        && change.operationId === operationId)
      .map(({ historySeq, ...change }) => ({
        ...change,
        superseded: this.memoryStateHistory.some((entry) =>
          entry.tenantId === change.tenantId
          && entry.userId === change.userId
          && entry.layer === change.layer
          && entry.memoryId === change.memoryId
          && entry.seq > historySeq),
      }));
  }
  // v0.3 新增 ----------------------------------------------------------------
  findById(tenantId: string, userId: string, id: string): Memory | null {
    for (const layer of LAYERS) {
      const m = this.get(tenantId, userId, layer, id);
      if (m) return m;
    }
    return null;
  }

  updateEntities(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    entities: string[],
  ): void {
    const m = this.data.get(this.key(tenantId, userId, layer, id));
    if (!m) return;
    m.entities = entities.length > 0 ? [...entities] : undefined;
  }

  updateRelated(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    related: string[],
  ): void {
    const m = this.data.get(this.key(tenantId, userId, layer, id));
    if (!m) return;
    m.related = related.length > 0 ? [...related] : undefined;
  }

  findByEntity(
    tenantId: string,
    userId: string,
    entity: string,
    opts: { scope?: string; topK?: number; excludeId?: string } = {},
  ): Memory[] {
    const topK = opts.topK ?? 20;
    const needle = entity.toLowerCase().trim();
    if (!needle) return [];
    const out: Memory[] = [];
    const prefix = `${tenantId}|${userId}|`;
    for (const [k, m] of this.data) {
      if (!k.startsWith(prefix)) continue;
      if (opts.excludeId && m.id === opts.excludeId) continue;
      if (opts.scope && m.scope !== opts.scope) continue;
      if (!m.entities) continue;
      const matched = m.entities.some((e) => e.toLowerCase() === needle);
      if (matched) {
        out.push(m);
        if (out.length >= topK) break;
      }
    }
    return out;
  }

  enqueueIngest(
    row: Omit<IngestQueueRow, "updated_at" | "completed_at" | "derived_count" | "next_attempt_at">,
  ): IngestQueueRow {
    const full: IngestQueueRow = {
      ...row,
      updated_at: row.created_at,
      completed_at: row.status === "completed" ? row.created_at : null,
      derived_count: row.status === "completed" ? 0 : null,
      next_attempt_at: row.created_at,
    };
    this.queue.set(row.id, full);
    return full;
  }

  getQueueRow(id: string, namespace?: StorageNamespace): IngestQueueRow | null {
    const row = this.queue.get(id) ?? null;
    return row && this.queueRowMatchesNamespace(row, namespace) ? row : null;
  }

  takeNextQueued(
    readyAt = new Date().toISOString(),
    namespace?: StorageNamespace,
  ): IngestQueueRow | null {
    const arr: IngestQueueRow[] = [];
    for (const r of this.queue.values()) {
      if (r.status === "queued" && r.next_attempt_at <= readyAt && this.queueRowMatchesNamespace(r, namespace)) {
        arr.push(r);
      }
    }
    arr.sort((a, b) => a.next_attempt_at.localeCompare(b.next_attempt_at) || a.created_at.localeCompare(b.created_at));
    const next = arr[0] ?? null;
    if (next) {
      // 与 SQLite 实现对齐：出队即原子认领（标 analyzing）
      next.status = "analyzing";
      next.updated_at = new Date().toISOString();
    }
    return next;
  }

  updateQueueStatus(
    id: string,
    patch: {
      status?: IngestStatus;
      attempts?: number;
      last_error?: string | null;
      completed_at?: string | null;
      derived_count?: number | null;
      next_attempt_at?: string;
    },
    namespace?: StorageNamespace,
  ): void {
    const r = this.queue.get(id);
    if (!r || !this.queueRowMatchesNamespace(r, namespace)) return;
    if (patch.status !== undefined) r.status = patch.status;
    if (patch.attempts !== undefined) r.attempts = patch.attempts;
    if (patch.last_error !== undefined) r.last_error = patch.last_error;
    if (patch.completed_at !== undefined) r.completed_at = patch.completed_at;
    if (patch.derived_count !== undefined) r.derived_count = patch.derived_count;
    if (patch.next_attempt_at !== undefined) r.next_attempt_at = patch.next_attempt_at;
    r.updated_at = new Date().toISOString();
  }

  resetStaleAnalyzing(leaseMs = 0, namespace?: StorageNamespace): number {
    const cutoff = leaseMs > 0 ? new Date(Date.now() - leaseMs).toISOString() : null;
    let n = 0;
    for (const r of this.queue.values()) {
      if (r.status === "analyzing" && this.queueRowMatchesNamespace(r, namespace)) {
        if (cutoff && r.updated_at >= cutoff) continue;
        r.status = "queued";
        r.updated_at = new Date().toISOString();
        r.next_attempt_at = r.updated_at;
        n++;
      }
    }
    return n;
  }

  private queueRowMatchesNamespace(row: IngestQueueRow, namespace?: StorageNamespace): boolean {
    if (!namespace) return true;
    return row.tenant_id === namespace.tenantId
      && (namespace.userId === undefined || row.user_id === namespace.userId);
  }

  listPendingByUser(tenantId: string, userId: string): IngestQueueRow[] {
    const arr: IngestQueueRow[] = [];
    for (const r of this.queue.values()) {
      if (r.tenant_id !== tenantId || r.user_id !== userId) continue;
      if (r.status === "queued" || r.status === "analyzing" || r.status === "failed") {
        arr.push(r);
      }
    }
    arr.sort((a, b) => a.next_attempt_at.localeCompare(b.next_attempt_at) || a.created_at.localeCompare(b.created_at));
    return arr;
  }

  // v0.4 新增 ----------------------------------------------------------------
  touchAccess(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    nextStability: number,
  ): void {
    if (layer === "archival") return;
    const m = this.data.get(this.key(tenantId, userId, layer, id));
    if (!m) return;
    if (m.archival_protected) return;
    m.last_accessed = new Date().toISOString();
    m.access_count = (m.access_count ?? 0) + 1;
    m.stability = nextStability;
  }

  listDecayCandidates(limit = 500, namespace?: StorageNamespace): DecayCandidate[] {
    const out: DecayCandidate[] = [];
    for (const m of this.data.values()) {
      if (m.layer === "archival") continue;
      if (m.archival_protected) continue;
      const parts = this.findKeyFor(m);
      if (!parts) continue;
      if (namespace && parts.tenant !== namespace.tenantId) continue;
      if (namespace?.userId !== undefined && parts.user !== namespace.userId) continue;
      out.push({
        id: m.id,
        layer: m.layer,
        tenant_id: parts.tenant,
        user_id: parts.user,
        last_accessed: m.last_accessed,
        access_count: m.access_count ?? 0,
        stability: m.stability,
        sensitive: m.sensitive ? 1 : 0,
        cold: m.cold ? 1 : 0,
        cold_at: m.cold_at ?? null,
        archival_protected: 0,
        last_decay_at: m.last_decay_at ?? null,
      });
    }
    // 游标语义与 SQLite 对齐：最久未做 decay 检查的优先（null 最前），轮转整库
    out.sort((a, b) => {
      const da = a.last_decay_at ?? "";
      const dbb = b.last_decay_at ?? "";
      return da === dbb ? a.last_accessed.localeCompare(b.last_accessed) : da.localeCompare(dbb);
    });
    return out.slice(0, limit);
  }

  private findKeyFor(m: Memory): { tenant: string; user: string } | null {
    for (const [k, v] of this.data) {
      if (v === m) {
        const parts = k.split("|");
        return { tenant: parts[0]!, user: parts[1]! };
      }
    }
    return null;
  }

  markCold(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    coldAt: string,
  ): void {
    if (layer === "archival") return;
    const m = this.data.get(this.key(tenantId, userId, layer, id));
    if (!m || m.archival_protected) return;
    m.cold = true;
    m.cold_at = coldAt;
  }

  clearCold(tenantId: string, userId: string, layer: Layer, id: string): void {
    if (layer === "archival") return;
    const m = this.data.get(this.key(tenantId, userId, layer, id));
    if (!m) return;
    m.cold = false;
    m.cold_at = undefined;
  }

  updateDecayMeta(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    retrievability: number,
    lastDecayAt: string,
  ): void {
    if (layer === "archival") return;
    const m = this.data.get(this.key(tenantId, userId, layer, id));
    if (!m) return;
    m.retrievability = retrievability;
    m.last_decay_at = lastDecayAt;
  }

  listColdByUser(tenantId: string, userId: string): Memory[] {
    const out: Memory[] = [];
    const prefix = `${tenantId}|${userId}|`;
    for (const [k, m] of this.data) {
      if (!k.startsWith(prefix)) continue;
      if (m.layer === "archival") continue;
      if (m.cold) out.push(m);
    }
    out.sort((a, b) => (b.cold_at ?? "").localeCompare(a.cold_at ?? ""));
    return out;
  }

  countEpisodicSinceLastReflect(
    tenantId: string,
    userId: string,
    sinceIso: string | null,
  ): number {
    let n = 0;
    const prefix = `${tenantId}|${userId}|episodic|`;
    for (const [k, m] of this.data) {
      if (!k.startsWith(prefix)) continue;
      if (sinceIso && m.created_at <= sinceIso) continue;
      n++;
    }
    return n;
  }

  listRecentEpisodic(tenantId: string, userId: string, limit: number): Memory[] {
    return this.list(tenantId, userId, "episodic", { limit });
  }

  listEpisodicByEventSeq(
    tenantId: string,
    userId: string,
    spaceId: string,
    afterSeq: number,
    upToSeq: number,
  ): Memory[] {
    return this.list(tenantId, userId, "episodic", { limit: 100000 })
      .map((memory) => ({ memory, event: this.eventMetadata.get(memory.archival_ref ?? memory.id) }))
      .filter(({ event }) => event?.space_id === spaceId && event.event_seq > afterSeq && event.event_seq <= upToSeq)
      .sort((a, b) => b.event!.event_seq - a.event!.event_seq)
      .map(({ memory }) => memory);
  }
  listPersonalSemantic(tenantId: string, userId: string): Memory[] {
    return this.list(tenantId, userId, "personal_semantic", { limit: 200 });
  }

  // v0.6（RFC 0007 §2.2）------------------------------------------------------
  markInvalidated(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    opts: { invalidAt: string; expiredAt?: string; correctedBy?: string },
  ): void {
    if (layer === "archival") return;
    const m = this.data.get(this.key(tenantId, userId, layer, id));
    if (!m) return;
    m.belief_state = "invalidated";
    m.invalid_at = opts.invalidAt;
    if (opts.expiredAt) m.expired_at = opts.expiredAt;
    if (opts.correctedBy) {
      const cb = new Set(m.corrected_by ?? []);
      cb.add(opts.correctedBy);
      m.corrected_by = Array.from(cb);
    }
    for (const entry of this.claims.values()) {
      if (entry.tenant_id === tenantId && entry.user_id === userId && entry.memory_id === id) {
        entry.status = "invalidated";
        entry.updated_at = nowIso();
      }
    }
  }

  // v0.5 领域轴 ---------------------------------------------------------------
  ensureGlobalDomain(tenantId: string, userId: string): Domain {
    const existing = this.getDomain(tenantId, userId, GLOBAL_DOMAIN_ID);
    if (existing) return existing;
    const now = nowIso();
    const g: Domain = {
      id: GLOBAL_DOMAIN_ID,
      tenant_id: tenantId,
      user_id: userId,
      label: "GLOBAL",
      prototype_vec: null,
      parent_id: undefined,
      level: 0,
      status: "hot",
      origin: "seed",
      always_on: true,
      load_count: 0,
      retrievability: 1.0,
      last_routed_at: undefined,
      created_at: now,
      updated_at: now,
    };
    this.upsertDomain(tenantId, userId, g);
    return g;
  }
  upsertDomain(tenantId: string, userId: string, domain: Domain): void {
    this.domains.set(`${tenantId}|${userId}|${domain.id}`, { ...domain });
  }
  getDomain(tenantId: string, userId: string, id: string): Domain | null {
    return this.domains.get(`${tenantId}|${userId}|${id}`) ?? null;
  }
  listDomains(tenantId: string, userId: string, opts?: { includeCold?: boolean }): Domain[] {
    const prefix = `${tenantId}|${userId}|`;
    const out: Domain[] = [];
    for (const [k, v] of this.domains) {
      if (!k.startsWith(prefix)) continue;
      if (!opts?.includeCold && v.status === "cold") continue;
      out.push(v);
    }
    return out;
  }
  setMemoryDomains(
    tenantId: string,
    userId: string,
    memoryId: string,
    links: MemoryDomain[],
  ): void {
    this.memDomains.set(`${tenantId}|${userId}|${memoryId}`, links.map((l) => ({ ...l })));
  }
  getMemoryDomainsFor(tenantId: string, userId: string, memoryIds: string[]): MemoryDomain[] {
    const out: MemoryDomain[] = [];
    for (const id of memoryIds) {
      const links = this.memDomains.get(`${tenantId}|${userId}|${id}`);
      if (links) out.push(...links);
    }
    return out;
  }
  getDomainMemberIds(tenantId: string, userId: string, domainId: string): string[] {
    const prefix = `${tenantId}|${userId}|`;
    const out: string[] = [];
    for (const [k, links] of this.memDomains) {
      if (!k.startsWith(prefix)) continue;
      if (links.some((l) => l.domain_id === domainId)) {
        out.push(k.slice(prefix.length));
      }
    }
    return out;
  }
  getEmbedding(tenantId: string, userId: string, recordId: string): Float32Array | null {
    const suffix = `|${recordId}`;
    const prefix = `${tenantId}|${userId}|`;
    for (const [k, v] of this.embeddings) {
      if (k.startsWith(prefix) && k.endsWith(suffix)) return v.vec;
    }
    return null;
  }
  touchDomainRouted(tenantId: string, userId: string, domainId: string, at: string): void {
    const d = this.getDomain(tenantId, userId, domainId);
    if (!d) return;
    this.upsertDomain(tenantId, userId, {
      ...d,
      load_count: d.load_count + 1,
      last_routed_at: at,
      updated_at: at,
    });
  }
  listAffinities(tenantId: string, userId: string, domainId: string): DomainAffinity[] {
    const prefix = `${tenantId}|${userId}|`;
    const out: DomainAffinity[] = [];
    for (const [k, v] of this.affinity) {
      if (!k.startsWith(prefix)) continue;
      if (v.domain_a === domainId || v.domain_b === domainId) out.push(v);
    }
    return out;
  }
  upsertAffinity(
    tenantId: string,
    userId: string,
    domainA: string,
    domainB: string,
    affinityDelta: number,
    at: string,
  ): void {
    const a = domainA < domainB ? domainA : domainB;
    const b = domainA < domainB ? domainB : domainA;
    const key = `${tenantId}|${userId}|${a}|${b}`;
    const cur = this.affinity.get(key);
    this.affinity.set(key, {
      domain_a: a,
      domain_b: b,
      affinity: (cur?.affinity ?? 0) + affinityDelta,
      updated_at: at,
    });
  }

  // v0.5 前瞻记忆 -------------------------------------------------------------
  upsertStoryline(tenantId: string, userId: string, s: Storyline): Storyline {
    const stored: Storyline = { ...s, tenant_id: tenantId, user_id: userId };
    this.storylines.set(`${tenantId}|${userId}|${s.id}`, stored);
    return stored;
  }
  getStoryline(tenantId: string, userId: string, id: string): Storyline | null {
    const found = this.storylines.get(`${tenantId}|${userId}|${id}`);
    return found ? { ...found } : null;
  }
  listStorylines(tenantId: string, userId: string, query: StorylineQuery = {}): Storyline[] {
    const prefix = `${tenantId}|${userId}|`;
    const all = [...this.storylines.entries()]
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => ({ ...value }))
      .filter((s) => !query.status || query.status.length === 0 || query.status.includes(s.status))
      .filter((s) => !query.scope || s.scope === query.scope)
      .filter((s) => !query.participantId || s.participant_ids.includes(query.participantId));
    // 与 SQLite 实现同一套 tiebreak，保证两种存储给出相同顺序。
    all.sort(
      (a, b) =>
        b.last_event_at.localeCompare(a.last_event_at) ||
        b.created_at.localeCompare(a.created_at) ||
        b.id.localeCompare(a.id),
    );
    return all.slice(0, query.limit ?? 50);
  }
  patchStoryline(
    tenantId: string,
    userId: string,
    id: string,
    patch: StorylinePatch,
    now: string,
  ): Storyline | null {
    const current = this.storylines.get(`${tenantId}|${userId}|${id}`);
    if (!current) return null;
    const participants = [...current.participant_ids];
    for (const participant of patch.add_participants ?? []) {
      if (participant && !participants.includes(participant)) participants.push(participant);
    }
    const next: Storyline = {
      ...current,
      title: patch.title ?? current.title,
      status: patch.status ?? current.status,
      participant_ids: participants,
      open_threads: patch.open_threads ?? current.open_threads,
      updated_at: now,
      last_event_at: patch.touch ? now : current.last_event_at,
    };
    if (patch.digest !== undefined) next.digest = patch.digest;
    return this.upsertStoryline(tenantId, userId, next);
  }
  deleteStoryline(tenantId: string, userId: string, id: string): boolean {
    return this.storylines.delete(`${tenantId}|${userId}|${id}`);
  }

  insertProspective(tenantId: string, userId: string, p: Prospective): Prospective {
    this.prospectives.set(`${tenantId}|${userId}|${p.id}`, { ...p });
    return p;
  }
  getProspective(tenantId: string, userId: string, id: string): Prospective | null {
    return this.prospectives.get(`${tenantId}|${userId}|${id}`) ?? null;
  }
  listProspective(
    tenantId: string,
    userId: string,
    opts?: { limit?: number; scope?: string },
  ): Prospective[] {
    const prefix = `${tenantId}|${userId}|`;
    let out: Prospective[] = [];
    for (const [k, v] of this.prospectives) {
      if (!k.startsWith(prefix)) continue;
      if (opts?.scope && v.scope !== opts.scope) continue;
      out.push(v);
    }
    out.sort((a, b) => (a.created_at < b.created_at ? 1 : -1));
    if (opts?.limit) out = out.slice(0, opts.limit);
    return out;
  }
  searchProspectiveByCue(
    tenantId: string,
    userId: string,
    query: string,
    queryVec: Float32Array | null,
    topK: number,
  ): Array<{ prospective: Prospective; score: number }> {
    const all = this.listProspective(tenantId, userId);
    let scored: Array<{ prospective: Prospective; score: number }>;
    if (queryVec) {
      scored = all
        .map((p) => ({
          prospective: p,
          score: p.cue_vec ? cosineSimLocal(queryVec, p.cue_vec) : 0,
        }))
        .filter((x) => x.score > 0);
    } else {
      const q = query.toLowerCase();
      scored = all
        .map((p) => ({
          prospective: p,
          score: p.cue.toLowerCase().includes(q) ? 1 : 0,
        }))
        .filter((x) => x.score > 0);
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topK);
  }
  updateProspective(
    tenantId: string,
    userId: string,
    id: string,
    patch: ProspectivePatch,
  ): void {
    const cur = this.getProspective(tenantId, userId, id);
    if (!cur) return;
    this.prospectives.set(`${tenantId}|${userId}|${id}`, {
      ...cur,
      ...(patch.projection !== undefined ? { projection: patch.projection } : {}),
      ...(patch.confidence !== undefined ? { confidence: patch.confidence } : {}),
      ...(patch.prediction_log !== undefined ? { prediction_log: patch.prediction_log } : {}),
      ...(patch.retrievability !== undefined ? { retrievability: patch.retrievability } : {}),
      ...(patch.last_verified_at !== undefined ? { last_verified_at: patch.last_verified_at } : {}),
      ...(patch.last_accessed !== undefined ? { last_accessed: patch.last_accessed } : {}),
    });
  }

  close(): void {
    this.data.clear();
    this.embeddings.clear();
    this.extractionChunkCheckpoints.clear();
    this.extractionLeases.clear();
    this.queue.clear();
    this.memoryStateHistory.length = 0;
    this.identityMemoryStateChanges.clear();
    this.domains.clear();
    this.memDomains.clear();
    this.affinity.clear();
    this.prospectives.clear();
    this.realWorldObservations.clear();
    this.realWorldObservationKeys.clear();
    this.realWorldEventOperations.clear();
    this.realWorldEvents.clear();
    this.realWorldEventRevisions.clear();
    this.realWorldEventMemberships.clear();
    this.realWorldEventIdentityAssessments.clear();
    this.realWorldEventRelations.clear();
  }

  private extractionChunkCheckpointKey(key: ExtractionChunkCheckpointKey): string {
    return JSON.stringify([
      key.tenantId,
      key.userId,
      key.eventId,
      key.spaceId,
      key.inputHash,
      key.modelId,
      key.parametersHash,
      key.chunkIndex,
      key.chunkHash,
    ]);
  }
}
