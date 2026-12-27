import { expect, test } from "bun:test";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClaudeProfileObservationHost } from "./claude-profile-observation-host";
import { profile } from "./claude-profile-status.test-fixture";

test("host observation resolves only an owned approved workspace and selected native login metadata", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "claude-observation-host-"));
  const selected = profile();
  selected.config.homePath = cwd;
  let owner = "owner",
    allowed = true;
  const resolve = createClaudeProfileObservationHost({
    hostId: "owner",
    defaultCwd: cwd,
    getContext: (id) =>
      id === "ctx"
        ? {
            id,
            hostId: owner,
            path: cwd,
            label: "Context",
            type: "arbitrary_directory",
            createdAt: "",
            lastUsedAt: "",
          }
        : undefined,
    authorizeContext: () => {
      if (!allowed) throw new Error("private-policy");
    },
  });
  try {
    await writeFile(
      join(cwd, ".claude.json"),
      JSON.stringify({
        oauthAccount: {
          accountUuid: "account-a",
          emailAddress: "a@example.test",
          organizationUuid: "org-a",
        },
        unrelatedSecret: "do-not-export",
      }),
    );
    const first = await resolve(selected, "ctx");
    expect(first.login).toEqual({
      accountId: "account-a",
      email: "a@example.test",
      organizationId: "org-a",
      organizationName: undefined,
    });
    expect(JSON.stringify(first)).not.toContain("do-not-export");
    await writeFile(
      join(cwd, ".claude.json"),
      JSON.stringify({
        oauthAccount: { accountUuid: "account-b", emailAddress: "b@example.test" },
      }),
    );
    expect((await resolve(selected, "ctx")).loginRevision).not.toBe(first.loginRevision);
    selected.config.authMode = "configured";
    selected.config.env = { CLAUDE_CODE_OAUTH_TOKEN: "explicit-credential-canary" };
    expect((await resolve(selected, "ctx")).login).toEqual({});
    owner = "foreign";
    await expect(resolve(selected, "ctx")).rejects.toMatchObject({
      failure: { code: "not_found" },
    });
    owner = "owner";
    allowed = false;
    await expect(resolve(selected, "ctx")).rejects.toMatchObject({
      failure: { code: "forbidden" },
    });
    await expect(resolve(selected, "missing")).rejects.toMatchObject({
      failure: { code: "not_found" },
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});
