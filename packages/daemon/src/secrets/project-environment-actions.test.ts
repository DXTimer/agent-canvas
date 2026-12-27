import { afterEach, expect, test, setSystemTime } from "bun:test";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  EnvironmentMutationReview,
  ProjectDeploymentRecord,
  ProjectEnvironments,
  ProjectRecord,
  SecretReference,
  SecretScope,
} from "@agent-canvas/shared";
import { createProjectEnvironmentActions } from "./project-environment-actions";
import { InfisicalHostRuntime } from "./infisical-host-runtime";
import { ProjectEnvironmentResolver } from "./project-environments";

// Unit contracts. Real Infisical acceptance is in verify-infisical-environment-ui-live.ts.
const roots: string[] = [];
afterEach(async () => {
  setSystemTime();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});
const ref: SecretReference = {
  connection: "default",
  projectId: "dev-project",
  environment: "dev",
  path: "/",
  key: "TOKEN",
};
const spec = (): ProjectEnvironments => ({
  version: 1,
  environments: {
    development: {
      purpose: "development",
      targets: {
        app: { file: ".env", secrets: { TOKEN: ref }, localOverrides: ".agent-canvas/local.env" },
      },
    },
    production: {
      purpose: "production",
      targets: {
        deploy: { secrets: { TOKEN: { ...ref, projectId: "prod-project", environment: "prod" } } },
      },
    },
  },
});
class Runtime extends InfisicalHostRuntime {
  values: Record<string, string> = { TOKEN: "synthetic-provider-value", UNUSED: "not-selected" };
  reads: boolean[] = [];
  writes: Array<{ ref: SecretReference; operator: boolean }> = [];
  afterRead?: () => Promise<void>;
  refreshes: string[] = [];
  override async refresh(name = "default") {
    this.refreshes.push(name);
    return {
      ...(await this.status(name)),
      cache: "cleared",
      nextResolution: "cloud-fetch-required",
    };
  }
  override async list(_scope: SecretScope, fresh = false) {
    this.reads.push(fresh);
    await this.afterRead?.();
    return Object.entries(this.values).map(([secretKey, secretValue]) => ({
      secretKey,
      secretValue,
    }));
  }
  override async read(reference: SecretReference, fresh = false) {
    this.reads.push(fresh);
    return this.values[reference.key];
  }
  override async write(reference: SecretReference, value: string, operator = false) {
    this.writes.push({ ref: reference, operator });
    this.values[reference.key] = value;
  }
}
async function fixture(input = spec()) {
  const root = await mkdtemp(join(tmpdir(), "ac-environment-actions-"));
  roots.push(root);
  await mkdir(join(root, ".agent-canvas"));
  await writeFile(join(root, ".agent-canvas/environments.json"), JSON.stringify(input));
  await writeFile(
    join(root, ".gitignore"),
    ".env\n.env.input\n.env.preview\n.agent-canvas/local.env\n",
  );
  await promisify(execFile)("git", ["init", "-q"], { cwd: root });
  const runtime = new Runtime(join(root, "runtime"));
  let readOnly = false;
  const actions = createProjectEnvironmentActions({
    hostId: "local",
    runtime,
    readProjectSet: () => ({
      projects: [{ id: "project" } as ProjectRecord],
      deployments: [
        { id: "checkout", projectId: "project", hostId: "local", branch: "main", path: root },
        { id: "remote", projectId: "project", hostId: "remote", branch: "main", path: root },
      ] as ProjectDeploymentRecord[],
    }),
    assertLocalWritable: () => {
      if (readOnly) throw new Error("Read only");
    },
    assertLocalPathApproved: (path) => {
      if (path !== root && path !== "/private" + root) throw new Error("Unapproved checkout");
    },
  });
  actions.setApprovalVerifier(async (_origin, review) => ({
    action: "publish_project_environment",
    targetHostId: "local",
    authorizationRequestId: review.id,
  }));
  const revision = (await actions.document("checkout")).revision!;
  const selection = { environment: "development", target: "app", revision };
  return {
    root,
    runtime,
    actions,
    selection,
    makeReadOnly: () => {
      readOnly = true;
    },
  };
}
function approval(review: EnvironmentMutationReview) {
  const payloadSalt = "b".repeat(64);
  return {
    challengeId: "test-double",
    presenceResponse: {},
    actionDigest: "a".repeat(64),
    payloadSalt,
    payloadDigest: createHash("sha256")
      .update(payloadSalt + JSON.stringify(review))
      .digest("hex"),
  };
}

test("personal onboarding checks revision and local write authority without publishing or rendering", async () => {
  const { root, actions, runtime, selection, makeReadOnly } = await fixture();
  expect((await actions.document("checkout")).enrollment.provider).toBeNull();
  await expect(actions.enable("checkout", { revision: "f".repeat(64) })).rejects.toThrow("changed");
  await expect(actions.enable("remote", { revision: selection.revision })).rejects.toThrow(
    "Select a checkout",
  );
  const enabled = await actions.enable("checkout", { revision: selection.revision });
  expect(enabled.enrollment).toEqual({ provider: "infisical", scope: "local-clone" });
  expect(runtime.reads).toEqual([]);
  expect(runtime.writes).toEqual([]);
  expect(await Bun.file(join(root, ".env")).exists()).toBe(false);
  expect(await Bun.file(join(root, "AGENTS.md")).exists()).toBe(false);
  makeReadOnly();
  await expect(actions.enable("checkout", { revision: selection.revision })).rejects.toThrow(
    "Read only",
  );
});

test("selects only explicit local checkouts and saves ordinary uncommitted mappings with revision checks", async () => {
  const { root, actions, selection } = await fixture();
  expect(actions.list("project").map((item) => item.id)).toEqual(["checkout"]);
  await expect(actions.document("remote")).rejects.toThrow("Select a checkout");
  await expect(actions.document(root)).rejects.toThrow("Select a checkout");
  const next = spec();
  next.environments.development.targets.app.defaults = { PORT: "3000" };
  const saved = await actions.save("checkout", {
    revision: selection.revision,
    specification: next,
  });
  expect(saved.revision).not.toBe(selection.revision);
  await expect(
    actions.save("checkout", { revision: selection.revision, specification: spec() }),
  ).rejects.toThrow("changed");
  expect(await readFile(join(root, ".agent-canvas/environments.json"), "utf8")).toContain("3000");
});
test("metadata is redacted, cache use is honest, production and explicit fresh checks bypass cache", async () => {
  const { actions, runtime, selection } = await fixture();
  const readiness = await actions.inspect("checkout", selection);
  expect(readiness.targets.app.keys).toEqual(["TOKEN"]);
  expect(readiness.targets.app.sources[0].delivery).toBe("cache-eligible");
  expect(JSON.stringify(readiness)).not.toContain("synthetic-provider-value");
  expect(JSON.stringify(readiness)).not.toContain("UNUSED");
  await actions.inspect("checkout", selection, true);
  await actions.inspect("checkout", { ...selection, environment: "production", target: "deploy" });
  expect(runtime.reads).toEqual([false, true, true]);
  expect(await actions.reveal("checkout", { ...selection, key: "TOKEN" })).toEqual({
    value: "synthetic-provider-value",
  });
  await expect(actions.reveal("checkout", { ...selection, key: "UNUSED" })).rejects.toThrow(
    "declared",
  );
});
test("render is private and rechecks the selected specification after resolution", async () => {
  const { root, actions, runtime, selection } = await fixture();
  await actions.render("checkout", selection);
  const before = await readFile(join(root, ".env"), "utf8");
  expect((await stat(join(root, ".env"))).mode & 0o777).toBe(0o600);
  runtime.values.TOKEN = "changed-provider-value";
  runtime.afterRead = async () => {
    await writeFile(join(root, ".agent-canvas/environments.json"), JSON.stringify(spec(), null, 2));
  };
  await expect(actions.render("checkout", selection)).rejects.toThrow("changed");
  expect(await readFile(join(root, ".env"), "utf8")).toBe(before);
});
test("explicit refresh clears each selected connection once and reports a fresh verification", async () => {
  const { actions, runtime, selection } = await fixture();
  const result = await actions.refresh("checkout", selection);
  expect(runtime.refreshes).toEqual(["default"]);
  expect(result.targets.app.sources[0].delivery).toBe("fresh");
});
test("selected-key import reviews no values, writes only mapped keys, fresh verifies, and never deletes its source", async () => {
  const { root, actions, runtime, selection } = await fixture();
  await writeFile(join(root, ".env.input"), "TOKEN=selected-import\nPERSONAL=local-only\n");
  const review = await actions.propose("checkout", {
    ...selection,
    kind: "import",
    file: ".env.input",
    keys: ["TOKEN"],
    operator: true,
  });
  expect(JSON.stringify(review)).not.toContain("selected-import");
  expect(JSON.stringify(review)).not.toContain("local-only");
  expect(Object.keys(review.references)).toEqual(["TOKEN"]);
  expect(await actions.approve("http://localhost", review.id, approval(review))).toEqual({
    keys: ["TOKEN"],
    verified: true,
  });
  expect(runtime.writes).toEqual([{ ref, operator: true }]);
  expect(runtime.reads.at(-1)).toBe(true);
  expect(await readFile(join(root, ".env.input"), "utf8")).toContain("PERSONAL=local-only");
  await expect(actions.approve("http://localhost", review.id, approval(review))).rejects.toThrow(
    "already used",
  );
});
test("changed import sources and mappings invalidate reviewed publication", async () => {
  for (const change of ["source", "mappings"]) {
    const { root, actions, runtime, selection } = await fixture();
    await writeFile(join(root, ".env.input"), "TOKEN=before\n");
    const review = await actions.propose("checkout", {
      ...selection,
      kind: "import",
      file: ".env.input",
      keys: ["TOKEN"],
    });
    if (change === "source") await writeFile(join(root, ".env.input"), "TOKEN=after\n");
    else
      await actions.save("checkout", {
        revision: selection.revision,
        specification: { ...spec(), environments: {} },
      });
    await expect(actions.approve("http://localhost", review.id, approval(review))).rejects.toThrow(
      "changed",
    );
    expect(runtime.writes).toEqual([]);
  }
});
test("approval must bind the exact review, expires, and rechecks read-only policy", async () => {
  const { actions, runtime, selection, makeReadOnly } = await fixture();
  const review = await actions.propose("checkout", {
    ...selection,
    kind: "write",
    key: "TOKEN",
    value: "synthetic-new-value",
  });
  await expect(
    actions.approve("http://localhost", review.id, {
      ...approval(review),
      payloadDigest: "0".repeat(64),
    }),
  ).rejects.toThrow("exact");
  makeReadOnly();
  await expect(actions.approve("http://localhost", review.id, approval(review))).rejects.toThrow(
    "Read only",
  );
  expect(runtime.writes).toEqual([]);
  const next = await fixture();
  const expiring = await next.actions.propose("checkout", {
    ...next.selection,
    kind: "write",
    key: "TOKEN",
    value: "expire-me",
  });
  setSystemTime(Date.now() + 301000);
  expect(() => next.actions.review(expiring.id)).toThrow("expired");
});
test("preview, generated, unmapped, bootstrap and symlink sources cannot be published", async () => {
  const { root, actions, runtime, selection } = await fixture();
  await writeFile(join(root, ".env.preview"), "TOKEN=preview-value\n");
  await writeFile(join(root, ".env.input"), "# Generated by Agent Canvas;\nTOKEN=output-value\n");
  await symlink(join(root, ".env.preview"), join(root, "linked.env"));
  for (const file of ["./.env.preview", ".env.input", "linked.env", "../elsewhere"])
    await expect(
      actions.propose("checkout", { ...selection, kind: "import", file, keys: ["TOKEN"] }),
    ).rejects.toThrow();
  for (const key of ["UNMAPPED", "INFISICAL_CLIENT_SECRET", "constructor", "__proto__"])
    await expect(
      actions.propose("checkout", { ...selection, kind: "write", key, value: "not-published" }),
    ).rejects.toThrow();
  const cli = new ProjectEnvironmentResolver(runtime);
  for (const file of ["./.env.preview", ".env.input"])
    await expect(
      cli.importKeys(root, { file, keys: ["TOKEN"], destination: ref }),
    ).rejects.toThrow();
  expect(runtime.writes).toEqual([]);
});
test("preview-owned mapped keys cannot be published even from other source files", async () => {
  const input = spec();
  input.environments.development.targets.app.preview = { TOKEN: "PREVIEW_TOKEN" };
  const { actions, selection } = await fixture(input);
  await expect(
    actions.propose("checkout", {
      ...selection,
      kind: "write",
      key: "TOKEN",
      value: "not-published",
    }),
  ).rejects.toThrow("Preview-owned");
});
