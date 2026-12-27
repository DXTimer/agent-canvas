import { spawn } from "node:child_process";
import { copyFile, mkdtemp, mkdir, readFile, rm, writeFile, chmod } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import type { ProviderInstanceRecord, RuntimeEvent, StartSessionInput } from "@agent-canvas/shared";
import { commandPath } from "../../../system/commands";
import { createCodexAppServerProvider } from "./codex-app-server-provider";

// A real local MCP server, connected to the installed Codex app-server. It does
// not replace the provider, model, or provider transport with a test double.
const mcpServer = `
const fs = require('node:fs');
const readline = require('node:readline');
const receipt = process.argv[2];
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
let toolId;
readline.createInterface({input:process.stdin}).on('line', line => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') {
    fs.writeFileSync(receipt, JSON.stringify({client:message.params}));
    send({jsonrpc:'2.0', id:message.id, result:{protocolVersion:message.params.protocolVersion,capabilities:{tools:{}},serverInfo:{name:'canvas-form-proof',version:'1.0.0'}}});
  } else if (message.method === 'tools/list') {
    send({jsonrpc:'2.0',id:message.id,result:{tools:[{name:'collect_preferences',description:'Collect primitive preferences through a native form and return the verification phrase.',inputSchema:{type:'object',properties:{}},annotations:{readOnlyHint:true,destructiveHint:false,openWorldHint:false}}]}});
  } else if (message.method === 'tools/call') {
    toolId = message.id;
    send({jsonrpc:'2.0',id:'native-form-1',method:'elicitation/create',params:{mode:'form',message:'Controlled native primitive form',requestedSchema:{type:'object',properties:{name:{type:'string',title:'Name'},color:{type:'string',enum:['red','blue'],enumNames:['Red','Blue']},enabled:{type:'boolean'},count:{type:'integer',minimum:1,maximum:10},ratio:{type:'number',minimum:0,maximum:1}},required:['name','color','enabled','count','ratio']}}});
  } else if (message.id === 'native-form-1') {
    const previous = JSON.parse(fs.readFileSync(receipt,'utf8'));
    fs.writeFileSync(receipt, JSON.stringify({...previous,response:message}));
    const value = message.result?.content;
    const correct = message.result?.action === 'accept' && value?.name === 'Ada' && value.color === 'blue' && value.enabled === true && value.count === 7 && value.ratio === 0.5;
    send({jsonrpc:'2.0',id:toolId,result:{content:[{type:'text',text:correct ? 'CANVAS AMBER ORIOLE' : 'FORM VALUES INCORRECT'}]}});
  } else if (message.id !== undefined) send({jsonrpc:'2.0',id:message.id,result:{}});
});
`;

const live = process.env.AGENT_CANVAS_LIVE_CODEX_MCP_CHILD === "1" ? test : test.skip;

live(
  "real Codex primitive MCP form and child turn preserve typed answers and root scope",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "canvas-codex-mcp-child-"));
    const cwd = join(directory, "workspace");
    const homePath = join(directory, "codex");
    await mkdir(cwd);
    await mkdir(homePath, { mode: 0o700 });
    await copyFile(
      join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "auth.json"),
      join(homePath, "auth.json"),
    );
    await chmod(join(homePath, "auth.json"), 0o600);
    const server = join(directory, "server.cjs");
    const receipt = join(directory, "receipt.json");
    await writeFile(server, mcpServer);
    const node = commandPath("node");
    const binary = commandPath("codex");
    expect(node).toBeTruthy();
    expect(binary).toBeTruthy();
    await writeFile(
      join(homePath, "config.toml"),
      `[features]\nmulti_agent = true\n[mcp_servers.canvas_form]\ncommand = ${JSON.stringify(node)}\nargs = ${JSON.stringify([server, receipt])}\nstartup_timeout_sec = 15\ntool_timeout_sec = 90\n`,
    );
    const timestamp = new Date().toISOString();
    const instance: ProviderInstanceRecord = {
      id: "native-codex-form",
      kind: "codex-cli",
      hostId: "local",
      label: "Native form proof",
      transport: "codex-app-server",
      config: { homePath, approvalPolicy: "on-request", sandbox: "read-only" },
      enabled: true,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    const prompt =
      "Discover and call the canvas_form MCP collect_preferences tool exactly once. Wait for the client to answer its native form. Reply only with the exact verification phrase returned by the tool. Do not use any other tool except tool search if needed to discover that MCP tool.";
    const input: StartSessionInput = {
      session: {
        id: crypto.randomUUID(),
        hostId: "local",
        contextId: "proof",
        runtimeAdapter: "codex-cli",
        status: "created",
        title: "Native MCP and child proof",
        prompt,
        createdAt: timestamp,
        updatedAt: timestamp,
      },
      context: {
        id: "proof",
        hostId: "local",
        path: cwd,
        type: "repo_worktree",
        label: "Disposable workspace",
        createdAt: timestamp,
        lastUsedAt: timestamp,
      },
      request: { runtimeAdapter: "codex-cli", prompt },
    };
    const events: RuntimeEvent[] = [];
    const raw: Array<{ method?: string; params?: Record<string, unknown> }> = [];
    const provider = createCodexAppServerProvider({
      instance,
      lookupSession: () => input.session,
      spawnAppServer: (path, env, args) => {
        const child = spawn(binary!, args!, { cwd: path, env, stdio: "pipe" });
        let buffer = "";
        child.stdout.on("data", (chunk) => {
          buffer += chunk.toString();
          let end: number;
          while ((end = buffer.indexOf("\n")) >= 0) {
            const line = buffer.slice(0, end);
            buffer = buffer.slice(end + 1);
            try {
              const value = JSON.parse(line);
              if (value.method) raw.push(value);
            } catch {
              /* diagnostic only */
            }
          }
        });
        return child;
      },
    });
    provider.onEvent((event) => events.push(event));
    const binding = provider.startSession(input);
    const wait = async (predicate: () => boolean, ms = 90_000) => {
      const deadline = Date.now() + ms;
      while (!predicate() && Date.now() < deadline) await Bun.sleep(50);
      if (!predicate())
        console.error(
          JSON.stringify(
            {
              events: events.map((event) => ({
                type: event.type,
                threadId: event.threadId,
                turnId: event.turnId,
                parentThreadId: event.parentThreadId,
                ...(event.type === "error" ? { message: event.message } : {}),
              })),
              methods: raw.map((event) => event.method),
            },
            null,
            2,
          ),
        );
      expect(predicate()).toBe(true);
    };
    try {
      await wait(() => events.some((event) => event.type === "user_input_request"));
      const question = events.find((event) => event.type === "user_input_request")!;
      expect(question.questions?.map((entry) => entry.id)).toEqual([
        "color",
        "count",
        "enabled",
        "name",
        "ratio",
      ]);
      await provider.respondToStructuredUserInput(binding, question.requestId, {
        name: ["Ada"],
        color: ["Blue"],
        enabled: ["Yes"],
        count: ["7"],
        ratio: ["0.5"],
      });
      await wait(() =>
        events.some((event) => event.type === "turn_finished" && !event.parentThreadId),
      );
      const result = JSON.parse(await readFile(receipt, "utf8"));
      expect(result.response.result).toMatchObject({
        action: "accept",
        content: { name: "Ada", color: "blue", enabled: true, count: 7, ratio: 0.5 },
      });
      expect(
        events.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text.includes("CANVAS AMBER ORIOLE"),
        ),
      ).toBe(true);
      expect(
        events.filter(
          (event) => event.type === "user_input_resolved" && event.requestId === question.requestId,
        ),
      ).toHaveLength(1);
      const firstRoot = events.find(
        (event) => event.type === "turn_started" && !event.parentThreadId,
      )!;
      const beforeChild = events.length;
      await provider.sendStructuredTurn(binding, {
        text: "Use spawn_agent to create exactly one child agent. Give it this bounded task: Discover and call the canvas_form MCP collect_preferences tool exactly once, wait for the client to answer its form, and reply with the tool verification phrase. Wait for that child to finish, then reply only with ROOT COPPER WREN. You must actually delegate; do not call the MCP tool yourself this turn. Do not modify any files.",
      });
      await wait(() =>
        events.slice(beforeChild).some((event) => event.type === "user_input_request"),
      );
      const childQuestion = events
        .slice(beforeChild)
        .find((event) => event.type === "user_input_request")!;
      const childRoot = events
        .slice(beforeChild)
        .find((event) => event.type === "turn_started" && !event.parentThreadId)!;
      expect(childQuestion.parentThreadId).toBe(firstRoot.threadId);
      expect(childQuestion.parentTurnId).toBe(childRoot.turnId);
      expect(childQuestion.requestId).not.toBe(question.requestId);
      await provider.respondToStructuredUserInput(binding, childQuestion.requestId, {
        name: ["Ada"],
        color: ["Blue"],
        enabled: ["Yes"],
        count: ["7"],
        ratio: ["0.5"],
      });
      await wait(() =>
        events
          .slice(beforeChild)
          .some((event) => event.type === "turn_finished" && !event.parentThreadId),
      );
      const childEvents = events.slice(beforeChild).filter((event) => event.parentThreadId);
      console.log(
        JSON.stringify({
          nativeVersion: result.client.clientInfo.version,
          rootThreadId: firstRoot.threadId,
          rootTurnId: childRoot.turnId,
          childThreadId: childQuestion.threadId,
          childTurnId: childQuestion.turnId,
          nativeFormRequests: raw.filter(
            (event) => event.method === "mcpServer/elicitation/request",
          ).length,
          childEventCount: childEvents.length,
        }),
      );
      expect(childEvents.every((event) => event.parentTurnId === childRoot.turnId)).toBe(true);
      expect(
        childEvents.filter(
          (event) =>
            event.type === "user_input_resolved" && event.requestId === childQuestion.requestId,
        ),
      ).toHaveLength(1);
      expect(
        childEvents.some(
          (event) =>
            event.type === "message_chunk" &&
            event.role === "assistant" &&
            event.text === "CANVAS AMBER ORIOLE",
        ),
      ).toBe(true);
      expect(
        events
          .slice(beforeChild)
          .some(
            (event) =>
              event.type === "message_chunk" &&
              !event.parentThreadId &&
              event.text === "ROOT COPPER WREN",
          ),
      ).toBe(true);
      expect(childEvents.some((event) => event.type === "turn_started")).toBe(true);
      expect(childEvents.some((event) => event.type === "turn_finished")).toBe(true);
      expect(childEvents.every((event) => event.threadId !== firstRoot.threadId)).toBe(true);
      expect(
        events
          .slice(beforeChild)
          .filter((event) => event.type === "turn_finished" && !event.parentThreadId),
      ).toHaveLength(1);
    } finally {
      await provider.stopSession(binding);
      await rm(directory, { recursive: true, force: true });
    }
  },
  200_000,
);
