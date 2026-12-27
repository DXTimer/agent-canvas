/** phonemizer 1.2.1 iterates a decompression stream before exporting its ready promise.
 * Some WKWebView releases have ReadableStream but no async iterator. Without
 * this compatibility method its initialization rejects privately and speech hangs.
 */
export async function* iterateStream<T>(stream: ReadableStream<T>, preventCancel = false) {
  const reader = stream.getReader();
  let complete = false;
  try {
    while (true) {
      const item = await reader.read();
      if (item.done) {
        complete = true;
        return;
      }
      yield item.value;
    }
  } finally {
    try {
      if (!complete && !preventCancel) await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

export function ensureStreamIteration() {
  if (typeof ReadableStream === "undefined" || Symbol.asyncIterator in ReadableStream.prototype)
    return;
  Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator, {
    configurable: true,
    writable: true,
    value: function <T>(this: ReadableStream<T>, options?: { preventCancel?: boolean }) {
      return iterateStream(this, options?.preventCancel);
    },
  });
}
