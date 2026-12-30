// nemos.ts — Nemos class（顶层入口，管 storage + llm + embedding + worker）
//
// 公开类，调用方 `new Nemos(config)` 拿到实例。

import { makeEmbeddingProvider } from "./embedding.js";
import type { EmbeddingProvider } from "./types.js";
import { makeProvider } from "./llm.js";
import { makeStorage, type Storage } from "./storage.js";
import { NemosWorker } from "./queue.js";
import { LifecycleOrchestrator } from "./lifecycle.js";
import { RecallTraceStore } from "./recall.js";
import { EmbeddingIntegrityManager } from "./integrity.js";
import { validateStatementProviderPolicyId } from "./statement-review-worker.js";
import type {
  EmbeddingIntegrityRepairOptions,
  EmbeddingIntegrityRepairResult,
  EmbeddingIntegrityReport,
  IngestStatusInfo,
  LifecycleStatusInfo,
  LLMProvider,
  LogLevel,
  NemosConfig,
} from "./types.js";
import { UserMemory } from "./user-memory.js";
import { RealWorldEventShadowObserver } from "./real-world-events.js";
import type { RealWorldEventShadowAudit } from "./real-world-event-alpha29.js";

const DEFAULT_SCOPE = "global";
const DEFAULT_TENANT = "default";

/**
 * nemos SDK 主入口。
 *
 * 使用示例：
 * ```ts
 * const mem = new Nemos({
 *   storage: { type: 'sqlite', path: './nemos.db' },
 *   llm: { provider: 'anthropic', apiKey: process.env.ANTHROPIC_API_KEY! },
 * });
 * const userMem = mem.forUser('alice');
 * await userMem.ingest('我喜欢早上 6 点写作');
 * const ctx = await userMem.getRelevantContext('写作偏好');
 * ```
 */
export class Nemos {
  private readonly storage: Storage;
  private readonly llm: LLMProvider;
  private readonly embedding: EmbeddingProvider | null;
  private readonly config: Required<
    Pick<NemosConfig, "defaultScope" | "tenantId">
  > & NemosConfig;
  private readonly log: (level: LogLevel, msg: string, meta?: Record<string, unknown>) => void;
  /** v0.3：后台 worker。任何模式下都构造（队列状态查询需要）。 */
  private readonly worker: NemosWorker;
  private readonly lifecycle: LifecycleOrchestrator;
  private readonly realWorldEvents: RealWorldEventShadowObserver;
  private readonly integrity: EmbeddingIntegrityManager;
  private readonly startupIntegrityRecovery: Promise<EmbeddingIntegrityRepairResult | null> | null;
  private closing?: Promise<void>;
  private readonly recallTraces = new RecallTraceStore();

  constructor(config: NemosConfig) {
    if (config.storage.type === "remote") {
      throw new Error(
        "[nemos] storage.type='remote' 暂未实现（v0.1 仅嵌入式）。请用 'sqlite' 或 'memory'。",
      );
    }

    // v0.3 互斥校验：features.doubleCheck 与 features.perspectives 不可同时显式启用
    const f = config.features;
    if (f && f.doubleCheck === true && Array.isArray(f.perspectives) && f.perspectives.length > 0) {
      throw new Error(
        "[nemos] features.doubleCheck 与 features.perspectives 互斥。" +
          "doubleCheck=true 走 v0.2 双 pass 路径；perspectives 非空走 v0.3 多视角。" +
          "请只显式启用一个；或两个都不传以使用默认（doubleCheck=true）。",
      );
    }
    if (
      f?.extractionConcurrency !== undefined
      && (!Number.isInteger(f.extractionConcurrency)
        || f.extractionConcurrency < 1
        || f.extractionConcurrency > 32)
    ) {
      throw new Error("[nemos] features.extractionConcurrency must be an integer between 1 and 32");
    }
    if (
      f?.realWorldEvents?.mode !== undefined
      && !["off", "shadow", "read"].includes(f.realWorldEvents.mode)
    ) {
      throw new Error("[nemos] features.realWorldEvents.mode must be 'off', 'shadow', or 'read'");
    }
    if (f?.realWorldEvents?.semanticStatements
      && !["off", "local", "llm"].includes(f.realWorldEvents.semanticStatements.mode)) {
      throw new Error("[nemos] features.realWorldEvents.semanticStatements.mode must be 'off', 'local', or 'llm'");
    }
    validateStatementProviderPolicyId(f?.realWorldEvents?.semanticStatements?.providerPolicyId);

    this.storage = makeStorage(config.storage);
    this.llm = makeProvider(config.llm);
    this.embedding = makeEmbeddingProvider(config.embedding);
    this.config = {
      ...config,
      defaultScope: config.defaultScope || DEFAULT_SCOPE,
      tenantId: config.tenantId || DEFAULT_TENANT,
    };
    this.log =
      config.logger ||
      ((level, msg, meta) => {
        if (level === "error" || level === "warn") {
          // 仅在 error/warn 时输出到 stderr，info/debug 默认静默
          const line = meta ? `${msg} ${JSON.stringify(meta)}` : msg;
          process.stderr.write(`[nemos ${level}] ${line}\n`);
        }
      });

    this.realWorldEvents = new RealWorldEventShadowObserver(this.storage, this.config, this.llm, this.log);
    this.lifecycle = new LifecycleOrchestrator(
      this.storage,
      this.llm,
      this.embedding,
      this.log,
      {
        autoLinking: this.config.features?.autoLinking !== false,
        crossScopeLink: this.config.features?.crossScopeLink !== false,
      },
      this.realWorldEvents,
    );
    this.integrity = new EmbeddingIntegrityManager(
      this.storage,
      this.embedding,
      this.log,
      this.config,
    );
    // 构造 worker（共享 storage/llm/embedding）
    // 注意：构造立即跑 resetStaleAnalyzing 触碰 ingest_queue 表
    this.worker = new NemosWorker(
      {
        storage: this.storage,
        llm: this.llm,
        embedding: this.embedding,
        log: this.log,
        lifecycle: this.lifecycle,

      },
      this.config,
    );
    this.worker.start();
    const shouldRecoverIntegrity = this.embedding !== null
      && this.config.features?.integrity?.autoRepair !== false
      && this.config.features?.integrity?.maxAutoRepairAttempts !== 0;
    this.startupIntegrityRecovery = shouldRecoverIntegrity
      ? this.integrity.startupRecovery(this.config.tenantId).catch((error) => {
          this.log("warn", "[nemos integrity] startup recovery failed", {
            err: error instanceof Error ? error.message : String(error),
          });
          return null;
        })
      : null;
  }

  /** v0.3：手动跑一次 worker tick（serverless 友好）。 */
  runWorkerTick(): Promise<void> {
    return this.worker.runTick();
  }

  /** v0.3：停止 worker（进程退出前调用）。 */
  stopWorker(): void {
    this.worker.stop();
  }

  /** v0.3：等待某 background ingest 完成。 */
  waitForIngest(id: string, timeoutMs?: number): Promise<IngestStatusInfo> {
    return this.worker.waitFor(id, timeoutMs);
  }

  /** v0.3：power-user 接口，暴露 worker。 */
  workerHandle(): NemosWorker {
    return this.worker;
  }

  /** Isolated alpha29 diagnostics and reversible operations; never participates in recall. */
  realWorldEventShadow(): RealWorldEventShadowAudit {
    return this.realWorldEvents.auditSurface();
  }

  /**
   * 为某个用户取一个 namespace 隔离的 UserMemory。
   * 不同 userId 之间数据完全隔离。
   */
  forUser(userId: string): UserMemory {
    if (!userId || typeof userId !== "string") {
      throw new Error("[nemos] forUser(userId) 需要非空字符串");
    }
    return new UserMemory(
      this.storage,
      this.llm,
      this.embedding,
      this.config.tenantId,
      userId,
      this.config,
      this.log,
      this.worker,
      this.lifecycle,
      this.recallTraces,
      this.integrity,
    );
  }

  /** Read-only archival embedding health for the configured tenant. */
  checkEmbeddingIntegrity(options?: EmbeddingIntegrityRepairOptions): EmbeddingIntegrityReport {
    return this.integrity.check(this.config.tenantId, undefined, options);
  }

  /** Explicit bounded archival embedding repair for the configured tenant. */
  repairEmbeddingIntegrity(options?: EmbeddingIntegrityRepairOptions): Promise<EmbeddingIntegrityRepairResult> {
    return this.integrity.repair(this.config.tenantId, undefined, options);
  }

  /** 查询一个原始事件当前经过了哪些生命周期阶段。 */
  getLifecycleStatus(eventId: string): LifecycleStatusInfo | null {
    const status = this.lifecycle.status(eventId);
    if (!status) return null;
    const integrityState = this.integrity.stateForEvent(
      status.event.tenant_id, status.event.user_id, eventId,
    );
    if (!integrityState) return status;
    return {
      ...status,
      integrity_state: integrityState,
      completed: status.completed && integrityState !== "degraded",
      failed: status.failed || integrityState === "degraded",
    };
  }
  /**
   * Power-user 接口：暴露底层组件给高级用户做组合。
   * 大部分调用方不需要它。
   */
  raw(): { storage: Storage; llm: LLMProvider; embedding: EmbeddingProvider | null } {
    return { storage: this.storage, llm: this.llm, embedding: this.embedding };
  }

  /**
   * 关闭底层资源（SQLite 连接等）。Node 进程退出时建议调用（await）。
   * 有在途异步工作（游离 reflect / 定时 tick）时先 drain 再关连接——
   * 否则恢复执行的 reflect 会命中已关闭的连接（"The database connection is not open"）；
   * 无在途工作时同步关闭，未 await 的旧调用方行为不变。
   */
  close(): Promise<void> {
    if (this.closing) return this.closing;
    this.worker.stop();
    const statementDrain = this.realWorldEvents.stopStatementReviews();
    if (!this.startupIntegrityRecovery && !this.worker.hasInFlight() && !statementDrain) {
      this.storage.close();
      return this.closing = Promise.resolve();
    }
    return this.closing = Promise.all([this.startupIntegrityRecovery, statementDrain])
      .then(() => this.worker.hasInFlight() ? this.worker.drain() : undefined)
      .then(() => this.storage.close());
  }
}
