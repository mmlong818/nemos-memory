import { canonicalJson } from "./claims.js";
import { GROUNDING_ALIAS_KEYS } from "./real-world-event-grounding.js";
import type { SemanticEventCandidate, SemanticEventExtractionDiagnostic } from "./types.js";

type Span = SemanticEventCandidate["fragment"];

export interface ExtractionEntry {
  candidate?: SemanticEventCandidate;
  diagnostic?: SemanticEventExtractionDiagnostic;
  legacy?: true;
  nominalFallback?: true;
  revalidate?: (span: Span) => ExtractionEntry;
  observationFragment?: Span;
}

export function locateQuote(content: string, evidence: string, localSpan?: Span): {
  span: Span | null;
  code: "evidence_not_exact" | "evidence_not_unique" | null;
} {
  if (!evidence) return { span: null, code: "evidence_not_exact" };
  if (localSpan && Number.isInteger(localSpan.start) && localSpan.start >= 0
    && localSpan.end === localSpan.start + evidence.length && localSpan.end <= content.length
    && content.slice(localSpan.start, localSpan.end) === evidence) {
    return { span: localSpan, code: null };
  }
  const start = content.indexOf(evidence);
  if (start < 0) return { span: null, code: "evidence_not_exact" };
  if (content.indexOf(evidence, start + 1) >= 0) return { span: null, code: "evidence_not_unique" };
  return { span: { start, end: start + evidence.length }, code: null };
}

export function quoteCore(evidence: string): string {
  return evidence.replace(/[.!。！]+$/u, "").trimEnd();
}

export function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function sourceQuote(evidence: string, value: string, predicate = false, offset = 0): RegExpExecArray | null {
  const quote = value.trim();
  if (!quote) return null;
  const escape = (part: string): string => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const surface = predicate ? quote.normalize("NFKC") : quote;
  const pattern = surface.split(/[^\S\r\n]+/).map((part) => predicate
    ? Array.from(part, (char) => /^[a-z0-9]$/i.test(char)
      ? `[${char}${String.fromCharCode(char.charCodeAt(0) + 0xfee0)}]` : escape(char)).join("")
    : escape(part)).join("[^\\S\\r\\n]+");
  const wordStart = /^[a-z0-9]/i.test(surface) ? "(?<![\\p{Script=Latin}\\p{N}_])" : "";
  const wordEnd = /[a-z0-9]$/i.test(surface) ? "(?![\\p{Script=Latin}\\p{N}_])" : "";
  const matcher = new RegExp(`${wordStart}${pattern}${wordEnd}`, predicate ? "giu" : "gu");
  matcher.lastIndex = offset;
  return matcher.exec(evidence);
}

function actionSite(candidate: SemanticEventCandidate): { at: number; unique: boolean; surface: string } {
  const surface = candidate.aliases[GROUNDING_ALIAS_KEYS.predicateSurface]?.[0] ?? "";
  const match = sourceQuote(candidate.evidence, surface, true);
  const at = match?.index ?? -1;
  return { at, unique: match !== null && !sourceQuote(candidate.evidence, surface, true, at + match[0].length), surface };
}

function actorKey(candidate: SemanticEventCandidate): string {
  const actor = candidate.participants.find(({ role }) => role === "actor");
  return actor ? canonicalJson([actor, actor.resolution === "resolved" ? null : candidate.subject]) : "";
}

function timeKey(candidate: SemanticEventCandidate): string {
  const { start, end, precision, timezone, resolution } = candidate.time;
  return start || end ? canonicalJson([start, end, precision, timezone, resolution]) : "";
}

type Ranked = ExtractionEntry & {
  candidate: SemanticEventCandidate;
  site: ReturnType<typeof actionSite>;
  actor: string;
  time: string;
  objects: string;
  semantics: string;
  rank: string;
};

function ranked(entry: ExtractionEntry & { candidate: SemanticEventCandidate }, historical = false): Ranked {
  const { candidate } = entry;
  const site = actionSite(candidate);
  const actor = actorKey(candidate);
  const time = timeKey(candidate);
  const objects = candidate.objects.length ? canonicalJson(candidate.objects) : "";
  const semantics = canonicalJson([candidate.occurrenceState, candidate.quantity, actor, time, objects]);
  const explicit = candidate.aliases[GROUNDING_ALIAS_KEYS.subjectResolution]?.[0] === "explicit";
  const rank = canonicalJson([
    entry.legacy ? 1 : 0, explicit ? 0 : 1, candidate.extractionChannel === "local" ? 0 : 1,
    candidate.fragment.end, candidate,
    ...(historical ? [] : [entry.diagnostic?.codes.includes("time_unresolved") ? 0 : 1, entry.diagnostic?.codes ?? []]),
  ]);
  return { ...entry, site, actor, time, objects, semantics, rank };
}

function extendsCandidate(stronger: Ranked, weaker: Ranked): boolean {
  return stronger.site.unique
    && weaker.site.unique
    && stronger.candidate.occurrenceState === weaker.candidate.occurrenceState
    && stronger.candidate.quantity === weaker.candidate.quantity
    && (!weaker.actor || stronger.actor === weaker.actor)
    && (!weaker.time || stronger.time === weaker.time)
    && (!weaker.objects || stronger.objects === weaker.objects)
    && stronger.semantics !== weaker.semantics;
}

function locallyCovered(item: Ranked, legacy: Ranked): boolean {
  const a = item.candidate;
  const b = legacy.candidate;
  if (a.extractionChannel !== "local" || item.legacy
    || a.fragment.start !== b.fragment.start || quoteCore(a.evidence) !== quoteCore(b.evidence)
    || a.quantity !== b.quantity
    || (item.actor && item.actor !== legacy.actor)) return false;
  const sameState = a.occurrenceState === b.occurrenceState;
  if (sameState && a.predicate === b.predicate && item.site.unique && legacy.site.unique && item.site.at === legacy.site.at) return true;
  // A legacy category may be triggered by a noun inside the validated action's object.
  const planningVerb = b.occurrenceState === "planned" && a.occurrenceState === "completed"
    && /^(?:planned|scheduled|booked|计划|准备|预约)$/iu.test(item.site.surface);
  return legacy.nominalFallback === true && legacy.site.unique && item.site.unique
    && (sameState || planningVerb)
    && a.objects.some((object) => {
      const match = sourceQuote(a.evidence, object, false, item.site.at + item.site.surface.length);
      return match !== null && legacy.site.at >= match.index
        && legacy.site.at + legacy.site.surface.length <= match.index + match[0].length;
    });
}

type Verdict = { accepted: boolean; code: string; fragment?: Span; trace?: string[] };

function coversWithBoundaryOnly(full: Ranked | undefined, item: Ranked): boolean {
  if (!full) return false;
  const at = item.candidate.fragment.start - full.candidate.fragment.start;
  const end = at + item.candidate.evidence.length;
  return at >= 0 && full.candidate.evidence.slice(at, end) === item.candidate.evidence
    && /^[\s.!。！]*$/u.test(full.candidate.evidence.slice(0, at) + full.candidate.evidence.slice(end));
}

function absoluteAction(item: Ranked): number {
  return item.site.at < 0 ? -1 : item.candidate.fragment.start + item.site.at;
}

function overlapKey(item: Ranked): string {
  const c = item.candidate;
  return canonicalJson([absoluteAction(item), c.eventType, c.predicate, c.occurrenceState, c.quantity, item.actor, item.objects]);
}

function foldOverlappingQuotes(selected: Ranked[], verdicts: Map<SemanticEventExtractionDiagnostic, Verdict>): Ranked[] {
  const groups = new Map<string, Ranked[]>();
  const retained: Ranked[] = [];
  for (const item of selected) {
    // A quote with more than one possible verb site cannot establish an absolute action.
    if (!item.site.unique) {
      retained.push(item);
      continue;
    }
    const key = overlapKey(item);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  for (const [key, group] of groups) {
    if (group.length < 2) {
      retained.push(...group);
      continue;
    }
    // All spans overlap at the same source token. Re-ground the contiguous source slice,
    // not a concatenation of snippets or a union of independent semantic fields.
    const span = {
      start: Math.min(...group.map(({ candidate }) => candidate.fragment.start)),
      end: Math.max(...group.map(({ candidate }) => candidate.fragment.end)),
    };
    const covers = (item: Ranked): boolean =>
      item.candidate.fragment.start === span.start && item.candidate.fragment.end === span.end;
    const full = group.find(covers);
    const knownTimes = new Set(group.map(({ time }) => time).filter(Boolean));
    if (knownTimes.size > 1) {
      retained.push(...group);
      continue;
    }
    const legacy = group.find((item) => item.legacy);
    if (legacy) {
      if (full && coversWithBoundaryOnly(full, legacy) && group.every((item) => !item.time || item.time === legacy.time)) {
        retained.push(covers(legacy) ? legacy : ranked({
          ...legacy, observationFragment: legacy.candidate.fragment,
          candidate: { ...legacy.candidate, evidence: full.candidate.evidence, fragment: span },
        }));
        for (const item of group) {
          if (item !== legacy && item.diagnostic) {
            verdicts.set(item.diagnostic, { accepted: false, code: "duplicate_local_candidate" });
          }
        }
      } else {
        // Do not change legacy projection IDs or discard evidence outside the retained legacy span.
        retained.push(...group);
      }
      continue;
    }
    const hasModelQuote = group.some(({ candidate }) => candidate.extractionChannel === "llm");
    const localBoundaryOnly = (item: Ranked): boolean =>
      item.candidate.extractionChannel === "local" && coversWithBoundaryOnly(full, item);
    const ordered = group.sort((a, b) => Number(localBoundaryOnly(b)) - Number(localBoundaryOnly(a))
      || Number(covers(b)) - Number(covers(a)) || compareText(a.rank, b.rank));
    let merged: Ranked | undefined;
    for (const item of ordered) {
      if (!covers(item) && hasModelQuote && item.candidate.extractionChannel === "local" && !localBoundaryOnly(item)) continue;
      const checked = item.revalidate?.(span);
      if (!checked?.candidate) continue;
      const result = ranked({ ...checked, candidate: checked.candidate });
      if (!covers(result) || !result.site.unique || overlapKey(result) !== key
        || (knownTimes.size ? !knownTimes.has(result.time) : !!result.time)) continue;
      if (!covers(item) && localBoundaryOnly(item)) result.observationFragment = item.candidate.fragment;
      merged = result;
      for (const member of group) {
        if (!member.diagnostic) continue;
        verdicts.set(member.diagnostic, member === item
          ? { accepted: true, code: result.diagnostic?.codes[0] ?? "accepted", fragment: span, trace: result.diagnostic?.codes.slice(1) }
          : {
            accepted: false,
            code: result.candidate.extractionChannel === "local" ? "duplicate_local_candidate" : "duplicate_overlapping_candidate",
          });
      }
      break;
    }
    if (merged) retained.push(merged);
    else retained.push(...group);
  }
  return retained;
}

export function stabilizeCandidates(entries: ExtractionEntry[], historical = false, preserveTrace = false): {
  selected: Array<Ranked>;
  diagnostics: SemanticEventExtractionDiagnostic[];
} {
  const groups = new Map<string, Ranked[]>();
  const rankedEntries = entries.flatMap((entry) => entry.candidate ? [ranked({ ...entry, candidate: entry.candidate }, historical)] : []);
  const legacyByStart = new Map(rankedEntries.filter((item) => item.legacy).map((item) => [item.candidate.fragment.start, item]));
  const verdicts = new Map<SemanticEventExtractionDiagnostic, Verdict>();
  for (const item of rankedEntries) {
    const { candidate, site } = item;
    const legacy = legacyByStart.get(candidate.fragment.start);
    if (legacy && locallyCovered(item, legacy)) {
      if (item.diagnostic) verdicts.set(item.diagnostic, { accepted: false, code: "duplicate_local_candidate" });
      continue;
    }
    const key = canonicalJson([
      candidate.fragment.start, historical ? candidate.fragment.start + quoteCore(candidate.evidence).length : candidate.fragment.end,
      candidate.eventType, candidate.predicate, site.at, site.unique ? null : site.surface,
    ]);
    const group = groups.get(key);
    if (group) group.push(item);
    else groups.set(key, [item]);
  }
  const selected: Ranked[] = [];
  for (const group of groups.values()) {
    const distinct = new Map<string, Ranked>();
    for (const item of group.sort((a, b) => compareText(a.rank, b.rank))) {
      if (!distinct.has(item.semantics)) distinct.set(item.semantics, item);
    }
    // Only remove information-poor variants; never construct a candidate by mixing fields.
    const representatives = [...distinct.values()];
    const maximal = representatives.filter((item) => !representatives.some((other) => extendsCandidate(other, item)));
    const survivors = new Set(maximal);
    selected.push(...maximal);
    for (const item of group) {
      if (!item.diagnostic) continue;
      const kept = survivors.has(item);
      const representative = distinct.get(item.semantics)!;
      verdicts.set(item.diagnostic, {
        accepted: kept,
        code: kept ? (maximal.length > 1 ? "candidate_ambiguity" : item.diagnostic.codes[0] ?? "accepted")
          : item !== representative
            ? (representative.candidate.extractionChannel === "local" ? "duplicate_local_candidate" : "duplicate_llm_candidate")
            : "superseded_candidate",
      });
    }
  }
  const stabilized = historical ? selected : foldOverlappingQuotes(selected, verdicts);
  stabilized.sort((left, right) => left.candidate.fragment.start - right.candidate.fragment.start
    || (historical ? left.site.at - right.site.at : absoluteAction(left) - absoluteAction(right))
    || left.candidate.fragment.end - right.candidate.fragment.end
    || compareText(left.semantics, right.semantics)
    || compareText(left.rank, right.rank));
  return {
    selected: stabilized,
    diagnostics: entries.flatMap(({ diagnostic }) => {
      if (!diagnostic) return [];
      const verdict = verdicts.get(diagnostic);
      return [verdict ? {
        ...diagnostic, accepted: verdict.accepted,
        codes: [verdict.code, ...(preserveTrace ? verdict.trace ?? diagnostic.codes.slice(1) : [])],
        fragment: verdict.fragment ?? diagnostic.fragment,
      } : diagnostic];
    }),
  };
}
