import { afterEach, describe, expect, test } from "bun:test";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseEnv, promisify } from "node:util";
import type { ProjectEnvironments, SecretScope } from "@agent-canvas/shared";
import { InfisicalHostRuntime } from "./infisical-host-runtime";
import {
  environmentCommandBase,
  loadProjectEnvironments,
  ProjectEnvironmentResolver,
  serializeEnvironmentValues,
} from "./project-environments";

const exec = promisify(execFile);
const roots: string[] = [];
const reference = {
  connection: "default",
  projectId: "development-project",
  environment: "dev",
  path: "/",
  key: "SHARED",
};
function spec(): ProjectEnvironments {
  return {
    version: 1,
    environments: {
      development: {
        purpose: "development",
        targets: {
          app: {
            file: ".env",
            defaults: { CONFIG: "default" },
            secrets: { SHARED: reference },
            localOverrides: ".agent-canvas/local/development.env",
          },
        },
      },
    },
  };
}
class TestRuntime extends InfisicalHostRuntime {
  reads: Array<{ scope: SecretScope; fresh: boolean }> = [];
  values: Record<string, string> = { SHARED: "synthetic-remote-value", UNUSED: "not-selected" };
  fail = false;
  override async list(scope: SecretScope, fresh = false) {
    this.reads.push({ scope, fresh });
    if (this.fail) throw new Error("Synthetic unavailable provider");
    return Object.entries(this.values).map(([secretKey, secretValue]) => ({
      secretKey,
      secretValue,
    }));
  }
}
async function fixture(input = spec()) {
  const root = await mkdtemp(join(tmpdir(), "ac-environment-test-"));
  roots.push(root);
  await mkdir(join(root, ".agent-canvas/local"), { recursive: true });
  await writeFile(join(root, ".agent-canvas/environments.json"), JSON.stringify(input));
  await writeFile(
    join(root, ".gitignore"),
    ".env\n.env.second\n.env.preview\n.agent-canvas/local/\n",
  );
  await exec("git", ["init", "-q"], { cwd: root });
  const runtime = new TestRuntime();
  return { root, runtime, resolver: new ProjectEnvironmentResolver(runtime) };
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("project environments (unit contracts)", () => {
  test("composes defaults, selected remote values, local overrides and explicit preview values in order", async () => {
    const input = spec();
    input.environments.preview = structuredClone(input.environments.development);
    input.environments.preview.purpose = "preview";
    input.environments.preview.targets.app.preview = {
      SHARED: "PREVIEW_SHARED",
      PORT: "PREVIEW_PORT",
    };
    input.environments.preview.targets.second = {
      ...input.environments.preview.targets.app,
      file: ".env.second",
    };
    const { root, runtime, resolver } = await fixture(input);
    await writeFile(
      join(root, ".agent-canvas/local/development.env"),
      "SHARED=local\nLOCAL_ONLY=retained\n",
    );
    await writeFile(
      join(root, ".env.preview"),
      "PREVIEW_SHARED=\nPREVIEW_PORT=4101\nIGNORED=not-forwarded\n",
    );
    const resolved = await resolver.resolve(root, "preview");
    expect(resolved.app.resolved.values).toEqual({
      CONFIG: "default",
      SHARED: "",
      LOCAL_ONLY: "retained",
      PORT: "4101",
    });
    expect(resolved.app.resolved.provenance.SHARED).toBe("preview");
    expect(resolved.second.resolved.values).toEqual(resolved.app.resolved.values);
    expect(runtime.reads.length).toBe(1);
    expect(resolved.app.resolved.sources[0].delivery).toBe("cache-eligible");
  });

  test("missing required keys fail even when a stale output or local override has a value", async () => {
    const { root, runtime, resolver } = await fixture();
    runtime.values = {};
    await writeFile(join(root, ".env"), "SHARED=stale\n");
    await writeFile(join(root, ".agent-canvas/local/development.env"), "SHARED=local\n");
    await expect(resolver.resolve(root, "development")).rejects.toThrow(
      "Missing required Infisical key SHARED",
    );
  });

  test("missing preview-owned keys fail rather than reuse shared development inputs", async () => {
    const input = spec();
    input.environments.development.targets.app.preview = { SHARED: "PREVIEW_SHARED" };
    const { root, resolver } = await fixture(input);
    await writeFile(join(root, ".env.preview"), "OTHER=present\n");
    await expect(resolver.resolve(root, "development")).rejects.toThrow(
      "Preview provisioning did not supply PREVIEW_SHARED",
    );
  });

  test("production resolution is fresh and fails closed", async () => {
    const input = spec();
    input.environments.production = {
      purpose: "production",
      targets: {
        deploy: {
          secrets: {
            SHARED: { ...reference, projectId: "production-project", environment: "prod" },
          },
        },
      },
    };
    const { root, runtime, resolver } = await fixture(input);
    const values = await resolver.resolve(root, "production");
    expect(runtime.reads[0].fresh).toBe(true);
    expect(values.deploy.resolved.sources[0].delivery).toBe("fresh");
    runtime.fail = true;
    await expect(resolver.resolve(root, "production")).rejects.toThrow("unavailable");
  });

  test("free-plan production boundaries reject a project shared with development", async () => {
    const input = spec();
    input.environments.production = {
      purpose: "production",
      targets: { deploy: { secrets: { SHARED: { ...reference, environment: "prod" } } } },
    };
    const { root } = await fixture(input);
    await expect(loadProjectEnvironments(root)).rejects.toThrow("separate Infisical projects");
  });

  test("production forbids personal or preview override files", async () => {
    for (const extra of [{ localOverrides: "local.env" }, { preview: { PORT: "PREVIEW_PORT" } }]) {
      const input: ProjectEnvironments = {
        version: 1,
        environments: {
          production: { purpose: "production", targets: { deploy: { secrets: {}, ...extra } } },
        },
      };
      const { root } = await fixture(input);
      await expect(loadProjectEnvironments(root)).rejects.toThrow("Production cannot inherit");
    }
  });

  test("production process environments inherit tooling only unless explicitly declared", () => {
    expect(
      environmentCommandBase("production", ["DEPOT_PROJECT_ID"], {
        PATH: "/bin",
        HOME: "/private/home",
        DATABASE_URL: "dev-db",
        PREVIEW_PORT: "3000",
        PERSONAL_TOKEN: "private",
        DEPOT_PROJECT_ID: "public-id",
        INFISICAL_CLIENT_ID: "bootstrap-id",
        INFISICAL_TOKEN: "token",
      }),
    ).toEqual({ PATH: "/bin", HOME: "/private/home", DEPOT_PROJECT_ID: "public-id" });
    expect(
      environmentCommandBase("development", [], { SHARED: "keep", INFISICAL_TOKEN: "remove" }),
    ).toEqual({ SHARED: "keep" });
  });

  test("access tokens never enter application environments, adoption, or imports", async () => {
    expect(
      environmentCommandBase("production", ["INFISICAL_ACCESS_TOKEN"], {
        INFISICAL_ACCESS_TOKEN: "synthetic-token",
      }),
    ).toEqual({});
    const input = spec();
    input.environments.development.targets.app.defaults = {
      INFISICAL_ACCESS_TOKEN: "synthetic-token",
    };
    const defaults = await fixture(input);
    await expect(defaults.resolver.resolve(defaults.root, "development")).rejects.toThrow(
      "bootstrap",
    );
    const { root, resolver } = await fixture();
    await writeFile(join(root, ".env"), "INFISICAL_ACCESS_TOKEN=synthetic-token\n");
    await expect(resolver.render(root, "development", undefined, true)).rejects.toThrow(
      "bootstrap",
    );
    await expect(
      resolver.importKeys(root, {
        file: ".env",
        keys: ["INFISICAL_ACCESS_TOKEN"],
        destination: {
          connection: "default",
          projectId: "development-project",
          environment: "dev",
          path: "/",
        },
      }),
    ).rejects.toThrow("bootstrap");
    expect(await readFile(join(root, ".env"), "utf8")).toBe(
      "INFISICAL_ACCESS_TOKEN=synthetic-token\n",
    );
    await writeFile(
      join(root, ".agent-canvas/local/development.env"),
      "INFISICAL_ACCESS_TOKEN=synthetic-token\n",
    );
    await expect(resolver.resolve(root, "development")).rejects.toThrow("bootstrap");
  });

  test("renders private ignored files atomically without exposing values in the response", async () => {
    const { root, resolver } = await fixture();
    const report = await resolver.render(root, "development");
    expect(JSON.stringify(report)).not.toContain("synthetic-remote-value");
    expect((await stat(join(root, ".env"))).mode & 0o777).toBe(0o600);
    expect(parseEnv(await readFile(join(root, ".env"), "utf8"))).toEqual({
      CONFIG: "default",
      SHARED: "synthetic-remote-value",
    });
    await resolver.render(root, "development");
  });

  test("refuses unmanaged output unless adopted and preserves declared local-only overrides", async () => {
    const { root, runtime, resolver } = await fixture();
    const original = "SHARED=synthetic-remote-value\nLOCAL_ONLY=keep-me\nCONFIG=personal-config\n";
    await writeFile(join(root, ".env"), original);
    await expect(resolver.render(root, "development")).rejects.toThrow("explicit adoption");
    expect(await readFile(join(root, ".env"), "utf8")).toBe(original);
    await resolver.render(root, "development", undefined, true);
    expect(runtime.reads.at(-1)?.fresh).toBe(true);
    expect(
      parseEnv(await readFile(join(root, ".agent-canvas/local/development.env"), "utf8")),
    ).toEqual({ LOCAL_ONLY: "keep-me", CONFIG: "personal-config" });
    expect((await stat(join(root, ".agent-canvas/local/development.env"))).mode & 0o777).toBe(
      0o600,
    );
    expect(parseEnv(await readFile(join(root, ".env"), "utf8")).LOCAL_ONLY).toBe("keep-me");
  });

  test("adoption never replaces an unverified remote value or loses undeclared local values", async () => {
    const input = spec();
    delete input.environments.development.targets.app.localOverrides;
    const { root, resolver } = await fixture(input);
    await writeFile(join(root, ".env"), "SHARED=unverified\n");
    await expect(resolver.render(root, "development", undefined, true)).rejects.toThrow(
      "Adoption verification failed",
    );
    await writeFile(join(root, ".env"), "SHARED=synthetic-remote-value\nLOCAL_ONLY=keep\n");
    await expect(resolver.render(root, "development", undefined, true)).rejects.toThrow(
      "Declare a local override",
    );
    expect(await readFile(join(root, ".env"), "utf8")).toContain("LOCAL_ONLY=keep");
  });

  test("checks every output before replacing any of them", async () => {
    const input = spec();
    input.environments.development.targets.second = {
      secrets: { SHARED: reference },
      file: "not-ignored.env",
    };
    const { root, resolver } = await fixture(input);
    await expect(resolver.render(root, "development")).rejects.toThrow("must be Git-ignored");
    await expect(stat(join(root, ".env"))).rejects.toThrow();
  });

  test("local overrides cannot mask a failed remote adoption verification", async () => {
    const { root, resolver } = await fixture();
    await writeFile(join(root, ".env"), "SHARED=not-imported\n");
    await writeFile(join(root, ".agent-canvas/local/development.env"), "SHARED=not-imported\n");
    await expect(resolver.render(root, "development", undefined, true)).rejects.toThrow(
      "Adoption verification failed",
    );
    expect(await readFile(join(root, ".env"), "utf8")).toBe("SHARED=not-imported\n");
  });

  test("rejects tracked outputs, symlink destinations and generated override sources", async () => {
    const { root, resolver } = await fixture();
    await writeFile(join(root, ".env"), "SHARED=synthetic-remote-value\n");
    await exec("git", ["add", "-f", ".env"], { cwd: root });
    await expect(resolver.render(root, "development", undefined, true)).rejects.toThrow("tracked");
    const other = await fixture();
    await symlink(join(root, ".env"), join(other.root, ".env"));
    await expect(other.resolver.render(other.root, "development", undefined, true)).rejects.toThrow(
      "symlinks",
    );
    const input = spec();
    input.environments.development.targets.app.localOverrides = "./.env";
    await expect(loadProjectEnvironments((await fixture(input)).root)).rejects.toThrow(
      "generated output cannot be an override source",
    );
  });

  test("dotenv serialization either preserves exact values or refuses with a redacted key-only error", () => {
    const values = {
      SIMPLE: "abc",
      EMPTY: "",
      HASH: "a#b",
      QUOTES: 'a"b',
      APOSTROPHE: "a'b",
      MULTILINE: "one\ntwo",
      BACKSLASH: "one\\two",
      UNICODE: "héllo",
      DOLLAR: "literal-$HOME",
    };
    expect(parseEnv(serializeEnvironmentValues(values))).toEqual(values);
    expect(() => serializeEnvironmentValues({ BAD: "secret\0value" })).toThrow(
      "BAD contains a NUL",
    );
  });
});
