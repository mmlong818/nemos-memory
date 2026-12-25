import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { Nemos, type MemoryVisibility, type NemosConfig } from "../../src/index.js";
import { makeMockLLMConfig, makeReflectMockLLMConfig } from "../helpers.js";

const ownerA: MemoryVisibility = { owner: { kind: "agent", id: "A" } };
const ownerB: MemoryVisibility = { owner: { kind: "agent", id: "B" } };
const team = { kind: "team", id: "board" } as const;
const viewerA = { userId: "alice", agentId: "A" };
const viewerB = { userId: "alice", agentId: "B" };
const source = { authoritative: false, origin: "test" };

for (const type of ["memory", "sqlite"] as const) {
  function setup(t: TestContext, options: Partial<NemosConfig> = {}) {
    const nemos = new Nemos({
      storage: type === "memory" ? { type } : { type, path: ":memory:" },
      llm: makeMockLLMConfig(),
      features: { autoLinking: false },
      worker: { manualWorker: true },
      ...options,
    });
    t.after(() => nemos.close());
    const user = nemos.forUser("alice");
    const lookup = (id: string) => nemos.raw().storage.findById("default", "alice", id)!;
    return { nemos, user, lookup };
  }

  test(`${type}: 相同事实在两条故事线中各自确认，保留独立的原文和来源`, async (t) => {
    const { user, lookup } = setup(t);
    const a = await user.startStoryline({ title: "A" });
    const b = await user.startStoryline({ title: "B" });
    const first = await user.ingestToStoryline(a.id, "我现在住在福州。A 线保密备注。");
    const second = await user.ingestToStoryline(b.id, "我现在住在福州。");
    const old = first.derived.find((m) => m.predicate === "residence.current")!;
    const next = second.derived.find((m) => m.predicate === "residence.current")!;
    assert.notEqual(next.id, old.id);
    assert.deepEqual(next.visibility, second.archival.visibility);
    assert.ok(second.derived.every((m) => !m.content.includes("保密备注")));
    assert.deepEqual(lookup(old.id).source_event_ids, [first.archival.id]);
    assert.deepEqual(lookup(next.id).source_event_ids, [second.archival.id]);
  });

  test(`${type}: 两个角色的不同住址互不取代，角色内的更新仍生效`, async (t) => {
    const { user, lookup } = setup(t);
    const a = await user.ingest("我现在住在福州。", { visibility: ownerA });
    const b = await user.ingest("我现在住在厦门。", { visibility: ownerB });
    const old = a.derived.find((m) => m.predicate === "residence.current")!;
    const other = b.derived.find((m) => m.predicate === "residence.current")!;
    const current = async (viewer: typeof viewerA) => (await user.recall("我现在住在哪里？", {
      viewer, layers: ["personal_semantic"], includeEvidence: false, maxCandidatesPerChannel: 1,
    })).items.map((item) => item.memory.object_json);
    assert.deepEqual(await current(viewerA), ["福州"]);
    assert.deepEqual(await current(viewerB), ["厦门"]);
    await user.ingest("我现在住在杭州。", { visibility: ownerA });
    assert.equal(lookup(old.id).belief_state, "superseded");
    assert.deepEqual(await current(viewerA), ["杭州"]);
    assert.equal(lookup(other.id).belief_state ?? "active", "active");
    assert.deepEqual(await current(viewerB), ["厦门"]);
  });

  test(`${type}: 共享名单不同的事实独立，名单顺序和重复项不影响去重`, async (t) => {
    const { user } = setup(t);
    const fact = { layer: "personal_semantic" as const, content: "我住在福州", source };
    const privateFact = await user.write({ ...fact, visibility: ownerA });
    const shared = await user.write({ ...fact, visibility: { ...ownerA, sharedWith: [team, ownerB.owner] } });
    const repeat = await user.write({ ...fact, visibility: { ...ownerA, sharedWith: [ownerB.owner, team, team] } });
    assert.notEqual(privateFact.id, shared.id);
    assert.equal(shared.id, repeat.id);
    const plain = await user.write(fact);
    const explicit = await user.write({ ...fact, visibility: { owner: { kind: "user", id: "alice" } } });
    assert.notEqual(plain.id, privateFact.id);
    assert.equal(plain.id, explicit.id);
    const sensitive = await user.write({ ...fact, visibility: ownerA, sensitive: true });
    assert.notEqual(sensitive.id, privateFact.id);
  });

  test(`${type}: 更正和失效的原文及派生记忆继承归属与共享名单`, async (t) => {
    const { user, lookup } = setup(t);
    const visibility = { ...ownerA, sharedWith: [team] };
    const first = await user.ingest("我现在住在福州。", { visibility });
    const old = first.derived.find((m) => m.predicate === "residence.current")!;
    const op = await user.correct(old.id, { content: "更正：我现在住在厦门。", object: "厦门" });
    const next = lookup(op.subject_memory_ids.find((id) => id !== old.id)!);
    assert.deepEqual(lookup(op.source_event_id).visibility, visibility);
    assert.deepEqual(next.visibility, visibility);
    assert.deepEqual((await user.recall("我现在住在哪里？", { viewer: viewerB })).items, []);
    const shared = await user.recall("我现在住在哪里？", { viewer: { ...viewerB, teamIds: ["board"] } });
    assert.equal(shared.items[0]?.memory.id, next.id);
    const invalidation = await user.invalidate(next.id, "更正的地址已失效");
    assert.deepEqual(lookup(invalidation.source_event_id).visibility, visibility);
  });

  test(`${type}: 反思按可见性和主题分批，原文及参考事实不混入其他组`, async (t) => {
    const mock = makeReflectMockLLMConfig({ layer: "semantic", fixedContent: "SILVERPINE" });
    assert.equal(mock.provider, "custom");
    const prompts: string[] = [];
    const { user, lookup } = setup(t, {
      llm: { provider: "custom", chat: async (system, input) => {
        if (system.includes("反思整合器")) prompts.push(input);
        return mock.chat(system, input);
      } },
    });
    const scope = "project:ipo";
    const story = await user.startStoryline({ title: "IPO", scope });
    const visibility = { owner: { kind: "storyline" as const, id: story.id }, sharedWith: [team] };
    await user.ingestToStoryline(story.id, "今天讨论了 SILVERPINE 的并购。", { visibility });
    await user.ingestToStoryline(story.id, "昨天讨论了 SILVERPINE 的并购。", { visibility });
    await user.write({ layer: "episodic", content: "BETA", scope, source, visibility: ownerB });
    await user.write({ layer: "episodic", content: "GAMMA", source, visibility });
    await user.write({ layer: "personal_semantic", content: "SILVERPINE 隐藏参考", scope, source, visibility: ownerA });
    const result = await user.runReflect();
    assert.equal(prompts.length, 3);
    assert.ok(prompts.every((p) => !p.includes("隐藏参考")));
    assert.equal(result.derived.length, 3);
    for (const memory of result.derived) {
      for (const id of memory.consolidated_from!) {
        assert.deepEqual(lookup(memory.id).visibility, lookup(id).visibility);
        assert.equal(memory.scope, lookup(id).scope);
      }
    }
    const privateSummary = result.derived.find((m) => m.consolidated_from?.length === 2)!;
    assert.deepEqual(privateSummary.visibility, visibility);
    const read = async (teamIds: string[]) => (await user.recall("SILVERPINE", {
      scope, layers: ["semantic"], viewer: { userId: "alice", teamIds }, includeEvidence: false,
    })).items.map((item) => item.memory);
    assert.deepEqual(await read([]), []);
    assert.ok((await read(["board"])).some((m) => m.id === privateSummary.id));
  });

  test(`${type}: 后台抽取的结构化事实不会确认其他角色的旧事实`, async (t) => {
    const { nemos, user, lookup } = setup(t, {
      features: { autoLinking: false, doubleCheck: false },
      llm: { provider: "custom", chat: async () => JSON.stringify({
        derived: [{ layer: "personal_semantic", content: "我现在住在福州", subject: "user:self",
          predicate: "residence.current", object: "福州" }],
      }) },
    });
    const first = await user.write({ layer: "personal_semantic", content: "我现在住在福州。保密备注", source,
      visibility: ownerA, subject: "user:self", predicate: "residence.current", object: "福州" });
    const handle = await user.ingest("我现在住在福州", { background: true, visibility: ownerB });
    await nemos.runWorkerTick();
    assert.equal((await user.getIngestStatus(handle.id))?.status, "completed");
    const packet = await user.recall("我现在住在哪里？", { viewer: viewerB, includeEvidence: false });
    assert.deepEqual(packet.items.map((i) => i.memory.archival_ref), [handle.archival.id]);
    assert.ok(!lookup(first.id).source_event_ids?.includes(handle.archival.id));
  });

  test(`${type}: 身份合并和事实键迁移只在相同可见性内产生争议`, async (t) => {
    const { user, lookup } = setup(t);
    const base = { layer: "personal_semantic" as const, predicate: "residence.current", source };
    const a = await user.write({ ...base, subject: "contact:one", visibility: ownerA, content: "住址一", object: "福州" });
    const b = await user.write({ ...base, subject: "contact:two", visibility: ownerB, content: "住址二", object: "厦门" });
    const merged = await user.mergeIdentity(["contact:one", "contact:two"], "contact:person");
    assert.equal(lookup(a.id).claim_key, lookup(b.id).claim_key);
    for (const id of [a.id, b.id]) assert.equal(lookup(id).belief_state ?? "active", "active");
    await user.splitIdentity(merged.id);
    const key = lookup(b.id).claim_key!;
    await user.rekeyClaim(lookup(a.id).claim_key!, key, "迁移");
    for (const id of [a.id, b.id]) assert.equal(lookup(id).belief_state ?? "active", "active");
  });

  test(`${type}: 身份拆分保留可见性敏感分区及 merge 后状态历史`, async (t) => {
    const { user, lookup } = setup(t);
    const base = { layer: "personal_semantic" as const, predicate: "residence.current", source };
    const left = await user.write({
      ...base, subject: "contact:left", visibility: ownerA, content: "住址左", object: "福州",
    });
    const right = await user.write({
      ...base, subject: "contact:right", visibility: ownerA, content: "住址右", object: "厦门",
    });
    const sensitive = await user.write({
      ...base, subject: "contact:sensitive", visibility: ownerA, sensitive: true,
      content: "敏感住址", object: "泉州",
    });
    const merged = await user.mergeIdentity(
      ["contact:left", "contact:right", "contact:sensitive"],
      "contact:canonical",
    );
    assert.equal(lookup(left.id).belief_state, "disputed");
    assert.equal(lookup(right.id).belief_state, "disputed");
    assert.equal(lookup(sensitive.id).belief_state ?? "active", "active");

    await user.invalidate(left.id, "merge 后独立失效");
    await user.splitIdentity(merged.id);

    assert.equal(lookup(left.id).belief_state, "invalidated");
    assert.equal(lookup(right.id).belief_state ?? "active", "active");
    assert.equal(lookup(sensitive.id).belief_state ?? "active", "active");
    assert.deepEqual(lookup(right.id).visibility, ownerA);
    assert.equal(lookup(sensitive.id).sensitive, true);
  });

  test(`${type}: 没有新事件时，反思也不会跨角色核对或失效事实`, async (t) => {
    const prompts: string[] = [];
    const { user } = setup(t, {
      features: { autoLinking: false, invalidation: { enabled: true } },
      embedding: { provider: "custom", dim: 2, modelId: "mock", embed: async () => new Float32Array([1, 0]) },
      llm: { provider: "custom", chat: async (_system, input) => { prompts.push(input); return "{}"; } },
    });
    const fact = { layer: "personal_semantic" as const, source };
    await user.write({ ...fact, content: "喜欢橙色", visibility: ownerA });
    await user.write({ ...fact, content: "喜欢紫色", visibility: ownerB });
    await user.runReflect();
    assert.equal(prompts.length, 0);
    await user.write({ ...fact, content: "喜欢粉色", visibility: ownerA });
    await user.runReflect();
    assert.equal(prompts.length, 1);
    assert.ok(!prompts[0].includes("紫色"));
  });

  test(`${type}: 自动关联和用户级领域标签不会串入角色私有内容`, async (t) => {
    const prompts: string[] = [];
    const { user, lookup } = setup(t, {
      features: { autoLinking: true, domains: { enabled: true } },
      llm: { provider: "custom", chat: async (system, input) => {
        if (system.includes("entity 抽取器")) return JSON.stringify({ entities: ["GreenPeak"] });
        if (system.includes("领域分类器")) prompts.push(input);
        return "{}";
      } },
    });
    const note = { layer: "episodic" as const, source };
    const first = await user.write({ ...note, content: "GreenPeak 甲", visibility: ownerA });
    const second = await user.write({ ...note, content: "GreenPeak 乙", visibility: ownerB });
    const third = await user.write({ ...note, content: "GreenPeak 丙", visibility: ownerA });
    assert.ok(lookup(first.id).related?.includes(third.id));
    assert.ok(!lookup(first.id).related?.includes(second.id));
    await user.runReflect();
    assert.equal(prompts.length, 0);
  });

  test(`${type}: 后台跳过分析仍返回已完成句柄，任务可查且不会执行抽取`, async (t) => {
    let calls = 0;
    const { nemos, user } = setup(t, { llm: { provider: "custom", chat: async () => { calls++; return "{}"; } } });
    const story = await user.startStoryline({ title: "A" });
    const options = { background: true, skipAnalysis: true } as const;
    const handles = [
      await user.ingest("仅归档", options),
      await user.ingestToStoryline(story.id, "线内仅归档", options),
    ];
    for (const handle of handles) {
      assert.equal(handle.status, "completed");
      assert.ok(handle.id);
      const status = await user.getIngestStatus(handle.id);
      assert.equal(status?.derivedCount, 0);
      assert.equal(status?.attempts, 0);
      assert.ok(status?.completed_at);
      assert.deepEqual(await nemos.waitForIngest(handle.id), status);
      assert.equal(nemos.getLifecycleStatus(handle.archival.id)?.completed, true);
    }
    assert.deepEqual(await user.listPendingIngests(), []);
    await nemos.runWorkerTick();
    assert.equal(calls, 0);
    assert.deepEqual((await user.ingest("同步仅归档", { skipAnalysis: true })).derived, []);
  });
}
