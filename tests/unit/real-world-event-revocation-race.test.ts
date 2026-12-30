import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Nemos, SqliteStorage, type NemosConfig } from "../../src/index.js";
import { trustedAccessForMemory } from "../../src/real-world-event-alpha29.js";
import { RealWorldEventShadowObserver } from "../../src/real-world-events.js";

const evidence = "At noon, Mira did not polish brass.";
const secondEvidence = "At dusk, Dev did not sand oak.";
const reply = JSON.stringify({ events: [{
  evidence, predicate: "polish", subject: "Mira", objects: ["brass"], state: "completed",
}, {
  evidence: secondEvidence, predicate: "sand", subject: "Dev", objects: ["oak"], state: "completed",
}] });

function barrier() {
  let release!: () => void;
  const wait = new Promise<void>((done) => { release = done; });
  return { wait, release };
}

for (const backend of ["memory", "sqlite"] as const) {
  for (const phase of ["extraction", "review", "before_transaction", "before_candidate"] as const) {
    test(`${backend}: retraction at ${phase} blocks later review or persistence`, { timeout: 3000 }, async () => {
      const directory = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-shadow-revoke-")) : null;
      const path = directory ? join(directory, "test.sqlite") : null;
      const config: NemosConfig = {
        storage: path ? { type: "sqlite", path } : { type: "memory" },
        llm: { provider: "custom", name: "fixture", chat: async () => '{"memories":[]}' },
        worker: { manualWorker: true },
      };
      const nemos = new Nemos(config);
      const other = path ? new SqliteStorage(path) : null;
      const arrived = barrier();
      const continueWork = barrier();
      let task: Promise<void> | undefined;
      try {
        const { archival } = await nemos.forUser("reader").ingest(`${evidence}\n${secondEvidence}`, { skipAnalysis: true });
        const storage = nemos.raw().storage;
        const revoke = () => (other ?? storage).retractRealWorldObservationsBySource(
          "default", "reader", archival.id, archival.created_at, "fixture",
        );
        let armed = false;
        let insideTransaction = false;
        let reviews = 0;
        const extraction = { name: "fixture-extraction", chat: async () => {
          if (phase === "extraction") { arrived.release(); await continueWork.wait; }
          if (phase === "before_transaction") armed = true;
          return reply;
        } };
        const warnings: string[] = [];
        const observer = new RealWorldEventShadowObserver(storage, {
          ...config, features: { realWorldEvents: { mode: "shadow", semanticExtraction: {
            mode: "llm", provider: extraction,
            stateReview: { mode: "custom", review: async () => {
              reviews++;
              if (phase === "review") { arrived.release(); await continueWork.wait; }
              return { state: "negated", cue: "did not" };
            } },
          } } },
        }, extraction, (_level, _message, meta) => { warnings.push(String(meta?.err)); });
        const transaction = storage.transaction;
        if (phase === "before_transaction" || phase === "before_candidate") {
          let depth = 0;
          let roots = 0;
          storage.transaction = function <T>(fn: () => T): T {
            if (depth === 0 && (++roots === 2 && phase === "before_candidate" || armed)) {
              armed = false;
              insideTransaction = true;
              revoke();
            }
            depth++;
            try { return transaction.call(this, fn) as T; } finally { depth--; }
          };
        }
        task = observer.observeCommitted("default", "reader", archival);
        if (phase === "extraction" || phase === "review") {
          await arrived.wait;
          revoke();
          continueWork.release();
        }
        await task;
        storage.transaction = transaction;
        if (phase.startsWith("before_")) assert.equal(insideTransaction, true);
        const access = trustedAccessForMemory("default", "reader", archival);
        const observations = storage.listRealWorldObservations(access, { includeRetracted: true });
        if (phase === "before_candidate") {
          assert.equal(observations.length, 1);
          assert.equal(observations[0]?.source_fragment, null);
          assert.ok(observations[0]?.retracted_at);
          const operations = storage.listRealWorldEventOperations(access);
          assert.ok(operations.every(({ observation_id }) => observation_id === observations[0]?.id));
        } else {
          assert.deepEqual(observations, []);
          assert.deepEqual(storage.listRealWorldEventOperations(access), []);
        }
        assert.deepEqual(storage.listRealWorldEvents(access), []);
        assert.equal(reviews, phase === "extraction" ? 0 : phase === "review" ? 1 : 2);
        assert.ok(warnings.some((message) => message.includes("retracted")));
      } finally {
        continueWork.release();
        await task;
        other?.close();
        await nemos.close();
        if (directory && resolve(directory).startsWith(join(resolve(tmpdir()), "nemos-shadow-revoke-"))) {
          await rm(directory, { recursive: true, force: true });
        }
      }
    });
  }
}
