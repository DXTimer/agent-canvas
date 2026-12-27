import { expect, test } from "bun:test";
import { iterateStream } from "./stream-iteration";

test("decompressed phonemizer data can be consumed without a native stream iterator", async () => {
  const data = new TextEncoder().encode("local speech data");
  const compressed = new Blob([data]).stream().pipeThrough(new CompressionStream("gzip"));
  const decompressed = compressed.pipeThrough(new DecompressionStream("gzip"));
  const chunks: ArrayBuffer[] = [];
  for await (const chunk of iterateStream(decompressed)) chunks.push(new Uint8Array(chunk).buffer);
  expect(await new Blob(chunks).text()).toBe("local speech data");
  expect(decompressed.locked).toBe(false);
});

test("early exit cancels and releases the reader, or preserves the stream when requested", async () => {
  for (const preventCancel of [false, true]) {
    let cancelled = false;
    const stream = new ReadableStream({
      start(c) {
        c.enqueue(1);
        c.enqueue(2);
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const value of iterateStream(stream, preventCancel)) {
      expect(value).toBe(1);
      break;
    }
    expect(cancelled).toBe(!preventCancel);
    expect(stream.locked).toBe(false);
  }
});
