import { parseMemoryTimestamp } from "./memory-time.js";
import { analyzeStatementShadow } from "./statement-shadow.js";
import type { StatementAnalysis, StatementAnalysisDisposition, StatementAnalysisStage, StatementLink, StatementShadowDiagnostics, StatementSource } from "./statement-shadow.js";
import { locateStatementQuote, resolveStatementEvidence, validateStatementEvidence } from "./statement-shadow-evidence.js";
import type { StatementEvidencePairTrace, StatementEvidenceTrace } from "./statement-shadow-evidence.js";
import type { RealWorldObservationAccess, Storage } from "./storage.js";
import type { StatementReviewClaim } from "./storage/types.js";
import type { EventMetadata, LLMProvider, Memory, StatementShadowConfig } from "./types.js";
import { nowIso } from "./utils/id.js";
import { canView, visibilityKey } from "./visibility.js";

export const STATEMENT_SHADOW_VERSION = "0.7.5-alpha.37";

export type StatementProcessingStatus = "pending" | "completed" | "failed";
export type StatementAnalysisError =
  "queue_full" | "worker_error" | "proposal_timeout" | "proposal_error" | "review_timeout" | "review_error";
type ReviewEvidence = StatementShadowDiagnostics["reviewEvidence"];

export interface StatementAnalysisFilter {
  sourceId?: string;
  conversationId?: string;
  /** Defaults to 50, capped at 200. */
  limit?: number;
}

export interface StatementAnalysisAudit extends Omit<StatementAnalysis, "diagnostics" | "stage" | "disposition" | "mayModifyMemory"> {
  sourceId: string;
  conversationId: string;
  eventSeq: number;
  createdAt: string;
  version: string;
  mode: "local" | "llm";
  stage: StatementAnalysisStage;
  disposition: StatementAnalysisDisposition;
  mayModifyMemory: false;
  processingStatus: StatementProcessingStatus;
  errorCode?: StatementAnalysisError;
  evidence?: {
    proposal?: StatementEvidenceLocation;
    verified?: StatementEvidenceLocation;
    review?: ReviewEvidence;
  };
  /** Compact diagnostics; evidence is kept separately as offsets, never copied text. */
  diagnostics?: Pick<StatementShadowDiagnostics, "providerCalls" | "proposalEvidence" | "semantic" | "review" | "evidenceTrace">;
  /** Even independently verified links are diagnostics, not applied changes. */
  status: "proposed" | "invalidated";
}

export interface StatementEvidenceRange {
  start: number;
  end: number;
}

export interface StatementEvidenceLocation {
  current: StatementEvidenceRange;
  target: StatementEvidenceRange;
}

interface StoredLink extends Omit<StatementLink, "currentQuote" | "targetQuote"> {
  currentRange: StatementEvidenceRange;
  targetRange: StatementEvidenceRange;
}

export interface StoredStatementAnalysis extends Omit<StatementAnalysisAudit,
  "status" | "proposal" | "verified" | "stage" | "disposition" | "mayModifyMemory" | "processingStatus" | "evidence"> {
  tenantId: string;
  userId: string;
  spaceId: string;
  visibilityKey: string;
  historyIds: string[];
  groundingPolicy?: number;
  stage?: StatementAnalysisStage;
  disposition?: StatementAnalysisDisposition;
  mayModifyMemory?: false;
  processingStatus?: StatementProcessingStatus;
  reviewEvidence?: ReviewEvidence;
  invalidatedReason?: string;
  proposal: StoredLink | null;
  verified: StoredLink | null;
}

const HISTORY_SCAN_LIMIT = 64;
const MAX_QUOTE_LENGTH = 2000;
const GROUNDING_POLICY = 2;
const diagnosticCode = /^[a-z][a-z0-9_]{0,79}$/;
const VERIFICATION_EVIDENCE_UNAVAILABLE = "statement_verification_evidence_unavailable";
const DISPOSITIONS = new Set<StatementAnalysisDisposition>([
  "supported", "rejected", "ambiguous", "needs_context", "needs_evidence", "review_failed", "none",
]);

function bounded(value: number | undefined, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isFinite(value)
    ? Math.max(min, Math.min(max, Math.trunc(value))) : fallback;
}

function sourceFor(
  storage: Storage, memory: Memory | null, access: RealWorldObservationAccess, conversationId: string,
): StatementSource | null {
  if (!memory || memory.layer !== "archival" || memory.source.conversation_id !== conversationId
    || memory.scope !== access.spaceId || access.viewer.userId !== access.userId
    || memory.sensitive === true || (memory.belief_state !== undefined && memory.belief_state !== "active")
    || memory.invalid_at != null || memory.expired_at != null
    || visibilityKey(memory, access.userId) !== access.visibilityKey
    || !canView(memory.visibility, access.viewer)
    || storage.isStatementSourceRetracted(access.tenantId, access.userId, memory.id)) return null;
  const timestamp = parseMemoryTimestamp(memory.created_at);
  return timestamp === null ? null : {
    id: memory.id, text: memory.content, timestamp, conversationId,
    speakerId: memory.source.speaker_id,
    tenantId: access.tenantId, userId: access.userId, spaceId: access.spaceId,
    visibility: access.visibilityKey,
  };
}

function loadSource(
  storage: Storage, sourceId: string, access: RealWorldObservationAccess, conversationId: string,
): StatementSource | null {
  return sourceFor(storage, storage.get(access.tenantId, access.userId, "archival", sourceId), access, conversationId);
}

function quoteRange(text: string, quote: string): StatementEvidenceRange | null {
  return quote.length <= MAX_QUOTE_LENGTH ? locateStatementQuote(text, quote) : null;
}

function sourceRange(
  text: string, range: StatementEvidenceRange | undefined, requirePassage: boolean,
  original?: StatementEvidenceRange,
): StatementEvidenceRange | null {
  if (!range) return null;
  const { start, end } = range;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end > text.length || start >= end) return null;
  const located = quoteRange(text, text.slice(start, end));
  return located?.start === start && located.end === end && (!requirePassage || validateStatementEvidence(text, located, original))
    ? located : null;
}

function sourceTrace(text: string | undefined, trace: StatementEvidenceTrace | undefined): StatementEvidenceTrace | undefined {
  if (!trace) return undefined;
  const anchor = text === undefined ? null : sourceRange(text, trace.original, false);
  if (text !== undefined && anchor) return resolveStatementEvidence(text, text.slice(anchor.start, anchor.end)).trace;
  // An unresolved candidate can retain a reason, but not source offsets we cannot revalidate.
  if (["quote_missing", "quote_not_found", "quote_ambiguous", "passage_ambiguous",
    "passage_out_of_bounds", "scope_marker_omitted"].includes(trace.reason)) {
    return { completed: false, reason: trace.reason };
  }
  return text === undefined ? { completed: false, reason: "quote_missing" } : undefined;
}

function pairTrace(
  current: string, target: string | undefined, trace: StatementEvidencePairTrace | undefined,
): StatementEvidencePairTrace | undefined {
  if (!trace) return undefined;
  const left = sourceTrace(current, trace.current);
  const right = sourceTrace(target, trace.target);
  return left && right ? { current: left, target: right } : undefined;
}

function storeLink(
  link: StatementLink | null, current: StatementSource, candidates: ReadonlyMap<string, StatementSource>,
): StoredLink | null {
  const target = link && candidates.get(link.targetId);
  if (!link || !target) return null;
  const currentRange = quoteRange(current.text, link.currentQuote);
  const targetRange = quoteRange(target.text, link.targetQuote);
  if (!currentRange || !targetRange) return null;
  return { targetId: link.targetId, statementRelation: link.statementRelation,
    eventRelation: link.eventRelation, currentRange, targetRange };
}

function readLink(
  link: StoredLink | null, current: StatementSource, candidates: ReadonlyMap<string, StatementSource>,
): StatementLink | null {
  const target = link && candidates.get(link.targetId);
  if (!link || !target) return null;
  const { targetId, statementRelation, eventRelation, currentRange, targetRange } = link;
  return { targetId, statementRelation, eventRelation,
    currentQuote: current.text.slice(currentRange.start, currentRange.end),
    targetQuote: target.text.slice(targetRange.start, targetRange.end) };
}

export function statementAnalysisBase(
  access: RealWorldObservationAccess, memory: Memory, event: EventMetadata, mode: "local" | "llm",
): StoredStatementAnalysis | null {
  const conversationId = memory.source.conversation_id;
  if (memory.layer !== "archival" || memory.sensitive || !conversationId?.trim()
    || event.event_id !== memory.id || event.tenant_id !== access.tenantId || event.user_id !== access.userId
    || event.space_id !== access.spaceId || event.generation !== 0) return null;
  return {
    tenantId: access.tenantId, userId: access.userId, sourceId: memory.id, spaceId: access.spaceId,
    visibilityKey: access.visibilityKey, conversationId, eventSeq: event.event_seq, mode,
    version: STATEMENT_SHADOW_VERSION, createdAt: nowIso(), stage: "none", disposition: "none", mayModifyMemory: false,
    processingStatus: "pending", intent: "unknown", reasons: [], candidateIds: [], historyIds: [],
    groundingPolicy: GROUNDING_POLICY, proposal: null, verified: null,
  };
}

function analysisError(reasons: readonly string[]): StatementAnalysisError | undefined {
  if (reasons.includes("provider_timeout") || reasons.includes("proposal_timeout")) return "proposal_timeout";
  if (reasons.includes("provider_error") || reasons.includes("proposal_error")) return "proposal_error";
  if (reasons.includes("review_timeout")) return "review_timeout";
  if (reasons.includes("review_error")) return "review_error";
  return undefined;
}

function analysisStage(
  stage: unknown, proposal: StoredLink | null, verified: StoredLink | null,
): StatementAnalysisStage {
  if (stage === "needs_context" || stage === "disputed") return stage;
  if (verified) return "semantically_supported";
  if (proposal) return stage === "grounded" || stage === "semantically_supported" ? "grounded" : "proposed";
  return "none";
}

function analysisDisposition(
  stored: StatementAnalysisDisposition | undefined, stage: StatementAnalysisStage, verified: StoredLink | null,
  rejected: boolean, processing: StatementProcessingStatus,
): StatementAnalysisDisposition {
  if (processing === "pending") return "none";
  if (verified) return "supported";
  if (rejected || stored === "supported") return "needs_evidence";
  if (stored && DISPOSITIONS.has(stored)) return stored;
  if (processing === "failed") return "review_failed";
  if (stage === "disputed") return "rejected";
  return stage === "needs_context" ? "needs_context" : "none";
}

function validateAuditEvidence(
  proposal: StoredLink | null, link: StoredLink | null, evidence: ReviewEvidence | undefined,
  diagnostics: StoredStatementAnalysis["diagnostics"], current: StatementSource,
  candidates: ReadonlyMap<string, StatementSource>,
) {
  const target = proposal && candidates.get(proposal.targetId);
  const validate = (currentRange: StatementEvidenceRange | undefined, targetRange: StatementEvidenceRange | undefined,
    requirePassage: boolean, trace?: StatementEvidencePairTrace): StatementEvidenceLocation | undefined => {
    if (!target) return undefined;
    const left = sourceRange(current.text, currentRange, requirePassage, trace?.current.original);
    const right = sourceRange(target.text, targetRange, requirePassage, trace?.target.original);
    return left && right ? { current: left, target: right } : undefined;
  };
  const proposed = proposal && validate(proposal.currentRange, proposal.targetRange, false) ? proposal : null;
  const trace = diagnostics?.evidenceTrace;
  const proposalTrace = pairTrace(current.text, target?.text, trace?.proposal);
  const proposalComplete = !!proposed && diagnostics?.proposalEvidence === "complete"
    && !!validate(proposed.currentRange, proposed.targetRange, true, proposalTrace);
  const axesTrace = {
    statement: pairTrace(current.text, target?.text, trace?.review?.statement),
    event: pairTrace(current.text, target?.text, trace?.review?.event),
  };
  const semantic: StatementShadowDiagnostics["semantic"] = { statement: "none", event: "none" };
  const reviewEvidence: ReviewEvidence = {};
  let selected: StatementEvidenceLocation | undefined;
  let rejected = false;
  let rejectedReview = false;
  for (const axis of ["statement", "event"] as const) {
    const key = axis === "statement" ? "statementRelation" : "eventRelation";
    const source = diagnostics?.semantic?.[axis];
    const relation = link?.[key];
    const item = evidence?.[axis];
    if (link && proposed && proposalComplete && link.targetId === proposed.targetId
      && relation !== "unknown" && relation === proposed[key]) {
      if (source === "provider_review") {
        const range = validate(item?.current, item?.target, true, axesTrace[axis]);
        if (range) {
          semantic[axis] = source;
          reviewEvidence[axis] = range;
          selected ??= range;
          continue;
        }
      } else if (source === "local" && axis === "statement") {
        const range = validate(link.currentRange, link.targetRange, !!proposalTrace, proposalTrace);
        if (range) {
          semantic[axis] = source;
          selected = range;
          continue;
        }
      }
    }
    if ((relation && relation !== "unknown") || source === "provider_review" || source === "local") rejected = true;
    if (source === "provider_review") rejectedReview = true;
  }
  const verified: StoredLink | null = selected && link ? { ...link,
    currentRange: selected.current, targetRange: selected.target,
    statementRelation: semantic.statement === "none" ? "unknown" : link.statementRelation,
    eventRelation: semantic.event === "none" ? "unknown" : link.eventRelation,
  } : null;
  const reviewed = Object.keys(reviewEvidence).length ? reviewEvidence : undefined;
  const compact = diagnostics && {
    providerCalls: diagnostics.providerCalls, proposalEvidence: diagnostics.proposalEvidence, semantic, review: diagnostics.review,
    ...(proposalTrace || axesTrace.statement || axesTrace.event ? { evidenceTrace: {
      ...(proposalTrace ? { proposal: proposalTrace } : {}),
      review: {
        ...(axesTrace.statement ? { statement: axesTrace.statement } : {}),
        ...(axesTrace.event ? { event: axesTrace.event } : {}),
      },
    } } : {}),
  };
  if (compact && rejectedReview) compact.review = reviewed ? "partial" : "rejected";
  if (compact && proposal && !proposed) compact.proposalEvidence = "rejected";
  if (compact && proposed && !proposalComplete) compact.proposalEvidence = "grounded";
  return { proposal: proposed, verified, reviewEvidence: reviewed, rejected, proposalComplete,
    diagnostics: compact };
}

function verificationReasons(
  reasons: readonly string[], diagnostics: StoredStatementAnalysis["diagnostics"], rejected: boolean,
): string[] {
  if (!rejected) return [...reasons];
  const kept = reasons.filter((reason) =>
    (reason !== "review_statement_supported" || diagnostics?.semantic.statement === "provider_review")
    && (reason !== "review_event_supported" || diagnostics?.semantic.event === "provider_review"));
  return [...new Set([...kept, VERIFICATION_EVIDENCE_UNAVAILABLE])];
}

async function abortableChat(
  provider: LLMProvider, system: string, user: string, shutdown: AbortSignal, request?: AbortSignal,
): Promise<string> {
  shutdown.throwIfAborted();
  request?.throwIfAborted();
  const controller = new AbortController();
  const relayRequest = () => controller.abort(request?.reason);
  const relayShutdown = () => controller.abort(shutdown.reason);
  request?.addEventListener("abort", relayRequest, { once: true });
  shutdown.addEventListener("abort", relayShutdown, { once: true });
  let rejectOnAbort!: () => void;
  const cancellation = new Promise<never>((_resolve, reject) => {
    rejectOnAbort = () => reject(new Error("Statement request stopped"));
    controller.signal.addEventListener("abort", rejectOnAbort, { once: true });
  });
  try {
    return await Promise.race([cancellation, Promise.resolve().then(() => {
      controller.signal.throwIfAborted();
      return provider.chat(system, user, { signal: controller.signal });
    })]);
  } finally {
    shutdown.removeEventListener("abort", relayShutdown);
    controller.signal.removeEventListener("abort", rejectOnAbort);
    // The proposal/review verifier can still abort its short-lived request signal
    // after discarding a late response. Keep that one-way relay alive until then.
  }
}

export async function observeStatementShadow(
  storage: Storage, access: RealWorldObservationAccess, memory: Memory,
  config: StatementShadowConfig, provider: LLMProvider, claim?: StatementReviewClaim, shutdown?: AbortSignal,
): Promise<void> {
  const { mode } = config;
  const conversationId = memory.source.conversation_id;
  if ((mode !== "local" && mode !== "llm") || memory.layer !== "archival" || !conversationId?.trim()) return;
  const { tenantId, userId, spaceId } = access;
  const sourceId = memory.id;
  const currentSource = loadSource(storage, sourceId, access, conversationId);
  if (!claim && storage.hasStatementAnalysis(tenantId, userId, sourceId, STATEMENT_SHADOW_VERSION)) return;
  const event = storage.getEventMetadata(sourceId);
  const base = event && statementAnalysisBase(access, memory, event, mode);
  if (!currentSource || !event || !base) {
    if (claim && !shutdown?.aborted) storage.settleStatementReview(claim, {
      processingStatus: "completed", invalidatedReason: "statement_source_unavailable",
    });
    return;
  }

  const current: StatementSource = { ...currentSource, sequence: event.event_seq };
  const history = storage.listPriorStatementSources(
    tenantId, userId, spaceId, conversationId, event.event_seq, HISTORY_SCAN_LIMIT,
  ).flatMap<StatementSource>(({ memory: prior, eventSeq }) => {
    const source = sourceFor(storage, prior, access, conversationId);
    return source ? [{ ...source, sequence: eventSeq }] : [];
  });
  const stillReadable = (id: string) => loadSource(storage, id, access, conversationId) !== null;
  const sourcesStillReadable = () => stillReadable(sourceId) && history.every(({ id }) => stillReadable(id));
  const guardedProvider: LLMProvider | undefined = mode === "llm" ? {
    name: provider.name,
    modelId: provider.modelId,
    chat: async (system, user, options) => {
      if (shutdown?.aborted || options?.signal?.aborted || !storage.transaction(sourcesStillReadable)) {
        throw new Error("Statement sources are no longer available");
      }
      if (shutdown) {
        return abortableChat(provider, system, user, shutdown, options?.signal);
      }
      return provider.chat(system, user, options);
    },
  } : undefined;
  const result = await analyzeStatementShadow(current, history, {
    provider: guardedProvider,
    maxCandidates: bounded(config.maxCandidates, 6, 0, 12),
    timeoutMs: bounded(config.timeoutMs, 1500, 1, 5000),
    reviewTimeoutMs: bounded(config.reviewTimeoutMs, 15000, 1, 30000),
    allowSensitive: false,
  });
  if (shutdown?.aborted) return;
  const eligible = new Set(history.map((source) => source.id));
  const candidateIds = [...new Set(result.candidateIds)].filter((id) => eligible.has(id));
  const { providerCalls, proposalEvidence, semantic, review, evidenceTrace } = result.diagnostics;
  // Recheck the whole supplied history after the async model call: its contents may
  // have influenced the result even when a particular source did not make the shortlist.
  storage.transaction(() => {
    if (!sourcesStillReadable()) {
      if (claim) storage.settleStatementReview(claim, { processingStatus: "completed",
        invalidatedReason: "statement_history_unavailable" });
      return;
    }
    const ids = new Set(candidateIds);
    const candidates = new Map(history.filter(({ id }) => ids.has(id)).map((source) => [source.id, source]));
    const { proposal, verified, reviewEvidence, diagnostics, rejected, proposalComplete } = validateAuditEvidence(
      storeLink(result.proposal, current, candidates), storeLink(result.verified, current, candidates),
      result.diagnostics.reviewEvidence, { providerCalls, proposalEvidence, semantic, review, evidenceTrace }, current, candidates,
    );
    const errorCode = analysisError(result.reasons);
    const reasons = verificationReasons(result.reasons.filter((reason) => diagnosticCode.test(reason))
      .slice(0, rejected ? 15 : 16), diagnostics, rejected);
    const stage = analysisStage(proposalComplete || result.stage === "disputed" || result.stage === "needs_context"
      ? result.stage : undefined, proposal, verified);
    const processingStatus = errorCode ? "failed" : "completed";
    const record: StoredStatementAnalysis = {
      ...base,
      intent: diagnosticCode.test(result.intent) ? result.intent : "unknown",
      reasons,
      diagnostics,
      ...(reviewEvidence ? { reviewEvidence } : {}),
      ...(errorCode ? { errorCode } : {}),
      candidateIds,
      historyIds: history.map(({ id }) => id),
      proposal, verified, stage, processingStatus,
      disposition: analysisDisposition(result.disposition, stage, verified, rejected, processingStatus),
    };
    if (claim) {
      const { createdAt: _createdAt, ...outcome } = record;
      storage.settleStatementReview(claim, outcome);
    } else storage.insertStatementAnalysis(record);
  });
}

export function listStatementAnalyses(
  storage: Storage, access: RealWorldObservationAccess, filter: StatementAnalysisFilter,
): StatementAnalysisAudit[] {
  if (access.viewer.userId !== access.userId) return [];
  return storage.transaction(() => storage.listStatementAnalysisRecords(
    access, filter, bounded(filter.limit, 50, 1, 200),
  ).flatMap((row): StatementAnalysisAudit[] => {
    const { sourceId, conversationId, eventSeq, version, createdAt, mode } = row;
    const current = loadSource(storage, sourceId, access, conversationId);
    if (!current) return [];
    const candidates = new Map<string, StatementSource>();
    const base = { sourceId, conversationId, eventSeq, version, createdAt, mode, mayModifyMemory: false as const,
      processingStatus: row.processingStatus ?? "completed" as const };
    const invalidated = (reason: string, processingStatus = base.processingStatus): StatementAnalysisAudit[] => [{
      ...base, processingStatus, status: "invalidated", stage: "none", disposition: "none", intent: "unknown", candidateIds: [],
      proposal: null, verified: null, reasons: [reason],
    }];
    if (row.groundingPolicy !== GROUNDING_POLICY) return invalidated("statement_grounding_policy_changed");
    if (row.invalidatedReason) return invalidated(row.invalidatedReason);
    if (version !== STATEMENT_SHADOW_VERSION && base.processingStatus === "pending") {
      return invalidated("statement_analysis_version_retired", "failed");
    }
    const candidateIds = new Set(row.candidateIds);
    for (const id of row.historyIds) {
      const source = loadSource(storage, id, access, conversationId);
      if (!source) return invalidated("statement_history_unavailable");
      if (candidateIds.has(id)) candidates.set(id, source);
    }
    const { proposal, verified, reviewEvidence, diagnostics, rejected, proposalComplete } = validateAuditEvidence(
      row.proposal, row.verified, row.reviewEvidence, row.diagnostics, current, candidates,
    );
    const evidence = {
      ...(proposal ? { proposal: { current: proposal.currentRange, target: proposal.targetRange } } : {}),
      ...(verified ? { verified: { current: verified.currentRange, target: verified.targetRange } } : {}),
      ...(reviewEvidence ? { review: reviewEvidence } : {}),
    };
    const reasons = verificationReasons(row.reasons, diagnostics, rejected);
    const stage = analysisStage(proposalComplete || row.stage === "disputed" || row.stage === "needs_context"
      ? row.stage : undefined, proposal, verified);
    return [{ ...base, status: "proposed", stage,
      disposition: analysisDisposition(row.disposition, stage, verified, rejected, base.processingStatus),
      intent: row.intent, candidateIds: row.candidateIds, reasons,
      ...(row.errorCode ? { errorCode: row.errorCode } : {}),
      ...(Object.keys(evidence).length ? { evidence } : {}),
      ...(diagnostics ? { diagnostics } : {}),
      proposal: readLink(proposal, current, candidates), verified: readLink(verified, current, candidates) }];
  }));
}
