export type ByteRange = { start: number; end: number };

export function parseContentRange(value: string | undefined, expectedSize: number): ByteRange {
  if (!value) throw protocolError(400, "Content-Range is required.");
  const match = /^bytes ([0-9]+)-([0-9]+)\/([0-9]+)$/.exec(value.trim());
  if (!match) throw protocolError(400, "Invalid Content-Range.");
  const start = Number(match[1]);
  const inclusiveEnd = Number(match[2]);
  const total = Number(match[3]);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(inclusiveEnd) ||
    !Number.isSafeInteger(total) ||
    start < 0 ||
    inclusiveEnd < start ||
    total !== expectedSize ||
    inclusiveEnd >= total
  ) {
    throw protocolError(416, "Content-Range does not match the declared file size.");
  }
  return { start, end: inclusiveEnd + 1 };
}

export function classifyRange(ranges: ByteRange[], candidate: ByteRange): "new" | "duplicate" {
  assertValidRange(candidate);
  let contained = false;
  for (const range of ranges) {
    assertValidRange(range);
    if (candidate.start >= range.start && candidate.end <= range.end) {
      contained = true;
      continue;
    }
    if (candidate.start < range.end && candidate.end > range.start) {
      throw protocolError(409, "Upload range partially overlaps previously received bytes.");
    }
  }
  return contained ? "duplicate" : "new";
}

export function addRange(ranges: ByteRange[], candidate: ByteRange): ByteRange[] {
  if (classifyRange(ranges, candidate) === "duplicate") return normalizeRanges(ranges);
  return normalizeRanges([...ranges, candidate]);
}

export function normalizeRanges(ranges: ByteRange[]): ByteRange[] {
  const sorted = ranges
    .map((range) => ({ ...range }))
    .sort((left, right) => left.start - right.start);
  const normalized: ByteRange[] = [];
  for (const range of sorted) {
    assertValidRange(range);
    const previous = normalized.at(-1);
    if (!previous || range.start > previous.end) {
      normalized.push(range);
      continue;
    }
    previous.end = Math.max(previous.end, range.end);
  }
  return normalized;
}

export function coveredBytes(ranges: ByteRange[]) {
  return normalizeRanges(ranges).reduce((total, range) => total + range.end - range.start, 0);
}

export function isComplete(ranges: ByteRange[], expectedSize: number) {
  if (expectedSize === 0) return ranges.length === 0;
  const normalized = normalizeRanges(ranges);
  return normalized.length === 1 && normalized[0].start === 0 && normalized[0].end === expectedSize;
}

function assertValidRange(range: ByteRange) {
  if (
    !Number.isSafeInteger(range.start) ||
    !Number.isSafeInteger(range.end) ||
    range.start < 0 ||
    range.end <= range.start
  ) {
    throw protocolError(400, "Invalid persisted upload byte range.");
  }
}

function protocolError(status: number, message: string) {
  return Object.assign(new Error(message), { status });
}
