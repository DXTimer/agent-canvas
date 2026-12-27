import { expect, test } from "bun:test";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { commandPath } from "../../../system/commands";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

// Explicit opt-in: real authenticated app-server, isolated storage/workspace, two small turns.
const live = process.env.AGENT_CANVAS_LIVE_CODEX_STATUS === "1" ? test : test.skip;
live(
  "real Codex status tracks native input, approval, idle, resume, and connection loss",
  async () => {
    const binary = commandPath("codex");
    expect(binary).toBeTruthy();
    const directory = await mkdtemp(join(tmpdir(), "canvas-codex-status-"));
    const cwd = join(directory, "workspace");
    const homePath = join(directory, "codex");
    const children: ChildProcessWithoutNullStreams[] = [];
    const events: RuntimeEvent[] = [];
    const nativeStatuses: unknown[] = [];
    let provider: ReturnType<typeof createCodexAppServerProvider> | undefined;
    let binding: ReturnType<NonNullable<typeof provider>["startSession"]> | undefined;
    const timestamp = new Date().toISOString();
    const input: StartSessionInput = {
      session: {
        id: crypto.randomUUID(),
        hostId: "local",
        contextId: "status-proof",
        runtimeAdapter: "codex-cli",
        status: "created",
        title: "Native status acceptance",
        prompt: "",
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      context: {
        id: "status-proof",
        hostId: "local",
        path: cwd,
        type: "arbitrary_directory",
        label: "Disposable status proof",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      request: { runtimeAdapter: "codex-cli", prompt: "" },
    };
    const observations = () =>
      events.filter(
        (event): event is Extract<RuntimeEvent, { type: "runtime_observation" }> =>
          event.type === "runtime_observation",
      );
    const wait = async (predicate: () => boolean, label: string) => {
      const deadline = Date.now() + 70_000;
      while (!predicate() && Date.now() < deadline) {
        const fatal = events.find((event) => event.type === "error" && event.fatal);
        if (fatal) throw new Error(`Codex failed during ${label}: ${JSON.stringify(fatal)}`);
        await Bun.sleep(25);
      }
      if (!predicate())
        throw new Error(
          `Timed out waiting for ${label}; native statuses: ${JSON.stringify(nativeStatuses)}`,
        );
    };
    const setup = () => {
      provider = createCodexAppServerProvider({
        instance: {
          id: "status-native",
          kind: "codex-cli",
          hostId: "local",
          label: "Status native",
          transport: "codex-app-server",
          enabled: true,
          createdAt: timestamp,
          updatedAt: timestamp,
          config: {
            homePath,
            model: "gpt-6-sol",
            sandbox: "read-only",
            approvalPolicy: "untrusted",
          },
        },
        lookupSession: () => input.session,
        updateAdapterSessionId: (_id, id) => {
          input.session.adapterSessionId = id;
        },
        spawnAppServer: (path, env, args) => {
          const child = spawn(binary!, args!, { cwd: path, env, stdio: ["pipe", "pipe", "pipe"] });
          children.push(child);
          let output = "";
          child.stdout.on("data", (chunk) => {
            output += String(chunk);
            let end: number;
            while ((end = output.indexOf("\n")) >= 0) {
              const value = JSON.parse(output.slice(0, end));
              output = output.slice(end + 1);
              if (value.method === "thread/status/changed")
                nativeStatuses.push(value.params.status);
            }
          });
          return child;
        },
      });
      provider.onEvent((event) => events.push(event));
      binding = input.session.adapterSessionId
        ? provider.resumeSession(input)
        : provider.startSession(input);
    };
    try {
      await mkdir(cwd);
      await mkdir(homePath, { mode: 0o700 });
      await copyFile(
        join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
        join(homePath, "auth.json"),
      );
      await chmod(join(homePath, "auth.json"), 0o600);
      setup();
      await wait(
        () => observations().some((event) => event.activity === "idle"),
        "initial idle snapshot",
      );
      await provider!.sendStructuredTurn(binding!, {
        text: "Ask me which marker I prefer using the synchronous request_user_input tool with options Cobalt and Amber. This is a required missing preference. After I answer, reply only with the selected marker. Do not call the asynchronous question tool or other tools.",
        model: "gpt-6-sol",
        reasoningEffort: "low",
        mode: "plan",
      });
      await wait(
        () =>
          events.some((event) => event.type === "user_input_request") &&
          observations().some(
            (event) => event.attention?.kind === "input" && event.attention.state === "waiting",
          ),
        "native waitingOnUserInput",
      );
      const question = events.find(
        (event): event is Extract<RuntimeEvent, { type: "user_input_request" }> =>
          event.type === "user_input_request",
      )!;
      expect(question.responseMode).not.toBe("message");
      await provider!.respondToStructuredUserInput(
        binding!,
        question.requestId,
        Object.fromEntries((question.questions ?? []).map((entry) => [entry.id, ["Cobalt"]])),
      );
      await wait(
        () =>
          events.some((event) => event.type === "turn_finished") &&
          observations().at(-1)?.attention?.state === "resolved",
        "question completion and cleared flags",
      );
      expect(observations().some((event) => event.activity === "running")).toBe(true);
      const nextStart = events.length;
      await provider!.sendStructuredTurn(binding!, {
        text: "Use your shell command tool to run exactly: printf codex-status-ok > acceptance.txt . The trailing period is punctuation. Request command approval if needed; I will approve. Do not use another tool to write the file. Then reply only done.",
        model: "gpt-6-sol",
        reasoningEffort: "low",
        mode: "default",
      });
      await wait(
        () =>
          events.slice(nextStart).some((event) => event.type === "approval_request") &&
          observations().some(
            (event) => event.attention?.kind === "approval" && event.attention.state === "waiting",
          ),
        "native waitingOnApproval",
      );
      const approval = events
        .slice(nextStart)
        .find(
          (event): event is Extract<RuntimeEvent, { type: "approval_request" }> =>
            event.type === "approval_request",
        )!;
      expect(await provider!.respondToApproval(binding!, approval.requestId, "allow")).toEqual({
        status: "accepted",
      });
      await wait(
        () =>
          events.slice(nextStart).some((event) => event.type === "turn_finished") &&
          observations()
            .slice()
            .reverse()
            .find((event) => event.activity)?.activity === "idle",
        "approved work completion and idle",
      );
      expect(await readFile(join(cwd, "acceptance.txt"), "utf8")).toBe("codex-status-ok");
      await provider!.stopSession(binding!);
      const resumeStart = events.length;
      setup();
      await wait(
        () =>
          events
            .slice(resumeStart)
            .some((event) => event.type === "runtime_observation" && event.activity === "idle"),
        "resumed idle snapshot",
      );
      expect(events.slice(resumeStart).some((event) => event.type === "turn_started")).toBe(false);
      children.at(-1)!.kill("SIGTERM");
      await wait(() => observations().at(-1)?.activity === "unavailable", "connection loss");
      const version = Bun.spawnSync([binary!, "--version"]).stdout.toString().trim();
      console.log(
        JSON.stringify({
          harness: version,
          model: "gpt-6-sol",
          nativeStatuses,
          accepted: [
            "idle",
            "running",
            "waitingOnUserInput",
            "waitingOnApproval",
            "clearedFlags",
            "resumeIdle",
            "connectionUnavailable",
          ],
        }),
      );
    } finally {
      if (provider && binding) await provider.stopSession(binding);
      for (const child of children) {
        if (child.exitCode === null && child.signalCode === null) {
          const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
          child.kill("SIGTERM");
          await Promise.race([exited, Bun.sleep(2_000)]);
        }
      }
      await rm(directory, { recursive: true, force: true });
    }
  },
  240_000,
);
