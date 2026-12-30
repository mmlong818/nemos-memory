import assert from "node:assert/strict";
import { test } from "node:test";
import { analyzeStatementShadow, type StatementSource } from "../../src/statement-shadow.js";
import type { LLMProvider } from "../../src/types.js";

function source(id: string, text: string, timestamp = 100, extra: Partial<StatementSource> = {}): StatementSource {
  return { id, text, timestamp, tenantId: "tenant", userId: "user", spaceId: "space", visibility: "private",
    conversationId: "thread", speakerId: "speaker", ...extra };
}

function model(currentQuote: string, targetQuote: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({ targetId: "s1", statementRelation: "supports", eventRelation: "unknown", currentQuote, targetQuote, ...extra });
}

test("local statement intent, direction, aliases and revisions without event records", async () => {
  const cases = [
    ["Assertion", "Launch is scheduled for Friday.", "Launch is Fri.", "assertion", "supports"],
    ["Denial", "Launch is not Friday.", "Launch is Friday.", "denial", "negates"],
    ["Explicit denial", "I deny that Launch is Friday.", "Launch is Friday.", "denial", "negates"],
    ["Earlier denial", "Launch is Friday.", "I deny that Launch is Friday.", "assertion", "negates"],
    ["Correction", "Correction: Launch is Thursday, not Friday.", "Launch is Friday.", "correction", "corrects"],
    ["Withdrawal", "I retract my claim that Launch is Friday.", "Launch is Friday.", "withdrawal", "withdraws"],
    ["Update", "Launch is now Saturday.", "Launch is Friday.", "update", "updates"],
    ["Confirmation", "Confirmed: Launch is Friday.", "Launch is Friday.", "confirmation", "supports"],
    ["Explicit reference", "It is Friday.", "Launch is Friday.", "reference", "supports"],
    ["Qualification", "Launch is Friday if approved.", "Launch is Friday.", "qualification", undefined],
    ["Uncertainty", "Launch might be Friday.", "Launch is Friday.", "uncertainty", undefined],
    ["Verbal", "I do not live in Berlin.", "I reside in Berlin.", "denial", "negates"],
    ["Chinese", "\u66f4\u6b63\uff1a\u53d1\u5e03\u662f\u661f\u671f\u4e94\u3002", "\u53d1\u5e03\u662f\u5468\u56db\u3002", "correction", "corrects"],
  ] as const;
  for (const [label, current, prior, intent, relation] of cases) {
    const result = await analyzeStatementShadow(source("new", current, 200), [source("old", prior)]);
    assert.equal(result.intent, intent, label);
    assert.equal(result.verified?.statementRelation, relation, label);
    assert.equal(result.verified?.eventRelation, relation && "unknown", label);
    assert.ok(result.reasons.length, label);
  }
});

test("ellipsis uses unique eligible antecedents without exposing blocked history", async () => {
  const prior = source("old", "Launch is Friday.");
  const current = source("new", "Correction: Saturday.", 200);
  assert.equal((await analyzeStatementShadow(current, [prior])).verified?.statementRelation, "corrects");
  assert.equal((await analyzeStatementShadow(source("new", "I take back that.", 200), [prior])).verified?.statementRelation, "withdraws");
  const hidden = source("hidden", "Review is Monday.", 150, { sensitive: true });
  const baseline = await analyzeStatementShadow(current, [prior]);
  const blocked = await analyzeStatementShadow(current, [prior, hidden, { ...hidden, id: prior.id },
    { ...hidden, id: "foreign", sensitive: false, tenantId: "other" },
    { ...hidden, id: "retracted", sensitive: false, retracted: true }]);
  assert.deepEqual(blocked, baseline);
  const ambiguous = await analyzeStatementShadow(current, [prior, { ...hidden, sensitive: false }]);
  assert.equal(ambiguous.verified, null);
  assert.ok(ambiguous.reasons.includes("reference_not_unique"));
  assert.equal((await analyzeStatementShadow(current, [{ ...prior, conversationId: "other" }])).verified, null);
  assert.equal((await analyzeStatementShadow({ ...current, timestamp: 3_000_000 }, [prior])).verified, null);
});

test("single call uses opaque aliases and filters partitions, chronology, duplicates and secrets", async () => {
  const current = Object.freeze(source("internal-new", "Launch is Friday.", 300));
  const good = Object.freeze(source("internal-old", "Launch is Fri.", 130));
  const excluded = (id: string, overrides: Partial<StatementSource>) => source(id, `Launch LEAK_${id}`, 200, overrides);
  const history = Object.freeze([
    excluded("tenant", { tenantId: "other" }), excluded("user", { userId: "other" }),
    excluded("space", { spaceId: "other" }), excluded("visibility", { visibility: "other" }),
    excluded("conversation", { conversationId: "other" }), excluded("unattributed", { conversationId: undefined }),
    excluded("future", { timestamp: 301 }), excluded("equal", { timestamp: 300 }),
    excluded("retracted", { retracted: true }), excluded("sensitive", { sensitive: true }),
    excluded("invalid", { timestamp: Number.NaN }), excluded("dup", {}), excluded("dup", { timestamp: 201 }),
    excluded("secret", { text: "Launch password=example-secret" }), good,
  ]);
  let calls = 0;
  const provider: LLMProvider = { name: "stub", async chat(_system, user) {
    calls++;
    assert.deepEqual(JSON.parse(user), { current: current.text, candidates: [{ targetId: "s1", text: good.text }] });
    return model(current.text, good.text);
  } };
  const result = await analyzeStatementShadow(current, history, { provider });
  assert.equal(calls, 1);
  assert.deepEqual(result.candidateIds, [good.id]);
  assert.equal(result.verified?.targetId, good.id);
  assert.notEqual(result.proposal, result.verified);
  assert.doesNotMatch(JSON.stringify(result), /LEAK_|example-secret/);
  const noConversation = await analyzeStatementShadow({ ...current, conversationId: undefined }, [good], { provider });
  assert.equal(calls, 1);
  assert.deepEqual(noConversation.candidateIds, []);
});

test("first-person claims and oral withdrawals require the same known speaker for local and model verification", async () => {
  for (const [original, revision, relation] of [
    ["I work at the library.", "I do not work at the library.", "negates"],
    ["The library is open.", "I take back that.", "withdraws"],
    ["The library is open.", "I retract my claim that the library is open.", "withdraws"],
    ["Launch is Friday.", "I misspoke: Launch is Monday.", "corrects"],
  ] as const) {
    const current = source("current", revision, 200);
    const target = source("target", original);
    assert.equal((await analyzeStatementShadow(current, [target])).verified?.statementRelation, relation);
    for (const [latest, prior, reason] of [
      [current, { ...target, speakerId: "someone-else" }, "speaker_identity_mismatch"],
      [{ ...current, speakerId: undefined }, target, "speaker_identity_missing"],
      [current, { ...target, speakerId: undefined }, "speaker_identity_missing"],
    ] as const) {
      const local = await analyzeStatementShadow(latest, [prior]);
      assert.equal(local.verified, null);
      assert.ok(local.reasons.includes(reason));
      const modelResult = await analyzeStatementShadow(latest, [prior], {
        provider: { name: "stub", async chat() { return model(revision, original, { statementRelation: relation }); } },
      });
      assert.equal(modelResult.verified, null);
      assert.ok(modelResult.reasons.includes(reason));
      assert.equal(modelResult.diagnostics.providerCalls, 1);
    }
  }
  assert.equal((await analyzeStatementShadow(source("new", "We work at the library.", 200),
    [source("old", "We work at the library.")])).verified, null);
  const named = source("old", "The library is open.", 100, { speakerId: "someone-else" });
  assert.equal((await analyzeStatementShadow(source("new", "The library is open.", 200, { speakerId: undefined }),
    [named])).verified?.statementRelation, "supports");
});

test("provider proposals are grounded, then independently checked for coverage and semantics", async () => {
  const current = source("new", "Launch is not scheduled for Friday.", 200);
  const target = source("old", "Launch is Fri.");
  const run = (raw: string) => analyzeStatementShadow(current, [target], { provider: { name: "stub", async chat() { return raw; } } });
  const correct = await run(model(current.text, target.text, { statementRelation: "negates" }));
  assert.equal(correct.verified?.eventRelation, "unknown");
  assert.equal(correct.verified?.statementRelation, "negates");
  assert.equal(correct.diagnostics.providerCalls, 1);
  assert.deepEqual(correct.diagnostics.semantic, { statement: "local", event: "none" });
  const conflict = await run(model(current.text, target.text));
  assert.equal(conflict.proposal?.statementRelation, "supports");
  assert.equal(conflict.verified, null);
  assert.ok(conflict.reasons.includes("semantic_relation_conflict"));
  const clipped = await run(model("scheduled for Friday", target.text, { statementRelation: "negates" }));
  assert.ok(clipped.proposal);
  assert.equal(clipped.verified, null);
  assert.ok(clipped.reasons.includes("provider_quotes_incomplete"));
  for (const [raw, reason] of [
    [model("made-up credential", target.text), "provider_quotes_not_grounded"],
    [model(current.text, target.text, { targetId: "foreign" }), "provider_target_not_candidate"],
    [model(current.text, target.text, { statementRelation: "approve" }), "provider_invalid_relation"],
    ["not JSON", "provider_invalid_response"],
    ["null", "provider_abstained"],
  ]) {
    const result = await run(raw);
    assert.equal(result.proposal, null);
    assert.equal(result.verified, null);
    assert.ok(result.reasons.includes(reason));
    assert.doesNotMatch(JSON.stringify(result), /made-up credential|foreign/);
  }
});

function support(relation: string, current: string, target: string) {
  const locate = (quote: string) => ({ quote });
  return { verdict: "supported", relation, current: locate(current), target: locate(target) };
}

test("independent counter-review can verify an out-of-grammar correction with located evidence", async () => {
  const current = source("new", "Correction: The plan is Premium, not Basic.", 200);
  const target = source("old", "The plan is Basic.");
  assert.equal((await analyzeStatementShadow(current, [target])).verified, null);
  const prompts: string[] = [];
  const provider: LLMProvider = { name: "stub", async chat(system, payload) {
    prompts.push(system);
    if (prompts.length === 1) return model(current.text, target.text, { statementRelation: "corrects" });
    assert.deepEqual(JSON.parse(payload), { current: current.text, target: target.text, hypotheses: { statement: "corrects" },
      context: { sameConversation: true, uniqueRecent: true, currentSpeaker: "speaker1", targetSpeaker: "speaker1" } });
    return JSON.stringify({ statement: support("corrects", current.text, target.text) });
  } };
  const result = await analyzeStatementShadow(current, [target], { provider });
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0], prompts[1]);
  assert.match(prompts[1], /try to disprove/);
  assert.match(prompts[1], /never whether the claims are true/);
  assert.equal(result.verified?.statementRelation, "corrects");
  assert.equal(result.stage, "semantically_supported");
  assert.equal(result.disposition, "supported");
  assert.equal(result.mayModifyMemory, false);
  const { evidenceTrace, ...diagnostics } = result.diagnostics;
  assert.equal(evidenceTrace?.review.statement?.current.reason, "exact");
  assert.deepEqual(diagnostics, {
    providerCalls: 2, proposalEvidence: "complete", semantic: { statement: "provider_review", event: "none" }, review: "supported",
    proposalRanges: { current: { start: 0, end: current.text.length }, target: { start: 0, end: target.text.length } },
    reviewEvidence: { statement: { current: { start: 0, end: current.text.length }, target: { start: 0, end: target.text.length } } },
  });
});

test("review evidence cannot clip a claim or override an explicit incompatible revision", async () => {
  const original = "The venue is indoors.";
  for (const [revision, makeReview, reason] of [
    ["Correction: The venue is outdoors, not indoors.",
      (text: string) => support("corrects", text.slice(0, text.indexOf(",")), original),
      "review_statement_evidence_incomplete"],
  ] as const) {
    let calls = 0;
    const result = await analyzeStatementShadow(source("new", revision, 200), [source("old", original)], {
      provider: { name: "stub", async chat() {
        return ++calls === 1 ? model(revision, original, { statementRelation: "corrects" })
          : JSON.stringify({ statement: makeReview(revision) });
      } },
    });
    assert.equal(calls, 2);
    assert.equal(result.proposal?.statementRelation, "corrects");
    assert.equal(result.verified, null);
    assert.ok(result.reasons.includes(reason), JSON.stringify(result));
  }
  const previous = "Launch is Friday.";
  const timeInsteadOfDay = "Correction: Launch is 12:00, not Friday.";
  let calls = 0;
  const mismatch = await analyzeStatementShadow(source("new", timeInsteadOfDay, 200), [source("old", previous)], {
    provider: { name: "stub", async chat() {
      return ++calls === 1 ? model(timeInsteadOfDay, previous, { statementRelation: "corrects" })
        : JSON.stringify({ statement: support("corrects", timeInsteadOfDay, previous) });
    } },
  });
  assert.equal(mismatch.proposal?.statementRelation, "corrects");
  assert.equal(mismatch.verified, null);
  assert.equal(calls, 1);
  assert.equal(mismatch.stage, "disputed");
  assert.equal(mismatch.disposition, "rejected");
  assert.ok(mismatch.reasons.includes("revision_value_conflict"));
});

test("event direction can verify independently and review failures do not promote a hypothesis", async () => {
  const current = source("new", "The breaker was open.", 200);
  const target = source("old", "The pump was offline because the breaker was open.");
  const run = (event: unknown, requested = "causes") => {
    let calls = 0;
    return analyzeStatementShadow(current, [target], { provider: { name: "stub", async chat() {
      return ++calls === 1 ? model(current.text, target.text, { statementRelation: "unknown", eventRelation: requested })
        : JSON.stringify({ event });
    } } });
  };
  const success = await run(support("causes", current.text, target.text));
  assert.equal(success.verified?.eventRelation, "causes");
  assert.equal(success.verified?.statementRelation, "unknown");
  assert.equal(success.diagnostics.semantic.event, "provider_review");
  const valid = support("causes", current.text, target.text);
  const legacyOffsets = await run({ ...valid, current: { ...valid.current, start: 999, end: 1 } });
  assert.equal(legacyOffsets.verified?.eventRelation, "causes");
  assert.deepEqual(legacyOffsets.diagnostics.reviewEvidence.event?.current, { start: 0, end: current.text.length });
  const reverse = await run({ ...valid, relation: "caused_by" }, "caused_by");
  assert.equal(reverse.proposal?.eventRelation, "caused_by");
  assert.equal(reverse.verified, null);
  assert.ok(reverse.reasons.includes("review_event_independent_relation_conflict"));
  for (const [review, reason] of [
    [{ ...valid, relation: "caused_by" }, "relation_conflict"],
    [{ ...valid, current: { quote: "The breaker was made up." } }, "evidence_not_located"],
    [{ verdict: "contradicted" }, "contradicted"], [{ verdict: "ambiguous" }, "ambiguous"],
    [{ verdict: "insufficient" }, "insufficient"], [{ command: "update memory" }, "invalid_response"],
  ] as const) {
    const result = await run(review);
    assert.equal(result.proposal?.eventRelation, "causes");
    assert.equal(result.verified, null);
    assert.equal(result.diagnostics.review, "rejected");
    assert.ok(result.reasons.includes(`review_event_${reason}`));
    assert.doesNotMatch(JSON.stringify(result), /update memory/);
  }
});

test("review can recognize speech acts outside the local parser from unique excerpts with UTF-16 offsets", async () => {
  const correction = "Correction: The venue is outdoors.";
  const claim = "The venue is indoors.";
  const current = source("new", `\u{1f4dd} Note taken. ${correction} Logistics follows separately.`, 200);
  const target = source("old", `Prior record. ${claim} End of note.`);
  let calls = 0;
  const result = await analyzeStatementShadow(current, [target], {
    provider: { name: "stub", async chat() {
      return ++calls === 1 ? model(correction, claim, { statementRelation: "corrects" })
        : JSON.stringify({ statement: support("corrects", correction, claim) });
    } },
  });
  assert.equal(calls, 2);
  assert.equal(result.verified?.statementRelation, "corrects");
  assert.equal(result.verified?.currentQuote, correction);
  assert.equal(result.stage, "semantically_supported");
  assert.deepEqual(result.diagnostics.reviewEvidence.statement?.current,
    { start: current.text.indexOf(correction), end: current.text.indexOf(correction) + correction.length });
});

test("a repeated proposal quote is dropped and a repeated review quote never verifies", async () => {
  const duplicate = "The initial venue was indoors.";
  const current = source("new", "Correction: The venue is outdoors.", 200);
  const target = source("old", `${duplicate} Transition. ${duplicate}`);
  const run = (proposed: string) => {
    let calls = 0;
    return analyzeStatementShadow(current, [target], { provider: { name: "stub", async chat() {
      return ++calls === 1 ? model(current.text, proposed, { statementRelation: "corrects" })
        : JSON.stringify({ statement: support("corrects", current.text, duplicate) });
    } } });
  };
  const first = await run(duplicate);
  assert.equal(first.stage, "none");
  assert.equal(first.proposal, null);
  assert.equal(first.diagnostics.providerCalls, 1);
  const second = await run(target.text);
  assert.equal(second.stage, "needs_context");
  assert.equal(second.verified, null);
  assert.equal(first.disposition, "ambiguous");
  assert.equal(second.disposition, "ambiguous");
  assert.ok(second.reasons.includes("review_statement_evidence_ambiguous"));
});

test("a matching entity or repeated assertion cannot ground causality", async () => {
  const text = "The gate was closed.";
  for (const [review, reason] of [
    [support("causes", "The gate", "The gate"), "review_event_independent_relation_missing"],
    [support("causes", text, text), "review_event_independent_relation_missing"],
  ] as const) {
    let calls = 0;
    const result = await analyzeStatementShadow(source("new", text, 200), [source("old", text)], {
      provider: { name: "stub", async chat() {
        return ++calls === 1 ? model(text, text, { eventRelation: "causes" }) : JSON.stringify({ event: review });
      } },
    });
    assert.equal(calls, 2);
    assert.equal(result.proposal?.eventRelation, "causes");
    assert.equal(result.verified?.statementRelation, "supports");
    assert.equal(result.verified?.eventRelation, "unknown");
    assert.ok(result.reasons.includes(reason), JSON.stringify(result));
  }
});

test("event review accepts asserted causal wording outside the local relation grammar", async () => {
  const current = source("new", "The relay failure triggered the pump outage.", 200);
  const target = source("old", "The pump stopped operating.");
  let calls = 0;
  const result = await analyzeStatementShadow(current, [target], { provider: { name: "stub", async chat() {
    return ++calls === 1 ? model(current.text, target.text, { statementRelation: "unknown", eventRelation: "causes" })
      : JSON.stringify({ event: support("causes", current.text, target.text) });
  } } });
  assert.equal(calls, 2);
  assert.equal(result.stage, "semantically_supported");
  assert.equal(result.verified?.eventRelation, "causes");
  assert.equal(result.verified?.statementRelation, "unknown");
});

test("an embedded question or future state is not an asserted causal operand", async () => {
  const current = "The breaker was open.";
  for (const target of [
    "The question was whether the pump was offline because the breaker was open.",
    "The pump will be offline because the breaker was open.",
  ]) {
    let calls = 0;
    const result = await analyzeStatementShadow(source("new", current, 200), [source("old", target)], {
      provider: { name: "stub", async chat() {
        return ++calls === 1 ? model(current, target, { statementRelation: "unknown", eventRelation: "causes" })
          : JSON.stringify({ event: support("causes", current, target) });
      } },
    });
    assert.equal(result.proposal?.eventRelation, "causes");
    assert.equal(result.verified, null);
    assert.ok(result.reasons.includes("review_event_independent_relation_missing"), JSON.stringify(result));
  }
});

test("true ambiguity, incomplete evidence and local contradictions never reach the second call", async () => {
  const cases = [
    ["Correction: The plan is Premium.", "The plan is Basic.", ["The plan is Standard."], "ambiguous_verified_target"],
    ["Correction: The plan is Premium, not Standard.", "The plan is Basic.", [], "correction_disagrees_with_target_value"],
    ["The door is open. The door is not open.", "The door is open.", [], "contradictory_source_claims"],
    ["Correction: The plan is Premium, not Basic.", "The plan is Basic.", [], "provider_quotes_incomplete"],
  ] as const;
  for (const [current, target, alternatives, reason] of cases) {
    let calls = 0;
    const result = await analyzeStatementShadow(source("new", current, 200),
      [source("old", target), ...alternatives.map((text, i) => source(`alt-${i}`, text, 50))], {
        maxCandidates: 1, provider: { name: "stub", async chat() {
          calls++;
          return model(reason === "provider_quotes_incomplete" ? "Premium" : current, target, { statementRelation: "corrects" });
        } },
      });
    assert.equal(calls, 1, reason);
    assert.equal(result.verified, null, reason);
    assert.ok(result.reasons.includes(reason), JSON.stringify(result));
  }
});

test("equal timestamps need valid earlier sequences and rank by descending sequence", async () => {
  const current = source("new", "Launch is Friday.", 100, { sequence: 8 });
  const history = [
    source("earlier", current.text, 100, { sequence: 5 }), source("later", current.text, 100, { sequence: 9 }),
    source("closest", current.text, 100, { sequence: 7 }), source("missing", current.text),
    source("same", current.text, 100, { sequence: 8 }), source("invalid", current.text, 100, { sequence: 6.5 }),
  ];
  const result = await analyzeStatementShadow(current, history);
  assert.deepEqual(result.candidateIds, ["closest", "earlier"]);
  assert.equal(result.verified, null);
  assert.deepEqual((await analyzeStatementShadow({ ...current, sequence: undefined }, history)).candidateIds, []);
  assert.equal((await analyzeStatementShadow({ ...current, text: "I take back that." }, history.slice(0, 2))).verified?.targetId, "earlier");
});

test("second request uses the remainder of the shared timeout and is aborted", async (t) => {
  const current = source("new", "Correction: The plan is Premium.", 200);
  const target = source("old", "The plan is Basic.");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  let calls = 0;
  let reviewSignal: AbortSignal | undefined;
  const provider: LLMProvider = { name: "stub", async chat(_system, _payload, options) {
    if (++calls === 1) {
      now = 450;
      return model(current.text, target.text, { statementRelation: "corrects" });
    }
    reviewSignal = options?.signal;
    now = 501;
    return JSON.stringify({ statement: support("corrects", current.text, target.text) });
  } };
  const result = await analyzeStatementShadow(current, [target], { provider, timeoutMs: 500 });
  assert.equal(calls, 2);
  assert.equal(reviewSignal?.aborted, true);
  assert.equal(result.proposal?.statementRelation, "corrects");
  assert.equal(result.verified, null);
  assert.equal(result.diagnostics.review, "timeout");
  assert.ok(result.reasons.includes("review_timeout"));
});

test("default and explicit review budgets are independent, capped and cancel late responses", async (t) => {
  const current = source("new", "Correction: The plan is Premium.", 200);
  const target = source("old", "The plan is Basic.");
  let now = 0;
  t.mock.method(performance, "now", () => now);
  for (const [options, proposalElapsed, reviewElapsed, shouldSupport] of [
    [{}, 1400, 14999, true], [{}, 1400, 15000, false],
    [{ timeoutMs: 5000, reviewTimeoutMs: 75 }, 4990, 74, true],
    [{ timeoutMs: 5000, reviewTimeoutMs: 100_000 }, 4990, 30000, false],
  ] as const) {
    now = 0;
    let calls = 0;
    let reviewSignal: AbortSignal | undefined;
    const provider: LLMProvider = { name: "stub", async chat(_system, _payload, request) {
      if (++calls === 1) {
        now += proposalElapsed;
        return model(current.text, target.text, { statementRelation: "corrects" });
      }
      reviewSignal = request?.signal;
      now += reviewElapsed;
      return JSON.stringify({ statement: support("corrects", current.text, target.text) });
    } };
    const result = await analyzeStatementShadow(current, [target], { ...options, provider });
    assert.equal(calls, 2);
    assert.equal(reviewSignal?.aborted, !shouldSupport);
    assert.equal(result.diagnostics.review, shouldSupport ? "supported" : "timeout");
    assert.equal(result.stage, shouldSupport ? "semantically_supported" : "grounded");
    assert.equal(result.mayModifyMemory, false);
  }
});

test("a hung second call is aborted without promoting the proposal", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(performance, "now", () => 0);
  const current = source("new", "Correction: The plan is Premium.", 200);
  const target = source("old", "The plan is Basic.");
  let enterReview!: (signal: AbortSignal | undefined) => void;
  const reviewStarted = new Promise<AbortSignal | undefined>((resolve) => { enterReview = resolve; });
  let calls = 0;
  const provider: LLMProvider = { name: "stub", async chat(_system, _payload, request) {
    if (++calls === 1) return model(current.text, target.text, { statementRelation: "corrects" });
    enterReview(request?.signal);
    return new Promise(() => {});
  } };
  const pending = analyzeStatementShadow(current, [target], { provider, timeoutMs: 5_000, reviewTimeoutMs: 40 });
  const signal = await reviewStarted;
  t.mock.timers.tick(40);
  const result = await pending;
  assert.equal(signal?.aborted, true);
  assert.equal(result.diagnostics.providerCalls, 2);
  assert.equal(result.diagnostics.review, "timeout");
  assert.equal(result.verified, null);
  assert.equal(result.stage, "grounded");
});

test("ambiguity below the shortlist, different subjects, mixed claims and implicit revisions do not verify", async () => {
  const target = source("old", "Launch is Friday.");
  const current = source("new", "Correction: Launch is Thursday.", 200);
  const result = await analyzeStatementShadow(current, [target, source("older", "Launch is Monday.", 50)], {
    maxCandidates: 1, provider: { name: "stub", async chat() { return model(current.text, target.text, { statementRelation: "corrects" }); } },
  });
  assert.ok(result.proposal);
  assert.equal(result.verified, null);
  assert.ok(result.reasons.includes("ambiguous_verified_target"));
  for (const text of ["Correction: Review is Thursday.", "Launch is Thursday.", "Launch is Friday; actually, it is Thursday.",
    "Correction: Launch is 12:00.", "Correction: Launch is Thursday, not Monday.", "Launch was not Friday."]) {
    assert.equal((await analyzeStatementShadow({ ...current, text }, [target])).verified, null, text);
  }
  assert.equal((await analyzeStatementShadow({ ...current, text: "Launch is now approved." }, [
    { ...target, text: "Launch is ready." },
  ])).verified, null);
});

test("sensitivity is opt in, credentials are not, and disabled shortlist never invokes the provider", async () => {
  let calls = 0;
  const provider: LLMProvider = { name: "stub", async chat() { calls++; return "null"; } };
  const current = source("new", "Launch is Friday.", 200, { sensitive: true });
  const target = source("old", "Launch is Friday.", 100, { sensitive: true });
  await analyzeStatementShadow(current, [target], { provider });
  await analyzeStatementShadow(current, [target], { provider, allowSensitive: true, maxCandidates: 0 });
  await analyzeStatementShadow({ ...current, text: "Launch password=example-secret" }, [target], { provider, allowSensitive: true });
  assert.equal(calls, 0);
  await analyzeStatementShadow(current, [target], { provider, allowSensitive: true });
  assert.equal(calls, 1);
});

test("timeout aborts once and provider errors never turn into local verification or leak details", async () => {
  const current = source("new", "Launch is Friday.", 200);
  const target = source("old", "Launch is Friday.");
  let signal: AbortSignal | undefined;
  let calls = 0;
  const provider: LLMProvider = { name: "stub", async chat(_system, _user, options) {
    calls++;
    signal = options?.signal;
    return new Promise(() => {});
  } };
  const timeout = await analyzeStatementShadow(current, [target], { provider, timeoutMs: 5 });
  assert.equal(calls, 1);
  assert.equal(signal?.aborted, true);
  assert.equal(timeout.verified, null);
  assert.ok(timeout.reasons.includes("provider_timeout"));
  const failure = await analyzeStatementShadow(current, [target], { provider: { name: "stub", async chat() {
    throw new Error("secret from provider");
  } } });
  assert.equal(failure.verified, null);
  assert.ok(failure.reasons.includes("provider_error"));
  assert.doesNotMatch(JSON.stringify(failure), /secret from provider/);
});
