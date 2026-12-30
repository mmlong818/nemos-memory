import { parseMemoryTimestamp } from "./memory-time.js";
import { analyzeStatementShadow } from "./statement-shadow.js";
import type { StatementAnalysis, StatementLink, StatementShadowDiagnostics, StatementSource } from "./statement-shadow.js";
import type { RealWorldObservationAccess, Storage } from "./storage.js";
import type { LLMProvider, Memory, StatementShadowConfig } from "./types.js";
import { nowIso } from "./utils/id.js";
import { canView, visibilityKey } from "./visibility.js";

export const STATEMENT_SHADOW_VERSION = "0.7.5-alpha.35";

export interface StatementAnalysisFilter {
  sourceId?: string;
  conversationId?: string;
  /** Defaults to 50, capped at 200. */
  limit?: number;
}

export interface StatementAnalysisAudit extends Omit<StatementAnalysis, "diagnostics"> {
  sourceId: string;
  conversationId: string;
  eventSeq: number;
  createdAt: string;
  version: string;
  mode: "local" | "llm";
  /** Review evidence is not duplicated in the audit store. */
  diagnostics?: Pick<StatementShadowDiagnostics, "providerCalls" | "proposalEvidence" | "semantic" | "review">;
  /** Even independently verified links are diagnostics, not applied changes. */
  status: "proposed" | "invalidated";
}

interface QuoteRange {
  start: number;
  end: number;
}

interface StoredLink extends Omit<StatementLink, "currentQuote" | "targetQuote"> {
  currentRange: QuoteRange;
  targetRange: QuoteRange;
}

export interface StoredStatementAnalysis extends Omit<StatementAnalysisAudit, "status" | "proposal" | "verified"> {
  tenantId: string;
  userId: string;
  spaceId: string;
  visibilityKey: string;
  historyIds: string[];
  groundingPolicy?: number;
  proposal: StoredLink | null;
  verified: StoredLink | null;
}

const HISTORY_SCAN_LIMIT = 64;
const MAX_QUOTE_LENGTH = 512;
const GROUNDING_POLICY = 2;
const diagnosticCode = /^[a-z][a-z0-9_]{0,79}$/;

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

function quoteRange(text: string, quote: string): QuoteRange | null {
  if (!quote || quote.length > MAX_QUOTE_LENGTH) return null;
  const start = text.indexOf(quote);
  return start < 0 ? null : { start, end: start + quote.length };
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

export async function observeStatementShadow(
  storage: Storage, access: RealWorldObservationAccess, memory: Memory,
  config: StatementShadowConfig, provider: LLMProvider,
): Promise<void> {
  const { mode } = config;
  const conversationId = memory.source.conversation_id;
  if ((mode !== "local" && mode !== "llm") || memory.layer !== "archival" || !conversationId?.trim()) return;
  const { tenantId, userId, spaceId, visibilityKey: partition } = access;
  const sourceId = memory.id;
  const currentSource = loadSource(storage, sourceId, access, conversationId);
  if (!currentSource || storage.hasStatementAnalysis(tenantId, userId, sourceId, STATEMENT_SHADOW_VERSION)) return;
  const event = storage.getEventMetadata(sourceId);
  if (!event || event.tenant_id !== tenantId || event.user_id !== userId
    || event.space_id !== spaceId || event.generation !== 0) return;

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
      if (options?.signal?.aborted || !storage.transaction(sourcesStillReadable)) {
        throw new Error("Statement sources are no longer available");
      }
      return provider.chat(system, user, options);
    },
  } : undefined;
  const result = await analyzeStatementShadow(current, history, {
    provider: guardedProvider,
    maxCandidates: bounded(config.maxCandidates, 6, 0, 12),
    timeoutMs: bounded(config.timeoutMs, 1500, 1, 5000),
    allowSensitive: false,
  });
  const eligible = new Set(history.map((source) => source.id));
  const candidateIds = [...new Set(result.candidateIds)].filter((id) => eligible.has(id));
  const { providerCalls, proposalEvidence, semantic, review } = result.diagnostics;
  // Recheck the whole supplied history after the async model call: its contents may
  // have influenced the result even when a particular source did not make the shortlist.
  storage.transaction(() => {
    if (!sourcesStillReadable()) return;
    const ids = new Set(candidateIds);
    const candidates = new Map(history.filter(({ id }) => ids.has(id)).map((source) => [source.id, source]));
    storage.insertStatementAnalysis({
      tenantId, userId, sourceId, spaceId, visibilityKey: partition, conversationId,
      eventSeq: event.event_seq, mode, version: STATEMENT_SHADOW_VERSION, createdAt: nowIso(),
      intent: diagnosticCode.test(result.intent) ? result.intent : "unknown",
      reasons: result.reasons.filter((reason) => diagnosticCode.test(reason)).slice(0, 16),
      diagnostics: { providerCalls, proposalEvidence, semantic, review },
      candidateIds,
      historyIds: history.map(({ id }) => id),
      groundingPolicy: GROUNDING_POLICY,
      proposal: storeLink(result.proposal, current, candidates),
      verified: storeLink(result.verified, current, candidates),
    });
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
    const base = { sourceId, conversationId, eventSeq, version, createdAt, mode };
    if (row.groundingPolicy !== GROUNDING_POLICY) {
      return [{ ...base, status: "invalidated", intent: "unknown", candidateIds: [],
        proposal: null, verified: null, reasons: ["statement_grounding_policy_changed"] }];
    }
    const candidateIds = new Set(row.candidateIds);
    for (const id of row.historyIds) {
      const source = loadSource(storage, id, access, conversationId);
      if (!source) {
        return [{ ...base, status: "invalidated", intent: "unknown", candidateIds: [],
          proposal: null, verified: null, reasons: ["statement_history_unavailable"] }];
      }
      if (candidateIds.has(id)) candidates.set(id, source);
    }
    return [{ ...base, status: "proposed", intent: row.intent, candidateIds: row.candidateIds, reasons: row.reasons,
      ...(row.diagnostics ? { diagnostics: row.diagnostics } : {}),
      proposal: readLink(row.proposal, current, candidates), verified: readLink(row.verified, current, candidates) }];
  }));
}
