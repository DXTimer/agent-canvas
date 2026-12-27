import { expect, test } from "bun:test";
import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FilesystemContextRecord } from "@agent-canvas/shared";
import { createWorkflowAuthoringProjectAccess } from "./authoring-project-access";
import { handleWorkflowAuthoringMcpHttpRoute } from "./authoring-mcp-http-route";

async function fixture() {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "authoring-project-")));
  const root = join(parent, "project");
  await mkdir(join(root, "bin"), { recursive: true });
  const content = "#!/bin/sh\n# " + "release-step\n".repeat(900);
  await writeFile(join(root, "bin/release"), content);
  await writeFile(join(root, ".env"), "SECRET=not-for-authoring");
  await writeFile(join(parent, "private.txt"), "outside-project");
  await symlink(join(parent, "private.txt"), join(root, "outside"));
  await symlink(join(root, ".env"), join(root, "hidden-secret"));
  await symlink(join(root, "bin/release"), join(root, "release"));
  const context: FilesystemContextRecord = {
    id: "project",
    hostId: "mini",
    path: root,
    type: "repo_main",
    label: "sample-project",
    repo: { root, branch: "main", isWorktree: false },
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
  };
  let allowed = true;
  const projects = createWorkflowAuthoringProjectAccess({
    hostId: "mini",
    listContexts: () => [
      context,
      { ...context, id: "foreign", hostId: "other" },
      { ...context, id: "workspace", type: "controlled_workspace" },
      { ...context, id: "missing", path: join(root, "missing") },
    ],
    assertPathApproved: (path) => {
      if (!allowed || (path !== root && !path.startsWith(root + "/")))
        throw new Error("Not approved");
    },
  });
  return {
    parent,
    root,
    content,
    projects,
    revoke: () => {
      allowed = false;
    },
    cleanup: () => rm(parent, { recursive: true, force: true }),
  };
}

test("authoring discovers registered approved projects and reads complete paginated source", async () => {
  const f = await fixture();
  try {
    const catalog = await f.projects({ operation: "list", query: "sample" });
    expect(catalog).toMatchObject({
      hostId: "mini",
      total: 1,
      projects: [{ contextId: "project", name: "sample-project" }],
    });
    const listing = await f.projects({ operation: "list_files", contextId: "project" });
    expect("entries" in listing && listing.entries?.map((entry) => entry.name)).toEqual([
      "bin",
      "release",
    ]);
    let result = await f.projects({
      operation: "read_file",
      contextId: "project",
      path: "bin/release",
    });
    expect("content" in result && result.content?.length).toBe(8000);
    let content = "content" in result ? result.content! : "";
    while (result.next) {
      result = await f.projects(result.next);
      content += "content" in result ? result.content : "";
    }
    expect(content).toBe(f.content);
    expect(
      await f.projects({ operation: "read_file", contextId: "project", path: "release" }),
    ).toMatchObject({ content: f.content.slice(0, 8000) });
  } finally {
    await f.cleanup();
  }
});

test("authoring rejects traversal, credentials, symlink escapes, foreign contexts and revoked roots", async () => {
  const f = await fixture();
  try {
    for (const path of [
      "../private.txt",
      join(f.parent, "private.txt"),
      "outside",
      ".env",
      "hidden-secret",
      ".git/config",
      "node_modules/package.json",
    ])
      await expect(
        f.projects({ operation: "read_file", contextId: "project", path }),
      ).rejects.toThrow();
    for (const contextId of ["foreign", "workspace", "missing", "unknown"])
      await expect(
        f.projects({ operation: "read_file", contextId, path: "bin/release" }),
      ).rejects.toThrow();
    await writeFile(join(f.root, "binary"), Buffer.from([0, 1, 2]));
    await expect(
      f.projects({ operation: "read_file", contextId: "project", path: "binary" }),
    ).rejects.toThrow("Binary");
    await writeFile(join(f.root, "large"), Buffer.alloc(2 * 1024 * 1024 + 1, 65));
    await expect(
      f.projects({ operation: "read_file", contextId: "project", path: "large" }),
    ).rejects.toThrow("2 MiB");
    f.revoke();
    expect(await f.projects({ operation: "list" })).toMatchObject({ total: 0 });
    await expect(
      f.projects({ operation: "read_file", contextId: "project", path: "bin/release" }),
    ).rejects.toThrow("Not approved");
  } finally {
    await f.cleanup();
  }
});

test("project inspection is available through the session-bound read-only authoring MCP tool", async () => {
  const f = await fixture();
  const token = "authoring_capability_token_12345";
  let active = true;
  let bound = true;
  const authorize = (value: string) => {
    if (value !== token || !active) throw new Error("Unavailable capability");
    return {
      sessionId: "session",
      operations: ["workflow.authoring.read", "workflow.authoring.update"] as const,
    };
  };
  const server = createServer((request, response) => {
    void handleWorkflowAuthoringMcpHttpRoute({
      request,
      response,
      url: new URL(request.url!, origin),
      expectedHost: new URL(origin).host,
      authenticate: (value) => ({
        ...authorize(value),
        operations: [...authorize(value).operations],
      }),
      authorize: (value, operation) => {
        expect(operation).toBe("workflow.authoring.read");
        return authorize(value);
      },
      binding: () => (bound ? { proposalId: "proposal", ownerHostId: "controller" } : undefined),
      get: async () => {
        throw new Error("No proposal read needed");
      },
      update: async () => {
        throw new Error("Project inspection cannot stage changes");
      },
      projects: f.projects,
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const call = async (method: string, params?: unknown, bearer = token) => {
    const response = await fetch(origin + "/mcp/workflow-authoring", {
      method: "POST",
      headers: {
        authorization: `Bearer ${bearer}`,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const content = await response.text();
    const data = content.startsWith("event:")
      ? content
          .split("\n")
          .find((line) => line.startsWith("data: "))!
          .slice(6)
      : content;
    return { status: response.status, body: JSON.parse(data) };
  };
  try {
    const menu = await call("tools/list");
    const tool = menu.body.result.tools.find(
      (entry: { name: string }) => entry.name === "inspect_workflow_project",
    );
    expect(tool.annotations.readOnlyHint).toBe(true);
    const result = await call("tools/call", {
      name: tool.name,
      arguments: { operation: "read_file", contextId: "project", path: "bin/release" },
    });
    expect(result.body.result.isError).not.toBe(true);
    expect(JSON.parse(result.body.result.content[0].text)).toMatchObject({
      content: f.content.slice(0, 8000),
      hostId: "mini",
    });
    const denied = await call("tools/call", {
      name: tool.name,
      arguments: { operation: "read_file", contextId: "project", path: "outside" },
    });
    expect(denied.body.result.isError).toBe(true);
    bound = false;
    expect((await call("tools/list")).status).toBe(403);
    bound = true;
    active = false;
    expect((await call("tools/list")).status).toBe(401);
  } finally {
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await f.cleanup();
  }
});
