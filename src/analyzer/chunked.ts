// analyzer/chunked.ts — 长内容分段 → 每段独立分析 → merge + dedupe
//
// RFC 0002 决议 C：chunking 触发时不再跑 doubleCheck（多段已构成跨视角冗余）。
// v0.3 决议：chunking 触发时同时关 perspectives（多段已构成跨语境冗余；
// 再叠加视角调用会爆 token + 复杂度）。

import type { IngestResult, LLMProvider, Memory } from "../types.js";
import { createHash } from "node:crypto";
import { SYSTEM_PROMPT, composeSystemPrompt } from "../prompts.js";
import type { AnalyzeOptions } from "./options.js";
import { applyExclude, buildArchival } from "./build-memory.js";
import { analyzeOnce } from "./single-pass.js";

const EXTRACTION_CHUNK_ALGORITHM_VERSION = "2";
const EXTRACTION_CHECKPOINT_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_EXTRACTION_CONCURRENCY = 3;
const MAX_EXTRACTION_CONCURRENCY = 32;

export async function analyzeChunked(
  fullContent: string,
  chunks: string[],
  scope: string,
  llm: LLMProvider,
  originAgent: string | undefined,
  options: AnalyzeOptions,
): Promise<IngestResult> {
  // archival 永远存完整原文，不切
  const profile = options.profile;
  const archival = buildArchival(
    fullContent,
    scope,
    undefined,
    originAgent,
    profile,
    options.contentDate,
  );

  // 每段独立分析。仅 chunk 间并发；单块内部仍完全沿用 analyzeOnce。
  const chunkHashes = chunks.map(hashText);
  const inputHash = hashText(fullContent);
  const modelId = llm.modelId ?? llm.name;
  const parametersHash = extractionParametersHash(
    chunks,
    scope,
    originAgent,
    options,
  );
  const perChunkResults = new Array<Memory[] | undefined>(chunks.length);
  const missingIndexes: number[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    const cached = options.checkpoint?.storage.getExtractionChunkCheckpoint({
      tenantId: options.checkpoint.tenantId,
      userId: options.checkpoint.userId,
      eventId: options.checkpoint.eventId,
      spaceId: scope,
      inputHash,
      modelId,
      parametersHash,
      chunkIndex: index,
      chunkHash: chunkHashes[index]!,
    });
    if (cached) {
      perChunkResults[index] = cached.map((memory) => ({ ...memory, archival_ref: archival.id }));
    } else {
      missingIndexes.push(index);
    }
  }

  const concurrency = normalizeConcurrency(options.extractionConcurrency);
  await runBounded(missingIndexes, concurrency, async (index) => {
    options.checkpoint?.assertLease?.();
    const sub = await analyzeOnce(chunks[index]!, scope, llm, originAgent, {
      ...options,
      doubleCheck: false,
      perspectives: undefined,
    });
    options.checkpoint?.assertLease?.();
    if (options.checkpoint) {
      const createdAt = new Date().toISOString();
      options.checkpoint.storage.transaction(() => {
        options.checkpoint!.storage.putExtractionChunkCheckpoint({
          tenantId: options.checkpoint!.tenantId,
          userId: options.checkpoint!.userId,
          eventId: options.checkpoint!.eventId,
          spaceId: scope,
          inputHash,
          modelId,
          parametersHash,
          chunkIndex: index,
          chunkHash: chunkHashes[index]!,
          result: sub.derived,
          createdAt,
          expiresAt: new Date(Date.parse(createdAt) + EXTRACTION_CHECKPOINT_TTL_MS).toISOString(),
        });
      });
    }
    perChunkResults[index] = sub.derived.map((memory) => ({
      ...memory,
      archival_ref: archival.id,
    }));
  });

  // dedupe：按 layer + content（trim/lowercase）去重；保留先出现的
  const seen = new Set<string>();
  const merged: Memory[] = [];
  for (const arr of perChunkResults) {
    if (!arr) throw new Error("[nemos] extraction chunk result missing after completion");
    for (const m of arr) {
      const key = `${m.layer}:${m.content.trim().toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(m);
    }
  }

  const filtered = applyExclude(merged, profile);
  return { archival, derived: filtered };
}

async function runBounded(
  indexes: number[],
  concurrency: number,
  run: (index: number) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  let firstError: unknown;
  const worker = async (): Promise<void> => {
    while (firstError === undefined) {
      const position = cursor;
      if (position >= indexes.length) return;
      cursor += 1;
      const index = indexes[position]!;
      try {
        await run(index);
      } catch (error) {
        if (firstError === undefined) firstError = error;
      }
    }
  };
  await Promise.all(Array.from(
    { length: Math.min(concurrency, indexes.length) },
    () => worker(),
  ));
  if (firstError !== undefined) throw firstError;
}

function normalizeConcurrency(value: number | undefined): number {
  if (value === undefined) return DEFAULT_EXTRACTION_CONCURRENCY;
  if (!Number.isInteger(value) || value < 1 || value > MAX_EXTRACTION_CONCURRENCY) {
    throw new Error(`[nemos] extractionConcurrency must be an integer between 1 and ${MAX_EXTRACTION_CONCURRENCY}`);
  }
  return value;
}

function extractionParametersHash(
  chunks: string[],
  scope: string,
  originAgent: string | undefined,
  options: AnalyzeOptions,
): string {
  const systemPrompt = options.profile
    ? composeSystemPrompt(SYSTEM_PROMPT, options.profile)
    : SYSTEM_PROMPT;
  return hashText(stableJson({
    algorithm: EXTRACTION_CHUNK_ALGORITHM_VERSION,
    promptHash: hashText(systemPrompt),
    scope,
    originAgent: originAgent ?? null,
    contentDate: options.contentDate ?? null,
    profile: options.profile ?? null,
    chunkLayout: chunks.map(hashText),
  }));
}

function hashText(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, item]) => item !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableJson(item)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}
