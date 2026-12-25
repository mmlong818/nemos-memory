const LEGACY_UTC_TIMESTAMP = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?)$/;

export function parseMemoryTimestamp(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (value instanceof Date) {
    const timestamp = value.getTime();
    return Number.isFinite(timestamp) ? timestamp : null;
  }
  if (typeof value !== "string") return null;

  const trimmed = value.trim();
  if (!trimmed) return null;
  const legacy = trimmed.match(LEGACY_UTC_TIMESTAMP);
  const normalized = legacy ? `${legacy[1]}T${legacy[2]}Z` : trimmed;
  const timestamp = Date.parse(normalized);
  return Number.isFinite(timestamp) ? timestamp : null;
}

export function canonicalMemoryTimestamp(value: unknown): string | null {
  const timestamp = parseMemoryTimestamp(value);
  return timestamp === null ? null : new Date(timestamp).toISOString();
}
