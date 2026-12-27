import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InfisicalHostRuntime } from "../packages/daemon/src/secrets/infisical-host-runtime";
import { retireOperatorBootstrap } from "./migrate-infisical-bootstrap";

const roots: string[] = [];
const original =
  "# retained comment\nINFISICAL_CLIENT_ID=operator-id\nINFISICAL_CLIENT_SECRET=operator-secret\nLOCAL_ONLY='keep me'\n";
class TestRuntime extends InfisicalHostRuntime {
  sameIdentity = false;
  authCalls: unknown[][] = [];
  onAuth = async () => {};
  override async connection(_name = "default", operator = false) {
    return {
      siteUrl: "https://app.infisical.com",
      clientId: operator || this.sameIdentity ? "operator-id" : "runtime-id",
      clientSecret: operator ? "operator-secret" : "runtime-secret",
    };
  }
  override async accessToken(name = "default", operator = false, force = false) {
    this.authCalls.push([name, operator, force]);
    await this.onAuth();
    return "synthetic-token";
  }
}
async function fixture(content = original) {
  const root = await mkdtemp(join(tmpdir(), "ac-bootstrap-migration-"));
  roots.push(root);
  const file = join(root, ".env");
  await writeFile(file, content, { mode: 0o644 });
  return { root, file, runtime: new TestRuntime() };
}
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

test("retires only the exact verified pair after fresh operator authentication", async () => {
  const { file, runtime } = await fixture();
  const report = await retireOperatorBootstrap(file, runtime);
  expect(await readFile(file, "utf8")).toBe("# retained comment\nLOCAL_ONLY='keep me'\n");
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(runtime.authCalls).toEqual([["default", true, true]]);
  expect(report.retainedKeys).toEqual(["LOCAL_ONLY"]);
  expect(JSON.stringify(report)).not.toContain("operator-secret");
});
test("unverified source and reused runtime identity are not retired", async () => {
  const mismatched = await fixture(original.replace("operator-secret", "unmatched-secret"));
  await expect(retireOperatorBootstrap(mismatched.file, mismatched.runtime)).rejects.toThrow(
    "does not match",
  );
  expect(await readFile(mismatched.file, "utf8")).toContain("unmatched-secret");
  expect(mismatched.runtime.authCalls).toEqual([]);
  const reused = await fixture();
  reused.runtime.sameIdentity = true;
  await expect(retireOperatorBootstrap(reused.file, reused.runtime)).rejects.toThrow(
    "distinct runtime identity",
  );
  expect(await readFile(reused.file, "utf8")).toBe(original);
});
test("authentication failure and concurrent edits preserve the source", async () => {
  const failed = await fixture();
  failed.runtime.onAuth = async () => {
    throw new Error("Synthetic authentication outage");
  };
  await expect(retireOperatorBootstrap(failed.file, failed.runtime)).rejects.toThrow("outage");
  expect(await readFile(failed.file, "utf8")).toBe(original);
  const changed = await fixture();
  changed.runtime.onAuth = async () => {
    await writeFile(changed.file, original + "NEW_LOCAL=value\n");
  };
  await expect(retireOperatorBootstrap(changed.file, changed.runtime)).rejects.toThrow(
    "changed during verification",
  );
  expect(await readFile(changed.file, "utf8")).toBe(original + "NEW_LOCAL=value\n");
});
test("duplicates and multiline bootstrap assignments fail without editing", async () => {
  const duplicate = await fixture(original + "INFISICAL_CLIENT_ID=operator-id\n");
  await expect(retireOperatorBootstrap(duplicate.file, duplicate.runtime)).rejects.toThrow(
    "single-line assignment",
  );
  expect(await readFile(duplicate.file, "utf8")).toBe(
    original + "INFISICAL_CLIENT_ID=operator-id\n",
  );
  const multiline = await fixture(original.replace("operator-secret", '"operator-\nsecret"'));
  await expect(retireOperatorBootstrap(multiline.file, multiline.runtime)).rejects.toThrow(
    "does not match",
  );
  expect(multiline.runtime.authCalls).toEqual([]);
});
test("never follows a source symlink", async () => {
  const { root, file, runtime } = await fixture();
  const link = join(root, "linked.env");
  await symlink(file, link);
  await expect(retireOperatorBootstrap(link, runtime)).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe(original);
  expect(runtime.authCalls).toEqual([]);
});
