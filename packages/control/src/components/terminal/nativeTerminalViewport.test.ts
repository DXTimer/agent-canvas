import { expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import { createNativeTerminalViewport } from "./nativeTerminalViewport";

test("native viewport waits for admission, restores geometry after reconnect, and disposes its lease", async () => {
  const sockets: ServerWebSocket<unknown>[] = [];
  const messages: unknown[] = [];
  const ready: boolean[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      expect(new URL(request.url).searchParams.get("viewer")).toBe("native");
      if (server.upgrade(request)) return;
      return new Response("Upgrade required", { status: 400 });
    },
    websocket: {
      open(socket) {
        sockets.push(socket);
      },
      message(_socket, message) {
        messages.push(JSON.parse(String(message)));
      },
    },
  });
  const previousWindow = globalThis.window;
  Object.assign(globalThis, {
    window: { location: { protocol: "http:", host: `127.0.0.1:${server.port}` } },
  });
  const viewport = createNativeTerminalViewport("native-lease", (value) => ready.push(value));
  const geometry = { cols: 140, rows: 44, visible: true, focused: true };
  try {
    viewport.update(geometry);
    await until(() => sockets.length === 1);
    expect(ready).toEqual([]);
    expect(messages).toEqual([]);
    sockets[0]!.send('{"type":"native-ready"}');
    await until(() => messages.length === 1);
    expect(ready).toEqual([true]);
    expect(messages[0]).toEqual({ type: "resize", outputGeometry: true, ...geometry });
    sockets[0]!.close();
    await until(() => ready.at(-1) === false);
    await until(() => sockets.length === 2);
    const newest = { cols: 100, rows: 30, visible: true, focused: false };
    viewport.update(newest);
    expect(messages.length).toBe(1);
    sockets[1]!.send('{"type":"native-ready"}');
    await until(() => messages.length === 2);
    expect(messages[1]).toEqual({ type: "resize", outputGeometry: true, ...newest });
    viewport.dispose();
    await Bun.sleep(1200);
    expect(sockets.length).toBe(2);
  } finally {
    viewport.dispose();
    Object.assign(globalThis, { window: previousWindow });
    server.stop(true);
  }
}, 10000);

async function until(check: () => boolean) {
  const deadline = Date.now() + 4000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("Viewport link test timed out");
    await Bun.sleep(10);
  }
}
