# @nemos/sdk

[中文](README.md)

An embedded TypeScript long-term memory engine backed by local SQLite. It is designed for AI assistants, agents, knowledge tools, and other applications that need durable cross-session memory.

## Install

The package has not been published to the npm registry. Install and build it from the repository root:

```powershell
git clone https://github.com/mmlong818/nemos-memory.git
cd nemos-memory
npm install
npm run build
```

This builds the current `main` source by default. Run `git checkout <matching-tag>` before installing dependencies only when reproducing an existing release snapshot.

After building, install it from the local repository root into another TypeScript project. Replace the placeholder with the absolute path to the `nemos-memory` repository containing `package.json`, keeping the quotes:

```powershell
npm install "<nemos-memory-repository-root>"
```

The installed package name is `@nemos/sdk`; its runtime and type entries are `dist/index.js` and `dist/index.d.ts`.

## Initialize

```typescript
import { Nemos } from "@nemos/sdk";

const nemos = new Nemos({
  storage: { type: "sqlite", path: "./nemos.db" },
  llm: { provider: "openai", apiKey: process.env.OPENAI_API_KEY! },
  embedding: { provider: "openai", apiKey: process.env.OPENAI_API_KEY! },
});

const user = nemos.forUser("user-001");
```

Use `{ type: "memory" }` for temporary in-memory storage. Embeddings are optional. Anthropic, OpenAI, Zhipu, and custom LLM providers are supported.

Multi-user platforms must authenticate the caller and authorize tenant membership in the host application first. Pass the stable `tenantId` established by that trusted server-side context to `Nemos`, and pass the trusted `userId` to `forUser()`; do not trust either identifier directly from a client request. `scope` only filters retrieval and business context within a user's namespace. It is not an ACL and cannot replace authentication, tenant-membership checks, or resource authorization.

## Ingest and recall

```typescript
await user.ingest("I currently live in Fuzhou.", {
  scenario: "chat",
  contentDate: "2026-07-25",
});

const packet = await user.recall("Where do I currently live?", {
  maxResults: 8,
  maxTokens: 1200,
});

if (packet.reliable) {
  for (const item of packet.items) {
    console.log(item.memory.content);
    console.log(item.reasons);
  }
}
```

`recall()` returns a structured `MemoryPacket`. `search()` provides a backward-compatible array view, `getRelevantContext()` builds prompt-ready context, and `explainRecall()` exposes the recall trace.

For explicit event-occurrence questions, `MemoryPacket.event_count` provides a deterministic count. It is enabled only by an explicit occurrence count or an event-type quantity; money, distance, duration, frequency, and ordinary object quantities do not enable it. Counting uses only final `items` that passed visibility, result-count, and token budgets. Insufficient evidence produces `lower_bound` or `ambiguous`, never an exact zero inferred from missing evidence.

Event counting accepts completed evidence only. Plans, recommendations, intentions, negations, cancellations, and unknown states do not contribute to the count or its lower bound. Different narratives are not assumed to be independent events merely because their wording differs; only strong independence evidence such as an explicit quantity or distinct occurrence markers may raise the trusted lower bound. Unparsed cutoff anchors such as `before`, `by`, or `as of`, and evidence that cannot be bound to a parsed range, produce `unresolved_time_scope`, an ambiguous result, and no speculative positive lower bound.

When reader text contains an unresolved reference and the caller may read its same-source original, minimal continuous context is returned separately in `RecallItem.supplemental_evidence`. The original reader set is locked first under `maxResults` and `maxTokens`; only remaining tokens may be used for supplemental context. If it does not fit, supplementation alone is skipped, without deleting, replacing, or displacing any original evidence. A supplement preserves `source_memory_id`, does not overwrite an existing `excerpt`, and counts toward `estimated_tokens`. Unauthorized or over-budget sources are not exposed through supplemental evidence or event-count source lists.

### Time retrieval

When `now` in `recall(query, { now })` includes an explicit UTC offset (such as `+08:00`), "today" and "yesterday" use calendar days at that fixed offset. An offset-free or omitted `now` defaults to UTC, independently of the host timezone. IANA timezones and daylight saving time (DST) are not inferred.

`timeRange.from` / `timeRange.to` accept ISO 8601 timestamps with offsets. Comparisons use epoch time, so different offset representations of the same epoch are equivalent.

## Explicit structured facts

```typescript
const fact = await user.write({
  layer: "personal_semantic",
  content: "The user currently lives in Fuzhou",
  source: {
    authoritative: false,
    origin: "user-statement",
    chain_depth: 1,
  },
  subject: "user:self",
  predicate: "residence.current",
  object: "Fuzhou",
  trustTier: 1,
  utteranceMode: "literal",
  validFrom: "2026-07-25",
});

await user.correct(fact.id, {
  content: "Correction: I currently live in Shanghai",
  object: "Shanghai",
});
```

Facts converge through stable `claim_key` identity. A new value does not overwrite history; valid time and belief state determine the current version. Each record also persists `salience`, `evidence_coverage`, and `evidence_count` for explainable long-term admission.

## Background ingestion

```typescript
const handle = await user.ingest(largeText, {
  mode: "background",
  scenario: "doc-research",
});

const status = await user.getIngestStatus(handle.id);
```

The raw archival event is committed synchronously. Extraction, normalization, linking, and commit share one persisted lifecycle.

## Scenarios

Built-in scenarios:

- `chat`
- `diary`
- `meeting`
- `doc-research`
- `coding`
- `voice-transcript`

Scenarios adjust extraction focus, allowed layers, temporal handling, and sensitivity. They do not change immutable-provenance constraints or replace authorization checks in the host application.

## Data operations

```typescript
await user.invalidate(memoryId, "The user confirmed this fact is no longer valid");
await user.resolveDispute(claimKey, winnerMemoryId);
await user.forget(memoryId);

const json = await user.export("json-ld");
const markdown = await user.export("markdown");
```

`forget(memoryId)` removes only deletable, non-`archival` derived memory and related indexes in the current user's namespace. Immutable `archival` source evidence remains available. The public SDK currently has no `burn` or `purge` API, so `forget()` must not be represented as physical erasure of all user data.

## Performance and scale

The SQLite fallback for Chinese retrieval without vectors scans text within the current tenant/user namespace. Time retrieval uses epoch expressions to support existing non-canonical timestamps, which prevents full reuse of the older text-based time indexes.

A full `export()` materializes all of the user's records at once, so memory usage grows with the record count. Final benchmarks have not been rerun for this batch.

## Close

```typescript
await nemos.close();
```

Closing drains active background work before releasing the SQLite connection.

## License

PolyForm Noncommercial 1.0.0.
