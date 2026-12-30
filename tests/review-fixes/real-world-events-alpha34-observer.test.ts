import assert from "node:assert/strict";
import { test } from "node:test";
import {
  Nemos,
  type LLMProvider,
  type Memory,
} from "../../src/index.js";
import { visibilityKey } from "../../src/visibility.js";

const FIRST = "I activated Atlas on 2026-04-02.";
const CORRECTION = "I clarify that I enabled Atlas on 2026-04-02.";

test("alpha34 observer is opt-in, reuses the extraction provider, and persists auditable evidence", async () => {
  let extractionCalls = 0;
  let relationCalls = 0;
  const provider = semanticProvider(
    [event(FIRST, "activated", "Atlas"), event(CORRECTION, "enabled", "Atlas")],
    () => { relationCalls += 1; },
    (input) => ({
      statement_relation: "corrects",
      event_relation: "unknown",
      left_quote: input.left.evidence,
      right_quote: input.right.evidence,
    }),
    () => { extractionCalls += 1; },
  );
  const nemos = observer({ provider, relationMode: "llm" });
  try {
    const user = nemos.forUser("alice");
    const first = await user.ingest(FIRST, { skipAnalysis: true });
    await user.ingest(CORRECTION, { skipAnalysis: true });
    const access = auditAccess(first.archival, "alice");
    const diagnostic = nemos.realWorldEventShadow().diagnose(access);

    assert.equal(extractionCalls, 2);
    assert.equal(relationCalls, 1);
    assert.equal(diagnostic.events.length, 2, "relation adjudication must not merge projections");
    assert.equal(diagnostic.relations.length, 1);
    assert.equal(diagnostic.relations[0]?.statement_relation, "corrects");
    assert.equal(diagnostic.relations[0]?.event_relation, "unknown");
    assert.equal(diagnostic.relations[0]?.resolver_version, "0.7.5-alpha.34");
    assert.deepEqual(
      diagnostic.relations[0]?.evidence.map((item) => item.code),
      ["semantic_relation_left_quote", "semantic_relation_right_quote"],
    );

    retractSource(nemos, first.archival.id);
    const invalidated = nemos.realWorldEventShadow().diagnose(access).relations[0];
    assert.ok(invalidated?.invalidated_at, "retracting either source must invalidate the alpha34 audit");
  } finally {
    await nemos.close();
  }
});

test("alpha34 observer leaves relation model calls off unless explicitly enabled in shadow mode", async () => {
  let relationCalls = 0;
  const provider = semanticProvider(
    [event(FIRST, "activated", "Atlas"), event(CORRECTION, "enabled", "Atlas")],
    () => { relationCalls += 1; },
    () => ({
      statement_relation: "corrects",
      event_relation: "unknown",
      left_quote: CORRECTION,
      right_quote: FIRST,
    }),
  );
  const disabled = observer({ provider, relationMode: "off" });
  try {
    const user = disabled.forUser("alice");
    await user.ingest(FIRST, { skipAnalysis: true });
    await user.ingest(CORRECTION, { skipAnalysis: true });
    assert.equal(relationCalls, 0);
  } finally {
    await disabled.close();
  }

  let offModeCalls = 0;
  const offMode = observer({
    provider: semanticProvider([], () => { offModeCalls += 1; }, () => ({})),
    relationMode: "llm",
    shadow: false,
  });
  try {
    await offMode.forUser("alice").ingest(FIRST, { skipAnalysis: true });
    assert.equal(offModeCalls, 0);
  } finally {
    await offMode.close();
  }
});

test("alpha34 observer bounds adjudication per write and skips candidates from the same source write", async () => {
  const second = "I attended Beacon on 2026-04-02.";
  let relationCalls = 0;
  const provider = semanticProvider(
    [
      event(FIRST, "activated", "Atlas"),
      event(second, "attended", "Beacon"),
      event(CORRECTION, "enabled", "Atlas"),
    ],
    () => { relationCalls += 1; },
    (input) => ({
      statement_relation: "unknown",
      event_relation: "unknown",
      left_quote: input.left.evidence,
      right_quote: input.right.evidence,
    }),
  );
  const bounded = observer({ provider, relationMode: "llm", maxPairsPerWrite: 1 });
  try {
    const user = bounded.forUser("alice");
    await user.ingest(FIRST, { skipAnalysis: true });
    await user.ingest(second, { skipAnalysis: true });
    relationCalls = 0;
    await user.ingest(CORRECTION, { skipAnalysis: true });
    assert.equal(relationCalls, 1, "one committed memory may consume at most its configured pair budget");
  } finally {
    await bounded.close();
  }

  let sameWriteRelationCalls = 0;
  const combined = `${FIRST} I joined Beacon on 2026-04-03.`;
  const sameWriteProvider = semanticProvider(
    [[
      event(FIRST, "activated", "Atlas"),
      event("I joined Beacon on 2026-04-03.", "joined", "Beacon", "2026-04-03"),
    ]],
    () => { sameWriteRelationCalls += 1; },
    () => ({}),
  );
  const sameWrite = observer({ provider: sameWriteProvider, relationMode: "llm", maxPairsPerWrite: 4 });
  try {
    await sameWrite.forUser("alice").ingest(combined, { skipAnalysis: true });
    assert.equal(sameWriteRelationCalls, 0, "candidates from one write are not cross-message context");
  } finally {
    await sameWrite.close();
  }
});

function observer(options: {
  provider: LLMProvider;
  relationMode: "off" | "llm";
  maxPairsPerWrite?: number;
  shadow?: boolean;
}): Nemos {
  return new Nemos({
    storage: { type: "memory" },
    llm: { provider: "custom", name: "unused", chat: async () => JSON.stringify({ memories: [] }) },
    features: {
      doubleCheck: false,
      autoLinking: false,
      realWorldEvents: {
        mode: options.shadow === false ? "off" : "shadow",
        semanticExtraction: { mode: "llm", provider: options.provider },
        semanticRelations: {
          mode: options.relationMode,
          ...(options.maxPairsPerWrite === undefined ? {} : { maxPairsPerWrite: options.maxPairsPerWrite }),
        },
      },
    },
    worker: { manualWorker: true },
  });
}

function semanticProvider(
  extractions: Array<Record<string, unknown> | Array<Record<string, unknown>>>,
  onRelation: () => void,
  relation: (input: RelationInput) => Record<string, unknown>,
  onExtraction: () => void = () => {},
): LLMProvider {
  let extractionIndex = 0;
  return {
    name: "alpha34-observer-test",
    modelId: "alpha34-observer-test",
    chat: async (system, user) => {
      if (system.includes("Extract asserted real-world events")) {
        onExtraction();
        const value = extractions[extractionIndex++];
        return JSON.stringify({ events: Array.isArray(value) ? value : value ? [value] : [] });
      }
      if (system.includes("Propose semantic relations")) {
        onRelation();
        return JSON.stringify(relation(JSON.parse(user) as RelationInput));
      }
      throw new Error(`unexpected alpha34 provider channel: ${system.slice(0, 40)}`);
    },
  };
}

function event(
  evidence: string,
  predicate: string,
  object: string,
  date = "2026-04-02",
): Record<string, unknown> {
  return {
    evidence,
    predicate,
    subject: "I",
    objects: [object],
    state: "completed",
    quantity: 1,
    time_text: date,
  };
}

function auditAccess(memory: Memory, userId: string) {
  return {
    tenantId: "default",
    userId,
    spaceId: memory.scope,
    visibilityKey: visibilityKey(memory, userId),
    viewer: { userId },
    includeSensitive: true,
  };
}

function retractSource(nemos: Nemos, sourceMemoryId: string): void {
  (nemos as unknown as {
    realWorldEvents: { retractSource(tenantId: string, userId: string, sourceMemoryId: string): void };
  }).realWorldEvents.retractSource("default", "alice", sourceMemoryId);
}

interface RelationInput {
  left: { evidence: string };
  right: { evidence: string };
}
