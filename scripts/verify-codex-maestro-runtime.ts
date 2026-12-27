import { readRetainedRuntimeHistory } from "./retained-runtime-history.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import type { CodexRuntimeIdentity, RuntimeEvent } from "@agent-canvas/shared";
import { MAESTRO_TOOLS } from "@agent-canvas/shared";
import { cleanupAcceptanceRuntimes } from "./maestro-acceptance-cleanup.mjs";

function signalDaemonGroup(pid: number, signal: NodeJS.Signals) {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

/** Real daemon, production Maestro tools, and the exact candidate app-server. */
export async function verifyCodexMaestroRuntime(
  runtime: CodexRuntimeIdentity,
  directory: string,
  authHome: string,
  model: string,
) {
  const root = await mkdtemp(join(directory, "maestro-live-"));
  const dataDir = join(root, "state");
  await mkdir(dataDir);
  const listener = createServer();
  await new Promise<void>((done) => listener.listen(0, "127.0.0.1", done));
  const port = (listener.address() as { port: number }).port;
  await new Promise<void>((done) => listener.close(() => done()));
  const base = `http://127.0.0.1:${port}`;
  const daemon = spawn(process.execPath, ["packages/daemon/src/index.ts"], {
    cwd: resolve("."),
    detached: true,
    env: {
      ...process.env,
      CODEX_HOME: authHome,
      AGENT_CANVAS_HOST_ID: "maestro-runtime-acceptance",
      AGENT_CANVAS_DATA_DIR: dataDir,
      AGENT_CANVAS_DAEMON_HOST: "127.0.0.1",
      AGENT_CANVAS_DAEMON_PORT: String(port),
      AGENT_CANVAS_ALLOWED_ROOTS: root,
      AGENT_CANVAS_HUMAN_CONTROL_ORIGINS: "http://127.0.0.1:5173",
    },
  });
  let output = "";
  for (const stream of [daemon.stdout, daemon.stderr])
    stream?.on("data", (chunk) => {
      output = (output + chunk).slice(-30_000);
    });
  let db: Database | undefined;
  let sessionId: string | undefined;
  async function api(path: string, body?: unknown) {
    const response = await fetch(base + path, {
      method: body === undefined ? "GET" : "POST",
      headers: { origin: "http://127.0.0.1:5173", "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Maestro acceptance API ${path}: ${response.status}`);
    return response.json();
  }
  async function wait<T>(read: () => Promise<T | undefined>, label: string, timeout = 150_000) {
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      const value = await read();
      if (value) return value;
      if (daemon.exitCode !== null) throw new Error(`Acceptance daemon exited during ${label}.`);
      await new Promise((done) => setTimeout(done, 150));
    }
    throw new Error(`Real Maestro timed out during ${label}.`);
  }
  const native = () =>
    (
      db!.prepare("SELECT adapter_session_id FROM sessions WHERE id = ?").get(sessionId!) as {
        adapter_session_id?: string;
      }
    )?.adapter_session_id;
  const events = () =>
    readRetainedRuntimeHistory(db!, sessionId!).map(({ event }) => event as RuntimeEvent);
  async function turn(text: string) {
    const id = randomUUID();
    await api(`/api/sessions/${sessionId}/conversation/turns`, {
      id,
      input: { text },
      delivery: "queue",
    });
    return wait(async () => {
      const { submission } = await api(`/api/sessions/${sessionId}/conversation/submissions/${id}`);
      if (["failed", "delivery_unknown"].includes(submission.state))
        throw new Error(`Real Maestro submission ended in ${submission.state}.`);
      return submission.state === "sent" &&
        events().some(
          (event) => event.type === "turn_finished" && event.turnId === submission.providerTurnId,
        )
        ? (submission.providerTurnId as string)
        : undefined;
    }, "native turn completion");
  }
  try {
    await wait(
      () => api("/api/provider-instances").catch(() => undefined),
      "daemon readiness",
      30_000,
    );
    db = new Database(join(dataDir, "agent-canvas.sqlite"), { readonly: true });
    const { instance } = await api("/api/provider-instances", {
      id: "maestro-runtime-candidate",
      kind: "codex-cli",
      transport: "codex-app-server",
      enabled: true,
      label: "Candidate Maestro acceptance",
      config: { command: runtime.executable, codexHome: authHome },
    });
    const chat = await api("/api/maestro/chat", {
      configuration: { providerInstanceId: instance.id, model },
    });
    sessionId = chat.sessionId;
    const firstTurn = await turn(
      "Remember CEDAR. Call list_work once, then reply only CEDAR. Do not call other tools or launch work.",
    );
    const nativeId = native();
    if (!nativeId) throw new Error("Maestro did not save its native conversation identity.");
    const secondTurn = await turn(
      "Call list_work once, then reply only with the word I asked you to remember. Do not call other tools.",
    );
    if (native() !== nativeId || secondTurn === firstTurn)
      throw new Error("Successive Maestro turns did not retain one native conversation.");
    const trace = events();
    for (const id of [firstTurn, secondTurn]) {
      const calls = trace.filter((event) => event.type === "tool_call" && event.turnId === id);
      if (
        !calls.some(
          (event) =>
            event.type === "tool_call" &&
            event.name.includes("list_work") &&
            event.status === "completed",
        ) ||
        calls.some((event) => event.type === "tool_call" && !event.name.includes("list_work"))
      )
        throw new Error("The real Maestro did not complete only its authenticated list_work call.");
    }
    const reply = trace
      .filter(
        (event) =>
          event.type === "message_chunk" &&
          event.role === "assistant" &&
          event.turnId === secondTurn,
      )
      .map((event) => (event.type === "message_chunk" ? event.text : ""))
      .join("");
    if (!/CEDAR/.test(reply))
      throw new Error("The real Maestro did not retain conversation context.");
    const bindings = db
      .prepare("SELECT runtime_payload FROM provider_session_bindings WHERE session_id = ?")
      .all(sessionId) as { runtime_payload: string }[];
    const profile = bindings
      .map((row) => JSON.parse(row.runtime_payload).maestroToolProfile)
      .find(Boolean);
    if (
      !profile ||
      profile.sandbox !== "readOnly" ||
      profile.approvalPolicy !== "never" ||
      JSON.stringify([...profile.tools].sort()) !== JSON.stringify([...MAESTRO_TOOLS].sort())
    )
      throw new Error("The real candidate did not verify the restricted Maestro tool profile.");
    return {
      maestroCoordinator: true,
      maestroToolRestrictions: true,
      maestroAuthenticatedQuery: true,
      maestroNativeIdentityRetained: true,
      maestroConversationContextRetained: true,
      maestroNativeThreadSha256: createHash("sha256").update(nativeId).digest("hex"),
      model,
    };
  } catch (error) {
    // Private diagnostics remain in the isolated acceptance directory.
    await writeFile(join(root, "daemon.log"), output, { mode: 0o600 });
    throw error;
  } finally {
    try {
      if (sessionId && daemon.exitCode === null)
        await api(`/api/sessions/${sessionId}/stop`, {}).catch(() => {});
      if (daemon.exitCode === null) {
        signalDaemonGroup(daemon.pid!, "SIGTERM");
        const deadline = Date.now() + 5000;
        while (daemon.exitCode === null && Date.now() < deadline)
          await new Promise((done) => setTimeout(done, 100));
        if (daemon.exitCode === null) signalDaemonGroup(daemon.pid!, "SIGKILL");
      }
      await cleanupAcceptanceRuntimes(root);
    } finally {
      db?.close();
    }
  }
}
