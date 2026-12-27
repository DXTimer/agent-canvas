export type ByteRange = { start: number; end: number };

export function normalizeReceivedRanges(ranges: ByteRange[], totalBytes: number): ByteRange[] {
  const sorted = ranges
    .map((range) => ({ ...range }))
    .sort((left, right) => left.start - right.start);
  const normalized: ByteRange[] = [];
  for (const range of sorted) {
    if (
      !Number.isSafeInteger(range.start) ||
      !Number.isSafeInteger(range.end) ||
      range.start < 0 ||
      range.end <= range.start ||
      range.end > totalBytes
    ) {
      throw new RangeError("Server returned an invalid received byte range.");
    }
    const previous = normalized.at(-1);
    if (!previous || range.start > previous.end) {
      normalized.push(range);
    } else {
      previous.end = Math.max(previous.end, range.end);
    }
  }
  return normalized;
}

export function missingByteRanges(ranges: ByteRange[], totalBytes: number): ByteRange[] {
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw new RangeError("File size must be a non-negative safe integer.");
  }
  const normalized = normalizeReceivedRanges(ranges, totalBytes);
  const gaps: ByteRange[] = [];
  let cursor = 0;
  for (const range of normalized) {
    if (cursor < range.start) gaps.push({ start: cursor, end: range.start });
    cursor = range.end;
  }
  if (cursor < totalBytes) gaps.push({ start: cursor, end: totalBytes });
  return gaps;
}

export function chunkByteRanges(ranges: ByteRange[], chunkSize: number): ByteRange[] {
  if (!Number.isSafeInteger(chunkSize) || chunkSize < 1) {
    throw new RangeError("Chunk size must be a positive safe integer.");
  }
  const chunks: ByteRange[] = [];
  for (const range of ranges) {
    for (let start = range.start; start < range.end; start += chunkSize) {
      chunks.push({ start, end: Math.min(start + chunkSize, range.end) });
    }
  }
  return chunks;
}

export function coveredByteCount(ranges: ByteRange[], totalBytes: number): number {
  return normalizeReceivedRanges(ranges, totalBytes).reduce(
    (total, range) => total + range.end - range.start,
    0,
  );
}
