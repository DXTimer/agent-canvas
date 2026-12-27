import { normalizeClaudeProfileHome } from "./provider-runtime/claude/claude-runtime-context";
import { resolve } from "node:path";
import { homedir } from "node:os";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type {
  CreateProviderInstanceRequest,
  ProviderInstanceRecord,
  UpdateProviderInstanceRequest,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createProviderInstanceCrud } from "./provider-instance-crud";
import { handleSessionHttpRoute } from "./http-routes";
import {
  deleteProviderInstance,
  ensureProviderInstance,
  getProviderInstance,
  insertProviderInstance,
  listProviderInstances,
  updateProviderInstance,
} from "./store";

const AT = "2026-07-05T00:00:00.000Z";

function seed(db: Database) {
  const rows: ProviderInstanceRecord[] = [
    record("claude-code", "claude-code", "claude-pty"),
    record("codex-cli", "codex-cli", "codex-pty"),
    record("codex-app-server", "codex-cli", "codex-app-server"),
    record("claude-sdk", "claude-code", "claude-sdk"),
  ];
  for (const row of rows) ensureProviderInstance(db, row);
}

function record(
  id: string,
  kind: ProviderInstanceRecord["kind"],
  transport: ProviderInstanceRecord["transport"],
  config: Record<string, unknown> = {},
): ProviderInstanceRecord {
  return {
    id,
    kind,
    hostId: "host-1",
    label: id,
    transport,
    config,
    enabled: true,
    createdAt: AT,
    updatedAt: AT,
  };
}

function freshDb() {
  const db = new Database(":memory:");
  initializeDaemonDatabase(db);
  return db;
}

describe("provider_instances store CRUD round-trip", () => {
  test("insert -> read-back -> update -> delete", () => {
    const db = freshDb();
    const created = record("codex-cli-work", "codex-cli", "codex-app-server", { model: "o4" });
    insertProviderInstance(db, created);
    expect(getProviderInstance(db, "codex-cli-work")).toEqual(created);

    const edited: ProviderInstanceRecord = {
      ...created,
      label: "Work",
      transport: "codex-pty",
      config: { model: "o4-mini", accentColor: "#3fb950" },
      enabled: false,
      updatedAt: "2026-07-06T00:00:00.000Z",
    };
    updateProviderInstance(db, edited);
    const read = getProviderInstance(db, "codex-cli-work");
    expect(read).toEqual(edited);
    // id/kind/host are immutable — the update never rewrites them.
    expect(read!.id).toBe("codex-cli-work");
    expect(read!.kind).toBe("codex-cli");

    deleteProviderInstance(db, "codex-cli-work");
    expect(getProviderInstance(db, "codex-cli-work")).toBeUndefined();
  });
});

describe("createProviderInstanceCrud — validation + registry invalidation", () => {
  function harness() {
    const db = freshDb();
    seed(db);
    const invalidated: string[] = [];
    const crud = createProviderInstanceCrud({
      db,
      hostId: "host-1",
      now: () => AT,
      onInvalidate: (id) => invalidated.push(id),
    });
    return { db, crud, invalidated };
  }

  test("create persists a valid custom instance and invalidates the registry", () => {
    const { crud, invalidated } = harness();
    const result = crud.create({
      id: "codex-cli-work",
      kind: "codex-cli",
      transport: "codex-app-server",
      label: "Work",
      config: { model: "o4" },
    });
    expect(result.instance.id).toBe("codex-cli-work");
    expect(result.instance.enabled).toBe(true);
    expect(result.instances.map((i) => i.id)).toContain("codex-cli-work");
    expect(invalidated).toEqual(["codex-cli-work"]);
  });

  test("create rejects a bad id slug (400)", () => {
    const { crud } = harness();
    expect(() =>
      crud.create({ id: "Bad_Id!", kind: "codex-cli", transport: "codex-pty", label: "x" }),
    ).toThrow();
    try {
      crud.create({ id: "Bad_Id!", kind: "codex-cli", transport: "codex-pty", label: "x" });
    } catch (error) {
      expect((error as { status?: number }).status).toBe(400);
    }
  });

  test("create rejects an invalid kind or kind-invalid transport (400)", () => {
    const { crud } = harness();
    try {
      crud.create({
        id: "mock-x",
        kind: "mock",
        transport: "codex-pty",
        label: "x",
      } as unknown as CreateProviderInstanceRequest);
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { status?: number }).status).toBe(400);
    }
    try {
      crud.create({ id: "codex-cli-x", kind: "codex-cli", transport: "claude-sdk", label: "x" });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { status?: number }).status).toBe(400);
    }
  });

  test("create and update reject retired transports at the request boundary", () => {
    const { crud, invalidated } = harness();
    for (const [kind, transport] of [
      ["codex-cli", "codex-json"],
      ["claude-code", "acp"],
      ["cursor", "acp"],
    ]) {
      try {
        crud.create({
          id: "retired-test",
          kind,
          transport,
          label: "Retired",
        } as CreateProviderInstanceRequest);
        throw new Error("Retired transport was accepted");
      } catch (error) {
        expect((error as { status?: number }).status).toBe(400);
      }
      try {
        crud.update(kind === "codex-cli" ? "codex-cli" : "claude-code", {
          transport,
        } as UpdateProviderInstanceRequest);
        throw new Error("Retired transport was accepted");
      } catch (error) {
        expect((error as { status?: number }).status).toBe(400);
      }
    }
    expect(invalidated).toEqual([]);
  });

  test("create rejects a duplicate id (409)", () => {
    const { crud } = harness();
    try {
      crud.create({
        id: "claude-code",
        kind: "claude-code",
        transport: "claude-pty",
        label: "dup",
      });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { status?: number }).status).toBe(409);
    }
  });

  test("create rejects unsafe Codex app-server launch arguments (400)", () => {
    const { crud } = harness();
    try {
      crud.create({
        id: "codex-app-server-custom",
        kind: "codex-cli",
        transport: "codex-app-server",
        label: "Custom",
        config: { launchArgs: "'unterminated" },
      });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { status?: number }).status).toBe(400);
      expect((error as Error).message).toContain("unterminated quote");
    }
  });

  test("update patches label/transport/config/enabled and invalidates", () => {
    const { crud, invalidated } = harness();
    crud.create({ id: "codex-cli-work", kind: "codex-cli", transport: "codex-pty", label: "Work" });
    invalidated.length = 0;
    const result = crud.update("codex-cli-work", {
      label: "Renamed",
      transport: "codex-app-server",
      config: { model: "o4-mini" },
      enabled: false,
    });
    expect(result.instance.label).toBe("Renamed");
    expect(result.instance.transport).toBe("codex-app-server");
    expect(result.instance.enabled).toBe(false);
    expect(invalidated).toEqual(["codex-cli-work"]);
  });

  test("update of a missing id 404s; update with a kind-invalid transport 400s", () => {
    const { crud } = harness();
    try {
      crud.update("nope", { label: "x" });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { status?: number }).status).toBe(404);
    }
    // Codex kind cannot take an 'acp' transport.
    try {
      crud.update("codex-cli", { transport: "claude-sdk" });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { status?: number }).status).toBe(400);
    }
  });

  test("update rejects unsafe Codex app-server launch arguments (400)", () => {
    const { crud } = harness();
    try {
      crud.update("codex-app-server", { config: { launchArgs: "app-server" } });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as { status?: number }).status).toBe(400);
      expect((error as Error).message).toContain("must not repeat");
    }
  });

  test("delete removes a custom instance but DENIES a seeded default (400)", () => {
    const { crud, invalidated } = harness();
    crud.create({
      id: "codex-cli-scratch",
      kind: "codex-cli",
      transport: "codex-app-server",
      label: "Scratch",
    });
    invalidated.length = 0;

    const result = crud.remove("codex-cli-scratch");
    expect(result.ok).toBe(true);
    expect(result.deletedInstanceId).toBe("codex-cli-scratch");
    expect(result.instances.map((i) => i.id)).not.toContain("codex-cli-scratch");
    expect(invalidated).toEqual(["codex-cli-scratch"]);

    // Seeded defaults re-seed on restart — deleting is denied.
    for (const seededId of ["claude-code", "codex-cli", "codex-app-server", "claude-sdk"]) {
      try {
        crud.remove(seededId);
        throw new Error(`should have denied deleting ${seededId}`);
      } catch (error) {
        expect((error as { status?: number }).status).toBe(400);
      }
    }
  });
});

// --- HTTP route handlers ----------------------------------------------------

function fakeRequest(method: string, body?: string): IncomingMessage {
  return {
    method,
    async *[Symbol.asyncIterator]() {
      if (body !== undefined) yield Buffer.from(body);
    },
  } as unknown as IncomingMessage;
}

function fakeResponse() {
  const captured = { status: 0, body: "", response: undefined as unknown as ServerResponse };
  const response = {
    writeHead(status: number) {
      captured.status = status;
      return response;
    },
    end(body: string) {
      captured.body = body;
    },
  } as unknown as ServerResponse;
  captured.response = response;
  return captured;
}

function routeActions(db: Database) {
  const crud = createProviderInstanceCrud({ db, hostId: "host-1", now: () => AT });
  return {
    listProviderInstances: () => listProviderInstances(db).filter((i) => i.enabled),
    listAllProviderInstances: () => crud.listAll(),
    createProviderInstance: (request: CreateProviderInstanceRequest) => crud.create(request),
    updateProviderInstance: (id: string, request: UpdateProviderInstanceRequest) =>
      crud.update(id, request),
    deleteProviderInstance: (id: string) => crud.remove(id),
  } as unknown as Parameters<typeof handleSessionHttpRoute>[0]["actions"];
}

describe("provider-instances HTTP routes", () => {
  test("Claude profile schema rejects malformed stored configuration at the HTTP boundary", async () => {
    const db = freshDb();
    try {
      const actions = routeActions(db);
      const response = fakeResponse();
      await expect(
        handleSessionHttpRoute({
          request: fakeRequest(
            "POST",
            JSON.stringify({
              id: "claude-invalid",
              kind: "claude-code",
              transport: "claude-sdk",
              config: { env: { ANTHROPIC_API_KEY: 42 } },
            }),
          ),
          response: response.response,
          url: new URL("http://localhost/api/provider-instances"),
          actions,
        }),
      ).rejects.toMatchObject({ status: 400 });
      expect(getProviderInstance(db, "claude-invalid")).toBeUndefined();
    } finally {
      db.close();
    }
  });
  test("POST creates (201) and the new instance surfaces in the enabled GET list", async () => {
    const db = freshDb();
    seed(db);
    const actions = routeActions(db);

    const post = fakeResponse();
    const handled = await handleSessionHttpRoute({
      request: fakeRequest(
        "POST",
        JSON.stringify({
          id: "codex-cli-a",
          kind: "codex-cli",
          transport: "codex-app-server",
          label: "A",
        }),
      ),
      response: post.response,
      url: new URL("http://local/api/provider-instances"),
      actions,
    });
    expect(handled).toBe(true);
    expect(post.status).toBe(201);
    expect(JSON.parse(post.body).instance.id).toBe("codex-cli-a");

    // GET (enabled scope) now includes it — the no-restart, live-catalog surface.
    const get = fakeResponse();
    await handleSessionHttpRoute({
      request: fakeRequest("GET"),
      response: get.response,
      url: new URL("http://local/api/provider-instances"),
      actions,
    });
    const ids = (JSON.parse(get.body).instances as ProviderInstanceRecord[]).map((i) => i.id);
    expect(ids).toContain("codex-cli-a");
  });

  test("GET ?scope=all includes disabled instances; the default GET excludes them", async () => {
    const db = freshDb();
    seed(db);
    ensureProviderInstance(db, {
      ...record("codex-cli-off", "codex-cli", "codex-app-server"),
      enabled: false,
    });
    const actions = routeActions(db);

    const all = fakeResponse();
    await handleSessionHttpRoute({
      request: fakeRequest("GET"),
      response: all.response,
      url: new URL("http://local/api/provider-instances?scope=all"),
      actions,
    });
    expect((JSON.parse(all.body).instances as ProviderInstanceRecord[]).map((i) => i.id)).toContain(
      "codex-cli-off",
    );

    const enabled = fakeResponse();
    await handleSessionHttpRoute({
      request: fakeRequest("GET"),
      response: enabled.response,
      url: new URL("http://local/api/provider-instances"),
      actions,
    });
    expect(
      (JSON.parse(enabled.body).instances as ProviderInstanceRecord[]).map((i) => i.id),
    ).not.toContain("codex-cli-off");
  });

  test("PATCH updates an instance (200)", async () => {
    const db = freshDb();
    seed(db);
    const actions = routeActions(db);
    const patch = fakeResponse();
    const handled = await handleSessionHttpRoute({
      request: fakeRequest("PATCH", JSON.stringify({ label: "Renamed", enabled: false })),
      response: patch.response,
      url: new URL("http://local/api/provider-instances/codex-app-server"),
      actions,
    });
    expect(handled).toBe(true);
    expect(patch.status).toBe(200);
    expect(JSON.parse(patch.body).instance.label).toBe("Renamed");
  });

  test("DELETE removes a custom instance (200) but a seeded default throws a 4xx", async () => {
    const db = freshDb();
    seed(db);
    const actions = routeActions(db);
    // Create then delete a custom one.
    await handleSessionHttpRoute({
      request: fakeRequest(
        "POST",
        JSON.stringify({
          id: "codex-cli-tmp",
          kind: "codex-cli",
          transport: "codex-app-server",
          label: "Tmp",
        }),
      ),
      response: fakeResponse().response,
      url: new URL("http://local/api/provider-instances"),
      actions,
    });
    const del = fakeResponse();
    const handled = await handleSessionHttpRoute({
      request: fakeRequest("DELETE"),
      response: del.response,
      url: new URL("http://local/api/provider-instances/codex-cli-tmp"),
      actions,
    });
    expect(handled).toBe(true);
    expect(del.status).toBe(200);
    expect(JSON.parse(del.body).ok).toBe(true);

    // Deleting a seeded default bubbles httpError(400) out of the handler (the
    // http-server wrapper maps it to a 400 response).
    let status: number | undefined;
    try {
      await handleSessionHttpRoute({
        request: fakeRequest("DELETE"),
        response: fakeResponse().response,
        url: new URL("http://local/api/provider-instances/claude-code"),
        actions,
      });
    } catch (error) {
      status = (error as { status?: number }).status;
    }
    expect(status).toBe(400);
  });
});

test("runtime configuration fences preserve bound sessions while labels and availability remain editable", () => {
  const db = freshDb();
  try {
    insertProviderInstance(db, record("codex-work", "codex-cli", "codex-app-server"));
    const invalidated: string[] = [];
    const crud = createProviderInstanceCrud({
      db,
      hostId: "host-1",
      now: () => AT,
      onInvalidate: (id) => invalidated.push(id),
      assertCanChangeRuntime: () => {
        throw new Error("existing session binding");
      },
    });
    expect(crud.update("codex-work", { label: "Renamed", enabled: false }).instance.label).toBe(
      "Renamed",
    );
    expect(invalidated).toEqual([]);
    expect(() => crud.update("codex-work", { config: { codexHome: "/new-account" } })).toThrow(
      "existing session binding",
    );
    expect(() => crud.remove("codex-work")).toThrow("existing session binding");
    expect(getProviderInstance(db, "codex-work")!.config).toEqual({});
  } finally {
    db.close();
  }
});

test("Claude create and changed typed paths are normalized by the owner while legacy paths survive label edits", () => {
  const db = freshDb();
  const crud = createProviderInstanceCrud({
    db,
    hostId: "host-1",
    now: () => AT,
    normalizeClaudeConfig: normalizeClaudeProfileHome,
  });
  try {
    const created = crud.create({
      id: "personal",
      label: "Personal",
      kind: "claude-code",
      transport: "claude-sdk",
      config: { homePath: "~/.claude-personal", authMode: "subscription" },
    }).instance;
    expect(created.config.homePath).toBe(resolve(homedir(), ".claude-personal"));
    expect(
      crud.update("personal", { config: { ...created.config, homePath: "relative-account" } })
        .instance.config.homePath,
    ).toBe(resolve(process.cwd(), "relative-account"));
    insertProviderInstance(
      db,
      record("legacy", "claude-code", "claude-sdk", { homePath: "legacy-relative" }),
    );
    expect(crud.update("legacy", { label: "Renamed" }).instance.config.homePath).toBe(
      "legacy-relative",
    );
    expect(
      crud.create({
        id: "native",
        label: "Native",
        kind: "claude-code",
        transport: "claude-sdk",
        config: { homePath: "" },
      }).instance.config.homePath,
    ).toBe("");
  } finally {
    db.close();
  }
});
