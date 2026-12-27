# Changelog

## 0.7.5-alpha.30

This is the current local source version and has not been published. No benchmark result or performance claim is attached to it.

- Added local semantic event-candidate extraction for archival source text. The local path is the default inside explicit `shadow` mode and does not issue an additional model request.
- Added explicitly opt-in structured LLM extraction through `features.realWorldEvents.semanticExtraction.mode: "llm"`. The configured SDK LLM is reused unless an isolated provider is supplied.
- Treated model output as untrusted: evidence must match the source exactly, and subject, objects, predicate, quantity, state, and requested time text are accepted only when grounded in that evidence. Relative dates use memory time anchors; source-absent model dates are rejected.
- Partitioned non-first-person entity identifiers by tenant, user, scope, and visibility. First-person references resolve to the current user, named entities remain provisional, and ambiguous pronouns do not receive a stable identity anchor.
- Added persisted extraction diagnostics to the experimental shadow audit view. Provider failures retain the controlled local candidates and do not create ungrounded semantic candidates.
- Kept the real-world event layer off by default and isolated from existing recall, temporal answers, and bounded event counting. LLM mode adds provider latency to the shadow write path; host applications remain responsible for trusted namespace/access construction, provider timeout, cost, and data-transfer policy.
- The implementation remains experimental: there is no production event reader, event query or statistics API, automatic merge, complete deletion closure, relationship projection, replay, stable high-level access helper, multi-instance concurrency validation, or fault-injection acceptance.

## 0.7.5-alpha.29

This is the current local source version and has not been published. No benchmark result or performance claim is attached to it.

- Added deterministic shadow candidate extraction from archival text for a controlled set of English and Chinese event actions, occurrence states, occurrence counts, participants, and day-level time expressions. Extraction issues no additional model request and remains outside the existing reader.
- Added isolated candidate `RealWorldEvent` projections with revision history, observation memberships, and same-partition identity assessments. Assessments classify pairs as `same`, `possible`, or `distinct` but do not automatically merge them.
- Added the experimental `nemos.realWorldEventShadow()` audit surface for explicit `diagnose`, `merge`, `split`, and `revert` operations. Mutations use caller-provided idempotency keys, expected revisions, reversible manifests, namespace checks, and storage transactions.
- Kept `features.realWorldEvents.mode` off by default. The audit surface requires `shadow`; the reserved `read` value still exposes no event reader. Existing recall, search, context rendering, temporal answers, packet budgets, and bounded event counting do not read these projections.
- Kept source text out of event tables. Source removal or inactivity retracts observations, closes active memberships, and retracts projections with no remaining active support.
- This remains an experimental shadow implementation: automatic merge, complete deletion closure, relation projection, replay, workers, statistics, a production event reader, and stable access-construction helpers are not implemented. Reversible operations have basic in-memory and SQLite regression coverage, but multi-instance concurrency, fault injection, and quantitative acceptance coverage remain incomplete.

## 0.7.5-alpha.28

This was a local source version and was not published. No benchmark result or performance claim is attached to it.

- Added the first, storage-only phase of the independent real-world event layer: internal source-observation types, additive `real_world_*` SQLite tables, equivalent in-memory storage, and append/retraction operation records.
- Kept the feature disabled by default. With `features.realWorldEvents.mode: "shadow"`, committed archival and derived memories create deterministic, idempotent source observations after the existing write path commits, without another model request.
- Kept observations separate from the five memory layers. Alpha.28 observations store source IDs, namespace, visibility partition, coarse time metadata, versions, and operation history; they do not copy memory content or materialize a `RealWorldEvent`.
- Isolated shadow failures from existing ingestion and recall. Shadow writes log a warning on failure and do not add a recall channel or change `recall()`, `search()`, `getRelevantContext()`, temporal answers, or the existing bounded `event_count`.
- Added logical retraction for forgotten or inactive observed source memories. This is source-observation cleanup only; event projection, merge/split resolution, full deletion closure, event APIs, event statistics, workers, replay, and an event reader remain unimplemented.
- Accepted `"read"` as a forward-compatible configuration value, but alpha.28 exposes no event reader or public event query API. Applications should use `"off"` or the explicitly experimental `"shadow"` mode.

## 0.7.5-alpha.27

This was a local source version and was not published. No benchmark result or performance claim is attached to it.

- Added optional structured event counts for explicit English and Chinese count queries. The query plan marks `event_count_requested`, and `recall()` can return traceable groups, relevant and excluded memory IDs, and `exact`, `lower_bound`, or `ambiguous` certainty.
- Counted same-source archival and derived evidence once when they identify the same event, kept independently timed or explicitly distinguished occurrences separate, and merged cross-source restatements only with strong subject, action, time, and identity agreement.
- Kept plans, recommendations, negated events, and mismatched subjects or actions out of completed-event counts. Conflicting times and unresolved identity return ambiguity instead of a forced exact value; unresolved identity can expose conservative lower and upper bounds.
- Marked result-count, token-budget, and candidate-channel truncation as incomplete retrieval, so the packet reports a lower bound instead of treating the recalled subset as a complete count.
- Added permission-bounded recovery of authoritative same-source context for incomplete projected excerpts. Recovery stays in the current tenant/user namespace, rechecks visibility and normal evidence admission, records the source memory ID, and remains subject to the existing packet budget.
- Event counts describe only the bounded evidence recalled for the current request. They are not a database-wide census, external verification, or a standalone natural-language answer, and the SDK does not rewrite stored evidence text.

## 0.7.5-alpha.26

This was a local source version and was not published. No benchmark result or performance claim is attached to it.

- Added optional `requested_fact_state` and `temporal_relation` query-plan fields for explicit English and Chinese state or temporal requests.
- Added per-item `interpretation` that keeps the state expressed by recalled evidence separate from the state requested by the query, without rewriting stored memory content.
- Added optional structured temporal answers for ordering, earliest, latest, and named-endpoint spans. Event time comes from a consistent memory or traceable source-event `event_at`, not message ingestion time.
- Grouped derived and archival evidence from the same source event for temporal ordering, and return `partial` or `ambiguous` instead of forcing exact results for missing or conflicting dates, independent same-time ties, imprecise dates, unresolved span endpoints, or packet-budget truncation.
- Kept the structured result bounded by normal retrieval, namespace, visibility, sensitivity, lifecycle, result-count, and token-budget rules. It is a deterministic interpretation of the returned packet, not external fact verification or a standalone final answer.
- Kept `getRelevantContext()` on original or query-projected evidence text; structured consumers should read the optional fields returned by `recall()` and check `temporal_answer.certainty` before using exact-only fields.

## 0.7.5-alpha.25

This was a local source version and was not published. No benchmark result or performance claim is attached to it.

- Added archival-vector integrity state keyed by tenant, user, and event so a failed write is explicitly degraded without sharing state across users; the integrity APIs do not inspect derived-memory vectors.
- Added read-only `checkEmbeddingIntegrity()` and explicit bounded `repairEmbeddingIntegrity()` APIs at tenant and tenant/user scope. Checks summarize the full archival namespace while bounding returned gap details; repair enumerates only active archival records with a missing vector or current-provider model/dimension mismatch, without re-running extraction or rewriting or counting matching healthy vectors.
- Added bounded startup repair when an embedding provider is configured. `autoRepair: false` disables startup repair, and `maxAutoRepairAttempts: 0` disables automatic startup retries; neither setting disables an explicit manual repair call.
- Defined candidate limits over actual missing or model/dimension-mismatched archival vectors, capped at 100, so healthy old records cannot starve a later gap; SQLite orders gaps by archival creation time and ID, while in-memory storage uses event sequence and event ID.
- Kept repair inside the original tenant/user namespace, skipped inactive or missing archival records, and added a persisted SQLite lease to prevent concurrent SDK instances from embedding the same gap twice.

## 0.7.5-alpha.24

- Added conservative, bounded one-hop corroboration for compositional recall using strong specific entity pairs, independent source events, and compatible context.
- Allowed a second direct source for a single-event relation only when it independently states the same non-duplicate fact with a matching action, strong entity combination, compatible event time, and polarity.
- Kept supplementation inside existing visibility, scope, sensitivity, lifecycle, confidence, and time filters without increasing result or token budgets or issuing new model requests.
- Protected existing head results and high-quality evidence while rejecting generic or single-name links, same-event records, polarity mismatches, duplicates, and cross-user candidates.

## 0.7.5-alpha.23

- Applied deterministic derived-memory quality post-processing after enrichment in both synchronous ingestion and the background queue, including cached extraction replay.
- Conservatively moved clear one-time actions and temporary personal states to episodic, and reclassified clearly assistant-supported personal facts as semantic or procedural reference content.
- Preserved structured controlled facts, long content, and multi-role transcripts without keyword-based layer changes.
- Limited strong-equivalence deduplication to same-event records with matching normalized content and otherwise identical metadata, merging only their source-event evidence.

## 0.7.5-alpha.22

This is a local private source version, not a published release, and it makes no measured speedup claim. Historical benchmark results remain attributed to the versions that produced them.

- Processed independent derived-memory chunks in parallel.
- Merged chunk results in original input order so scheduling does not reorder persisted output.
- Resumed interrupted processing from recorded completion boundaries and reused completed chunks.

## 0.7.5-alpha.21

This is the local source version and remains a private package; it is not a claim that alpha.21 has been published. No measured performance improvement is claimed, and no historical benchmark result is changed.

- Implemented batched vector writes for derived memories, using 32 items per batch by default while the batch size continues to be tuned.
- Retained compatibility with single-item embedding interfaces.
- Reused successfully completed batches during retries instead of repeating their vector writes.
- Kept derived memories from incomplete batches out of retrieval until their persistence completes.

## 0.7.5-alpha.20

This release has passed local build and test checks. It has no new benchmark results; the published LongMemEval figures remain the historical `0.7.5-alpha.17` results.

- Propagated ingest visibility through synchronous, background, retry-cache, correction, reflection, and storyline flows, and partitioned reconciliation by visibility and sensitivity.
- Added `ingestToStoryline` and enforced viewer boundaries across recall channels while preserving legacy visibility migration behavior.
- Updated default LLM models and response parsing for current Anthropic, OpenAI, and Zhipu providers.
- Scoped queue processing, status access, and recovery to the tenant, and claim-key aliases to the tenant and user namespace.
- Unified synchronous and background ingestion enrichment, including source identity, content dates, controlled assertions, and retry-cache semantics.
- Protected identity split from restoring belief states changed independently of the corresponding merge, with state history keyed by layer and memory ID.
- Scoped user-triggered decay to the calling tenant and user, and worker maintenance to its tenant.
- Removed the per-layer record cap from full exports while retaining tenant and user boundaries.
- Corrected timestamp and timezone handling, CJK retrieval tokenization, and English word-boundary matching.
- Included the review regression directory in `npm test`, and therefore in `npm run check`, while retaining existing test entries.
- Aligned the package and lockfile versions with the current source version.
- Corrected source installation, build, package-entry, and SDK documentation paths after moving the TypeScript package to the repository root.
- Clarified trusted multi-user identifiers, the non-ACL role of `scope`, and the boundary between `forget()` and immutable archival evidence.

## 0.7.5-alpha.19

- Made full-text search usable for Chinese and Japanese. The FTS5 `unicode61` tokenizer treated a whole run of CJK text as one word, so searching "验收" could not find "交付验收标准". Content, entity, and prospective-cue FTS columns now store text segmented with the built-in `Intl.Segmenter` (no new dependency), and queries are segmented the same way. The original text in the main tables is unchanged.
- Words of three or more characters also index their two-character substrings, and runs of single-character words in a query become a phrase, so "报表" finds "财务报表" and "内核" finds text segmented as 内|核. Lone single characters in a query (的, 是, 我) are treated as noise unless nothing else remains.
- `findByEntity` matches a CJK entity as a whole phrase instead of any shared word, in line with the in-memory exact-match behavior.
- Prospective cue FTS fallback now sanitizes its query like the other FTS paths instead of passing it to MATCH verbatim.
- Existing databases are upgraded on first open: the FTS tables are rebuilt once from the main tables (entity FTS from its own rows) and recorded in a new `nemos_meta` table, so later starts skip the rebuild.

## 0.7.5-alpha.17

- Kept complete family-relation statements in bounded evidence excerpts for aggregate kinship questions.
- Reached 89.8% overall accuracy in the full 500-question, shared-reader LongMemEval comparison with zero generation or judge errors.

## 0.7.5-alpha.16

- Resolved relative week, weekday, and weekend expressions to bounded calendar ranges before recall.
- Preserved family-relation evidence near the end of long conversational turns.

## 0.7.5-alpha.15

- Preferred user-authored payment evidence for named-subject cost totals so assistant price recommendations cannot contaminate arithmetic.
- Expanded sibling and music-release vocabulary during evidence retrieval so semantically equivalent family and media terms remain recallable.

## 0.7.5-alpha.14

- Reserved a wider evidence window for an explicitly requested conversational turn so answers are not truncated at the excerpt boundary.

## 0.7.5-alpha.13

- Resolved natural assistant-turn ordinals from the user request that initiated each response, tolerating multi-part assistant continuations.
- Scored single-event relation groups from personal evidence only so unrelated assistant references cannot manufacture a relationship.

## 0.7.5-alpha.12

- Rejected query premises that contradict the current structured role claim instead of returning unrelated counts.
- Kept single-event relation answers inside one source session to prevent unsupported cross-session joins.
- Preserved natural assistant-turn ordinals through long-text segmentation so requested later turns remain visible.

## 0.7.5-alpha.11

- Treated shared first-person language such as we and our as user evidence and prioritized the latest unstructured statement for current facts.
- Kept multi-month questions out of a misleading single-month event-time filter.
- Selected natural ordinal assistant turns, such as the second generated song, before building bounded evidence excerpts.
- Balanced concise derived facts ahead of authoritative source excerpts while preserving source coverage.

## 0.7.5-alpha.10

- Expanded current and compositional recall beyond a single exact claim so multi-source calculations retain all required evidence.
- Recognized temporal comparisons, standalone month names, and ordinal lookups during query planning and evidence projection.
- Removed assistant recommendations from first-person calculations when they are not supported as user facts.
- Added regression coverage for multi-source current facts, temporal order, long numbered lists, month filtering, and unsupported price comparisons.

## 0.7.5-alpha.9

- Expanded compositional recall so authoritative sources cannot be crowded out by lower-ranked derived candidates.
- Added role-aware, query-focused evidence excerpts for totals, ordered events, durations, and assistant-reference questions.
- Normalized simple English inflections during evidence search and preserved strong event matches for relative and multi-source queries.
- Ordered explicit updates by source-event time so older plans cannot outrank later cancellations.

## 0.7.5-alpha.8

- Softened relative-time admission when a query explicitly matches evidence whose conversation timestamp differs from the mentioned time.
- Preserved distinct authoritative source events for aggregate recall even when derived candidates partially overlap them.
- Prioritized explicit project-leadership spans in long conversations.

## 0.7.5-alpha.7

- Applied query-focused projections to every oversized recalled memory, preventing long derived transcripts from exhausting the packet budget before source evidence can be included.

## 0.7.5-alpha.6

- Split long conversations into role-aware spans and combined several query-relevant evidence passages into one bounded projection.
- Prioritized first-person numeric and monetary evidence for aggregate questions without modifying the immutable source event.
- Expanded aggregate recall packets to retain up to eight distinct authoritative source events.

## 0.7.5-alpha.5

- Projected oversized authoritative events into query-focused excerpts without changing their immutable stored content.
- Scored excerpt windows by combined query-term coverage so generic early matches cannot displace the strongest evidence span.
- Budgeted and rendered recall packets from excerpts while keeping search and recall APIs backward-compatible with full memories.
- Retained bounded competing evidence for current-fact queries that do not map to a controlled claim key.

## 0.7.5-alpha.4

- Retried truncated analyzer JSON with progressively smaller chunks while preserving the immutable source event.
- Allowed old authoritative events to re-enter recall when the query explicitly names their contents.
- Reserved several bounded evidence slots for questions that need facts from multiple source events.
- Expanded evidence-query stop words so conversational phrasing does not dilute lexical source ranking.

## 0.7.5-alpha.3

- Reserved an early recall-packet slot for authoritative source evidence when derived Top-K results are already full.
- Clarified extraction of task transitions so completed, exchanged, cancelled, and remaining actions are not conflated.
- Reconciled personal-best metrics by activity so newer records replace older values without losing provenance.
- Classified controlled facts sentence by sentence so unrelated conditional wording cannot suppress literal facts.
- Allowed explicit supported matches to bypass age-based salience filtering when the query names the stored fact.

## 0.7.5-alpha.2

- Honored explicit recall result and token budgets instead of silently capping Top-K at 12.
- Preserved Markdown table row/column relationships as deterministic retrieval facts.
- Kept extracted fact language aligned with its source text and clarified user/reference ownership.
- Allowed directly supported personal facts to remain queryable without weakening stale unstructured-trivia filtering.
- Reweighted first-person factual recall so generic advice no longer crowds out the user's own events and tasks.
- Recovered all three previously failing LongMemEval diagnostic cases in targeted reruns, with sufficient evidence packets in each case.

## 0.7.5-alpha.1

- Anchored relative-time extraction to each source event and enabled historical recall for explicit past ranges.
- Added deterministic workplace, passport-expiry, emergency-contact, and primary-camera facts.
- Made dense extraction exhaustive while preserving unknown high-value predicates.
- Allowed explicit first-person health queries to retrieve the user's own sensitive facts without weakening broad-query filtering.
- Prioritized later source events for explicit update questions such as cancellations.
- Raised fresh core-v2 Recall@5 to 100% with 100% strict no-pollution and provenance/time exposure.

## 0.7.4-alpha.1

- Persisted explainable salience scores and retention signals on every memory.
- Added direct, supported, corroborated, and unverified evidence coverage states.
- Recomputed quality metadata when provenance gains independent evidence.
- Replaced query-time milestone rules with persisted long-term admission metadata.
- Added idempotent SQLite migration and restart coverage.
## 0.7.3-alpha.1

- Added deterministic controlled-claim extraction for common personal facts.
- Added persisted lifecycle stages, event ordering, retry backoff, and reflection cursors.
- Added claim reconciliation for add, confirm, supersede, dispute, correction, and invalidation.
- Added rule-based query planning, multi-channel recall, bounded evidence fallback, and recall traces.
- Added temporal filtering, provenance propagation, long-term salience admission, and stale-fact suppression.
- Added reversible identity merge/split and auditable claim re-key operations.
