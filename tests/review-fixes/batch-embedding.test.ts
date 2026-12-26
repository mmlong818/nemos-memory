import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { CustomEmbeddingProvider, OpenAIEmbeddingProvider } from "../../src/embedding.js";
import { prepareDerived, writePreparedDerived } from "../../src/persist-derived.js";
import { InMemoryStorage, SqliteStorage } from "../../src/storage.js";
import { SCHEMA_VERSION, type EmbeddingProvider, type Memory } from "../../src/types.js";

const TENANT = "tenant-a";
const USER = "user-a";
const MODEL = "test-model";

function memory(index: number, content = `content-${index}`): Memory {
  const at = "2026-12-26T00:00:00.000Z";
  return {
    id: `semantic_batch_${index}`,
    layer: "semantic",
    type: "project",
    scope: "batch",
    content,
    source: { authoritative: false, kind: "derived", origin: "batch-test", chain_depth: 1 },
    arousal: { value: 0, signal_sources: [] },
    surprise: { value: 0, basis: "test" },
    ownership: { kind: "self", consent_status: "implicit" },
    created_at: at,
    last_accessed: at,
    access_count: 0,
    stability: 1,
    schema_version: SCHEMA_VERSION,
    generation: 1,
  };
}

function hash(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

function vectorFor(text: string): Float32Array {
  const suffix = Number(text.split("-").at(-1) ?? 0);
  return Float32Array.from([suffix, suffix + 0.5]);
}

function failingProvider(calls: string[][]): EmbeddingProvider {
  return {
    modelId: MODEL,
    dim: 2,
    embed: async (text) => vectorFor(text),
    embedBatch: async (texts) => {
      calls.push([...texts]);
      if (calls.length === 2) throw new Error("injected second batch failure");
      return texts.map(vectorFor);
    },
  };
}

function recoveryProvider(calls: string[][]): EmbeddingProvider {
  return {
    modelId: MODEL,
    dim: 2,
    embed: async (text) => vectorFor(text),
    embedBatch: async (texts) => {
      calls.push([...texts]);
      return texts.map(vectorFor);
    },
  };
}

test("memory backend checkpoints completed batches and resumes only missing vectors", async () => {
  const storage = new InMemoryStorage();
  const items = Array.from({ length: 66 }, (_, index) => memory(index));
  const failedCalls: string[][] = [];
  await assert.rejects(
    () => prepareDerived(failingProvider(failedCalls), () => undefined, items, {
      storage, tenantId: TENANT, userId: USER,
    }),
    /injected second batch failure/,
  );
  assert.deepEqual(failedCalls.map((batch) => batch.length), [32, 32]);
  assert.deepEqual(storage.searchEmbedding(TENANT, USER, vectorFor("content-1"), ["semantic"], undefined, 10), []);

  const retryCalls: string[][] = [];
  const prepared = await prepareDerived(recoveryProvider(retryCalls), () => undefined, items, {
    storage, tenantId: TENANT, userId: USER,
  });
  assert.deepEqual(retryCalls.map((batch) => batch.length), [32, 2]);
  assert.equal(retryCalls.flat().length, 34);
  assert.deepEqual(prepared.map((item) => [...item.vec!]), items.map((item) => [...vectorFor(item.content)]));

  storage.transaction(() => writePreparedDerived(storage, TENANT, USER, prepared));
  assert.equal(storage.getEmbeddingCheckpoint(TENANT, USER, MODEL, hash(items[0]!.content)), null);
  assert.equal(storage.searchEmbedding(TENANT, USER, vectorFor("content-0"), ["semantic"], "batch", 1)[0]?.memory.id, "semantic_batch_0");
});

test("SQLite restart reuses committed batches, keeps checkpoints invisible, and cleans after publish", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-batch-restart-"));
  const path = join(dir, "memory.db");
  const items = Array.from({ length: 66 }, (_, index) => memory(index));
  let storage: SqliteStorage | undefined = new SqliteStorage(path);
  try {
    await assert.rejects(
      () => prepareDerived(failingProvider([]), () => undefined, items, {
        storage: storage!, tenantId: TENANT, userId: USER,
      }),
      /injected second batch failure/,
    );
    assert.deepEqual(storage.searchEmbedding(TENANT, USER, vectorFor("content-1"), ["semantic"], undefined, 10), []);
    storage.close();

    storage = new SqliteStorage(path);
    const retryCalls: string[][] = [];
    const prepared = await prepareDerived(recoveryProvider(retryCalls), () => undefined, items, {
      storage, tenantId: TENANT, userId: USER,
    });
    assert.deepEqual(retryCalls.map((batch) => batch.length), [32, 2]);
    assert.equal(retryCalls.flat().length, 34);
    assert.deepEqual(prepared.map((item) => [...item.vec!]), items.map((item) => [...vectorFor(item.content)]));
    storage.transaction(() => writePreparedDerived(storage!, TENANT, USER, prepared));
    assert.equal(storage.getEmbeddingCheckpoint(TENANT, USER, MODEL, hash(items[0]!.content)), null);
    assert.equal(storage.searchEmbedding(TENANT, USER, vectorFor("content-0"), ["semantic"], "batch", 1)[0]?.memory.id, "semantic_batch_0");
  } finally {
    storage?.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("checkpoint keys isolate tenant, user, model, and changed content", async () => {
  const storage = new InMemoryStorage();
  storage.putEmbeddingCheckpoint(TENANT, USER, MODEL, hash("same"), Float32Array.from([1, 2]));
  assert.deepEqual([...(storage.getEmbeddingCheckpoint(TENANT, USER, MODEL, hash("same"))!)], [1, 2]);
  assert.equal(storage.getEmbeddingCheckpoint("tenant-b", USER, MODEL, hash("same")), null);
  assert.equal(storage.getEmbeddingCheckpoint(TENANT, "user-b", MODEL, hash("same")), null);
  assert.equal(storage.getEmbeddingCheckpoint(TENANT, USER, "other-model", hash("same")), null);
  assert.equal(storage.getEmbeddingCheckpoint(TENANT, USER, MODEL, hash("changed")), null);
});

test("single-only custom providers retain compatibility and positional results", async () => {
  const calls: string[] = [];
  const provider: EmbeddingProvider = {
    modelId: MODEL,
    dim: 2,
    embed: async (text) => {
      calls.push(text);
      return vectorFor(text);
    },
  };
  const items = [memory(3), memory(7)];
  const prepared = await prepareDerived(provider, () => undefined, items);
  assert.deepEqual(calls, items.map((item) => item.content));
  assert.deepEqual(prepared.map((item) => [...item.vec!]), items.map((item) => [...vectorFor(item.content)]));
});

test("single-only fallback checkpoints each success before a later item fails", async () => {
  const storage = new InMemoryStorage();
  const firstCalls: string[] = [];
  const firstProvider: EmbeddingProvider = {
    modelId: MODEL,
    dim: 2,
    embed: async (text) => {
      firstCalls.push(text);
      if (text === "content-2") throw new Error("single fallback failure");
      return vectorFor(text);
    },
  };
  const items = [memory(0), memory(1), memory(2), memory(3)];
  await assert.rejects(() => prepareDerived(firstProvider, () => undefined, items, {
    storage, tenantId: TENANT, userId: USER,
  }), /single fallback failure/);
  assert.deepEqual(firstCalls, ["content-0", "content-1", "content-2"]);

  const retryCalls: string[] = [];
  const prepared = await prepareDerived({
    modelId: MODEL,
    dim: 2,
    embed: async (text) => {
      retryCalls.push(text);
      return vectorFor(text);
    },
  }, () => undefined, items, { storage, tenantId: TENANT, userId: USER });
  assert.deepEqual(retryCalls, ["content-2", "content-3"]);
  assert.deepEqual(prepared.map((item) => [...item.vec!]), items.map((item) => [...vectorFor(item.content)]));
});

test("derived batches split on UTF-8 byte budget as well as item count", async () => {
  const calls: number[] = [];
  const longItems = Array.from({ length: 10 }, (_, index) =>
    memory(200 + index, `${"x".repeat(31 * 1024)}-${index}`));
  const provider: EmbeddingProvider = {
    modelId: MODEL,
    dim: 2,
    embed: async () => Float32Array.from([1, 2]),
    embedBatch: async (texts) => {
      calls.push(texts.reduce((sum, text) => sum + Buffer.byteLength(text, "utf8"), 0));
      return texts.map(() => Float32Array.from([1, 2]));
    },
  };
  await prepareDerived(provider, () => undefined, longItems);
  assert.deepEqual(calls.length, 2);
  assert.ok(calls.every((bytes) => bytes <= 300 * 1024));
});

test("same model id with a changed dimension discards the incompatible checkpoint", async () => {
  const storage = new InMemoryStorage();
  const item = memory(20);
  storage.putEmbeddingCheckpoint(TENANT, USER, MODEL, hash(item.content), Float32Array.from([1, 2]));
  const calls: string[][] = [];
  const prepared = await prepareDerived({
    modelId: MODEL,
    dim: 3,
    embed: async () => Float32Array.from([1, 2, 3]),
    embedBatch: async (texts) => {
      calls.push([...texts]);
      return texts.map(() => Float32Array.from([1, 2, 3]));
    },
  }, () => undefined, [item], { storage, tenantId: TENANT, userId: USER });
  assert.deepEqual(calls, [[item.content]]);
  assert.deepEqual([...(prepared[0]!.vec!)], [1, 2, 3]);
  assert.deepEqual([...(storage.getEmbeddingCheckpoint(TENANT, USER, MODEL, hash(item.content))!)], [1, 2, 3]);
});

test("custom native batch rejects non-finite vectors", async () => {
  const provider = new CustomEmbeddingProvider(
    async () => Float32Array.from([1, 2]),
    MODEL,
    2,
    async () => [Float32Array.from([1, Number.NaN])],
  );
  await assert.rejects(() => provider.embedBatch(["content"]), /非有限数值/);
});

test("OpenAI native batch rejects incomplete, reordered, and wrong-dimension responses", async () => {
  const originalFetch = globalThis.fetch;
  const provider = new OpenAIEmbeddingProvider("not-a-real-key");
  const response = (data: unknown): Response => new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
  try {
    globalThis.fetch = async () => response([{ index: 0, embedding: new Array(1536).fill(0) }]);
    await assert.rejects(() => provider.embedBatch(["a", "b"]), /响应数量不完整/);

    globalThis.fetch = async () => response([
      { index: 1, embedding: new Array(1536).fill(0) },
      { index: 0, embedding: new Array(1536).fill(0) },
    ]);
    await assert.rejects(() => provider.embedBatch(["a", "b"]), /响应顺序错配/);

    globalThis.fetch = async () => response([{ index: 0, embedding: [1, 2] }]);
    await assert.rejects(() => provider.embedBatch(["a"]), /维度错配/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OpenAI provider uses the configured model's native dimension", () => {
  assert.equal(new OpenAIEmbeddingProvider("not-a-real-key").dim, 1536);
  assert.equal(new OpenAIEmbeddingProvider("not-a-real-key", "text-embedding-3-large").dim, 3072);
  assert.equal(new OpenAIEmbeddingProvider("not-a-real-key", "text-embedding-ada-002").dim, 1536);
});
