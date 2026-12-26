// embedding.ts — embedding provider 抽象
//
// v0.1 默认 OpenAI text-embedding-3-small；用户未提供 → search 退化为 SQLite FTS5。

import type { EmbeddingConfig, EmbeddingProvider } from "./types.js";

const OPENAI_DEFAULT_MODEL = "text-embedding-3-small";
const OPENAI_DEFAULT_DIM = 1536;
const OPENAI_MODEL_DIMS: Readonly<Record<string, number>> = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
  "text-embedding-ada-002": 1536,
};
const OPENAI_MAX_BATCH_SIZE = 128;
const OPENAI_MAX_INPUT_BYTES = 32 * 1024;
const OPENAI_MAX_BATCH_BYTES = 300 * 1024;
const ZHIPU_DEFAULT_MODEL = "embedding-3";
const ZHIPU_DEFAULT_DIM = 2048;
const ZHIPU_EMBEDDING_ENDPOINT = "https://open.bigmodel.cn/api/paas/v4/embeddings";

export class OpenAIEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;
  readonly dim: number;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model?: string) {
    if (!apiKey) throw new Error("[nemos] OpenAI embedding 缺少 apiKey");
    this.apiKey = apiKey;
    this.model = model || OPENAI_DEFAULT_MODEL;
    this.modelId = `openai-${this.model}-v1`;
    this.dim = OPENAI_MODEL_DIMS[this.model] ?? OPENAI_DEFAULT_DIM;
  }

  async embed(text: string): Promise<Float32Array> {
    const [vector] = await this.embedBatch([text]);
    if (!vector) throw new Error("[nemos] OpenAI embedding 响应缺少向量");
    return vector;
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    validateBatchInput(texts);
    const resp = await fetch("https://api.openai.com/v1/embeddings", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ model: this.model, input: texts }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(
        `[nemos] OpenAI embedding HTTP ${resp.status}: ${body.slice(0, 240)}`,
      );
    }
    const data = (await resp.json()) as {
      data?: Array<{ embedding?: number[]; index?: number }>;
    };
    if (!Array.isArray(data.data) || data.data.length !== texts.length) {
      throw new Error(`[nemos] OpenAI embedding 响应数量不完整: expected=${texts.length} actual=${data.data?.length ?? 0}`);
    }
    return data.data.map((item, position) => {
      if (item.index !== position) {
        throw new Error(`[nemos] OpenAI embedding 响应顺序错配: position=${position} index=${String(item.index)}`);
      }
      return validateVector(item.embedding, this.dim, `OpenAI data[${position}]`);
    });
  }
}

export class ZhipuEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;
  readonly dim: number;
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model?: string) {
    if (!apiKey) throw new Error("[nemos] Zhipu embedding 缺少 apiKey");
    this.apiKey = apiKey;
    this.model = model || ZHIPU_DEFAULT_MODEL;
    this.modelId = `zhipu-${this.model}-v1`;
    this.dim = ZHIPU_DEFAULT_DIM;
  }

  async embed(text: string): Promise<Float32Array> {
    const resp = await fetch(ZHIPU_EMBEDDING_ENDPOINT, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: JSON.stringify({ model: this.model, input: text }),
    });
    if (!resp.ok) {
      const body = await resp.text();
      throw new Error(
        `[nemos] Zhipu embedding HTTP ${resp.status}: ${body.slice(0, 240)}`,
      );
    }
    const data = (await resp.json()) as {
      data?: Array<{ embedding: number[] }>;
    };
    const vec = data.data?.[0]?.embedding;
    if (!vec) throw new Error("[nemos] Zhipu embedding 响应无 data[0].embedding");
    return Float32Array.from(vec);
  }
}

export class CustomEmbeddingProvider implements EmbeddingProvider {
  readonly modelId: string;
  readonly dim: number;
  private readonly fn: (text: string) => Promise<Float32Array>;
  private readonly batchFn?: (texts: string[]) => Promise<Float32Array[]>;

  constructor(
    fn: (text: string) => Promise<Float32Array>,
    modelId: string,
    dim: number,
    batchFn?: (texts: string[]) => Promise<Float32Array[]>,
  ) {
    this.fn = fn;
    this.modelId = modelId;
    this.dim = dim;
    this.batchFn = batchFn;
  }

  embed(text: string): Promise<Float32Array> {
    return this.fn(text);
  }

  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    const vectors = this.batchFn
      ? await this.batchFn(texts)
      : await Promise.all(texts.map((text) => this.fn(text)));
    if (vectors.length !== texts.length) {
      throw new Error(`[nemos] custom embedding 响应数量不完整: expected=${texts.length} actual=${vectors.length}`);
    }
    return vectors.map((vector, index) => validateVector(vector, this.dim, `custom data[${index}]`));
  }
}

export function makeEmbeddingProvider(
  config: EmbeddingConfig | undefined,
): EmbeddingProvider | null {
  if (!config || config.provider === "none") return null;
  switch (config.provider) {
    case "openai":
      return new OpenAIEmbeddingProvider(config.apiKey, config.model);
    case "zhipu":
      return new ZhipuEmbeddingProvider(config.apiKey, config.model);
    case "custom":
      return new CustomEmbeddingProvider(config.embed, config.modelId, config.dim, config.embedBatch);
    default: {
      const _exhaustive: never = config;
      void _exhaustive;
      throw new Error("[nemos] 未知 embedding provider");
    }
  }
}

function validateBatchInput(texts: string[]): void {
  if (texts.length === 0 || texts.length > OPENAI_MAX_BATCH_SIZE) {
    throw new Error(`[nemos] OpenAI embedding 批大小必须为 1..${OPENAI_MAX_BATCH_SIZE}`);
  }
  let totalBytes = 0;
  for (const [index, text] of texts.entries()) {
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes === 0 || bytes > OPENAI_MAX_INPUT_BYTES) {
      throw new Error(`[nemos] OpenAI embedding input[${index}] 必须为 1..${OPENAI_MAX_INPUT_BYTES} UTF-8 bytes`);
    }
    totalBytes += bytes;
  }
  if (totalBytes > OPENAI_MAX_BATCH_BYTES) {
    throw new Error(`[nemos] OpenAI embedding 批输入超过 ${OPENAI_MAX_BATCH_BYTES} UTF-8 bytes`);
  }
}

function validateVector(
  value: number[] | Float32Array | undefined,
  expectedDim: number,
  label: string,
): Float32Array {
  if (!value || value.length !== expectedDim) {
    throw new Error(`[nemos] ${label} 维度错配: expected=${expectedDim} actual=${value?.length ?? 0}`);
  }
  const vector = value instanceof Float32Array ? value : Float32Array.from(value);
  if (!vector.every(Number.isFinite)) throw new Error(`[nemos] ${label} 包含非有限数值`);
  return vector;
}

/**
 * Cosine 相似度（embedding search 用，纯 JS，避免引入 sqlite-vec 的强依赖）。
 * 注意：search.ts 在没有 sqlite-vec 时会调这个；有 sqlite-vec 时走 SQL 内置。
 */
export function cosineSim(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const av = a[i];
    const bv = b[i];
    if (av === undefined || bv === undefined) continue;
    dot += av * bv;
    normA += av * av;
    normB += bv * bv;
  }
  if (normA === 0 || normB === 0) return 0;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}
