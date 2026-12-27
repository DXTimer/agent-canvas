import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { Readable } from "node:stream";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

const live = process.env.AGENT_CANVAS_LIVE_CODEX_UNICODE === "1" ? test : test.skip;
const ownedDirectories = new Set<string>();
afterEach(async () => {
  for (const directory of ownedDirectories) await rm(directory, { recursive: true, force: true });
  ownedDirectories.clear();
});

live(
  "real Codex Unicode deltas and snapshots survive single-byte stdio fragmentation",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-codex-unicode-"));
    ownedDirectories.add(directory);
    const cwd = join(directory, "workspace");
    const homePath = join(directory, "codex");
    await mkdir(cwd);
    await mkdir(homePath, { mode: 0o700 });
    await copyFile(
      join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
      join(homePath, "auth.json"),
    );
    await chmod(join(homePath, "auth.json"), 0o600);
    const timestamp = new Date().toISOString();
    const text = "Chào bạn — Καλημέρα — 你好 — مرحبًا — 🧪🚀";
    const prompt = `Do not use tools. Reply with exactly this text, without quotes: ${text}`;
    const input: StartSessionInput = {
      session: {
        id: crypto.randomUUID(),
        hostId: "local",
        contextId: "unicode",
        runtimeAdapter: "codex-cli",
        status: "created",
        title: "Unicode acceptance",
        prompt,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      context: {
        id: "unicode",
        hostId: "local",
        path: cwd,
        type: "repo_worktree",
        label: "Disposable Unicode workspace",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      request: { runtimeAdapter: "codex-cli", prompt },
    };
    const nativeItems = new Map<string, { delta: string; text?: string }>();
    let fragmentedBytes = 0;
    let multibyteBytes = 0;
    const provider = createCodexAppServerProvider({
      instance: {
        id: "private-unicode",
        kind: "codex-cli",
        hostId: "local",
        label: "Native Unicode",
        transport: "codex-app-server",
        enabled: true,
        config: { homePath, model: "gpt-6-astra", approvalPolicy: "never", sandbox: "read-only" },
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      lookupSession: () => input.session,
      spawnAppServer: (path, env, args) => {
        const child = spawn("codex", args ?? ["app-server"], { cwd: path, env, stdio: "pipe" });
        const stdout = new Readable({ read() {} });
        const decoder = new StringDecoder("utf8");
        let buffer = "";
        child.stdout.on("data", (bytes: Buffer) => {
          buffer += decoder.write(bytes);
          for (let end; (end = buffer.indexOf("\n")) >= 0; ) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            const message = JSON.parse(line);
            const params = message.params;
            if (message.method === "item/agentMessage/delta") {
              const item = nativeItems.get(params.itemId) ?? { delta: "" };
              item.delta += params.delta;
              nativeItems.set(params.itemId, item);
            }
            if (message.method === "item/completed" && params.item?.type === "agentMessage") {
              const item = nativeItems.get(params.item.id) ?? { delta: "" };
              item.text = params.item.text;
              nativeItems.set(params.item.id, item);
            }
          }
          // Rechunk the actual native bytes without changing their contents/order.
          for (let index = 0; index < bytes.length; index++) {
            fragmentedBytes++;
            if (bytes[index]! >= 0x80) multibyteBytes++;
            stdout.emit("data", bytes.subarray(index, index + 1));
          }
        });
        return {
          stdin: child.stdin,
          stdout,
          stderr: child.stderr,
          pid: child.pid,
          on: child.on.bind(child),
          kill: child.kill.bind(child),
        };
      },
    });
    const events: RuntimeEvent[] = [];
    const unsubscribe = provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    try {
      const deadline = Date.now() + 90_000;
      while (!events.some((event) => event.type === "turn_finished") && Date.now() < deadline)
        await Bun.sleep(20);
      expect(events.filter((event) => event.type === "turn_finished")).toHaveLength(1);
      expect(events.filter((event) => event.type === "error" && event.fatal)).toHaveLength(0);
      const native = [...nativeItems.entries()].find(([, item]) => item.text?.includes("🧪🚀"));
      expect(native).toBeDefined();
      expect(native![1].text).toBe(text);
      expect(native![1].delta).toBe(text);
      const chunks = events.filter(
        (event): event is Extract<RuntimeEvent, { type: "message_chunk" }> =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          event.itemId === native![0],
      );
      expect(
        chunks
          .filter((event) => event.contentMode === "delta")
          .map((event) => event.text)
          .join(""),
      ).toBe(native![1].delta);
      expect(chunks.filter((event) => event.contentMode === "snapshot").at(-1)?.text).toBe(text);
      expect(multibyteBytes).toBeGreaterThan(0);
      expect(fragmentedBytes).toBeGreaterThan(multibyteBytes);
      const complete = events.find((event) => event.type === "turn_finished")!;
      console.info(
        "[native Unicode acceptance]",
        JSON.stringify({
          provider: "Codex app-server",
          model: "gpt-6-astra",
          threadId: complete.threadId,
          turnId: complete.turnId,
          fragmentedBytes,
          multibyteBytes,
          scope: "actual native output rechunked into bytes through the production adapter",
        }),
      );
    } finally {
      unsubscribe();
      await provider.stopSession(binding);
      await rm(directory, { recursive: true, force: true });
    }
  },
  120_000,
);
