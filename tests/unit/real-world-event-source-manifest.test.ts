import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { Nemos } from "../../src/nemos.js";
import { trustedAccessForMemory } from "../../src/real-world-event-alpha29.js";
import { RealWorldEventShadowObserver } from "../../src/real-world-events.js";
import type { LLMProvider, NemosConfig } from "../../src/types.js";

const firstQuote = "At noon, Mira polished brass and copper";
const secondQuote = "At dusk, Dev sanded oak and cedar";
const source = `${firstQuote}; ${secondQuote}.`;
const first = { evidence: firstQuote, predicate: "polished", subject: "Mira", objects: ["brass"] };
const second = { evidence: secondQuote, predicate: "sanded", subject: "Dev", objects: ["oak"] };

function fixture(backend: "memory" | "sqlite", database = ":memory:") {
  const config: NemosConfig = {
    storage: backend === "memory" ? { type: "memory" } : { type: "sqlite", path: database },
    llm: { provider: "custom", name: "unused", chat: async () => '{"memories":[]}' },
    worker: { manualWorker: true },
  };
  const warnings: string[] = [];
  let events: unknown[] = [];
  const provider: LLMProvider = { name: "fixture", chat: async () => JSON.stringify({ events }) };
  const observer = (nemos: Nemos) => new RealWorldEventShadowObserver(nemos.raw().storage, {
    ...config, features: { realWorldEvents: { mode: "shadow", semanticExtraction: { mode: "llm", provider } } },
  }, provider, (_level, _message, meta) => { warnings.push(String(meta?.err)); });
  return { config, observer, warnings, respond: (rows: unknown[]) => { events = rows; } };
}

for (const backend of ["memory", "sqlite"] as const) {
  test(`${backend}: a versioned source rejects same-position object drift and candidate additions or removals`, async () => {
    const f = fixture(backend);
    const nemos = new Nemos(f.config);
    try {
      const { archival } = await nemos.forUser("replay").ingest(source, { skipAnalysis: true });
      const observer = f.observer(nemos);
      const access = trustedAccessForMemory("default", "replay", archival);
      const snapshot = () => observer.auditSurface().diagnose(access);
      f.respond([first]);
      await observer.observeCommitted("default", "replay", archival);
      assert.deepEqual(f.warnings, []);
      const before = snapshot();
      assert.equal(before.events.length, 1);
      for (const changed of [[{ ...first, objects: ["copper"] }], [first, second], []]) {
        f.respond(changed);
        await observer.observeCommitted("default", "replay", archival);
        assert.equal(snapshot().events.length, before.events.length, "changed batch appended a projection");
        assert.match(f.warnings.shift() ?? "", /idempotency key payload conflict/);
        assert.deepEqual(snapshot(), before);
      }
    } finally { await nemos.close(); }
  });

  test(`${backend}: the same reordered candidate set resumes an interrupted source without accepting a changed tail`, async () => {
    const directory = backend === "sqlite" ? await mkdtemp(join(tmpdir(), "nemos-a37-manifest-")) : undefined;
    const f = fixture(backend, directory && join(directory, "event.sqlite"));
    let nemos = new Nemos(f.config);
    try {
      const { archival } = await nemos.forUser("replay").ingest(source, { skipAnalysis: true });
      const access = trustedAccessForMemory("default", "replay", archival);
      let storage = nemos.raw().storage;
      const insert = storage.insertRealWorldEventCandidate;
      let attempts = 0;
      storage.insertRealWorldEventCandidate = function (...args) {
        if (++attempts === 2) throw new Error("fixture interrupted before the second candidate");
        return insert.apply(this, args);
      };
      f.respond([first, null, second]);
      let observer = f.observer(nemos);
      await observer.observeCommitted("default", "replay", archival);
      storage.insertRealWorldEventCandidate = insert;
      assert.equal(attempts, 2);
      assert.match(f.warnings.shift() ?? "", /fixture interrupted/);
      const prefix = observer.auditSurface().diagnose(access);
      assert.equal(prefix.events.length, 1);
      if (backend === "sqlite") {
        await nemos.close();
        nemos = new Nemos(f.config);
        storage = nemos.raw().storage;
        observer = f.observer(nemos);
      }
      const snapshot = () => observer.auditSurface().diagnose(access);
      assert.deepEqual(snapshot(), prefix);
      f.respond([{ ...second, objects: ["cedar"] }, first, null]);
      await observer.observeCommitted("default", "replay", archival);
      assert.equal(snapshot().events.length, prefix.events.length, "changed tail filled the missing projection");
      assert.match(f.warnings.shift() ?? "", /idempotency key payload conflict/);
      assert.deepEqual(snapshot(), prefix);

      f.respond([second, first, null]);
      await observer.observeCommitted("default", "replay", archival);
      assert.deepEqual(f.warnings, []);
      const after = snapshot();
      assert.equal(after.events.length, 2);
      assert.deepEqual(after.events.find(({ id }) => id === prefix.events[0]?.id), prefix.events[0]);

      f.respond([null, first, second]);
      await observer.observeCommitted("default", "replay", archival);
      assert.deepEqual(f.warnings, []);
      assert.deepEqual(snapshot(), after);
      assert.equal(storage.listRealWorldEvents(access).length, 2);
    } finally {
      await nemos.close();
      if (directory && resolve(directory).startsWith(join(resolve(tmpdir()), "nemos-a37-manifest-"))) {
        await rm(directory, { recursive: true, force: true });
      }
    }
  });
}
