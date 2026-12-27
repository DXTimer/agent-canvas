import { expect, test } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { RmuxOutputStream } from "./rmux-output-stream";

function u64(value: number) {
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt(value));
  return buffer;
}

function reply(socket: Socket, kind: number, payload: Buffer) {
  const header = Buffer.alloc(10);
  header.set([0x52, 5]);
  header.writeUInt32LE(payload.length + 4, 2);
  header.writeUInt32LE(kind, 6);
  socket.write(Buffer.concat([header, payload]));
}

// Contract test controls the race at the Unix-socket boundary. Real rmux
// acceptance lives in rmux-terminal-backend.integration.test.ts.
test("an output wakeup during a pending drain is serviced without another poll", async () => {
  const root = mkdtempSync("/tmp/rmux-drain-");
  const directory = join(root, `rmux-${process.getuid!()}`);
  mkdirSync(directory);
  const firstRequest = Promise.withResolvers<Socket>();
  let requests = 0;
  let client: Socket | undefined;
  const server = createServer((socket) => {
    client = socket;
    let buffer = Buffer.alloc(0);
    socket.on("data", (data) => {
      buffer = Buffer.concat([buffer, Buffer.isBuffer(data) ? data : Buffer.from(data)]);
      while (buffer.length >= 6 && buffer.length >= 6 + buffer.readUInt32LE(2)) {
        const length = buffer.readUInt32LE(2);
        const kind = buffer.readUInt32LE(6);
        buffer = buffer.subarray(length + 6);
        if (kind === 95) reply(socket, 81, u64(1));
        else if (kind === 97 && ++requests === 1) firstRequest.resolve(socket);
        else if (kind === 97) {
          const text = Buffer.from("FRESH_OUTPUT");
          reply(
            socket,
            83,
            Buffer.concat([
              u64(1),
              u64(2),
              u64(0),
              u64(1),
              u64(1),
              u64(text.length),
              text,
              Buffer.from([0]),
            ]),
          );
        }
      }
    });
  });
  server.listen(join(directory, "test"));
  await once(server, "listening");
  const output: { text: string; sequence: number }[] = [];
  const stream = new RmuxOutputStream(
    "test",
    "session",
    { RMUX_TMPDIR: root },
    true,
    (data, sequence) => output.push({ text: data.toString(), sequence }),
  );
  try {
    const draining = stream.drain();
    const socket = await firstRequest.promise;
    // rmux already formed an empty response; a newer output notification
    // arrives before the caller receives it. No timer or third drain follows.
    const notified = stream.drain();
    reply(socket, 83, Buffer.concat([u64(1), u64(1), u64(0), u64(0), Buffer.from([0])]));
    expect(await draining).toBe(2);
    expect(await notified).toBe(2);
    expect(requests).toBe(2);
    expect(output).toEqual([{ text: "FRESH_OUTPUT", sequence: 1 }]);
  } finally {
    stream.close();
    client?.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  }
});
