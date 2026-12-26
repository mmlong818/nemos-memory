import assert from "node:assert/strict";
import { existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Nemos, type Memory, type WriteMemoryInput } from "../../src/index.js";
import { getMockCallCount, makeMockLLMConfig, resetMockCount } from "../helpers.js";

function createNemos(): Nemos {
  return new Nemos({
    storage: { type: "memory" },
    llm: makeMockLLMConfig(),
    features: { autoLinking: false },
    worker: { manualWorker: true },
  });
}

function cleanup(path: string): void {
  for (const target of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(target)) rmSync(target, { force: true });
  }
}

async function writeWithEntities(
  nemos: Nemos,
  userId: string,
  content: string,
  entities: string[],
  input: Partial<WriteMemoryInput> = {},
): Promise<Memory> {
  const memory = await nemos.forUser(userId).write({
    layer: "episodic",
    type: "user",
    content,
    source: { authoritative: false, origin: "test:user", chain_depth: 1, extractor: "user_typed" },
    ...input,
  });
  nemos.raw().storage.updateEntities("default", userId, memory.layer, memory.id, entities);
  return nemos.raw().storage.findById("default", userId, memory.id)!;
}

test("alpha.24 conservatively adds independent English evidence from a strong entity pair", async () => {
  resetMockCount();
  const nemos = createNemos();
  const entities = ["Project Aurora", "Mina Chen"];
  const seed = await writeWithEntities(
    nemos, "alice", "Workshop supplies for the Aurora launch cost $40.", entities,
  );
  const support = await writeWithEntities(
    nemos, "alice", "The second receipt was $25.", entities,
  );
  const negative = await writeWithEntities(
    nemos, "alice", "I did not pay $90.", entities,
  );
  const oneNameOnly = await writeWithEntities(
    nemos, "alice", "Conference dinner payment was $80.", ["Project Aurora", "Noah Li"],
  );
  const direct = await writeWithEntities(
    nemos, "alice", "Aurora launch workshop supplies included a $10 drill.", entities,
  );
  const unrelatedContext = await writeWithEntities(
    nemos, "alice", "Mina drafted a community newsletter poem.", entities,
  );
  const hidden = await writeWithEntities(
    nemos, "alice", "I paid $70 for a private launch consultation.", entities,
    { visibility: { owner: { kind: "agent", id: "researcher" } } },
  );
  const bob = await writeWithEntities(
    nemos, "bob", "I paid $35 for another launch item.", entities,
  );

  const packet = await nemos.forUser("alice").recall(
    "Total workshop supplies cost for Aurora launch?",
    {
      maxResults: 3,
      maxTokens: 128,
      viewer: { userId: "alice", agentId: "writer" },
      includeEvidence: false,
    },
  );
  const ids = packet.items.map((item) => item.memory.id);

  assert.equal(ids[0], seed.id, "the original head answer stays first");
  assert.ok(ids.includes(support.id), JSON.stringify(packet.items.map((item) => ({
    id: item.memory.id,
    content: item.memory.content,
    reasons: item.reasons,
  }))));
  assert.ok(packet.items.find((item) => item.memory.id === support.id)?.reasons
    .some((reason) => reason.channel === "corroboration"), JSON.stringify(packet.items.map((item) => ({
      id: item.memory.id,
      content: item.memory.content,
      reasons: item.reasons,
    }))));
  assert.ok(!ids.includes(negative.id), "opposite polarity cannot be joined");
  assert.ok(!ids.includes(oneNameOnly.id), "one shared name is insufficient");
  assert.equal(ids.filter((id) => id === direct.id).length, 1, "an existing direct hit is never duplicated");
  assert.ok(!ids.includes(unrelatedContext.id), "the entity pair alone cannot bridge unrelated context");
  assert.ok(!ids.includes(hidden.id), "viewer filtering applies before supplementation");
  assert.ok(!ids.includes(bob.id), "entity lookup stays inside the user namespace");
  assert.ok(packet.items.length <= 3);
  assert.ok(packet.estimated_tokens <= 128);
  assert.equal(getMockCallCount(), 0, "recall supplementation must not issue model requests");
  await nemos.close();
});

test("alpha.24 supports Chinese evidence and rejects same-event or generic-entity joins", async () => {
  const nemos = createNemos();
  const entities = ["星河展览", "林晨"];
  const source = await nemos.forUser("alice").ingest("展览支出记录。", { skipAnalysis: true });
  const seed = await writeWithEntities(
    nemos, "alice", "我为星河展览的布展材料支付了¥40。", entities,
    { archival_ref: source.archival.id },
  );
  const sameEvent = await writeWithEntities(
    nemos, "alice", "同一张收据为¥99。", entities,
    { archival_ref: source.archival.id },
  );
  const support = await writeWithEntities(
    nemos, "alice", "另笔账单计¥25。", entities,
  );
  const generic = await writeWithEntities(
    nemos, "alice", "我为无关活动支付了¥60。", ["项目", "团队"],
  );

  const packet = await nemos.forUser("alice").recall(
    "星河展览布展材料总费用是多少？",
    { maxResults: 4, maxTokens: 256, includeEvidence: false },
  );
  const ids = packet.items.map((item) => item.memory.id);

  assert.equal(ids[0], seed.id, JSON.stringify({ seed: seed.id, sameEvent: sameEvent.id, support: support.id, ids }));
  assert.ok(ids.includes(support.id), JSON.stringify(packet.items.map((item) => ({
    id: item.memory.id,
    content: item.memory.content,
    reasons: item.reasons,
  }))));
  assert.ok(!ids.includes(sameEvent.id), "records from the seed event are not independent support");
  assert.ok(!ids.includes(generic.id), "generic entity labels cannot seed a join");
  assert.ok(packet.items.length <= 4);
  assert.ok(packet.estimated_tokens <= 256);
  await nemos.close();
});

test("alpha.24 supplementation obeys time and sensitive filters without displacing protected heads", async () => {
  const nemos = createNemos();
  const entities = ["Northstar Workshop", "Elena Park"];
  const seed = await writeWithEntities(
    nemos, "alice", "I spent $45 on Northstar workshop materials in July 2026.", entities,
    { eventAt: "2026-07-10T10:00:00Z" },
  );
  const outsideTime = await writeWithEntities(
    nemos, "alice", "I paid another $30 for tools in June 2026.", entities,
    { eventAt: "2026-06-10T10:00:00Z" },
  );
  const sensitive = await writeWithEntities(
    nemos, "alice", "I paid another $20 for a private medical fitting in July 2026.", entities,
    { eventAt: "2026-07-11T10:00:00Z", sensitive: true },
  );

  const packet = await nemos.forUser("alice").recall(
    "How much total did I spend on Northstar workshop materials in July 2026?",
    { maxResults: 1, maxTokens: 128, includeEvidence: false },
  );

  assert.deepEqual(packet.items.map((item) => item.memory.id), [seed.id]);
  assert.ok(!packet.items.some((item) => item.memory.id === outsideTime.id));
  assert.ok(!packet.items.some((item) => item.memory.id === sensitive.id));
  assert.ok(packet.estimated_tokens <= 128);
  await nemos.close();
});

test("alpha.24 entity-pair supplementation uses the same bounded path on SQLite", async () => {
  const path = join(tmpdir(), `nemos-alpha24-corroboration-${process.pid}-${Date.now()}.db`);
  cleanup(path);
  const nemos = new Nemos({
    storage: { type: "sqlite", path },
    llm: makeMockLLMConfig(),
    features: { autoLinking: false },
    worker: { manualWorker: true },
  });
  try {
    const entities = ["Project Meridian", "Avery Stone"];
    const seed = await writeWithEntities(
      nemos, "alice", "Meridian workshop supplies cost $55.", entities,
    );
    const support = await writeWithEntities(
      nemos, "alice", "The second receipt was $15.", entities,
    );

    const packet = await nemos.forUser("alice").recall(
      "Total workshop supplies cost?",
      { maxResults: 2, maxTokens: 128, includeEvidence: false },
    );

    assert.deepEqual(packet.items.map((item) => item.memory.id), [seed.id, support.id]);
    assert.ok(packet.items[1]?.reasons.some((reason) => reason.channel === "corroboration"));
    assert.ok(packet.estimated_tokens <= 128);
  } finally {
    await nemos.close();
    cleanup(path);
  }
});

test("alpha.24 keeps strict independent corroboration for one-event relation questions", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  const write = (content: string, eventAt: string) => user.write({
    layer: "episodic",
    type: "user",
    content,
    eventAt,
    source: { authoritative: false, origin: "test:user", chain_depth: 1, extractor: "user_typed" },
  });
  const seed = await write(
    "I cleaned my white Adidas sneakers at the outdoor festival.",
    "2023-04-14T10:00:00Z",
  );
  const support = await write(
    "After the outdoor festival, I washed the white Adidas sneakers.",
    "2023-04-15T09:00:00Z",
  );
  const sourceOnlyClone = await write(seed.content, "2023-04-14T10:00:00Z");
  const differentAction = await write(
    "I wore the white Adidas sneakers at the outdoor festival.",
    "2023-04-15T09:00:00Z",
  );
  const incompatibleTime = await write(
    "After the outdoor festival, I washed the white Adidas sneakers again.",
    "2023-03-02T09:00:00Z",
  );

  const packet = await user.recall(
    "Which pair of shoes did I clean at the outdoor festival?",
    { now: "2023-05-30T01:50:00Z", maxResults: 10, maxTokens: 1024, includeEvidence: false },
  );
  const ids = packet.items.map((item) => item.memory.id);
  const trace = await user.explainRecall(packet.trace_id);

  assert.ok(ids.includes(seed.id));
  assert.ok(ids.includes(support.id), "a second direct statement of the same fact is retained");
  assert.ok(!ids.includes(sourceOnlyClone.id), "changing only the source cannot create corroboration");
  assert.ok(!ids.includes(differentAction.id), "the same entities with another action remain unrelated");
  assert.ok(!ids.includes(incompatibleTime.id), "the same action and entities in another month remain unrelated");
  for (const memory of [sourceOnlyClone, differentAction, incompatibleTime]) {
    assert.ok(trace.rejected.some((item) =>
      item.memory_id === memory.id && item.reason === "cross_event_relation"));
  }
  await nemos.close();
});

test("alpha.24 applies strict one-event corroboration to Chinese entity pairs", async () => {
  const nemos = createNemos();
  const entities = ["白色 Adidas 运动鞋", "海岸音乐节"];
  const seed = await writeWithEntities(
    nemos, "alice", "我在海岸音乐节后清洗了白色 Adidas 运动鞋。", entities,
    { eventAt: "2023-04-20T10:00:00Z" },
  );
  const support = await writeWithEntities(
    nemos, "alice", "活动第二天，我把白色 Adidas 运动鞋清洗干净了。", entities,
    { eventAt: "2023-04-21T10:00:00Z" },
  );
  const unrelated = await writeWithEntities(
    nemos, "alice", "我在音乐节穿了白色 Adidas 运动鞋。", entities,
    { eventAt: "2023-04-21T10:00:00Z" },
  );

  const packet = await nemos.forUser("alice").recall(
    "我在活动上清洗的是哪双鞋？",
    { now: "2023-05-30T01:50:00Z", maxResults: 10, maxTokens: 1024, includeEvidence: false },
  );
  const ids = packet.items.map((item) => item.memory.id);

  assert.ok(ids.includes(seed.id));
  assert.ok(ids.includes(support.id));
  assert.ok(!ids.includes(unrelated.id));
  await nemos.close();
});
