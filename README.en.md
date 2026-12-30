# Nemos Memory

[中文](README.md)

**A local-first, evidence-backed long-term memory engine that understands how facts change.**

Nemos Memory is built for AI assistants, agents, companion applications, and personal knowledge tools. Instead of merely storing chat fragments, it organizes source events, derived memories, current facts, historical versions, temporal relationships, and provenance into a maintainable memory system.

It ships as an embedded TypeScript SDK backed by local SQLite. Applications can integrate it without deploying a separate vector database or memory server.

> Current local source version: `0.7.5-alpha.38`; it has not been published. Core ingestion, fact evolution, recall, correction, invalidation, and export flows are available. APIs may still change before the stable release. The experimental features below default to off and do not change ordinary recall, temporal answers, or bounded `event_count`. The package remains `private`.

`features.extractionConcurrency` defaults to `3` for long-content chunk extraction. A custom model function must support concurrent calls; if it uses shared mutable state internally, set `extractionConcurrency` to `1` to restore serial extraction.

### Real-world event shadow (experimental)

The default is equivalent to `features.realWorldEvents.mode: "off"`: the SDK writes no event observations or projections, and the existing five memory layers and reader behavior remain unchanged. In explicit `shadow` mode, the SDK records source observations after the existing write succeeds. Alpha.30 uses the local extractor by default: it retains controlled English and Chinese event candidates and adds source-locatable subjects, predicates, objects, quantities, and date expressions without another model request:

```typescript
const nemos = new Nemos({
  // Existing storage, llm, and embedding configuration stays unchanged.
  features: {
    realWorldEvents: {
      mode: "shadow",
      resolverVersion: "identity-shadow-v2",
    },
  },
});
```

LLM extraction must be enabled explicitly. When `provider` is omitted, the SDK reuses its configured LLM; an isolated provider may also be supplied:

```typescript
features: {
  realWorldEvents: {
    mode: "shadow",
    semanticExtraction: { mode: "llm" },
  },
}
```

Model output is treated as untrusted input. Every evidence value must match one unique archival substring or its supplied offsets exactly; the subject, objects, predicate, quantity, and `time_text` must also be supported directly by that evidence. A model cannot inject a date absent from the source. Today/yesterday and their Chinese equivalents are anchored only to the memory's `event_at` or `valid_at`; `created_at` is never used as event time. Provider failure retains locally controlled candidates and records diagnostics, but enabling the LLM makes the shadow write wait for the provider, so the host remains responsible for timeout, cost, and data-transfer policy.

**Time and identity gates (alpha.38).** With event shadow enabled, new sources use `temporal-v1`, which separates a grounded action from its time. A same-action time quote that is unresolved or ambiguous can leave the action intact with unknown time. A date belonging to a different action cannot be borrowed, and a rescheduled date is not when the rescheduling occurred. Conditions or uncertain claims are not projected as completed facts. Published `overlap-v2` sources keep their original replay rules; no historical projection is migrated. The additional `semanticIdentity` gate is off by default. `{ mode: "diagnostic" }` records local gate reasons without a model call. `{ mode: "llm" }` also requires LLM extraction and only reviews eligible unresolved pairs within a budget (one pair per write by default, capped at four). A shared subject, predicate, or source alone does not establish identity. Review does not override authorization or hard conflicts and does not merge events automatically.

**Optional occurrence review (alpha.38).** In `new Nemos()`, set
`features.realWorldEvents.semanticExtraction.stateReview` to
`{ mode: "llm", provider: reviewer, timeoutMs: 300 }` alongside shadow mode and
LLM extraction. Omit the review provider to reuse the extraction provider in a
separate request, or use `{ mode: "custom", review }` with a `ShadowStateReviewer`.
Omitting `stateReview` or setting `{ mode: "off" }` makes no additional calls.
Only source/proposal conflicts are reviewed (two per source at most, 600 ms per
review by default, capped at 2 seconds). Review cannot override source evidence;
an unresolved candidate is not projected. The original extraction prompt,
sensitive-data opt-in, historical replay and ordinary recall are unchanged.

For an offline check, have a mock extractor propose `completed` for
`At noon, Mira did not polish brass.` and a mock reviewer return
`{"state":"negated","cue":"did not"}`. Ingest with `skipAnalysis: true`, then
inspect `state_source_*`, `state_proposal_*` and `state_review_*` in
`nemos.realWorldEventShadow().diagnose(access).semantic_extractions` using
trusted host access. Compare with a run that omits `stateReview`.

Shadow data lives in `real_world_*` storage separate from the five memory layers. Alpha.30 can write candidate `RealWorldEvent` projections, revisions, observation memberships, extraction diagnostics, and same-partition identity assessments. An assessment only reports `same`, `possible`, or `distinct`; it never performs an automatic merge. First-person references resolve only to the current user; other named entities remain provisional and ambiguous pronouns remain ambiguous. Entity IDs are partitioned by tenant, user, scope, and visibility. Records retain source-fragment offsets and structured metadata without copying memory content, and a projection is not a claim of externally verified truth. Forgotten or inactive observed sources are logically retracted and their active memberships are closed.

`nemos.realWorldEventShadow()` is available only in `mode: "shadow"` and returns an isolated experimental audit surface. `diagnose(access)` reads one authorized partition; `merge(access, ids, options)`, `split(access, id, groups, options)`, and `revert(access, operationId, options)` perform explicit reversible mutations using idempotency keys, expected revisions, operation manifests, and storage transactions. For example:

```typescript
const events = nemos.realWorldEventShadow();
const snapshot = events.diagnose(access); // access comes from the trusted host authorization layer

const operation = events.merge(access, [leftId, rightId], {
  idempotencyKey: "review-merge-001",
  reason: "A reviewer confirmed that both candidates describe one occurrence.",
  expectedRevisions: { [leftId]: 1, [rightId]: 1 },
});

events.revert(access, operation.id, {
  idempotencyKey: "review-revert-001",
  reason: "A later review reversed the merge.",
  expectedRevisions: currentRevisions,
});
```

Both `access` and the namespace context passed to the low-level `extractSemanticEventCandidates(memory, { tenantId, userId })` API must be constructed from trusted host authentication state. Client-asserted tenant, user, scope, or visibility values are not authorization credentials. Neither the local rules nor the structured model channel is a general event-understanding system: coreference, complex time zones, cross-sentence events, automatic merge, complete deletion closure, relationship projection, replay, statistics, a production reader, multi-instance concurrency, and fault-injection acceptance remain incomplete.

`mode: "read"` remains a reserved value with no read capability. Internal tables, projection formats, extraction, and audit APIs may change; applications should remain on `off` or use `shadow` only for controlled inspection.

### Key evidence shadow (experimental)

This feature is off by default. Set `features.keyEvidenceShadow: { enabled: true }`, call `recall()`, and pass the original returned `packet` to `user.recallKeyEvidenceShadow(packet)` on the same `UserMemory` handle. The call only inspects source text authorized by that recall, checks visibility and retraction again at read time, and neither changes recall or ranking nor calls a model.

- **Default (`strategy: "legacy"`):** `recallKeyEvidenceShadow(packet)` retains the alpha.37 prefix scan, candidate selection, ranking, and result fields (`status`, `intent`, `evidence`, `coverage`, and `budget`). Legacy `covered` means that the selected excerpts satisfy that selector's lexical and requested signal checks. It is not confirmation of the answer or facts.
- **Explicit `strategy: "enhanced"`:** call `user.recallKeyEvidenceShadow(packet, { strategy: "enhanced" })` to enable windowed scanning, weak leads, update annotations, and diagnostics. Each call uses just one strategy under its existing budget; it does not rescan automatically with the other one.
- `evidence` contains source quotes that met the evidence threshold. `weakEvidence` contains leads with `confidence: "low"`, verbatim text, source IDs, and half-open UTF-16 offsets. Leads can come from lexical and value signals, adjacent sentences in the same paragraph, or compatibility matches that still pass the current safety checks. They use only the budget left after confirmed evidence, do not count toward `coverage.matched`, and produce `partial`, not `covered`, when returned alone.
- Knowledge updates are evidence annotations only. An explicit update query can return quoted before/after values in `update.transitions` when they bind to the same subject, field, and measurement basis. Missing or conflicting support does not establish a new value. Weak leads never generate transitions, and the result does not write memories or change stored facts.

## Why Nemos Memory

Vector similarity can find related text, but long-term memory must answer harder questions:

- Where does the user live now, rather than where they used to live?
- Which source statement supports a conclusion?
- Should conflicting statements supersede each other, coexist as history, or await resolution?
- Can jokes, quotations, role-play, and third-party claims be kept out of personal facts?
- Are users and contexts genuinely isolated?
- What happens to dependent memories after a correction or deletion?

Nemos Memory separates what happened from what the system currently believes. Recall results retain provenance, time, and selection reasons.

## Core capabilities

| Capability | How Nemos Memory handles it |
|---|---|
| Five memory layers | Archival evidence, episodes, general knowledge, personal facts, and procedures |
| Evidence-belief separation | Immutable source events with traceable derived memories |
| Fact evolution | Stable `claim_key`, valid time, and event order preserve current and historical values |
| Conflict and correction | Confirmation, supersession, dispute, correction, invalidation, and reversible identity merge/split |
| Controlled recall | Structured facts, full text, vectors, entities, time, and bounded evidence fallback |
| Long-term retention | Persisted salience, evidence count, and coverage suppress stale trivia |
| Namespaces and sensitivity | `tenantId` and `userId` namespaces plus scope and sensitivity filters; authentication and authorization remain the host application's responsibility |
| Local deployment | SQLite by default, optional vectors, and no required resident service |
| Explainability | Provenance, recall reasons, and traces for candidate, filter, and ranking inspection |
| Data control | Correction, invalidation, deletion of non-archival derived memories, and JSON-LD / Markdown export |

## How it works

```text
User input
   ↓
Immutable source archive
   ↓
Extract → normalize → reconcile facts → link provenance
   ↓
Five memory layers + fact versions + time and provenance
   ↓
Query planning → multi-channel recall → boundary filters → ranking and explanation
```

A new fact value does not erase the old record. Nemos Memory retains history and returns only the active value by default. An older event that finishes asynchronous extraction late cannot overwrite a newer fact.

## Formal evaluation

`0.7.5-alpha.17` completed a full 500-question, five-product LongMemEval comparison under identical conditions. Every system completed all 500 questions with zero generation or judge errors. Nemos Memory ranked first with **89.8%** overall accuracy. This result belongs to the historical alpha.17 evaluation run. The current local `0.7.5-alpha.30` source has not been rerun under the same paid protocol, so the earlier score must not be relabeled as a current-source result.

| Product | Overall accuracy | Six-task macro average | Abstention accuracy | End-to-end P50 |
|---|---:|---:|---:|---:|
| **Nemos Memory** | **89.8%** | **91.2%** | **96.7%** | 94.6 s |
| Hindsight | 79.2% | 78.0% | 96.7% | 29.6 s |
| Mem0 OSS | 74.6% | 80.8% | 93.3% | 36.8 s |
| Graphiti OSS | 60.0% | 63.5% | 96.7% | 74.1 s |
| LangMem | 52.0% | 56.4% | 93.3% | 18.9 s |

| Nemos Memory task type | Accuracy |
|---|---:|
| Single-session user facts | 97.1% |
| Single-session preferences | 90.0% |
| Single-session assistant statements | 96.4% |
| Multi-session | 82.7% |
| Temporal reasoning | 88.7% |
| Knowledge update | 92.3% |

The run used the LongMemEval `oracle` dataset variant, Top-20 recall, the shared external reader `gpt-5.6-terra`, and the official judge model `gpt-4o-2024-08-06`. The track evaluates recalled memory facts without using each product's own agent answerer, so the result measures the ingestion, recall, and evidence-use pipeline rather than complete application intelligence.

Nemos Memory recalled at least one answer source for all 469 traceable questions and recalled every answer source in 94.9% of them. Its isolated search latency was P50 378 ms and P95 640 ms. The clearest engineering weakness is end-to-end ingestion and generation time; an accuracy lead does not imply that the complete product experience already leads.

This is not directly comparable with the public LongMemEval leaderboard because the `oracle` variant and shared external reader define a separate track. [Mem0](https://github.com/mem0ai/mem0), [LangMem](https://github.com/langchain-ai/langmem), [Graphiti](https://github.com/getzep/graphiti), and [Hindsight](https://github.com/vectorize-io/hindsight) were rerun here with the same data, models, parameters, and judging protocol; the numbers apply only to this reproducible protocol.

## Install

Node.js 20 or later is required. The current release is integrated from source:

```powershell
git clone https://github.com/mmlong818/nemos-memory.git
cd nemos-memory
npm install
npm run build
```

This builds the current `main` source by default. Run `git checkout <matching-tag>` before installing dependencies only when reproducing an existing release snapshot.

The current `package.json` is `private: true`, so do not run `npm install @nemos/sdk`. After completing the build above, install the package from the local repository root into another TypeScript project. Replace the placeholder with the absolute path to the `nemos-memory` repository containing `package.json`, keeping the quotes:

```powershell
npm install "<nemos-memory-repository-root>"
```

The installed package name remains `@nemos/sdk`; its runtime and type entries are `dist/index.js` and `dist/index.d.ts`.

## Quick start

```typescript
import { Nemos } from "@nemos/sdk";

const nemos = new Nemos({
  storage: { type: "sqlite", path: "./nemos.db" },
  llm: {
    provider: "openai",
    apiKey: process.env.OPENAI_API_KEY!,
  },
  embedding: {
    provider: "openai",
    apiKey: process.env.OPENAI_API_KEY!,
  },
});

const memory = nemos.forUser("user-001");

await memory.ingest("I recently moved to Fuzhou and started cycling to work.", {
  scenario: "chat",
  contentDate: "2026-07-25",
});

const packet = await memory.recall("Where do I currently live?");
for (const item of packet.items) {
  console.log(item.memory.content, item.reasons);
}

await nemos.close();
```

If you omit `llm.model`, the defaults are `claude-fable-5-2` for Anthropic, `gpt-6.3-astra` for OpenAI, and `glm-5.4` for Zhipu. Check pricing and data retention requirements before upgrading. Anthropic [requires 30-day data retention for Fable 5.2](https://platform.claude.com/docs/en/models/fable-5-2/overview). To pin a different model, set `llm.model`. You can also use a custom provider.

Embeddings are optional. Structured, full-text, and temporal retrieval remain available without them. Full-text search segments Chinese and Japanese text with Node's built-in `Intl.Segmenter` (no extra dependency), so "验收" matches "交付验收标准". Existing databases rebuild their FTS index once on first open.

### Structured recall results

When a query explicitly asks about a recommendation, intention, plan, completion, cancellation, negation, or another supported fact state; asks for an earliest, latest, ordered, or span relationship; or asks how many times a supported action or event occurred, `recall()` can add local structured interpretation to the ordinary evidence packet:

```typescript
const packet = await memory.recall("How long was it from Orion kickoff to release?", {
  maxResults: 8,
  maxTokens: 1800,
});

console.log(packet.query_plan.requested_fact_state); // Present only for an explicit state request
console.log(packet.query_plan.temporal_relation);    // "span"
console.log(packet.items[0]?.interpretation);        // Evidence state and available event time
console.log(packet.temporal_answer);                 // exact, partial, or ambiguous

const countPacket = await memory.recall("How many Atlas workshops did I attend?", {
  maxResults: 8,
  maxTokens: 1800,
});

console.log(countPacket.query_plan.event_count_requested); // true
console.log(countPacket.event_count);                       // exact, lower_bound, or ambiguous
```

These fields are deterministic local interpretations of the **evidence recalled for this request**. They are not external fact verification and are not a final natural-language answer independent of the packet. State recognition currently uses a bounded set of explicit English and Chinese expressions. `requested_fact_state` describes what the query asks for, while `interpretation.evidence_state` describes what one evidence item states; consumers must not treat them as the same value. Temporal interpretation uses a memory's consistent `event_at`, or a consistent `event_at` from its traceable source event. Ingestion time, month-only values, conflicting dates, and missing dates are not presented as precise event times.

`temporal_answer.certainty` only reports whether the returned packet supports the requested structured operation. A relevant memory may be absent from retrieval, filtered by access or sensitivity rules, truncated by `maxResults` / `maxTokens`, fail unique endpoint binding, tie with an independent event at the same time, or carry conflicting source dates. In those cases the answer can be `partial` or `ambiguous`, with `selected_memory_id`, `start`, `end`, or `span_days` omitted. Check `certainty` before consuming optional fields, and inspect `items`, `query_plan`, and `explainRecall()` when an audit trail is required. `getRelevantContext()` continues to render the original or query-projected evidence text; it does not write structured interpretation back into memory content.

`event_count` groups only evidence in the bounded recalled packet that matches the queried subject, action, and fact state; it is not a database-wide count. Archival and derived evidence for the same source event form one group. Occurrences with distinct precise times or explicit occurrence markers remain separate, and cross-source evidence is merged only when it explicitly signals a restatement with sufficiently matching subject, action, time, and identity. Plans, recommendations, negated events, and mismatched third-party events do not enter a completed-event count.

Consumers must check `event_count.certainty` first. Only `exact` exposes `value`. A result-count, token-budget, or candidate-channel boundary produces `lower_bound`. Conflicting time or unresolved event identity produces `ambiguous`, with conservative `lower_bound`, optional `upper_bound`, and `ambiguity_reasons`. Missing dates are not merged merely because evidence came from the same conversation. For an incomplete projected excerpt beginning with a reference, the SDK may recover authoritative source context only inside the current tenant/user namespace after visibility and normal evidence-admission checks, records that source in `excerpt_source_memory_id`, and still applies `maxTokens`. Recovery does not rewrite stored memory. Structured counts neither verify external facts nor prove that unrecalled events do not exist.

### Archival embedding integrity

`checkEmbeddingIntegrity()` and `repairEmbeddingIntegrity()` inspect vectors for `archival` records only; they do not scan or rewrite derived memories. Health is evaluated against the current embedding provider's `modelId` and dimension. A missing vector or metadata mismatch is reported as `degraded`; no embedding provider is reported as `disabled`. Inactive archival records may be reported but are not repaired.

```typescript
const nemos = new Nemos({
  storage: { type: "sqlite", path: "./nemos.db" },
  llm: llmConfig,
  embedding: embeddingConfig,
  features: {
    integrity: {
      autoRepair: false,
      maxAutoRepairAttempts: 0,
      startupRepairLimit: 25,
      repairLimit: 25,
    },
  },
});

const memory = nemos.forUser(authenticatedUserId);
const report = memory.checkEmbeddingIntegrity({ limit: 25 });
const repaired = await memory.repairEmbeddingIntegrity({ limit: 25 });
```

Methods on `memory` are limited to the current tenant/user namespace. The same methods on `nemos` cover the configured tenant. `checkEmbeddingIntegrity()` itself is read-only, but the SDK starts bounded automatic repair during construction by default. Set `features.integrity.autoRepair: false` before opening the database when the process must inspect without startup repair. `maxAutoRepairAttempts: 0` also disables automatic startup retries; it does not disable an explicit `repairEmbeddingIntegrity()` call.

`startupRepairLimit` and `repairLimit` both default to 25. A `limit` must be a positive integer; values above 100 run as 100. With an embedding provider, a check summarizes every archival record in the namespace, including inactive records, so `checked` can exceed `limit`; the limit bounds only returned gap details and actual vector gaps attempted by that repair call. SQLite processes gaps in stable archival `created_at` and ID order, while in-memory storage uses event sequence and event ID. Healthy old records do not consume the limit or starve a later gap. Without a provider, vector compatibility cannot be evaluated and `limit` bounds the archival candidates reported as `disabled`. Integrity state and repair leases are keyed by `tenantId + userId + eventId`; the persisted SQLite lease prevents concurrent SDK instances from embedding the same gap twice. Repair candidates are active archival records only, and vectors are generated only when missing or mismatched with the current provider model/dimension. Repair does not rerun LLM extraction and neither rewrites nor counts matching healthy vectors. With `embedding: { provider: "none" }`, full-text, structured, and temporal retrieval remain available.

Integrity checking and self-repair currently cover `archival` records only. The normal extraction path prepares checkpointed derived vectors before publishing derived records. Explicit non-archival structured writes retain the existing best-effort vector behavior and remain outside this scan and automatic-repair scope.

## Multi-user integration and data boundaries

In a multi-user platform, authenticate the caller and authorize tenant membership in the host application first. Pass only the stable `userId` and `tenantId` established by that trusted server-side context; do not trust either identifier directly from a client request. Set `tenantId` on `Nemos` and pass the authenticated `userId` to `forUser()`:

```typescript
const nemos = new Nemos({
  tenantId: authenticatedTenantId,
  storage: { type: "sqlite", path: "./nemos.db" },
  llm: llmConfig,
});

const memory = nemos.forUser(authenticatedUserId);
```

`scope` filters retrieval and business context within a user's namespace, for example `global` or `project:maolab`. It is not an ACL and does not replace authentication, tenant-membership checks, or resource authorization. Enforce those controls before entering the SDK.

`forget(memoryId)` removes only deletable, non-`archival` derived memory and related indexes in the current user's namespace. Immutable `archival` source evidence remains available for provenance. The public SDK currently has no `burn` or `purge` API, so `forget()` must not be represented as physical erasure of all user data. Whole-user deletion, storage-media erasure, and legal-retention policies require a separately designed and verified host-application lifecycle.

## Main APIs

| API | Purpose |
|---|---|
| `ingest(content, options)` | Archive source content and extract derived memories |
| `recall(query, options)` | Return a memory packet with provenance and selection reasons |
| `getRelevantContext(query)` | Build prompt-ready memory context |
| `write(input)` | Write an explicit structured memory |
| `correct(memoryId, correction)` | Correct a fact and propagate the change |
| `invalidate(memoryId, reason)` | Explicitly invalidate a memory |
| `resolveDispute(claimKey, winnerId)` | Resolve conflicting facts |
| `forget(memoryId)` | Remove deletable non-archival derived memory and related indexes; preserve `archival` source evidence |
| `export(format)` | Export JSON-LD or Markdown |
| `explainRecall(traceId)` | Inspect recall channels, filtering, and ranking |
| `checkEmbeddingIntegrity(options)` | Read archival-vector health for the current user |
| `repairEmbeddingIntegrity(options)` | Bounded repair of missing or mismatched archival vectors for the current user |

## Documentation and development

- [Architecture](docs/architecture.md): data flow, memory layers, fact evolution, recall, and storage.
- [TypeScript SDK API](docs/sdk-api.en.md): setup, ingestion, recall, and data operation examples.

Run the complete check from the repository root:

```powershell
npm run check
```

## License

[PolyForm Noncommercial 1.0.0](LICENSE). Non-commercial use, modification, and distribution are allowed; commercial use requires a separate license.
