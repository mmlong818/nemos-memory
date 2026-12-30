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

test("alpha35 llm statements only receive same-conversation, same-scope, same-partition archival history", async () => {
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
    assert.deepEqual(payloads.map(({ current, candidates }) => [current, candidates.map(({ text }) => text)]),
      [[CORRECTION, [ORIGINAL]]]);
    const audit = nemos.realWorldEventShadow();
    const [entry] = audit.listStatementAnalyses(access(latest.archival), { sourceId: latest.archival.id });
    assert.deepEqual(entry.candidateIds, [older.archival.id]);
    assert.equal(entry.verified?.targetId, older.archival.id);
    assert.deepEqual(audit.listStatementAnalyses(access(sensitive), { sourceId: sensitive.id }), []);
  } finally {
    await nemos.close();
  }
});

test("alpha35 blocks a second request and discards model output after source revocation", async () => {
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
    assert.equal(calls, 1);
    assert.deepEqual(nemos.raw().storage.listStatementAnalysisRecords(
      access(latest.archival), { sourceId: latest.archival.id }, 10,
    ), []);
    assert.equal(nemos.raw().storage.get("default", "alice", "archival", latest.archival.id)?.content, CORRECTION);
  } finally {
    await nemos.close();
  }
});

test("alpha35 proposal and review share one model deadline", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-04-02T12:00:00.123Z") });
  let clock = 1000;
  t.mock.method(performance, "now", () => clock);
  let announceReview!: (signal: AbortSignal | undefined) => void;
  const reviewStarted = new Promise<AbortSignal | undefined>((resolve) => { announceReview = resolve; });
  let calls = 0;
  const nemos = new Nemos(config({ type: "memory" }, "shadow", { mode: "llm", timeoutMs: 1000 },
    async (_system, _payload, options) => {
      if (++calls === 1) {
        clock += 800;
        return JSON.stringify({ targetId: "s1", statementRelation: "corrects",
          eventRelation: "precedes", currentQuote: CORRECTION, targetQuote: ORIGINAL });
      }
      announceReview(options?.signal);
      return new Promise<string>((resolve) => {
        options?.signal?.addEventListener("abort", () => resolve("null"), { once: true });
      });
    }));
  try {
    const user = nemos.forUser("alice");
    await user.ingest(ORIGINAL, options("m1"));
    const pending = user.ingest(CORRECTION, options("m2"));
    const signal = await Promise.race([reviewStarted, pending.then(() => undefined)]);
    assert.ok(signal, "review receives an abort signal");
    clock += 199;
    t.mock.timers.tick(199);
    assert.equal(signal.aborted, false);
    clock++;
    t.mock.timers.tick(1);
    const abortedAtDeadline = signal.aborted;
    if (!abortedAtDeadline) t.mock.timers.tick(1000);
    const { archival } = await pending;
    assert.equal(abortedAtDeadline, true, "review cannot reset the total budget");
    assert.equal(calls, 2);
    const [entry] = nemos.realWorldEventShadow().listStatementAnalyses(access(archival), { sourceId: archival.id });
    assert.ok(entry.reasons.includes("review_timeout"));
    assert.equal(entry.diagnostics?.providerCalls, 2);
    assert.equal(entry.diagnostics?.review, "timeout");
    assert.equal(entry.proposal?.eventRelation, "precedes");
    assert.equal(entry.verified?.statementRelation, "corrects");
    assert.equal(entry.verified?.eventRelation, "unknown");
  } finally {
    await nemos.close();
  }
});

test("alpha35 provider failure leaves archival ingest and recall identical to event off and default shadow", async () => {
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
  assert.equal(enabled.reads[0]?.verified, null);
  assert.deepEqual(enabled.items, off.items);
  assert.deepEqual(read.items, off.items);
  assert.deepEqual(defaultShadow.items, off.items);
});
