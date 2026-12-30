import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Nemos } from "../../src/nemos.js";
import { trustedAccessForMemory } from "../../src/real-world-event-alpha29.js";
import { listStatementAnalyses, observeStatementShadow } from "../../src/statement-shadow-audit.js";
import type { NemosConfig, StorageConfig } from "../../src/types.js";

const correction = "Correction: The venue is outdoors.";
const priorClaim = "The venue is indoors.";
const cause = "The relay failure triggered the pump outage.";
const effect = "The pump stopped operating.";
const repeated = "Notes remain archived.";
const currentText = `\u{1f4dd} Record opened. ${correction} ${cause}`;
const targetText = `${repeated} ${priorClaim} ${effect} ${repeated}`;

function range(text: string, quote: string) {
  const start = text.indexOf(quote);
  assert.notEqual(start, -1);
  return { start, end: start + quote.length };
}

async function seed(storage: StorageConfig, completeQuotes = false) {
  const config: NemosConfig = { storage, embedding: { provider: "none" }, worker: { manualWorker: true },
    llm: { provider: "custom", name: "stub", async chat() { throw new Error("Unexpected default provider call"); } } };
  const nemos = new Nemos(config);
  try {
    const user = nemos.forUser("alice");
    const ingest = (text: string, sourceMessageId: string) => user.ingest(text, { skipAnalysis: true,
      identity: { speakerId: "alice", subjectId: "alice", conversationId: "thread", sourceMessageId } });
    const { archival: older } = await ingest(targetText, "old");
    const { archival: current } = await ingest(currentText, "new");
    const access = trustedAccessForMemory("default", "alice", current);
    let calls = 0;
    await observeStatementShadow(nemos.raw().storage, access, current, { mode: "llm" }, {
      name: "stub",
      async chat() {
        if (++calls === 1) return JSON.stringify({ targetId: "s1", statementRelation: "corrects", eventRelation: "causes",
          currentQuote: completeQuotes ? "venue is outdoors" : correction, targetQuote: priorClaim });
        return JSON.stringify({
          statement: { verdict: "supported", relation: "corrects", current: { quote: correction },
            target: { quote: completeQuotes ? "venue is indoors" : priorClaim } },
          event: { verdict: "supported", relation: "causes", current: { quote: cause }, target: { quote: effect } },
        });
      },
    });
    assert.equal(calls, 2);
    return { nemos, config, older, access, filter: { sourceId: current.id } };
  } catch (error) {
    await nemos.close();
    throw error;
  }
}

test("SQLite persists distinct proposal and per-axis review evidence without storing original text", async () => {
  const dir = await mkdtemp(join(tmpdir(), "nemos-statement-evidence-"));
  const fixture = await seed({ type: "sqlite", path: join(dir, "memory.db") }, true).catch(async (error: unknown) => {
    await rm(dir, { recursive: true, force: true });
    throw error;
  });
  let { nemos } = fixture;
  const { access, filter, older, config } = fixture;
  const audit = () => listStatementAnalyses(nemos.raw().storage, access, filter)[0];
  try {
    const row = audit();
    const proposal = { current: range(currentText, correction), target: range(targetText, priorClaim) };
    const event = { current: range(currentText, cause), target: range(targetText, effect) };
    assert.deepEqual(row.evidence?.proposal, proposal);
    assert.deepEqual(row.evidence?.review, { statement: proposal, event });
    assert.equal(row.stage, "semantically_supported");
    assert.equal(row.disposition, "supported");
    assert.equal(row.mayModifyMemory, false);
    assert.deepEqual(row.diagnostics?.evidenceTrace?.proposal?.current, {
      original: range(currentText, "venue is outdoors"), actual: proposal.current, completed: true, reason: "completed_sentence",
    });
    assert.deepEqual(row.diagnostics?.evidenceTrace?.review.statement?.target, {
      original: range(targetText, "venue is indoors"), actual: proposal.target, completed: true, reason: "completed_sentence",
    });
    assert.equal(row.verified?.statementRelation, "corrects");
    assert.equal(row.verified?.eventRelation, "causes");
    const [stored] = nemos.raw().storage.listStatementAnalysisRecords(access, filter, 1);
    assert.deepEqual(stored.reviewEvidence?.event, event);
    assert.equal(stored.disposition, "supported");
    const serialized = JSON.stringify(stored);
    for (const quote of [correction, priorClaim, cause, effect]) assert.ok(!serialized.includes(quote));

    await nemos.close();
    nemos = new Nemos(config);
    assert.deepEqual(audit(), row);
    nemos.raw().storage.retractRealWorldObservationsBySource("default", "alice", older.id, new Date().toISOString(), "test");
    const invalidated = audit();
    assert.equal(invalidated.status, "invalidated");
    assert.equal(invalidated.proposal, null);
    assert.equal(invalidated.verified, null);
    assert.equal(invalidated.evidence, undefined);
    assert.equal(invalidated.diagnostics?.evidenceTrace, undefined);
    assert.equal(invalidated.disposition, "none");
  } finally {
    await nemos.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test("readback suppresses unsupported axes for missing, invalid, repeated, or clipped review ranges", async (t) => {
  const { nemos, access, filter } = await seed({ type: "memory" });
  try {
    const storage = nemos.raw().storage;
    const [stored] = storage.listStatementAnalysisRecords(access, filter, 1);
    const evidence = stored.reviewEvidence!;
    let reviewEvidence = evidence;
    t.mock.method(storage, "listStatementAnalysisRecords", () => [{ ...stored, reviewEvidence }]);
    for (const event of [undefined,
      { ...evidence.event!, current: { start: -1, end: 3 } },
      { ...evidence.event!, target: range(targetText, repeated) },
      { ...evidence.event!, current: range(currentText, "the pump outage") },
    ]) {
      reviewEvidence = { ...evidence, event };
      const [row] = listStatementAnalyses(storage, access, filter);
      assert.equal(row.stage, "semantically_supported");
      assert.equal(row.verified?.statementRelation, "corrects");
      assert.equal(row.verified?.eventRelation, "unknown");
      assert.equal(row.evidence?.review?.event, undefined);
      assert.deepEqual(row.diagnostics?.semantic, { statement: "provider_review", event: "none" });
      assert.equal(row.diagnostics?.review, "partial");
      assert.ok(row.reasons.includes("statement_verification_evidence_unavailable"));
      assert.ok(!row.reasons.includes("review_event_supported"));
    }
    reviewEvidence = { event: evidence.event };
    const [eventOnly] = listStatementAnalyses(storage, access, filter);
    assert.equal(eventOnly.verified?.statementRelation, "unknown");
    assert.equal(eventOnly.verified?.eventRelation, "causes");
    assert.equal(eventOnly.verified?.currentQuote, cause);
    assert.equal(eventOnly.verified?.targetQuote, effect);
    assert.deepEqual(eventOnly.evidence?.verified, eventOnly.evidence?.review?.event);

    reviewEvidence = {};
    const [row] = listStatementAnalyses(storage, access, filter);
    assert.equal(row.stage, "grounded");
    assert.equal(row.disposition, "needs_evidence");
    assert.equal(row.verified, null);
    assert.equal(row.evidence?.verified, undefined);
    assert.equal(row.evidence?.review, undefined);
    assert.ok(row.evidence?.proposal);
    assert.equal(row.diagnostics?.review, "rejected");
    t.mock.method(storage, "listStatementAnalysisRecords", () => [{ ...stored, proposal: {
      ...stored.proposal!, currentRange: range(currentText, "venue is outdoors"),
    } }]);
    const [clipped] = listStatementAnalyses(storage, access, filter);
    assert.equal(clipped.stage, "proposed");
    assert.equal(clipped.disposition, "needs_evidence");
    assert.equal(clipped.verified, null);
  } finally {
    await nemos.close();
  }
});

test("retired pending audit rows cannot masquerade as active jobs or shadow a current result", async () => {
  const { nemos, access, filter } = await seed({ type: "memory" });
  try {
    const storage = nemos.raw().storage;
    const [current] = storage.listStatementAnalysisRecords(access, filter, 1);
    storage.insertStatementAnalysis({ ...current, version: "0.7.5-alpha.36",
      disposition: undefined, processingStatus: "pending" });
    const [latest, retired] = listStatementAnalyses(storage, access, filter);
    assert.equal(latest.disposition, "supported");
    assert.equal(retired.status, "invalidated");
    assert.equal(retired.processingStatus, "failed");
    assert.deepEqual(retired.reasons, ["statement_analysis_version_retired"]);
    assert.equal(retired.disposition, "none");
    assert.equal(retired.verified, null);
    assert.equal(retired.evidence, undefined);
  } finally {
    await nemos.close();
  }
});
