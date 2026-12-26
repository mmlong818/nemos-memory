import { canonicalJson } from "./claims.js";
import type { Memory } from "./types.js";

export type DerivedQualityReason =
  | "one_time_procedure"
  | "temporary_personal_state"
  | "assistant_not_user_fact"
  | "strong_equivalent_duplicate";

export interface DerivedQualityDecision {
  action: "reclassify" | "merge";
  memoryId: string;
  reason: DerivedQualityReason;
  fromLayer?: Memory["layer"];
  toLayer?: Memory["layer"];
  mergedIntoId?: string;
}

export interface DerivedQualityInput {
  archivalContent: string;
  derived: readonly Memory[];
  archivalId?: string;
}

export interface DerivedQualityResult {
  derived: Memory[];
  decisions: DerivedQualityDecision[];
}

const STABLE_PATTERN = /(?:\b(?:always|usually|typically|routine|habit|prefer|favorite|favourite|important\s+to\s+me|i\s+value)\b|总是|通常|一般会|习惯|偏好|最喜欢|对我很重要)/iu;
const REPEATED_PATTERN = /(?:\b(?:regularly|every\s+(?:day|week|month|time))\b|经常|定期|每(?:天|周|月|次))/iu;
const TEMPORARY_PATTERN = /(?:\b(?:today|tonight|tomorrow|yesterday|this\s+(?:week|month|weekend)|next\s+(?:week|month|weekend)|last\s+(?:week|month|weekend)|recently|these\s+days|for\s+(?:the\s+)?(?:past\s+)?(?:a|one|two|three|\d+)\s+(?:day|week|month)s?)\b|今天|今晚|明天|昨天|本(?:周|月|周末)|这(?:周|个月|几天|次)|下(?:周|月|周末)|上(?:周|月|周末)|最近|近期|暂时|刚刚|刚才)/iu;
const PLAN_PATTERN = /(?:\b(?:i(?:'m|\s+am)?\s+(?:planning|going)\s+to|i\s+plan\s+to|i\s+decided\s+to|i\s+will|user\s+(?:plans|intends|decided)|remember\s+to|reminder\s+to|leaning\s+toward|choosing\s+between)\b|我(?:计划|打算|决定|准备|将要|要去|会去)|用户(?:计划|打算|决定|准备)|记得要|提醒|倾向于(?:购买|选择)|二选一)/iu;
const COMPLETED_ONCE_PATTERN = /(?:\b(?:i\s+(?:finally\s+)?(?:cleaned|bought|ordered|sent|tried|used|wore|went|finished|completed)|user\s+(?:cleaned|bought|ordered|sent|tried|used|wore|finished|completed)|got\s+around\s+to)\b|我(?:终于)?(?:清洗|清理|买|购买|下单|送|试穿|使用|穿了|去了|完成)了|用户(?:清洗|清理|买了|购买了|送了|试穿了|使用了|完成了))/iu;
const REUSABLE_METHOD_PATTERN = /(?:\b(?:if|when|whenever|before\s+each|after\s+each|avoid|use|check\s+regularly|gradually|step\s+\d+)\b|如果|每当|每次|定期|避免|使用|逐步|步骤|后应|时应)/iu;
const ASSISTANT_METHOD_PATTERN = /(?:^\s*(?:use|avoid|check|clean|store|dry|apply|wear)\b|\b(?:how\s+to|steps?|procedure|you\s+should|you\s+must)\b|^\s*(?:使用|避免|检查|清洁|清洗|存放|晾干|涂抹|穿戴)|(?:应该|应当|需要).{0,24}(?:使用|避免|检查|清洁|清洗|存放|晾干|涂抹|穿戴))/iu;
const REUSABLE_CRITERION_PATTERN = /(?:\b(?:relevant|appropriate|suitable|applicable|align(?:ed|s|ing)?\s+with|based\s+on|according\s+to|depending\s+on|for\s+each|when|whenever|if)\b|相关|适用|合适|符合|对齐|根据|取决于|针对每|如果|每当)/iu;
const MAX_CLASSIFIABLE_CONTENT_CHARS = 2_000;

/** Deterministic, idempotent post-processing that can replay cached alpha.22 extraction output. */
export function applyDerivedQualityPolicy(input: DerivedQualityInput): DerivedQualityResult {
  const decisions: DerivedQualityDecision[] = [];
  const roleSegments = parseRoleSegments(input.archivalContent);
  const reclassified = input.derived.map((original) => {
    const memory = cloneMemory(original);
    const targetLayer = conservativeLayer(memory, roleSegments);
    if (targetLayer !== memory.layer) {
      const assistantSupported = clearAssistantSupport(memory, roleSegments);
      const reason = memory.layer === "procedural"
        ? "one_time_procedure"
        : assistantSupported
          ? "assistant_not_user_fact"
          : "temporary_personal_state";
      decisions.push({
        action: "reclassify",
        memoryId: memory.id,
        reason,
        fromLayer: memory.layer,
        toLayer: targetLayer,
      });
      memory.layer = targetLayer;
      if (assistantSupported) memory.type = "reference";
    }
    return memory;
  });

  const output: Memory[] = [];
  const exact = new Map<string, number>();
  for (const memory of reclassified) {
    const key = duplicateKey(memory, input.archivalId);
    const existingIndex = key === null ? undefined : exact.get(key);
    if (existingIndex === undefined) {
      if (key !== null) exact.set(key, output.length);
      output.push(memory);
      continue;
    }
    const existing = output[existingIndex]!;
    output[existingIndex] = mergeEvidence(existing, memory);
    decisions.push({
      action: "merge",
      memoryId: memory.id,
      mergedIntoId: existing.id,
      reason: "strong_equivalent_duplicate",
    });
  }
  return { derived: output, decisions };
}

function conservativeLayer(memory: Memory, roles: RoleSegments): Memory["layer"] {
  const text = memory.content;
  if (text.length > MAX_CLASSIFIABLE_CONTENT_CHARS || looksLikeTranscript(text)) return memory.layer;
  if (memory.layer === "procedural") {
    const stable = STABLE_PATTERN.test(text);
    const temporary = TEMPORARY_PATTERN.test(text);
    const assistantCriterion = clearAssistantSupport(memory, roles)
      && REUSABLE_CRITERION_PATTERN.test(text)
      && !temporary;
    const durable = stable || REPEATED_PATTERN.test(text)
      || REUSABLE_METHOD_PATTERN.test(text) || assistantCriterion;
    const oneTime = temporary || PLAN_PATTERN.test(text) || COMPLETED_ONCE_PATTERN.test(text);
    const explicitlyDurable = stable || (durable && !temporary);
    return oneTime && !explicitlyDurable ? "episodic" : memory.layer;
  }
  if (memory.layer !== "personal_semantic") return memory.layer;

  if (memory.predicate && memory.object_json !== undefined) return memory.layer;
  if (clearAssistantSupport(memory, roles)) {
    return ASSISTANT_METHOD_PATTERN.test(text) ? "procedural" : "semantic";
  }
  const temporary = TEMPORARY_PATTERN.test(text) || PLAN_PATTERN.test(text) || COMPLETED_ONCE_PATTERN.test(text);
  if (!temporary) return memory.layer;
  const explicitlyDurable = STABLE_PATTERN.test(text);
  return explicitlyDurable ? memory.layer : "episodic";
}

function looksLikeTranscript(content: string): boolean {
  const roleLines = content.match(/^\s*(?:User|Assistant|用户|助手)\s*[:：]/gimu);
  return (roleLines?.length ?? 0) >= 2;
}

interface RoleSegments {
  user: string[];
  assistant: string[];
}

function parseRoleSegments(content: string): RoleSegments {
  const result: RoleSegments = { user: [], assistant: [] };
  let current: keyof RoleSegments | null = null;
  for (const line of content.replace(/\r\n?/g, "\n").split("\n")) {
    const match = line.match(/^\s*(User|Assistant|用户|助手)\s*[:：]\s*(.*)$/iu);
    if (match) {
      current = /^(?:User|用户)$/iu.test(match[1]!) ? "user" : "assistant";
      if (match[2]!.trim()) result[current].push(match[2]!.trim());
    } else if (current && line.trim()) {
      result[current].push(line.trim());
    }
  }
  return result;
}

function clearAssistantSupport(memory: Memory, roles: RoleSegments): boolean {
  if (/^(?:assistant|助手)$/iu.test(memory.source.speaker_id ?? "")) return true;
  if (roles.assistant.length === 0) return false;
  const assistant = bestSupport(memory.content, roles.assistant);
  const user = bestSupport(memory.content, roles.user);
  return assistant.matched >= 3 && assistant.coverage >= 0.8 && user.coverage < 0.5;
}

function bestSupport(content: string, segments: string[]): { coverage: number; matched: number } {
  const wanted = new Set(qualityTokens(content));
  if (wanted.size === 0) return { coverage: 0, matched: 0 };
  let best = { coverage: 0, matched: 0 };
  for (const segment of segments) {
    const available = new Set(qualityTokens(segment));
    let matched = 0;
    for (const token of wanted) if (available.has(token)) matched += 1;
    const coverage = matched / wanted.size;
    if (coverage > best.coverage) best = { coverage, matched };
  }
  return best;
}

function qualityTokens(value: string): string[] {
  const normalized = value.normalize("NFKC").toLocaleLowerCase();
  const tokens = normalized.match(/[\p{L}\p{N}]+/gu) ?? [];
  const result: string[] = [];
  for (const token of tokens) {
    if (/^\p{Script=Han}+$/u.test(token)) {
      const chars = [...token];
      if (chars.length === 1) result.push(token);
      else for (let index = 0; index + 1 < chars.length; index += 1) result.push(chars[index]! + chars[index + 1]!);
    } else if (token.length >= 2) {
      result.push(token);
    }
  }
  return [...new Set(result)];
}

function duplicateKey(memory: Memory, expectedArchivalId: string | undefined): string | null {
  const eventId = memory.archival_ref ?? memory.source_event_ids?.[0];
  if (!eventId || (expectedArchivalId !== undefined && eventId !== expectedArchivalId)) return null;
  const content = memory.content.normalize("NFC").trim().replace(/\s+/gu, " ");
  if (!content) return null;
  const { id: _id, content: _content, source_event_ids: _sourceEventIds, ...metadata } = memory;
  return canonicalJson({ eventId, content, metadata });
}

function mergeEvidence(target: Memory, duplicate: Memory): Memory {
  return {
    ...target,
    source_event_ids: union(
      target.source_event_ids ?? (target.archival_ref ? [target.archival_ref] : []),
      duplicate.source_event_ids ?? (duplicate.archival_ref ? [duplicate.archival_ref] : []),
    ),
  };
}

function union<T>(left: readonly T[], right: readonly T[]): T[] | undefined {
  const values = [...new Set([...left, ...right])];
  return values.length > 0 ? values : undefined;
}

function cloneMemory(memory: Memory): Memory {
  return {
    ...memory,
    source: {
      ...memory.source,
      ...(memory.source.perspectives ? { perspectives: [...memory.source.perspectives] } : {}),
    },
    ...(memory.source_event_ids ? { source_event_ids: [...memory.source_event_ids] } : {}),
    ...(memory.consolidated_from ? { consolidated_from: [...memory.consolidated_from] } : {}),
    ...(memory.related ? { related: [...memory.related] } : {}),
    ...(memory.context_dimensions ? { context_dimensions: { ...memory.context_dimensions } } : {}),
  };
}
