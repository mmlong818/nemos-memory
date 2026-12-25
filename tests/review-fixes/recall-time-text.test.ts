import { test } from "node:test";
import assert from "node:assert/strict";
import { Nemos, planRecallQuery } from "../../src/index.js";
import { canonicalMemoryTimestamp, parseMemoryTimestamp } from "../../src/memory-time.js";
import { memorySearchTokens } from "../../src/memory-text.js";
import { makeMockLLMConfig } from "../helpers.js";

function createNemos(): Nemos {
  return new Nemos({
    storage: { type: "memory" },
    llm: makeMockLLMConfig(),
    features: { autoLinking: false },
    worker: { manualWorker: true },
  });
}

test("natural today and yesterday use the explicit UTC offset's civil day", () => {
  assert.equal(
    planRecallQuery("今天发生了什么").algorithm_version,
    "0.7.5-alpha.18+review-fix.1.unreleased",
  );
  assert.deepEqual(planRecallQuery("今天发生了什么", { now: "2026-07-20T00:30:00+08:00" }).time_range, {
    from: "2026-07-19T16:00:00.000Z",
    to: "2026-07-20T15:59:59.999Z",
  });
  assert.deepEqual(planRecallQuery("昨天发生了什么", { now: "2026-07-20T00:30:00+08:00" }).time_range, {
    from: "2026-07-18T16:00:00.000Z",
    to: "2026-07-19T15:59:59.999Z",
  });
  assert.deepEqual(planRecallQuery("today", { now: "2026-07-20T23:30:00-05:00" }).time_range, {
    from: "2026-07-20T05:00:00.000Z",
    to: "2026-07-21T04:59:59.999Z",
  });
  assert.deepEqual(planRecallQuery("yesterday", { now: "2026-07-20T23:30:00-05:00" }).time_range, {
    from: "2026-07-19T05:00:00.000Z",
    to: "2026-07-20T04:59:59.999Z",
  });
  assert.deepEqual(planRecallQuery("today", { now: "2026-07-20T00:30:00" }).time_range, {
    from: "2026-07-20T00:00:00.000Z",
    to: "2026-07-20T23:59:59.999Z",
  });
});

test("memory timestamp helpers canonicalize offsets, legacy UTC records, and epoch zero", () => {
  assert.equal(
    parseMemoryTimestamp("2026-07-20T08:00:00+08:00"),
    parseMemoryTimestamp("2026-07-20T00:00:00.000Z"),
  );
  assert.equal(canonicalMemoryTimestamp("2026-07-20 03:04:05"), "2026-07-20T03:04:05.000Z");
  assert.equal(parseMemoryTimestamp(0), 0);
  assert.equal(canonicalMemoryTimestamp(0), "1970-01-01T00:00:00.000Z");
  assert.equal(parseMemoryTimestamp("not-a-time"), null);
  assert.equal(canonicalMemoryTimestamp("not-a-time"), null);
});

test("recall time admission compares instants instead of ISO strings", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  const memory = await user.write({
    layer: "episodic",
    content: "same instant marker",
    source: { authoritative: false, origin: "test", chain_depth: 1, extractor: "user_typed" },
    eventAt: "2026-07-20T08:00:00+08:00",
  });

  const packet = await user.recall("same instant marker", {
    timeRange: {
      from: "2026-07-20T00:00:00.000Z",
      to: "2026-07-20T00:00:00.000Z",
    },
    includeEvidence: false,
  });

  assert.ok(packet.items.some((item) => item.memory.id === memory.id));
  await nemos.close();
});

test("residence inference uses controlled phrases instead of live substrings", () => {
  for (const query of ["where do I live?", "I am living in Fuzhou", "I moved to Xiamen"]) {
    assert.ok(planRecallQuery(query).predicates.includes("residence.current"), query);
  }
  for (const query of ["delivery status", "livestream settings", "liver health"]) {
    assert.ok(!planRecallQuery(query).predicates.includes("residence.current"), query);
  }
});

test("CJK search tokens retain topic phrases without generic single-character matches", () => {
  const tokens = memorySearchTokens("我最喜欢什么运动");
  assert.ok(tokens.includes("喜欢"));
  assert.ok(tokens.includes("运动"));
  assert.ok(tokens.every((token) => [...token].length >= 2 || /^[a-z0-9_]+$/i.test(token)));
});

test("standalone short CJK queries use an exact fallback without weakening long-query stop words", () => {
  assert.deepEqual(memorySearchTokens("用"), ["用"]);
  assert.deepEqual(memorySearchTokens("用户"), ["用户"]);
  assert.ok(!memorySearchTokens("我最喜欢什么运动").includes("用户"));
});

test("default evidence recall finds the Chinese favorite sport without embeddings and rejects unrelated favorites", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  const sport = await user.ingest("我最喜欢的运动是羽毛球", { skipAnalysis: true });
  const color = await user.ingest("我最喜欢的颜色是蓝色", { skipAnalysis: true });
  const travel = await user.ingest("我喜欢什么样的旅行取决于季节", { skipAnalysis: true });

  const packet = await user.recall("我最喜欢什么运动");
  const ids = new Set(packet.items.map((item) => item.memory.id));

  assert.ok(ids.has(sport.archival.id));
  assert.ok(!ids.has(color.archival.id));
  assert.ok(!ids.has(travel.archival.id));
  await nemos.close();
});
