export interface StatementEvidenceSpan {
  /** Half-open UTF-16 offsets into the unmodified original source. */
  start: number;
  end: number;
}

export interface StatementReviewEvidence {
  current: StatementEvidenceSpan;
  target: StatementEvidenceSpan;
}

export type StatementEvidenceReason = "exact" | "completed_clause" | "completed_sentence" | "completed_context"
  | "quote_missing" | "quote_not_found" | "quote_ambiguous" | "passage_ambiguous" | "passage_out_of_bounds" | "scope_marker_omitted";

export interface StatementEvidenceTrace {
  original?: StatementEvidenceSpan;
  actual?: StatementEvidenceSpan;
  completed: boolean;
  reason: StatementEvidenceReason;
}

export interface StatementEvidencePairTrace {
  current: StatementEvidenceTrace;
  target: StatementEvidenceTrace;
}

export type StatementEvidenceResolution =
  | { status: "grounded"; span: StatementEvidenceSpan; trace: StatementEvidenceTrace }
  | { status: "needs_evidence" | "needs_context" | "ambiguous"; trace: StatementEvidenceTrace };

const MAX_PASSAGE = 2_000;
const segmenter = new Intl.Segmenter("und", { granularity: "sentence" });
const END_PUNCTUATION = /[.!?\u3002\uff01\uff1f;\uff1b]+$/u;
const DEPENDENT_START = /^(?:(?:it|this|that|these|those|they|he|she|however|otherwise|therefore|instead|unless|except|only)\b|\u8fd9|\u90a3|\u4f46|\u9664\u975e|\u4ec5\u9650)/iu;
const CLAUSE_CONTINUATION = /^(?:and|or|but|for|at|under|after|before|during|when|while|until|since|with|without|subject to)\b/iu;
const TRAILING_SCOPE = /^(?:(?:if|unless|except|but only|this (?:only |also )?applies|(?:this|that|it) (?:was|is) (?:a quote|an example|a question|hypothetical|not true))\b|\u9664\u975e|\u4ec5\u9650|\u5982\u679c|\u4f46\u53ea)/iu;
const LEADING_SCOPE = /\b(?:the following (?:is|was) (?:a quote|an example|hypothetical)|for (?:illustration|discussion) only|(?:wrote|reported|said|quoted|asked) the following)\b/iu;
const SCOPE_MARKER = /\b(?:not|never|no|without|cannot|\w+n['\u2019]t|if|unless|except|provided that|only|whether|allegedly|reportedly|hypothetical|(?:said|says|reported|claimed|wrote|asked|denied|quoted|told|stated)\b|according to|a quote|an example|a question)\b|["\u201c\u201d\u300c\u300d\u300e\u300f]|\u4e0d|\u672a|\u65e0|\u5e76\u975e|\u6ca1\u6709|\u5982\u679c|\u9664\u975e|\u53ea\u6709|\u4ec5\u9650|\u636e\u8bf4|\u58f0\u79f0/u;

function exact(text: string, quote: unknown): { span: StatementEvidenceSpan } | { reason: "quote_missing" | "quote_not_found" | "quote_ambiguous" } {
  if (typeof quote !== "string" || !/[\p{L}\p{N}]/u.test(quote)) return { reason: "quote_missing" };
  const start = text.indexOf(quote);
  if (start < 0) return { reason: "quote_not_found" };
  if (text.indexOf(quote, start + 1) >= 0) return { reason: "quote_ambiguous" };
  const span = { start, end: start + quote.length };
  return validSpan(text, span) ? { span } : { reason: "quote_not_found" };
}

export function locateStatementQuote(text: string, quote: unknown): StatementEvidenceSpan | null {
  const located = exact(text, quote);
  return "span" in located ? located.span : null;
}

function slice(text: string, span: StatementEvidenceSpan): string {
  return text.slice(span.start, span.end);
}

function trimSpan(text: string, start: number, end: number): StatementEvidenceSpan {
  const raw = text.slice(start, end);
  const leading = raw.length - raw.trimStart().length;
  return { start: start + leading, end: start + raw.trimEnd().length };
}

function same(a: StatementEvidenceSpan, b: StatementEvidenceSpan): boolean {
  return a.start === b.start && a.end === b.end;
}

function within(outer: StatementEvidenceSpan, inner: StatementEvidenceSpan): boolean {
  return outer.start <= inner.start && inner.end <= outer.end;
}

function clauses(text: string, sentence: StatementEvidenceSpan): StatementEvidenceSpan[] {
  const raw = slice(text, sentence);
  // Semicolons can separate clauses, but not while a quote or a qualifier scopes the sentence.
  if (SCOPE_MARKER.test(raw.toLowerCase())) return [];
  const parts: StatementEvidenceSpan[] = [];
  let start = sentence.start;
  for (const separator of raw.matchAll(/[;\uff1b]/gu)) {
    const end = sentence.start + separator.index + 1;
    parts.push(trimSpan(text, start, end));
    start = end;
  }
  if (!parts.length) return [];
  parts.push(trimSpan(text, start, sentence.end));
  return parts.every((part) => {
    const clause = slice(text, part);
    return /[\p{L}\p{N}]/u.test(clause) && !DEPENDENT_START.test(clause) && !CLAUSE_CONTINUATION.test(clause);
  }) ? parts : [];
}

export function resolveStatementEvidence(text: string, quote: unknown): StatementEvidenceResolution {
  const located = exact(text, quote);
  if ("reason" in located) return {
    status: located.reason === "quote_ambiguous" ? "ambiguous" : "needs_evidence", trace: { completed: false, reason: located.reason },
  };
  const original = located.span;
  const core = trimSpan(text, original.start, original.end);
  const sentences = [...segmenter.segment(text)].map(({ index, segment }) => trimSpan(text, index, index + segment.length))
    .filter((span) => span.start < span.end);
  const first = sentences.findIndex((span) => span.end > core.start);
  const last = sentences.findIndex((span) => span.end >= core.end);
  if (first < 0 || last < first) return { status: "needs_evidence", trace: { original, completed: false, reason: "passage_out_of_bounds" } };

  const sentence = { start: sentences[first].start, end: sentences[last].end };
  let actual = first === last ? clauses(text, sentence).find((span) => within(span, core)) ?? sentence : sentence;
  let reason: StatementEvidenceReason = same(actual, sentence) ? "completed_sentence" : "completed_clause";
  // Recover one immediately adjacent antecedent or explicit caveat, without including the whole message.
  const prior = sentences[first - 1];
  const previous = prior && (DEPENDENT_START.test(slice(text, actual)) || LEADING_SCOPE.test(slice(text, prior))) ? prior : undefined;
  const next = sentences[last + 1];
  const following = next && TRAILING_SCOPE.test(slice(text, next)) ? next : undefined;
  if (previous || following) {
    actual = { start: previous?.start ?? actual.start, end: following?.end ?? actual.end };
    reason = "completed_context";
  }
  const omittedStart = text.slice(actual.start, core.start);
  const omittedEnd = text.slice(core.end, actual.end);
  // Preserve an already sufficient literal span that leaves out only boundary whitespace or punctuation.
  if (!omittedStart.trim() && !omittedEnd.trim().replace(END_PUNCTUATION, "").trim()) {
    actual = original;
    reason = "exact";
  }
  const completed = !same(original, actual);
  if (actual.end - actual.start > MAX_PASSAGE) {
    return { status: "needs_evidence", trace: { original, actual, completed, reason: "passage_out_of_bounds" } };
  }
  if (completed && SCOPE_MARKER.test(`${omittedStart}\n${omittedEnd}`.toLowerCase())) {
    return { status: "needs_context", trace: { original, actual, completed, reason: "scope_marker_omitted" } };
  }
  const found = locateStatementQuote(text, slice(text, actual));
  if (!found || !same(found, actual)) {
    return { status: "ambiguous", trace: { original, actual, completed, reason: "passage_ambiguous" } };
  }
  return { status: "grounded", span: actual, trace: { original, actual, completed, reason } };
}

function validSpan(text: string, span: StatementEvidenceSpan): boolean {
  const cutsSurrogate = (offset: number) => text.charCodeAt(offset - 1) >= 0xd800 && text.charCodeAt(offset - 1) <= 0xdbff
    && text.charCodeAt(offset) >= 0xdc00 && text.charCodeAt(offset) <= 0xdfff;
  return Number.isSafeInteger(span.start) && Number.isSafeInteger(span.end) && span.start >= 0
    && span.end > span.start && span.end <= text.length && !cutsSurrogate(span.start) && !cutsSurrogate(span.end);
}

/** Revalidate the effective range, optionally proving it was derived from the original quoted range. */
export function validateStatementEvidence(text: string, actual: StatementEvidenceSpan, original?: StatementEvidenceSpan): boolean {
  if (!actual || !validSpan(text, actual) || (original && !validSpan(text, original))) return false;
  const origin = original ?? actual;
  const evidence = resolveStatementEvidence(text, slice(text, origin));
  return evidence.status === "grounded" && same(evidence.span, actual) && !!evidence.trace.original && same(evidence.trace.original, origin);
}
