import type { EventTime, Memory } from "./types.js";

type Precision = "instant" | "minute" | "day" | "month" | "year";
type Anchor = { text: string; source: "event_at" | "valid_at"; day: number; zone: Zone };
type Zone = { label: string; minutes: number } | null;
type Mention = { index: number; quote: string; time: EventTime | null };

export function unknownEventTime(): EventTime {
  return { start: null, end: null, precision: "unknown", timezone: null, resolution: "unknown", confidence: 0 };
}

function zoneOf(text?: string): Zone | undefined {
  if (!text) return null;
  if (/^(?:z|utc|gmt)$/i.test(text)) return { label: "UTC", minutes: 0 };
  const match = /^(?:utc|gmt)?([+-])(\d{2}):?(\d{2})$/i.exec(text);
  if (!match || +match[2]! > 14 || +match[3]! > 59 || (+match[2]! === 14 && +match[3]! > 0)
    || (match[1] === "-" && +match[2]! === 0 && +match[3]! === 0)) return undefined;
  const minutes = (match[1] === "-" ? -1 : 1) * (+match[2]! * 60 + +match[3]!);
  return { label: minutes ? `${match[1]}${match[2]}:${match[3]}` : "UTC", minutes };
}

function civilDay(year: number, month: number, day: number): number | undefined {
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCFullYear() !== year || dt.getUTCMonth() + 1 !== month || dt.getUTCDate() !== day) return;
  return dt.getTime();
}

const DAY = 86_400_000;
const numberWords = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const dayCount = `(?:\\d{1,3}|${numberWords.slice(1).join("|")})`;
const relativeDays = new RegExp(`\\b(?:(${dayCount})[ \\t]+days?[ \\t]+ago|in[ \\t]+(${dayCount})[ \\t]+days?)\\b|(?<!\\d)(\\d{1,3})[ \\t]*\\u5929[ \\t]*([\\u524d\\u540e\\u5f8c])`, "gi");
const unresolvedAdjunct = /\b(?:last|this|next)\s+(?:night|morning|afternoon|evening|week|weekend|month|year)\b|\b(?:last\s+|next\s+|this\s+|on\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b|\b(?:at\s+)(?:dawn|dusk|noon|midnight|sunrise|sunset|(?:[01]?\d|2[0-3]):[0-5]\d(?:\s+(?:UTC|GMT|[ap]\.m\.))?)(?![\d:])/giu;

function anchorOf(memory: Memory): Anchor | undefined {
  for (const source of ["event_at", "valid_at"] as const) {
    const text = memory[source];
    const m = text && /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.exec(text);
    if (!m) continue;
    const day = civilDay(+m[1]!, +m[2]!, +m[3]!);
    const zone = zoneOf(m[4]);
    if (day !== undefined && zone !== undefined) return { text, source, day, zone };
  }
  return undefined;
}

function interval(start: number, end: number, precision: Precision, quote: string, zone: Zone, anchor?: Anchor): EventTime {
  const format = (value: number) => new Date(value - (zone?.minutes ?? 0) * 60_000).toISOString().slice(0, 19) + (zone ? "Z" : "");
  return {
    start: format(start), end: format(end), precision, timezone: zone?.label ?? null,
    original_text: quote, resolution: anchor ? "contextual" : "explicit", confidence: anchor ? 0.65 : 1,
    ...(anchor ? { anchor_time: anchor.text, anchor_source: anchor.source } : {}),
  };
}

function calendar(year: number, month: number, day: number, precision: "day" | "month" | "year", quote: string): EventTime | null {
  const start = civilDay(year, month, day);
  if (start === undefined) return null;
  const end = new Date(start);
  if (precision === "day") end.setUTCDate(day + 1);
  else if (precision === "month") end.setUTCMonth(month);
  else end.setUTCFullYear(year + 1);
  return interval(start, end.getTime(), precision, quote, null);
}

function sameInterval(a: EventTime, b: EventTime): boolean {
  return a.start === b.start && a.end === b.end && a.timezone === b.timezone && a.precision === b.precision;
}

function timestampDate(mention: Mention): string | undefined {
  // Only successful clock parses have this ISO civil-date prefix.
  return mention.time?.precision === "instant" || mention.time?.precision === "minute"
    ? mention.quote.slice(0, 10) : undefined;
}

function uniqueQuoteAt(clause: string, quote: string, at: number): boolean {
  return clause.indexOf(quote) === at && clause.indexOf(quote, at + 1) < 0;
}

/** Resolve only time literals from the already grounded action clause. */
export function resolveEventTemporal(clause: string, memory: Memory, requested?: string): {
  time: EventTime;
  codes: string[];
  recognizedRequest: boolean;
} {
  const mentions: Mention[] = [];
  const add = (match: RegExpExecArray, time: EventTime | null) => mentions.push({ index: match.index, quote: match[0], time });
  const covered = (at: number) => mentions.some((item) => item.index <= at && at < item.index + item.quote.length);
  for (const m of clause.matchAll(/(?<![A-Za-z0-9_])(20\d{2})-(\d{2})-(\d{2})(?:T|[ \t]+)(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(?:[ \t]*([Zz]\b|(?:[Uu][Tt][Cc]|[Gg][Mm][Tt])(?:[+-]\d{1,4}(?::\d{0,2})?)?\b|[+-]\d{1,4}(?::\d{0,2})?|[A-Z]{2,5}\b|[A-Za-z_]+\/[A-Za-z_]+))?(?![\d:])/g)) {
    const day = civilDay(+m[1]!, +m[2]!, +m[3]!);
    const zone = zoneOf(m[8]);
    const hour = +m[4]!, minute = +m[5]!, second = +(m[6] ?? 0);
    const start = (day ?? 0) + (hour * 3600 + minute * 60 + second) * 1000;
    add(m, day === undefined || zone === undefined || hour > 23 || minute > 59 || second > 59 || m[7] !== undefined
      ? null : interval(start, start + (m[6] ? 1000 : 60_000), m[6] ? "instant" : "minute", m[0], zone));
  }
  for (const [pattern, precision] of [
    [/(?<![A-Za-z0-9_])(20\d{2})-(\d{2})-(\d{2})(?!\d)/g, "day"],
    [/(?<!\d)(20\d{2})\u5e74(\d{1,2})\u6708(\d{1,2})(?:\u65e5|\u53f7)?(?!\d)/g, "day"],
    [/(?<!\d)(20\d{2})-(\d{2})(?!\d|-\d)/g, "month"],
    [/(?<!\d)(20\d{2})\u5e74(\d{1,2})\u6708(?!\d)/g, "month"],
    [/(?<!\d)(20\d{2})\u5e74(?!\d{1,2}\u6708)/g, "year"],
    [/(?<![\p{L}\p{N}])(20\d{2})(?![-\p{L}\p{N}])/gu, "year"],
  ] as const) {
    for (const m of clause.matchAll(pattern)) {
      if (!covered(m.index)) add(m, calendar(+m[1]!, +(m[2] ?? 1), +(m[3] ?? 1), precision, m[0]));
    }
  }
  const anchor = anchorOf(memory);
  for (const m of clause.matchAll(relativeDays)) {
    const countText = (m[1] ?? m[2] ?? m[3] ?? "0").toLowerCase();
    const count = /^\d+$/.test(countText) ? +countText : numberWords.indexOf(countText);
    const delta = (m[1] || m[4] === "\u524d" ? -1 : 1) * count;
    const start = (anchor?.day ?? 0) + delta * DAY;
    add(m, anchor && count <= 366 ? interval(start, start + DAY, "day", m[0], anchor.zone, anchor) : null);
  }
  for (const m of clause.matchAll(/\b(?:day before yesterday|yesterday|today|tomorrow)\b|\u524d\u5929|\u6628\u5929|\u4eca\u5929|\u660e\u5929|\u4e00\u6628\u65e5|\u6628\u65e5|\u4eca\u65e5|\u660e\u65e5/gi)) {
    if (covered(m.index)) continue;
    const value = m[0].toLowerCase();
    const delta = /^(?:day before yesterday|\u524d\u5929|\u4e00\u6628\u65e5)$/.test(value) ? -2
      : /^(?:yesterday|\u6628\u5929|\u6628\u65e5)$/.test(value) ? -1
        : /^(?:tomorrow|\u660e\u5929|\u660e\u65e5)$/.test(value) ? 1 : 0;
    const start = (anchor?.day ?? 0) + delta * DAY;
    add(m, anchor ? interval(start, start + DAY, "day", m[0], anchor.zone, anchor) : null);
  }
  mentions.sort((a, b) => a.index - b.index);
  const [first, second] = mentions;
  const refersToDate = (mention: Mention) => requested !== undefined && requested === timestampDate(mention)
    && uniqueQuoteAt(clause, requested, mention.index);
  const refersToWrappedLiteral = (mention: Mention) => {
    const lead = /(?:\b(?:on|at|in)[ \t]+|[\u5728\u4e8e])$/iu.exec(clause.slice(0, mention.index))?.[0];
    return !!lead && requested === lead + mention.quote && uniqueQuoteAt(clause, requested, mention.index - lead.length);
  };
  const recognized = requested === undefined || mentions.some((m) => m.quote === requested || refersToDate(m) || refersToWrappedLiteral(m));
  // An exact, uniquely scoped expression may be a valid quote without a resolvable interval.
  if (!recognized && requested && [...clause.matchAll(unresolvedAdjunct)].some((m) => m[0] === requested
    && uniqueQuoteAt(clause, requested, m.index) && !covered(m.index))) {
    return { time: unknownEventTime(), codes: ["time_unresolved", "time_unresolved_anchor_or_literal"], recognizedRequest: true };
  }
  if (!first) return { time: unknownEventTime(), codes: ["time_no_mention"], recognizedRequest: recognized };
  if (second && mentions.length === 2 && first.time && second.time) {
    const prefix = clause.slice(0, first.index);
    const between = clause.slice(first.index + first.quote.length, second.index);
    const range = /^(?:\s*(?:to|through|until|\u81f3|\u5230|\u301c|\uff5e|\u2013)\s*)$/iu.test(between)
      || (/\bbetween\s*$/i.test(prefix) && /^\s*and\s*$/i.test(between));
    const end = /\buntil\b/i.test(between) || second.time.precision === "instant" || second.time.precision === "minute"
      ? second.time.start : second.time.end;
    if (range && first.time.start && end && first.time.start < end
      && first.time.timezone === second.time.timezone && first.time.precision === second.time.precision) {
      const quote = clause.slice(first.index, second.index + second.quote.length);
      const lead = /(?:\b(?:from|between)\s*|[\u4ece\u81ea]\s*)$/iu.exec(prefix)?.[0];
      const contextual = first.time.resolution === "contextual" ? first.time : second.time;
      const lastDate = timestampDate(second);
      const dateEndedQuote = lastDate ? clause.slice(first.index, second.index + lastDate.length) : undefined;
      const endsAtDate = dateEndedQuote !== undefined && requested !== undefined && !/[\r\n]/u.test(requested)
        && ((requested === dateEndedQuote && uniqueQuoteAt(clause, requested, first.index))
          || (!!lead && requested === lead + dateEndedQuote && uniqueQuoteAt(clause, requested, first.index - lead.length)));
      return {
        time: { ...contextual, start: first.time.start, end, original_text: quote },
        codes: ["time_range_grounded"],
        recognizedRequest: recognized || requested === quote || (!!lead && requested === lead + quote) || endsAtDate,
      };
    }
  }
  const time = first.time;
  if (!time || mentions.some((item) => !item.time || !sameInterval(time, item.time))) {
    return { time: unknownEventTime(), codes: ["time_unresolved", mentions.length > 1 ? "time_ambiguous" : "time_unresolved_anchor_or_literal"], recognizedRequest: recognized };
  }
  const explicit = mentions.find((item) => item.time?.resolution === "explicit")?.time;
  return {
    time: explicit ?? time,
    codes: [(explicit ?? time).resolution === "explicit" ? "time_explicit_grounded" : "time_relative_grounded"],
    recognizedRequest: recognized,
  };
}
