import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import type { StartSessionInput } from "@agent-canvas/shared";
import {
  createCodexAppServerProvider,
  type CodexAppServerProviderDeps,
} from "./codex-app-server-provider";

// Lifecycle contract coverage; the injected transport is not native harness acceptance.
function harness(
  overrides: Partial<CodexAppServerProviderDeps> = {},
  failures: { handshakeAt?: number; spawnAt?: number } = {},
) {
  const homePath = mkdtempSync(join(tmpdir(), "canvas-codex-cleanup-"));
  const timestamp = new Date().toISOString();
  const input: StartSessionInput = {
    session: {
      id: "cleanup-session",
      hostId: "local",
      contextId: "cleanup-context",
      runtimeAdapter: "codex-cli",
      title: "Cleanup",
      prompt: "",
      status: "created",
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    context: {
      id: "cleanup-context",
      hostId: "local",
      type: "arbitrary_directory",
      label: "Cleanup",
      path: homePath,
      createdAt: timestamp,
      lastUsedAt: timestamp,
    },
    request: { runtimeAdapter: "codex-cli", prompt: "" },
  };
  const children: EventEmitter[] = [];
  let spawnAttempts = 0;
  let accessToken = "cleanup-lease";
  const provider = createCodexAppServerProvider({
    instance: {
      id: "cleanup-provider",
      kind: "codex-cli",
      hostId: "local",
      label: "Cleanup",
      transport: "codex-app-server",
      config: { homePath },
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
    lookupSession: () => input.session,
    sessionAuthentication: async () => ({
      homePath,
      accessToken,
      expiresAt: Date.now() + 3600000,
      connectionId: "cleanup-account",
    }),
    spawnAppServer: () => {
      const attempt = ++spawnAttempts;
      if (failures.spawnAt === attempt) throw new Error("Spawn unavailable");
      const stdout = new PassThrough();
      const child = Object.assign(new EventEmitter(), {
        stdout,
        stderr: new PassThrough(),
        stdin: {
          write(chunk: string) {
            const message = JSON.parse(chunk);
            if (message.id === undefined) return true;
            let result: unknown = {};
            if (["thread/start", "thread/read", "thread/fork"].includes(message.method))
              result = {
                thread: {
                  id: "cleanup-thread",
                  path: join(homePath, "rollout.jsonl"),
                  status: { type: "idle" },
                  turns: [],
                },
              };
            if (["model/list", "thread/backgroundTerminals/list"].includes(message.method))
              result = { data: [], nextCursor: null };
            const response =
              message.method === "initialize" && failures.handshakeAt === attempt
                ? { id: message.id, error: { code: -32603, message: "Handshake failed" } }
                : { id: message.id, result };
            queueMicrotask(() => stdout.write(JSON.stringify(response) + "\n"));
            return true;
          },
        },
        kill() {
          queueMicrotask(() => child.emit("exit", null));
          return true;
        },
      });
      children.push(child);
      return child;
    },
    ...overrides,
  });
  const retained = provider as unknown as {
    connections: Map<string, unknown>;
    startInputs: Map<string, StartSessionInput>;
    authorizations: Map<string, unknown>;
  };
  const expectReleased = (sessionId = input.session.id) => {
    expect(retained.connections.has(sessionId)).toBe(false);
    expect(retained.startInputs.has(sessionId)).toBe(false);
    expect(retained.authorizations.has(sessionId)).toBe(false);
  };
  return {
    input,
    provider,
    children,
    retained,
    expectReleased,
    rotateAuthorization: () => {
      accessToken = "replacement-lease";
    },
    async dispose() {
      for (const sessionId of [...retained.connections.keys()])
        await provider.stopSession({
          sessionId,
          providerInstanceId: provider.instance.id,
          status: "running",
        });
      rmSync(homePath, { recursive: true, force: true });
    },
  };
}

test("explicit stop releases start inputs and authorization without overwriting a live start", async () => {
  const h = harness();
  const binding = h.provider.startSession(h.input);
  try {
    await h.provider.discoverCatalog(binding);
    expect(h.retained.startInputs.get(binding.sessionId)).toBe(h.input);
    expect(h.retained.authorizations.size).toBe(1);
    expect(() =>
      h.provider.startSession({ ...h.input, request: { ...h.input.request, prompt: "duplicate" } }),
    ).toThrow("already has an owned");
    expect(h.retained.startInputs.get(binding.sessionId)).toBe(h.input);
    await h.provider.stopSession(binding);
    h.expectReleased();
  } finally {
    await h.dispose();
  }
});

test("stop during rejected authentication still releases the pending start", async () => {
  let rejectAuthentication!: (reason: Error) => void;
  const authentication = new Promise<never>((_resolve, reject) => {
    rejectAuthentication = reject;
  });
  const h = harness({ sessionAuthentication: () => authentication });
  const binding = h.provider.startSession(h.input);
  try {
    const stopped = h.provider.stopSession(binding);
    rejectAuthentication(new Error("Authentication unavailable"));
    await expect(Promise.resolve(stopped)).resolves.toBeUndefined();
    h.expectReleased();
    expect(h.children).toHaveLength(0);
  } finally {
    await h.dispose();
  }
});

test("spawn failures release cached inputs with and without plan authorization", async () => {
  for (const authenticated of [false, true]) {
    const h = harness({
      ...(authenticated ? {} : { sessionAuthentication: undefined }),
      spawnAppServer: () => {
        throw new Error("Spawn unavailable");
      },
    });
    try {
      const binding = h.provider.startSession(h.input);
      await expect(h.provider.discoverCatalog(binding)).rejects.toThrow("No live Codex");
      h.expectReleased();
      await h.provider.stopSession(binding);
    } finally {
      await h.dispose();
    }
  }
});

test("synchronous authentication errors release the pending start", async () => {
  const h = harness({
    sessionAuthentication: () => {
      throw new Error("Authentication failed synchronously");
    },
  });
  try {
    const binding = h.provider.startSession(h.input);
    await expect(h.provider.discoverCatalog(binding)).rejects.toThrow("failed synchronously");
    h.expectReleased();
    await h.provider.stopSession(binding);
  } finally {
    await h.dispose();
  }
});

test("terminal native exits release cached inputs and authorization", async () => {
  for (const exitCode of [0, 1]) {
    const h = harness();
    try {
      const binding = h.provider.startSession(h.input);
      await h.provider.discoverCatalog(binding);
      h.children[0]!.emit("exit", exitCode);
      h.expectReleased();
    } finally {
      await h.dispose();
    }
  }
});

test("a failed handshake releases cached inputs and authorization", async () => {
  const h = harness({}, { handshakeAt: 1 });
  try {
    const binding = h.provider.startSession(h.input);
    await expect(h.provider.discoverCatalog(binding)).rejects.toThrow();
    h.expectReleased();
  } finally {
    await h.dispose();
  }
});

test("a failed fork releases only the child's cached inputs and authorization", async () => {
  for (const failures of [{ handshakeAt: 2 }, { spawnAt: 2 }]) {
    const h = harness({}, failures);
    try {
      const parent = h.provider.startSession(h.input);
      await h.provider.discoverCatalog(parent);
      const childInput = { ...h.input, session: { ...h.input.session, id: "cleanup-child" } };
      const child = h.provider.fork(parent, childInput);
      await expect(h.provider.discoverCatalog(child)).rejects.toThrow();
      h.expectReleased(child.sessionId);
      expect(h.retained.startInputs.has(parent.sessionId)).toBe(true);
      expect(h.retained.authorizations.has(parent.sessionId)).toBe(true);
    } finally {
      await h.dispose();
    }
  }
});

test("failed renewal after the old connection stops releases retained session state", async () => {
  for (const failures of [{ handshakeAt: 2 }, { spawnAt: 2 }]) {
    const h = harness({}, failures);
    try {
      const binding = h.provider.startSession(h.input);
      await h.provider.discoverCatalog(binding);
      h.rotateAuthorization();
      await expect(
        h.provider.sendStructuredTurn(binding, { text: "A new turn" }),
      ).rejects.toThrow();
      h.expectReleased();
    } finally {
      await h.dispose();
    }
  }
});
