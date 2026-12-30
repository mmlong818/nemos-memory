import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";
import { Nemos, STATEMENT_SHADOW_VERSION } from "../../src/index.js";
import type {
  IngestOptions, LLMProvider, Memory, NemosConfig, RealWorldObservationAccess,
  StatementShadowConfig, StorageConfig,
} from "../../src/index.js";
import { RealWorldEventShadowObserver } from "../../src/real-world-events.js";
import { resolveStatementReviewPolicy } from "../../src/statement-review-worker.js";
import { visibilityKey } from "../../src/visibility.js";

const ORIGINAL = "Atlas color is blue.";
const CORRECTION = "Correction: Atlas color is green.";
const THREAD = "atlas-thread";
const SHARED = { owner: { kind: "agent", id: "author" }, sharedWith: [{ kind: "team", id: "editors" }] } as const;

function config(
  storage: StorageConfig, mode: "off" | "shadow" | "read", statements?: StatementShadowConfig,
  chat: LLMProvider["chat"] = async () => { throw new Error("unexpected provider call"); },
): NemosConfig {
  return {
    storage, llm: { provider: "custom", name: "statement-test", chat },
    embedding: { provider: "none" },
    worker: { manualWorker: true },
    features: { autoLinking: false, realWorldEvents: { mode, semanticStatements: statements } },
  };
}

function options(sourceMessageId: string, conversationId = THREAD): IngestOptions & { background?: false } {
  return { skipAnalysis: true, identity: { speakerId: "alice", subjectId: "alice", conversationId, sourceMessageId } };
}

function access(memory: Memory, viewer: RealWorldObservationAccess["viewer"] = { userId: "alice" }) {
  return {
    tenantId: "default", userId: "alice", spaceId: memory.scope,
    visibilityKey: visibilityKey(memory, "alice"), viewer, includeSensitive: true,
  };
}

for (const backend of ["memory", "sqlite"] as const) {
  test(`alpha35 ${backend}: same-millisecond no-event link, re-open, permissions and idempotency`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-04-02T12:00:00.123Z") });
    const dir = await mkdtemp(join(tmpdir(), "nemos-statement-"));
    const storage: StorageConfig = backend === "memory" ? { type: "memory" }
      : { type: "sqlite", path: join(dir, "memory.db") };
    let calls = 0;
    const cfg = config(storage, "shadow", { mode: "local" }, async () => {
      calls++;
      throw new Error("local statements must not call provider");
    });
    let nemos = new Nemos(cfg);
    try {
      const user = nemos.forUser("alice");
      const visibility = { owner: SHARED.owner, sharedWith: [...SHARED.sharedWith] };
      const older = await user.ingest(ORIGINAL, { ...options("m1"), visibility });
      const latest = await user.ingest(CORRECTION, { ...options("m2"), visibility });
      assert.equal(latest.archival.created_at, "2026-04-02T12:00:00.123Z");
      assert.equal(latest.archival.created_at, older.archival.created_at);
      const visible = access(latest.archival, { userId: "alice", teamIds: ["editors"] });
      const filter = { sourceId: latest.archival.id, conversationId: THREAD };
      const audit = () => nemos.realWorldEventShadow().listStatementAnalyses(visible, filter);
      assert.deepEqual(nemos.realWorldEventShadow().diagnose(visible).events, []);
      const [link] = audit();
      assert.equal(link?.status, "proposed");
      assert.equal(link.version, STATEMENT_SHADOW_VERSION);
      const [prior] = nemos.realWorldEventShadow().listStatementAnalyses(visible, { sourceId: older.archival.id });
      assert.equal(link.eventSeq, prior.eventSeq + 1);
      assert.equal(link.verified?.targetId, older.archival.id);
      assert.equal(link.verified?.statementRelation, "corrects");
      assert.ok(CORRECTION.includes(link.verified?.currentQuote ?? "missing"));
      assert.ok(ORIGINAL.includes(link.verified?.targetQuote ?? "missing"));
      assert.equal(calls, 0);
      assert.deepEqual(nemos.realWorldEventShadow().listStatementAnalyses(access(latest.archival), filter), []);
      assert.deepEqual(nemos.realWorldEventShadow().listStatementAnalyses({ ...visible, tenantId: "other" }, filter), []);
      assert.deepEqual(nemos.realWorldEventShadow().listStatementAnalyses(visible, { conversationId: "other" }), []);
      const records = nemos.raw().storage.listStatementAnalysisRecords(visible, filter, 10);
      const serialized = JSON.stringify(records);
      assert.ok(!serialized.includes(ORIGINAL) && !serialized.includes(CORRECTION));
      assert.equal(nemos.raw().storage.get("default", "alice", "archival", older.archival.id)?.content, ORIGINAL);

      const raw = nemos.raw();
      const observer = new RealWorldEventShadowObserver(raw.storage, cfg, raw.llm, () => {});
      await observer.observeCommitted("default", "alice", latest.archival);
      assert.deepEqual(audit(), [link]);

      if (backend === "sqlite") {
        await nemos.close();
        nemos = new Nemos(config(storage, "shadow"));
        assert.deepEqual(audit(), []);
        await nemos.close();
        nemos = new Nemos(cfg);
        assert.deepEqual(audit(), [link]);
      }
      nemos.raw().storage.retractRealWorldObservationsBySource(
        "default", "alice", older.archival.id, new Date().toISOString(), "test",
      );
      assert.equal(audit()[0]?.status, "invalidated");
      assert.deepEqual(audit()[0]?.candidateIds, []);
      assert.equal(audit()[0]?.proposal, null);
      assert.equal(audit()[0]?.verified, null);
      if (backend === "sqlite") {
        await nemos.close();
        nemos = new Nemos(cfg);
        assert.equal(audit()[0]?.status, "invalidated");
      }
      const followup = await nemos.forUser("alice").ingest(CORRECTION, { ...options("m3"), visibility });
      assert.ok(!nemos.realWorldEventShadow().listStatementAnalyses(visible, {
        sourceId: followup.archival.id,
      })[0]!.candidateIds.includes(older.archival.id));
      nemos.raw().storage.retractRealWorldObservationsBySource(
        "default", "alice", latest.archival.id, new Date().toISOString(), "test",
      );
      assert.deepEqual(audit(), []);
    } finally {
      await nemos.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("alpha35 shadow failures and a throwing logger cannot reject a committed archival ingest", async (t) => {
  const warnings: string[] = [];
  const nemos = new Nemos({
    ...config({ type: "memory" }, "shadow", { mode: "local" }),
    logger: (_level, message) => {
      warnings.push(message);
      throw new Error("logger failure");
    },
  });
  try {
    const storage = nemos.raw().storage;
    t.mock.method(storage, "listPriorStatementSources", () => { throw new Error("statement storage failure"); });
    t.mock.method(storage, "insertRealWorldObservation", () => { throw new Error("event storage failure"); });
    const user = nemos.forUser("alice");
    const { archival } = await user.ingest(ORIGINAL, options("m1"));
    assert.equal(storage.get("default", "alice", "archival", archival.id)?.content, ORIGINAL);
    assert.equal(user.getLifecycleStatus(archival.id)?.completed, true);
    assert.deepEqual(warnings, [
      "[nemos statement-shadow] analysis failed",
      "[nemos real-world-events] shadow observation failed",
    ]);
  } finally {
    await nemos.close();
  }
});

test("alpha35 uses archival speaker_id, not the archive owner, for first-person and withdrawal links", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-04-02T12:00:00.123Z") });
  const nemos = new Nemos(config({ type: "memory" }, "shadow", { mode: "local" }));
  try {
    const user = nemos.forUser("alice");
    for (const [conversationId, original, revision, speaker, expected, reason] of [
      ["disagree", "I own a bicycle.", "I do not own a bicycle.", "bob", undefined, "speaker_identity_mismatch"],
      ["same", "I own a bicycle.", "I do not own a bicycle.", "alice", "negates", undefined],
      ["retract-other", "The west gate was open.", "I take back that.", "bob", undefined, "speaker_identity_mismatch"],
      ["retract-self", "The west gate was open.", "I take back that.", "alice", "withdraws", undefined],
      ["retract-unknown", "The west gate was open.", "I take back that.", undefined, undefined, "speaker_identity_missing"],
    ] as const) {
      const prior = await user.ingest(original, options("original", conversationId));
      const latest = await user.write({
        layer: "archival", content: revision,
        source: { origin: "test", authoritative: true, source_message_id: "revision",
          speaker_id: speaker, conversation_id: conversationId },
      });
      assert.equal(prior.archival.source.speaker_id, "alice");
      assert.equal(latest.source.speaker_id, speaker);
      const [row] = nemos.realWorldEventShadow().listStatementAnalyses(access(latest), { sourceId: latest.id });
      assert.equal(row.verified?.statementRelation, expected);
      if (reason) assert.ok(row.reasons.includes(reason));
      assert.equal(nemos.raw().storage.get("default", "alice", "archival", prior.archival.id)?.content, original);
    }
  } finally {
    await nemos.close();
  }
});

test("alpha35 opening legacy SQLite audits does not expose verification from the older policy", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-statement-legacy-"));
  const storage: StorageConfig = { type: "sqlite", path: join(dir, "memory.db") };
  const cfg = config(storage, "shadow", { mode: "local" });
  let nemos = new Nemos(cfg);
  try {
    const user = nemos.forUser("alice");
    await user.ingest(ORIGINAL, options("m1"));
    await delay(2);
    const { archival } = await user.ingest(CORRECTION, options("m2"));
    const read = () => nemos.realWorldEventShadow().listStatementAnalyses(access(archival), { sourceId: archival.id })[0];
    assert.ok(read()?.verified);
    await nemos.close();
    const db = new Database(storage.path);
    try {
      db.prepare(`UPDATE nemos_statement_analyses SET analysis_json=json_remove(analysis_json, '$.groundingPolicy')
        WHERE source_id=?`).run(archival.id);
    } finally {
      db.close();
    }
    nemos = new Nemos(cfg);
    const row = read();
    assert.equal(row?.status, "invalidated");
    assert.deepEqual(row.reasons, ["statement_grounding_policy_changed"]);
    assert.deepEqual(row.candidateIds, []);
    assert.equal(row.proposal, null);
    assert.equal(row.verified, null);
    assert.equal(nemos.raw().storage.get("default", "alice", "archival", archival.id)?.content, CORRECTION);
  } finally {
    await nemos.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("alpha36 llm statements only receive same-conversation, same-scope, same-partition archival history", async () => {
  const payloads: Array<{ current: string; candidates: Array<{ targetId: string; text: string }> }> = [];
  const nemos = new Nemos(config({ type: "memory" }, "shadow", { mode: "llm" }, async (_system, user) => {
    const payload = JSON.parse(user) as (typeof payloads)[number];
    payloads.push(payload);
    if (payload.current !== CORRECTION) return "null";
    return JSON.stringify({ targetId: payload.candidates[0]?.targetId, statementRelation: "corrects",
      eventRelation: "unknown", currentQuote: CORRECTION, targetQuote: ORIGINAL });
  }));
  try {
    const user = nemos.forUser("alice");
    const older = await user.ingest(ORIGINAL, options("m1"));
    await user.ingest("Atlas color is red.", options("other-thread", "unrelated"));
    await user.ingest("Atlas color is white.", { ...options("other-scope"), scope: "project:other" });
    await user.ingest("Atlas color is purple.", { ...options("private"), visibility: { owner: SHARED.owner } });
    await nemos.forUser("bob").ingest("Atlas color is orange.", options("other-user"));
    const sensitive = await user.write({
      layer: "archival", content: "Atlas color is black.", sensitive: true,
      source: { authoritative: true, origin: "test", conversation_id: THREAD },
    });
    await user.ingest("Atlas color is silver.", { skipAnalysis: true });
    await delay(2);
    const latest = await user.ingest(CORRECTION, options("m2"));
    const audit = nemos.realWorldEventShadow();
    assert.equal(audit.listStatementAnalyses(access(latest.archival), { sourceId: latest.archival.id })[0]?.processingStatus, "pending");
    await audit.flushStatementReviews();
    assert.deepEqual(payloads.map(({ current, candidates }) => [current, candidates.map(({ text }) => text)]),
      [[CORRECTION, [ORIGINAL]]]);
    const [entry] = audit.listStatementAnalyses(access(latest.archival), { sourceId: latest.archival.id });
    assert.deepEqual(entry.candidateIds, [older.archival.id]);
    assert.equal(entry.verified?.targetId, older.archival.id);
    assert.equal(entry.stage, "semantically_supported");
    assert.equal(entry.mayModifyMemory, false);
    assert.deepEqual(audit.listStatementAnalyses(access(sensitive), { sourceId: sensitive.id }), []);
  } finally {
    await nemos.close();
  }
});

test("alpha36 blocks a second request and redacts the audit after source revocation", async () => {
  let revoke = () => {};
  let calls = 0;
  const nemos = new Nemos(config({ type: "memory" }, "shadow", { mode: "llm" }, async () => {
    calls++;
    revoke();
    return JSON.stringify({ targetId: "s1", statementRelation: "corrects",
      eventRelation: "precedes", currentQuote: CORRECTION, targetQuote: ORIGINAL });
  }));
  try {
    const user = nemos.forUser("alice");
    const older = await user.ingest(ORIGINAL, options("m1"));
    revoke = () => {
      nemos.raw().storage.retractRealWorldObservationsBySource(
        "default", "alice", older.archival.id, new Date().toISOString(), "test",
      );
    };
    await delay(2);
    const latest = await user.ingest(CORRECTION, options("m2"));
    const audit = nemos.realWorldEventShadow();
    await audit.flushStatementReviews();
    assert.equal(calls, 1);
    const [record] = audit.listStatementAnalyses(access(latest.archival), { sourceId: latest.archival.id });
    assert.equal(record.status, "invalidated");
    assert.equal(record.processingStatus, "completed");
    assert.deepEqual(record.candidateIds, []);
    assert.equal(record.verified, null);
    assert.equal(record.evidence, undefined);
    assert.equal(nemos.raw().storage.get("default", "alice", "archival", latest.archival.id)?.content, CORRECTION);
  } finally {
    await nemos.close();
  }
});

test("alpha36 default and explicit review budgets are independent of proposal; real review offsets persist", async (t) => {
  let clock = 0;
  t.mock.method(performance, "now", () => clock);
  const original = "The pump was offline because the breaker was open.";
  const current = "The breaker was open.";
  const span = (quote: string) => ({ start: 0, end: quote.length, quote });
  for (const reviewTimeoutMs of [undefined, 200]) {
    let calls = 0;
    let reviewSignal: AbortSignal | undefined;
    const nemos = new Nemos(config({ type: "memory" }, "shadow", { mode: "llm", timeoutMs: 1000, reviewTimeoutMs },
      async (_system, _payload, request) => {
        if (++calls === 1) {
          clock += 850;
          return JSON.stringify({ targetId: "s1", statementRelation: "unknown", eventRelation: "causes",
            currentQuote: current, targetQuote: original });
        }
        reviewSignal = request?.signal;
        clock += 250;
        return JSON.stringify({ event: { verdict: "supported", relation: "causes",
          current: span(current), target: span(original) } });
      }));
    try {
      const user = nemos.forUser("alice");
      await user.ingest(original, options("m1"));
      const { archival } = await user.ingest(current, options("m2"));
      const audit = nemos.realWorldEventShadow();
      await audit.flushStatementReviews();
      const [entry] = audit.listStatementAnalyses(access(archival), { sourceId: archival.id });
      assert.equal(calls, 2);
      assert.equal(entry.mayModifyMemory, false);
      assert.equal(entry.proposal?.eventRelation, "causes");
      assert.deepEqual(entry.evidence?.proposal, {
        current: { start: 0, end: current.length }, target: { start: 0, end: original.length },
      });
      if (reviewTimeoutMs === undefined) {
        assert.equal(entry.processingStatus, "completed");
        assert.equal(entry.stage, "semantically_supported");
        assert.equal(entry.verified?.eventRelation, "causes");
        assert.deepEqual(entry.evidence?.review?.event, {
          current: { start: 0, end: current.length }, target: { start: 0, end: original.length },
        });
        const stored = nemos.raw().storage.listStatementAnalysisRecords(access(archival), {
          sourceId: archival.id,
        }, 1);
        assert.ok(!JSON.stringify(stored).includes(original));
      } else {
        assert.equal(reviewSignal?.aborted, true);
        assert.equal(entry.processingStatus, "failed");
        assert.equal(entry.errorCode, "review_timeout");
        assert.equal(entry.stage, "grounded");
        assert.equal(entry.verified, null);
      }
    } finally {
      await nemos.close();
    }
  }
});

test("alpha36 late proposal abort is forwarded even after the background wrapper received its response", async (t) => {
  let clock = 0;
  let signal: AbortSignal | undefined;
  let calls = 0;
  t.mock.method(performance, "now", () => clock);
  const nemos = new Nemos(config({ type: "memory" }, "shadow", { mode: "llm", timeoutMs: 100 },
    async (_system, _input, request) => {
      calls++;
      signal = request?.signal;
      clock += 125;
      return JSON.stringify({ targetId: "s1", statementRelation: "corrects",
        eventRelation: "unknown", currentQuote: CORRECTION, targetQuote: ORIGINAL });
    }));
  try {
    const user = nemos.forUser("alice");
    await user.ingest(ORIGINAL, options("m1"));
    const { archival } = await user.ingest(CORRECTION, options("m2"));
    const audit = nemos.realWorldEventShadow();
    await audit.flushStatementReviews();
    const [entry] = audit.listStatementAnalyses(access(archival), { sourceId: archival.id });
    assert.equal(calls, 1);
    assert.equal(signal?.aborted, true);
    assert.equal(entry.processingStatus, "failed");
    assert.equal(entry.errorCode, "proposal_timeout");
    assert.equal(entry.proposal, null);
    assert.equal(entry.verified, null);
    assert.equal(entry.evidence, undefined);
  } finally {
    await nemos.close();
  }
});

test("alpha36 background provider failure leaves archival ingest and recall identical to event off and default shadow", async () => {
  let calls = 0;
  const run = async (mode: "off" | "shadow" | "read", statements?: StatementShadowConfig) => {
    const nemos = new Nemos(config({ type: "memory" }, mode, statements, async () => {
      calls++;
      throw new Error("provider failure");
    }));
    try {
      const user = nemos.forUser("alice");
      await user.ingest(ORIGINAL, options("m1"));
      await delay(2);
      const latest = await user.ingest(CORRECTION, options("m2"));
      if (mode === "shadow") await nemos.realWorldEventShadow().flushStatementReviews();
      const reads = mode === "shadow"
        ? nemos.realWorldEventShadow().listStatementAnalyses(access(latest.archival), { sourceId: latest.archival.id })
        : nemos.raw().storage.listStatementAnalysisRecords(access(latest.archival), {}, 10);
      const packet = await user.recall("Atlas color", { scope: latest.archival.scope });
      return { reads, items: packet.items.map(({ memory, excerpt }) =>
        [memory.layer, memory.source.source_message_id, memory.content, excerpt]) };
    } finally {
      await nemos.close();
    }
  };
  const off = await run("off", { mode: "llm" });
  const read = await run("read", { mode: "llm" });
  const defaultShadow = await run("shadow");
  assert.deepEqual(off.reads, []);
  assert.deepEqual(read.reads, []);
  assert.deepEqual(defaultShadow.reads, []);
  assert.ok(off.items.length > 0);
  assert.equal(calls, 0);
  const local = await run("shadow", { mode: "local" });
  assert.equal(calls, 0);
  assert.ok(local.reads[0]?.verified);
  assert.deepEqual(local.items, off.items);
  const enabled = await run("shadow", { mode: "llm" });
  assert.equal(calls, 1);
  assert.deepEqual(enabled.reads[0]?.reasons, ["provider_error"]);
  assert.equal(enabled.reads[0]?.processingStatus, "failed");
  assert.equal(enabled.reads[0]?.errorCode, "proposal_error");
  assert.equal(enabled.reads[0]?.verified, null);
  assert.deepEqual(enabled.items, off.items);
  assert.deepEqual(read.items, off.items);
  assert.deepEqual(defaultShadow.items, off.items);
});

test("alpha36 archival ingest does not wait for a model and SQLite reclaims unfinished reviews", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-statement-queue-"));
  const storage: StorageConfig = { type: "sqlite", path: join(dir, "memory.db") };
  const settings: StatementShadowConfig = { mode: "llm", providerPolicyId: "stable-restart-policy" };
  let start!: (signal: AbortSignal | undefined) => void;
  const started = new Promise<AbortSignal | undefined>((resolve) => { start = resolve; });
  let nemos = new Nemos(config(storage, "shadow", settings, async (_system, _input, request) => {
    start(request?.signal);
    return new Promise<string>(() => {}); // Deliberately ignores abort.
  }));
  try {
    const user = nemos.forUser("alice");
    const older = await user.ingest(ORIGINAL, options("m1"));
    const { archival } = await user.ingest(CORRECTION, options("m2"));
    const filter = { sourceId: archival.id };
    const audit = () => nemos.realWorldEventShadow().listStatementAnalyses(access(archival), filter)[0];
    assert.equal(audit().processingStatus, "pending");
    assert.equal(audit().verified, null);
    assert.equal(user.getLifecycleStatus(archival.id)?.completed, true);
    const waiting = new AbortController();
    const signal = await Promise.race([started, delay(1000, undefined, { signal: waiting.signal })]);
    waiting.abort();
    assert.ok(signal);
    const close = nemos.close();
    assert.equal(close, nemos.close());
    await close;
    assert.equal(signal.aborted, true);

    // Simulate a process that died after claiming an otherwise durable job.
    const db = new Database(storage.path);
    try {
      const changed = db.prepare("UPDATE nemos_statement_review_jobs_v2 SET owner='dead-worker', lease_until=1 WHERE source_id=?")
        .run(archival.id);
      assert.equal(changed.changes, 1);
    } finally {
      db.close();
    }
    let wrongPolicyCalls = 0;
    const wrong = new Nemos(config(storage, "shadow", { mode: "llm", providerPolicyId: "other-restart-policy" },
      async () => { wrongPolicyCalls++; return "null"; }));
    try {
      const otherAudit = wrong.realWorldEventShadow();
      await otherAudit.flushStatementReviews();
      assert.equal(wrongPolicyCalls, 0);
      assert.equal(otherAudit.listStatementAnalyses(access(archival), filter)[0]?.processingStatus, "pending");
    } finally {
      await wrong.close();
    }
    let resumedCalls = 0;
    const reopened = config(storage, "shadow", settings, async () => {
      resumedCalls++;
      return JSON.stringify({ targetId: "s1", statementRelation: "corrects", eventRelation: "unknown",
        currentQuote: CORRECTION, targetQuote: ORIGINAL });
    });
    nemos = new Nemos(reopened);
    await nemos.realWorldEventShadow().flushStatementReviews();
    assert.equal(resumedCalls, 1);
    assert.equal(audit().processingStatus, "completed");
    assert.equal(audit().verified?.targetId, older.archival.id);
    const policy = resolveStatementReviewPolicy(reopened.llm, nemos.raw().llm.modelId, settings.providerPolicyId);
    assert.equal(nemos.raw().storage.hasPendingStatementReviews("default", STATEMENT_SHADOW_VERSION, policy.key), false);
    await nemos.realWorldEventShadow().flushStatementReviews();
    assert.equal(resumedCalls, 1);
  } finally {
    await nemos.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("alpha36 statement reservations and claims are bounded and fenced", async () => {
  const cfg = config({ type: "memory" }, "shadow", { mode: "llm", providerPolicyId: "stable-queue-policy" });
  const nemos = new Nemos(cfg);
  try {
    const user = nemos.forUser("alice");
    const ingests = [];
    // Reserve faster than the next timer tick; only the first 128 may remain pending.
    for (let index = 0; index < 129; index++) {
      ingests.push(await user.ingest(ORIGINAL, options(`msg-${index}`)));
    }
    const last = ingests.at(-1)!.archival;
    const latest = nemos.realWorldEventShadow().listStatementAnalyses(access(last), { sourceId: last.id })[0];
    assert.equal(latest.processingStatus, "failed");
    assert.equal(latest.errorCode, "queue_full");
    assert.equal(user.getLifecycleStatus(last.id)?.completed, true);

    const storage = nemos.raw().storage;
    const policy = resolveStatementReviewPolicy(cfg.llm, nemos.raw().llm.modelId, "stable-queue-policy").key;
    const claim = (owner: string, now: number) =>
      storage.claimStatementReview("default", STATEMENT_SHADOW_VERSION, policy, owner, now, now + 10, 2);
    assert.equal(storage.claimStatementReview("default", STATEMENT_SHADOW_VERSION, "other", "x", 100, 110, 2), null);
    const a = claim("a", 100)!;
    const b = claim("b", 100)!;
    assert.notEqual(a.sourceId, b.sourceId);
    assert.equal(claim("c", 101), null);
    const c = claim("c", 111)!;
    assert.equal(c.sourceId, a.sourceId);
    assert.equal(storage.settleStatementReview(a, { processingStatus: "completed" }), false);
    assert.equal(storage.settleStatementReview({ ...c, policyKey: "other" }, { processingStatus: "completed" }), false);
    assert.equal(storage.settleStatementReview(c, { processingStatus: "failed", errorCode: "worker_error" }), true);
  } finally {
    await nemos.close();
  }
});

for (const backend of ["memory", "sqlite"] as const) {
  for (const explicit of [false, true]) {
    test(`alpha36 ${backend}: ${explicit ? "different explicit policies" : "same-name custom providers without policy IDs"} cannot take over`,
      async () => {
        const dir = await mkdtemp(join(tmpdir(), "nemos-statement-policy-"));
        const storage: StorageConfig = backend === "memory" ? { type: "memory" }
          : { type: "sqlite", path: join(dir, "memory.db") };
        let sentA = 0;
        let sentB = 0;
        const a = new Nemos(config(storage, "shadow", { mode: "llm", ...(explicit ? { providerPolicyId: "policy-A" } : {}) },
          async () => {
            sentA++;
            return JSON.stringify({ targetId: "s1", statementRelation: "corrects", eventRelation: "unknown",
              currentQuote: CORRECTION, targetQuote: ORIGINAL });
          }));
        const bConfig = config(storage, "shadow", { mode: "llm", ...(explicit ? { providerPolicyId: "policy-B" } : {}) },
          async () => { sentB++; return "null"; });
        const b = backend === "sqlite" ? new Nemos(bConfig) : undefined;
        const observerB = b ? undefined : new RealWorldEventShadowObserver(a.raw().storage, bConfig, {
          name: "statement-test", modelId: "custom:statement-test", async chat() { sentB++; return "null"; },
        }, () => {});
        try {
          const user = a.forUser("alice");
          const older = await user.ingest(ORIGINAL, options("m1"));
          const { archival } = await user.ingest(CORRECTION, options("m2"));
          const auditB = b?.realWorldEventShadow() ?? observerB!.auditSurface();
          const filter = { sourceId: archival.id };
          await auditB.flushStatementReviews();
          assert.equal(sentB, 0);
          assert.equal(auditB.listStatementAnalyses(access(archival), filter)[0]?.processingStatus, "pending");
          await a.realWorldEventShadow().flushStatementReviews();
          assert.equal(sentA, 1);
          assert.equal(sentB, 0);
          assert.equal(a.realWorldEventShadow().listStatementAnalyses(access(archival), filter)[0]?.verified?.targetId,
            older.archival.id);
          if (!explicit && backend === "sqlite") {
            const pending = await user.ingest(CORRECTION, options("retire-on-close"));
            await a.close();
            await auditB.flushStatementReviews();
            const [retired] = auditB.listStatementAnalyses(access(pending.archival), { sourceId: pending.archival.id });
            assert.equal(sentB, 0);
            assert.equal(retired?.processingStatus, "failed");
            assert.deepEqual(retired?.reasons, ["statement_provider_instance_closed"]);
          }
        } finally {
          await observerB?.stopStatementReviews();
          await b?.close();
          await a.close();
          await rm(dir, { recursive: true, force: true });
        }
      });
  }

  test(`alpha36 ${backend}: current audit version is first for the same source, even with limit one`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "nemos-statement-audit-order-"));
    const storage: StorageConfig = backend === "memory" ? { type: "memory" }
      : { type: "sqlite", path: join(dir, "memory.db") };
    const nemos = new Nemos(config(storage, "shadow", { mode: "local" }));
    try {
      const user = nemos.forUser("alice");
      await user.ingest(ORIGINAL, options("m1"));
      const { archival } = await user.ingest(CORRECTION, options("m2"));
      const filter = { sourceId: archival.id, limit: 1 };
      const raw = nemos.raw().storage;
      const [current] = raw.listStatementAnalysisRecords(access(archival), filter, 1);
      for (const version of ["0.7.5-alpha.9", "0.7.5-alpha.35", "0.7.5-alpha.99"]) {
        raw.insertStatementAnalysis({ ...current, version, groundingPolicy: 1, verified: null });
      }
      const [preferred] = nemos.realWorldEventShadow().listStatementAnalyses(access(archival), filter);
      assert.equal(preferred?.version, STATEMENT_SHADOW_VERSION);
      assert.notEqual(preferred?.status, "invalidated");
    } finally {
      await nemos.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("alpha36 provider policy fingerprints are model- and account-bound without storing credentials", () => {
  const first = { provider: "openai", apiKey: "test-credential-one" } as const;
  const key = resolveStatementReviewPolicy(first, "openai:fixture-model").key;
  assert.equal(resolveStatementReviewPolicy(first, "openai:fixture-model").key, key);
  assert.match(key, /^builtin:[a-f0-9]{64}$/);
  assert.notEqual(resolveStatementReviewPolicy({ ...first, apiKey: "test-credential-two" }, "openai:fixture-model").key, key);
  assert.notEqual(resolveStatementReviewPolicy(first, "openai:different-model").key, key);
  assert.notEqual(resolveStatementReviewPolicy(first, "openai:fixture-model", "external-route").key, key);
  assert.equal(resolveStatementReviewPolicy(first, undefined).recoverable, false);
  const custom = { provider: "custom", name: "same name", async chat() { return ""; } } as const;
  assert.notEqual(resolveStatementReviewPolicy(custom, "custom:same name").key,
    resolveStatementReviewPolicy(custom, "custom:same name").key);
  const explicitKey = resolveStatementReviewPolicy(custom, "custom:same name", "stable-route").key;
  assert.equal(resolveStatementReviewPolicy({ ...custom, name: "different name" }, undefined, "stable-route").key, explicitKey);
  assert.match(explicitKey, /^custom:[a-f0-9]{64}$/);
});

test("alpha36 SQLite upgrade invalidates old unbound jobs instead of sending their messages", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-statement-unbound-"));
  const storage: StorageConfig = { type: "sqlite", path: join(dir, "memory.db") };
  const writer = new Nemos(config(storage, "shadow", { mode: "llm", providerPolicyId: "pre-migration-fixture" }));
  let reader: Nemos | undefined;
  try {
    const user = writer.forUser("alice");
    await user.ingest(ORIGINAL, options("m1"));
    const { archival } = await user.ingest(CORRECTION, options("m2"));
    await writer.close();
    const db = new Database(storage.path);
    try {
      db.exec(`
        CREATE TABLE nemos_statement_review_jobs (
          queue_id INTEGER PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
          source_id TEXT NOT NULL, version TEXT NOT NULL, owner TEXT, lease_until INTEGER
        );
        INSERT INTO nemos_statement_review_jobs (tenant_id,user_id,source_id,version,owner,lease_until)
        SELECT tenant_id,user_id,source_id,version,'expired-legacy-worker',1 FROM nemos_statement_review_jobs_v2;
        DROP TABLE nemos_statement_review_jobs_v2;
      `);
    } finally {
      db.close();
    }
    let sent = 0;
    reader = new Nemos(config(storage, "shadow", { mode: "llm", providerPolicyId: "approved-current-fixture" },
      async () => { sent++; return "null"; }));
    const audit = reader.realWorldEventShadow();
    await audit.flushStatementReviews();
    assert.equal(sent, 0);
    const [row] = audit.listStatementAnalyses(access(archival), { sourceId: archival.id });
    assert.equal(row?.status, "invalidated");
    assert.equal(row?.processingStatus, "failed");
    assert.deepEqual(row?.reasons, ["statement_provider_policy_unbound"]);
    assert.equal(reader.raw().storage.get("default", "alice", "archival", archival.id)?.content, CORRECTION);
  } finally {
    await writer.close();
    await reader?.close();
    await rm(dir, { recursive: true, force: true });
  }
});
