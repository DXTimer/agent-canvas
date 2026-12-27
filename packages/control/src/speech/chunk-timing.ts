/**
 * Where in a message a given second falls, and how long a chunk will take.
 *
 * Both engines need this and neither can avoid estimating. The system
 * synthesiser never tells us how long an utterance will last — only when it
 * started and when it ended — so a position has to be estimated up front and
 * corrected as chunks complete. Kokoro knows exactly, but only for the chunks
 * it has already synthesised, so a playback resumed from a stored position has
 * to estimate its way to the right chunk before it has synthesised anything.
 *
 * Pure, so the arithmetic that decides "−15 seconds lands in chunk 4" is
 * testable without a voice.
 */

/**
 * Characters a second at rate 1.0.
 *
 * Measured against the system synthesiser reading ordinary technical prose,
 * which lands near 15. It only has to be close: it is the seed for a value that
 * gets replaced by measurement on the system engine and by the real buffer
 * duration on Kokoro.
 */
export const CHARS_PER_SECOND = 15;

/** A floor, so a one-word chunk cannot register as zero-length and be skipped. */
const MIN_CHUNK_SECONDS = 0.35;

export function estimateChunkDuration(chunk: string, rate: number): number {
  const safeRate = rate > 0 ? rate : 1;
  return Math.max(MIN_CHUNK_SECONDS, chunk.length / CHARS_PER_SECOND / safeRate);
}

export function estimateChunkDurations(chunks: readonly string[], rate: number): number[] {
  return chunks.map((chunk) => estimateChunkDuration(chunk, rate));
}

/**
 * Start offsets, one per chunk, plus a final entry holding the total. The extra
 * entry is what lets a caller ask for "the end of chunk i" as `starts[i + 1]`
 * without a special case for the last chunk.
 */
export function cumulativeStarts(durations: readonly number[]): number[] {
  const starts: number[] = [0];
  let total = 0;
  for (const duration of durations) {
    total += duration;
    starts.push(total);
  }
  return starts;
}

/**
 * The chunk containing `seconds`, clamped into range.
 *
 * A time past the end returns the LAST chunk, not one past it: seeking beyond
 * the end of a message should land on its final sentence, which is what a
 * listener pressing +15s near the end means.
 */
export function chunkIndexAt(starts: readonly number[], seconds: number): number {
  const lastIndex = Math.max(0, starts.length - 2);
  if (!(seconds > 0)) return 0;
  for (let index = 0; index < lastIndex; index += 1) {
    if (seconds < starts[index + 1]!) return index;
  }
  return lastIndex;
}

/** `0:42`, `3:18`, `1:04:07`. `—` for a duration nothing has measured yet. */
export function formatPlaybackTime(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return "—";
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const remainder = total % 60;
  const pad = (value: number) => String(value).padStart(2, "0");
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(remainder)}` : `${minutes}:${pad(remainder)}`;
}
