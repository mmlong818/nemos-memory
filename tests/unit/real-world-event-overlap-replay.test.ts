import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { Nemos } from "../../src/nemos.js";
import { trustedAccessForMemory } from "../../src/real-world-event-alpha29.js";
import { extractSemanticEventCandidates, semanticObservationFragment } from "../../src/real-world-event-alpha30.js";
import { RealWorldEventShadowObserver } from "../../src/real-world-events.js";
import type { LLMProvider, Memory, NemosConfig, SemanticEventExtractionDiagnostic } from "../../src/types.js";
import { visibilityKey } from "../../src/visibility.js";

const row = (evidence: string, objects = ["brass"], time_text?: string) => ({
  evidence, subject: "Mira", predicate: "polished", objects, time_text,
});

function extract(content: string, events: unknown[]) {
  const memory = { content, layer: "archival", scope: "global" } as Memory;
  return extractSemanticEventCandidates(memory, {
    tenantId: "test", userId: "test", spaceId: memory.scope, visibilityKey: visibilityKey(memory, "test"),
  }, { provider: { name: "fixture", chat: async () => JSON.stringify({ events }) } });
}

test("crossing quotes with the same source action preserve their complete grounded union", async () => {
  const content = "During setup, Mira polished brass beside the door";
  const left = row("During setup, Mira polished brass");
  const right = row("Mira polished brass beside the door");
  const result = await extract(content, [left, right]);
  const reversed = await extract(content, [right, left]);
  assert.deepEqual(result.candidates, reversed.candidates);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0]?.evidence, content);
  assert.deepEqual(result.candidates[0]?.fragment, { start: 0, end: content.length });
  assert.deepEqual(result.diagnostics.filter(({ accepted }) => accepted).map(({ fragment }) => fragment),
    [{ start: 0, end: content.length }]);
});

test("overlapping quotes retain both independently grounded conflicting times", async () => {
  const content = "2026-03-04, Mira polished brass on 2026-03-06";
  const result = await extract(content, [
    row("2026-03-04, Mira polished brass", ["brass"], "2026-03-04"),
    row("Mira polished brass on 2026-03-06", ["brass"], "2026-03-06"),
  ]);
  assert.deepEqual(result.candidates.map(({ time }) => time.start), [
    "2026-03-04T00:00:00", "2026-03-06T00:00:00",
  ]);
  assert.equal(result.diagnostics.filter(({ accepted }) => accepted).length, 2);
});

test("overlap cannot erase the only known time even when the other quote has multiple dates", async () => {
  const dated = "2026-03-04, Mira polished brass";
  const unresolved = "Mira polished brass between 2026-03-06 and 2026-03-08";
  const result = await extract("2026-03-04, " + unresolved, [
    row(dated, ["brass"], "2026-03-04"), row(unresolved),
  ]);
  assert.deepEqual(result.candidates.map(({ evidence, time }) => [evidence, time.start]), [
    [dated, "2026-03-04T00:00:00"], [unresolved, null],
  ]);
});

test("agreeing grounded dates still allow a lossless overlap fold", async () => {
  const content = "2026-03-04, Mira polished brass on 2026-03-04";
  const result = await extract(content, [
    row("2026-03-04, Mira polished brass"), row("Mira polished brass on 2026-03-04"),
  ]);
  assert.deepEqual(result.candidates.map(({ evidence, time }) => [evidence, time.start]), [[content, "2026-03-04T00:00:00"]]);
});

test("overlapping interpretations with different objects are not combined", async () => {
  const content = "During setup, Mira polished brass and copper";
  const result = await extract(content, [row(content, ["brass"]), row("Mira polished brass and copper", ["copper"])]);
  assert.deepEqual(result.candidates.map(({ objects }) => objects), [["brass"], ["copper"]]);
});

test("equal actions at genuinely different offsets are not combined", async () => {
  const first = "Before lunch, Mira polished brass";
  const second = "after lunch, Mira polished brass";
  const result = await extract(`${first}; ${second}`, [row(second), row(first)]);
  assert.deepEqual(result.candidates.map(({ evidence }) => evidence), [first, second]);
});

test("punctuation survives overlap folding without changing a covered legacy classification", async () => {
  const content = "I called Dev.";
  const local = await extract(content, []);
  const replay = await extract(content, [
    { evidence: content, predicate: "called", subject: "I" },
    { evidence: "I called", predicate: "called", subject: "I" },
  ]);
  assert.equal(replay.candidates.length, 1);
  assert.equal(replay.candidates[0]?.evidence, content);
  assert.deepEqual(replay.candidates[0]?.fragment, { start: 0, end: content.length });
  assert.equal(replay.candidates[0]?.eventType, local.candidates[0]?.eventType);
  assert.equal(replay.candidates[0]?.actionKey, local.candidates[0]?.actionKey);
  assert.equal(replay.candidates[0]?.identityAnchor, local.candidates[0]?.identityAnchor);
  assert.deepEqual(semanticObservationFragment(replay.candidates[0]!), local.candidates[0]?.fragment);
});

test("a predicate phrase can quote its own object in English, Chinese and Japanese", async () => {
  for (const [evidence, subject, predicate, object] of [
    ["Mira traveled to Kyoto.", "Mira", "traveled to Kyoto", "Kyoto"],
    ["\u5f53\u65e5\uff0c\u7c73\u62c9\u524d\u5f80\u5317\u4eac\u3002", "\u7c73\u62c9", "\u524d\u5f80\u5317\u4eac", "\u5317\u4eac"],
    ["\u30df\u30e9\u306f\u4eac\u90fd\u3092\u8a2a\u308c\u305f\u3002", "\u30df\u30e9", "\u4eac\u90fd\u3092\u8a2a\u308c\u305f", "\u4eac\u90fd"],
  ] as const) {
    const prefix = "\u{1f4cd} ";
    const content = prefix + evidence;
    const result = await extract(content, [{ evidence, subject, predicate, objects: [object] }]);
    const item = result.candidates.find(({ extractionChannel }) => extractionChannel === "llm");
    assert.ok(item, evidence);
    assert.deepEqual(item.objects, [object]);
    assert.equal(item.evidence, evidence);
    assert.deepEqual(item.fragment, { start: prefix.length, end: content.length });
    assert.equal(content.slice(item.fragment.start, item.fragment.end), item.evidence);
  }
});

test("predicate arguments do not admit substrings, unsupported subjects or clipped conditions", async () => {
  const evidence = "Mira traveled to Kyoto";
  const raw = { evidence, predicate: "traveled to Kyoto", subject: "Mira", objects: ["Kyoto"] };
  const validText = await extract(evidence, [
    { ...raw, objects: ["yoto"] },
    { ...raw, objects: ["Mira"] },
    { ...raw, subject: "Kyoto" },
  ]);
  assert.deepEqual(validText.diagnostics.filter(({ channel }) => channel === "llm").map(({ codes }) => codes[0]),
    ["object_not_grounded", "object_not_grounded", "subject_not_grounded"]);
  const conditional = await extract(`If ${evidence}, a letter would follow.`, [raw]);
  assert.equal(conditional.candidates.length, 0);
  assert.ok(conditional.diagnostics.some(({ codes }) => codes.includes("non_assertive_evidence")));
});

test("a model object does not cross a clause boundary or an intervening repetition of the action", async () => {
  for (const suffix of ["; Dev handled copper", ", then Mira polished copper", " and Mira polished copper", ", Dev shipped copper", ", but Dev took copper"]) {
    const evidence = "Mira polished brass" + suffix;
    const result = await extract(evidence, [row(evidence, ["copper"])]);
    assert.deepEqual(result.diagnostics.filter(({ channel }) => channel === "llm").map(({ codes }) => codes[0]),
      ["object_not_grounded"], evidence);
  }
  const list = "At noon, Mira polished brass, copper and bronze";
  const result = await extract(list, [row(list, ["brass", "copper", "bronze"])]);
  assert.deepEqual(result.candidates[0]?.objects, ["brass", "copper", "bronze"]);
});

test("an action cannot borrow a neighboring clause's date with or without a model time claim", async () => {
  const content = "Mira polished brass; on 2026-08-12 Dev sanded copper.";
  for (const time of [undefined, "2026-08-12"]) {
    const result = await extract(content, [row(content, ["brass"], time)]);
    const polished = result.candidates.filter(({ predicate }) => predicate === "polished");
    assert.ok(polished.length > 0);
    assert.ok(polished.every(({ time }) => time.start === null));
    if (time) assert.ok(result.diagnostics.some(({ codes }) => codes.includes("time_not_grounded")));
  }
  const positives = await extract(content, [
    { evidence: content, subject: "Dev", predicate: "sanded", objects: ["copper"], time_text: "2026-08-12" },
  ]);
  assert.ok(positives.candidates.some(({ predicate, time }) => predicate === "sanded" && time.start === "2026-08-12T00:00:00"));
});

const baseline = process.env.NEMOS_A37_BASELINE_SRC;
const alpha36 = process.env.NEMOS_A36_BASELINE_DIST;
for (const [writer, moduleRoot, extension] of [["frozen", baseline, "ts"], ["alpha36", alpha36, "js"]] as const) {
  test(`${writer}: a real SQLite prefix resumes the missing suffix only`,
    { skip: !moduleRoot && "set the original SDK module path" }, async () => {
      assert.ok(moduleRoot);
      const load = (base: string) => import(pathToFileURL(join(resolve(moduleRoot), `${base}.${extension}`)).href);
      const previous = await load("nemos") as typeof import("../../src/nemos.js");
      const priorObserver = await load("real-world-events") as typeof import("../../src/real-world-events.js");
      const directory = await mkdtemp(join(tmpdir(), "nemos-a37-review3-"));
      const config: NemosConfig = {
        storage: { type: "sqlite", path: join(directory, "events.sqlite") },
        llm: { provider: "custom", name: "unused", chat: async () => '{"memories":[]}' },
        worker: { manualWorker: true },
      };
      const first = "Mira polished brass";
      const second = "Dev repaired the latch";
      let batch: unknown[] = [row(first), null, { evidence: second, subject: "Dev", predicate: "repaired", objects: ["the latch"] }];
      const provider: LLMProvider = { name: "fixture", chat: async () => JSON.stringify({ events: batch }) };
      const shadow: NemosConfig = {
        ...config, features: { realWorldEvents: { mode: "shadow", semanticExtraction: { mode: "llm", provider } } },
      };
      const warnings: unknown[] = [];
      const log = (_level: string, _message: string, meta?: Record<string, unknown>) => { warnings.push(meta?.err); };
      const old = new previous.Nemos(config);
      try {
        let archival: Memory;
        let firstId: string;
        try {
          archival = (await old.forUser("replay").ingest(`${first}; ${second}.`, { skipAnalysis: true })).archival;
          const storage = old.raw().storage;
          const insert = storage.insertRealWorldEventCandidate;
          let calls = 0;
          storage.insertRealWorldEventCandidate = function (...args) {
            if (++calls === 2) throw new Error("interrupted before second transaction");
            return insert.apply(this, args);
          };
          await new priorObserver.RealWorldEventShadowObserver(storage, shadow, provider, log)
            .observeCommitted("default", "replay", archival);
          assert.equal(calls, 2);
          assert.match(String(warnings.pop()), /interrupted/);
          const events = storage.listRealWorldEvents(trustedAccessForMemory("default", "replay", archival));
          assert.equal(events.length, 1);
          firstId = events[0]!.id;
        } finally {
          await old.close();
        }
        assert.equal(config.storage.type, "sqlite");
        const partialDb = config.storage.path;
        for (const alteration of ["modified", "deleted", "retracted", "orphaned-operation"] as const) {
          const file = join(directory, alteration + ".sqlite");
          await copyFile(partialDb, file);
          if (alteration !== "retracted") {
            const raw = new Database(file);
            try {
              if (alteration === "modified") {
                raw.prepare("UPDATE real_world_events SET revision=revision+1 WHERE id=?").run(firstId);
              } else if (alteration === "deleted") {
                raw.prepare("DELETE FROM real_world_events WHERE id=?").run(firstId);
              } else {
                raw.prepare(`INSERT INTO real_world_event_operations
                  SELECT 'orphan-op', tenant_id, user_id, space_id, visibility_key, kind, 'missing-observation',
                    source_memory_id, 'orphan-key', resolver_version, created_at, payload_json
                  FROM real_world_event_operations WHERE source_memory_id=? LIMIT 1`).run(archival.id);
              }
            } finally { raw.close(); }
          }
          const probe = new Nemos({ ...config, storage: { type: "sqlite", path: file } });
          try {
            const storage = probe.raw().storage;
            if (alteration === "retracted") {
              storage.retractRealWorldObservationsBySource("default", "replay", archival.id, archival.created_at, "test");
            }
            const observer = new RealWorldEventShadowObserver(storage, shadow, provider, log);
            const access = trustedAccessForMemory("default", "replay", archival);
            const before = observer.auditSurface().diagnose(access);
            const response = JSON.stringify({ events: batch });
            await assert.rejects(observer.repairHistoricalProjection("default", "replay", archival, {
              contract: writer === "frozen" ? "pre-overlap" : "alpha36",
              response, responseSha256: createHash("sha256").update(response).digest("hex"),
            }), /repair refused|idempotency key payload conflict/);
            assert.deepEqual(observer.auditSurface().diagnose(access), before, alteration);
          } finally { await probe.close(); }
        }
        const reopened = new Nemos(config);
        try {
          const storage = reopened.raw().storage;
          const observer = new RealWorldEventShadowObserver(storage, shadow, provider, log);
          const access = trustedAccessForMemory("default", "replay", archival);
          const before = observer.auditSurface().diagnose(access);
          await observer.observeCommitted("default", "replay", { ...archival, id: "unavailable-archival-fixture" });
          assert.match(String(warnings.pop()), /archival source is unavailable/);
          assert.deepEqual(observer.auditSurface().diagnose(access), before);
          const valid = batch;
          batch = batch.slice(0, 2);
          await observer.observeCommitted("default", "replay", archival);
          assert.ok(warnings.pop());
          assert.deepEqual(observer.auditSurface().diagnose(access), before);
          batch = valid;
          await observer.observeCommitted("default", "replay", archival);
          assert.deepEqual(warnings, []);
          const after = observer.auditSurface().diagnose(access);
          assert.equal(after.events.length, 2);
          assert.deepEqual(after.events.find(({ id }) => id === firstId), before.events[0]);
          await observer.observeCommitted("default", "replay", archival);
          assert.deepEqual(warnings, []);
          assert.deepEqual(observer.auditSurface().diagnose(access), after);
        } finally {
          await reopened.close();
        }
      } finally {
        if (resolve(directory).startsWith(join(resolve(tmpdir()), "nemos-a37-review3-"))) {
          await rm(directory, { recursive: true, force: true });
        }
      }
    });
}

test("a model-only suffix requires a verified transcript and an intact historical prefix",
  { skip: !baseline && "set the frozen SDK source path" }, async () => {
    assert.ok(baseline);
    const load = (base: string) => import(pathToFileURL(join(resolve(baseline), base + ".ts")).href);
    const previous = await load("nemos") as typeof import("../../src/nemos.js");
    const priorObserver = await load("real-world-events") as typeof import("../../src/real-world-events.js");
    const directory = await mkdtemp(join(tmpdir(), "nemos-a37-review3-"));
    const file = join(directory, "transcript.sqlite");
    const config: NemosConfig = {
      storage: { type: "sqlite", path: file },
      llm: { provider: "custom", name: "unused", chat: async () => '{"memories":[]}' },
      worker: { manualWorker: true },
    };
    const first = "At noon, Mira polished brass";
    const second = "near dusk, Dev sanded copper";
    const response = JSON.stringify({ events: [row(first), {
      evidence: second, subject: "Dev", predicate: "sanded", objects: ["copper"],
    }] });
    let calls = 0;
    const provider: LLMProvider = { name: "fixture", chat: async () => { calls++; return response; } };
    const shadow: NemosConfig = {
      ...config, features: { realWorldEvents: { mode: "shadow", semanticExtraction: { mode: "llm", provider } } },
    };
    const warnings: unknown[] = [];
    const log = (_level: string, _message: string, meta?: Record<string, unknown>) => { warnings.push(meta?.err); };
    try {
      const old = new previous.Nemos(config);
      let archival: Memory;
      try {
        archival = (await old.forUser("replay").ingest(`${first}; ${second}.`, { skipAnalysis: true })).archival;
        const storage = old.raw().storage;
        const insert = storage.insertRealWorldEventCandidate;
        let writes = 0;
        storage.insertRealWorldEventCandidate = function (...args) {
          if (++writes === 2) throw new Error("fixture interrupted");
          return insert.apply(this, args);
        };
        await new priorObserver.RealWorldEventShadowObserver(storage, shadow, provider, log)
          .observeCommitted("default", "replay", archival);
        assert.match(String(warnings.pop()), /fixture interrupted/);
      } finally { await old.close(); }
      const reopened = new Nemos(config);
      try {
        const observer = new RealWorldEventShadowObserver(reopened.raw().storage, shadow, provider, log);
        const access = trustedAccessForMemory("default", "replay", archival);
        const before = observer.auditSurface().diagnose(access);
        assert.equal(before.events.length, 1);
        await observer.observeCommitted("default", "replay", archival);
        assert.match(String(warnings.pop()), /not locally reproducible/);
        assert.deepEqual(observer.auditSurface().diagnose(access), before);
        const transcript = { contract: "pre-overlap" as const, response, responseSha256: createHash("sha256").update(response).digest("hex") };
        await assert.rejects(observer.repairHistoricalProjection("default", "replay", archival, {
          ...transcript, responseSha256: "0".repeat(64),
        }), /invalid historical repair evidence/);
        assert.equal(await observer.repairHistoricalProjection("default", "replay", archival, transcript), 1);
        assert.equal(observer.auditSurface().diagnose(access).events.length, 2);
        assert.equal(await observer.repairHistoricalProjection("default", "replay", archival, transcript), 0);
        assert.equal(calls, 2, "explicit repair uses only the supplied transcript");
      } finally { await reopened.close(); }
    } finally {
      if (resolve(directory).startsWith(join(resolve(tmpdir()), "nemos-a37-review3-"))) {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

test("a pre-patch SQLite database replays without changing observation or projection identity",
  { skip: !baseline && "NEMOS_A37_BASELINE_SRC must point to the pre-patch SDK source" }, async () => {
    assert.ok(baseline);
    const previous = await import(pathToFileURL(join(resolve(baseline), "nemos.ts")).href) as typeof import("../../src/nemos.js");
    const previousObserver = await import(pathToFileURL(join(resolve(baseline), "real-world-events.ts")).href) as typeof import("../../src/real-world-events.js");
    const directory = await mkdtemp(join(tmpdir(), "nemos-a37-review2-"));
    const full = "I called Dev.";
    const short = "I called";
    let batch: unknown[] = [
      { evidence: full, predicate: "called", subject: "I" },
      { evidence: short, predicate: "called", subject: "I" },
    ];
    const provider: LLMProvider = { name: "fixture", chat: async () => JSON.stringify({ events: batch }) };
    const config: NemosConfig = {
      storage: { type: "sqlite", path: join(directory, "events.sqlite") },
      llm: { provider: "custom", name: "unused", chat: async () => '{"memories":[]}' },
      worker: { manualWorker: true },
    };
    const shadowConfig: NemosConfig = {
      ...config, features: { realWorldEvents: { mode: "shadow", semanticExtraction: { mode: "llm", provider } } },
    };
    const warnings: unknown[] = [];
    const log = (_level: string, _message: string, meta?: Record<string, unknown>) => { warnings.push(meta?.err); };
    const old = new previous.Nemos(config);
    try {
      let archival: Memory;
      let before: ReturnType<ReturnType<RealWorldEventShadowObserver["auditSurface"]>["diagnose"]>;
      try {
        const ingest = await old.forUser("replay").ingest(full, { skipAnalysis: true });
        archival = ingest.archival;
        const writer = new previousObserver.RealWorldEventShadowObserver(old.raw().storage, shadowConfig, provider, log);
        await writer.observeCommitted("default", "replay", archival);
        before = writer.auditSurface().diagnose(trustedAccessForMemory("default", "replay", archival));
        assert.deepEqual(warnings, []);
        assert.ok(before.events.length > 0);
      } finally {
        await old.close();
      }
      const reopened = new Nemos(config);
      try {
        const observer = new RealWorldEventShadowObserver(reopened.raw().storage, shadowConfig, provider, log);
        const access = trustedAccessForMemory("default", "replay", archival);
        batch = [...batch].reverse();
        await observer.observeCommitted("default", "replay", archival);
        assert.deepEqual(warnings, []);
        const after = observer.auditSurface().diagnose(access);
        assert.deepEqual(after, before);

        await observer.observeCommitted("default", "replay", { ...archival, event_at: "2026-08-18T00:00:00Z" });
        batch = batch.slice(0, 1);
        await observer.observeCommitted("default", "replay", archival);
        assert.equal(warnings.length, 2);
        assert.ok(warnings.every((warning) => /idempotency key payload conflict/.test(String(warning))));
        assert.deepEqual(observer.auditSurface().diagnose(access), before);
      } finally {
        await reopened.close();
      }
    } finally {
      if (resolve(directory).startsWith(join(resolve(tmpdir()), "nemos-a37-review2-"))) {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });

for (const [backend, historical] of [["memory", false], ["memory", true], ["sqlite", true]] as const) {
  test(`${backend} (${historical ? "historical" : "canonical"}): permutations replay but real payload changes conflict`, async () => {
    const raw = { evidence: "After setup, Mira polished brass", subject: "Mira", predicate: "polished", objects: ["brass"] };
    const config: NemosConfig = {
      storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: ":memory:" },
      llm: { provider: "custom", name: "unused", chat: async () => '{"memories":[]}' },
      worker: { manualWorker: true },
    };
    const nemos = new Nemos(config);
    let events: unknown[] = [null, raw, raw];
    const provider: LLMProvider = { name: "fixture", chat: async () => JSON.stringify({ events }) };
    const warnings: unknown[] = [];
    try {
      const storage = nemos.raw().storage;
      const { archival } = await nemos.forUser("replay").ingest(raw.evidence, { skipAnalysis: true });
      const observer = new RealWorldEventShadowObserver(storage, {
        ...config, features: { realWorldEvents: { mode: "shadow", semanticExtraction: { mode: "llm", provider } } },
      }, provider, (_level, _message, meta) => { warnings.push(meta?.err); });
      const access = trustedAccessForMemory("default", "replay", archival);
      const insert = storage.insertRealWorldObservation;
      if (historical) {
        storage.insertRealWorldObservation = function (observation, operation) {
          const diagnostics = observation.asserted_attributes.semantic_extraction_diagnostics as SemanticEventExtractionDiagnostic[] | undefined;
          if (diagnostics) {
            observation.asserted_attributes.semantic_extraction_diagnostics = diagnostics.slice().reverse()
              .map((item, index) => ({ ...item, candidate_index: index }));
          }
          return insert.call(this, observation, operation);
        };
      }
      await observer.observeCommitted("default", "replay", archival);
      storage.insertRealWorldObservation = insert;
      const before = storage.listRealWorldObservations(access);
      assert.equal(before.length, 2);
      events = [raw, raw, null];
      await observer.observeCommitted("default", "replay", archival);
      assert.deepEqual(warnings, []);
      assert.deepEqual(storage.listRealWorldObservations(access), before);

      await observer.observeCommitted("default", "replay", { ...archival, event_at: "2026-08-18T00:00:00Z" });
      events = [raw, null];
      await observer.observeCommitted("default", "replay", archival);
      assert.equal(warnings.length, 2);
      assert.ok(warnings.every((warning) => /idempotency key payload conflict/.test(String(warning))));
      assert.deepEqual(storage.listRealWorldObservations(access), before);
    } finally {
      await nemos.close();
    }
  });
}
