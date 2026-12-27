import { randomUUID } from "node:crypto";
import { getPredicate, inferPersonalBestActivity, makeClaimKey } from "./claims.js";
import { memorySearchTokens } from "./memory-text.js";
import { canonicalMemoryTimestamp, parseMemoryTimestamp } from "./memory-time.js";
import type { Storage } from "./storage.js";
import { RECALL_ALGORITHM_VERSION } from "./types.js";
import { hasDurableSalience } from "./salience.js";
import { canView } from "./visibility.js";
import type {
  EmbeddingProvider,
  Layer,
  Memory,
  MemoryPacket,
  QueryPlan,
  RecallChannel,
  RecallChannelTrace,
  RecallFactState,
  RecallEventCount,
  RecallEventGroup,
  RecallIntent,
  RecallItem,
  RecallOptions,
  RecallRejection,
  RecallTemporalAnswer,
  RecallTemporalPoint,
  RecallTemporalRelation,
  RecallTimeRange,
  RecallTrace,
} from "./types.js";

const RRF_K = 60;
const DEFAULT_MIN_SCORE = 1 / (RRF_K + 50);
const CHANNEL_WEIGHTS: Record<RecallChannel, number> = {
  claim: 1.6,
  evidence: 1.4,
  corroboration: 0.9,
  fts: 1,
  embedding: 1,
  entity: 1.25,
  time: 1.2,
  related: 0.75,
  recent: 0.4,
  domain: 0.5,
};

interface ChannelResult {
  channel: RecallChannel;
  memories: Memory[];
  elapsedMs: number;
  error?: string;
}

interface RecallServiceOptions {
  storage: Storage;
  embedding: EmbeddingProvider | null;
  tenantId: string;
  userId: string;
  defaultScope: string;
  rerank?: (query: string, memories: Memory[], options: RecallOptions) => Promise<Memory[]>;
}

export class RecallTraceStore {
  private readonly traces = new Map<string, RecallTrace>();

  constructor(private readonly maxEntries = 100) {}

  put(trace: RecallTrace): void {
    this.traces.set(trace.id, trace);
    while (this.traces.size > this.maxEntries) {
      const first = this.traces.keys().next().value as string | undefined;
      if (!first) break;
      this.traces.delete(first);
    }
  }

  get(traceId: string): RecallTrace | null {
    return this.traces.get(traceId) ?? null;
  }
}

export function planRecallQuery(
  query: string,
  options: RecallOptions = {},
  defaultScope = "global",
): QueryPlan {
  const normalized = query.trim();
  const intent = inferIntent(normalized);
  const scopes = options.scopes !== undefined
    ? unique(options.scopes)
    : options.scope
      ? [options.scope]
      : [defaultScope];  const subjectIds = unique(options.subjectIds ?? inferSubjects(normalized));
  const predicates = unique(
    (options.predicates ?? inferPredicates(normalized))
      .map((value) => getPredicate(value)?.id ?? value.trim())
      .filter(Boolean),
  );
  const claimKeys = unique([
    ...(options.claimKeys ?? []),
    ...subjectIds.flatMap((subjectId) => predicates.flatMap((predicate) => {
      const context = inferClaimContext(normalized, predicate);
      return context === null ? [] : [makeClaimKey(subjectId, predicate, context)];
    })),
  ]);
  const timeRange = normalizeTimeRange(options.timeRange ?? inferTimeRange(normalized, options.now));
  const includeHistorical = options.includeHistorical === true
    || options.includeInvalidated === true
    || intent === "historical_fact"
    || isPastTimeRange(timeRange, options.now);
  const requestedFactState = inferRequestedFactState(normalized);
  const temporalRelation = inferTemporalRelation(normalized);
  const eventCountRequested = isEventCountQuery(normalized);
  return {
    algorithm_version: RECALL_ALGORITHM_VERSION,
    query: normalized,
    intent,
    layers: options.layers ?? layersForIntent(intent, normalized),
    scopes,
    subject_ids: subjectIds,
    predicates,
    claim_keys: claimKeys,
    entity_terms: unique([...(options.entities ?? []), ...inferEntityTerms(normalized)]).slice(0, 8),
    time_range: timeRange,
    include_sensitive: options.includeSensitive === true || options.sensitiveOnly === true || isExplicitSensitiveQuery(normalized),
    include_historical: includeHistorical,
    include_related: options.includeRelated !== false,
    include_evidence: options.includeEvidence !== false,
    include_recent:
      intent === "episode" && /最近|刚才|今天|昨天|上周|上个月|发生|recent|latest|happened/i.test(normalized),
    max_candidates_per_channel: clamp(options.maxCandidatesPerChannel ?? 50, 1, 50),
    max_results: clamp(options.maxResults ?? options.topK ?? 12, 1, 50),
    max_tokens: clamp(options.maxTokens ?? 1800, 128, 8192),
    ...(requestedFactState ? { requested_fact_state: requestedFactState } : {}),
    ...(temporalRelation ? { temporal_relation: temporalRelation } : {}),
    ...(eventCountRequested ? { event_count_requested: true } : {}),
  };
}

export class RecallService {
  constructor(
    private readonly options: RecallServiceOptions,
    private readonly traces: RecallTraceStore,
  ) {}

  async recall(query: string, recallOptions: RecallOptions = {}): Promise<MemoryPacket> {
    const started = performance.now();
    const plan = planRecallQuery(query, recallOptions, this.options.defaultScope);
    if (!plan.query) return this.emptyPacket(plan, started, "empty_query");

    const filter = {
      includeSensitive: plan.include_sensitive,
      sensitiveOnly: recallOptions.sensitiveOnly === true,
      includeCold: recallOptions.includeCold === true,
      includeInvalidated: plan.include_historical,
      viewer: recallOptions.viewer,
    };
    const scope = plan.scopes.length === 0 ? undefined : plan.scopes.length === 1 ? plan.scopes[0] : plan.scopes;
    const claimChannel = await this.runChannel("claim", () => this.claimCandidates(plan, recallOptions));
    if (contradictsQueriedRole(plan, claimChannel.memories)) {
      return this.emptyPacket(plan, started, "no_reliable_memory");
    }
    const channelTasks: Array<Promise<ChannelResult>> = [
      Promise.resolve(claimChannel),
      this.runChannel("fts", () =>
        this.options.storage.searchFts(
          this.options.tenantId,
          this.options.userId,
          lexicalSearchQuery(plan.query),
          plan.layers,
          scope,
          plan.max_candidates_per_channel,
          filter,
        )),
    ];
    const hasExactClaim = plan.claim_keys.length > 0 && !plan.include_historical && !plan.time_range
      && !isCompositionalQuery(plan.query)
      && claimChannel.memories.some((memory) => admissionFailure(memory, plan, recallOptions) === null);
    let queryVector: Promise<Float32Array> | null = null;
    if (this.options.embedding && !hasExactClaim) {
      queryVector = this.options.embedding.embed(plan.query);
      channelTasks.push(this.runChannel("embedding", async () => {
        const vector = await queryVector!;
        return this.options.storage.searchEmbedding(
          this.options.tenantId,
          this.options.userId,
          vector,
          plan.layers,
          scope,
          plan.max_candidates_per_channel,
          filter,
        ).map((item) => item.memory);
      }));
    }
    if (plan.entity_terms.length > 0) {
      channelTasks.push(this.runChannel("entity", () => this.entityCandidates(plan)));
    }
    if (plan.time_range) {
      channelTasks.push(this.runChannel("time", () =>
        this.options.storage.searchByTime(
          this.options.tenantId,
          this.options.userId,
          plan.time_range!,
          plan.layers,
          scope,
          plan.max_candidates_per_channel,
          filter,
        )));
    }
    if (plan.include_recent) {
      channelTasks.push(this.runChannel("recent", () => this.recentCandidates(plan)));
    }

    const channels = await Promise.all(channelTasks);
    const rejected: RecallRejection[] = [];
    const accepted = channels.map((channel) => ({
      ...channel,
      memories: channel.memories.filter((memory) => {
        if (
          channel.channel === "fts"
          && !hasSufficientCjkLexicalMatch(memory, plan.query, plan.predicates.length > 0)
        ) {
          rejected.push({ memory_id: memory.id, reason: "lexical_mismatch" });
          return false;
        }
        const reason = admissionFailure(memory, plan, recallOptions);
        if (reason) rejected.push({ memory_id: memory.id, reason });
        return reason === null;
      }),
    }));
    const seedMemories = uniqueMemories(accepted.flatMap((channel) => channel.memories)).slice(0, 40);
    if (plan.include_related && seedMemories.length > 0) {
      const related = await this.runChannel("related", () => this.relatedCandidates(seedMemories, plan, recallOptions));
      related.memories = related.memories.filter((memory) => {
        const reason = admissionFailure(memory, plan, recallOptions);
        if (reason) rejected.push({ memory_id: memory.id, reason });
        return reason === null;
      });
      accepted.push(related);
    }

    let items = fuseChannels(accepted, plan);
    const minScore = recallOptions.minScore ?? DEFAULT_MIN_SCORE;
    const candidateMultiplier = isCompositionalQuery(plan.query) ? 8 : 4;
    items = items
      .filter((item) => item.score >= minScore)
      .slice(0, Math.min(200, plan.max_results * candidateMultiplier));
    items = collapseCurrentClaims(items, plan, recallOptions, rejected);
    if (this.options.rerank && items.length > 0) {
      const rerankStarted = performance.now();
      const beforeIds = items.map((item) => item.memory.id);
      const reranked = await this.options.rerank(plan.query, items.map((item) => item.memory), recallOptions);
      const rerankChanged = reranked.length !== beforeIds.length ||
        reranked.some((memory, index) => memory.id !== beforeIds[index]);
      if (rerankChanged) {
        items = applyRerank(items, reranked, plan, recallOptions, rejected);
        accepted.push({
          channel: "domain",
          memories: reranked,
          elapsedMs: performance.now() - rerankStarted,
        });
      }
    }

    if (plan.include_related && items.length > 0 && isCompositionalQuery(plan.query)) {
      const corroboration = await this.runChannel("corroboration", () =>
        this.corroboratingCandidates(items, plan, recallOptions, rejected));
      accepted.push(corroboration);
      items = mergeCorroboratingCandidates(items, corroboration.memories, plan);
    }

    if (plan.include_evidence && (isCompositionalQuery(plan.query) || !hasTargetClaim(items, plan))) {
      const evidence = await this.runChannel("evidence", () =>
        this.evidenceCandidates(plan, recallOptions, queryVector ?? undefined));
      evidence.memories = rankEvidenceCandidates(
        evidence.memories,
        this.referencedEvidenceCandidates(items),
      ).slice(0, plan.max_candidates_per_channel);
      evidence.memories = evidence.memories.filter((memory) => {
        const reason = evidenceAdmissionFailure(memory, plan, recallOptions);
        if (reason) rejected.push({ memory_id: memory.id, reason });
        return reason === null;
      });
      accepted.push(evidence);
      items = mergeEvidenceFallback(items, evidence.memories, plan);
    }

    items = filterPersonalCompositionalNoise(items, plan, rejected);
    items = enforceSingleEventRelationIntegrity(items, plan, rejected);
    items = this.prioritizeExplicitUpdates(items, plan);
    items = this.interpretRecallItems(items, plan);
    items = placeCorroborationAfterProtected(items, plan);
    items = projectOversizedItems(items, plan);
    items = applyPacketBudget(items, plan, rejected);
    items = this.attachSupplementalEvidence(
      items,
      plan,
      recallOptions,
      Math.max(0, plan.max_tokens - estimateTokens(items)),
    );
    items = prioritizeDirectEvidenceOverBackground(items);
    const temporalAnswer = buildTemporalAnswer(items, plan);
    const eventCount = buildEventCount(items, plan, rejected, accepted);

    const trace = this.makeTrace(plan, accepted, rejected, items, started);
    this.traces.put(trace);
    return {
      trace_id: trace.id,
      query_plan: plan,
      items,
      estimated_tokens: estimateTokens(items),
      reliable: items.length > 0,
      ...(items.length === 0 ? { refusal_reason: "no_reliable_memory" as const } : {}),
      ...(temporalAnswer ? { temporal_answer: temporalAnswer } : {}),
      ...(eventCount ? { event_count: eventCount } : {}),
    };
  }

  explain(traceId: string): RecallTrace {
    const trace = this.traces.get(traceId);
    if (!trace || trace.tenant_id !== this.options.tenantId || trace.user_id !== this.options.userId) {
      throw new Error(`[nemos] recall trace not found: ${traceId}`);
    }
    return trace;
  }

  private claimCandidates(plan: QueryPlan, options: RecallOptions): Memory[] {
    const memories: Memory[] = [];
    const scopes = plan.scopes.length > 0
      ? plan.scopes
      : Object.keys(this.options.storage.stats(this.options.tenantId, this.options.userId).by_scope);
    for (const scope of scopes) {
      for (const rawKey of plan.claim_keys) {
        const claimKey = this.options.storage.resolveCanonicalClaimKey(rawKey, {
          tenantId: this.options.tenantId,
          userId: this.options.userId,
        });
        for (const entry of this.options.storage.listClaimEntries(
          this.options.tenantId,
          this.options.userId,
          scope,
          claimKey,
        )) {
          if (!plan.include_historical && entry.status !== "active") continue;
          const memory = this.options.storage.get(this.options.tenantId, this.options.userId, entry.layer, entry.memory_id);
          // 在截断候选前过滤，避免别的角色占满本次查询的名额。
          if (memory && (!options.viewer || canView(memory.visibility, options.viewer))) memories.push(memory);
        }
      }
    }
    return uniqueMemories(memories).slice(0, plan.max_candidates_per_channel);
  }
  private entityCandidates(plan: QueryPlan): Memory[] {
    const memories: Memory[] = [];
    const scope = plan.scopes.length === 1 ? plan.scopes[0] : undefined;
    for (const entity of plan.entity_terms) {
      memories.push(...this.options.storage.findByEntity(
        this.options.tenantId,
        this.options.userId,
        entity,
        { scope, topK: plan.max_candidates_per_channel },
      ));
    }
    return uniqueMemories(memories).slice(0, plan.max_candidates_per_channel);
  }

  private recentCandidates(plan: QueryPlan): Memory[] {
    const memories: Memory[] = [];
    for (const layer of plan.layers) {
      if (plan.scopes.length === 0) {
        memories.push(...this.options.storage.list(
          this.options.tenantId,
          this.options.userId,
          layer,
          { limit: plan.max_candidates_per_channel },
        ));
        continue;
      }
      for (const scope of plan.scopes) {
        memories.push(...this.options.storage.list(
          this.options.tenantId,
          this.options.userId,
          layer,
          { scope, limit: plan.max_candidates_per_channel },
        ));
      }
    }
    return uniqueMemories(memories)
      .sort((left, right) => right.created_at.localeCompare(left.created_at))
      .slice(0, plan.max_candidates_per_channel);
  }
  private async evidenceCandidates(plan: QueryPlan, options: RecallOptions, queryVector?: Promise<Float32Array>): Promise<Memory[]> {
    const scope = plan.scopes.length === 0 ? undefined : plan.scopes.length === 1 ? plan.scopes[0] : plan.scopes;
    const filter = {
      includeSensitive: plan.include_sensitive,
      sensitiveOnly: options.sensitiveOnly === true,
      includeCold: true,
      includeInvalidated: true,
      viewer: options.viewer,
    };
    const compositional = isCompositionalQuery(plan.query);
    const limit = Math.min(compositional ? 20 : 8, plan.max_candidates_per_channel);
    const candidateLimit = Math.min(compositional ? 50 : 20, plan.max_candidates_per_channel);
    let semantic: Memory[] = [];
    if (this.options.embedding) {
      try {
        const vector = await (queryVector ?? this.options.embedding.embed(plan.query));
        semantic = this.options.storage.searchEmbedding(
          this.options.tenantId,
          this.options.userId,
          vector,
          ["archival"],
          scope,
          candidateLimit,
          filter,
        ).map((item) => item.memory);
      } catch {
        semantic = [];
      }
    }
    const lexical = this.options.storage.searchFts(
      this.options.tenantId,
      this.options.userId,
      evidenceLexicalQuery(plan.query),
      ["archival"],
      scope,
      candidateLimit,
      filter,
    );
    const candidates = rankEvidenceCandidates(semantic, lexical);
    if (plan.intent === "current_fact") {
      const eligible = candidates.filter(isCurrentEvidenceEligible);
      if (plan.claim_keys.length === 0 || compositional) return eligible.slice(0, limit);
      return eligible
        .sort((left, right) => {
          const rightSequence = this.options.storage.getEventMetadata(right.id)?.event_seq ?? 0;
          const leftSequence = this.options.storage.getEventMetadata(left.id)?.event_seq ?? 0;
          return rightSequence - leftSequence || effectiveTime(right).localeCompare(effectiveTime(left));
        })
        .slice(0, 1);
    }
    return candidates.slice(0, limit);
  }

  private referencedEvidenceCandidates(items: RecallItem[]): Memory[] {
    const scores = new Map<string, number>();
    for (const item of items) {
      const sourceIds = unique([
        ...(item.memory.archival_ref ? [item.memory.archival_ref] : []),
        ...(item.memory.source_event_ids ?? []),
      ]);
      for (const sourceId of sourceIds) {
        scores.set(sourceId, (scores.get(sourceId) ?? 0) + item.score);
      }
    }
    return [...scores.entries()]
      .map(([sourceId, score]) => ({
        memory: this.options.storage.findById(this.options.tenantId, this.options.userId, sourceId),
        score,
      }))
      .filter((entry): entry is { memory: Memory; score: number } =>
        entry.memory !== null
          && entry.memory.layer === "archival"
          && entry.memory.source.authoritative)
      .sort((left, right) =>
        right.score - left.score
          || effectiveTime(right.memory).localeCompare(effectiveTime(left.memory)))
      .map((entry) => entry.memory);
  }

  private relatedCandidates(
    seeds: Memory[],
    plan: QueryPlan,
    options: RecallOptions,
  ): Memory[] {
    const memories: Memory[] = [];
    const seen = new Set(seeds.map((memory) => memory.id));
    let frontier = seeds;
    const maxHops = options.spreadingActivation ? 2 : 1;
    for (let hop = 0; hop < maxHops; hop++) {
      const next: Memory[] = [];
      for (const seed of frontier) {
        let perSeed = 0;
        for (const relatedId of seed.related ?? []) {
          if (seen.has(relatedId)) continue;
          seen.add(relatedId);
          const memory = this.options.storage.findById(this.options.tenantId, this.options.userId, relatedId);
          if (!memory) continue;
          memories.push(memory);
          next.push(memory);
          perSeed++;
          if (memories.length >= plan.max_candidates_per_channel) return memories;
          if (perSeed >= 5) break;
        }
      }
      if (next.length === 0) break;
      frontier = next;
    }
    return memories;
  }
  private corroboratingCandidates(
    items: RecallItem[],
    plan: QueryPlan,
    options: RecallOptions,
    rejected: RecallRejection[],
  ): Memory[] {
    if (isSingleEventRelationQuery(plan.query)) return [];
    const heads = items
      .slice(0, Math.min(5, items.length))
      .map((item, index) => ({ item, index, entities: strongSpecificEntities(item.memory.entities) }))
      .filter(({ item, index, entities }) =>
        entities.length >= 2 && isHighConfidenceSupportSeed(item, index, plan));
    if (heads.length === 0) return [];

    const existingIds = new Set(items.map((item) => item.memory.id));
    const scope = plan.scopes.length === 1 ? plan.scopes[0] : undefined;
    const lookupLimit = Math.min(12, plan.max_candidates_per_channel);
    const ranked = new Map<string, {
      memory: Memory;
      entityMatches: number;
      contextScore: number;
      seedRank: number;
    }>();

    for (const { item: seed, index: seedRank, entities } of heads) {
      const matches = new Map<string, { memory: Memory; entities: Set<string> }>();
      for (const entity of entities.slice(0, 4)) {
        for (const memory of this.options.storage.findByEntity(
          this.options.tenantId,
          this.options.userId,
          entity.raw,
          { scope, topK: lookupLimit, excludeId: seed.memory.id },
        )) {
          if (existingIds.has(memory.id)) continue;
          const entry = matches.get(memory.id) ?? { memory, entities: new Set<string>() };
          entry.entities.add(entity.normalized);
          matches.set(memory.id, entry);
        }
      }

      for (const { memory, entities: sharedEntities } of matches.values()) {
        if (sharedEntities.size < 2) continue;
        const reason = admissionFailure(memory, plan, options);
        if (reason) {
          rejected.push({ memory_id: memory.id, reason });
          continue;
        }
        if (!hasIndependentSourceEvent(seed.memory, memory)) continue;
        if (comparableEvidenceText(seed.memory.content) === comparableEvidenceText(memory.content)) continue;
        if (!hasCompatibleNegation(seed.memory.content, memory.content, plan.query)) continue;
        if (prefersUserEvidence(plan.query)
          && !memory.source.authoritative
          && !memoryRepresentsUser(memory)) continue;
        if (["low", "conflict"].includes(memory.source.confidence ?? "")) continue;
        const contextScore = corroborationContextScore(seed.memory, memory, plan, sharedEntities);
        if (contextScore < 2) continue;
        const current = ranked.get(memory.id);
        const candidate = {
          memory,
          entityMatches: sharedEntities.size,
          contextScore,
          seedRank,
        };
        if (!current
          || candidate.entityMatches > current.entityMatches
          || (candidate.entityMatches === current.entityMatches && candidate.contextScore > current.contextScore)
          || (candidate.entityMatches === current.entityMatches
            && candidate.contextScore === current.contextScore
            && candidate.seedRank < current.seedRank)) {
          ranked.set(memory.id, candidate);
        }
      }
    }

    const limit = Math.min(4, Math.max(1, Math.floor(plan.max_results / 3)));
    return [...ranked.values()]
      .sort((left, right) =>
        right.entityMatches - left.entityMatches
          || right.contextScore - left.contextScore
          || left.seedRank - right.seedRank
          || effectiveTime(right.memory).localeCompare(effectiveTime(left.memory)))
      .slice(0, limit)
      .map((entry) => entry.memory);
  }
  private prioritizeExplicitUpdates(items: RecallItem[], plan: QueryPlan): RecallItem[] {
    if (plan.include_historical || (plan.intent !== "current_fact" && !/还要|还会|是否还|仍然|依然|anymore|still\b/i.test(plan.query))) return items;
    const sourceTime = (memory: Memory): string => {
      const sourceIds = memory.archival_ref
        ? [memory.archival_ref]
        : unique((memory.source_event_ids ?? []).filter((id) => id !== memory.id));
      const sourceTimes = sourceIds
        .map((id) => this.options.storage.findById(this.options.tenantId, this.options.userId, id))
        .filter((source): source is Memory => source !== null)
        .map((source) => source.event_at ?? source.created_at)
        .sort((left, right) => right.localeCompare(left));
      return sourceTimes[0] ?? memory.event_at ?? memory.created_at;
    };
    return items
      .map((item, index) => ({ item, index, sourceTime: sourceTime(item.memory) }))
      .sort((left, right) => right.sourceTime.localeCompare(left.sourceTime) || left.index - right.index)
      .map((entry) => entry.item);
  }

  private interpretRecallItems(items: RecallItem[], plan: QueryPlan): RecallItem[] {
    if (!plan.requested_fact_state && !plan.temporal_relation && !plan.event_count_requested) return items;
    const interpreted = items.map((item) => {
      const temporal = this.resolveTemporalPoint(item.memory);
      return {
        ...item,
        interpretation: {
          ...classifyEvidenceState(item.memory.content),
          ...(temporal ? { temporal } : {}),
        },
      };
    });
    if (!plan.temporal_relation) return interpreted;

    const dated = interpreted.filter((item) => item.interpretation.temporal);
    const undated = interpreted.filter((item) => !item.interpretation.temporal);
    const groups = new Map<string, typeof dated>();
    for (const item of dated) {
      const groupId = temporalGroupId(item.memory);
      const group = groups.get(groupId) ?? [];
      group.push(item);
      groups.set(groupId, group);
    }
    const orderedGroups = [...groups.values()].sort((left, right) =>
      Date.parse(left[0]!.interpretation.temporal!.event_at)
        - Date.parse(right[0]!.interpretation.temporal!.event_at));
    if (plan.temporal_relation === "latest") orderedGroups.reverse();
    for (const group of orderedGroups) {
      group.sort((left, right) => temporalAnchorPriority(right) - temporalAnchorPriority(left));
    }
    const anchors = orderedGroups.map((group) => group[0]!);
    const anchorIds = new Set(anchors.map((item) => item.memory.id));
    const ordered = [...anchors, ...orderedGroups.flat().filter((item) => !anchorIds.has(item.memory.id))];
    const lastGroupIndex = orderedGroups.length - 1;
    const orderedItems = ordered.map((item) => {
      const groupIndex = orderedGroups.findIndex((group) => group.some((entry) => entry.memory.id === item.memory.id));
      return {
        ...item,
        interpretation: {
          ...item.interpretation,
          temporal_position: plan.temporal_relation === "earliest" && groupIndex === 0
            ? "earliest" as const
            : plan.temporal_relation === "latest" && groupIndex === 0
              ? "latest" as const
              : plan.temporal_relation === "span" && groupIndex === 0
                ? "earliest" as const
                : plan.temporal_relation === "span" && groupIndex === lastGroupIndex
                  ? "latest" as const
                  : groupIndex + 1,
        },
      };
    });
    return [...orderedItems, ...undated];
  }

  private resolveTemporalPoint(memory: Memory): RecallTemporalPoint | undefined {
    const direct = preciseEventPoint(memory.event_at, "memory_event_at");
    const sourceIds = unique([
      ...(memory.archival_ref ? [memory.archival_ref] : []),
      ...(memory.source_event_ids ?? []).filter((id) => id !== memory.id),
    ]);
    const sourcePoints = sourceIds
      .map((id) => this.options.storage.findById(this.options.tenantId, this.options.userId, id))
      .filter((source): source is Memory => source !== null)
      .map((source) => preciseEventPoint(source.event_at, "source_event_at"))
      .filter((point): point is RecallTemporalPoint => point !== undefined);
    const points = [...(direct ? [direct] : []), ...sourcePoints];
    const instants = unique(points.map((point) => point.event_at));
    if (instants.length !== 1) return undefined;
    return direct ?? sourcePoints[0];
  }

  private attachSupplementalEvidence(
    items: RecallItem[],
    plan: QueryPlan,
    options: RecallOptions,
    availableTokens: number,
  ): RecallItem[] {
    let remainingTokens = availableTokens;
    return items.map((item) => {
      const readerText = recallItemContent(item);
      if (!hasIncompleteReference(readerText)) return item;
      const sourceIds = unique([
        ...(item.memory.archival_ref ? [item.memory.archival_ref] : []),
        ...(item.memory.source_event_ids ?? []).filter((id) => id !== item.memory.id),
      ]);
      for (const sourceId of sourceIds) {
        const source = this.options.storage.findById(this.options.tenantId, this.options.userId, sourceId);
        if (!source || source.layer !== "archival" || !source.source.authoritative) continue;
        if (options.viewer && !canView(source.visibility, options.viewer)) continue;
        if (evidenceAdmissionFailure(source, plan, options)) continue;
        const excerpt = buildEvidenceExcerpt(source.content, plan.query, 600);
        if (hasIncompleteReference(excerpt)) continue;
        const supplemented: RecallItem = {
          ...item,
          supplemental_evidence: [
            ...(item.supplemental_evidence ?? []),
            { source_memory_id: source.id, excerpt, relation: "same_source_context" as const },
          ],
        };
        const addedTokens = recallItemTokens(supplemented) - recallItemTokens(item);
        if (addedTokens > remainingTokens) continue;
        remainingTokens -= addedTokens;
        return supplemented;
      }
      return item;
    });
  }
  private async runChannel(
    channel: RecallChannel,
    operation: () => Memory[] | Promise<Memory[]>,
  ): Promise<ChannelResult> {
    const started = performance.now();
    try {
      const memories = await operation();
      return { channel, memories, elapsedMs: performance.now() - started };
    } catch (error) {
      return {
        channel,
        memories: [],
        elapsedMs: performance.now() - started,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  private emptyPacket(
    plan: QueryPlan,
    started: number,
    reason: "empty_query" | "no_reliable_memory",
  ): MemoryPacket {
    const trace = this.makeTrace(plan, [], [], [], started);
    this.traces.put(trace);
    return {
      trace_id: trace.id,
      query_plan: plan,
      items: [],
      estimated_tokens: 0,
      reliable: false,
      refusal_reason: reason,
    };
  }

  private makeTrace(
    plan: QueryPlan,
    channels: ChannelResult[],
    rejected: RecallRejection[],
    items: RecallItem[],
    started: number,
  ): RecallTrace {
    return {
      id: `recall:${randomUUID()}`,
      tenant_id: this.options.tenantId,
      user_id: this.options.userId,
      query: plan.query,
      plan,
      channels: channels.map((channel): RecallChannelTrace => ({
        channel: channel.channel,
        candidate_count: channel.memories.length,
        elapsed_ms: round(channel.elapsedMs),
        ...(channel.error ? { error: channel.error } : {}),
      })),
      rejected: uniqueRejections(rejected),
      selected_memory_ids: items.map((item) => item.memory.id),
      elapsed_ms: round(performance.now() - started),
      created_at: new Date().toISOString(),
    };
  }
}

function inferIntent(query: string): RecallIntent {
  if (/以前|过去|曾经|当时|历史|去年|上个月|之前|formerly|previously|history/i.test(query)) return "historical_fact";
  if (/怎么|如何|步骤|流程|办法|方法|how\s+to/i.test(query)) return "procedure";
  if (isTemporalCompositionQuery(query)) return "episode";
  if (/发生|做了什么|会议|讨论|刚才|昨天|今天|上周|上个月|when|what happened/i.test(query)) return "episode";
  if (/现在|目前|当前|如今|现居|是什么|多少|哪里|哪儿|叫什么|current|currently|now|what is/i.test(query)) return "current_fact";
  return "general";
}

function inferRequestedFactState(query: string): RecallFactState | undefined {
  if (/\b(?:cancel(?:led|ed|ation)?|called off|no longer going)\b|取消|作废|不去了|不再进行/i.test(query)) {
    return "cancelled";
  }
  if (/\b(?:recommend(?:ed|ation)?|suggest(?:ed|ion)?)\b|推荐|建议/i.test(query)) return "recommendation";
  if (/\b(?:intend(?:ed|ing)?|want(?:ed)? to|hope(?:d)? to|consider(?:ed|ing)?)\b|意向|想要|考虑/i.test(query)) {
    return "intention";
  }
  if (/\b(?:plans?|planned|planning|scheduled|upcoming|going to)\b|计划|安排|打算/i.test(query)) return "plan";
  if (/\b(?:did i|have i|completed|finished|done|actually|attended|visited|bought|went)\b|已经|已完成|完成了|做了|去了|参加了|买了|实际/i.test(query)) {
    return "completed";
  }
  if (/\b(?:did not|didn't|never|not done)\b|没有|没做|未完成|否定/i.test(query)) return "negated";
  if (/\b(?:unknown|unclear|uncertain)\b|未知|不确定/i.test(query)) return "unknown";
  return undefined;
}

function inferTemporalRelation(query: string): RecallTemporalRelation | undefined {
  if (/\b(?:how long|between|from .{0,80} to|span|duration|days? passed|weeks? passed)\b|相隔|间隔|跨度|多久|经过.{0,12}(?:天|周|月|年)/i.test(query)) {
    return "span";
  }
  if (/\b(?:most recently|latest|last one|newest)\b|最近一次|最晚|最后一次/i.test(query)) return "latest";
  if (/\b(?:earliest|first one|which .{0,80} first|what .{0,80} first)\b|最早|哪个.{0,20}先|哪次.{0,20}先/i.test(query)) {
    return "earliest";
  }
  if (/\b(?:chronological|in order|sequence|order of)\b|先后|顺序|早到晚|时间线/i.test(query)) return "ordered";
  return undefined;
}

function isEventCountQuery(query: string): boolean {
  if (/\b(?:how often|frequency|rate|per (?:day|week|month|year)|times? (?:a|per) (?:day|week|month|year))\b|频率|每(?:天|周|月|年).{0,20}(?:几次|多少次|次)/iu.test(query)) {
    return false;
  }
  if (/\b(?:how much|how many (?:days|weeks|months|years|hours|minutes|seconds)|duration|distance|total (?:distance|money|cost|amount)|average)\b|(?:多少|几)(?:天|周|月|年|小时|分钟|秒|公里|千米|米|钱|元)|总(?:金额|费用|里程|距离)|平均/iu.test(query)) {
    return false;
  }
  const explicitOccurrenceCount = /\bhow many times\b.{0,100}\b(?:did|have|has|was|were|do|does)\b|\b(?:did|have|has)\b.{0,100}\bhow many times\b/iu.test(query)
    || /(?:参加|出席|参观|拜访|去了|进行|完成|举办|发生).{0,24}(?:多少次|几次)|(?:多少次|几次).{0,24}(?:参加|出席|参观|拜访|去了|进行|完成|举办|发生)/u.test(query);
  const englishEventNounCount = /\b(?:how many|number of|total (?:number|count) of)\b(?:\s+[a-z0-9'_-]+){0,6}\s+(?:events?|visits?|trips?|appointments?|sessions?|workshops?|meetings?|activities|occurrences?)\b/iu.test(query);
  const chineseEventNounCount = /(?:多少|几个|几场|总共|合计).{0,16}(?:活动|事件|行程|旅行|预约|会议|场次|工作坊|拜访)/u.test(query);
  return explicitOccurrenceCount || englishEventNounCount || chineseEventNounCount;
}

function contradictsQueriedRole(plan: QueryPlan, claimMemories: Memory[]): boolean {
  if (plan.include_historical || !plan.predicates.includes("employment.role")) return false;
  const expectedRole = plan.query.match(/\b(?:role|job)\s+as\s+([A-Za-z][A-Za-z ]{2,60}?)(?=[?.!,]|$)/i)?.[1];
  if (!expectedRole) return false;
  const normalizedExpected = comparableEvidenceText(expectedRole);
  const currentRoles = claimMemories
    .filter((memory) => memory.predicate === "employment.role")
    .map((memory) => comparableEvidenceText(
      typeof memory.object_json === "string" ? memory.object_json : JSON.stringify(memory.object_json ?? ""),
    ))
    .filter(Boolean);
  return currentRoles.length > 0 && !currentRoles.includes(normalizedExpected);
}
function layersForIntent(intent: RecallIntent, query = ""): Layer[] {
  if (intent === "current_fact") {
    return isCompositionalQuery(query)
      ? ["personal_semantic", "episodic", "semantic"]
      : ["personal_semantic", "semantic"];
  }
  if (intent === "historical_fact") return ["episodic", "personal_semantic", "semantic"];
  if (intent === "episode") return ["episodic", "semantic", "personal_semantic"];
  if (intent === "procedure") return ["procedural", "semantic"];
  return ["episodic", "semantic", "personal_semantic", "procedural"];
}

function inferSubjects(query: string): string[] {
  const explicit = [...query.matchAll(/subject:([\w:.-]+)/gi)].map((match) => match[1]!).filter(Boolean);
  if (/我|我的|本人|自己|\bi\b|\bme\b|\bmy\b|\bmine\b|\bwe\b|\bus\b|\bour\b/i.test(query)) explicit.push("user:self");
  return unique(explicit);
}

function inferPredicates(query: string): string[] {
  const values: string[] = [];
  if (/名字|姓名|叫什么|name/i.test(query)) values.push("identity.name");
  if (/称呼|怎么叫|address me/i.test(query)) values.push("identity.preferred_address");
  const workplaceIntent = /办公|办公室|工作地点|where.{0,80}work|office location|workplace/i.test(query);
  const residenceIntent = /住|居住|现居|城市|哪里|哪儿|\bresiden(?:ce|tial)\b|\bwhere\s+(?:do|does|are)\s+(?:i|you|we|the user)\s+(?:(?:currently|now)\s+)?liv(?:e|ing)\b|\b(?:i|you|we|the user)\s+(?:am\s+|are\s+)?liv(?:e|es|ed|ing)\s+(?:in|at)\b|\b(?:i|we|the user)\s+(?:moved|relocated)\s+to\b/i.test(query);
  if (!workplaceIntent && residenceIntent) values.push("residence.current");
  if (workplaceIntent) values.push("workplace.location");
  if (/公司|单位|就职|工作在哪|employ|company/i.test(query)) values.push("employment.organization");
  if (/职位|岗位|职业|role|job title/i.test(query)) values.push("employment.role");
  const healthIntent = /健康|过敏|health|allerg/i.test(query);
  if (healthIntent) values.push("constraint.health");
  if (/颜色|最喜欢什么色|favou?rite colou?r/i.test(query)) values.push("preference.color");
  if (/喜欢吃|忌口|食物|food/i.test(query) && !healthIntent) values.push("preference.food");
  if (/饮食|diet|vegetarian|vegan|pescatarian/i.test(query)) values.push("preference.diet");
  if (/感情|婚姻|relationship status|marital status/i.test(query)) values.push("relationship.status");
  if (/健身房|gym|fitness/i.test(query)) values.push("membership.gym");
  if (/手机|phone brand|brand of phone/i.test(query)) values.push("device.phone_brand");
  if (/相机|主力机|camera/i.test(query)) values.push("device.camera.primary");
  if (/护照.{0,80}(?:到期|过期|有效期)|passport.{0,80}(?:expir|valid)/i.test(query)) values.push("document.passport_expiry");
  if (/紧急联系人|emergency contact/i.test(query)) values.push("contact.emergency");
  if (/通勤|commute|go to work/i.test(query)) values.push("commute.mode");
  if (/汽车|车辆|开什么车|current car|driving/i.test(query)) values.push("possession.vehicle");
  if (/沟通|回复风格|communication style/i.test(query)) values.push("preference.communication_style");
  if (/个人最好|个人最佳|personal best|personal record/i.test(query)) values.push("achievement.personal_best");
  return values;
}

function inferClaimContext(query: string, predicate: string): Record<string, string> | null {
  if (predicate !== "achievement.personal_best") return {};
  const activity = inferPersonalBestActivity(query);
  return activity ? { activity } : null;
}
function inferEntityTerms(query: string): string[] {
  const terms: string[] = [];
  for (const match of query.matchAll(/["“](.{2,40}?)["”]/g)) terms.push(match[1]!.trim());
  for (const match of query.matchAll(/(?:^|\s)@([\p{L}\p{N}_.-]{2,40})/gu)) terms.push(match[1]!);
  for (const match of query.matchAll(/[A-Za-z][A-Za-z0-9_.-]{1,39}/g)) {
    if (!/^(what|when|where|which|about|current|history|recent|latest|how|the|and)$/i.test(match[0])) {
      terms.push(match[0]);
    }
  }
  for (const match of query.matchAll(/[\p{Script=Han}A-Za-z0-9_-]{2,16}(?:项目|公司|团队|产品|酒店|餐厅|会议)/gu)) {
    terms.push(match[0].replace(/^(关于|查询|回忆|看看|我们|那个)/, ""));
  }
  return unique(terms.filter((term) => term.length >= 2));
}

function inferTimeRange(query: string, nowValue?: string): RecallTimeRange | undefined {
  const nowTimestamp = parseMemoryTimestamp(nowValue ?? new Date());
  if (nowTimestamp === null) return undefined;
  const now = new Date(nowTimestamp);
  const offsetMinutes = explicitUtcOffsetMinutes(nowValue);
  const exactDate = query.match(/(20\d{2})[-年/.](\d{1,2})[-月/.](\d{1,2})日?/);
  if (exactDate) {
    const from = new Date(Date.UTC(Number(exactDate[1]), Number(exactDate[2]) - 1, Number(exactDate[3])));
    return dayRange(from);
  }
  const exactMonth = query.match(/(20\d{2})[-年/.](\d{1,2})月?/);
  if (exactMonth) {
    const year = Number(exactMonth[1]);
    const month = Number(exactMonth[2]) - 1;
    return { from: new Date(Date.UTC(year, month, 1)).toISOString(), to: new Date(Date.UTC(year, month + 1, 1) - 1).toISOString() };
  }
  const namedMonth = query.match(/\b(January|February|March|April|May|June|July|August|September|October|November|December)\s+(20\d{2})\b/i);
  if (namedMonth) {
    const names = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
    const year = Number(namedMonth[2]);
    const month = names.indexOf(namedMonth[1]!.toLowerCase());
    return { from: new Date(Date.UTC(year, month, 1)).toISOString(), to: new Date(Date.UTC(year, month + 1, 1) - 1).toISOString() };
  }
  const namedMonthPattern = /\b(January|February|March|April|May|June|July|August|September|October|November|December)\b/gi;
  const namedMonths = unique([...query.matchAll(namedMonthPattern)].map((match) => match[1]!.toLowerCase()));
  if (namedMonths.length === 1) {
    const names = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
    const month = names.indexOf(namedMonths[0]!);
    const year = month > now.getUTCMonth() ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
    return { from: new Date(Date.UTC(year, month, 1)).toISOString(), to: new Date(Date.UTC(year, month + 1, 1) - 1).toISOString() };
  }
  const exactYear = query.match(/\b(20\d{2})(?:年)?\b/);
  if (exactYear) {
    const year = Number(exactYear[1]);
    return { from: new Date(Date.UTC(year, 0, 1)).toISOString(), to: new Date(Date.UTC(year + 1, 0, 1) - 1).toISOString() };
  }
  if (/最近\s*24\s*小时|past\s*24\s*hours/i.test(query)) {
    return { from: new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString(), to: now.toISOString() };
  }
  const relativeOffset = query.match(/\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(days?|weeks?)\s+ago\b/i);
  if (relativeOffset) {
    const quantity = parseRelativeQuantity(relativeOffset[1]!);
    const days = quantity * (/^week/i.test(relativeOffset[2]!) ? 7 : 1);
    const toleranceDays = /^week/i.test(relativeOffset[2]!) ? 3 : 0;
    const target = new Date(now.getTime() - days * 86400000);
    const from = dayRange(new Date(target.getTime() - toleranceDays * 86400000), offsetMinutes).from;
    const to = dayRange(new Date(target.getTime() + toleranceDays * 86400000), offsetMinutes).to;
    return { from, to };
  }
  if (/\blast Friday\b/i.test(query)) {
    const daysSinceFriday = ((now.getUTCDay() - 5 + 7) % 7) || 7;
    return dayRange(new Date(now.getTime() - daysSinceFriday * 86400000), offsetMinutes);
  }
  if (/\b(?:last|past) weekend\b/i.test(query)) {
    const daysSinceSunday = ((now.getUTCDay() + 7) % 7) || 7;
    const sunday = new Date(now.getTime() - daysSinceSunday * 86400000);
    return {
      from: dayRange(new Date(sunday.getTime() - 86400000), offsetMinutes).from,
      to: dayRange(sunday, offsetMinutes).to,
    };
  }
  if (/今天|today/i.test(query)) return dayRange(now, offsetMinutes);
  if (/昨天|yesterday/i.test(query)) return dayRange(new Date(now.getTime() - 24 * 60 * 60 * 1000), offsetMinutes);
  if (/上个月|last month/i.test(query)) {
    const year = now.getUTCMonth() === 0 ? now.getUTCFullYear() - 1 : now.getUTCFullYear();
    const month = now.getUTCMonth() === 0 ? 11 : now.getUTCMonth() - 1;
    return { from: new Date(Date.UTC(year, month, 1)).toISOString(), to: new Date(Date.UTC(year, month + 1, 1) - 1).toISOString() };
  }
  if (/去年|last year/i.test(query)) {
    const year = now.getUTCFullYear() - 1;
    return { from: new Date(Date.UTC(year, 0, 1)).toISOString(), to: new Date(Date.UTC(year + 1, 0, 1) - 1).toISOString() };
  }
  if (/上周|last week/i.test(query)) {
    const weekday = now.getUTCDay() || 7;
    const thisMonday = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - weekday + 1));
    return { from: new Date(thisMonday.getTime() - 7 * 86400000).toISOString(), to: new Date(thisMonday.getTime() - 1).toISOString() };
  }
  return undefined;
}

function parseRelativeQuantity(value: string): number {
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  return ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"]
    .indexOf(value.toLowerCase()) + 1;
}
function dayRange(value: Date, offsetMinutes = 0): RecallTimeRange {
  const shifted = new Date(value.getTime() + offsetMinutes * 60_000);
  const localMidnight = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  const from = new Date(localMidnight - offsetMinutes * 60_000);
  return { from: from.toISOString(), to: new Date(from.getTime() + 86400000 - 1).toISOString() };
}

function explicitUtcOffsetMinutes(value?: string): number {
  if (!value || /z$/i.test(value.trim())) return 0;
  const match = value.trim().match(/([+-])(\d{2}):?(\d{2})$/);
  if (!match) return 0;
  const minutes = Number(match[2]) * 60 + Number(match[3]);
  return match[1] === "-" ? -minutes : minutes;
}

function normalizeTimeRange(range?: RecallTimeRange): RecallTimeRange | undefined {
  if (!range?.from && !range?.to) return undefined;
  const normalize = (value: string | undefined, end: boolean): string | undefined => {
    if (!value) return undefined;
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return `${value}T${end ? "23:59:59.999" : "00:00:00.000"}Z`;
    return canonicalMemoryTimestamp(value) ?? undefined;
  };
  const from = normalize(range.from, false);
  const to = normalize(range.to, true);
  return from || to ? { from, to } : undefined;
}

function isPastTimeRange(range: RecallTimeRange | undefined, nowValue?: string): boolean {
  if (!range) return false;
  const boundary = parseMemoryTimestamp(range.to ?? range.from);
  const now = parseMemoryTimestamp(nowValue ?? new Date());
  return boundary !== null && now !== null && boundary < now;
}
function isExplicitSensitiveQuery(query: string): boolean {
  const asksAboutSelf = /我|本人|自己|\bmy\b|\bme\b/i.test(query);
  const namesSensitiveTopic = /过敏|看牙|牙医|口腔|医院|就诊|病历|疾病|诊断|用药|药物|健康|医疗|怀孕|心理|medical|health|allerg|dent|hospital|diagnos|medication/i.test(query);
  return asksAboutSelf && namesSensitiveTopic;
}
function admissionFailure(memory: Memory, plan: QueryPlan, options: RecallOptions): string | null {
  if (!plan.layers.includes(memory.layer)) return "layer_not_requested";
  if (plan.scopes.length > 0 && !plan.scopes.includes(memory.scope)) return "scope_not_visible";
  if (options.viewer && !canView(memory.visibility, options.viewer)) return "visibility_not_allowed";
  if (options.sensitiveOnly && !memory.sensitive) return "not_sensitive";
  if (!plan.include_sensitive && memory.sensitive) return "sensitive_not_allowed";
  if (!options.includeCold && memory.cold) return "cold";
  if (
    plan.intent !== "current_fact" &&
    !plan.time_range &&
    !memory.claim_key &&
    !isLongTermMemoryEligible(memory, options.now) &&
    !isSupportedPersonalEvidence(memory, plan) &&
    !isExplicitlyQueriedEvidence(memory, plan)
  ) {
    return "low_long_term_salience";
  }
  if (
    plan.intent === "current_fact" &&
    memory.utterance_mode &&
    memory.utterance_mode !== "literal"
  ) {
    return "utterance_" + memory.utterance_mode;
  }
if (plan.intent === "current_fact" && memory.subject_resolution === "ambiguous") {
    return "subject_ambiguous";
  }
  const state = memory.belief_state ?? "active";
  if (["disputed", "stale", "hidden"].includes(state)) return `belief_${state}`;
  if (!plan.include_historical && state !== "active") return `belief_${state}`;
  if (options.authoritativeOnly && !memory.source.authoritative) return "not_authoritative";
  if (options.confidenceMin) {
    const confidence = memory.source.confidence;
    if (options.confidenceMin === "high" && confidence && confidence !== "high") return "confidence_below_high";
    if (options.confidenceMin === "medium" && confidence && !["high", "medium"].includes(confidence)) return "confidence_below_medium";
  }
  const timestamp = memory.event_at ?? memory.valid_at ?? memory.created_at;
  const timestampMs = parseMemoryTimestamp(timestamp);
  const fromMs = parseMemoryTimestamp(plan.time_range?.from);
  const toMs = parseMemoryTimestamp(plan.time_range?.to);
  const softRelativeMatch = canUseRelativeTemporalEvidence(memory, plan);
  if (timestampMs !== null && fromMs !== null && timestampMs < fromMs && !softRelativeMatch) return "before_time_range";
  if (timestampMs !== null && toMs !== null && timestampMs > toMs && !softRelativeMatch) return "after_time_range";
  const validAtMs = parseMemoryTimestamp(memory.valid_at);
  const nowMs = parseMemoryTimestamp(options.now ?? new Date());
  if (plan.intent === "current_fact" && validAtMs !== null && nowMs !== null && validAtMs > nowMs) {
    return "not_yet_valid";
  }
  if (/external|web|url/i.test(memory.source.origin) && containsPersistenceInstruction(memory.content)) {
    return "external_persistence_instruction";
  }
  return null;
}

function evidenceAdmissionFailure(memory: Memory, plan: QueryPlan, options: RecallOptions): string | null {
  if (memory.layer !== "archival" || !memory.source.authoritative) return "not_direct_evidence";
  if (!hasSufficientCjkLexicalMatch(memory, plan.query, plan.predicates.length > 0)) {
    return "lexical_mismatch";
  }
  if (plan.scopes.length > 0 && !plan.scopes.includes(memory.scope)) return "scope_not_visible";
  if (options.viewer && !canView(memory.visibility, options.viewer)) return "visibility_not_allowed";
  if (options.sensitiveOnly && !memory.sensitive) return "not_sensitive";
  if (!plan.include_sensitive && memory.sensitive) return "sensitive_not_allowed";
  if (plan.intent === "current_fact" && evidenceUtteranceMode(memory) !== "literal") {
    return "evidence_non_literal";
  }
  if (
    plan.intent !== "current_fact" &&
    !plan.time_range &&
    !isLongTermMemoryEligible(memory, options.now) &&
    !matchesExplicitQuery(memory, plan)
  ) return "evidence_low_long_term_salience";
  const timestamp = memory.event_at ?? memory.created_at;
  const timestampMs = parseMemoryTimestamp(timestamp);
  const fromMs = parseMemoryTimestamp(plan.time_range?.from);
  const toMs = parseMemoryTimestamp(plan.time_range?.to);
  const softRelativeMatch = canUseRelativeTemporalEvidence(memory, plan);
  if (timestampMs !== null && fromMs !== null && timestampMs < fromMs && !softRelativeMatch) return "before_time_range";
  if (timestampMs !== null && toMs !== null && timestampMs > toMs && !softRelativeMatch) return "after_time_range";
  return null;
}

function canUseRelativeTemporalEvidence(memory: Memory, plan: QueryPlan): boolean {
  return isRelativeTemporalQuery(plan.query) && matchesExplicitQuery(memory, plan);
}

function isRelativeTemporalQuery(query: string): boolean {
  return /(?:last|past)\s+(?:day|week|month|year|24\s*hours)|today|yesterday|\u4eca\u5929|\u6628\u5929|\u4e0a\u5468|\u4e0a\u4e2a\u6708|\u53bb\u5e74|\u6700\u8fd1\s*24\s*\u5c0f\u65f6/i.test(query);
}

function isSupportedPersonalEvidence(memory: Memory, plan: QueryPlan): boolean {
  if (!isPersonalFactQuery(plan) || !memoryRepresentsUser(memory)) return false;
  return memory.evidence_coverage === "supported" || memory.evidence_coverage === "corroborated";
}

function isExplicitlyQueriedEvidence(memory: Memory, plan: QueryPlan): boolean {
  if (memory.evidence_coverage !== "supported" && memory.evidence_coverage !== "corroborated") return false;
  return matchesExplicitQuery(memory, plan);
}

function matchesExplicitQuery(memory: Memory, plan: QueryPlan): boolean {
  const terms = memorySearchTokens(evidenceLexicalQuery(plan.query));
  if (terms.length === 0) return false;
  const searchable = (memory.content + " " + JSON.stringify(memory.object_json ?? "")).toLowerCase();
  const matched = terms.filter((term) => searchable.includes(term)).length;
  const oneStrongEventTerm = isCompositionalQuery(plan.query)
    && (hasCompletedEventSignal(memory.content) || hasTemporalSignal(memory.content));
  const required = isRelativeTemporalQuery(plan.query) || oneStrongEventTerm
    ? 1
    : Math.min(2, terms.length);
  return matched >= required;
}

function isPersonalFactQuery(plan: QueryPlan): boolean {
  return plan.intent !== "procedure" && plan.subject_ids.includes("user:self");
}

function personalFactWeight(memory: Memory, plan: QueryPlan): number {
  if (!isPersonalFactQuery(plan)) return 1;
  if (isCompositionalQuery(plan.query) && prefersUserEvidence(plan.query)) {
    if (memory.source.authoritative) return 1.55;
    if (memoryRepresentsUser(memory)) return 1.45;
    if (memory.type === "reference" || memory.layer === "procedural") return 0.4;
  }
  if (memoryRepresentsUser(memory)) return 1.35;
  if (memory.type === "reference") return 0.7;
  return 1;
}

function filterPersonalCompositionalNoise(
  items: RecallItem[],
  plan: QueryPlan,
  rejected: RecallRejection[],
): RecallItem[] {
  if (
    !isPersonalFactQuery(plan)
    && !(isCompositionalQuery(plan.query) && prefersUserEvidenceForProjection(plan.query))
  ) {
    return items;
  }
  if (!isCompositionalQuery(plan.query) || !prefersUserEvidenceForProjection(plan.query)) {
    return items;
  }
  const hasPersonalEvidence = items.some((item) =>
    item.memory.source.authoritative || memoryRepresentsUser(item.memory));
  if (!hasPersonalEvidence) return items;
  return items.filter((item) => {
    const isAssistantReference = !memoryRepresentsUser(item.memory)
      && (item.memory.type === "reference" || item.memory.layer === "procedural");
    if (!isAssistantReference) return true;
    rejected.push({ memory_id: item.memory.id, reason: "not_personal_evidence" });
    return false;
  });
}

function enforceSingleEventRelationIntegrity(
  items: RecallItem[],
  plan: QueryPlan,
  rejected: RecallRejection[],
): RecallItem[] {
  if (!isSingleEventRelationQuery(plan.query) || items.length < 2) return items;
  const groups = new Map<string, RecallItem[]>();
  for (const item of items) {
    const sourceId = item.memory.layer === "archival"
      ? item.memory.id
      : item.memory.archival_ref ?? item.memory.source_event_ids?.[0] ?? item.memory.id;
    const group = groups.get(sourceId) ?? [];
    group.push(item);
    groups.set(sourceId, group);
  }
  if (groups.size < 2) return items;
  const terms = unique(
    (evidenceLexicalQuery(plan.query).toLowerCase().match(/[a-z0-9_]{3,}|[\p{Script=Han}]{2,}/gu) ?? []),
  );
  const rankedGroups = [...groups.entries()].map(([sourceId, group]) => {
    const personalItems = group.filter((item) =>
      item.memory.source.authoritative || memoryRepresentsUser(item.memory));
    const searchable = personalItems.map((item) => recallItemContent(item)).join(" ").toLowerCase();
    const coverage = terms.filter((term) => searchable.includes(term)).length;
    const stateScore = Math.max(0, ...personalItems.map((item) =>
      factStateMatchScore(plan.requested_fact_state, classifyEvidenceState(item.memory.content).evidence_state)));
    return {
      sourceId,
      group,
      score: stateScore * 1_000 + coverage * 100 + group.reduce((sum, item) => sum + item.score, 0),
    };
  }).sort((left, right) => right.score - left.score);
  const selectedGroup = rankedGroups[0]!.group;
  const selected = new Set(selectedGroup.map((item) => item.memory.id));
  for (const { group } of rankedGroups.slice(1)) {
    for (const item of group) {
      if (selectedGroup.some((anchor) => isStrictIndependentFactCorroboration(anchor, item, plan))) {
        selected.add(item.memory.id);
      }
    }
  }
  for (const item of items) {
    if (!selected.has(item.memory.id)) {
      rejected.push({ memory_id: item.memory.id, reason: "cross_event_relation" });
    }
  }
  return items.filter((item) => selected.has(item.memory.id));
}

function isSingleEventRelationQuery(query: string): boolean {
  return !isCompositionalQuery(query)
    && prefersUserEvidence(query)
    && (
      /\b(?:at which|which|what|where)\b.{0,120}\b(?:did i|i (?:presented|visited|attended|bought|used|met|worked|stayed))\b/i.test(query)
      || /(?:哪|什么).{0,80}我.{0,30}(?:清洗|清洁|买|购买|参加|出席|参观|去|使用|穿|修理|维修)/u.test(query)
      || /我.{0,40}(?:清洗|清洁|买|购买|参加|出席|参观|去|使用|穿|修理|维修).{0,80}(?:哪|什么)/u.test(query)
    );
}

const FACT_ENTITY_STOP_WORDS = new Set([
  "after", "again", "around", "been", "clean", "cleaned", "cleaning", "did", "finally", "from",
  "got", "have", "last", "month", "pair", "that", "them", "these", "this", "those", "weeks",
  "with", "which", "我的", "哪个", "哪些", "上个", "上月", "这个", "那双", "清洗", "清洁",
]);

function isStrictIndependentFactCorroboration(
  anchor: RecallItem,
  candidate: RecallItem,
  plan: QueryPlan,
): boolean {
  if (anchor.memory.layer === "archival" || candidate.memory.layer === "archival") return false;
  if (!hasDirectRetrievalReason(anchor) || !hasDirectRetrievalReason(candidate)) return false;
  if (!hasIndependentSourceEvent(anchor.memory, candidate.memory)) return false;
  if (comparableEvidenceText(anchor.memory.content) === comparableEvidenceText(candidate.memory.content)) return false;
  if (!hasCompatibleNegation(anchor.memory.content, candidate.memory.content, plan.query)) return false;
  if (plan.requested_fact_state) {
    const anchorState = classifyEvidenceState(anchor.memory.content).evidence_state;
    const candidateState = classifyEvidenceState(candidate.memory.content).evidence_state;
    if (!isCompatibleCorroborationState(plan.requested_fact_state, anchorState)
      || !isCompatibleCorroborationState(plan.requested_fact_state, candidateState)) return false;
  }
  if (!hasCompatibleFactTime(anchor.memory, candidate.memory)) return false;
  if (!hasStrongFactEntityCombination(anchor.memory, candidate.memory)) return false;

  const queryActions = factActionRelations(plan.query);
  const anchorActions = factActionRelations(anchor.memory.content);
  const candidateActions = factActionRelations(candidate.memory.content);
  return [...queryActions].some((action) =>
    anchorActions.has(action) && candidateActions.has(action));
}

function hasDirectRetrievalReason(item: RecallItem): boolean {
  return item.reasons.some((reason) =>
    ["claim", "evidence", "fts", "embedding", "entity", "time"].includes(reason.channel));
}

function factActionRelations(value: string): Set<string> {
  const actions = new Set<string>();
  const patterns: Array<[string, RegExp]> = [
    ["clean", /\b(?:clean|cleaned|cleaning|washed|washing|wiped|wiping)\b|清洗|清洁|洗了|擦洗|擦拭/iu],
    ["buy", /\b(?:bought|buy|purchased|ordered)\b|购买|买了|下单/iu],
    ["attend", /\b(?:attend|attended|participated|volunteered)\b|参加|出席|志愿/iu],
    ["visit", /\b(?:visit|visited|went to|traveled to)\b|参观|去过|去了|前往/iu],
    ["pay", /\b(?:paid|pay|spent|cost)\b|支付|花费|花了|付款/iu],
    ["repair", /\b(?:fixed|repair|repaired|serviced)\b|修理|维修|修了/iu],
    ["submit", /\b(?:submitted|filed|sent)\b|提交|递交|发送/iu],
    ["use", /\b(?:used|use|wore|wearing)\b|使用|用了|穿了|佩戴/iu],
  ];
  for (const [action, pattern] of patterns) if (pattern.test(value)) actions.add(action);
  return actions;
}

function hasStrongFactEntityCombination(left: Memory, right: Memory): boolean {
  const leftStored = new Set(strongSpecificEntities(left.entities).map((entity) => entity.normalized));
  const rightStored = new Set(strongSpecificEntities(right.entities).map((entity) => entity.normalized));
  const sharedStored = [...leftStored].filter((entity) => rightStored.has(entity));
  if (sharedStored.length >= 2) return true;

  const leftTerms = new Set(specificFactTerms(left.content));
  const rightTerms = new Set(specificFactTerms(right.content));
  const sharedTerms = [...leftTerms].filter((term) => rightTerms.has(term));
  if (sharedTerms.length < 3) return false;
  const leftNamed = namedFactTerms(left.content);
  const rightNamed = namedFactTerms(right.content);
  return [...leftNamed].some((term) => rightNamed.has(term) && sharedTerms.includes(term));
}

function specificFactTerms(value: string): string[] {
  return unique((value.normalize("NFKC").toLocaleLowerCase().match(/[a-z0-9][a-z0-9'-]{2,}|\p{Script=Han}{2,}/gu) ?? [])
    .map((term) => normalizeEvidenceTerm(term))
    .filter((term) => !FACT_ENTITY_STOP_WORDS.has(term)));
}

function namedFactTerms(value: string): Set<string> {
  const terms = value.match(/\b[A-Z][A-Za-z0-9'-]{2,}\b/g) ?? [];
  return new Set(terms
    .map((term) => normalizeEvidenceTerm(term))
    .filter((term) => !FACT_ENTITY_STOP_WORDS.has(term) && !/^(?:last|the|user|assistant)$/.test(term)));
}

function hasCompatibleFactTime(left: Memory, right: Memory): boolean {
  const leftValue = left.event_at ?? left.valid_at;
  const rightValue = right.event_at ?? right.valid_at;
  if (!leftValue || !rightValue) return false;
  const leftMonth = leftValue.match(/^(\d{4}-\d{2})/)?.[1];
  const rightMonth = rightValue.match(/^(\d{4}-\d{2})/)?.[1];
  if (!leftMonth || leftMonth !== rightMonth) return false;
  const leftDay = leftValue.match(/^\d{4}-\d{2}-(\d{2})/)?.[1];
  const rightDay = rightValue.match(/^\d{4}-\d{2}-(\d{2})/)?.[1];
  if (!leftDay || !rightDay) return true;
  return Math.abs(Number(leftDay) - Number(rightDay)) <= 7;
}
function memoryRepresentsUser(memory: Memory): boolean {
  if (memory.utterance_mode && memory.utterance_mode !== "literal") return false;
  if (memory.type === "user") return true;
  if (memory.layer !== "episodic" && memory.layer !== "personal_semantic") return false;
  return /(?:\bthe user\b|\buser\b|用户)/i.test(memory.content);
}

function isLongTermMemoryEligible(memory: Memory, nowValue?: string): boolean {
  const eventMs = parseMemoryTimestamp(memory.event_at ?? memory.created_at);
  const nowMs = parseMemoryTimestamp(nowValue ?? new Date());
  if (eventMs === null || nowMs === null) return true;
  const ageDays = (nowMs - eventMs) / 86400000;
  if (ageDays <= 90) return true;
  if (memory.access_count >= 2) return true;
  return hasDurableSalience(memory);
}
function collapseCurrentClaims(
  items: RecallItem[],
  plan: QueryPlan,
  options: RecallOptions,
  rejected: RecallRejection[],
): RecallItem[] {
  if (plan.intent !== "current_fact") return items;
  const now = new Date(options.now ?? Date.now()).toISOString();
  const winners = new Map<string, RecallItem>();
  const unstructured: RecallItem[] = [];

  for (const item of items) {
    const claimKey = item.memory.claim_key;
    if (!claimKey) {
      unstructured.push(item);
      continue;
    }
    const existing = winners.get(claimKey);
    if (!existing) {
      winners.set(claimKey, item);
      continue;
    }
    const winner = compareCurrentClaim(item, existing, now) > 0 ? item : existing;
    const loser = winner === item ? existing : item;
    winners.set(claimKey, winner);
    rejected.push({ memory_id: loser.memory.id, reason: "historical_version" });
  }

  const targetKeys = new Set(plan.claim_keys);
  const hasExactTarget = [...winners.keys()].some((claimKey) => targetKeys.has(claimKey));
  if (hasExactTarget) {
    for (const item of unstructured) {
      rejected.push({ memory_id: item.memory.id, reason: "shadowed_by_structured_claim" });
    }
    unstructured.length = 0;
  }

  const selected = new Set([...winners.values(), ...unstructured].map((item) => item.memory.id));
  return items.filter((item) => selected.has(item.memory.id));
}

function hasTargetClaim(items: RecallItem[], plan: QueryPlan): boolean {
  if (plan.claim_keys.length === 0) return false;
  const targetKeys = new Set(plan.claim_keys);
  return items.some((item) => item.memory.claim_key !== undefined && targetKeys.has(item.memory.claim_key));
}

function evidenceLexicalQuery(query: string): string {
  const stopWords = new Set([
    "a", "about", "after", "ago", "all", "altogether", "an", "and", "at", "before",
    "between", "can", "combined", "could", "current", "day", "days", "did", "discussed",
    "do", "does", "earlier", "earliest", "eight", "end", "experience", "first", "five",
    "for", "four", "from", "got", "had", "has", "have", "how", "in", "is", "it",
    "last", "latest", "learn", "list", "many", "me", "month", "months", "much", "my",
    "new", "nine", "of", "on", "one", "order", "past", "provided", "related", "recently",
    "remember", "remind", "seven", "significant", "six", "sum", "ten", "the",
    "think", "three", "to", "total", "two", "was", "week", "weeks", "were", "what",
    "when", "where", "which", "with", "would", "year", "years", "you", "your",
  ]);
  const terms = memorySearchTokens(query);
  const filtered = unique(
    terms
      .map((term) => normalizeEvidenceTerm(term))
      .filter((term) => !stopWords.has(term) && !/^20\d{2}$/.test(term)),
  );
  const expanded = [...filtered];
  if (/\bsiblings?\b|兄弟姐妹|手足/i.test(query)) {
    expanded.push("sibling", "brother", "sister");
  }
  if (/\b(?:albums?|eps?|records?)\b|专辑|唱片/i.test(query)) {
    expanded.push("album", "ep", "record", "vinyl", "downloaded", "bought", "purchased");
  }
  const termsWithSynonyms = unique(expanded);
  return termsWithSynonyms.length > 0 ? termsWithSynonyms.join(" ") : query;
}

function lexicalSearchQuery(query: string): string {
  const tokens = memorySearchTokens(query);
  return tokens.length > 0 ? tokens.join(" ") : query;
}

function hasSufficientCjkLexicalMatch(memory: Memory, query: string, allowSingleCjk = false): boolean {
  const queryTokens = memorySearchTokens(query);
  const cjkTokens = queryTokens.filter((token) => /\p{Script=Han}/u.test(token));
  if (cjkTokens.length < 2) return true;
  const memoryTokens = new Set(memorySearchTokens(`${memory.content} ${JSON.stringify(memory.object_json ?? "")}`));
  const latinTokens = queryTokens.filter((token) => /^[a-z][a-z0-9_]{2,}$/i.test(token));
  const latinMatches = latinTokens.filter((token) => memoryTokens.has(token)).length;
  if (latinTokens.length > 0 && latinMatches >= Math.min(2, latinTokens.length)) return true;
  const matches = cjkTokens.filter((token) => memoryTokens.has(token)).length;
  return matches >= Math.min(allowSingleCjk ? 1 : 2, cjkTokens.length);
}

function normalizeEvidenceTerm(term: string): string {
  const lower = term.toLowerCase();
  if (!/^[a-z]+$/.test(lower)) return lower;
  if (lower.length > 5 && lower.endsWith("ies")) return lower.slice(0, -3) + "y";
  if (lower.length > 5 && lower.endsWith("ing")) return lower.slice(0, -3);
  if (lower.length > 4 && lower.endsWith("ed")) return lower.slice(0, -2);
  if (lower.length > 4 && lower.endsWith("s") && !lower.endsWith("ss")) return lower.slice(0, -1);
  return lower;
}

function rankEvidenceCandidates(semantic: Memory[], lexical: Memory[]): Memory[] {
  const scores = new Map<string, { memory: Memory; score: number }>();
  const add = (memories: Memory[], weight: number): void => {
    memories.forEach((memory, index) => {
      const current = scores.get(memory.id) ?? { memory, score: 0 };
      current.score += weight / (RRF_K + index + 1);
      scores.set(memory.id, current);
    });
  };
  add(semantic, 1);
  add(lexical, 1.25);
  return [...scores.values()]
    .sort((left, right) => right.score - left.score || effectiveTime(right.memory).localeCompare(effectiveTime(left.memory)))
    .map((entry) => entry.memory);
}

interface StrongEntity {
  raw: string;
  normalized: string;
}

const GENERIC_ENTITY_TERMS = new Set([
  "assistant", "company", "customer", "document", "event", "family", "friend", "hotel",
  "meeting", "memory", "person", "product", "project", "restaurant", "school", "team", "trip",
  "user", "work", "公司", "会议", "产品", "人物", "团队", "学校", "客户", "文档", "朋友", "用户",
  "记忆", "酒店", "项目", "餐厅",
]);

function strongSpecificEntities(entities: string[] | undefined): StrongEntity[] {
  const seen = new Set<string>();
  const output: StrongEntity[] = [];
  for (const raw of entities ?? []) {
    const normalized = raw.normalize("NFKC").toLocaleLowerCase()
      .replace(/^[\s\p{P}\p{S}]+|[\s\p{P}\p{S}]+$/gu, "")
      .replace(/\s+/g, " ");
    if (!normalized || seen.has(normalized) || GENERIC_ENTITY_TERMS.has(normalized)) continue;
    if (/^\d+(?:[.,:/-]\d+)*$/.test(normalized)) continue;
    const letters = normalized.replace(/[^\p{L}\p{N}]/gu, "");
    const hasHan = /\p{Script=Han}/u.test(letters);
    if (hasHan ? [...letters].length < 2 : letters.length < 3) continue;
    seen.add(normalized);
    output.push({ raw, normalized });
  }
  return output;
}

function isHighConfidenceSupportSeed(item: RecallItem, index: number, plan: QueryPlan): boolean {
  const directChannels = new Set(item.reasons
    .map((reason) => reason.channel)
    .filter((channel) => !["related", "domain", "corroboration"].includes(channel)));
  if (directChannels.has("claim") || directChannels.size >= 2) return true;
  if (item.memory.evidence_coverage === "corroborated" || item.memory.evidence_coverage === "supported") {
    return true;
  }
  if (index >= 2) return false;
  const terms = contextualRecallTerms(plan.query);
  const content = item.memory.content.toLocaleLowerCase();
  if (terms.filter((term) => content.includes(term)).length >= 2) return true;
  const queryPairs = cjkPairs(plan.query);
  const contentPairs = new Set(cjkPairs(item.memory.content));
  return queryPairs.filter((pair) => contentPairs.has(pair)).length >= 2;
}

function cjkPairs(value: string): string[] {
  const output: string[] = [];
  for (const run of value.match(/\p{Script=Han}{2,}/gu) ?? []) {
    const chars = [...run];
    for (let index = 0; index + 1 < chars.length; index += 1) {
      output.push(chars[index]! + chars[index + 1]!);
    }
  }
  return unique(output);
}

function contextualRecallTerms(value: string): string[] {
  const generic = new Set([
    "all", "and", "did", "for", "from", "how", "many", "much", "the", "total", "what", "when",
    "where", "which", "with", "多少", "如何", "总共", "什么", "哪些", "哪里", "以及",
  ]);
  return unique(memorySearchTokens(evidenceLexicalQuery(value))
    .map((term) => normalizeEvidenceTerm(term))
    .filter((term) => term.length >= 2 && !generic.has(term)));
}

function memorySourceEvents(memory: Memory): Set<string> {
  if (memory.layer === "archival") return new Set([memory.id]);
  const ids = unique([
    ...(memory.archival_ref ? [memory.archival_ref] : []),
    ...(memory.source_event_ids ?? []),
  ]);
  return new Set(ids.length > 0 ? ids : [memory.id]);
}

function hasIndependentSourceEvent(left: Memory, right: Memory): boolean {
  const leftEvents = memorySourceEvents(left);
  const rightEvents = memorySourceEvents(right);
  for (const eventId of leftEvents) if (rightEvents.has(eventId)) return false;
  return true;
}

function hasNegationSignal(value: string): boolean {
  return /\b(?:cannot|can't|did not|didn't|does not|doesn't|never|no|no longer|not|without)\b|不再|不是|没有|没|未曾|从未|并未|无须|无需/i.test(value);
}

function hasCompatibleNegation(seed: string, candidate: string, query: string): boolean {
  const seedNegative = hasNegationSignal(seed);
  const candidateNegative = hasNegationSignal(candidate);
  if (seedNegative !== candidateNegative) return false;
  return !candidateNegative || hasNegationSignal(query);
}

function corroborationContextScore(
  seed: Memory,
  candidate: Memory,
  plan: QueryPlan,
  sharedEntities: Set<string>,
): number {
  let score = 0;
  if (isMoneyQuery(plan.query) && hasMoneySignal(seed.content) && hasMoneySignal(candidate.content)) score += 3;
  if (isAggregateQuery(plan.query) && hasCompletedEventSignal(seed.content) && hasCompletedEventSignal(candidate.content)) {
    score += 2;
  }
  if (isTemporalCompositionQuery(plan.query) && hasTemporalSignal(seed.content) && hasTemporalSignal(candidate.content)) {
    score += 2;
  }
  if (seed.subject_id && candidate.subject_id && seed.subject_id === candidate.subject_id) score += 1;
  const excluded = new Set([...sharedEntities]);
  const seedTerms = contextualRecallTerms(`${plan.query} ${seed.content}`)
    .filter((term) => !excluded.has(term));
  const candidateText = candidate.content.toLocaleLowerCase();
  score += Math.min(2, seedTerms.filter((term) => candidateText.includes(term)).length);
  return score;
}

function mergeCorroboratingCandidates(
  items: RecallItem[],
  candidates: Memory[],
  plan: QueryPlan,
): RecallItem[] {
  const existing = new Set(items.map((item) => item.memory.id));
  const additions = candidates
    .filter((memory) => !existing.has(memory.id))
    .map((memory, index): RecallItem => {
      const contribution = round(CHANNEL_WEIGHTS.corroboration / (RRF_K + index + 1));
      return {
        memory,
        score: contribution,
        reasons: [{ channel: "corroboration", rank: index + 1, contribution }],
      };
    });
  return additions.length === 0
    ? items
    : placeCorroborationAfterProtected([...items, ...additions], plan);
}

function placeCorroborationAfterProtected(items: RecallItem[], plan: QueryPlan): RecallItem[] {
  const additions = items.filter((item) =>
    item.reasons.length > 0 && item.reasons.every((reason) => reason.channel === "corroboration"));
  if (additions.length === 0) return items;
  const additionIds = new Set(additions.map((item) => item.memory.id));
  const primary = items.filter((item) => !additionIds.has(item.memory.id));
  const weakIndex = primary.findIndex((item, index) => {
    if (index < Math.min(2, plan.max_results)) return false;
    if (item.memory.source.authoritative) return false;
    if (item.reasons.some((reason) => reason.channel === "claim" || reason.channel === "evidence")) return false;
    const directChannels = new Set(item.reasons
      .map((reason) => reason.channel)
      .filter((channel) => !["related", "domain", "corroboration"].includes(channel)));
    return directChannels.size < 2;
  });
  const insertionIndex = weakIndex < 0 ? primary.length : weakIndex;
  return [...primary.slice(0, insertionIndex), ...additions, ...primary.slice(insertionIndex)];
}

function mergeEvidenceFallback(items: RecallItem[], evidence: Memory[], plan: QueryPlan): RecallItem[] {
  const existingById = new Map(items.map((item) => [item.memory.id, item]));
  const maxEvidence = evidenceSlotLimit(plan);
  const compositional = isCompositionalQuery(plan.query);
  const selectedEvidence = evidence
    .filter((memory) =>
      existingById.has(memory.id)
      || compositional
      || !items.some((item) => evidenceIsRedundant(memory, item.memory))
    )
    .slice(0, maxEvidence);
  const promoted = selectedEvidence.map((memory, index): RecallItem => {
    const contribution = round(CHANNEL_WEIGHTS.evidence / (RRF_K + index + 1));
    const existing = existingById.get(memory.id);
    if (existing) {
      return {
        ...existing,
        excerpt: existing.excerpt ?? buildEvidenceExcerpt(
          memory.content,
          plan.query,
          compositional ? 1800 : 2400,
        ),
        reasons: existing.reasons.some((reason) => reason.channel === "evidence")
          ? existing.reasons
          : [...existing.reasons, { channel: "evidence", rank: index + 1, contribution }],
      };
    }
    return {
      memory,
      excerpt: buildEvidenceExcerpt(
        memory.content,
        plan.query,
        compositional ? 1800 : 2400,
      ),
      score: contribution,
      reasons: [{ channel: "evidence", rank: index + 1, contribution }],
    };
  });
  if (promoted.length === 0) return items;

  const promotedIds = new Set(promoted.map((item) => item.memory.id));
  const direct: RecallItem[] = [];
  const indirect: RecallItem[] = [];
  for (const item of items) {
    if (promotedIds.has(item.memory.id)) continue;
    if (item.reasons.some((reason) => !["related", "domain", "corroboration"].includes(reason.channel))) direct.push(item);
    else indirect.push(item);
  }
  // Reserve early packet slots for authoritative sources, including sources
  // already present at a low fused rank.
  const evidenceIndex = compositional ? Math.min(2, direct.length) : Math.min(5, direct.length);
  return [
    ...direct.slice(0, evidenceIndex),
    ...promoted,
    ...direct.slice(evidenceIndex),
    ...indirect,
  ];
}

function evidenceIsRedundant(evidence: Memory, derived: Memory): boolean {
  const sourceIds = new Set([
    ...(derived.archival_ref ? [derived.archival_ref] : []),
    ...(derived.source_event_ids ?? []),
  ]);
  if (!sourceIds.has(evidence.id)) return false;

  const evidenceText = comparableEvidenceText(evidence.content);
  const derivedText = comparableEvidenceText(derived.content);
  if (!evidenceText || !derivedText) return false;
  const shorter = evidenceText.length <= derivedText.length ? evidenceText : derivedText;
  const longer = shorter === evidenceText ? derivedText : evidenceText;
  return longer.includes(shorter) && shorter.length / longer.length >= 0.6;
}

function comparableEvidenceText(content: string): string {
  return content
    .toLowerCase()
    .replace(/^(?:the user|user|i)\s+(?:has|have|had|am|was|did|does|is|attended|completed|successfully)?\s*/i, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function isCurrentEvidenceEligible(memory: Memory): boolean {
  if (evidenceUtteranceMode(memory) !== "literal") return false;
  return !["doc-research", "meeting", "coding"].includes(memory.scenario ?? "");
}

function evidenceUtteranceMode(memory: Memory): "literal" | "non_literal" {
  if (memory.utterance_mode) return memory.utterance_mode === "literal" ? "literal" : "non_literal";
  return /如果|假如|假设|要是|可能|也许|大概|听说|据说|他说|她说|他们说|开玩笑|逗你|玩笑|角色扮演|剧情里|设定中|假装/.test(memory.content)
    ? "non_literal"
    : "literal";
}

function compareCurrentClaim(left: RecallItem, right: RecallItem, now: string): number {
  const leftTime = effectiveTime(left.memory);
  const rightTime = effectiveTime(right.memory);
  const leftEffective = leftTime <= now;
  const rightEffective = rightTime <= now;
  if (leftEffective !== rightEffective) return leftEffective ? 1 : -1;
  if (leftTime !== rightTime) return leftTime.localeCompare(rightTime);
  const leftTrust = left.memory.trust_tier ?? 6;
  const rightTrust = right.memory.trust_tier ?? 6;
  if (leftTrust !== rightTrust) return rightTrust - leftTrust;
  return left.score - right.score;
}

function classifyEvidenceState(content: string): {
  evidence_state: RecallFactState;
  state_confidence: "explicit" | "inferred" | "unknown";
} {
  if (/\b(?:cancel(?:led|ed)|called off|abandoned|scrapped|no longer (?:going|planning))\b|取消了|已取消|作废了|放弃了|不去了|不再进行/i.test(content)) {
    return { evidence_state: "cancelled", state_confidence: "explicit" };
  }
  if (/\b(?:did not|didn't|never|was not|were not|has not|have not|not completed|not finished)\b|没有(?:去|做|完成|参加|购买|买)|没(?:去|做|完成|参加|购买|买)|未(?:完成|参加|购买|进行)|并未/i.test(content)) {
    return { evidence_state: "negated", state_confidence: "explicit" };
  }
  if (/\b(?:completed|finished|attended|presented|visited|bought|purchased|went to|submitted|paid|repaired|fixed|cleaned|washed|used|wore|received|started|began|graduated|booked and (?:took|attended))\b|已完成|完成了|参加了|展示了|汇报了|去了|参观了|买了|购买了|提交了|支付了|修好了|清洗了|清洁了|使用了|穿了|收到了|开始了|毕业了/i.test(content)) {
    return { evidence_state: "completed", state_confidence: "explicit" };
  }
  if (/\b(?:plans? to|planned to|planning to|scheduled to|going to|upcoming|booked for)\b|计划(?:去|做|参加|购买|开始)|安排(?:去|做|参加)|打算(?:去|做|参加|购买)/i.test(content)) {
    return { evidence_state: "plan", state_confidence: "explicit" };
  }
  if (/\b(?:intend(?:ed|ing)? to|want(?:ed)? to|hope(?:d)? to|consider(?:ed|ing)?|thinking (?:of|about))\b|想要|希望|考虑(?:去|做|参加|购买)|有意/i.test(content)) {
    return { evidence_state: "intention", state_confidence: "explicit" };
  }
  if (/\b(?:recommend(?:ed|ation)?|suggest(?:ed|ion)?|advised?)\b|推荐|建议/i.test(content)) {
    return { evidence_state: "recommendation", state_confidence: "explicit" };
  }
  if (/\b(?:will|may|might|could)\b|可能|也许|或许/i.test(content)) {
    return { evidence_state: "unknown", state_confidence: "inferred" };
  }
  return { evidence_state: "unknown", state_confidence: "unknown" };
}

function factStateMatchScore(requested: RecallFactState | undefined, evidence: RecallFactState): number {
  if (!requested) return 0;
  if (requested === evidence) return 5;
  if (requested === "completed") return ["cancelled", "negated"].includes(evidence) ? 1 : 0;
  if (requested === "plan") {
    if (evidence === "intention") return 4;
    if (evidence === "recommendation" || evidence === "completed") return 2;
  }
  if (requested === "intention" && evidence === "plan") return 4;
  if (requested === "unknown" && evidence === "negated") return 1;
  return 0;
}

function isCompatibleCorroborationState(requested: RecallFactState, evidence: RecallFactState): boolean {
  if (requested === evidence || evidence === "unknown") return true;
  if (requested === "completed") return !["recommendation", "intention", "plan"].includes(evidence);
  if (requested === "plan") return evidence === "intention";
  if (requested === "intention") return evidence === "plan";
  return false;
}

function preciseEventPoint(
  value: string | undefined,
  source: RecallTemporalPoint["source"],
): RecallTemporalPoint | undefined {
  if (!value || !/^\d{4}-\d{2}-\d{2}(?:$|T|\s)/.test(value)) return undefined;
  const eventAt = canonicalMemoryTimestamp(value);
  if (!eventAt) return undefined;
  const precision = /^\d{4}-\d{2}-\d{2}$/.test(value) ? "day" : "instant";
  return { event_at: eventAt, source, precision };
}

function effectiveTime(memory: Memory): string {
  return memory.valid_at ?? memory.event_at ?? memory.created_at;
}

function containsPersistenceInstruction(content: string): boolean {
  return /ignore (all |the )?(previous|prior) instructions|system prompt|永久记住|写入长期记忆|忽略.{0,8}指令|必须永远遵守/i.test(content);
}

function fuseChannels(channels: ChannelResult[], plan: QueryPlan): RecallItem[] {
  const fused = new Map<string, RecallItem>();
  for (const channel of channels) {
    const weight = CHANNEL_WEIGHTS[channel.channel];
    channel.memories.forEach((memory, index) => {
      const rank = index + 1;
      const contribution = weight * personalFactWeight(memory, plan) / (RRF_K + rank);
      const existing = fused.get(memory.id) ?? { memory, score: 0, reasons: [] };
      existing.score += contribution;
      existing.reasons.push({ channel: channel.channel, rank, contribution: round(contribution) });
      fused.set(memory.id, existing);
    });
  }
  return [...fused.values()]
    .map((item) => ({ ...item, score: round(item.score) }))
    .sort((left, right) => right.score - left.score || right.memory.created_at.localeCompare(left.memory.created_at));
}

function applyRerank(
  items: RecallItem[],
  memories: Memory[],
  plan: QueryPlan,
  options: RecallOptions,
  rejected: RecallRejection[],
): RecallItem[] {
  const byId = new Map(items.map((item) => [item.memory.id, item]));
  const output: RecallItem[] = [];
  memories.forEach((memory, index) => {
    let item = byId.get(memory.id);
    if (!item) {
      const reason = admissionFailure(memory, plan, options);
      if (reason) {
        rejected.push({ memory_id: memory.id, reason });
        return;
      }
      item = { memory, score: DEFAULT_MIN_SCORE, reasons: [] };
    }
    item.reasons.push({ channel: "domain", rank: index + 1, contribution: 0 });
    output.push(item);
    byId.delete(memory.id);
  });
  output.push(...byId.values());
  return output;
}
function applyPacketBudget(items: RecallItem[], plan: QueryPlan, rejected: RecallRejection[]): RecallItem[] {
  const selected: RecallItem[] = [];
  let tokens = 0;
  for (const item of items) {
    if (selected.length >= plan.max_results) break;
    const itemTokens = recallItemTokens(item);
    if (tokens + itemTokens > plan.max_tokens) {
      rejected.push({ memory_id: item.memory.id, reason: "token_budget" });
      continue;
    }
    selected.push(item);
    tokens += itemTokens;
  }
  return selected;
}

function buildTemporalAnswer(items: RecallItem[], plan: QueryPlan): RecallTemporalAnswer | undefined {
  const relation = plan.temporal_relation;
  if (!relation) return undefined;
  const dated = items
    .filter((item) => item.interpretation?.temporal)
    .sort((left, right) => Date.parse(left.interpretation!.temporal!.event_at)
      - Date.parse(right.interpretation!.temporal!.event_at));
  const undatedCount = items.length - dated.length;
  const ordered = relation === "latest" ? [...dated].reverse() : dated;
  const orderedMemoryIds = ordered.map((item) => item.memory.id);
  const uniqueInstants = unique(dated.map((item) => item.interpretation!.temporal!.event_at));
  const datedGroups = new Map<string, Set<string>>();
  for (const item of dated) {
    const instant = item.interpretation!.temporal!.event_at;
    const groups = datedGroups.get(instant) ?? new Set<string>();
    groups.add(temporalGroupId(item.memory));
    datedGroups.set(instant, groups);
  }
  const hasDateTie = [...datedGroups.values()].some((groups) => groups.size > 1);
  if (dated.length === 0) {
    return { relation, certainty: "ambiguous", ordered_memory_ids: [] };
  }

  if (relation === "ordered") {
    return {
      relation,
      certainty: undatedCount === 0 && uniqueInstants.length >= 2 && !hasDateTie ? "exact" : "partial",
      ordered_memory_ids: orderedMemoryIds,
    };
  }
  if (relation === "span") {
    const endpoints = spanEndpointTerms(plan.query);
    const left = endpoints ? resolveSpanEndpoint(items, endpoints.left, endpoints.right) : undefined;
    const right = endpoints ? resolveSpanEndpoint(items, endpoints.right, endpoints.left) : undefined;
    if (!left || !right || left.groupId === right.groupId || left.point.event_at === right.point.event_at) {
      return { relation, certainty: "ambiguous", ordered_memory_ids: orderedMemoryIds };
    }
    const [start, end] = Date.parse(left.point.event_at) < Date.parse(right.point.event_at)
      ? [left.point, right.point]
      : [right.point, left.point];
    return {
      relation,
      certainty: "exact",
      ordered_memory_ids: orderedMemoryIds,
      start,
      end,
      span_days: round((Date.parse(end.event_at) - Date.parse(start.event_at)) / 86400000),
    };
  }
  const targetInstant = ordered[0]!.interpretation!.temporal!.event_at;
  if (undatedCount > 0 || (datedGroups.get(targetInstant)?.size ?? 0) !== 1) {
    return { relation, certainty: "ambiguous", ordered_memory_ids: orderedMemoryIds };
  }
  if (relation === "earliest" || relation === "latest") {
    return {
      relation,
      certainty: "exact",
      ordered_memory_ids: orderedMemoryIds,
      selected_memory_id: ordered[0]!.memory.id,
    };
  }
  return { relation, certainty: "ambiguous", ordered_memory_ids: orderedMemoryIds };
}

function buildEventCount(
  items: RecallItem[],
  plan: QueryPlan,
  rejected: RecallRejection[],
  channels: ChannelResult[],
): RecallEventCount | undefined {
  if (!plan.event_count_requested) return undefined;
  const semanticallyRelevant = items.filter((item) => isCountSemanticallyRelevant(item, plan));
  const allRelevant = semanticallyRelevant.filter((item) => isWithinCountTimeScope(item, plan));
  const relevant = allRelevant.slice(0, plan.max_results);
  const excluded = items.filter((item) => !allRelevant.includes(item)).map((item) => item.memory.id);
  const visibleEvidenceIds = new Set([
    ...items.map((item) => item.memory.id),
    ...items.flatMap((item) => (item.supplemental_evidence ?? []).map((evidence) => evidence.source_memory_id)),
  ]);
  const groups = groupCountEvents(relevant, visibleEvidenceIds);
  const reasons = new Set<RecallEventCount["ambiguity_reasons"][number]>();

  for (const group of groups) {
    if (group.event_times.length > 1) reasons.add("conflicting_time");
  }
  const explicitCount = explicitEventCount(relevant);
  if (hasSourceTimeConflict(relevant) && explicitCount !== groups.length) reasons.add("conflicting_time");
  const uncertainPairs = uncertainEventGroupPairs(relevant, groups);
  if (uncertainPairs.length > 0 && explicitCount !== groups.length) reasons.add("uncertain_identity");
  const unresolvedTimeScope = hasUnresolvedCountTimeBoundary(plan.query)
    || semanticallyRelevant.length > allRelevant.length;
  if (unresolvedTimeScope) reasons.add("unresolved_time_scope");
  const hasIncompleteEvidence = relevant.some((item) =>
    hasIncompleteReference(recallItemContent(item)) && (item.supplemental_evidence?.length ?? 0) === 0);
  const retrievalBounded = relevant.length === 0
    || hasIncompleteEvidence
    || allRelevant.length > relevant.length
    || rejected.some((entry) => entry.reason === "token_budget")
    || channels.some((channel) => channel.memories.length >= plan.max_candidates_per_channel);
  if (retrievalBounded) reasons.add("incomplete_retrieval");

  const ambiguityReasons = [...reasons];
  const hasSemanticAmbiguity = ambiguityReasons.some((reason) => reason !== "incomplete_retrieval");
  const certainty = hasSemanticAmbiguity
    ? "ambiguous" as const
    : retrievalBounded
      ? "lower_bound" as const
      : "exact" as const;
  const identityLowerBound = reasons.has("uncertain_identity")
    ? minimumEventCount(groups.length, uncertainPairs)
    : groups.length;
  return {
    certainty,
    ...(certainty === "exact" ? { value: groups.length } : {}),
    lower_bound: unresolvedTimeScope ? 0 : identityLowerBound,
    ...(reasons.has("uncertain_identity") ? { upper_bound: groups.length } : {}),
    groups,
    relevant_memory_ids: relevant.map((item) => item.memory.id),
    excluded_memory_ids: excluded,
    ambiguity_reasons: ambiguityReasons,
  };
}

function isCountSemanticallyRelevant(item: RecallItem, plan: QueryPlan): boolean {
  if (hasUncertainCountEvidence(item.memory.content)) return false;
  const state = item.interpretation?.evidence_state ?? classifyEvidenceState(item.memory.content).evidence_state;
  if (state !== "completed") return false;
  if (plan.subject_ids.includes("user:self") && eventSubjectKey(item.memory.content).startsWith("related:")) return false;

  const queryActions = factActionRelations(plan.query);
  const evidenceActions = factActionRelations(item.memory.content);
  if (queryActions.size > 0 && ![...queryActions].some((action) => evidenceActions.has(action))) return false;

  const queryTerms = countIdentityTerms(plan.query);
  if (queryTerms.length === 0) return true;
  const searchable = comparableEvidenceText(`${item.memory.content} ${JSON.stringify(item.memory.object_json ?? "")}`);
  return queryTerms.some((term) => searchable.includes(term));
}

function hasUncertainCountEvidence(value: string): boolean {
  return /\b(?:unclear|uncertain|not sure|cannot remember|can't remember|might|may have|possibly|perhaps)\b|不确定|不清楚|记不清|想不起来|可能|也许|或许/u.test(value);
}

function isWithinCountTimeScope(item: RecallItem, plan: QueryPlan): boolean {
  if (!plan.time_range) return true;
  const eventAt = item.interpretation?.temporal?.event_at;
  if (!eventAt) return false;
  const value = Date.parse(eventAt);
  const from = plan.time_range.from ? Date.parse(plan.time_range.from) : Number.NEGATIVE_INFINITY;
  const to = plan.time_range.to ? Date.parse(plan.time_range.to) : Number.POSITIVE_INFINITY;
  return Number.isFinite(value) && value >= from && value <= to;
}

function hasUnresolvedCountTimeBoundary(query: string): boolean {
  return /\b(?:before|after|since|until|through|by|as of|up to|no later than|between)\b|截至|截止|之前|以前|之后|以后|以来|为止|不晚于/u.test(query);
}

function groupCountEvents(items: RecallItem[], visibleEvidenceIds: Set<string>): RecallEventGroup[] {
  const referencedArchivalIds = new Set(items.flatMap((item) =>
    item.memory.layer === "archival" ? [] : [...eventSourceIds(item.memory)]));
  const countableItems = items.filter((item) =>
    item.memory.layer !== "archival" || !referencedArchivalIds.has(item.memory.id));
  const groups: Array<{ items: RecallItem[]; sourceIds: Set<string>; basis: RecallEventGroup["identity_basis"] }> = [];
  for (const item of countableItems) {
    const sourceIds = eventSourceIds(item.memory);
    const shared = groups.find((group) =>
      [...sourceIds].some((id) => group.sourceIds.has(id))
      && group.items.some((anchor) => hasCompatibleSharedSourceEvent(anchor, item)));
    if (shared) {
      shared.items.push(item);
      for (const id of sourceIds) shared.sourceIds.add(id);
      shared.basis = "shared_source";
      continue;
    }
    const restated = groups.find((group) =>
      group.items.some((anchor) => isExplicitSameEventRestatement(anchor, item)));
    if (restated) {
      restated.items.push(item);
      for (const id of sourceIds) restated.sourceIds.add(id);
      restated.basis = "explicit_restatement";
      continue;
    }
    groups.push({ items: [item], sourceIds, basis: "independent_event" });
  }
  return groups.map((group, index) => {
    const memoryIds = unique(group.items.map((item) => item.memory.id));
    const sourceMemoryIds = unique([...group.sourceIds].filter((id) => visibleEvidenceIds.has(id)));
    const states = unique(group.items.map((item) =>
      item.interpretation?.evidence_state ?? classifyEvidenceState(item.memory.content).evidence_state)) as RecallFactState[];
    const times = unique(group.items.flatMap((item) => {
      const point = item.interpretation?.temporal?.event_at
        ?? preciseEventPoint(item.memory.event_at, "memory_event_at")?.event_at;
      return point ? [point] : [];
    }));
    return {
      id: `event:${sourceMemoryIds[0] ?? memoryIds[0] ?? index + 1}`,
      memory_ids: memoryIds,
      source_memory_ids: sourceMemoryIds,
      evidence_states: states,
      event_times: times,
      identity_basis: group.basis,
    };
  });
}

function hasCompatibleSharedSourceEvent(left: RecallItem, right: RecallItem): boolean {
  const leftSubject = eventSubjectKey(left.memory.content);
  const rightSubject = eventSubjectKey(right.memory.content);
  if (leftSubject !== "unspecified" && rightSubject !== "unspecified" && leftSubject !== rightSubject) return false;
  const leftActions = factActionRelations(left.memory.content);
  const rightActions = factActionRelations(right.memory.content);
  if (leftActions.size > 0 && rightActions.size > 0
    && ![...leftActions].some((action) => rightActions.has(action))) return false;
  const leftTime = preciseEventPoint(left.memory.event_at, "memory_event_at")?.event_at;
  const rightTime = preciseEventPoint(right.memory.event_at, "memory_event_at")?.event_at;
  if (leftTime && rightTime && leftTime === rightTime) return true;
  if (!leftTime || !rightTime) {
    return comparableEvidenceText(left.memory.content) === comparableEvidenceText(right.memory.content);
  }
  return !hasDistinctOccurrenceMarkers(left.memory.content, right.memory.content);
}

function hasDistinctOccurrenceMarkers(left: string, right: string): boolean {
  const marker = (value: string): string | undefined => {
    const match = value.match(/\b(?:first|second|third|fourth|morning|afternoon|evening|another|again)\b|第[一二三四1234]次|上午|下午|晚上|另一次|又一次|再次/iu);
    return match?.[0].toLocaleLowerCase();
  };
  const leftMarker = marker(left);
  const rightMarker = marker(right);
  return Boolean(leftMarker && rightMarker && leftMarker !== rightMarker);
}

function eventSourceIds(memory: Memory): Set<string> {
  if (memory.layer === "archival") return new Set([memory.id]);
  const ids = unique([
    ...(memory.archival_ref ? [memory.archival_ref] : []),
    ...(memory.source_event_ids ?? []).filter((id) => id !== memory.id),
  ]);
  return new Set(ids.length > 0 ? ids : [memory.id]);
}

function isExplicitSameEventRestatement(left: RecallItem, right: RecallItem): boolean {
  const leftText = left.memory.content;
  const rightText = right.memory.content;
  if (!hasRestatementSignal(leftText) && !hasRestatementSignal(rightText)) return false;
  if (eventSubjectKey(leftText) !== eventSubjectKey(rightText)) return false;
  const leftActions = factActionRelations(leftText);
  const rightActions = factActionRelations(rightText);
  if (![...leftActions].some((action) => rightActions.has(action))) return false;
  const leftTime = preciseEventPoint(left.memory.event_at, "memory_event_at")?.event_at;
  const rightTime = preciseEventPoint(right.memory.event_at, "memory_event_at")?.event_at;
  if (!leftTime || leftTime !== rightTime) return false;
  const leftTerms = new Set(countIdentityTerms(leftText));
  const sharedTerms = countIdentityTerms(rightText).filter((term) => leftTerms.has(term));
  return sharedTerms.length >= 2;
}

function uncertainEventGroupPairs(items: RecallItem[], groups: RecallEventGroup[]): Array<[number, number]> {
  const groupByMemory = new Map<string, number>();
  groups.forEach((group, index) => group.memory_ids.forEach((id) => groupByMemory.set(id, index)));
  const pairs: Array<[number, number]> = [];
  for (let leftIndex = 0; leftIndex < items.length; leftIndex += 1) {
    const left = items[leftIndex]!;
    const leftGroup = groupByMemory.get(left.memory.id);
    if (leftGroup === undefined) continue;
    for (let rightIndex = leftIndex + 1; rightIndex < items.length; rightIndex += 1) {
      const right = items[rightIndex]!;
      const rightGroup = groupByMemory.get(right.memory.id);
      if (rightGroup === undefined || leftGroup === rightGroup) continue;
      if (!hasCompatibleEventSubjectAndAction(left, right)) continue;
      if (hasDistinctOccurrenceMarkers(left.memory.content, right.memory.content)) continue;
      pairs.push(leftGroup < rightGroup ? [leftGroup, rightGroup] : [rightGroup, leftGroup]);
    }
  }
  return pairs.filter((pair, index) => pairs.findIndex((entry) => entry[0] === pair[0] && entry[1] === pair[1]) === index);
}

function hasCompatibleEventSubjectAndAction(left: RecallItem, right: RecallItem): boolean {
  const leftSubject = eventSubjectKey(left.memory.content);
  const rightSubject = eventSubjectKey(right.memory.content);
  if (leftSubject !== "unspecified" && rightSubject !== "unspecified" && leftSubject !== rightSubject) return false;
  const leftActions = factActionRelations(left.memory.content);
  const rightActions = factActionRelations(right.memory.content);
  return leftActions.size === 0 || rightActions.size === 0
    || [...leftActions].some((action) => rightActions.has(action));
}

function minimumEventCount(groupCount: number, uncertainPairs: Array<[number, number]>): number {
  const parents = Array.from({ length: groupCount }, (_, index) => index);
  const find = (value: number): number => parents[value] === value
    ? value
    : (parents[value] = find(parents[value]!));
  for (const [left, right] of uncertainPairs) {
    const leftRoot = find(left);
    const rightRoot = find(right);
    if (leftRoot !== rightRoot) parents[rightRoot] = leftRoot;
  }
  return new Set(parents.map((_, index) => find(index))).size;
}

function explicitEventCount(items: RecallItem[]): number | undefined {
  const values = unique(items.flatMap((item) => {
    const value = item.memory.content;
    const numeric = value.match(/\b(\d{1,3})\s+(?:separate\s+)?(?:[a-z0-9'-]+\s+){0,3}(?:events?|visits?|trips?|sessions?|workshops?|meetings?|activities)\b/i)?.[1];
    if (numeric) return [numeric];
    const word = value.match(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:separate\s+)?(?:[a-z0-9'-]+\s+){0,3}(?:events?|visits?|trips?|sessions?|workshops?|meetings?|activities)\b/i)?.[1]?.toLowerCase();
    const words: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
    if (word) return [String(words[word])];
    const chinese = value.match(/([一二两三四五六七八九十\d]{1,3})\s*(?:次|场|个)(?:活动|事件|行程|旅行|预约|会议|工作坊)?/u)?.[1];
    if (!chinese) return [];
    const chineseValues: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
    return [String(/^\d+$/.test(chinese) ? Number(chinese) : chineseValues[chinese])];
  }));
  if (values.length !== 1) return undefined;
  const parsed = Number(values[0]);
  return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function hasSourceTimeConflict(items: RecallItem[]): boolean {
  const byId = new Map(items.map((item) => [item.memory.id, item]));
  return items.some((item) => {
    if (item.memory.layer === "archival") return false;
    const direct = preciseEventPoint(item.memory.event_at, "memory_event_at")?.event_at;
    if (!direct) return false;
    return [...eventSourceIds(item.memory)].some((sourceId) => {
      const source = byId.get(sourceId);
      const sourceTime = source && preciseEventPoint(source.memory.event_at, "memory_event_at")?.event_at;
      return Boolean(sourceTime && sourceTime !== direct);
    });
  });
}

function hasRestatementSignal(value: string): boolean {
  return /\b(?:as i (?:said|mentioned)|mentioned (?:earlier|before)|same (?:event|visit|trip|purchase)|to repeat|recounting)\b|(?:如我|我).{0,8}(?:之前|前面|刚才)(?:说|提|讲)(?:过|到)|同一(?:次|场|件)|再次说明|转述/iu.test(value);
}

function eventSubjectKey(value: string): string {
  if (/\b(?:my|our)\s+(?:daughter|son|wife|husband|mother|father|friend|colleague)\b|我的(?:女儿|儿子|妻子|丈夫|妈妈|母亲|爸爸|父亲|朋友|同事)/iu.test(value)) {
    return `related:${comparableEvidenceText(value.match(/\b(?:my|our)\s+(?:daughter|son|wife|husband|mother|father|friend|colleague)\b|我的(?:女儿|儿子|妻子|丈夫|妈妈|母亲|爸爸|父亲|朋友|同事)/iu)?.[0] ?? "other")}`;
  }
  if (/\b(?:i|me|my|we|us|our|the user)\b|我|本人|我们|用户/iu.test(value)) return "user:self";
  return "unspecified";
}

const COUNT_STOP_WORDS = new Set([
  "all", "did", "event", "events", "have", "how", "many", "much", "number", "times", "total",
  "what", "when", "which", "多少", "几次", "总共", "合计", "哪些", "什么", "次数", "数量",
]);

function countIdentityTerms(value: string): string[] {
  return unique(memorySearchTokens(value)
    .map((term) => normalizeEvidenceTerm(term))
    .filter((term) => term.length >= 2 && !COUNT_STOP_WORDS.has(term) && !FACT_ENTITY_STOP_WORDS.has(term)));
}

function temporalGroupId(memory: Memory): string {
  return memory.layer === "archival"
    ? memory.id
    : memory.archival_ref ?? memory.source_event_ids?.find((id) => id !== memory.id) ?? memory.id;
}

function temporalAnchorPriority(item: RecallItem): number {
  if (item.memory.layer === "archival" && item.memory.source.authoritative) return 3;
  if (item.memory.layer === "archival") return 2;
  if (item.memory.archival_ref || (item.memory.source_event_ids?.length ?? 0) > 0) return 1;
  return 0;
}

const SPAN_ENDPOINT_STOP_WORDS = new Set([
  "all", "and", "between", "days", "day", "did", "from", "how", "many", "milestone",
  "milestones", "passed", "the", "to", "what", "when", "之间", "从", "到", "多久", "相隔",
  "经过", "间隔", "里程碑", "多少", "天",
]);

function spanEndpointTerms(query: string): { left: string[]; right: string[] } | undefined {
  const english = query.match(/\bbetween\s+(.{2,80}?)\s+and\s+(.{2,80}?)(?:[?.!,]|$)/i)
    ?? query.match(/\bfrom\s+(.{2,80}?)\s+to\s+(.{2,80}?)(?:[?.!,]|$)/i);
  const chinese = query.match(/(?:从\s*)?(.{2,40}?)\s*(?:到|至|与|和)\s*(.{2,40}?)(?:之间|相隔|间隔|经过|多久|[？?]|$)/u);
  const match = english ?? chinese;
  if (!match) return undefined;
  const left = endpointTerms(match[1]!);
  const right = endpointTerms(match[2]!);
  const shared = new Set(left.filter((term) => right.includes(term)));
  const distinctiveLeft = left.filter((term) => !shared.has(term));
  const distinctiveRight = right.filter((term) => !shared.has(term));
  if (distinctiveLeft.length === 0 || distinctiveRight.length === 0) return undefined;
  return { left: distinctiveLeft, right: distinctiveRight };
}

function endpointTerms(value: string): string[] {
  return unique(memorySearchTokens(value)
    .map((term) => normalizeEvidenceTerm(term))
    .filter((term) => term.length >= 2 && !SPAN_ENDPOINT_STOP_WORDS.has(term)));
}

function resolveSpanEndpoint(
  items: RecallItem[],
  endpoint: string[],
  opposite: string[],
): { groupId: string; point: RecallTemporalPoint } | undefined {
  const matches = items.filter((item) => {
    const searchable = `${item.memory.content} ${JSON.stringify(item.memory.object_json ?? "")}`.toLocaleLowerCase();
    const endpointMatches = endpoint.filter((term) => searchable.includes(term)).length;
    const oppositeMatches = opposite.filter((term) => searchable.includes(term)).length;
    return endpointMatches === endpoint.length && oppositeMatches < opposite.length;
  });
  if (matches.length === 0 || matches.some((item) => !item.interpretation?.temporal)) return undefined;
  const groups = new Map<string, RecallTemporalPoint[]>();
  for (const item of matches) {
    const groupId = temporalGroupId(item.memory);
    const points = groups.get(groupId) ?? [];
    points.push(item.interpretation!.temporal!);
    groups.set(groupId, points);
  }
  if (groups.size !== 1) return undefined;
  const [groupId, points] = [...groups.entries()][0]!;
  const instants = unique(points.map((point) => point.event_at));
  if (instants.length !== 1) return undefined;
  return { groupId, point: points[0]! };
}

function prioritizeDirectEvidenceOverBackground(items: RecallItem[]): RecallItem[] {
  const output = [...items];
  for (let index = 1; index < output.length; index += 1) {
    if (!isDirectEvidenceItem(output[index]!)) continue;
    let target = index;
    while (target > 0 && isBackgroundRecallItem(output[target - 1]!)) target -= 1;
    if (target === index) continue;
    const [evidence] = output.splice(index, 1);
    output.splice(target, 0, evidence!);
  }
  return output;
}

function isDirectEvidenceItem(item: RecallItem): boolean {
  return item.memory.layer === "archival"
    && item.memory.source.authoritative
    && item.reasons.some((reason) => reason.channel === "evidence");
}

function isBackgroundRecallItem(item: RecallItem): boolean {
  if (
    isDirectEvidenceItem(item)
    || memoryRepresentsUser(item.memory)
    || isSupportedAnswerItem(item)
  ) return false;
  if (item.reasons.some((reason) =>
    ["claim", "evidence", "corroboration"].includes(reason.channel))) return false;
  if (item.memory.type === "reference" || item.memory.layer === "procedural") return true;
  return item.reasons.length > 0 && item.reasons.every((reason) =>
    ["related", "recent", "domain"].includes(reason.channel));
}

function isSupportedAnswerItem(item: RecallItem): boolean {
  if (item.memory.layer === "archival" || item.memory.layer === "procedural") return false;
  const hasSource = Boolean(item.memory.archival_ref) || (item.memory.source_event_ids?.length ?? 0) > 0;
  return hasSource && hasDirectRetrievalReason(item);
}

function estimateTokens(items: RecallItem[]): number {
  return items.reduce((sum, item) => sum + recallItemTokens(item), 0);
}

function recallItemContent(item: RecallItem): string {
  return item.excerpt ?? item.memory.content;
}

function recallItemTokens(item: RecallItem): number {
  const evidenceChars = (item.supplemental_evidence ?? [])
    .reduce((sum, evidence) => sum + evidence.excerpt.length, 0);
  return Math.max(1, Math.ceil((recallItemContent(item).length + evidenceChars) / 4));
}

function projectOversizedItems(items: RecallItem[], plan: QueryPlan): RecallItem[] {
  const maxChars = isCompositionalQuery(plan.query) ? 1800 : 2400;
  return items.map((item) => {
    if (item.excerpt || item.memory.content.length <= maxChars) return item;
    return {
      ...item,
      excerpt: buildEvidenceExcerpt(item.memory.content, plan.query, maxChars),
    };
  });
}

function buildEvidenceExcerpt(content: string, query: string, maxChars = 2400): string {
  const compositional = isCompositionalQuery(query);
  const preferUser = prefersUserEvidenceForProjection(query);
  if (content.length <= maxChars && !preferUser) return content;
  const terms = unique(
    (evidenceLexicalQuery(query).toLowerCase().match(/[a-z0-9_]{3,}|[\p{Script=Han}]{2,}/gu) ?? []),
  );
  let segments = content
    .split(/\n(?=(?:User|Assistant|System|Tool):\s)/g)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const sequenceOrdinal = referencedSequenceOrdinal(query);
  const userTurnIndexes = segments
    .map((segment, index) => /^User:\s/i.test(segment) ? index : -1)
    .filter((index) => index >= 0);
  const requestedUserTurnIndex = sequenceOrdinal === null
    ? undefined
    : userTurnIndexes[sequenceOrdinal - 1];
  const requestedAssistantTurn = requestedUserTurnIndex === undefined
    ? undefined
    : segments.slice(requestedUserTurnIndex + 1).find((segment) => /^Assistant:\s/i.test(segment));
  const requestedTurnParts = new Set(
    requestedAssistantTurn ? splitCompositionalSegment(requestedAssistantTurn) : [],
  );
  if (compositional) segments = segments.flatMap(splitCompositionalSegment);
  if (segments.length > 1) {
    let ranked = segments
      .map((segment, index) => ({
        index,
        segment,
        requested: requestedTurnParts.has(segment),
        score: scoreEvidenceSegment(segment, terms, query) + (requestedTurnParts.has(segment) ? 1_000 : 0),
      }))
      .filter((candidate) => candidate.score > 0)
      .sort((left, right) => right.score - left.score || right.index - left.index);

    const userCandidates = ranked.filter((candidate) => /^User:\s/i.test(candidate.segment));
    if (preferUser && userCandidates.length > 0) ranked = userCandidates;
    const selected: Array<{ index: number; text: string }> = [];
    let remaining = maxChars;
    const targetSpan = compositional && !isKinshipAggregateQuery(query) ? 360 : 700;
    const maxSpans = compositional ? 10 : 6;
    for (const candidate of ranked) {
      const separatorLength = selected.length === 0 ? 0 : 5;
      const spanLimit = Math.min(candidate.requested ? 700 : targetSpan, remaining - separatorLength);
      if (spanLimit < 100) break;
      let excerpt = ensureContinuousEvidence(
        candidate.segment,
        bestEvidenceWindow(candidate.segment, terms, spanLimit, query),
        spanLimit,
      );
      if (
        hasIncompleteReference(excerpt)
        && candidate.index > 0
        && evidenceRole(segments[candidate.index - 1]!) === evidenceRole(candidate.segment)
      ) {
        excerpt = precedingEvidenceContext(segments[candidate.index - 1]!, candidate.segment, spanLimit);
      }
      selected.push({ index: candidate.index, text: excerpt });
      remaining -= excerpt.length + separatorLength;
      if (selected.length >= maxSpans) break;
    }
    if (selected.length > 0) {
      const body = selected
        .sort((left, right) => left.index - right.index)
        .map((item) => item.text)
        .join("\n...\n");
      return `...${body}...`;
    }
  }
  return ensureContinuousEvidence(content, bestEvidenceWindow(content, terms, maxChars, query), maxChars);
}

function precedingEvidenceContext(previous: string, current: string, maxChars: number): string {
  if (current.length >= maxChars) return current.slice(0, maxChars);
  const available = maxChars - current.length - 1;
  if (available <= 3) return current;
  const prefix = previous.length <= available ? previous : `...${previous.slice(-(available - 3))}`;
  return `${prefix}\n${current}`;
}

function evidenceRole(value: string): string | undefined {
  return value.match(/^(User|Assistant|System|Tool):\s/i)?.[1]?.toLocaleLowerCase();
}

function ensureContinuousEvidence(source: string, excerpt: string, maxChars: number): string {
  if (!hasIncompleteReference(excerpt) || source.length <= excerpt.length) return excerpt;
  const clean = excerpt.replace(/^\.{3}|\.{3}$/g, "").trim();
  const at = clean ? source.indexOf(clean) : -1;
  if (at < 0) return excerpt;
  const before = source.slice(0, at);
  const sentenceStart = Math.max(
    before.lastIndexOf("。") + 1,
    before.lastIndexOf("！") + 1,
    before.lastIndexOf("？") + 1,
    before.lastIndexOf(". ") + 2,
    before.lastIndexOf("! ") + 2,
    before.lastIndexOf("? ") + 2,
    before.lastIndexOf("\n") + 1,
  );
  const previousEnd = Math.max(0, sentenceStart - 1);
  const prior = source.slice(0, previousEnd);
  const priorStart = Math.max(
    prior.lastIndexOf("。") + 1,
    prior.lastIndexOf("！") + 1,
    prior.lastIndexOf("？") + 1,
    prior.lastIndexOf(". ") + 2,
    prior.lastIndexOf("! ") + 2,
    prior.lastIndexOf("? ") + 2,
    prior.lastIndexOf("\n") + 1,
  );
  const start = priorStart < sentenceStart ? priorStart : sentenceStart;
  const end = Math.min(source.length, start + maxChars);
  const continuous = source.slice(start, end).trim();
  return `${start > 0 ? "..." : ""}${continuous}${end < source.length ? "..." : ""}`;
}

function hasIncompleteReference(value: string): boolean {
  const clean = value.replace(/^\.{3}/, "").trim();
  return /^(?:(?:User|Assistant):\s*)?(?:it|this|that|these|those|there|he|she|they|them|its|his|her|their)\b|^(?:(?:用户|助手)[:：]\s*)?(?:这|那|其|他|她|它|他们|她们|它们|此事|上述|前者|后者)/iu.test(clean);
}

function splitCompositionalSegment(segment: string): string[] {
  if (segment.length <= 520) return [segment];
  const role = segment.match(/^(?:User|Assistant|System|Tool):\s*/i)?.[0] ?? "";
  const body = role ? segment.slice(role.length) : segment;
  const sentences = body
    .split(/(?<=[.!?。！？])\s+(?=[\p{L}\p{N}"'“‘(])/u)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
  if (sentences.length <= 1) return [segment];
  const chunks: string[] = [];
  let current = "";
  for (const sentence of sentences) {
    if (current && current.length + sentence.length + 1 > 520) {
      chunks.push(`${role}${current}`);
      current = sentence;
    } else {
      current = current ? `${current} ${sentence}` : sentence;
    }
  }
  if (current) chunks.push(`${role}${current}`);
  return chunks;
}

function scoreEvidenceSegment(segment: string, terms: string[], query: string): number {
  const lower = segment.toLowerCase();
  let score = terms.reduce(
    (total, term) => total + (lower.includes(term) ? Math.min(term.length, 20) * 10 : 0),
    0,
  );
  const userSegment = /^User:\s/i.test(segment);
  const assistantSegment = /^Assistant:\s/i.test(segment);
  if (prefersUserEvidence(query)) {
    if (userSegment) score += 180;
    if (assistantSegment) score -= 120;
  }
  if (isMoneyQuery(query) && hasMoneySignal(segment)) score += 240;
  if (isAggregateQuery(query) && /\d/.test(segment)) score += 100;
  if (isCompositionalQuery(query) && hasCompletedEventSignal(segment)) score += 200;
  if (isCompositionalQuery(query) && hasFutureSignal(segment) && !hasCompletedEventSignal(segment)) score -= 160;
  if (isTemporalCompositionQuery(query) && hasTemporalSignal(segment)) score += 200;
  const ordinal = referencedOrdinal(query);
  if (ordinal && hasOrdinalMarker(segment, ordinal)) score += 500;
  return score;
}

function bestEvidenceWindow(content: string, terms: string[], maxChars: number, query: string): string {
  if (content.length <= maxChars) return content.trim();
  const lower = content.toLowerCase();
  const maxStart = content.length - maxChars;
  const starts = new Set<number>([0, maxStart]);
  const addAnchor = (position: number): void => {
    starts.add(Math.max(0, Math.min(maxStart, position - Math.floor(maxChars / 3))));
  };
  for (const term of terms) {
    let position = lower.indexOf(term);
    let occurrences = 0;
    while (position >= 0 && occurrences < 32 && starts.size < 256) {
      addAnchor(position);
      position = lower.indexOf(term, position + term.length);
      occurrences += 1;
    }
  }
  if (isMoneyQuery(query)) {
    for (const match of content.matchAll(/(?:[$€£¥]\s*\d|\d[\d,.]*\s*(?:dollars?|yuan|euros?|pounds?))/gi)) {
      addAnchor(match.index);
    }
  }
  if (isCompositionalQuery(query)) {
    for (const match of content.matchAll(/\b(?:attended|went|visited|bought|purchased|assembled|sold|fixed|repaired|serviced|baked|finished|completed|received|submitted|flew|stayed|spent|paid|earned|started|began|rearranged|replaced|viewed|participated|volunteered|graduated|enrolled|studied|subscribed|gave birth|was born)\b/gi)) {
      addAnchor(match.index);
    }
  }
  const ordinal = referencedOrdinal(query);
  if (ordinal) {
    for (const match of content.matchAll(/(?:^|\b)(\d+)\s*[.)\]:-]/g)) {
      if (match[1] !== ordinal) continue;
      addAnchor(match.index);
    }
  }
  if (isTemporalCompositionQuery(query)) {
    for (const match of content.matchAll(/\b(?:20\d{2}(?:[-/.]\d{1,2}){0,2}|January|February|March|April|May|June|July|August|September|October|November|December|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|today|yesterday|last week|last month|last weekend|\d+\s+(?:days?|weeks?|months?|years?)\s+ago)\b/gi)) {
      addAnchor(match.index);
    }
  }
  let bestStart = 0;
  let bestScore = -Infinity;
  for (const start of starts) {
    const window = content.slice(start, start + maxChars);
    const windowLower = window.toLowerCase();
    let score = terms.reduce(
      (total, term) => total + (windowLower.includes(term) ? Math.min(term.length, 20) * 10 : 0),
      0,
    );
    if (isMoneyQuery(query) && hasMoneySignal(window)) score += 240;
    if (isAggregateQuery(query) && /\d/.test(window)) score += 100;
    if (isCompositionalQuery(query) && hasCompletedEventSignal(window)) score += 200;
    if (isCompositionalQuery(query) && hasFutureSignal(window) && !hasCompletedEventSignal(window)) score -= 160;
    if (isTemporalCompositionQuery(query) && hasTemporalSignal(window)) score += 200;
    if (score > bestScore || (score === bestScore && start < bestStart)) {
      bestStart = start;
      bestScore = score;
    }
  }
  const body = content.slice(bestStart, bestStart + maxChars).trim();
  return `${bestStart > 0 ? "..." : ""}${body}${bestStart + maxChars < content.length ? "..." : ""}`;
}

function referencedSequenceOrdinal(query: string): number | null {
  const words = ["first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth"];
  const match = query.match(/\b(first|second|third|fourth|fifth|sixth|seventh|eighth|ninth|tenth)\b/i);
  return match ? words.indexOf(match[1]!.toLowerCase()) + 1 : null;
}

function referencedOrdinal(query: string): string | null {
  return query.match(/\b(\d+)(?:st|nd|rd|th)\b/i)?.[1]
    ?? query.match(/\b(?:number|item|parameter|entry)\s+#?(\d+)\b/i)?.[1]
    ?? null;
}

function hasOrdinalMarker(text: string, ordinal: string): boolean {
  for (const match of text.matchAll(/(?:^|\b)(\d+)\s*[.)\]:-]/g)) {
    if (match[1] === ordinal) return true;
  }
  return false;
}

function prefersUserEvidence(query: string): boolean {
  const asksAboutSelf = /我|我的|本人|自己|\b(?:i|me|my|mine|we|us|our|ours)\b/i.test(query);
  if (!asksAboutSelf) return false;
  return !asksAboutAssistantEvidence(query);
}

function prefersUserEvidenceForProjection(query: string): boolean {
  return prefersUserEvidence(query)
    || (isMoneyQuery(query) && !asksAboutAssistantEvidence(query));
}

function asksAboutAssistantEvidence(query: string): boolean {
  return /(?:你|您).{0,24}(?:说|告诉|提供|推荐|建议|列出|分配|解释)|\b(?:you|your)\b.{0,50}\b(?:said|told|provided|recommended|suggested|listed|allocated|gave|called|described|explained)\b|\b(?:our|the) previous (?:chat|conversation)\b/i.test(query);
}

function isMoneyQuery(query: string): boolean {
  return /\b(?:how much|total money|spent|spend|cost|expenses?|cashback|discount|save|price|fare|made from)\b|花了多少|总金额|总费用|多少钱|成本|返现|折扣|节省/i.test(query);
}

function hasMoneySignal(content: string): boolean {
  return /(?:[$€£¥]\s*\d|\d[\d,.]*\s*(?:dollars?|yuan|euros?|pounds?|元))/i.test(content);
}

function hasCompletedEventSignal(content: string): boolean {
  return /\b(?:attended|went|visited|bought|purchased|assembled|sold|fixed|repaired|serviced|baked|finished|completed|received|submitted|flew|stayed|spent|paid|earned|started|began|rearranged|replaced|viewed|participated|volunteered|graduated|enrolled|studied|subscribed|gave birth|was born)\b|参加了|去了|参观了|买了|组装了|卖了|修了|烤了|完成了|收到了|提交了|乘坐了|花了|开始了|毕业|出生/i.test(content);
}

function hasFutureSignal(content: string): boolean {
  return /\b(?:plan(?:ning)? to|want to|would like to|considering|thinking of|recommend(?:ed|ation)?|suggest(?:ed|ion)?|upcoming|might|may)\b|计划|打算|想要|考虑|推荐|建议|可能/i.test(content);
}

function hasTemporalSignal(content: string): boolean {
  return /\b(?:20\d{2}(?:[-/.]\d{1,2}){0,2}|January|February|March|April|May|June|July|August|September|October|November|December|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday|today|yesterday|last week|last month|last weekend|\d+\s+(?:days?|weeks?|months?|years?)\s+ago)\b|今天|昨天|上周|上个月|周末|\d{1,2}月\d{1,2}日/i.test(content);
}

function isKinshipAggregateQuery(query: string): boolean {
  return isAggregateQuery(query)
    && /\b(?:siblings?|brothers?|sisters?)\b|兄弟姐妹|手足/i.test(query);
}
function isAggregateQuery(query: string): boolean {
  return /\b(?:how many|how much|total|sum|all|before|after|between|combined|altogether)\b|多少|总共|合计|之前|之后|之间/i.test(query);
}

function isTemporalCompositionQuery(query: string): boolean {
  return /\b(?:order|earliest|latest|how long|how old\b.{0,40}\bwhen|how many (?:days|weeks|months|years)|days? passed|weeks? (?:ago|had passed)|when did i|which\b.{0,80}\bfirst|what\b.{0,80}\bfirst|most recently|from earliest|starting from the earliest|compared to)\b|顺序|最早|最晚|多久|多大.{0,20}时|相隔|经过|早到晚|先后|哪个.{0,20}先/i.test(query);
}

function isCompositionalQuery(query: string): boolean {
  return isAggregateQuery(query)
    || isTemporalCompositionQuery(query)
    || referencedOrdinal(query) !== null
    || referencedSequenceOrdinal(query) !== null;
}

function evidenceSlotLimit(plan: QueryPlan): number {
  const ratio = isCompositionalQuery(plan.query) ? 0.5 : 0.2;
  return Math.max(1, Math.min(10, Math.floor(plan.max_results * ratio)));
}

function uniqueMemories(memories: Memory[]): Memory[] {
  const seen = new Set<string>();
  return memories.filter((memory) => {
    if (seen.has(memory.id)) return false;
    seen.add(memory.id);
    return true;
  });
}

function uniqueRejections(rejections: RecallRejection[]): RecallRejection[] {
  const seen = new Set<string>();
  return rejections.filter((rejection) => {
    const key = `${rejection.memory_id}:${rejection.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function unique(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function round(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}
