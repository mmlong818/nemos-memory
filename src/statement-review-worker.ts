import { createHash, createHmac, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { trustedAccessForMemory } from "./real-world-event-alpha29.js";
import { observeStatementShadow, statementAnalysisBase, STATEMENT_SHADOW_VERSION } from "./statement-shadow-audit.js";
import type { Storage } from "./storage.js";
import type { StatementReviewClaim } from "./storage/types.js";
import type { EventMetadata, LLMConfig, LLMProvider, Memory, StatementShadowConfig } from "./types.js";

const CONCURRENCY = 2;
const MAX_PENDING = 128;
// Exceeds both maximum request budgets combined; the claim token fences expired workers.
const LEASE_MS = 45_000;
const POLL_MS = 50;

export interface StatementReviewPolicy {
  key: string;
  recoverable: boolean;
}

export function validateStatementProviderPolicyId(policyId: unknown): void {
  if (policyId !== undefined && (typeof policyId !== "string" || !policyId.trim() || policyId.length > 128)) {
    throw new Error("[nemos statement-shadow] providerPolicyId must be a nonempty string of at most 128 characters");
  }
}

export function resolveStatementReviewPolicy(
  config: LLMConfig, effectiveModelId: string | undefined, policyId?: string,
): StatementReviewPolicy {
  validateStatementProviderPolicyId(policyId);
  if (config.provider === "custom") {
    if (!policyId) return { key: `instance:${randomUUID()}`, recoverable: false };
    const key = createHash("sha256").update(JSON.stringify(["statement-review-v1", "custom", policyId])).digest("hex");
    return { key: `custom:${key}`, recoverable: true };
  }
  if (!effectiveModelId) return { key: `instance:${randomUUID()}`, recoverable: false };
  // The fingerprint includes the outbound account and effective model, but never stores the credential.
  const key = createHmac("sha256", config.apiKey)
    .update(JSON.stringify(["statement-review-v1", config.provider, effectiveModelId, policyId ?? null])).digest("hex");
  return { key: `builtin:${key}`, recoverable: true };
}

export class StatementReviewWorker {
  private readonly shutdown = new AbortController();
  private readonly running = new Set<Promise<void>>();
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly storage: Storage,
    private readonly tenantId: string,
    private readonly config: StatementShadowConfig,
    private readonly provider: LLMProvider,
    private readonly policy: StatementReviewPolicy,
    private readonly warn: (message: string) => void,
  ) {}

  reserve(tenantId: string, userId: string, memory: Memory, event: EventMetadata): void {
    if (this.shutdown.signal.aborted || tenantId !== this.tenantId) return;
    const access = trustedAccessForMemory(tenantId, userId, memory);
    const record = statementAnalysisBase(access, memory, event, "llm");
    if (record) this.storage.enqueueStatementReview(record, this.policy.key, MAX_PENDING);
  }

  wake(waitMs = 0): void {
    if (this.timer || this.shutdown.signal.aborted) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      try {
        this.pump();
        if (this.pending()) this.wake(POLL_MS);
      } catch {
        this.warn("[nemos statement-shadow] queue polling failed");
        this.wake(POLL_MS);
      }
    }, waitMs);
    this.timer.unref();
  }

  /** Waits until this tenant and provider policy's available and leased jobs have settled. */
  async flush(): Promise<void> {
    while (!this.shutdown.signal.aborted && (this.running.size || this.pending())) {
      this.pump();
      if (this.running.size || this.pending()) await delay(POLL_MS);
    }
  }

  /** Do not wait out model budgets at close; leave unfinished SQLite jobs recoverable. */
  stop(): Promise<void> | undefined {
    this.shutdown.abort();
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.running.size) return Promise.allSettled(this.running).then(() => this.retireInstanceJobs());
    this.retireInstanceJobs();
    return undefined;
  }

  private retireInstanceJobs(): void {
    if (this.policy.recoverable) return;
    try {
      this.storage.abandonStatementReviews(this.tenantId, STATEMENT_SHADOW_VERSION, this.policy.key);
    } catch {
      this.warn("[nemos statement-shadow] could not retire instance-bound review jobs");
    }
  }

  private pending(): boolean {
    return this.storage.hasPendingStatementReviews(this.tenantId, STATEMENT_SHADOW_VERSION, this.policy.key);
  }

  private pump(): void {
    while (!this.shutdown.signal.aborted && this.running.size < CONCURRENCY) {
      const now = Date.now();
      const claim = this.storage.claimStatementReview(
        this.tenantId, STATEMENT_SHADOW_VERSION, this.policy.key, randomUUID(), now, now + LEASE_MS, CONCURRENCY,
      );
      if (!claim) return;
      const task = this.process(claim).finally(() => {
        this.running.delete(task);
        this.wake();
      });
      this.running.add(task);
    }
  }

  private async process(claim: StatementReviewClaim): Promise<void> {
    if (claim.policyKey !== this.policy.key) {
      this.warn("[nemos statement-shadow] ignored claim for another provider policy");
      return;
    }
    try {
      const { tenantId, userId, sourceId } = claim;
      const memory = this.storage.get(tenantId, userId, "archival", sourceId);
      if (memory) {
        await observeStatementShadow(this.storage, trustedAccessForMemory(tenantId, userId, memory),
          memory, this.config, this.provider, claim, this.shutdown.signal);
      } else {
        this.storage.settleStatementReview(claim, { processingStatus: "completed",
          invalidatedReason: "statement_source_unavailable" });
      }
      if (this.shutdown.signal.aborted) this.storage.settleStatementReview(claim, null);
    } catch {
      try {
        this.storage.settleStatementReview(claim, this.shutdown.signal.aborted ? null : {
          processingStatus: "failed", errorCode: "worker_error", reasons: ["worker_error"],
        });
      } catch {
        this.warn("[nemos statement-shadow] failed to settle job; lease will expire");
      }
      if (!this.shutdown.signal.aborted) this.warn("[nemos statement-shadow] background analysis failed");
    }
  }
}
