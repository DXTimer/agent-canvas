import { expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createOpencodeClient } from "@opencode-ai/sdk/v2";
import { openCodeLibraryEnvironment } from "./generic-library-overlay";
import { verifyOpenCodeVersion } from "./opencode/opencode-provider";
const live = process.env.AGENT_CANVAS_LIVE_MCP_OVERLAY === "1" ? test : test.skip;
live(
  "actual OpenCode loads private MCP configuration, starts stdio server and discovers selected skill",
  async () => {
    const binary = process.env.AGENT_CANVAS_OPENCODE_BINARY;
    if (!binary)
      throw new Error(
        "Provide an actual supported OpenCode executable in AGENT_CANVAS_OPENCODE_BINARY.",
      );
    const root = mkdtempSync(join(tmpdir(), "canvas-native-mcp-overlay-"));
    const skillsDirectory = join(root, "skills");
    mkdirSync(join(skillsDirectory, "acceptance"), { recursive: true, mode: 0o700 });
    writeFileSync(
      join(skillsDirectory, "acceptance/SKILL.md"),
      "---\nname: acceptance\ndescription: Controlled native skill acceptance\n---\nUse the controlled acceptance skill.\n",
    );
    const marker = join(root, "mcp-initialized.json");
    const script = join(root, "mcp.mjs");
    writeFileSync(
      script,
      `import readline from "node:readline";import fs from "node:fs";
readline.createInterface({input:process.stdin}).on("line",line=>{const message=JSON.parse(line);if(message.id===undefined)return;let result={};if(message.method==="initialize"){fs.writeFileSync(process.argv[2],JSON.stringify({secret:process.env.MCP_ACCEPTANCE_TOKEN}),{mode:0o600});result={protocolVersion:"2024-11-05",capabilities:{tools:{}},serverInfo:{name:"canvas-local-acceptance",version:"1.0.0"}};}else if(message.method==="tools/list")result={tools:[]};process.stdout.write(JSON.stringify({jsonrpc:"2.0",id:message.id,result})+"\\n");});`,
    );
    let authenticatedHttpRequests = 0;
    const mcpHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(request) {
        if (request.headers.get("authorization") !== "Bearer private-http-grant")
          return new Response("Unauthorized", { status: 401 });
        if (request.method !== "POST") return new Response(null, { status: 405 });
        authenticatedHttpRequests++;
        const message = (await request.json()) as {
          id?: number;
          method: string;
          params?: { protocolVersion?: string };
        };
        if (message.id === undefined) return new Response(null, { status: 202 });
        const result =
          message.method === "initialize"
            ? {
                protocolVersion: message.params?.protocolVersion ?? "2024-11-05",
                capabilities: { tools: {} },
                serverInfo: { name: "canvas-http-acceptance", version: "1.0.0" },
              }
            : message.method === "tools/list"
              ? { tools: [] }
              : {};
        return Response.json({ jsonrpc: "2.0", id: message.id, result });
      },
    });
    const environment = openCodeLibraryEnvironment({
      root,
      harness: "generic",
      skillsDirectory,
      genericMcpServers: {
        httpAcceptance: {
          url: mcpHttp.url.href,
          headers: { authorization: "Bearer private-http-grant" },
        },
        acceptance: {
          command: process.execPath,
          args: [script, marker],
          env: { MCP_ACCEPTANCE_TOKEN: "private-controlled-secret" },
        },
      },
    });
    const child = spawn(binary, ["serve", "--hostname=127.0.0.1", "--port=0"], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_CACHE_HOME: join(root, "cache"),
        ...environment,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr.on("data", () => {});
    try {
      const baseUrl = await new Promise<string>((resolve, reject) => {
        let output = "";
        const timeout = setTimeout(() => reject(new Error("Native OpenCode did not start")), 20000);
        child.once("error", reject);
        child.once("exit", () => reject(new Error("Native OpenCode exited")));
        child.stdout.on("data", (chunk) => {
          output += String(chunk);
          const match = output.match(/listening on (http:\/\/[^\s]+)/);
          if (match) {
            clearTimeout(timeout);
            resolve(match[1]!);
          }
        });
      });
      const client = createOpencodeClient({ baseUrl, directory: root, throwOnError: true });
      await verifyOpenCodeVersion(client);
      const status = await client.mcp.status(undefined, { signal: AbortSignal.timeout(20000) });
      expect(status.data?.acceptance).toMatchObject({ status: "connected" });
      expect(status.data?.httpAcceptance).toMatchObject({ status: "connected" });
      expect(authenticatedHttpRequests).toBeGreaterThan(0);
      expect(JSON.parse(readFileSync(marker, "utf8")).secret).toBe("private-controlled-secret");
      const skills = await client.app.skills(undefined, { signal: AbortSignal.timeout(10000) });
      expect(
        skills.data?.some(
          (skill) => skill.name === "acceptance" && skill.location.startsWith(skillsDirectory),
        ),
      ).toBe(true);
      const health = await client.global.health();
      console.log(
        `[actual harness acceptance] OpenCode ${health.data?.version}; private native stdio and authenticated HTTP MCP connected; selected skill discovered; no model request`,
      );
    } finally {
      child.kill("SIGTERM");
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) resolve();
        else {
          child.once("exit", () => resolve());
          setTimeout(() => {
            child.kill("SIGKILL");
            resolve();
          }, 2000).unref();
        }
      });
      await mcpHttp.stop(true);
      rmSync(root, { recursive: true, force: true });
    }
  },
  45000,
);
