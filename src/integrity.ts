import type { Storage } from "./storage.js";
import {
  type EmbeddingIntegrityIssue,
  type EmbeddingIntegrityRecord,
  type EmbeddingIntegrityRepairOptions,
  type EmbeddingIntegrityRepairResult,
  type EmbeddingIntegrityReport,
  type EmbeddingIntegrityState,
  type EmbeddingProvider,
  type LogLevel,
  type Memory,
  type NemosConfig,
} from "./types.js";
import { newPrefixedId, nowIso } from "./utils/id.js";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const REPAIR_LEASE_MS = 30_000;

interface IntegritySettings {
  autoRepair: boolean;
  maxAutoRepairAttempts: number;
  startupRepairLimit: number;
  repairLimit: number;
}

export class EmbeddingIntegrityManager {
  private readonly settings: IntegritySettings;
  private readonly inFlight = new Map<string, Promise<boolean>>();

  constructor(
    private readonly storage: Storage,
    private readonly embedding: EmbeddingProvider | null,
    private readonly log: (level: LogLevel, msg: string, meta?: Record<string, unknown>) => void,
    config: NemosConfig,
  ) {
    const integrity = config.features?.integrity;
    this.settings = {
      autoRepair: integrity?.autoRepair !== false,
      maxAutoRepairAttempts: nonNegativeInteger(integrity?.maxAutoRepairAttempts, 1, "maxAutoRepairAttempts"),
      startupRepairLimit: boundedLimit(integrity?.startupRepairLimit, DEFAULT_LIMIT),
      repairLimit: boundedLimit(integrity?.repairLimit, DEFAULT_LIMIT),
    };
  }

  async recordArchival(tenantId: string, userId: string, memory: Memory): Promise<boolean> {
    return this.ensureEmbedding(tenantId, userId, memory, false);
  }

  async startupRecovery(tenantId: string): Promise<EmbeddingIntegrityRepairResult | null> {
    if (!this.embedding || !this.settings.autoRepair || this.settings.maxAutoRepairAttempts === 0) return null;
    return this.repair(tenantId, undefined, { limit: this.settings.startupRepairLimit }, true);
  }

  stateForEvent(tenantId: string, userId: string, eventId: string): EmbeddingIntegrityState | undefined {
    if (!this.storage.get(tenantId, userId, "archival", eventId)) return undefined;
    if (!this.embedding) return "disabled";
    const metadata = this.storage.getEmbeddingMetadata(tenantId, userId, "archival", eventId);
    return metadata?.modelId === this.embedding.modelId && metadata.dim === this.embedding.dim
      ? "healthy"
      : "degraded";
  }

  check(
    tenantId: string,
    userId: string | undefined,
    options: EmbeddingIntegrityRepairOptions = {},
  ): EmbeddingIntegrityReport {
    const limit = boundedLimit(options.limit, this.settings.repairLimit);
    if (!this.embedding) {
      const candidates = this.storage.listArchivalIntegrityCandidates(
        tenantId, userId, undefined, undefined, limit + 1,
      );
      const inspected = candidates.slice(0, limit);
      return {
        tenant_id: tenantId,
        ...(userId === undefined ? {} : { user_id: userId }),
        state: "disabled",
        checked: inspected.length,
        healthy: 0,
        degraded: 0,
        disabled: inspected.length,
        truncated: candidates.length > limit,
        issues: inspected.map((candidate) => this.issueFor(
          tenantId, candidate.userId, candidate.memory.id, "disabled", "embedding provider disabled",
        )),
      };
    }

    const summary = this.storage.countArchivalEmbeddingHealth(
      tenantId, userId, this.embedding.modelId, this.embedding.dim,
    );
    const healthy = summary.healthy ?? 0;
    const degraded = summary.total - healthy;
    const gaps = this.storage.listArchivalIntegrityCandidates(
      tenantId, userId, this.embedding.modelId, this.embedding.dim, limit + 1,
    );
    const issues = gaps.slice(0, limit).map((candidate) => {
      if (!isRepairable(candidate.memory)) {
        return this.issueFor(
          tenantId, candidate.userId, candidate.memory.id, "degraded", "archival record is not active",
        );
      }
      const metadata = this.storage.getEmbeddingMetadata(
        tenantId, candidate.userId, "archival", candidate.memory.id,
      );
      const reason = metadata
        ? `embedding metadata mismatch: model=${metadata.modelId} dim=${metadata.dim}`
        : "archival embedding missing";
      return this.issueFor(tenantId, candidate.userId, candidate.memory.id, "degraded", reason);
    });
    return {
      tenant_id: tenantId,
      ...(userId === undefined ? {} : { user_id: userId }),
      state: degraded > 0 ? "degraded" : "healthy",
      checked: summary.total,
      healthy,
      degraded,
      disabled: 0,
      truncated: gaps.length > limit,
      issues,
    };
  }

  async repair(
    tenantId: string,
    userId: string | undefined,
    options: EmbeddingIntegrityRepairOptions = {},
    automatic = false,
  ): Promise<EmbeddingIntegrityRepairResult> {
    const limit = boundedLimit(options.limit, this.settings.repairLimit);
    if (!this.embedding) {
      const report = this.check(tenantId, userId, { limit });
      for (const issue of report.issues) {
        this.writeRecord(tenantId, issue.user_id, issue.event_id, "disabled", null, issue.attempts, null, null);
      }
      return { ...report, repaired: 0, already_healthy: 0, failed: 0 };
    }

    const candidates = this.storage.listArchivalIntegrityCandidates(
      tenantId,
      userId,
      this.embedding.modelId,
      this.embedding.dim,
      limit + 1,
      { activeOnly: true, ...(automatic ? { maxAttempts: this.settings.maxAutoRepairAttempts } : {}) },
    );
    let repaired = 0;
    let failed = 0;
    for (const candidate of candidates.slice(0, limit)) {
      const current = this.storage.getEmbeddingIntegrityRecord(tenantId, candidate.userId, candidate.memory.id);
      if (automatic && (current?.attempts ?? 0) > this.settings.maxAutoRepairAttempts) {
        failed += 1;
        continue;
      }
      if (await this.ensureEmbedding(tenantId, candidate.userId, candidate.memory, true)) repaired += 1;
      else failed += 1;
    }
    const report = this.check(tenantId, userId, { limit });
    return {
      ...report,
      truncated: candidates.length > limit || report.truncated,
      repaired,
      already_healthy: 0,
      failed,
    };
  }

  private async ensureEmbedding(
    tenantId: string,
    userId: string,
    memory: Memory,
    recovered: boolean,
  ): Promise<boolean> {
    const key = JSON.stringify([tenantId, userId, memory.id]);
    const running = this.inFlight.get(key);
    if (running) return running;
    const operation = this.ensureEmbeddingInner(tenantId, userId, memory, recovered)
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, operation);
    return operation;
  }

  private async ensureEmbeddingInner(
    tenantId: string,
    userId: string,
    memory: Memory,
    recovered: boolean,
  ): Promise<boolean> {
    const previous = this.storage.getEmbeddingIntegrityRecord(tenantId, userId, memory.id);
    const attempts = previous?.attempts ?? 0;
    if (!this.embedding) {
      this.writeRecord(tenantId, userId, memory.id, "disabled", null, attempts, null, null);
      return true;
    }
    if (!isRepairable(memory)) {
      this.writeRecord(
        tenantId, userId, memory.id, "degraded", this.embedding.modelId,
        attempts, "archival record is not active", previous?.recovered_at ?? null,
      );
      return false;
    }
    const existing = this.storage.getEmbeddingMetadata(tenantId, userId, "archival", memory.id);
    if (existing?.modelId === this.embedding.modelId && existing.dim === this.embedding.dim) return true;

    const owner = newPrefixedId("embedding_repair");
    const now = nowIso();
    const leaseUntil = new Date(Date.parse(now) + REPAIR_LEASE_MS).toISOString();
    if (!this.storage.tryAcquireEmbeddingRepairLease(
      tenantId, userId, memory.id, owner, leaseUntil, now,
    )) return false;

    try {
      const afterLease = this.storage.getEmbeddingMetadata(tenantId, userId, "archival", memory.id);
      if (afterLease?.modelId === this.embedding.modelId && afterLease.dim === this.embedding.dim) return true;
      const leased = this.storage.getEmbeddingIntegrityRecord(tenantId, userId, memory.id);
      const nextAttempts = (leased?.attempts ?? attempts) + 1;
      this.writeRecord(
        tenantId, userId, memory.id, "running", this.embedding.modelId,
        nextAttempts, null, leased?.recovered_at ?? null, owner, leaseUntil,
      );
      try {
        const vector = await this.embedding.embed(memory.content);
        if (vector.length !== this.embedding.dim || [...vector].some((value) => !Number.isFinite(value))) {
          throw new Error(`embedding dimension/value mismatch: expected=${this.embedding.dim} actual=${vector.length}`);
        }
        const current = this.storage.get(tenantId, userId, "archival", memory.id);
        if (!current || !isRepairable(current)) throw new Error("archival record disappeared or became inactive");
        this.storage.insertEmbedding(tenantId, userId, "archival", memory.id, vector, this.embedding.modelId);
        const written = this.storage.getEmbeddingMetadata(tenantId, userId, "archival", memory.id);
        if (written?.modelId !== this.embedding.modelId || written.dim !== this.embedding.dim) {
          throw new Error("archival embedding write was not persisted");
        }
        this.writeRecord(
          tenantId, userId, memory.id, "healthy", this.embedding.modelId,
          nextAttempts, null, recovered ? nowIso() : (leased?.recovered_at ?? null), owner, leaseUntil,
        );
        return true;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.writeRecord(
          tenantId, userId, memory.id, "degraded", this.embedding.modelId,
          nextAttempts, message, leased?.recovered_at ?? null, owner, leaseUntil,
        );
        this.log("warn", "[nemos integrity] archival embedding degraded", {
          tenantId, userId, eventId: memory.id, err: message,
        });
        return false;
      }
    } finally {
      this.storage.releaseEmbeddingRepairLease(tenantId, userId, memory.id, owner);
    }
  }

  private issueFor(
    tenantId: string,
    userId: string,
    eventId: string,
    state: "degraded" | "disabled",
    fallbackError: string,
  ): EmbeddingIntegrityIssue {
    const record = this.storage.getEmbeddingIntegrityRecord(tenantId, userId, eventId);
    return {
      event_id: eventId,
      user_id: userId,
      state,
      attempts: record?.attempts ?? 0,
      last_error: record?.last_error ?? fallbackError,
      updated_at: record?.updated_at ?? "",
    };
  }

  private writeRecord(
    tenantId: string,
    userId: string,
    eventId: string,
    status: EmbeddingIntegrityRecord["status"],
    modelId: string | null,
    attempts: number,
    lastError: string | null,
    recoveredAt: string | null,
    leaseOwner: string | null = null,
    leaseUntil: string | null = null,
  ): void {
    this.storage.upsertEmbeddingIntegrityRecord({
      tenant_id: tenantId,
      user_id: userId,
      event_id: eventId,
      status,
      model_id: modelId,
      attempts,
      last_error: lastError,
      updated_at: nowIso(),
      recovered_at: recoveredAt,
      lease_owner: leaseOwner,
      lease_until: leaseUntil,
    });
  }
}

function isRepairable(memory: Memory): boolean {
  return memory.layer === "archival"
    && (memory.belief_state === undefined || memory.belief_state === "active");
}

function boundedLimit(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new Error("[nemos] integrity limit must be an integer between 1 and 100");
  return Math.min(value, MAX_LIMIT);
}

function nonNegativeInteger(value: number | undefined, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 0) throw new Error(`[nemos] integrity ${name} must be a non-negative integer`);
  return value;
}
