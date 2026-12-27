import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { analyze } from "../../src/analyzer.js";
import { Nemos, type LLMConfig, type LLMProvider, type ScenarioProfile } from "../../src/index.js";
import { InMemoryStorage } from "../../src/storage.js";
import { chunkContent } from "../../src/utils/chunking.js";

const PROFILE: ScenarioProfile = { name: "chunk-test", chunking: { maxChars: 80, overlap: 0 } };

function contentWithBlocks(count: number): string {
  return Array.from({ length: count }, (_, index) =>
    `## BLOCK-${index}\n${String(index).repeat(52)}`).join("\n");
}

function blockIndex(user: string): number {
  const match = user.match(/BLOCK-(\d+)/);
  if (!match) throw new Error(`missing block marker: ${user.slice(0, 80)}`);
  return Number(match[1]);
}

function responseFor(index: number): string {
  return JSON.stringify({
    archival: {
      arousal: { value: 0, signal_sources: [] },
      surprise: { value: 0, basis: "chunk-test" },
    },
    derived: [{
      layer: "semantic",
      content: `fact-${index}`,
      type: "project",
      source: { authoritative: false, origin: "chunk-test", chain_depth: 1 },
      arousal: { value: 0, signal_sources: [] },
      surprise: { value: 0, basis: "chunk-test" },
    }],
  });
}

function assertChunkCount(content: string, expected: number): void {
  assert.equal(chunkContent(content, PROFILE.chunking).length, expected);
}

test("chunk extraction defaults to concurrency 3 and merges out-of-order completions by input order", async () => {
  const content = contentWithBlocks(6);
  assertChunkCount(content, 6);
  let active = 0;
  let maxActive = 0;
  const completed: number[] = [];
  const llm: LLMProvider = {
    name: "concurrency-order",
    modelId: "custom:concurrency-order-v1",
    chat: async (_system, user) => {
      const index = blockIndex(user);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, (6 - index) * 4));
      active -= 1;
      completed.push(index);
      return responseFor(index);
    },
  };
  const result = await analyze(content, "scope", llm, undefined, { profile: PROFILE });
  assert.equal(maxActive, 3);
  assert.notDeepEqual(completed, [0, 1, 2, 3, 4, 5]);
  assert.deepEqual(result.derived.map((memory) => memory.content),
    ["fact-0", "fact-1", "fact-2", "fact-3", "fact-4", "fact-5"]);
});

test("extractionConcurrency 1 preserves the prior serial scheduling behavior", async () => {
  const content = contentWithBlocks(4);
  let active = 0;
  let maxActive = 0;
  const calls: number[] = [];
  const llm: LLMProvider = {
    name: "serial",
    modelId: "custom:serial-v1",
    chat: async (_system, user) => {
      const index = blockIndex(user);
      calls.push(index);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 2));
      active -= 1;
      return responseFor(index);
    },
  };
  await analyze(content, "scope", llm, undefined, {
    profile: PROFILE,
    extractionConcurrency: 1,
  });
  assert.equal(maxActive, 1);
  assert.deepEqual(calls, [0, 1, 2, 3]);
});

test("a failed chunk stops new scheduling, waits in-flight work, and retry only fills missing chunks", async () => {
  const content = contentWithBlocks(6);
  const storage = new InMemoryStorage();
  let fail = true;
  const firstCalls: number[] = [];
  const retryCalls: number[] = [];
  let phase: "first" | "retry" = "first";
  const llm: LLMProvider = {
    name: "resume",
    modelId: "custom:resume-v1",
    chat: async (_system, user) => {
      const index = blockIndex(user);
      (phase === "first" ? firstCalls : retryCalls).push(index);
      if (fail && index === 1) {
        await new Promise((resolve) => setTimeout(resolve, 1));
        throw new Error("injected chunk failure");
      }
      await new Promise((resolve) => setTimeout(resolve, 15));
      return responseFor(index);
    },
  };
  const options = {
    profile: PROFILE,
    extractionConcurrency: 3,
    checkpoint: { storage, tenantId: "tenant", userId: "user", eventId: "event" },
  };
  await assert.rejects(() => analyze(content, "scope", llm, undefined, options), /injected chunk failure/);
  assert.deepEqual(firstCalls.sort((a, b) => a - b), [0, 1, 2]);

  fail = false;
  phase = "retry";
  const result = await analyze(content, "scope", llm, undefined, options);
  assert.deepEqual(retryCalls, [1, 3, 4, 5]);
  assert.deepEqual(result.derived.map((memory) => memory.content),
    ["fact-0", "fact-1", "fact-2", "fact-3", "fact-4", "fact-5"]);
});

test("chunk checkpoints are isolated by tenant, user, event, space, model, prompt, and input configuration", async () => {
  const storage = new InMemoryStorage();
  const content = contentWithBlocks(2);
  let fail = true;
  const seedCalls: number[] = [];
  const seedLlm: LLMProvider = {
    name: "isolation",
    modelId: "custom:isolation-v1",
    chat: async (_system, user) => {
      const index = blockIndex(user);
      seedCalls.push(index);
      if (fail && index === 1) throw new Error("seed failure");
      return responseFor(index);
    },
  };
  const baseCheckpoint = { storage, tenantId: "tenant-a", userId: "user-a", eventId: "event-a" };
  await assert.rejects(() => analyze(content, "scope", seedLlm, undefined, {
    profile: PROFILE, extractionConcurrency: 1, checkpoint: baseCheckpoint,
  }), /seed failure/);
  assert.deepEqual(seedCalls, [0, 1]);

  fail = false;
  const variants: Array<{
    label: string;
    llm: LLMProvider;
    profile: ScenarioProfile;
    checkpoint: typeof baseCheckpoint;
    content: string;
    scope?: string;
  }> = [
    { label: "tenant", llm: seedLlm, profile: PROFILE, checkpoint: { ...baseCheckpoint, tenantId: "tenant-b" }, content },
    { label: "user", llm: seedLlm, profile: PROFILE, checkpoint: { ...baseCheckpoint, userId: "user-b" }, content },
    { label: "event", llm: seedLlm, profile: PROFILE, checkpoint: { ...baseCheckpoint, eventId: "event-b" }, content },
    { label: "space", llm: seedLlm, profile: PROFILE, checkpoint: baseCheckpoint, content, scope: "scope-b" },
    { label: "model", llm: { ...seedLlm, modelId: "custom:isolation-v2" }, profile: PROFILE, checkpoint: baseCheckpoint, content },
    {
      label: "prompt",
      llm: seedLlm,
      profile: { ...PROFILE, promptAddendum: "different prompt configuration" },
      checkpoint: baseCheckpoint,
      content,
    },
    { label: "input", llm: seedLlm, profile: PROFILE, checkpoint: baseCheckpoint, content: content.replace("BLOCK-0", "BLOCK-9") },
  ];
  for (const variant of variants) {
    const calls: number[] = [];
    const llm: LLMProvider = {
      ...variant.llm,
      chat: async (_system, user) => {
        const index = blockIndex(user);
        calls.push(index);
        return responseFor(index);
      },
    };
    await analyze(variant.content, variant.scope ?? "scope", llm, undefined, {
      profile: variant.profile,
      extractionConcurrency: 1,
      checkpoint: variant.checkpoint,
    });
    assert.equal(calls.length, 2, `${variant.label} unexpectedly reused another checkpoint namespace`);
  }
});

test("concurrent synchronous retryEventId is exclusive, releases after failure, and rejects completed reentry", async () => {
  const content = contentWithBlocks(4);
  let phase: "fail" | "blocked-retry" | "done" = "fail";
  let unblock!: () => void;
  let markStarted!: () => void;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const retryCalls: number[] = [];
  const nemos = new Nemos({
    storage: { type: "memory" },
    llm: {
      provider: "custom",
      name: "exclusive-sync-retry",
      chat: async (_system, user) => {
        const index = blockIndex(user);
        if (phase === "fail" && index === 1) throw new Error("initial failure");
        if (phase !== "fail") retryCalls.push(index);
        if (phase === "blocked-retry" && index === 1) {
          markStarted();
          await gate;
        }
        return responseFor(index);
      },
    },
    features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 1 },
    worker: { manualWorker: true },
  });
  try {
    const user = nemos.forUser("user");
    await assert.rejects(() => user.ingest(content, { scope: "scope", scenario: PROFILE }), /initial failure/);
    const event = nemos.raw().storage.list("default", "user", "archival", { limit: 1 })[0]!;

    phase = "blocked-retry";
    const firstRetry = user.ingest(content, {
      scope: "scope", scenario: PROFILE, retryEventId: event.id,
    });
    await started;
    await assert.rejects(() => user.ingest(content, {
      scope: "scope", scenario: PROFILE, retryEventId: event.id,
    }), /extraction already in progress/);
    unblock();
    const result = await firstRetry;
    phase = "done";
    assert.equal(result.archival.id, event.id);
    assert.deepEqual(retryCalls, [1, 2, 3]);
    await assert.rejects(() => user.ingest(content, {
      scope: "scope", scenario: PROFILE, retryEventId: event.id,
    }), /already complete/);
    assert.deepEqual(retryCalls, [1, 2, 3]);
  } finally {
    unblock();
    await nemos.close();
  }
});

test("a background extraction lease prevents synchronous retry from crossing the same event", async () => {
  const content = contentWithBlocks(3);
  let unblock!: () => void;
  let markStarted!: () => void;
  const gate = new Promise<void>((resolve) => { unblock = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const calls: number[] = [];
  const nemos = new Nemos({
    storage: { type: "memory" },
    llm: {
      provider: "custom",
      name: "background-cross-protection",
      chat: async (_system, user) => {
        const index = blockIndex(user);
        calls.push(index);
        if (index === 0) {
          markStarted();
          await gate;
        }
        return responseFor(index);
      },
    },
    features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 1 },
    worker: { manualWorker: true },
  });
  try {
    const user = nemos.forUser("user");
    const handle = await user.ingest(content, {
      scope: "scope", scenario: PROFILE, background: true,
    });
    const tick = nemos.runWorkerTick();
    await started;
    await assert.rejects(() => user.ingest(content, {
      scope: "scope", scenario: PROFILE, retryEventId: handle.archival.id,
    }), /managed by the background queue/);
    unblock();
    await tick;
    assert.deepEqual(calls, [0, 1, 2]);
    assert.equal((await user.getIngestStatus(handle.id))?.status, "completed");
  } finally {
    unblock();
    await nemos.close();
  }
});

test("synchronous retry cannot change the original visibility boundary", async () => {
  const content = contentWithBlocks(3);
  let fail = true;
  const nemos = new Nemos({
    storage: { type: "memory" },
    llm: chunkLlm("visibility-retry", [], () => fail, 1),
    features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 1 },
    worker: { manualWorker: true },
  });
  try {
    const user = nemos.forUser("user");
    const originalVisibility = { owner: { kind: "team" as const, id: "team-a" } };
    await assert.rejects(() => user.ingest(content, {
      scope: "scope", scenario: PROFILE, visibility: originalVisibility,
    }), /injected chunk failure/);
    const event = nemos.raw().storage.list("default", "user", "archival", { limit: 1 })[0]!;
    fail = false;
    await assert.rejects(() => user.ingest(content, {
      scope: "scope",
      scenario: PROFILE,
      retryEventId: event.id,
      visibility: { owner: { kind: "team", id: "team-b" } },
    }), /visibility must match/);
    const result = await user.ingest(content, {
      scope: "scope", scenario: PROFILE, retryEventId: event.id, visibility: originalVisibility,
    });
    assert.equal(result.archival.id, event.id);
  } finally {
    await nemos.close();
  }
});

test("synchronous retry rejects same-name scenario privacy, utterance, and prompt downgrades", async () => {
  const content = contentWithBlocks(3);
  let fail = true;
  const original: ScenarioProfile = {
    ...PROFILE,
    name: "stable-profile",
    promptAddendum: "retain the original profile",
    privacy: { sensitive: true },
    utteranceMode: "quoted",
  };
  const nemos = new Nemos({
    storage: { type: "memory" },
    llm: chunkLlm("profile-retry", [], () => fail, 1),
    features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 1 },
    worker: { manualWorker: true },
  });
  try {
    const user = nemos.forUser("user");
    await assert.rejects(() => user.ingest(content, {
      scope: "scope", scenario: original,
    }), /injected chunk failure/);
    const event = nemos.raw().storage.list("default", "user", "archival", { limit: 1 })[0]!;
    fail = false;

    for (const changed of [
      { ...original, privacy: { sensitive: false } },
      { ...original, utteranceMode: "literal" as const },
      { ...original, promptAddendum: "changed prompt with the same name" },
    ]) {
      await assert.rejects(() => user.ingest(content, {
        scope: "scope", scenario: changed, retryEventId: event.id,
      }), /scenario profile must match|sensitivity must match|utterance mode must match/);
    }

    const result = await user.ingest(content, {
      scope: "scope", scenario: original, retryEventId: event.id,
    });
    assert.equal(result.archival.id, event.id);
  } finally {
    await nemos.close();
  }
});

for (const backend of ["memory", "sqlite"] as const) {
  test(`${backend}: expired extraction lease can be safely taken over and only its owner can renew`, async () => {
    const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-lease-")) : null;
    const path = dir ? join(dir, "lease.db") : null;
    const nemos = new Nemos({
      storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: path! },
      llm: chunkLlm("lease-test", [], () => false, 99),
      worker: { manualWorker: true },
    });
    try {
      const storage = nemos.raw().storage;
      assert.equal(storage.tryAcquireExtractionLease(
        "default", "user", "event", "owner-a", "2026-01-01T00:00:30.000Z", "2026-01-01T00:00:00.000Z",
      ), true);
      assert.equal(storage.tryAcquireExtractionLease(
        "default", "user", "event", "owner-b", "2026-01-01T00:00:40.000Z", "2026-01-01T00:00:10.000Z",
      ), false);
      assert.equal(storage.tryAcquireExtractionLease(
        "default", "user", "event", "owner-b", "2026-01-01T00:01:01.000Z", "2026-01-01T00:00:31.000Z",
      ), true);
      assert.equal(storage.renewExtractionLease(
        "default", "user", "event", "owner-a", "2026-01-01T00:01:10.000Z",
      ), false);
      assert.equal(storage.renewExtractionLease(
        "default", "user", "event", "owner-b", "2026-01-01T00:01:10.000Z",
      ), true);
    } finally {
      await nemos.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
}

test("SQLite parallel interruption persists each successful chunk, reopens cleanly, and publishes no partial recall", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-parallel-checkpoint-"));
  const path = join(dir, "parallel.db");
  const content = contentWithBlocks(6);
  const firstCalls: number[] = [];
  let first: Nemos | undefined = new Nemos({
    storage: { type: "sqlite", path },
    llm: {
      provider: "custom",
      name: "parallel-reopen-v1",
      chat: async (_system, user) => {
        const index = blockIndex(user);
        firstCalls.push(index);
        if (index === 1) {
          await new Promise((resolve) => setTimeout(resolve, 1));
          throw new Error("parallel interruption");
        }
        await new Promise((resolve) => setTimeout(resolve, 15));
        return responseFor(index);
      },
    },
    features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 3 },
    worker: { manualWorker: true },
  });
  try {
    const user = first.forUser("parallel-user");
    await assert.rejects(
      () => user.ingest(content, { scope: "space-a", scenario: PROFILE }),
      /parallel interruption/,
    );
    assert.deepEqual(firstCalls.sort((a, b) => a - b), [0, 1, 2]);
    assert.deepEqual(await user.search("fact"), []);
    assert.equal(
      first.raw().storage.listAll("default", "parallel-user")
        .filter((memory) => memory.layer !== "archival").length,
      0,
    );
    const event = first.raw().storage.list("default", "parallel-user", "archival", { limit: 1 })[0]!;
    await first.close();
    first = undefined;

    const interrupted = new Database(path, { readonly: true, fileMustExist: true });
    const checkpointCounts = interrupted.prepare(`SELECT
      COUNT(*) AS rows,
      COUNT(DISTINCT space_id) AS spaces,
      COUNT(DISTINCT input_hash) AS inputs,
      COUNT(DISTINCT model_id) AS models,
      COUNT(DISTINCT parameters_hash) AS parameter_sets,
      SUM(CASE WHEN expires_at > created_at THEN 1 ELSE 0 END) AS expiring_rows
      FROM nemos_extraction_chunk_checkpoints`).get() as Record<string, number>;
    interrupted.close();
    assert.deepEqual(checkpointCounts, {
      rows: 2,
      spaces: 1,
      inputs: 1,
      models: 1,
      parameter_sets: 1,
      expiring_rows: 2,
    });

    const retryCalls: number[] = [];
    const reopened = new Nemos({
      storage: { type: "sqlite", path },
      llm: chunkLlm("parallel-reopen-v1", retryCalls, () => false, 99),
      features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 3 },
      worker: { manualWorker: true },
    });
    try {
      const reopenedUser = reopened.forUser("parallel-user");
      const result = await reopenedUser.ingest(content, {
        scope: "space-a",
        scenario: PROFILE,
        retryEventId: event.id,
      });
      assert.deepEqual(retryCalls.sort((a, b) => a - b), [1, 3, 4, 5]);
      assert.equal(result.derived.length, 6);
    } finally {
      await reopened.close();
    }

    const completed = new Database(path, { readonly: true, fileMustExist: true });
    try {
      const checkpointRows = completed.prepare(
        "SELECT COUNT(*) AS count FROM nemos_extraction_chunk_checkpoints",
      ).get() as { count: number };
      const derivedRows = completed.prepare(
        "SELECT (SELECT COUNT(*) FROM semantic) + (SELECT COUNT(*) FROM episodic) + "
          + "(SELECT COUNT(*) FROM personal_semantic) + (SELECT COUNT(*) FROM procedural) AS count",
      ).get() as { count: number };
      assert.equal(checkpointRows.count, 0);
      assert.equal(derivedRows.count, 6);
    } finally {
      completed.close();
    }
  } finally {
    await first?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("expired SQLite chunk checkpoints are removed on reopen and in-memory close destroys checkpoint state", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-expired-checkpoint-"));
  const path = join(dir, "expired.db");
  const content = contentWithBlocks(3);
  let fail = true;
  let sqlite: Nemos | undefined = new Nemos({
    storage: { type: "sqlite", path },
    llm: chunkLlm("expiry-v1", [], () => fail, 1),
    features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 1 },
    worker: { manualWorker: true },
  });
  try {
    await assert.rejects(
      () => sqlite!.forUser("expiry-user").ingest(content, { scope: "space-a", scenario: PROFILE }),
      /injected chunk failure/,
    );
    const event = sqlite.raw().storage.list("default", "expiry-user", "archival", { limit: 1 })[0]!;
    await sqlite.close();
    sqlite = undefined;

    const writer = new Database(path);
    writer.prepare("UPDATE nemos_extraction_chunk_checkpoints SET expires_at=?")
      .run("2000-01-01T00:00:00.000Z");
    writer.close();

    const retryCalls: number[] = [];
    const reopened = new Nemos({
      storage: { type: "sqlite", path },
      llm: chunkLlm("expiry-v1", retryCalls, () => false, 99),
      features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 1 },
      worker: { manualWorker: true },
    });
    try {
      const count = new Database(path, { readonly: true, fileMustExist: true });
      try {
        assert.equal((count.prepare(
          "SELECT COUNT(*) AS count FROM nemos_extraction_chunk_checkpoints",
        ).get() as { count: number }).count, 0);
      } finally {
        count.close();
      }
      fail = false;
      await reopened.forUser("expiry-user").ingest(content, {
        scope: "space-a",
        scenario: PROFILE,
        retryEventId: event.id,
      });
      assert.deepEqual(retryCalls, [0, 1, 2]);
    } finally {
      await reopened.close();
    }

    const memory = new InMemoryStorage();
    const key = {
      tenantId: "tenant",
      userId: "user",
      eventId: "event",
      spaceId: "space",
      inputHash: "input",
      modelId: "model:v1",
      parametersHash: "parameters",
      chunkIndex: 0,
      chunkHash: "chunk",
    };
    memory.putExtractionChunkCheckpoint({
      ...key,
      result: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      expiresAt: "2099-01-01T00:00:00.000Z",
    });
    assert.deepEqual(memory.getExtractionChunkCheckpoint(key), []);
    memory.close();
    assert.equal(memory.getExtractionChunkCheckpoint(key), null);
  } finally {
    await sqlite?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

for (const backend of ["memory", "sqlite"] as const) {
  test(`${backend}: synchronous retryEventId resumes the same failed event without a second archival`, async () => {
    const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-sync-chunk-")) : null;
    const path = dir ? join(dir, "sync.db") : null;
    const content = contentWithBlocks(4);
    let fail = true;
    const calls: number[] = [];
    const nemos = new Nemos({
      storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: path! },
      llm: chunkLlm("sync-retry", calls, () => fail, 1),
      features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 1 },
      worker: { manualWorker: true },
    });
    try {
      const user = nemos.forUser("user");
      await assert.rejects(() => user.ingest(content, { scope: "scope", scenario: PROFILE }), /injected chunk failure/);
      const archival = nemos.raw().storage.list("default", "user", "archival", { limit: 10 });
      assert.equal(archival.length, 1);
      assert.equal(nemos.getLifecycleStatus(archival[0]!.id)?.completed, false);
      assert.equal(nemos.raw().storage.listAll("default", "user").filter((m) => m.layer !== "archival").length, 0);

      fail = false;
      calls.length = 0;
      const reader = backend === "sqlite" ? new Database(path!, { readonly: true }) : null;
      if (reader) {
        reader.exec("BEGIN");
        reader.prepare("SELECT COUNT(*) FROM nemos_extraction_chunk_checkpoints").get();
      }
      const result = await user.ingest(content, {
        scope: "scope",
        scenario: PROFILE,
        retryEventId: archival[0]!.id,
      });
      reader?.exec("ROLLBACK");
      reader?.close();
      assert.deepEqual(calls, [1, 2, 3]);
      assert.equal(result.archival.id, archival[0]!.id);
      assert.equal(nemos.raw().storage.list("default", "user", "archival", { limit: 10 }).length, 1);
      assert.equal(nemos.getLifecycleStatus(archival[0]!.id)?.completed, true);
    } finally {
      await nemos.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
}

for (const backend of ["memory", "sqlite"] as const) {
  test(`${backend}: background retry reuses successful chunks${backend === "sqlite" ? " across restart" : ""}`, async () => {
    const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-bg-chunk-")) : null;
    const path = dir ? join(dir, "background.db") : null;
    const content = contentWithBlocks(4);
    let fail = true;
    const firstCalls: number[] = [];
    let nemos: Nemos | undefined = makeBackgroundNemos(backend, path, firstCalls, () => fail);
    try {
      const handle = await nemos.forUser("user").ingest(content, {
        scope: "scope",
        scenario: PROFILE,
        background: true,
      });
      await nemos.runWorkerTick();
      assert.deepEqual(firstCalls, [0, 1]);
      assert.equal((await nemos.forUser("user").getIngestStatus(handle.id))?.status, "queued");
      nemos.raw().storage.updateQueueStatus(handle.id, {
        next_attempt_at: "2000-01-01T00:00:00.000Z",
      }, { tenantId: "default" });

      const retryCalls: number[] = [];
      fail = false;
      if (backend === "sqlite") {
        await nemos.close();
        nemos = makeBackgroundNemos(backend, path, retryCalls, () => fail);
      } else {
        // The provider closes over firstCalls; use it to separate retry observations.
        firstCalls.length = 0;
      }
      await nemos.runWorkerTick();
      const observedRetryCalls = backend === "sqlite" ? retryCalls : firstCalls;
      assert.deepEqual(observedRetryCalls, [1, 2, 3]);
      assert.equal((await nemos.forUser("user").getIngestStatus(handle.id))?.status, "completed");
      assert.equal(nemos.getLifecycleStatus(handle.archival.id)?.completed, true);
      await nemos.close();
      nemos = undefined;

      if (backend === "sqlite") {
        const db = new Database(path!, { readonly: true, fileMustExist: true });
        try {
          const row = db.prepare("SELECT COUNT(*) AS count FROM nemos_extraction_chunk_checkpoints").get() as { count: number };
          assert.equal(row.count, 0);
          const leases = db.prepare("SELECT COUNT(*) AS count FROM nemos_extraction_leases").get() as { count: number };
          assert.equal(leases.count, 0);
        } finally {
          db.close();
        }
      }
    } finally {
      await nemos?.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
}

function chunkLlm(
  name: string,
  calls: number[],
  shouldFail: () => boolean,
  failIndex: number,
): LLMConfig {
  return {
    provider: "custom",
    name,
    chat: async (_system, user) => {
      const index = blockIndex(user);
      calls.push(index);
      if (shouldFail() && index === failIndex) throw new Error("injected chunk failure");
      return responseFor(index);
    },
  };
}

function makeBackgroundNemos(
  backend: "memory" | "sqlite",
  path: string | null,
  calls: number[],
  shouldFail: () => boolean,
): Nemos {
  return new Nemos({
    storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: path! },
    llm: chunkLlm("background-retry", calls, shouldFail, 1),
    features: { doubleCheck: false, autoLinking: false, extractionConcurrency: 1 },
    worker: { manualWorker: true, maxAttempts: 3 },
  });
}
