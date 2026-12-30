export interface EvidenceSpan {
  start: number;
  end: number;
}

const MAX_SCAN_CHARS = 24_000;
const WINDOWS = 5;
const MAX_SPANS = 256;
const PREFIX_SPANS = 6;
export const MAX_EVIDENCE_FRAGMENT = 480;

export function evidenceCanonical(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "word" });

export function evidenceWords(text: string): Set<string> {
  const words = new Set<string>();
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike || !/\p{L}/u.test(part.segment)) continue;
    words.add(part.segment);
    // Some dictionaries keep elisions such as d'... as one word.
    if (/['’]/u.test(part.segment)) {
      for (const term of part.segment.split(/['’]/u)) if (/\p{L}{2}/u.test(term)) words.add(term);
    }
  }
  for (const match of text.matchAll(/\p{Script=Han}{2,}/gu)) {
    const chars = [...match[0]];
    for (let i = 1; i < chars.length; i++) words.add(chars[i - 1]! + chars[i]!);
  }
  return words;
}

export function evidenceLiteral(text: string, literal: string): boolean {
  if (!literal) return false;
  const word = /[\p{L}\p{M}\p{N}_]/u;
  const continuous = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
  const left = word.test(literal[0] ?? "") && !continuous.test(literal[0]!);
  const right = word.test(literal.at(-1) ?? "") && !continuous.test(literal.at(-1)!);
  for (let at = text.indexOf(literal); at >= 0; at = text.indexOf(literal, at + literal.length)) {
    const before = [...text.slice(Math.max(0, at - 2), at)].at(-1) ?? "";
    const after = String.fromCodePoint(text.codePointAt(at + literal.length) ?? 0);
    if ((!left || !word.test(before) || continuous.test(before))
      && (!right || !word.test(after) || continuous.test(after))) return true;
  }
  return false;
}

interface ScanResult {
  regions: Array<{ spans: EvidenceSpan[]; selected: number[] }>;
  chars: number;
  windows: number;
  clippedSources: number;
  discovered: number;
  skipped: number;
  prefixSpans: number;
}

export function scanEvidence(text: string, priority: (body: string) => number): ScanResult {
  const result: ScanResult = { regions: [], chars: 0, windows: 0, clippedSources: 0, discovered: 0, skipped: 0, prefixSpans: 0 };
  if (!text.length) return result;
  const long = text.length > MAX_SCAN_CHARS;
  const width = long ? MAX_SCAN_CHARS / WINDOWS : text.length;
  const count = long ? WINDOWS : 1;
  const quota = Math.floor(MAX_SPANS / count);
  result.clippedSources = Number(long);
  for (let i = 0; i < count; i++) {
    const at = long ? Math.floor(i * ((text.length - width) / (count - 1))) : 0;
    const limit = at + width;
    const window = text.slice(at, limit);
    result.windows++;
    result.chars += window.length;
    const spans: EvidenceSpan[] = [];
    let start: number | undefined = at === 0 ? 0 : undefined;
    const add = (end: number) => {
      if (start === undefined || end - start > width) return;
      let first = start;
      while (first < end && /\s/u.test(text[first]!)) first++;
      while (end > first && /\s/u.test(text[end - 1]!)) end--;
      if (end > first) spans.push({ start: first, end });
    };
    for (const match of window.matchAll(/[\u3002\uff01\uff1f!?]+[”’」』"]*|\.(?:[”’」』"]*)(?=\s|$)|[;\uff1b]|\r?\n/gu)) {
      const end = at + match.index + match[0].length;
      // At a clipped right edge, a period may be the decimal/abbreviation separator.
      if (end === limit && limit < text.length && match[0].startsWith(".")
        && !/\s/u.test(text[limit]!)) break;
      add(/^\r?\n/u.test(match[0]) ? at + match.index : end);
      start = end;
    }
    if (limit === text.length) add(limit);
    result.discovered += spans.length;
    let selected: number[];
    if (spans.length <= quota) {
      selected = spans.map((_, index) => index);
    } else {
      const spread = Math.floor(quota / 4);
      const picks = new Set(Array.from({ length: spread }, (_, j) =>
        Math.floor(j * (spans.length - 1) / (spread - 1))));
      if (i === 0) for (let index = 0; index < Math.min(PREFIX_SPANS, spans.length); index++) picks.add(index);
      const ranked = spans.map((span, index) => ({
        index, score: span.end - span.start <= MAX_EVIDENCE_FRAGMENT
          ? priority(text.slice(span.start, span.end)) : -1,
      }));
      ranked.sort((a, b) => b.score - a.score || a.index - b.index);
      for (const { index } of ranked) {
        if (picks.size >= quota) break;
        picks.add(index);
      }
      selected = [...picks].sort((a, b) => a - b);
    }
    result.skipped += spans.length - selected.length;
    if (i === 0) result.prefixSpans = selected.filter((index) => index < PREFIX_SPANS).length;
    result.regions.push({ spans, selected });
  }
  return result;
}
