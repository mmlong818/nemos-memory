import assert from "node:assert/strict";
import { test } from "node:test";
import { resolveStatementEvidence, validateStatementEvidence } from "../../src/statement-shadow-evidence.js";
import { analyzeStatementShadow, type StatementSource } from "../../src/statement-shadow.js";
import type { LLMProvider } from "../../src/types.js";

function spans(text: string, quote: string) {
  const start = text.indexOf(quote);
  return { start, end: start + quote.length };
}

test("completion returns the smallest self-contained clause or sentence with UTF-16 offsets", () => {
  const text = "\u{1f4cc} Log opened. The backup finished; the export started. Log closed.";
  for (const [quote, passage, reason] of [
    ["backup finished", "The backup finished;", "completed_clause"],
    ["export started", "the export started.", "completed_clause"],
    ["Log closed", "Log closed", "exact"],
  ] as const) {
    const original = spans(text, quote);
    const actual = spans(text, passage);
    assert.deepEqual(resolveStatementEvidence(text, quote), { status: "grounded", span: actual,
      trace: { original, actual, completed: quote !== passage, reason } });
    assert.equal(validateStatementEvidence(text, actual, original), true);
    assert.equal(validateStatementEvidence(text, actual), true);
    if (quote !== passage) assert.equal(validateStatementEvidence(text, original, original), false);
  }
  const sentence = "The gauge reached a reading of 2.5.";
  assert.deepEqual(resolveStatementEvidence(`Header. ${sentence} End.`, "reading of 2.5").trace.actual,
    spans(`Header. ${sentence} End.`, sentence));
  const han = "\u8bb0\u5f55\u5f00\u59cb\u3002\u8bbe\u5907\u5df2\u542f\u52a8\u3002\u8bb0\u5f55\u7ed3\u675f\u3002";
  assert.deepEqual(resolveStatementEvidence(han, "\u5df2\u542f\u52a8").trace.actual,
    spans(han, "\u8bbe\u5907\u5df2\u542f\u52a8\u3002"));
});

test("adjacent context is bounded and cannot launder omitted scope", () => {
  const text = "Note opened. A battery pack was charging. It finished charging. Log closed.";
  const quote = "It finished charging.";
  const actual = spans(text, "A battery pack was charging. It finished charging.");
  assert.deepEqual(resolveStatementEvidence(text, quote), { status: "grounded", span: actual,
    trace: { original: spans(text, quote), actual, completed: true, reason: "completed_context" } });
  assert.ok(validateStatementEvidence(text, actual, spans(text, quote)));
  for (const [source, clipped] of [
    ["The building did not open.", "open"],
    ["No outage was detected.", "outage was detected"],
    ["The building opens if the inspection passes.", "The building opens"],
    ["The witness said the building opened.", "the building opened"],
    ["The following was an example. The building opened.", "The building opened."],
    ["The building opened. That was hypothetical.", "The building opened."],
  ]) {
    const result = resolveStatementEvidence(source, clipped);
    assert.equal(result.status, "needs_context", source);
    assert.equal(result.trace.reason, "scope_marker_omitted", source);
    assert.ok(result.trace.original && result.trace.actual);
    assert.ok(!validateStatementEvidence(source, result.trace.actual, result.trace.original));
  }
});

test("evidence rejects duplicate, missing, out-of-bounds and forged UTF-16 anchors", () => {
  const text = "\u{1f4cc}Valve opened. Valve opened.";
  assert.equal(resolveStatementEvidence(text, "Valve opened.").status, "ambiguous");
  assert.equal(resolveStatementEvidence(text, "valve opened.").trace.reason, "quote_not_found");
  assert.equal(resolveStatementEvidence(text, "\udcccValve").trace.reason, "quote_not_found");
  assert.ok(!validateStatementEvidence(text, { start: -1, end: 3 }));
  assert.ok(!validateStatementEvidence(text, { start: 0, end: text.length + 1 }));
  assert.equal(resolveStatementEvidence(`Valve opened ${"x".repeat(2_001)}.`, "Valve opened").trace.reason, "passage_out_of_bounds");
});

function source(id: string, text: string, timestamp: number): StatementSource {
  return { id, text, timestamp, tenantId: "t", userId: "u", spaceId: "s", visibility: "private", conversationId: "c" };
}

test("proposals and reviews share completion and distinguish uncertainty from rejection and failure", async () => {
  const current = source("new", "Note opened. Correction: The hall is upstairs. Log closed.", 2);
  const target = source("old", "The hall is downstairs. Log closed.", 1);
  const run = (makeReview: () => string, currentQuote = "hall is upstairs", targetQuote = "hall is downstairs") => {
    let calls = 0;
    const provider: LLMProvider = { name: "stub", async chat() {
      if (++calls === 1) return JSON.stringify({ targetId: "s1", statementRelation: "corrects", eventRelation: "unknown", currentQuote, targetQuote });
      return makeReview();
    } };
    return analyzeStatementShadow(current, [target], { provider });
  };
  const completed = await run(() => JSON.stringify({ statement: { verdict: "supported", relation: "corrects",
    current: { quote: "The hall is upstairs" }, target: { quote: "The hall is downstairs" } } }));
  assert.equal(completed.disposition, "supported");
  assert.equal(completed.stage, "semantically_supported");
  assert.equal(completed.mayModifyMemory, false);
  assert.equal(completed.proposal?.currentQuote, "Correction: The hall is upstairs.");
  assert.equal(completed.verified?.currentQuote, completed.proposal?.currentQuote);
  const traces = completed.diagnostics.evidenceTrace!;
  assert.deepEqual(traces.proposal!.current.original, spans(current.text, "hall is upstairs"));
  assert.deepEqual(traces.review.statement!.current.original, spans(current.text, "The hall is upstairs"));
  assert.deepEqual(traces.review.statement!.current.actual, traces.proposal!.current.actual);
  assert.ok(traces.review.statement!.current.completed);

  for (const [makeReview, disposition] of [
    [() => JSON.stringify({ statement: { verdict: "contradicted" } }), "rejected"],
    [() => JSON.stringify({ statement: { verdict: "ambiguous" } }), "ambiguous"],
    [() => JSON.stringify({ statement: { verdict: "insufficient" } }), "needs_context"],
    [() => JSON.stringify({ statement: { verdict: "supported", relation: "corrects", current: { quote: "invented" },
      target: { quote: "The hall is downstairs" } } }), "needs_evidence"],
    [() => "invalid JSON", "review_failed"],
    [() => { throw new Error("not public"); }, "review_failed"],
  ] as const) {
    const result = await run(makeReview);
    assert.equal(result.disposition, disposition);
    assert.equal(result.verified, null);
    assert.ok(result.proposal);
  }
  const absent = await run(() => "null", "no such quote");
  assert.equal(absent.disposition, "needs_evidence");
  assert.equal(absent.proposal, null);
  assert.equal(absent.diagnostics.evidenceTrace?.proposal?.current.reason, "quote_not_found");
});
