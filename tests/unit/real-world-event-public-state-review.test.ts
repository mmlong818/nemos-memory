import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Nemos, type LLMProvider, type RealWorldEventsConfig,
  type RealWorldEventStateReviewConfig, type ShadowStateReviewRequest,
} from "../../src/index.js";
import { trustedAccessForMemory } from "../../src/real-world-event-alpha29.js";

const conflict = "At noon, Mira did not polish brass.";
const agreement = "At dusk, Mira did not polish brass.";

function extraction(text: string): string {
  return JSON.stringify({ events: [{
    evidence: text, predicate: "polish", subject: "Mira", objects: ["brass"],
    state: text === conflict ? "completed" : "negated",
  }] });
}

function sdk(realWorldEvents: RealWorldEventsConfig, llm: LLMProvider): Nemos {
  return new Nemos({
    storage: { type: "memory" },
    llm: { ...llm, provider: "custom" },
    worker: { manualWorker: true },
    features: { realWorldEvents },
  });
}

test("public Nemos wires an isolated review provider for conflicts only", async () => {
  let calls = 0;
  const reviews: ShadowStateReviewRequest[] = [];
  const primary = { name: "fixture-extraction", chat: async (_system: string, user: string) => {
    calls++;
    return extraction((JSON.parse(user) as { text: string }).text);
  } };
  const review = { name: "fixture-review", chat: async (_system: string, user: string) => {
    reviews.push(JSON.parse(user) as ShadowStateReviewRequest);
    return JSON.stringify({ state: "negated", cue: "did not" });
  } };
  const nemos = sdk({
    mode: "shadow", semanticExtraction: { mode: "llm", provider: primary, stateReview: { mode: "llm", provider: review } },
  }, { name: "unused-default", chat: async () => { throw new Error("Unexpected SDK provider"); } });
  try {
    const user = nemos.forUser("reader");
    const { archival } = await user.ingest(conflict, { skipAnalysis: true });
    assert.equal(calls, 1);
    assert.equal(reviews.length, 1);
    assert.deepEqual(Object.keys(reviews[0]!).sort(), ["evidence", "predicate", "predicateOffset"]);
    const result = nemos.realWorldEventShadow().diagnose(trustedAccessForMemory("default", "reader", archival));
    assert.deepEqual(result.events, []);
    assert.ok(result.observations.some(({ direction, source_fragment }) => direction === "contradicts" && source_fragment));
    assert.ok(result.semantic_extractions.some(({ codes }) => codes.includes("state_review_confirms_source")));
    await user.ingest(agreement, { skipAnalysis: true });
    assert.equal(calls, 2);
    assert.equal(reviews.length, 1);
  } finally { await nemos.close(); }
});

test("public LLM review can reuse the provider without mixing proposal and review inputs", async () => {
  const requests: string[][] = [];
  const nemos = sdk({ mode: "shadow", semanticExtraction: { mode: "llm", stateReview: { mode: "llm" } } }, {
    name: "fixture-shared",
    chat: async (_system, user) => {
      const input = JSON.parse(user) as { text?: string };
      requests.push(Object.keys(input).sort());
      return input.text === undefined ? '{"state":"negated","cue":"did not"}' : extraction(input.text);
    },
  });
  try {
    await nemos.forUser("reader").ingest(conflict, { skipAnalysis: true });
    assert.deepEqual(requests, [["text"], ["evidence", "predicate", "predicateOffset"]]);
  } finally { await nemos.close(); }
});

test("public defaults, disabled mode, local extraction and sensitive protection do not call review", async () => {
  for (const scenario of ["omitted", "explicit-off", "shadow-local", "sensitive", "events-off"] as const) {
    let primaryCalls = 0;
    let reviewCalls = 0;
    const on: RealWorldEventStateReviewConfig = { mode: "custom", review: async () => {
      reviewCalls++;
      return { state: "negated", cue: "did not" };
    } };
    const review = scenario === "explicit-off" ? { mode: "off" as const } : on;
    const nemos = sdk({
      mode: scenario === "events-off" ? "off" : "shadow",
      semanticExtraction: {
        mode: scenario === "shadow-local" ? "local" : "llm",
        ...(scenario === "omitted" ? {} : { stateReview: review }),
      },
    }, {
      name: "fixture",
      chat: async (_system, user) => {
        primaryCalls++;
        return extraction((JSON.parse(user) as { text: string }).text);
      },
    });
    try {
      const { archival } = await nemos.forUser("reader").ingest(conflict, {
        skipAnalysis: true,
        ...(scenario === "sensitive" ? { scenario: { privacy: { sensitive: true } } } : {}),
      });
      if (scenario === "sensitive") assert.equal(archival.sensitive, true);
      assert.equal(reviewCalls, 0, scenario);
      assert.equal(primaryCalls, scenario === "omitted" || scenario === "explicit-off" ? 1 : 0, scenario);
    } finally { await nemos.close(); }
  }
});

test("public custom review gets an abort signal and times out without projecting the disputed fact", async () => {
  let aborted = false;
  const nemos = sdk({
    mode: "shadow", semanticExtraction: {
      mode: "llm",
      stateReview: { mode: "custom", timeoutMs: 25, review: async (_request, signal) => new Promise(() => {
        signal.addEventListener("abort", () => { aborted = true; }, { once: true });
      }) },
    },
  }, { name: "fixture", chat: async (_system, user) => extraction((JSON.parse(user) as { text: string }).text) });
  try {
    const { archival } = await nemos.forUser("reader").ingest(conflict, { skipAnalysis: true });
    const result = nemos.realWorldEventShadow().diagnose(trustedAccessForMemory("default", "reader", archival));
    assert.equal(aborted, true);
    assert.deepEqual(result.events, []);
    assert.ok(result.semantic_extractions.some(({ codes }) => codes.includes("state_review_timeout")));
  } finally { await nemos.close(); }
});
