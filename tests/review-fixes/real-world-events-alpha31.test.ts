import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  Nemos,
  adjudicateSemanticIdentityPair,
  type EventObservation,
  type LLMProvider,
  type RealWorldEvent,
} from "../../src/index.js";
import { canonicalPredicateKey, makeGroundingAliases } from "../../src/real-world-event-grounding.js";
import { visibilityKey } from "../../src/visibility.js";

test("alpha31 pair API calls the model only for grounded deterministic ambiguity", async () => {
  const left = side(
    event("left", "anchor:left"),
    "I attended the Atlas planning meeting on 2026-04-02",
    "attended",
    "I",
    ["Atlas planning meeting"],
  );
  const right = side(
    event("right", "anchor:right"),
    "I attended the Atlas project meeting on 2026-04-02",
    "attended",
    "I",
    ["Atlas project meeting"],
  );
  let calls = 0;
  const result = await adjudicateSemanticIdentityPair({ left, right }, {
    provider: provider(async () => {
      calls += 1;
      return JSON.stringify({
        decision: "distinct",
        confidence: 0.96,
        left_quote: "Atlas planning meeting",
        right_quote: "Atlas project meeting",
      });
    }),
  });
  assert.equal(calls, 1);
  assert.equal(result.decision, "distinct");
  assert.equal(result.confidence, 0.9, "semantic confidence must remain capped");
  assert.equal(result.usedModel, true);
  assert.ok(result.reasons.includes("semantic_quotes_grounded"));

  const distinctRight = side(
    event("distinct", "anchor:right", "2026-04-03"),
    "I attended the Atlas meeting on 2026-04-03",
    "attended",
    "I",
    ["Atlas meeting"],
  );
  const deterministic = await adjudicateSemanticIdentityPair({ left, right: distinctRight }, {
    provider: provider(async () => {
      calls += 1;
      throw new Error("must not run");
    }),
  });
  assert.equal(deterministic.decision, "distinct");
  assert.equal(deterministic.usedModel, false);
  assert.equal(calls, 1);
});

test("alpha31 pair API rejects ungrounded decisions and sensitive external calls", async () => {
  const left = side(event("left", "anchor:left"), "I attended the Atlas meeting on 2026-04-02", "attended", "I", ["Atlas meeting"]);
  const right = side(event("right", "anchor:right"), "I attended the Atlas meetup on 2026-04-02", "attended", "I", ["Atlas meetup"]);
  let calls = 0;
  const ungrounded = await adjudicateSemanticIdentityPair({ left, right }, {
    provider: provider(async () => {
      calls += 1;
      return JSON.stringify({
        decision: "distinct",
        confidence: 1,
        left_quote: "fabricated left evidence",
        right_quote: "fabricated right evidence",
      });
    }),
  });
  assert.equal(ungrounded.decision, "possible");
  assert.ok(ungrounded.reasons.includes("semantic_decision_not_grounded"));
  assert.equal(calls, 1);

  left.source.sensitive = true;
  const blocked = await adjudicateSemanticIdentityPair({ left, right }, {
    provider: provider(async () => {
      calls += 1;
      throw new Error("must not run");
    }),
  });
  assert.equal(blocked.decision, "possible");
  assert.equal(blocked.usedModel, false);
  assert.ok(blocked.reasons.includes("semantic_sensitive_external_blocked"));
  assert.equal(calls, 1);
});

test("alpha31 pair API bounds timeout and conservatively degrades provider failure", async () => {
  const left = side(event("left", "anchor:left"), "I attended the Atlas meeting on 2026-04-02", "attended", "I", ["Atlas meeting"]);
  const right = side(event("right", "anchor:right"), "I attended the Atlas meetup on 2026-04-02", "attended", "I", ["Atlas meetup"]);
  let aborted = false;
  const started = Date.now();
  const result = await adjudicateSemanticIdentityPair({ left, right }, {
    timeoutMs: 100,
    provider: provider((_system, _user, options) => new Promise<string>((_, reject) => {
      options?.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(new Error("aborted"));
      }, { once: true });
    })),
  });
  assert.equal(result.decision, "possible");
  assert.equal(result.usedModel, true);
  assert.ok(result.reasons.includes("semantic_channel_failure"));
  assert.equal(aborted, true);
  assert.ok(Date.now() - started < 1_000);
});

for (const backend of ["memory", "sqlite"] as const) {
  test(`alpha34 ${backend} shadow keeps a pair possible when extraction has no identity-bearing object`, async () => {
    let extractionCalls = 0;
    let identityCalls = 0;
    const semanticProvider = provider(async (system, user) => {
      if (system.includes("Extract asserted real-world events")) {
        extractionCalls += 1;
        return JSON.stringify({ events: [] });
      }
      identityCalls += 1;
      const input = JSON.parse(user) as {
        left: { evidence: string };
        right: { evidence: string };
      };
      return JSON.stringify({
        decision: "same",
        confidence: 0.88,
        left_quote: input.left.evidence,
        right_quote: input.right.evidence,
      });
    });
    const dir = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-alpha31-identity-")) : null;
    const nemos = new Nemos({
      storage: backend === "memory"
        ? { type: "memory" }
        : { type: "sqlite", path: join(dir!, "memory.db") },
      llm: { provider: "custom", name: "unused", chat: async () => JSON.stringify({ memories: [] }) },
      features: {
        doubleCheck: false,
        autoLinking: false,
        realWorldEvents: {
          mode: "shadow",
          semanticExtraction: { mode: "llm", provider: semanticProvider },
          semanticIdentity: { mode: "llm", maxPairsPerWrite: 1, timeoutMs: 500 },
        },
      },
      worker: { manualWorker: true },
    });
    try {
      const user = nemos.forUser("alice");
      const first = await user.ingest("I attended the Atlas planning meeting on 2026-04-02.", { skipAnalysis: true });
      await user.ingest("I attended the Atlas project meeting on 2026-04-02.", { skipAnalysis: true });
      const access = {
        tenantId: "default",
        userId: "alice",
        spaceId: first.archival.scope,
        visibilityKey: visibilityKey(first.archival, "alice"),
        viewer: { userId: "alice" },
        includeSensitive: true,
      };
      const diagnostic = nemos.realWorldEventShadow().diagnose(access);
      assert.equal(extractionCalls, 2);
      assert.equal(identityCalls, 0);
      assert.equal(diagnostic.events.length, 2, "semantic adjudication must not merge projections");
      assert.ok(diagnostic.identity_assessments.some((assessment) => (
        assessment.decision === "possible"
        && assessment.reasons.includes("model_ineligible")
        && assessment.resolver_version.includes("alpha.32")
      )));
    } finally {
      await nemos.close();
      if (dir) await rm(dir, { recursive: true, force: true });
    }
  });
}
function provider(chat: LLMProvider["chat"]): LLMProvider {
  return { name: "alpha31-test", modelId: "alpha31-test", chat };
}

function event(id: string, identityAnchor: string, date = "2026-04-02"): RealWorldEvent {
  return {
    id,
    tenant_id: "default",
    user_id: "alice",
    space_id: "global",
    visibility_key: "user:alice",
    event_type: "meeting",
    status: "candidate",
    time: {
      start: `${date}T00:00:00`,
      end: `${date}T23:59:59`,
      precision: "day",
      timezone: null,
      original_text: date,
      resolution: "explicit",
      confidence: 1,
    },
    location_entity_id: null,
    participants: [{ entity_id: "user:alice", role: "actor", resolution: "resolved" }],
    attributes: { occurrence_state: "completed", identity_anchor: identityAnchor },
    confidence: 0.75,
    revision: 1,
    event_seq_min: 1,
    event_seq_max: 1,
    schema_version: 1,
    vocabulary_version: 1,
    resolver_version: "test",
    created_at: "2026-04-04T00:00:00.000Z",
    updated_at: "2026-04-04T00:00:00.000Z",
  };
}

function side(
  value: RealWorldEvent,
  content: string,
  predicate: string,
  subject: string,
  objects: string[],
): { event: RealWorldEvent; observation: EventObservation; source: { content: string; sensitive?: boolean } } {
  return {
    event: value,
    observation: {
      id: `observation:${value.id}`,
      tenant_id: value.tenant_id,
      user_id: value.user_id,
      space_id: value.space_id,
      visibility_key: value.visibility_key,
      source_memory_id: `source:${value.id}`,
      source_write_event_id: `write:${value.id}`,
      source_fragment: { start: 0, end: content.length },
      direction: "supports",
      asserted_event_type: value.event_type,
      asserted_time: value.time,
      asserted_participants: value.participants,
      asserted_attributes: {
        occurrence_state: "completed",
        predicate,
        subject,
        objects,
        quantity: 1,
        aliases: makeGroundingAliases({
          predicateSurface: predicate,
          predicateKey: canonicalPredicateKey(predicate)!,
          subjectResolution: "explicit",
          subjectKey: value.participants[0]?.entity_id ?? null,
        }),
      },
      occurrence_ordinal: null,
      extractor: "test",
      extractor_version: "test",
      source_trust_tier: 2,
      idempotency_key: `key:${value.id}`,
      created_at: value.created_at,
      retracted_at: null,
    },
    source: { content },
  };
}

