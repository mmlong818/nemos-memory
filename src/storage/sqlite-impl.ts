// storage/sqlite-impl.ts — Storage 的 SQLite 实现（better-sqlite3）
//
// 设计要点：
// - 5 张表对应 5 层（archival / episodic / semantic / personal_semantic / procedural）
// - archival 表 schema 层强制 INSERT-only（trigger 拒绝 UPDATE/DELETE）
// - 每条记录都带 tenant_id + user_id 作 namespace 隔离
// - source / arousal / surprise / ownership 序列化为 JSON 子列
// - embedding 单独表 nemos_embeddings (record_id, layer, vector blob, model_id)
// - FTS5 虚表 nemos_fts 加速 BM25 search

import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import {
  canView,
  defaultVisibility,
  serializeSharedKeys,
  visibilityKey,
  visibilitySqlClause,
} from "../visibility.js";
import { canonicalJson } from "../claims.js";
import {
  LAYERS,
  type ClaimIndexEntry,
  type EventMetadata,
  type EventObservation,
  type EventIdentityAssessment,
  type EventRelationAudit,
  type EmbeddingIntegrityRecord,
  type IngestStatus,
  type Layer,
  LIFECYCLE_ALGORITHM_VERSION,
  type LifecycleStage,
  type LifecycleStageRecord,
  type Memory,
  type MemoryOperation,
  type ProvenanceEdge,
  type IdentityOperation,
  type ReflectionState,
  type RealWorldEventOperation,
  type RealWorldEvent,
  type RealWorldEventCandidateWrite,
  type RealWorldEventMembership,
  type RealWorldEventMutation,
  type RealWorldEventRevision,
  type RecallTimeRange,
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
  PriorStatementSource,
  StatementReviewClaim,
  SearchFilter,
  Storage,
  StorageNamespace,
  RealWorldObservationAccess,
  RealWorldEventReadOptions,
  StorylineQuery,
} from "./types.js";
import { applyMigrations, tryLoadSqliteVec } from "./schema.js";
import { segmentForFts } from "./fts-segment.js";
import {
  bufferToFloat32,
  cosineSimLocal,
  rowToMemory,
  sanitizeFtsQuery,
  entityPhraseQuery,
  type RowMemory,
} from "./row-mapper.js";
import { float32ToBuffer } from "../utils/vector.js";
import { ensureMemoryQualityMetadata } from "../salience.js";
import * as queueOps from "./queue-ops-sqlite.js";
import * as decayOps from "./decay-ops-sqlite.js";
import * as lifecycleOps from "./lifecycle-ops-sqlite.js";
import * as claimOps from "./claim-ops-sqlite.js";
import * as domainOps from "./domain-ops-sqlite.js";
import * as prospectiveOps from "./prospective-ops-sqlite.js";
import * as storylineOps from "./storyline-ops-sqlite.js";
import type {
  Domain,
  DomainAffinity,
  MemoryDomain,
  Prospective,
} from "../types.js";
import type { ProspectivePatch } from "./types.js";
import { memorySearchTokens } from "../memory-text.js";
import { parseMemoryTimestamp } from "../memory-time.js";
import type { StatementAnalysisFilter, StoredStatementAnalysis } from "../statement-shadow-audit.js";
import { STATEMENT_SHADOW_VERSION } from "../statement-shadow-audit.js";

function realWorldReadLimit(value: number | undefined): number {
  return Math.max(1, Math.min(500, Number.isInteger(value) ? value! : 200));
}

export class SqliteStorage implements Storage {
  private readonly db: Database.Database;
  private extractionDeleteFlushPending = false;

  /** sqlite-vec 是否加载成功（true → searchEmbedding 走 SQL 侧余弦）。 */
  private readonly vecEnabled: boolean;

  constructor(path: string) {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.pragma("secure_delete = ON");
    this.db.pragma("foreign_keys = ON");
    // 多写者时排队等锁而非立即抛 SQLITE_BUSY（多进程/多实例的前提）
    this.db.pragma("busy_timeout = 5000");
    this.db.function("nemos_memory_epoch", { deterministic: true }, (value: unknown) =>
      parseMemoryTimestamp(value));
    this.vecEnabled = tryLoadSqliteVec(this.db);
    applyMigrations(this.db);
    if (this.deleteExpiredExtractionChunkCheckpoints(new Date().toISOString()) > 0) {
      this.flushExtractionChunkDeletes();
    }
  }

  transaction<T>(fn: () => T): T {
    return this.db.transaction(fn)();
  }

  listPriorStatementSources(
    tenantId: string, userId: string, spaceId: string, conversationId: string,
    beforeSeq: number, limit: number,
  ): PriorStatementSource[] {
    const rows = this.db.prepare(`
      SELECT a.*, e.event_seq AS statement_event_seq FROM nemos_event_metadata e
      JOIN archival a ON a.id=e.event_id AND a.tenant_id=e.tenant_id AND a.user_id=e.user_id
      WHERE e.tenant_id=? AND e.user_id=? AND e.space_id=? AND e.event_seq<? AND e.generation=0
        AND json_extract(a.source_json, '$.conversation_id')=? AND a.sensitive=0
        AND NOT EXISTS (
          SELECT 1 FROM nemos_statement_revocations r
          WHERE r.tenant_id=a.tenant_id AND r.user_id=a.user_id AND r.source_id=a.id
        )
      ORDER BY e.event_seq DESC LIMIT ?
    `).all(tenantId, userId, spaceId, beforeSeq, conversationId, limit) as
      Array<RowMemory & { statement_event_seq: number }>;
    return rows.map((row) => ({ memory: rowToMemory(row), eventSeq: row.statement_event_seq }));
  }

  isStatementSourceRetracted(tenantId: string, userId: string, sourceId: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM nemos_statement_revocations WHERE tenant_id=? AND user_id=? AND source_id=?
    `).get(tenantId, userId, sourceId));
  }

  hasStatementAnalysis(tenantId: string, userId: string, sourceId: string, version: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM nemos_statement_analyses WHERE tenant_id=? AND user_id=? AND source_id=? AND version=?
    `).get(tenantId, userId, sourceId, version));
  }

  insertStatementAnalysis(record: StoredStatementAnalysis): void {
    this.db.prepare(`
      INSERT INTO nemos_statement_analyses
        (tenant_id, user_id, source_id, version, space_id, visibility_key, conversation_id, event_seq, analysis_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (tenant_id, user_id, source_id, version) DO NOTHING
    `).run(record.tenantId, record.userId, record.sourceId, record.version, record.spaceId,
      record.visibilityKey, record.conversationId, record.eventSeq, canonicalJson(record));
  }

  enqueueStatementReview(record: StoredStatementAnalysis, policyKey: string, maxPending: number): boolean {
    const { tenantId, userId, sourceId, version } = record;
    return this.transaction(() => {
      if (this.hasStatementAnalysis(tenantId, userId, sourceId, version)) return false;
      const full = Boolean(this.db.prepare(`
        SELECT 1 FROM nemos_statement_review_jobs_v2 WHERE tenant_id=? AND version=? AND policy_key=? LIMIT 1 OFFSET ?
      `).get(tenantId, version, policyKey, maxPending - 1));
      if (full) {
        this.insertStatementAnalysis({ ...record, processingStatus: "failed", errorCode: "queue_full", reasons: ["queue_full"] });
        return false;
      }
      this.insertStatementAnalysis(record);
      this.db.prepare(`
        INSERT INTO nemos_statement_review_jobs_v2 (tenant_id, user_id, source_id, version, policy_key)
        VALUES (?, ?, ?, ?, ?)
      `).run(tenantId, userId, sourceId, version, policyKey);
      return true;
    });
  }

  claimStatementReview(
    tenantId: string, version: string, policyKey: string, owner: string, now: number, leaseUntil: number, concurrency: number,
  ): StatementReviewClaim | null {
    return this.db.transaction(() => {
      const row = this.db.prepare(`
        SELECT queue_id, user_id, source_id FROM nemos_statement_review_jobs_v2
        WHERE tenant_id=? AND version=? AND policy_key=? AND (lease_until IS NULL OR lease_until<=?)
          AND NOT EXISTS (
            SELECT 1 FROM nemos_statement_review_jobs_v2
            WHERE tenant_id=? AND version=? AND lease_until>? LIMIT 1 OFFSET ?
          )
        ORDER BY queue_id LIMIT 1
      `).get(tenantId, version, policyKey, now, tenantId, version, now, concurrency - 1) as
        { queue_id: number; user_id: string; source_id: string } | undefined;
      if (!row) return null;
      this.db.prepare("UPDATE nemos_statement_review_jobs_v2 SET owner=?, lease_until=? WHERE queue_id=?")
        .run(owner, leaseUntil, row.queue_id);
      return { tenantId, version, policyKey, userId: row.user_id, sourceId: row.source_id, owner };
    }).immediate();
  }

  hasPendingStatementReviews(tenantId: string, version: string, policyKey: string): boolean {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM nemos_statement_review_jobs_v2 WHERE tenant_id=? AND version=? AND policy_key=? LIMIT 1
    `).get(tenantId, version, policyKey));
  }

  abandonStatementReviews(tenantId: string, version: string, policyKey: string): void {
    this.db.transaction(() => {
      this.db.prepare(`
        UPDATE nemos_statement_analyses AS a SET analysis_json = json_set(analysis_json,
          '$.processingStatus', 'failed', '$.errorCode', 'worker_error',
          '$.invalidatedReason', 'statement_provider_instance_closed', '$.reasons', json_array('statement_provider_instance_closed'))
        WHERE EXISTS (
          SELECT 1 FROM nemos_statement_review_jobs_v2 q WHERE q.tenant_id=? AND q.version=? AND q.policy_key=?
            AND q.tenant_id=a.tenant_id AND q.user_id=a.user_id AND q.source_id=a.source_id AND q.version=a.version
        )
      `).run(tenantId, version, policyKey);
      this.db.prepare("DELETE FROM nemos_statement_review_jobs_v2 WHERE tenant_id=? AND version=? AND policy_key=?")
        .run(tenantId, version, policyKey);
    }).immediate();
  }

  settleStatementReview(claim: StatementReviewClaim, patch: Parameters<Storage["settleStatementReview"]>[1]): boolean {
    const { tenantId, userId, sourceId, version, policyKey, owner } = claim;
    return this.db.transaction(() => {
      const row = this.db.prepare(`
        SELECT q.queue_id, a.analysis_json FROM nemos_statement_review_jobs_v2 q
        JOIN nemos_statement_analyses a USING (tenant_id, user_id, source_id, version)
        WHERE q.tenant_id=? AND q.user_id=? AND q.source_id=? AND q.version=? AND q.policy_key=? AND q.owner=?
      `).get(tenantId, userId, sourceId, version, policyKey, owner) as { queue_id: number; analysis_json: string } | undefined;
      if (!row) return false;
      if (!patch) {
        this.db.prepare("UPDATE nemos_statement_review_jobs_v2 SET owner=NULL, lease_until=NULL WHERE queue_id=?")
          .run(row.queue_id);
      } else {
        const record = { ...JSON.parse(row.analysis_json) as StoredStatementAnalysis, ...patch };
        this.db.prepare(`
          UPDATE nemos_statement_analyses SET analysis_json=? WHERE tenant_id=? AND user_id=? AND source_id=? AND version=?
        `).run(canonicalJson(record), tenantId, userId, sourceId, version);
        this.db.prepare("DELETE FROM nemos_statement_review_jobs_v2 WHERE queue_id=?").run(row.queue_id);
      }
      return true;
    }).immediate();
  }

  listStatementAnalysisRecords(
    access: RealWorldObservationAccess, filter: StatementAnalysisFilter, limit: number,
  ): StoredStatementAnalysis[] {
    const where = ["tenant_id=?", "user_id=?", "space_id=?", "visibility_key=?"];
    const params: Array<string | number> = [access.tenantId, access.userId, access.spaceId, access.visibilityKey];
    if (filter.sourceId !== undefined) {
      where.push("source_id=?");
      params.push(filter.sourceId);
    }
    if (filter.conversationId !== undefined) {
      where.push("conversation_id=?");
      params.push(filter.conversationId);
    }
    const rows = this.db.prepare(`
      SELECT analysis_json FROM nemos_statement_analyses WHERE ${where.join(" AND ")}
      ORDER BY event_seq DESC, (version=?) DESC,
        CAST(substr(version, instr(version, '-alpha.') + 7) AS INTEGER) DESC, version DESC LIMIT ?
    `).all(...params, STATEMENT_SHADOW_VERSION, limit) as Array<{ analysis_json: string }>;
    return rows.map((row) => JSON.parse(row.analysis_json) as StoredStatementAnalysis);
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
    return this.transaction(() => {
      const existingRow = this.db.prepare(`
        SELECT * FROM real_world_observations
        WHERE tenant_id=? AND user_id=? AND idempotency_key=?
      `).get(observation.tenant_id, observation.user_id, observation.idempotency_key);
      const existingOperationRow = this.db.prepare(`
        SELECT * FROM real_world_event_operations
        WHERE tenant_id=? AND user_id=? AND idempotency_key=?
      `).get(operation.tenant_id, operation.user_id, operation.idempotency_key);
      const existingOperation = existingOperationRow
        ? this.rowToRealWorldOperation(existingOperationRow)
        : undefined;
      if (existingRow || existingOperation) {
        if (!existingRow || !existingOperation) {
          throw new Error("[nemos real-world-events] incomplete idempotent write");
        }
        const existing = this.rowToRealWorldObservation(existingRow);
        if (
          canonicalJson(existing) !== canonicalJson(observation)
          || canonicalJson(existingOperation) !== canonicalJson(operation)
        ) {
          throw new Error("[nemos real-world-events] idempotency key payload conflict");
        }
        return existing;
      }
      const idConflict = this.db.prepare(`
        SELECT 1 FROM real_world_observations
        WHERE tenant_id=? AND user_id=? AND id=?
      `).get(observation.tenant_id, observation.user_id, observation.id);
      const operationConflict = this.db.prepare(`
        SELECT 1 FROM real_world_event_operations
        WHERE tenant_id=? AND user_id=? AND id=?
      `).get(operation.tenant_id, operation.user_id, operation.id);
      if (idConflict || operationConflict) {
        throw new Error("[nemos real-world-events] id conflicts with another idempotency key");
      }
      this.db.prepare(`
        INSERT INTO real_world_observations (
          id, tenant_id, user_id, space_id, visibility_key, source_memory_id,
          source_write_event_id, source_fragment_json, direction, asserted_event_type,
          asserted_time_json, asserted_participants_json, asserted_attributes_json,
          occurrence_ordinal, extractor, extractor_version, source_trust_tier,
          idempotency_key, created_at, retracted_at
        ) VALUES (
          @id, @tenant_id, @user_id, @space_id, @visibility_key, @source_memory_id,
          @source_write_event_id, @source_fragment_json, @direction, @asserted_event_type,
          @asserted_time_json, @asserted_participants_json, @asserted_attributes_json,
          @occurrence_ordinal, @extractor, @extractor_version, @source_trust_tier,
          @idempotency_key, @created_at, @retracted_at
        )
      `).run({
        ...observation,
        source_fragment_json: observation.source_fragment === null ? null : JSON.stringify(observation.source_fragment),
        asserted_time_json: JSON.stringify(observation.asserted_time),
        asserted_participants_json: JSON.stringify(observation.asserted_participants),
        asserted_attributes_json: JSON.stringify(observation.asserted_attributes),
      });
      this.insertRealWorldOperation(operation);
      return observation;
    });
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
      || revision.canonical_json !== canonicalJson(event)
      || revision.revision_hash !== createHash("sha256").update(revision.canonical_json).digest("hex")
    ) throw new Error("[nemos real-world-events] candidate bundle mismatch");
    return this.transaction(() => {
      const operationRow = this.db.prepare(`
        SELECT * FROM real_world_event_operations
        WHERE tenant_id=? AND user_id=? AND idempotency_key=?
      `).get(operation.tenant_id, operation.user_id, operation.idempotency_key);
      if (operationRow) {
        const existingOperation = this.rowToRealWorldOperation(operationRow);
        if (canonicalJson(existingOperation) !== canonicalJson(operation)) {
          throw new Error("[nemos real-world-events] idempotency key payload conflict");
        }
        this.insertRealWorldObservation(observation, operation);
        return this.getRealWorldEventRaw(event.tenant_id, event.user_id, event.id) ?? event;
      }
      const current = this.getRealWorldEventRaw(event.tenant_id, event.user_id, event.id);
      if ((current?.revision ?? null) !== write.expected_event_revision) {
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
      this.upsertRealWorldEvent(event);
      this.insertRealWorldEventRevision(revision);
      this.db.prepare(`
        INSERT INTO real_world_event_memberships (
          observation_id, event_id, tenant_id, user_id, valid_from_op, valid_to_op
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(
        membership.observation_id, membership.event_id, membership.tenant_id,
        membership.user_id, membership.valid_from_op, membership.valid_to_op,
      );
      for (const assessment of assessments) this.insertRealWorldIdentityAssessment(assessment);
      return event;
    });
  }

  canResumeHistoricalEventProjection(
    access: RealWorldObservationAccess,
    source: EventObservation,
    operation: RealWorldEventOperation,
    writes: RealWorldEventCandidateWrite[],
    prefixLength: number,
  ): boolean {
    const live = this.get(access.tenantId, access.userId, "archival", source.source_memory_id);
    if (!live || live.scope !== access.spaceId || visibilityKey(live, access.userId) !== access.visibilityKey
      || !canView(live.visibility, access.viewer) || live.invalid_at != null || live.expired_at != null
      || (live.belief_state && live.belief_state !== "active")
      || this.isStatementSourceRetracted(access.tenantId, access.userId, live.id)
      || prefixLength < 1 || prefixLength >= writes.length
      || canonicalJson(this.getRealWorldObservation(access, source.id)) !== canonicalJson(source)) return false;

    const sourceRows = this.db.prepare(`
      SELECT id FROM real_world_observations WHERE tenant_id=? AND user_id=? AND source_memory_id=?
      AND source_write_event_id=? LIMIT ?
    `).all(access.tenantId, access.userId, live.id, source.source_write_event_id, prefixLength + 2) as Array<{ id: string }>;
    const prefixIds = new Set([source.id, ...writes.slice(0, prefixLength).map((write) => write.observation.id)]);
    if (sourceRows.length !== prefixIds.size || sourceRows.some(({ id }) => !prefixIds.has(id))) return false;

    const prefixOperations = new Map([operation, ...writes.slice(0, prefixLength).map((write) => write.operation)]
      .map((item) => [item.id, item]));
    // Read the journal without joining observations: an orphaned operation is not evidence of a never-written suffix.
    const operations = this.db.prepare(`
      SELECT * FROM real_world_event_operations WHERE tenant_id=? AND user_id=?
      AND (source_memory_id=? OR observation_id IN (SELECT value FROM json_each(?)))
      LIMIT ?
    `).all(access.tenantId, access.userId, live.id, JSON.stringify([source.id, ...writes.map((write) => write.observation.id)]),
      prefixOperations.size + 1);
    if (operations.length !== prefixOperations.size || operations.some((row) => {
      const item = this.rowToRealWorldOperation(row);
      return canonicalJson(item) !== canonicalJson(prefixOperations.get(item.id));
    })) return false;

    const readObservation = this.db.prepare(`
      SELECT * FROM real_world_observations WHERE tenant_id=? AND user_id=? AND (id=? OR idempotency_key=?)
    `);
    const readMemberships = this.db.prepare(`
      SELECT * FROM real_world_event_memberships WHERE tenant_id=? AND user_id=? AND (observation_id=? OR event_id=?)
    `);
    const readRevisions = this.db.prepare(`
      SELECT * FROM real_world_event_revisions WHERE tenant_id=? AND user_id=? AND event_id=?
    `);
    const readProjection = this.db.prepare(`
      SELECT space_id, visibility_key, status, event_type, revision, created_at, updated_at, projection_json
      FROM real_world_events WHERE tenant_id=? AND user_id=? AND id=?
    `);
    return writes.every(({ observation, event, revision, membership }, index) => {
      const observations = readObservation.all(access.tenantId, access.userId, observation.id, observation.idempotency_key);
      const memberships = readMemberships.all(access.tenantId, access.userId, observation.id, event.id);
      const revisions = readRevisions.all(access.tenantId, access.userId, event.id);
      const projection = readProjection.get(access.tenantId, access.userId, event.id) as Record<string, unknown> | undefined;
      if (index >= prefixLength) {
        return observations.length === 0 && memberships.length === 0 && revisions.length === 0 && !projection;
      }
      if (observations.length !== 1 || canonicalJson(this.rowToRealWorldObservation(observations[0])) !== canonicalJson(observation)) {
        return false;
      }
      return observation.direction === "contradicts"
        ? !projection && memberships.length === 0 && revisions.length === 0
        : projection !== undefined && projection.space_id === event.space_id
          && projection.visibility_key === event.visibility_key && projection.status === event.status
          && projection.event_type === event.event_type && projection.revision === event.revision
          && projection.created_at === event.created_at && projection.updated_at === event.updated_at
          && canonicalJson(JSON.parse(String(projection.projection_json))) === canonicalJson(event)
          && canonicalJson(memberships) === canonicalJson([membership])
          && canonicalJson(revisions) === canonicalJson([revision]);
    });
  }

  getRealWorldObservation(
    access: RealWorldObservationAccess,
    observationId: string,
  ): EventObservation | null {
    const row = this.db.prepare(`
      SELECT * FROM real_world_observations
      WHERE tenant_id=? AND user_id=? AND space_id=? AND visibility_key=? AND id=?
    `).get(
      access.tenantId, access.userId, access.spaceId, access.visibilityKey, observationId,
    );
    if (!row) return null;
    const observation = this.rowToRealWorldObservation(row);
    return this.canAccessRealWorldObservation(observation, access) ? observation : null;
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
    let sql = "SELECT * FROM real_world_observations WHERE tenant_id=? AND user_id=? AND space_id=? AND visibility_key=?";
    const params: unknown[] = [
      access.tenantId, access.userId, access.spaceId, access.visibilityKey,
    ];
    if (opts.sourceMemoryId) {
      sql += " AND source_memory_id=?";
      params.push(opts.sourceMemoryId);
    }
    if (opts.sourceWriteEventId) {
      sql += " AND source_write_event_id=?";
      params.push(opts.sourceWriteEventId);
    }
    if (opts.includeRetracted !== true) sql += " AND retracted_at IS NULL";
    sql += " ORDER BY created_at DESC, id DESC LIMIT ?";
    params.push(realWorldReadLimit(opts.limit));
    return (this.db.prepare(sql).all(...params) as unknown[])
      .map((row) => this.rowToRealWorldObservation(row))
      .filter((observation) => this.canAccessRealWorldObservation(observation, access));
  }

  listRealWorldEventOperations(
    access: RealWorldObservationAccess,
    opts: RealWorldEventReadOptions = {},
  ): RealWorldEventOperation[] {
    const operations = (this.db.prepare(`
      SELECT * FROM real_world_event_operations
      WHERE tenant_id=? AND user_id=? AND space_id=? AND visibility_key=?
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(
      access.tenantId, access.userId, access.spaceId, access.visibilityKey,
      realWorldReadLimit(opts.limit),
    ) as unknown[]).map((row) => this.rowToRealWorldOperation(row));
    return operations.filter((operation) => {
      const row = this.db.prepare(`
        SELECT * FROM real_world_observations
        WHERE tenant_id=? AND user_id=? AND id=?
      `).get(operation.tenant_id, operation.user_id, operation.observation_id);
      return row !== undefined
        && this.canAccessRealWorldObservation(this.rowToRealWorldObservation(row), access);
    });
  }

  getRealWorldEventOperation(
    access: RealWorldObservationAccess,
    operationId: string,
  ): RealWorldEventOperation | null {
    const row = this.db.prepare(`
      SELECT * FROM real_world_event_operations
      WHERE tenant_id=? AND user_id=? AND space_id=? AND visibility_key=? AND id=?
    `).get(
      access.tenantId, access.userId, access.spaceId, access.visibilityKey, operationId,
    );
    if (!row) return null;
    const operation = this.rowToRealWorldOperation(row);
    const observationRow = this.db.prepare(`
      SELECT * FROM real_world_observations
      WHERE tenant_id=? AND user_id=? AND id=?
    `).get(operation.tenant_id, operation.user_id, operation.observation_id);
    return observationRow
      && this.canAccessRealWorldObservation(this.rowToRealWorldObservation(observationRow), access)
      ? operation
      : null;
  }

  listRealWorldEvents(
    access: RealWorldObservationAccess,
    opts: RealWorldEventReadOptions = {},
  ): RealWorldEvent[] {
    const rows = this.db.prepare(`
      SELECT projection_json FROM real_world_events
      WHERE tenant_id=? AND user_id=? AND space_id=? AND visibility_key=?
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(
      access.tenantId, access.userId, access.spaceId, access.visibilityKey,
      realWorldReadLimit(opts.limit),
    ) as Array<{ projection_json: string }>;
    return rows.map((row) => JSON.parse(row.projection_json) as RealWorldEvent)
      .filter((event) => this.canAccessRealWorldEvent(event, access));
  }

  getRealWorldEvent(
    access: RealWorldObservationAccess,
    eventId: string,
  ): RealWorldEvent | null {
    const event = this.getRealWorldEventRaw(access.tenantId, access.userId, eventId);
    return event && this.canAccessRealWorldEvent(event, access) ? event : null;
  }

  listRealWorldEventMemberships(
    access: RealWorldObservationAccess,
    opts: { eventId?: string; includeInactive?: boolean; limit?: number } = {},
  ): RealWorldEventMembership[] {
    const selectedEvent = opts.eventId
      ? this.getRealWorldEventRaw(access.tenantId, access.userId, opts.eventId)
      : null;
    const eventIds = new Set(selectedEvent && this.canAccessRealWorldEvent(selectedEvent, access)
      ? [selectedEvent.id]
      : this.listRealWorldEvents(access, { limit: opts.limit }).map((event) => event.id));
    let sql = `SELECT * FROM real_world_event_memberships WHERE tenant_id=? AND user_id=?`;
    const params: unknown[] = [access.tenantId, access.userId];
    if (opts.eventId) {
      sql += ` AND event_id=?`;
      params.push(opts.eventId);
    }
    if (opts.includeInactive !== true) sql += ` AND valid_to_op IS NULL`;
    sql += ` ORDER BY observation_id, valid_from_op LIMIT ?`;
    params.push(realWorldReadLimit(opts.limit));
    return (this.db.prepare(sql).all(...params) as RealWorldEventMembership[])
      .filter((membership) => eventIds.has(membership.event_id));
  }

  listRealWorldEventIdentityAssessments(
    access: RealWorldObservationAccess,
    opts: RealWorldEventReadOptions = {},
  ): EventIdentityAssessment[] {
    const eventIds = new Set(this.listRealWorldEvents(access, opts).map((event) => event.id));
    const rows = this.db.prepare(`
      SELECT * FROM real_world_event_identity_assessments
      WHERE tenant_id=? AND user_id=? AND space_id=? AND visibility_key=?
      ORDER BY created_at DESC, id DESC LIMIT ?
    `).all(
      access.tenantId, access.userId, access.spaceId, access.visibilityKey,
      realWorldReadLimit(opts.limit),
    ) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      id: row.id as string,
      tenant_id: row.tenant_id as string,
      user_id: row.user_id as string,
      space_id: row.space_id as string,
      visibility_key: row.visibility_key as string,
      left_event_id: row.left_event_id as string,
      right_event_id: row.right_event_id as string,
      decision: row.decision as EventIdentityAssessment["decision"],
      score: row.score as number,
      reasons: JSON.parse(row.reasons_json as string) as string[],
      resolver_version: row.resolver_version as string,
      created_at: row.created_at as string,
    })).filter((assessment) => eventIds.has(assessment.left_event_id)
      && eventIds.has(assessment.right_event_id));
  }

  insertRealWorldEventRelation(relation: EventRelationAudit): EventRelationAudit {
    const sourceRows = this.db.prepare(`
      SELECT id, space_id, visibility_key FROM real_world_observations
      WHERE tenant_id=? AND user_id=? AND id IN (?, ?)
    `).all(
      relation.tenant_id, relation.user_id,
      relation.left_observation_id, relation.right_observation_id,
    ) as Array<{ id: string; space_id: string; visibility_key: string }>;
    if (
      sourceRows.length !== 2
      || sourceRows.some((row) => row.space_id !== relation.space_id
        || row.visibility_key !== relation.visibility_key)
    ) throw new Error("[nemos real-world-events] relation source partition mismatch");
    const existing = this.db.prepare(`
      SELECT relation_json FROM real_world_event_relations
      WHERE tenant_id=? AND user_id=? AND id=?
    `).get(relation.tenant_id, relation.user_id, relation.id) as { relation_json: string } | undefined;
    if (existing) {
      const value = JSON.parse(existing.relation_json) as EventRelationAudit;
      if (canonicalJson(value) !== canonicalJson(relation)) {
        throw new Error("[nemos real-world-events] relation id payload conflict");
      }
      return value;
    }
    this.db.prepare(`
      INSERT INTO real_world_event_relations (id, tenant_id, user_id, relation_json, active)
      VALUES (?, ?, ?, ?, ?)
    `).run(
      relation.id, relation.tenant_id, relation.user_id,
      canonicalJson(relation), relation.invalidated_at === null ? 1 : 0,
    );
    return relation;
  }

  listRealWorldEventRelations(
    access: RealWorldObservationAccess,
    opts: RealWorldEventReadOptions & { includeInvalidated?: boolean } = {},
  ): EventRelationAudit[] {
    const rows = this.db.prepare(`
      SELECT relation_json FROM real_world_event_relations
      WHERE tenant_id=? AND user_id=? ${opts.includeInvalidated === true ? "" : "AND active=1"}
      ORDER BY id DESC LIMIT ?
    `).all(
      access.tenantId, access.userId, 500,
    ) as Array<{ relation_json: string }>;
    return rows.map((row) => JSON.parse(row.relation_json) as EventRelationAudit)
      .filter((relation) => relation.space_id === access.spaceId
        && relation.visibility_key === access.visibilityKey)
      .filter((relation) => {
        const left = this.getRealWorldObservation(access, relation.left_observation_id);
        const right = this.getRealWorldObservation(access, relation.right_observation_id);
        return left !== null && right !== null;
      })
      .sort((a, b) => b.created_at.localeCompare(a.created_at) || b.id.localeCompare(a.id))
      .slice(0, realWorldReadLimit(opts.limit));
  }

  applyRealWorldEventMutation(
    access: RealWorldObservationAccess,
    mutation: RealWorldEventMutation,
  ): RealWorldEventOperation {
    return this.transaction(() => {
      if (
        mutation.operation.tenant_id !== access.tenantId
        || mutation.operation.user_id !== access.userId
        || mutation.operation.space_id !== access.spaceId
        || mutation.operation.visibility_key !== access.visibilityKey
      ) throw new Error("[nemos real-world-events] mutation operation partition mismatch");
      const existingRow = this.db.prepare(`
        SELECT * FROM real_world_event_operations
        WHERE tenant_id=? AND user_id=? AND idempotency_key=?
      `).get(
        mutation.operation.tenant_id,
        mutation.operation.user_id,
        mutation.operation.idempotency_key,
      );
      if (existingRow) {
        const existing = this.rowToRealWorldOperation(existingRow);
        if (canonicalJson(existing) !== canonicalJson(mutation.operation)) {
          throw new Error("[nemos real-world-events] idempotency key payload conflict");
        }
        return existing;
      }
      for (const [eventId, expected] of Object.entries(mutation.expected_revisions)) {
        const current = this.getRealWorldEventRaw(access.tenantId, access.userId, eventId);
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
          ?? this.getRealWorldEventRaw(access.tenantId, access.userId, membership.event_id);
        if (
          membership.tenant_id !== access.tenantId
          || membership.user_id !== access.userId
          || !target
          || target.space_id !== access.spaceId
          || target.visibility_key !== access.visibilityKey
        ) throw new Error(`[nemos real-world-events] membership target denied: ${membership.event_id}`);
        const row = this.db.prepare(`
          SELECT * FROM real_world_observations
          WHERE tenant_id=? AND user_id=? AND id=?
        `).get(membership.tenant_id, membership.user_id, membership.observation_id);
        const observation = row ? this.rowToRealWorldObservation(row) : null;
        if (
          !observation
          || observation.retracted_at !== null
          || !this.canAccessRealWorldObservation(observation, access)
        ) {
          throw new Error(`[nemos real-world-events] observation access denied: ${membership.observation_id}`);
        }
      }
      for (const event of mutation.events) this.upsertRealWorldEvent(event);
      for (const revision of mutation.revisions) this.insertRealWorldEventRevision(revision);
      const moved = [...new Set(mutation.memberships.map((membership) => membership.observation_id))];
      for (const observationId of moved) {
        this.db.prepare(`
          UPDATE real_world_event_memberships SET valid_to_op=?
          WHERE tenant_id=? AND user_id=? AND observation_id=? AND valid_to_op IS NULL
        `).run(mutation.operation.id, access.tenantId, access.userId, observationId);
      }
      for (const membership of mutation.memberships) {
        this.db.prepare(`
          INSERT INTO real_world_event_memberships (
            observation_id, event_id, tenant_id, user_id, valid_from_op, valid_to_op
          ) VALUES (?, ?, ?, ?, ?, ?)
        `).run(
          membership.observation_id, membership.event_id, membership.tenant_id,
          membership.user_id, membership.valid_from_op, membership.valid_to_op,
        );
      }
      this.insertRealWorldOperation(mutation.operation);
      return mutation.operation;
    });
  }

  retractRealWorldObservationsBySource(
    tenantId: string,
    userId: string,
    sourceMemoryId: string,
    retractedAt: string,
    resolverVersion: string,
  ): number {
    return this.transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO nemos_statement_revocations (tenant_id, user_id, source_id)
        SELECT tenant_id, user_id, id FROM archival WHERE tenant_id=? AND user_id=? AND id=?
      `).run(tenantId, userId, sourceMemoryId);
      const active = (this.db.prepare(`
        SELECT * FROM real_world_observations
        WHERE tenant_id=? AND user_id=?
          AND (source_memory_id=? OR source_write_event_id=?)
          AND retracted_at IS NULL
        ORDER BY created_at, id
      `).all(tenantId, userId, sourceMemoryId, sourceMemoryId) as unknown[])
        .map((row) => this.rowToRealWorldObservation(row));
      for (const observation of active) {
        const affected = this.db.prepare(`
          SELECT event_id FROM real_world_event_memberships
          WHERE tenant_id=? AND user_id=? AND observation_id=? AND valid_to_op IS NULL
        `).all(tenantId, userId, observation.id) as Array<{ event_id: string }>;
        this.db.prepare(`
          UPDATE real_world_observations SET retracted_at=?
          WHERE tenant_id=? AND user_id=? AND id=? AND retracted_at IS NULL
        `).run(retractedAt, tenantId, userId, observation.id);
        const relationRows = this.db.prepare(`
          SELECT id, relation_json FROM real_world_event_relations
          WHERE tenant_id=? AND user_id=? AND active=1
        `).all(tenantId, userId) as Array<{ id: string; relation_json: string }>;
        for (const row of relationRows) {
          const relation = JSON.parse(row.relation_json) as EventRelationAudit;
          if (
            relation.left_observation_id !== observation.id
            && relation.right_observation_id !== observation.id
          ) continue;
          const invalidated = { ...relation, invalidated_at: retractedAt };
          this.db.prepare(`
            UPDATE real_world_event_relations SET relation_json=?, active=0
            WHERE tenant_id=? AND user_id=? AND id=? AND active=1
          `).run(canonicalJson(invalidated), tenantId, userId, row.id);
        }
        this.insertRealWorldOperation({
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
        });
        const retractOperationId = `rwo-op:retract:${observation.id}`;
        this.db.prepare(`
          UPDATE real_world_event_memberships SET valid_to_op=?
          WHERE tenant_id=? AND user_id=? AND observation_id=? AND valid_to_op IS NULL
        `).run(retractOperationId, tenantId, userId, observation.id);
        for (const { event_id: eventId } of affected) {
          const event = this.getRealWorldEventRaw(tenantId, userId, eventId);
          if (!event) continue;
          const remaining = this.db.prepare(`
            SELECT 1 FROM real_world_event_memberships m
            JOIN real_world_observations o
              ON o.tenant_id=m.tenant_id AND o.user_id=m.user_id AND o.id=m.observation_id
            WHERE m.tenant_id=? AND m.user_id=? AND m.event_id=?
              AND m.valid_to_op IS NULL AND o.retracted_at IS NULL
            LIMIT 1
          `).get(tenantId, userId, eventId);
          const next: RealWorldEvent = {
            ...event,
            status: remaining ? event.status : "retracted",
            revision: event.revision + 1,
            updated_at: retractedAt,
          };
          this.upsertRealWorldEvent(next);
          const body = canonicalJson(next);
          this.insertRealWorldEventRevision({
            event_id: eventId,
            tenant_id: tenantId,
            user_id: userId,
            revision: next.revision,
            canonical_json: body,
            revision_hash: createHash("sha256").update(body).digest("hex"),
            operation_id: retractOperationId,
            created_at: retractedAt,
          });
        }
      }
      return active.length;
    });
  }

  retractInactiveRealWorldObservations(
    tenantId: string,
    userId: string,
    retractedAt: string,
    resolverVersion: string,
  ): number {
    const active = (this.db.prepare(`
      SELECT * FROM real_world_observations
      WHERE tenant_id=? AND user_id=? AND retracted_at IS NULL
      ORDER BY created_at, id
    `).all(tenantId, userId) as unknown[])
      .map((row) => this.rowToRealWorldObservation(row));
    const sourceIds = new Set<string>();
    for (const observation of active) {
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

  private insertRealWorldOperation(operation: RealWorldEventOperation): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO real_world_event_operations (
        id, tenant_id, user_id, space_id, visibility_key, kind, observation_id,
        source_memory_id, idempotency_key, resolver_version, created_at, payload_json
      ) VALUES (
        @id, @tenant_id, @user_id, @space_id, @visibility_key, @kind, @observation_id,
        @source_memory_id, @idempotency_key, @resolver_version, @created_at, @payload_json
      )
    `).run({ ...operation, payload_json: operation.payload_json ?? null });
  }

  private rowToRealWorldObservation(row: unknown): EventObservation {
    const value = row as Record<string, unknown>;
    return {
      id: value.id as string,
      tenant_id: value.tenant_id as string,
      user_id: value.user_id as string,
      space_id: value.space_id as string,
      visibility_key: value.visibility_key as string,
      source_memory_id: value.source_memory_id as string,
      source_write_event_id: value.source_write_event_id as string,
      source_fragment: value.source_fragment_json
        ? JSON.parse(value.source_fragment_json as string) as EventObservation["source_fragment"]
        : null,
      direction: value.direction as EventObservation["direction"],
      asserted_event_type: value.asserted_event_type as string,
      asserted_time: JSON.parse(value.asserted_time_json as string) as EventObservation["asserted_time"],
      asserted_participants: JSON.parse(value.asserted_participants_json as string) as EventObservation["asserted_participants"],
      asserted_attributes: JSON.parse(value.asserted_attributes_json as string) as EventObservation["asserted_attributes"],
      occurrence_ordinal: value.occurrence_ordinal as number | null,
      extractor: value.extractor as string,
      extractor_version: value.extractor_version as string,
      source_trust_tier: value.source_trust_tier as number,
      idempotency_key: value.idempotency_key as string,
      created_at: value.created_at as string,
      retracted_at: value.retracted_at as string | null,
    };
  }

  private rowToRealWorldOperation(row: unknown): RealWorldEventOperation {
    const value = row as Record<string, unknown>;
    const operation = { ...value } as unknown as RealWorldEventOperation;
    if (value.payload_json === null || value.payload_json === undefined) delete operation.payload_json;
    return operation;
  }

  private getRealWorldEventRaw(
    tenantId: string,
    userId: string,
    eventId: string,
  ): RealWorldEvent | null {
    const row = this.db.prepare(`
      SELECT projection_json FROM real_world_events
      WHERE tenant_id=? AND user_id=? AND id=?
    `).get(tenantId, userId, eventId) as { projection_json: string } | undefined;
    return row ? JSON.parse(row.projection_json) as RealWorldEvent : null;
  }

  private upsertRealWorldEvent(event: RealWorldEvent): void {
    this.db.prepare(`
      INSERT INTO real_world_events (
        id, tenant_id, user_id, space_id, visibility_key, status, event_type,
        projection_json, revision, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, user_id, id) DO UPDATE SET
        space_id=excluded.space_id,
        visibility_key=excluded.visibility_key,
        status=excluded.status,
        event_type=excluded.event_type,
        projection_json=excluded.projection_json,
        revision=excluded.revision,
        updated_at=excluded.updated_at
    `).run(
      event.id, event.tenant_id, event.user_id, event.space_id, event.visibility_key,
      event.status, event.event_type, canonicalJson(event), event.revision,
      event.created_at, event.updated_at,
    );
  }

  private insertRealWorldEventRevision(revision: RealWorldEventRevision): void {
    this.db.prepare(`
      INSERT INTO real_world_event_revisions (
        event_id, tenant_id, user_id, revision, canonical_json, revision_hash,
        operation_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      revision.event_id, revision.tenant_id, revision.user_id, revision.revision,
      revision.canonical_json, revision.revision_hash, revision.operation_id,
      revision.created_at,
    );
  }

  private insertRealWorldIdentityAssessment(assessment: EventIdentityAssessment): void {
    this.db.prepare(`
      INSERT OR IGNORE INTO real_world_event_identity_assessments (
        id, tenant_id, user_id, space_id, visibility_key, left_event_id,
        right_event_id, decision, score, reasons_json, resolver_version, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      assessment.id, assessment.tenant_id, assessment.user_id, assessment.space_id,
      assessment.visibility_key, assessment.left_event_id, assessment.right_event_id,
      assessment.decision, assessment.score, JSON.stringify(assessment.reasons),
      assessment.resolver_version, assessment.created_at,
    );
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

  private canAccessRealWorldEvent(
    event: RealWorldEvent,
    access: RealWorldObservationAccess,
  ): boolean {
    if (
      event.tenant_id !== access.tenantId
      || event.user_id !== access.userId
      || event.space_id !== access.spaceId
      || event.visibility_key !== access.visibilityKey
    ) return false;
    const rows = this.db.prepare(`
      SELECT o.* FROM real_world_event_memberships m
      JOIN real_world_observations o
        ON o.tenant_id=m.tenant_id AND o.user_id=m.user_id AND o.id=m.observation_id
      WHERE m.tenant_id=? AND m.user_id=? AND m.event_id=?
    `).all(event.tenant_id, event.user_id, event.id) as unknown[];
    return rows.some((row) => this.canAccessRealWorldObservation(
      this.rowToRealWorldObservation(row), access,
    ));
  }

  insert(tenantId: string, userId: string, m: Memory): Memory {
    return this.transaction(() => this.insertInner(tenantId, userId, m));
  }

  /** insert 的三条语句（主表 + FTS + entity FTS）必须原子：崩溃中途会留下"写入成功但搜索不到"的半套数据。 */
  private insertInner(tenantId: string, userId: string, m: Memory): Memory {
    ensureMemoryQualityMetadata(m);
    const table = m.layer;
    // archival 自动 protected=true（hard rule：archival 永不衰减）
    const archivalProtected = m.layer === "archival" || m.archival_protected === true ? 1 : 0;
    if (archivalProtected) m.archival_protected = true;
    // v0.6（RFC 0007）：derived 默认 valid_at=created_at；archival 不参与双时间。
    if (m.layer !== "archival" && m.valid_at === undefined) m.valid_at = m.created_at;

    const stmt = this.db.prepare(`
      INSERT INTO ${table} (
        id, tenant_id, user_id, layer, type, scope, content,
        source_json, arousal_json, surprise_json, ownership_json,
        created_at, last_accessed, access_count, stability, schema_version, generation,
        archival_ref, related_json, corrects_json, corrected_by_json,
        supersedes, wrong_scope, wrong_behavior, embedding_model_id,
        event_at, sensitive, scenario, entities_json,
        difficulty, retrievability, last_decay_at, archival_protected,
        cold, cold_at, consolidated_from_json, consolidated_at,
        valid_at, invalid_at, expired_at, belief_state,
        data_subject_ids_json, subject_id, subject_resolution, predicate,
        context_dimensions_json, object_json, canonical_object_hash,
        claim_key, claim_key_version, normalizer_version, trust_tier,
        utterance_mode, specificity, source_event_ids_json, legacy_unstructured,
        salience_json, evidence_coverage, evidence_count,
        scope_kind, scope_owner_id, shared_keys, shared_with_json
      ) VALUES (
        @id, @tenant_id, @user_id, @layer, @type, @scope, @content,
        @source_json, @arousal_json, @surprise_json, @ownership_json,
        @created_at, @last_accessed, @access_count, @stability, @schema_version, @generation,
        @archival_ref, @related_json, @corrects_json, @corrected_by_json,
        @supersedes, @wrong_scope, @wrong_behavior, @embedding_model_id,
        @event_at, @sensitive, @scenario, @entities_json,
        @difficulty, @retrievability, @last_decay_at, @archival_protected,
        @cold, @cold_at, @consolidated_from_json, @consolidated_at,
        @valid_at, @invalid_at, @expired_at, @belief_state,
        @data_subject_ids_json, @subject_id, @subject_resolution, @predicate,
        @context_dimensions_json, @object_json, @canonical_object_hash,
        @claim_key, @claim_key_version, @normalizer_version, @trust_tier,
        @utterance_mode, @specificity, @source_event_ids_json, @legacy_unstructured,
        @salience_json, @evidence_coverage, @evidence_count,
        @scope_kind, @scope_owner_id, @shared_keys, @shared_with_json
      )
    `);
    // 写入方没声明归属时落到「该用户私有」，与迁移前的 tenant/user 隔离等价。
    const visibility = m.visibility ?? defaultVisibility(userId);
    stmt.run({
      id: m.id,
      tenant_id: tenantId,
      user_id: userId,
      layer: m.layer,
      type: m.type,
      scope: m.scope,
      content: m.content,
      source_json: JSON.stringify(m.source),
      arousal_json: JSON.stringify(m.arousal),
      surprise_json: JSON.stringify(m.surprise),
      ownership_json: JSON.stringify(m.ownership),
      created_at: m.created_at,
      last_accessed: m.last_accessed,
      access_count: m.access_count,
      stability: m.stability,
      schema_version: m.schema_version,
      generation: m.generation ?? (m.layer === "archival" ? 0 : 1),
      archival_ref: m.archival_ref ?? null,
      related_json: m.related ? JSON.stringify(m.related) : null,
      corrects_json: m.corrects ? JSON.stringify(m.corrects) : null,
      corrected_by_json: m.corrected_by ? JSON.stringify(m.corrected_by) : null,
      supersedes: m.supersedes ?? null,
      wrong_scope: m.wrong_scope ?? null,
      wrong_behavior: m.wrong_behavior ?? null,
      embedding_model_id: m.embedding_model_id ?? null,
      event_at: m.event_at ?? null,
      sensitive: m.sensitive ? 1 : 0,
      scenario: m.scenario ?? null,
      entities_json: m.entities && m.entities.length > 0 ? JSON.stringify(m.entities) : null,
      difficulty: typeof m.difficulty === "number" ? m.difficulty : null,
      retrievability: typeof m.retrievability === "number" ? m.retrievability : null,
      last_decay_at: m.last_decay_at ?? null,
      archival_protected: archivalProtected,
      cold: m.cold ? 1 : 0,
      cold_at: m.cold_at ?? null,
      consolidated_from_json:
        m.consolidated_from && m.consolidated_from.length > 0
          ? JSON.stringify(m.consolidated_from)
          : null,
      consolidated_at: m.consolidated_at ?? null,
      valid_at: m.valid_at ?? null,
      invalid_at: m.invalid_at ?? null,
      expired_at: m.expired_at ?? null,
      belief_state: m.belief_state ?? "active",
      data_subject_ids_json: m.data_subject_ids ? JSON.stringify(m.data_subject_ids) : null,
      subject_id: m.subject_id ?? null,
      subject_resolution: m.subject_resolution ?? null,
      predicate: m.predicate ?? null,
      context_dimensions_json: m.context_dimensions ? JSON.stringify(m.context_dimensions) : null,
      object_json: m.object_json !== undefined ? JSON.stringify(m.object_json) : null,
      canonical_object_hash: m.canonical_object_hash ?? null,
      claim_key: m.claim_key ?? null,
      claim_key_version: m.claim_key_version ?? null,
      normalizer_version: m.normalizer_version ?? null,
      trust_tier: m.trust_tier ?? null,
      utterance_mode: m.utterance_mode ?? null,
      specificity: m.specificity ?? null,
      source_event_ids_json: m.source_event_ids ? JSON.stringify(m.source_event_ids) : null,
      legacy_unstructured: m.legacy_unstructured ? 1 : 0,
      salience_json: m.salience ? JSON.stringify(m.salience) : null,
      evidence_coverage: m.evidence_coverage ?? null,
      evidence_count: m.evidence_count ?? 0,
      scope_kind: visibility.owner.kind,
      scope_owner_id: visibility.owner.id ?? null,
      shared_keys: serializeSharedKeys(visibility.sharedWith),
      shared_with_json: visibility.sharedWith ? JSON.stringify(visibility.sharedWith) : null,
    });

    // 同步写 FTS
    this.db
      .prepare(
        `INSERT INTO ${table}_fts (id, tenant_id, user_id, scope, content) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(m.id, tenantId, userId, m.scope, segmentForFts(m.content));

    // entities 写入时同步写 entity FTS
    if (m.entities && m.entities.length > 0) {
      this.upsertEntityFts(tenantId, userId, m.layer, m.id, m.scope, m.entities);
    }

    return m;
  }

  private upsertEntityFts(
    tenantId: string,
    userId: string,
    layer: Layer,
    recordId: string,
    scope: string,
    entities: string[],
  ): void {
    // 先删旧 row
    this.db
      .prepare(`DELETE FROM nemos_entities_fts WHERE record_id = ? AND layer = ?`)
      .run(recordId, layer);
    if (entities.length === 0) return;
    const joined = entities.join(" ");
    this.db
      .prepare(
        `INSERT INTO nemos_entities_fts (record_id, layer, tenant_id, user_id, scope, entities)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(recordId, layer, tenantId, userId, scope, segmentForFts(joined));
  }

  insertEmbedding(
    tenantId: string,
    userId: string,
    layer: Layer,
    recordId: string,
    embedding: Float32Array,
    modelId: string,
  ): void {
    // 取 record 的 scope（用于 search 时按 scope 过滤）
    const rec = this.db
      .prepare(`SELECT scope FROM ${layer} WHERE id = ? AND tenant_id = ? AND user_id = ?`)
      .get(recordId, tenantId, userId) as { scope?: string } | undefined;
    if (!rec) return;

    const buf = Buffer.from(
      embedding.buffer,
      embedding.byteOffset,
      embedding.byteLength,
    );
    this.db
      .prepare(
        `INSERT OR REPLACE INTO nemos_embeddings
         (record_id, layer, tenant_id, user_id, scope, model_id, dim, vector_blob)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(recordId, layer, tenantId, userId, rec.scope, modelId, embedding.length, buf);
  }

  getEmbeddingMetadata(
    tenantId: string,
    userId: string,
    layer: Layer,
    recordId: string,
  ): { modelId: string; dim: number } | null {
    const row = this.db.prepare(`SELECT model_id, dim FROM nemos_embeddings
      WHERE tenant_id=? AND user_id=? AND layer=? AND record_id=?`)
      .get(tenantId, userId, layer, recordId) as { model_id: string; dim: number } | undefined;
    return row ? { modelId: row.model_id, dim: row.dim } : null;
  }

  listArchivalIntegrityCandidates(
    tenantId: string,
    userId: string | undefined,
    modelId: string | undefined,
    dim: number | undefined,
    limit: number,
    filter: { activeOnly?: boolean; maxAttempts?: number } = {},
  ): Array<{ tenantId: string; userId: string; memory: Memory }> {
    const userClause = userId === undefined ? "" : " AND user_id=?";
    const gapClause = modelId === undefined || dim === undefined
      ? ""
      : ` AND NOT EXISTS (SELECT 1 FROM nemos_embeddings e
          WHERE e.record_id=archival.id AND e.layer='archival'
            AND e.tenant_id=archival.tenant_id AND e.user_id=archival.user_id
            AND e.model_id=? AND e.dim=?)`;
    const activeClause = filter.activeOnly ? " AND (belief_state IS NULL OR belief_state='active')" : "";
    const attemptsClause = filter.maxAttempts === undefined
      ? ""
      : ` AND NOT EXISTS (SELECT 1 FROM nemos_embedding_integrity i
          WHERE i.tenant_id=archival.tenant_id AND i.user_id=archival.user_id
            AND i.event_id=archival.id AND i.attempts>?)`;
    const params: Array<string | number> = [tenantId];
    if (userId !== undefined) params.push(userId);
    if (modelId !== undefined && dim !== undefined) params.push(modelId, dim);
    if (filter.maxAttempts !== undefined) params.push(filter.maxAttempts);
    params.push(limit);
    const rows = this.db.prepare(`SELECT *, user_id AS integrity_user_id FROM archival
      WHERE tenant_id=?${userClause}${gapClause}${activeClause}${attemptsClause}
      ORDER BY created_at ASC, id ASC LIMIT ?`).all(...params) as Array<RowMemory & { integrity_user_id: string }>;
    return rows.map((row) => ({
      tenantId,
      userId: row.integrity_user_id,
      memory: rowToMemory(row),
    }));
  }

  countArchivalEmbeddingHealth(
    tenantId: string,
    userId: string | undefined,
    modelId: string,
    dim: number,
  ): { total: number; healthy: number } {
    const userClause = userId === undefined ? "" : " AND a.user_id=?";
    const params: Array<string | number> = [modelId, dim, tenantId];
    if (userId !== undefined) params.push(userId);
    return this.db.prepare(`SELECT COUNT(*) AS total,
      SUM(CASE WHEN EXISTS (SELECT 1 FROM nemos_embeddings e
        WHERE e.record_id=a.id AND e.layer='archival'
          AND e.tenant_id=a.tenant_id AND e.user_id=a.user_id
          AND e.model_id=? AND e.dim=?) THEN 1 ELSE 0 END) AS healthy
      FROM archival a WHERE a.tenant_id=?${userClause}`)
      .get(...params) as { total: number; healthy: number };
  }

  getEmbeddingIntegrityRecord(
    tenantId: string,
    userId: string,
    eventId: string,
  ): EmbeddingIntegrityRecord | null {
    return (this.db.prepare(`SELECT * FROM nemos_embedding_integrity
      WHERE tenant_id=? AND user_id=? AND event_id=?`)
      .get(tenantId, userId, eventId) as EmbeddingIntegrityRecord | undefined) ?? null;
  }

  upsertEmbeddingIntegrityRecord(record: EmbeddingIntegrityRecord): void {
    this.db.prepare(`INSERT INTO nemos_embedding_integrity
      (tenant_id,user_id,event_id,status,model_id,attempts,last_error,updated_at,recovered_at,lease_owner,lease_until)
      VALUES (@tenant_id,@user_id,@event_id,@status,@model_id,@attempts,@last_error,@updated_at,@recovered_at,@lease_owner,@lease_until)
      ON CONFLICT(tenant_id,user_id,event_id) DO UPDATE SET
        status=excluded.status,model_id=excluded.model_id,attempts=excluded.attempts,
        last_error=excluded.last_error,updated_at=excluded.updated_at,recovered_at=excluded.recovered_at,
        lease_owner=excluded.lease_owner,lease_until=excluded.lease_until`).run(record);
  }

  tryAcquireEmbeddingRepairLease(
    tenantId: string,
    userId: string,
    eventId: string,
    owner: string,
    leaseUntil: string,
    now: string,
  ): boolean {
    this.db.prepare(`INSERT OR IGNORE INTO nemos_embedding_integrity
      (tenant_id,user_id,event_id,status,model_id,attempts,last_error,updated_at,recovered_at,lease_owner,lease_until)
      VALUES (?, ?, ?, 'pending', NULL, 0, NULL, ?, NULL, NULL, NULL)`)
      .run(tenantId, userId, eventId, now);
    const result = this.db.prepare(`UPDATE nemos_embedding_integrity
      SET lease_owner=?,lease_until=?
      WHERE tenant_id=? AND user_id=? AND event_id=?
        AND (lease_owner IS NULL OR lease_until IS NULL OR lease_until<=? OR lease_owner=?)`)
      .run(owner, leaseUntil, tenantId, userId, eventId, now, owner);
    return result.changes === 1;
  }

  releaseEmbeddingRepairLease(tenantId: string, userId: string, eventId: string, owner: string): void {
    this.db.prepare(`UPDATE nemos_embedding_integrity SET lease_owner=NULL,lease_until=NULL
      WHERE tenant_id=? AND user_id=? AND event_id=? AND lease_owner=?`)
      .run(tenantId, userId, eventId, owner);
  }

  getEmbeddingCheckpoint(tenantId: string, userId: string, modelId: string, contentHash: string): Float32Array | null {
    const row = this.db.prepare(`SELECT vector_blob FROM nemos_embedding_checkpoints
      WHERE tenant_id=? AND user_id=? AND model_id=? AND content_hash=?`)
      .get(tenantId, userId, modelId, contentHash) as { vector_blob: Buffer } | undefined;
    return row ? bufferToFloat32(row.vector_blob) : null;
  }

  putEmbeddingCheckpoint(tenantId: string, userId: string, modelId: string, contentHash: string, embedding: Float32Array): void {
    this.db.prepare(`INSERT OR REPLACE INTO nemos_embedding_checkpoints
      (tenant_id,user_id,model_id,content_hash,dim,vector_blob,created_at)
      VALUES (?,?,?,?,?,?,?)`).run(
      tenantId, userId, modelId, contentHash, embedding.length,
      Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength),
      new Date().toISOString(),
    );
  }

  deleteEmbeddingCheckpoint(tenantId: string, userId: string, modelId: string, contentHash: string): void {
    this.db.prepare(`DELETE FROM nemos_embedding_checkpoints
      WHERE tenant_id=? AND user_id=? AND model_id=? AND content_hash=?`)
      .run(tenantId, userId, modelId, contentHash);
  }

  getExtractionChunkCheckpoint(key: ExtractionChunkCheckpointKey): Memory[] | null {
    const now = new Date().toISOString();
    this.deleteExpiredExtractionChunkCheckpoints(now);
    const row = this.db.prepare(`SELECT result_json FROM nemos_extraction_chunk_checkpoints
      WHERE tenant_id=? AND user_id=? AND event_id=? AND space_id=?
        AND input_hash=? AND model_id=? AND parameters_hash=?
        AND chunk_index=? AND chunk_hash=? AND expires_at>?`)
      .get(
        key.tenantId,
        key.userId,
        key.eventId,
        key.spaceId,
        key.inputHash,
        key.modelId,
        key.parametersHash,
        key.chunkIndex,
        key.chunkHash,
        now,
      ) as
      { result_json: string } | undefined;
    return row ? JSON.parse(row.result_json) as Memory[] : null;
  }

  putExtractionChunkCheckpoint(checkpoint: ExtractionChunkCheckpoint): void {
    this.db.prepare(`INSERT OR REPLACE INTO nemos_extraction_chunk_checkpoints
      (tenant_id,user_id,event_id,space_id,input_hash,model_id,parameters_hash,
       config_hash,chunk_index,chunk_hash,result_json,created_at,expires_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      checkpoint.tenantId,
      checkpoint.userId,
      checkpoint.eventId,
      checkpoint.spaceId,
      checkpoint.inputHash,
      checkpoint.modelId,
      checkpoint.parametersHash,
      checkpoint.parametersHash,
      checkpoint.chunkIndex,
      checkpoint.chunkHash,
      JSON.stringify(checkpoint.result),
      checkpoint.createdAt,
      checkpoint.expiresAt,
    );
  }

  deleteExtractionChunkCheckpoints(tenantId: string, userId: string, eventId: string): boolean {
    const result = this.db.prepare(`DELETE FROM nemos_extraction_chunk_checkpoints
      WHERE tenant_id=? AND user_id=? AND event_id=?`).run(tenantId, userId, eventId);
    if (result.changes > 0) this.extractionDeleteFlushPending = true;
    return this.extractionDeleteFlushPending;
  }

  deleteExpiredExtractionChunkCheckpoints(now: string): number {
    const result = this.db.prepare(`DELETE FROM nemos_extraction_chunk_checkpoints
      WHERE expires_at<=?`).run(now);
    if (result.changes > 0) this.extractionDeleteFlushPending = true;
    return result.changes;
  }

  flushExtractionChunkDeletes(): void {
    // Cleanup must never turn a successful extraction into a failure merely
    // because another connection currently holds a read snapshot.
    this.db.pragma("wal_checkpoint(PASSIVE)");
    this.extractionDeleteFlushPending = false;
  }

  tryAcquireExtractionLease(
    tenantId: string,
    userId: string,
    eventId: string,
    owner: string,
    leaseUntil: string,
    now: string,
  ): boolean {
    const result = this.db.prepare(`INSERT INTO nemos_extraction_leases
      (tenant_id,user_id,event_id,owner,lease_until) VALUES (?,?,?,?,?)
      ON CONFLICT(tenant_id,user_id,event_id) DO UPDATE SET
        owner=excluded.owner, lease_until=excluded.lease_until
      WHERE nemos_extraction_leases.lease_until <= ?`)
      .run(tenantId, userId, eventId, owner, leaseUntil, now);
    return result.changes > 0;
  }

  renewExtractionLease(
    tenantId: string,
    userId: string,
    eventId: string,
    owner: string,
    leaseUntil: string,
  ): boolean {
    const result = this.db.prepare(`UPDATE nemos_extraction_leases SET lease_until=?
      WHERE tenant_id=? AND user_id=? AND event_id=? AND owner=?`)
      .run(leaseUntil, tenantId, userId, eventId, owner);
    return result.changes > 0;
  }

  releaseExtractionLease(tenantId: string, userId: string, eventId: string, owner: string): void {
    this.db.prepare(`DELETE FROM nemos_extraction_leases
      WHERE tenant_id=? AND user_id=? AND event_id=? AND owner=?`)
      .run(tenantId, userId, eventId, owner);
  }

  list(
    tenantId: string,
    userId: string,
    layer: Layer,
    opts: { scope?: string; limit?: number; offset?: number } = {},
  ): Memory[] {
    const limit = opts.limit ?? 100;
    const offset = opts.offset ?? 0;
    let sql = `SELECT * FROM ${layer} WHERE tenant_id = ? AND user_id = ?`;
    const params: unknown[] = [tenantId, userId];
    if (opts.scope) {
      sql += ` AND scope = ?`;
      params.push(opts.scope);
    }
    sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
    params.push(limit, offset);
    const rows = this.db.prepare(sql).all(...params) as RowMemory[];
    return rows.map(rowToMemory);
  }

  listAll(tenantId: string, userId: string): Memory[] {
    const out: Memory[] = [];
    for (const layer of LAYERS) {
      const rows = this.db.prepare(
        `SELECT * FROM ${layer}
          WHERE tenant_id = ? AND user_id = ?
          ORDER BY created_at DESC, id DESC`,
      ).all(tenantId, userId) as RowMemory[];
      out.push(...rows.map(rowToMemory));
    }
    return out;
  }

  get(tenantId: string, userId: string, layer: Layer, id: string): Memory | null {
    const row = this.db
      .prepare(`SELECT * FROM ${layer} WHERE id = ? AND tenant_id = ? AND user_id = ?`)
      .get(id, tenantId, userId) as RowMemory | undefined;
    return row ? rowToMemory(row) : null;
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
    if (/\p{Script=Han}/u.test(query)) {
      return this.searchCjkText(tenantId, userId, query, layers, scope, topK, filter);
    }
    const safeQuery = sanitizeFtsQuery(query);
    if (!safeQuery) return [];
    const out: Array<{ memory: Memory; rank: number }> = [];
    for (const layer of layers) {
      let sql = `
        SELECT m.*, fts.rank AS fts_rank
        FROM ${layer}_fts fts
        JOIN ${layer} m ON m.id = fts.id
        WHERE ${layer}_fts MATCH ?
          AND fts.tenant_id = ?
          AND fts.user_id = ?
      `;
      const params: unknown[] = [safeQuery, tenantId, userId];
      if (Array.isArray(scope) && scope.length > 0) {
        sql += ` AND fts.scope IN (${scope.map(() => "?").join(",")})`;
        params.push(...scope);
      } else if (typeof scope === "string") {
        sql += ` AND fts.scope = ?`;
        params.push(scope);
      }
      if (filter.sensitiveOnly) {
        sql += ` AND m.sensitive = 1`;
      } else if (!filter.includeSensitive) {
        sql += ` AND m.sensitive = 0`;
      }
      // v0.4：cold 过滤；archival 永不 cold（archival_protected=1）所以不影响
      if (!filter.includeCold) {
        sql += ` AND m.cold = 0`;
      }
      // v0.6（RFC 0007/0008）：默认只返回当前采信的事实（「从不踩雷」），
      // 隐藏 invalidated / superseded / corrected。走 idx_belief_* 索引。
      if (!filter.includeInvalidated) {
        sql += ` AND m.belief_state = 'active'`;
      }
      sql = this.appendVisibilityFilter(sql, params, filter, "m");
      sql += ` ORDER BY fts.rank LIMIT ?`;
      params.push(topK);
      let rows: Array<RowMemory & { fts_rank: number }>;
      try {
        rows = this.db.prepare(sql).all(...params) as Array<RowMemory & { fts_rank: number }>;
      } catch {
        // FTS MATCH 语法异常时降级为 LIKE
        rows = [];
      }
      for (const row of rows) {
        out.push({ memory: rowToMemory(row), rank: row.fts_rank });
      }
    }
    out.sort((a, b) => a.rank - b.rank); // FTS rank 越小越相关
    return out.slice(0, topK).map((x) => x.memory);
  }

  private searchCjkText(
    tenantId: string,
    userId: string,
    query: string,
    layers: Layer[],
    scope: string | string[] | undefined,
    topK: number,
    filter: SearchFilter,
  ): Memory[] {
    const allTokens = memorySearchTokens(query);
    const tokens = allTokens.length <= 24
      ? allTokens
      : [...new Set([...allTokens.slice(0, 12), ...allTokens.slice(-12)])];
    if (tokens.length === 0) return [];
    const matches: Array<{ memory: Memory; hits: number }> = [];
    for (const layer of layers) {
      const scoreSql = tokens.map(() => "CASE WHEN instr(lower(m.content), ?) > 0 THEN 1 ELSE 0 END").join(" + ");
      let sql = `SELECT m.*, (${scoreSql}) AS lexical_hits
        FROM ${layer} m
        WHERE m.tenant_id = ? AND m.user_id = ?`;
      const params: unknown[] = [...tokens, tenantId, userId];
      sql = this.appendScopeFilter(sql, params, scope);
      if (filter.sensitiveOnly) {
        sql += " AND m.sensitive = 1";
      } else if (!filter.includeSensitive) {
        sql += " AND m.sensitive = 0";
      }
      if (!filter.includeCold) sql += " AND m.cold = 0";
      if (!filter.includeInvalidated) sql += " AND m.belief_state = 'active'";
      sql = this.appendVisibilityFilter(sql, params, filter, "m");
      sql += ` AND (${tokens.map(() => "instr(lower(m.content), ?) > 0").join(" OR ")})
        ORDER BY lexical_hits DESC, m.created_at DESC, m.id DESC LIMIT ?`;
      params.push(...tokens, topK);
      const rows = this.db.prepare(sql).all(...params) as Array<RowMemory & { lexical_hits: number }>;
      for (const row of rows) {
        matches.push({ memory: rowToMemory(row), hits: row.lexical_hits });
      }
    }
    matches.sort((left, right) =>
      right.hits - left.hits
      || right.memory.created_at.localeCompare(left.memory.created_at)
      || right.memory.id.localeCompare(left.memory.id));
    return matches.slice(0, topK).map((item) => item.memory);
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
    const scored = this.vecEnabled
      ? this.scanEmbeddingsSql(tenantId, userId, queryVec, layers, scope, topK)
      : this.scanEmbeddingsJs(tenantId, userId, queryVec, layers, scope);
    // 先按分数排，再 hydrate memory；hydrate 时按 sensitive 过滤后继续取直到 topK
    const out: Array<{ memory: Memory; score: number }> = [];
    for (const s of scored) {
      if (out.length >= topK) break;
      const mem = this.get(tenantId, userId, s.layer, s.record_id);
      if (!mem) continue;
      if (filter.sensitiveOnly && !mem.sensitive) continue;
      if (!filter.sensitiveOnly && !filter.includeSensitive && mem.sensitive) continue;
      if (!filter.includeCold && mem.cold) continue;
      // v0.6：默认隐藏已失效（rowToMemory 把 active 归一为 undefined）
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
    const matches: Array<{ memory: Memory; timestamp: number }> = [];
    const timeExpr = "COALESCE(event_at, valid_at, created_at)";
    const from = parseMemoryTimestamp(range.from);
    const to = parseMemoryTimestamp(range.to);
    for (const layer of layers) {
      let sql = `SELECT * FROM ${layer} WHERE tenant_id = ? AND user_id = ?`;
      const params: unknown[] = [tenantId, userId];
      sql = this.appendScopeFilter(sql, params, scope);
      if (filter.sensitiveOnly) {
        sql += " AND sensitive = 1";
      } else if (!filter.includeSensitive) {
        sql += " AND sensitive = 0";
      }
      if (!filter.includeCold) sql += " AND cold = 0";
      if (!filter.includeInvalidated) sql += " AND belief_state = 'active'";
      sql = this.appendVisibilityFilter(sql, params, filter, layer);
      if (from !== null) {
        sql += ` AND nemos_memory_epoch(${timeExpr}) >= ?`;
        params.push(from);
      }
      if (to !== null) {
        sql += ` AND nemos_memory_epoch(${timeExpr}) <= ?`;
        params.push(to);
      }
      sql += ` ORDER BY nemos_memory_epoch(${timeExpr}) DESC, id DESC LIMIT ?`;
      params.push(topK);
      const rows = this.db.prepare(sql).all(...params) as RowMemory[];
      for (const row of rows) {
        const memory = rowToMemory(row);
        const timestamp = parseMemoryTimestamp(memory.event_at ?? memory.valid_at ?? memory.created_at);
        if (timestamp !== null) matches.push({ memory, timestamp });
      }
    }
    matches.sort((left, right) =>
      right.timestamp - left.timestamp || right.memory.id.localeCompare(left.memory.id));
    return matches.slice(0, topK).map((item) => item.memory);
  }
  /** scope 条件拼接（两条扫描路径共用）。 */
  /**
   * v0.8：追加可见性过滤。filter.viewer 缺省时不加条件——内部维护路径需要全量视图。
   * alias 传记忆表的别名或表名，两者在 SQL 里都能限定列。
   */
  private appendVisibilityFilter(
    sql: string,
    params: unknown[],
    filter: SearchFilter,
    alias: string,
  ): string {
    if (!filter.viewer) return sql;
    const clause = visibilitySqlClause(alias, filter.viewer);
    params.push(...clause.params);
    return sql + ` AND ${clause.sql}`;
  }

  private appendScopeFilter(
    sql: string,
    params: unknown[],
    scope: string | string[] | undefined,
  ): string {
    if (Array.isArray(scope) && scope.length > 0) {
      params.push(...scope);
      return sql + ` AND scope IN (${scope.map(() => "?").join(",")})`;
    }
    if (typeof scope === "string") {
      params.push(scope);
      return sql + ` AND scope = ?`;
    }
    return sql;
  }

  /**
   * SQL 侧余弦（sqlite-vec 可用时）：排序与截断都发生在 SQLite 内，
   * 不再把全表 embedding 反序列化进 JS。
   * - dim=? 守卫：vec_distance_cosine 对维度不一致会报错（模型切换后的混血库），
   *   与查询向量维度不同的记录直接不参与本次检索。
   * - LIMIT 取 topK 的 4 倍（下限 50）：hydrate 阶段还要过滤 sensitive/cold/invalidated，
   *   预留余量避免过滤后凑不满 topK。
   */
  private scanEmbeddingsSql(
    tenantId: string,
    userId: string,
    queryVec: Float32Array,
    layers: Layer[],
    scope: string | string[] | undefined,
    topK: number,
  ): Array<{ record_id: string; layer: Layer; score: number }> {
    let sql = `
      SELECT record_id, layer, vec_distance_cosine(vector_blob, ?) AS dist
      FROM nemos_embeddings
      WHERE tenant_id = ? AND user_id = ? AND dim = ?
        AND layer IN (${layers.map(() => "?").join(",")})
    `;
    const params: unknown[] = [
      float32ToBuffer(queryVec),
      tenantId,
      userId,
      queryVec.length,
      ...layers,
    ];
    sql = this.appendScopeFilter(sql, params, scope);
    sql += ` ORDER BY dist ASC LIMIT ?`;
    params.push(Math.max(topK * 4, 50));
    const rows = this.db.prepare(sql).all(...params) as Array<{
      record_id: string;
      layer: Layer;
      dist: number;
    }>;
    // cosine distance = 1 - cosine similarity
    return rows.map((r) => ({ record_id: r.record_id, layer: r.layer, score: 1 - r.dist }));
  }

  /** JS 兜底（sqlite-vec 不可用时）：全量拉取 + 本地余弦。O(N·D)/查询，仅适合个人量级（<10k）。 */
  private scanEmbeddingsJs(
    tenantId: string,
    userId: string,
    queryVec: Float32Array,
    layers: Layer[],
    scope: string | string[] | undefined,
  ): Array<{ record_id: string; layer: Layer; score: number }> {
    let sql = `
      SELECT record_id, layer, vector_blob, dim
      FROM nemos_embeddings
      WHERE tenant_id = ? AND user_id = ? AND layer IN (${layers.map(() => "?").join(",")})
    `;
    const params: unknown[] = [tenantId, userId, ...layers];
    sql = this.appendScopeFilter(sql, params, scope);
    const rows = this.db.prepare(sql).all(...params) as Array<{
      record_id: string;
      layer: Layer;
      vector_blob: Buffer;
      dim: number;
    }>;
    const scored = rows.map((row) => {
      const vec = bufferToFloat32(row.vector_blob);
      const score = cosineSimLocal(queryVec, vec);
      return { record_id: row.record_id, layer: row.layer, score };
    });
    scored.sort((a, b) => b.score - a.score);
    return scored;
  }

  delete(tenantId: string, userId: string, layer: Layer, id: string): void {
    if (layer === "archival") {
      throw new Error(
        "[nemos] archival 不允许直接 delete（spec I3）。如需 GDPR burn，请用 forget() + 后续 v0.2 burn 接口",
      );
    }
    this.transaction(() => {
      this.db
        .prepare(`DELETE FROM ${layer} WHERE id = ? AND tenant_id = ? AND user_id = ?`)
        .run(id, tenantId, userId);
      this.db
        .prepare(`DELETE FROM ${layer}_fts WHERE id = ?`)
        .run(id);
      this.db
        .prepare(`DELETE FROM nemos_embeddings WHERE record_id = ? AND layer = ?`)
        .run(id, layer);
      this.db
        .prepare(`DELETE FROM nemos_entities_fts WHERE record_id = ? AND layer = ?`)
        .run(id, layer);
      this.db.prepare(`DELETE FROM nemos_claim_index WHERE tenant_id=? AND user_id=? AND memory_id=?`).run(tenantId, userId, id);
      this.db.prepare(`DELETE FROM nemos_provenance_edges WHERE tenant_id=? AND user_id=? AND (source_id=? OR derived_id=?)`).run(tenantId, userId, id, id);
    });
  }

  // v0.3 新增 ----------------------------------------------------------------
  findById(tenantId: string, userId: string, id: string): Memory | null {
    for (const layer of LAYERS) {
      const got = this.get(tenantId, userId, layer, id);
      if (got) return got;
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
    if (layer === "archival") {
      const row = this.db.prepare(`SELECT scope FROM archival WHERE id=? AND tenant_id=? AND user_id=?`)
        .get(id, tenantId, userId) as { scope?: string } | undefined;
      if (row?.scope !== undefined) this.upsertEntityFts(tenantId, userId, layer, id, row.scope, entities);
      return;
    }
    const json = entities.length > 0 ? JSON.stringify(entities) : null;
    const r = this.db
      .prepare(
        `UPDATE ${layer} SET entities_json = ? WHERE id = ? AND tenant_id = ? AND user_id = ?`,
      )
      .run(json, id, tenantId, userId);
    if (r.changes === 0) return;
    // 取 scope 同步 FTS
    const row = this.db
      .prepare(`SELECT scope FROM ${layer} WHERE id = ?`)
      .get(id) as { scope?: string } | undefined;
    if (row?.scope !== undefined) {
      this.upsertEntityFts(tenantId, userId, layer, id, row.scope, entities);
    }
  }

  updateRelated(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    related: string[],
  ): void {
    const json = related.length > 0 ? JSON.stringify(related) : null;
    this.db
      .prepare(
        `UPDATE ${layer} SET related_json = ? WHERE id = ? AND tenant_id = ? AND user_id = ?`,
      )
      .run(json, id, tenantId, userId);
  }

  findByEntity(
    tenantId: string,
    userId: string,
    entity: string,
    opts: { scope?: string; topK?: number; excludeId?: string } = {},
  ): Memory[] {
    const topK = opts.topK ?? 20;
    const safe = entityPhraseQuery(entity);
    if (!safe) return [];
    let sql = `
      SELECT record_id, layer
      FROM nemos_entities_fts
      WHERE nemos_entities_fts MATCH ?
        AND tenant_id = ?
        AND user_id = ?
    `;
    const params: unknown[] = [safe, tenantId, userId];
    if (opts.scope) {
      sql += ` AND scope = ?`;
      params.push(opts.scope);
    }
    sql += ` LIMIT ?`;
    params.push(topK);
    let rows: Array<{ record_id: string; layer: Layer }>;
    try {
      rows = this.db.prepare(sql).all(...params) as Array<{ record_id: string; layer: Layer }>;
    } catch {
      rows = [];
    }
    const out: Memory[] = [];
    for (const r of rows) {
      if (opts.excludeId && r.record_id === opts.excludeId) continue;
      const m = this.get(tenantId, userId, r.layer, r.record_id);
      if (m) out.push(m);
    }
    return out;
  }

  ensureEventMetadata(input: Omit<EventMetadata, "event_seq">): EventMetadata {
    return this.transaction(() => lifecycleOps.ensureEventMetadata(this.db, input));
  }
  getEventMetadata(eventId: string): EventMetadata | null {
    return lifecycleOps.getEventMetadata(this.db, eventId);
  }
  getLatestEventSeq(tenantId: string, userId: string, spaceId: string): number {
    return lifecycleOps.getLatestEventSeq(this.db, tenantId, userId, spaceId);
  }
  upsertLifecycleStage(record: LifecycleStageRecord): void {
    lifecycleOps.upsertLifecycleStage(this.db, record);
  }
  getLifecycleStage(eventId: string, stage: LifecycleStage, algorithmVersion: string): LifecycleStageRecord | null {
    return lifecycleOps.getLifecycleStage(this.db, eventId, stage, algorithmVersion);
  }
  listLifecycleStages(eventId: string): LifecycleStageRecord[] {
    return lifecycleOps.listLifecycleStages(this.db, eventId);
  }
  getReflectionState(tenantId: string, userId: string, spaceId: string): ReflectionState {
    return lifecycleOps.getReflectionState(this.db, tenantId, userId, spaceId, LIFECYCLE_ALGORITHM_VERSION);
  }
  tryAcquireReflectionLease(tenantId: string, userId: string, spaceId: string, owner: string, leaseUntil: string, now: string): boolean {
    return lifecycleOps.tryAcquireReflectionLease(this.db, tenantId, userId, spaceId, owner, leaseUntil, now, LIFECYCLE_ALGORITHM_VERSION);
  }
  updateReflectionState(state: ReflectionState): void {
    lifecycleOps.updateReflectionState(this.db, state);
  }
  // ============ Queue 操作（委托给 queueOps 模块） ============

  enqueueIngest(
    row: Omit<IngestQueueRow, "updated_at" | "completed_at" | "derived_count" | "next_attempt_at">,
  ): IngestQueueRow {
    return queueOps.enqueueIngest(this.db, row);
  }

  getQueueRow(id: string, namespace?: StorageNamespace): IngestQueueRow | null {
    return queueOps.getQueueRow(this.db, id, namespace);
  }

  takeNextQueued(now?: string, namespace?: StorageNamespace): IngestQueueRow | null {
    return queueOps.takeNextQueued(this.db, now, namespace);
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
    queueOps.updateQueueStatus(this.db, id, patch, namespace);
  }

  resetStaleAnalyzing(leaseMs = 0, namespace?: StorageNamespace): number {
    return queueOps.resetStaleAnalyzing(this.db, leaseMs, namespace);
  }

  listPendingByUser(tenantId: string, userId: string): IngestQueueRow[] {
    return queueOps.listPendingByUser(this.db, tenantId, userId);
  }

  // ============ v0.7.1：claim / provenance / identity ============
  listClaimEntries(tenantId: string, userId: string, spaceId: string, claimKey: string): ClaimIndexEntry[] {
    return claimOps.listClaimEntries(this.db, tenantId, userId, spaceId, claimKey);
  }
  upsertClaimEntry(entry: ClaimIndexEntry): void { claimOps.upsertClaimEntry(this.db, entry); }
  updateMemoryBeliefState(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    state: Memory["belief_state"],
    opts?: { invalidAt?: string; expiredAt?: string; correctedBy?: string; supersedes?: string },
  ): void { claimOps.updateMemoryBeliefState(this.db, tenantId, userId, layer, id, state, opts); }
  addMemorySourceEvent(tenantId: string, userId: string, layer: Layer, id: string, sourceEventId: string): void {
    claimOps.addMemorySourceEvent(this.db, tenantId, userId, layer, id, sourceEventId);
  }
  rekeyMemoryClaim(tenantId: string, userId: string, layer: Layer, id: string, claimKey: string): void {
    claimOps.rekeyMemoryClaim(this.db, tenantId, userId, layer, id, claimKey);
  }
  recordClaimKeyAlias(
    oldClaimKey: string,
    canonicalClaimKey: string,
    operationId: string,
    createdAt: string,
    namespace?: StorageNamespace,
  ): void {
    claimOps.recordClaimKeyAlias(this.db, oldClaimKey, canonicalClaimKey, operationId, createdAt, namespace);
  }
  resolveCanonicalClaimKey(claimKey: string, namespace?: StorageNamespace): string {
    return claimOps.resolveCanonicalClaimKey(this.db, claimKey, namespace);
  }
  insertMemoryOperation(operation: MemoryOperation): void { claimOps.insertMemoryOperation(this.db, operation); }
  listMemoryOperations(tenantId: string, userId: string, claimKey?: string): MemoryOperation[] {
    return claimOps.listMemoryOperations(this.db, tenantId, userId, claimKey);
  }
  insertProvenanceEdge(edge: ProvenanceEdge): void { claimOps.insertProvenanceEdge(this.db, edge); }
  listProvenanceFrom(tenantId: string, userId: string, sourceId: string): ProvenanceEdge[] {
    return claimOps.listProvenanceFrom(this.db, tenantId, userId, sourceId);
  }
  listProvenanceTo(tenantId: string, userId: string, derivedId: string): ProvenanceEdge[] {
    return claimOps.listProvenanceTo(this.db, tenantId, userId, derivedId);
  }
  resolveCanonicalSubject(tenantId: string, userId: string, spaceId: string, subjectId: string): string {
    return claimOps.resolveCanonicalSubject(this.db, tenantId, userId, spaceId, subjectId);
  }
  applyIdentityOperation(operation: IdentityOperation): void { claimOps.applyIdentityOperation(this.db, operation); }
  getIdentityOperation(tenantId: string, userId: string, operationId: string): IdentityOperation | null {
    return claimOps.getIdentityOperation(this.db, tenantId, userId, operationId);
  }
  recordIdentityMemoryStateChange(change: IdentityMemoryStateChangeInput): void {
    claimOps.recordIdentityMemoryStateChange(this.db, change);
  }
  listIdentityMemoryStateChanges(
    tenantId: string,
    userId: string,
    operationId: string,
  ): IdentityMemoryStateChange[] {
    return claimOps.listIdentityMemoryStateChanges(this.db, tenantId, userId, operationId);
  }
  // ============ v0.4：decay / reflect 支持（委托给 decayOps） ============

  touchAccess(tenantId: string, userId: string, layer: Layer, id: string, nextStability: number): void {
    decayOps.touchAccess(this.db, tenantId, userId, layer, id, nextStability);
  }
  listDecayCandidates(limit?: number, namespace?: StorageNamespace): DecayCandidate[] {
    return decayOps.listDecayCandidates(this.db, limit, namespace);
  }
  markCold(tenantId: string, userId: string, layer: Layer, id: string, coldAt: string): void {
    decayOps.markCold(this.db, tenantId, userId, layer, id, coldAt);
  }
  clearCold(tenantId: string, userId: string, layer: Layer, id: string): void {
    decayOps.clearCold(this.db, tenantId, userId, layer, id);
  }
  updateDecayMeta(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    retrievability: number,
    lastDecayAt: string,
  ): void {
    decayOps.updateDecayMeta(this.db, tenantId, userId, layer, id, retrievability, lastDecayAt);
  }
  listColdByUser(tenantId: string, userId: string): Memory[] {
    return decayOps.listColdByUser(this.db, tenantId, userId);
  }
  countEpisodicSinceLastReflect(tenantId: string, userId: string, sinceIso: string | null): number {
    return decayOps.countEpisodicSinceLastReflect(this.db, tenantId, userId, sinceIso);
  }
  listRecentEpisodic(tenantId: string, userId: string, limit: number): Memory[] {
    return decayOps.listRecentEpisodic(this.db, tenantId, userId, limit);
  }
  listEpisodicByEventSeq(tenantId: string, userId: string, spaceId: string, afterSeq: number, upToSeq: number): Memory[] {
    return decayOps.listEpisodicByEventSeq(this.db, tenantId, userId, spaceId, afterSeq, upToSeq);
  }  listPersonalSemantic(tenantId: string, userId: string): Memory[] {
    return decayOps.listPersonalSemantic(this.db, tenantId, userId);
  }

  // v0.6（RFC 0007 §2.2）------------------------------------------------------
  markInvalidated(
    tenantId: string,
    userId: string,
    layer: Layer,
    id: string,
    opts: { invalidAt: string; expiredAt?: string; correctedBy?: string },
  ): void {
    if (layer === "archival") return; // archival 永不失效（trigger 亦会 ABORT）
    const row = this.db
      .prepare(
        `SELECT corrected_by_json FROM ${layer} WHERE id = ? AND tenant_id = ? AND user_id = ?`,
      )
      .get(id, tenantId, userId) as { corrected_by_json: string | null } | undefined;
    if (!row) return;
    let correctedBy: string[] = [];
    if (row.corrected_by_json) {
      try {
        const arr = JSON.parse(row.corrected_by_json) as string[];
        if (Array.isArray(arr)) correctedBy = arr;
      } catch {
        // ignore malformed
      }
    }
    if (opts.correctedBy && !correctedBy.includes(opts.correctedBy)) {
      correctedBy.push(opts.correctedBy);
    }
    this.db
      .prepare(
        `UPDATE ${layer}
         SET belief_state = 'invalidated',
             invalid_at = ?,
             expired_at = COALESCE(?, expired_at),
             corrected_by_json = ?
         WHERE id = ? AND tenant_id = ? AND user_id = ?`,
      )
      .run(
        opts.invalidAt,
        opts.expiredAt ?? null,
        correctedBy.length > 0 ? JSON.stringify(correctedBy) : null,
        id,
        tenantId,
        userId,
      );
    this.db.prepare(`UPDATE nemos_claim_index SET status='invalidated',updated_at=?
      WHERE tenant_id=? AND user_id=? AND memory_id=?`).run(opts.invalidAt, tenantId, userId, id);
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
      const rows = this.db
        .prepare(
          `SELECT scope, COUNT(*) as c FROM ${layer} WHERE tenant_id = ? AND user_id = ? GROUP BY scope`,
        )
        .all(tenantId, userId) as Array<{ scope: string; c: number }>;
      for (const r of rows) {
        byLayer[layer] += r.c;
        byScope[r.scope] = (byScope[r.scope] || 0) + r.c;
        total += r.c;
      }
    }
    return { total, by_layer: byLayer, by_scope: byScope };
  }

  // v0.5 领域轴 ---------------------------------------------------------------
  ensureGlobalDomain(tenantId: string, userId: string): Domain {
    return domainOps.ensureGlobalDomain(this.db, tenantId, userId);
  }
  upsertDomain(tenantId: string, userId: string, domain: Domain): void {
    domainOps.upsertDomain(this.db, tenantId, userId, domain);
  }
  getDomain(tenantId: string, userId: string, id: string): Domain | null {
    return domainOps.getDomain(this.db, tenantId, userId, id);
  }
  listDomains(tenantId: string, userId: string, opts?: { includeCold?: boolean }): Domain[] {
    return domainOps.listDomains(this.db, tenantId, userId, opts);
  }
  setMemoryDomains(
    tenantId: string,
    userId: string,
    memoryId: string,
    links: MemoryDomain[],
  ): void {
    domainOps.setMemoryDomains(this.db, tenantId, userId, memoryId, links);
  }
  getMemoryDomainsFor(tenantId: string, userId: string, memoryIds: string[]): MemoryDomain[] {
    return domainOps.getMemoryDomainsFor(this.db, tenantId, userId, memoryIds);
  }
  getDomainMemberIds(tenantId: string, userId: string, domainId: string): string[] {
    return domainOps.getDomainMemberIds(this.db, tenantId, userId, domainId);
  }
  getEmbedding(tenantId: string, userId: string, recordId: string): Float32Array | null {
    return domainOps.getEmbedding(this.db, tenantId, userId, recordId);
  }
  touchDomainRouted(tenantId: string, userId: string, domainId: string, at: string): void {
    domainOps.touchDomainRouted(this.db, tenantId, userId, domainId, at);
  }
  listAffinities(tenantId: string, userId: string, domainId: string): DomainAffinity[] {
    return domainOps.listAffinities(this.db, tenantId, userId, domainId);
  }
  upsertAffinity(
    tenantId: string,
    userId: string,
    domainA: string,
    domainB: string,
    affinityDelta: number,
    at: string,
  ): void {
    domainOps.upsertAffinity(this.db, tenantId, userId, domainA, domainB, affinityDelta, at);
  }

  // v0.5 前瞻记忆 -------------------------------------------------------------
  upsertStoryline(tenantId: string, userId: string, s: Storyline): Storyline {
    return storylineOps.upsertStoryline(this.db, tenantId, userId, s);
  }
  getStoryline(tenantId: string, userId: string, id: string): Storyline | null {
    return storylineOps.getStoryline(this.db, tenantId, userId, id);
  }
  listStorylines(tenantId: string, userId: string, query?: StorylineQuery): Storyline[] {
    return storylineOps.listStorylines(this.db, tenantId, userId, query);
  }
  patchStoryline(
    tenantId: string,
    userId: string,
    id: string,
    patch: StorylinePatch,
    now: string,
  ): Storyline | null {
    return storylineOps.patchStoryline(this.db, tenantId, userId, id, patch, now);
  }
  deleteStoryline(tenantId: string, userId: string, id: string): boolean {
    return storylineOps.deleteStoryline(this.db, tenantId, userId, id);
  }

  insertProspective(tenantId: string, userId: string, p: Prospective): Prospective {
    return prospectiveOps.insertProspective(this.db, tenantId, userId, p);
  }
  getProspective(tenantId: string, userId: string, id: string): Prospective | null {
    return prospectiveOps.getProspective(this.db, tenantId, userId, id);
  }
  listProspective(
    tenantId: string,
    userId: string,
    opts?: { limit?: number; scope?: string },
  ): Prospective[] {
    return prospectiveOps.listProspective(this.db, tenantId, userId, opts);
  }
  searchProspectiveByCue(
    tenantId: string,
    userId: string,
    query: string,
    queryVec: Float32Array | null,
    topK: number,
  ): Array<{ prospective: Prospective; score: number }> {
    return prospectiveOps.searchProspectiveByCue(this.db, tenantId, userId, query, queryVec, topK);
  }
  updateProspective(
    tenantId: string,
    userId: string,
    id: string,
    patch: ProspectivePatch,
  ): void {
    prospectiveOps.updateProspective(this.db, tenantId, userId, id, patch);
  }

  close(): void {
    this.db.close();
  }
}
