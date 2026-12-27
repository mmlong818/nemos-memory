import assert from "node:assert/strict";
import { test } from "node:test";
import { Nemos, type Memory } from "../../src/index.js";

function createNemos(): Nemos {
  return new Nemos({
    storage: { type: "memory" },
    llm: { provider: "custom", chat: async () => '{"memories":[]}' },
    embedding: { provider: "none" },
    features: { autoLinking: false },
    worker: { manualWorker: true },
  });
}

async function event(
  nemos: Nemos,
  content: string,
  eventAt?: string,
  source?: Memory,
): Promise<Memory> {
  return nemos.forUser("alice").write({
    layer: "episodic",
    type: "user",
    content,
    ...(eventAt ? { eventAt } : {}),
    ...(source ? { archival_ref: source.id, source_event_ids: [source.id] } : {}),
    source: { authoritative: false, origin: "alpha27-test", chain_depth: 1 },
  });
}

test("alpha.27 counts same-source evidence once and keeps same-day independent events separate", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const firstSource = await user.ingest("I attended the Atlas charity event in the morning.", {
      skipAnalysis: true,
      contentDate: "2026-03-10T09:00:00Z",
    });
    const firstDerived = await event(
      nemos,
      "The user attended the Atlas charity event in the morning.",
      "2026-03-10T09:00:00Z",
      firstSource.archival,
    );
    const second = await event(
      nemos,
      "I attended the Atlas charity event again in the evening.",
      "2026-03-10T18:00:00Z",
    );

    const packet = await user.recall("How many Atlas charity events did I attend?", {
      includeRelated: false,
      maxResults: 10,
      maxTokens: 1024,
    });
    assert.equal(packet.query_plan.event_count_requested, true);
    assert.equal(packet.event_count?.certainty, "exact", JSON.stringify(packet.event_count));
    assert.equal(packet.event_count?.value, 2);
    assert.equal(packet.event_count?.groups.length, 2);
    const firstGroup = packet.event_count?.groups.find((group) => group.memory_ids.includes(firstDerived.id));
    assert.ok(firstGroup?.source_memory_ids.includes(firstSource.archival.id));
    assert.ok(packet.event_count?.groups.some((group) => group.memory_ids.includes(second.id)));
  } finally {
    await nemos.close();
  }
});

test("alpha.27 does not collapse two distinct events extracted from one source conversation", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const source = await user.ingest("I attended two Echo sessions this week.", {
      skipAnalysis: true,
      contentDate: "2026-03-10T09:00:00Z",
    });
    await event(nemos, "The user attended the first Echo session.", "2026-03-10T09:00:00Z", source.archival);
    await event(nemos, "The user attended the second Echo session.", "2026-03-11T09:00:00Z", source.archival);
    const packet = await user.recall("How many Echo sessions did I attend?", {
      includeRelated: false,
      maxResults: 10,
    });
    assert.equal(packet.event_count?.certainty, "exact", JSON.stringify(packet.event_count));
    assert.equal(packet.event_count?.value, 2);
  } finally {
    await nemos.close();
  }
});

test("alpha.27 merges only an explicit strongly matched restatement across source events", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    await event(nemos, "I attended the Cedar food drive at River Hall on March 12.", "2026-03-12T10:00:00Z");
    await event(
      nemos,
      "As I mentioned earlier, the same event was the Cedar food drive I attended at River Hall on March 12.",
      "2026-03-12T10:00:00Z",
    );
    await event(nemos, "My daughter attended the Cedar food drive at River Hall on March 12.", "2026-03-12T10:00:00Z");

    const packet = await user.recall("How many Cedar food drive events did I attend at River Hall?", {
      includeRelated: false,
      maxResults: 10,
    });
    assert.equal(packet.event_count?.certainty, "exact", JSON.stringify(packet.event_count));
    assert.equal(packet.event_count?.value, 1);
    assert.equal(packet.event_count?.groups[0]?.identity_basis, "explicit_restatement");
    assert.ok((packet.event_count?.excluded_memory_ids.length ?? 0) >= 1);
  } finally {
    await nemos.close();
  }
});

test("alpha.27 count respects event state and reports bounded retrieval as a lower bound", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    await event(nemos, "I plan to attend the Birch workshop.", "2026-04-01T09:00:00Z");
    await event(nemos, "I attended the Birch workshop session one.", "2026-04-02T09:00:00Z");
    await event(nemos, "I attended the Birch workshop session two.", "2026-04-03T09:00:00Z");

    const packet = await user.recall("How many Birch workshop sessions did I attend?", {
      includeRelated: false,
      maxResults: 1,
      maxTokens: 128,
    });
    assert.equal(packet.query_plan.requested_fact_state, "completed");
    assert.equal(packet.event_count?.certainty, "lower_bound");
    assert.equal(packet.event_count?.value, undefined);
    assert.equal(packet.event_count?.lower_bound, 0);
    assert.ok(packet.event_count?.ambiguity_reasons.includes("incomplete_retrieval"));
    assert.ok(packet.estimated_tokens <= 128);
  } finally {
    await nemos.close();
  }
});

test("alpha.27 conflicting times in one source group produce an ambiguous traceable count", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const source = await user.ingest("I attended the Delta cleanup on May 4.", {
      skipAnalysis: true,
      contentDate: "2026-05-04T09:00:00Z",
    });
    await event(
      nemos,
      "The user attended the Delta cleanup on May 5.",
      "2026-05-05T09:00:00Z",
      source.archival,
    );
    const packet = await user.recall("How many Delta cleanup events did I attend?", {
      includeRelated: false,
      maxResults: 10,
    });
    assert.equal(packet.event_count?.certainty, "ambiguous");
    assert.equal(packet.event_count?.lower_bound, 1);
    assert.ok(packet.event_count?.ambiguity_reasons.includes("conflicting_time"));
    assert.ok((packet.event_count?.groups[0]?.source_memory_ids.length ?? 0) > 0);
  } finally {
    await nemos.close();
  }
});

test("alpha.27 supplemental source context preserves excerpts and obeys visibility and token budgets", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  const ownerA = { owner: { kind: "agent" as const, id: "A" } };
  const sharedDerived = {
    owner: { kind: "agent" as const, id: "B" },
    sharedWith: [{ kind: "agent" as const, id: "A" }],
  };
  const viewerA = { userId: "alice", agentId: "A" };
  const viewerB = { userId: "alice", agentId: "B" };
  try {
    const sourceText = `User: The private event label is PRIVATE-ORIGIN ${"y".repeat(430)}.\nUser: It was the Atlas workshop I attended.`;
    const source = await user.ingest(
      sourceText,
      { skipAnalysis: true, contentDate: "2026-06-01T10:00:00Z", visibility: ownerA },
    );
    const filler = Array.from({ length: 12 }, (_, index) =>
      `Assistant: unrelated background paragraph ${index} ${"x".repeat(180)}`).join("\n");
    const derived = await user.write({
      layer: "episodic",
      type: "user",
      content: `${filler}\nUser: It was the Atlas workshop I attended.`,
      eventAt: "2026-06-01T10:00:00Z",
      archival_ref: source.archival.id,
      source_event_ids: [source.archival.id],
      visibility: sharedDerived,
      source: { authoritative: false, origin: "alpha27-test", chain_depth: 1 },
    });
    const secondEvidence = await user.write({
      layer: "episodic",
      type: "user",
      content: "I attended the second Atlas workshop.",
      eventAt: "2026-06-02T10:00:00Z",
      visibility: sharedDerived,
      source: { authoritative: false, origin: "alpha27-test", chain_depth: 1 },
    });

    const allowed = await user.recall("How many Atlas workshops did I attend?", {
      viewer: viewerA,
      includeRelated: false,
      includeEvidence: false,
      maxResults: 4,
      maxTokens: 256,
    });
    const allowedItem = allowed.items.find((item) => item.memory.id === derived.id);
    assert.equal(allowedItem?.excerpt_source_memory_id, undefined);
    assert.doesNotMatch(allowedItem?.excerpt ?? "", /PRIVATE-ORIGIN/);
    assert.equal(allowedItem?.supplemental_evidence?.[0]?.source_memory_id, source.archival.id);
    assert.match(allowedItem?.supplemental_evidence?.[0]?.excerpt ?? "", /PRIVATE-ORIGIN/);
    assert.ok(allowed.estimated_tokens <= 256);

    const denied = await user.recall("How many Atlas workshops did I attend?", {
      viewer: viewerB,
      includeRelated: false,
      includeEvidence: false,
      maxResults: 4,
      maxTokens: 256,
    });
    const deniedItem = denied.items.find((item) => item.memory.id === derived.id);
    assert.equal(deniedItem?.excerpt_source_memory_id, undefined);
    assert.doesNotMatch(deniedItem?.excerpt ?? "", /PRIVATE-ORIGIN/);
    assert.equal(deniedItem?.supplemental_evidence, undefined);
    assert.ok(denied.event_count?.groups.every((group) =>
      !group.source_memory_ids.includes(source.archival.id)));
    assert.ok(denied.estimated_tokens <= 256);
    assert.deepEqual(
      allowed.items.map((item) => item.memory.id),
      denied.items.map((item) => item.memory.id),
      "authorized supplementation must not change the locked reader set",
    );
    assert.ok(allowed.items.some((item) => item.memory.id === secondEvidence.id));

    const budgetControl = await user.recall("How many Atlas workshops did I attend?", {
      viewer: viewerB,
      includeRelated: false,
      includeEvidence: false,
      maxResults: 4,
      maxTokens: 128,
    });
    const budgetLimited = await user.recall("How many Atlas workshops did I attend?", {
      viewer: viewerA,
      includeRelated: false,
      includeEvidence: false,
      maxResults: 4,
      maxTokens: 128,
    });
    assert.deepEqual(
      budgetLimited.items.map((item) => item.memory.id),
      budgetControl.items.map((item) => item.memory.id),
      "a skipped supplement must preserve every original budgeted item",
    );
    assert.ok(budgetLimited.items.some((item) => item.memory.id === derived.id));
    assert.ok(budgetLimited.items.some((item) => item.memory.id === secondEvidence.id));
    assert.equal(
      budgetLimited.items.find((item) => item.memory.id === derived.id)?.supplemental_evidence,
      undefined,
    );
    assert.doesNotMatch(JSON.stringify(budgetLimited), /PRIVATE-ORIGIN/);
    assert.notEqual(budgetLimited.event_count?.certainty, "exact");
    assert.ok(budgetLimited.event_count?.groups.every((group) =>
      !group.source_memory_ids.includes(source.archival.id)));
    assert.ok(budgetLimited.estimated_tokens <= 128);
  } finally {
    await nemos.close();
  }
});

test("alpha.27 same-source undated narratives remain ambiguous instead of exact or lower-bound", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const source = await user.ingest("I attended Cedar community activities.", { skipAnalysis: true });
    await event(nemos, "The user attended a Cedar community cleanup.", undefined, source.archival);
    await event(nemos, "The user attended a Cedar community donation drive.", undefined, source.archival);
    const packet = await user.recall("How many Cedar community events did I attend?", {
      includeRelated: false,
      maxResults: 10,
    });
    assert.equal(packet.event_count?.certainty, "ambiguous");
    assert.equal(packet.event_count?.value, undefined);
    assert.equal(packet.event_count?.lower_bound, 1);
    assert.equal(packet.event_count?.upper_bound, 2);
    assert.ok(packet.event_count?.ambiguity_reasons.includes("uncertain_identity"));
  } finally {
    await nemos.close();
  }
});

test("alpha.27 same-source same-day occurrences stay separate with explicit occurrence markers", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const source = await user.ingest("I attended two Foxtrot sessions, one in the morning and one in the evening.", {
      skipAnalysis: true,
      contentDate: "2026-07-02T09:00:00Z",
    });
    await event(nemos, "The user attended the Foxtrot morning session.", "2026-07-02T09:00:00Z", source.archival);
    await event(nemos, "The user attended the Foxtrot evening session.", "2026-07-02T18:00:00Z", source.archival);
    const packet = await user.recall("How many Foxtrot sessions did I attend?", {
      includeRelated: false,
      maxResults: 10,
    });
    assert.equal(packet.event_count?.certainty, "exact", JSON.stringify(packet.event_count));
    assert.equal(packet.event_count?.value, 2);
  } finally {
    await nemos.close();
  }
});

test("alpha.27 explicit source quantity supports an exact undated count", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    const source = await user.ingest("I attended two Golf workshops.", { skipAnalysis: true });
    await event(nemos, "The user attended the first Golf workshop.", undefined, source.archival);
    await event(nemos, "The user attended the second Golf workshop.", undefined, source.archival);
    const packet = await user.recall("How many Golf workshops did I attend?", {
      includeRelated: false,
      maxResults: 10,
    });
    assert.equal(packet.event_count?.certainty, "exact");
    assert.equal(packet.event_count?.value, 2);
    assert.equal(packet.event_count?.lower_bound, 2);
  } finally {
    await nemos.close();
  }
});

test("alpha.27 an undated restatement reports identity ambiguity with a range", async () => {
  const nemos = createNemos();
  const user = nemos.forUser("alice");
  try {
    await event(nemos, "I attended the Harbor volunteer workshop.");
    await event(nemos, "As I mentioned earlier, I attended the same Harbor volunteer workshop.");
    const packet = await user.recall("How many Harbor volunteer workshops did I attend?", {
      includeRelated: false,
      maxResults: 10,
    });
    assert.equal(packet.event_count?.certainty, "ambiguous");
    assert.equal(packet.event_count?.lower_bound, 1);
    assert.equal(packet.event_count?.upper_bound, 2);
    assert.ok(packet.event_count?.ambiguity_reasons.includes("uncertain_identity"));
  } finally {
    await nemos.close();
  }
});
