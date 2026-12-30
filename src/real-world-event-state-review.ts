import type { EventOccurrenceState, LLMProvider } from "./types.js";

type KnownState = Exclude<EventOccurrenceState, "unknown">;
export interface ShadowStateReviewRequest {
  evidence: string;
  predicate: string;
  /** UTF-16 offset in evidence, not in the complete source. */
  predicateOffset: number;
}

export type ShadowStateReviewer = (request: ShadowStateReviewRequest, signal: AbortSignal) => Promise<unknown>;
export interface ShadowSourceState {
  state: EventOccurrenceState;
  cue?: string;
  blocked?: true;
}

const reviewPrompt = `Read the exact action at predicateOffset. Judge its stated occurrence only, not plausibility.
Return JSON only: {"state":"completed|planned|cancelled|negated|unknown","cue":"exact evidence substring"}.
Do not infer a fact from a conditional, question, speculation or reported possibility.`;

/** Optional adapter. This is a separate request, never part of the extraction prompt. */
export function makeShadowStateReviewer(provider: LLMProvider): ShadowStateReviewer {
  return async (request, signal) => JSON.parse(await provider.chat(reviewPrompt, JSON.stringify(request), { signal })) as unknown;
}

export function readShadowSourceState(request: ShadowStateReviewRequest): ShadowSourceState {
  const { evidence, predicate, predicateOffset } = request;
  const before = evidence.slice(Math.max(0, predicateOffset - 72), predicateOffset);
  const after = evidence.slice(predicateOffset + predicate.length, predicateOffset + predicate.length + 48);
  const local = before + predicate + after;
  const action = before + predicate;
  const reported = /\b(?:allegedly|reportedly)\b/iu.exec(action)
    ?? /\b(?:allegedly|reportedly)\b/iu.exec(after);
  const reportedModifier = reported && reported.input === after
    && /^\s+(?:(?:the|a|an|this|that)\s+)?[\p{L}][\p{L}\s-]*\s$/u.test(after.slice(0, reported.index))
    && /^\s+[a-z]+ed\b/iu.test(after.slice(reported.index + reported[0].length));
  const blocked = /\b(?:if|unless|whether|maybe|perhaps)\b|[?\uff1f]\s*$|\u5982\u679c|\u5047\u5982|\u9664\u975e|\u662f\u5426|\u3082\u3057/iu.exec(local)
    ?? /\b(?:might|could|possibly)\b|\b(?:hope|want|wish)(?:s|ed)?\s+(?:to|a|an)\b|\u53ef\u80fd|\u636e\u8bf4|\u304b\u3082\u3057\u308c/iu.exec(local)
    ?? /^\s*(?:\u8349\u6848|\u5f85\u529e|\u5907\u9009(?:\u4e8b\u9879)?|draft|to-do)\s*[:\uff1a]/iu.exec(evidence)
    ?? (reportedModifier ? null : reported);
  const speculativeModal = /\b(?:may|can|should|would)\s*$/iu.exec(before);
  if (blocked || speculativeModal) return { state: "unknown", cue: (blocked ?? speculativeModal)?.[0], blocked: true };

  const near = /\b(?:nearly|almost)\s*$/iu.exec(before) ?? /^(?:nearly|almost)\b/iu.exec(predicate)
    ?? /(?:\u5dee\u70b9(?:\u513f)?|\u51e0\u4e4e)\s*$/u.exec(before) ?? /^(?:\u5dee\u70b9(?:\u513f)?|\u51e0\u4e4e)/u.exec(predicate);
  const nestedNear = /\b(?:nearly|almost)\s+(?:(?:did|had)\s+not|didn['\u2019]t|hadn['\u2019]t|never|not)\b|\bnot\s+(?:nearly|almost)\b|(?:\u5dee\u70b9(?:\u513f)?|\u51e0\u4e4e)\s*(?:\u6ca1|\u672a|\u4e0d)/iu.exec(action);
  if (nestedNear) return { state: "unknown", cue: nestedNear[0], blocked: true };
  const negative = /\b(?:(?:did|do|does|has|have|had|was|were|will)\s+not|didn['\u2019]t|hasn['\u2019]t|hadn['\u2019]t|never|not)(?:\s+yet)?\s*$/iu.exec(before)
    ?? /^(?:(?:did|do|does|has|have|had|was|were|will)\s+not(?:\s+yet)?|never)\b/iu.exec(predicate)
    ?? /\bfailed\s+to\s*$/iu.exec(before) ?? /^failed\s+to\b/iu.exec(predicate)
    ?? /(?:\u6ca1\u6709|\u5e76\u672a|\u4ece\u672a|\u6ca1|\u672a|\u4e0d\u66fe)[^,\uff0c]{0,8}$/u.exec(before)
    ?? /^(?:\u6ca1\u6709|\u5e76\u672a|\u4ece\u672a|\u672a\u80fd|\u5c1a\u672a|\u4e0d\u66fe)/u.exec(predicate)
    ?? /^(?:\u306a\u304b\u3063\u305f|\u307e\u305b\u3093|\u305a)/u.exec(after)
    ?? /(?:\u306a\u304b\u3063\u305f|\u307e\u305b\u3093)$/u.exec(predicate)
    ?? near;
  if (negative) return { state: "negated", cue: negative[0].trim() };
  const cancelled = /^(?:cancel(?:led|ed)\b|called off\b|(?:\u53d6\u6d88|\u64a4\u9500|\u4f5c\u5e9f|\u4e2d\u6b62)(?:\u4e86)?$)/iu.exec(predicate)
    ?? /\b(?:cancel(?:led|ed)|called off)\s*$/iu.exec(before)
    ?? /(?:\u53d6\u6d88|\u64a4\u9500)[^,\uff0c]{0,8}$/u.exec(before);
  if (cancelled) return { state: "cancelled", cue: cancelled[0].trim() };
  const off = /^called$/iu.test(predicate) && /^\s+off\b/iu.exec(after);
  if (off) return { state: "cancelled", cue: predicate + off[0] };
  const planned = /\b(?:will|going to|plan(?:ned|s)? to|intend(?:ed|s)? to|scheduled to|aim(?:ed|s)? to)\s*$/iu.exec(before)
    ?? /^(?:will|going to|plan(?:ned|s)? to|intend(?:ed|s)? to|scheduled to|aim(?:ed|s)? to)\b/iu.exec(predicate)
    ?? /(?:\u8ba1\u5212|\u6253\u7b97|\u51c6\u5907|\u5c06\u8981|\u9884\u8ba1)[^,\uff0c]{0,8}$/u.exec(before)
    ?? /^(?:\u8ba1\u5212|\u6253\u7b97|\u51c6\u5907|\u5c06\u8981|\u9884\u8ba1|\u539f\u5b9a)/u.exec(predicate)
    ?? /^(?:\u4e88\u5b9a|\u3064\u3082\u308a)/u.exec(after);
  if (planned) return { state: "planned", cue: planned[0].trim() };
  const chinese = /\p{Script=Han}/u.test(predicate);
  const aspect = chinese && (
    /(?:\u5df2\u7ecf|\u5df2|\u65e9\u5df2)\s*$/u.test(before) || /^(?:\u5df2\u7ecf|\u5df2|\u65e9\u5df2)/u.test(predicate)
    || /^(?:[\u597d\u5b8c\u5e72\u4e0a\u5230\u6e05\u6389\u5bf9\u4f4f]?(?:\u4e86|\u904e|\u8fc7))/u.test(after)
    || /(?:\u4e86|\u904e|\u8fc7|\u6bd5)$/u.test(predicate)
    || /^(?:\u5b8c\u6210|\u7ed3\u675f|\u7d50\u675f)/u.test(predicate)
    || (/^(?:\u65b0\u589e|\u66f4\u65b0|\u4fee\u8ba2|\u66ff\u6362|\u6539\u4e3a|\u8c03\u6574|\u6539\u671f)/u.test(predicate)
      && /^\s*[\p{Script=Han}]{0,6}(?:\u8bb0\u5f55|\u7eaa\u8981|\u65e5\u5fd7|\u56de\u6267)\s*[:\uff1a]/u.test(evidence))
    || (/^(?:\u6539|\u8c03|\u5ef6)(?:\u5230|\u81f3|\u671f\u81f3)$/u.test(predicate)
      && /^\s*(?:20\d{2}(?:[-\u5e74])|\u660e\u5929|\u4eca\u5929)/u.test(after))
  );
  if (/^[a-z]+ed\b/iu.test(predicate)
    || /^(?:went|flew|met|made|sent|bought|paid|built|did|took|held|won|lost|left|wrote|read|ran|drove|gave|saw|had|stood|sat|spoke|drew|drank|ate|slept|rose|fell|began|broke|chose|found|forgot|grew|heard|kept|knew|led|rode|shook|sold|swam|taught|thought|threw|wore)\b/iu.test(predicate)
    || aspect || /^(?:\u3057\u305f|\u305f)/u.test(after)
    || /(?:\u3057\u305f|\u3063\u305f|\u3044\u305f|\u308c\u305f)$/u.test(predicate)
  ) {
    return { state: "completed", cue: predicate };
  }
  return { state: "unknown" };
}

export async function adjudicateShadowState(
  reviewer: ShadowStateReviewer,
  request: ShadowStateReviewRequest,
  original: ShadowSourceState,
  timeoutMs?: number,
): Promise<{ state?: KnownState; code: string }> {
  if (original.state === "unknown" || original.blocked || !original.cue) return { code: "state_review_no_grounded_state" };
  if (request.evidence.length > 900) return { code: "state_review_evidence_limit" };
  const controller = new AbortController();
  const limit = Math.max(25, Math.min(2_000, Number.isFinite(timeoutMs) ? timeoutMs! : 600));
  const timeout = Symbol("timeout");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      Promise.resolve().then(() => reviewer(request, controller.signal)),
      new Promise<typeof timeout>((resolve) => {
        timer = setTimeout(() => { resolve(timeout); controller.abort(); }, limit);
      }),
    ]);
    if (result === timeout) return { code: "state_review_timeout" };
    if (result === null || typeof result !== "object") return { code: "state_review_invalid" };
    const value = result as Record<string, unknown>;
    if (value.state !== original.state) return { code: "state_review_disagrees_with_source" };
    if (value.cue !== original.cue || !request.evidence.includes(original.cue)) return { code: "state_review_ungrounded" };
    return { state: original.state, code: "state_review_confirms_source" };
  } catch {
    return { code: "state_review_failure" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
