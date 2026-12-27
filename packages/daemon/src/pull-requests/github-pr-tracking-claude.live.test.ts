import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import type {
  FilesystemContextRecord,
  ProviderInstanceRecord,
  RuntimeEvent,
  SessionRecord,
} from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../db/schema";
import { createClaudeSdkProvider } from "../sessions/provider-runtime/claude-sdk/claude-sdk-provider";
import { commandPath } from "../system/commands";
import { createOctokitPullRequestClient } from "./github-client";
import { createPullRequestService } from "./service";

const liveTest = process.env.AGENT_CANVAS_LIVE_GITHUB_PR_ACCEPTANCE === "1" ? test : test.skip;
const repository = process.env.AGENT_CANVAS_LIVE_GITHUB_REPOSITORY ?? "DXTimer/agent-canvas";

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs: number) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return predicate();
}

liveTest(
  "real Claude Agent SDK PR creation is detected and confirmed through GitHub",
  async () => {
    const gh = commandPath("gh");
    const git = commandPath("git");
    const claude = commandPath("claude");
    if (!gh || !git || !claude) throw new Error("Live PR acceptance requires gh, git, and claude.");

    const testId = Date.now();
    const branch = `codex/claude-pr-tracking-live-${testId}`;
    const title = `Agent Canvas Claude PR tracking acceptance ${testId}`;
    const directory = mkdtempSync(join(tmpdir(), "agent-canvas-claude-pr-live-"));
    const checkout = join(directory, "repo");
    const defaultBranch = execFileSync(
      gh,
      ["repo", "view", repository, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"],
      { encoding: "utf8" },
    ).trim();
    let pullRequestUrl: string;
    let provider: ReturnType<typeof createClaudeSdkProvider> | undefined;
    let binding: ReturnType<ReturnType<typeof createClaudeSdkProvider>["startSession"]> | undefined;

    try {
      execFileSync(gh, ["repo", "clone", repository, checkout, "--", "--depth=1"], {
        stdio: "ignore",
      });
      execFileSync(git, ["checkout", "-b", branch], { cwd: checkout, stdio: "ignore" });
      execFileSync(git, ["config", "user.name", "Agent Canvas Acceptance"], { cwd: checkout });
      execFileSync(git, ["config", "user.email", "acceptance@agent-canvas.local"], {
        cwd: checkout,
      });
      mkdirSync(join(checkout, ".agent-canvas-acceptance"), { recursive: true });
      writeFileSync(
        join(checkout, ".agent-canvas-acceptance", `claude-${testId}.txt`),
        `Agent Canvas Claude pull request acceptance ${testId}\n`,
      );
      execFileSync(git, ["add", ".agent-canvas-acceptance"], { cwd: checkout });
      execFileSync(git, ["commit", "-m", title], { cwd: checkout, stdio: "ignore" });
      execFileSync(git, ["push", "-u", "origin", branch], { cwd: checkout, stdio: "ignore" });

      const timestamp = new Date().toISOString();
      const prompt = `Use the Bash tool to run exactly this command and no other GitHub command:\n\ngh pr create --repo ${repository} --base ${defaultBranch} --head ${branch} --title "${title}" --body "Disposable Agent Canvas Claude live acceptance PR."\n\nAfter it succeeds, reply with exactly: created`;
      const session: SessionRecord = {
        id: `github-pr-claude-live-${testId}`,
        hostId: "local",
        contextId: `github-pr-claude-context-${testId}`,
        runtimeAdapter: "claude-code",
        status: "created",
        title,
        prompt,
        launchOptions: { runtimeMode: "full-access" },
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const context: FilesystemContextRecord = {
        id: session.contextId,
        hostId: "local",
        path: checkout,
        type: "repo_worktree",
        label: "Claude live PR acceptance",
        repo: { root: checkout, branch, remote: `https://github.com/${repository}.git` },
        createdAt: timestamp,
        lastUsedAt: timestamp,
      };
      const instance: ProviderInstanceRecord = {
        id: "claude-sdk",
        kind: "claude-code",
        hostId: "local",
        label: "Claude (SDK)",
        transport: "claude-sdk",
        config: {},
        enabled: true,
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const db = new Database(":memory:");
      initializeDaemonDatabase(db);
      const events: RuntimeEvent[] = [];
      const service = createPullRequestService({
        db,
        github: createOctokitPullRequestClient(),
        sessionById: (id) => (id === session.id ? session : undefined),
        contextById: (id) => (id === context.id ? context : undefined),
      });
      provider = createClaudeSdkProvider({
        instance,
        lookupSession: () => session,

        updateAdapterSessionId: () => undefined,
        now: () => new Date().toISOString(),
      });
      provider.onEvent((event) => {
        events.push(event);
        service.observeRuntimeEvent(event);
      });
      binding = provider.startSession({
        session,
        context,
        request: {
          runtimeAdapter: "claude-code",
          prompt,
          launchOptions: session.launchOptions,
        },
      });

      expect(
        await waitFor(() => events.some((event) => event.type === "turn_finished"), 120_000),
      ).toBe(true);
      await service.reconcileNow();
      const result = service.sessionPullRequests(session.id);
      if (result.pullRequests.length === 0) {
        console.info(
          `[github-pr claude live diagnostic] ${JSON.stringify(
            events
              .filter((event) => event.type === "tool_call")
              .map((event) => ({
                name: event.type === "tool_call" ? event.name : "",
                status: event.type === "tool_call" ? event.status : "",
                output: event.type === "tool_call" ? event.output : undefined,
              })),
          )}`,
        );
      }
      expect(result.pullRequests).toHaveLength(1);
      expect(result.associations[0]).toMatchObject({
        attribution: "confirmed",
        evidenceSource: "gh_pr_create",
        providerKind: "claude-code",
      });
      pullRequestUrl = result.pullRequests[0].url;
      execFileSync(gh, ["pr", "close", pullRequestUrl, "--delete-branch"], { stdio: "ignore" });
      expect(
        await waitFor(async () => {
          const refreshed = await service.refreshSession(session.id);
          return refreshed.pullRequests[0]?.state === "closed";
        }, 20_000),
      ).toBe(true);
      console.info(
        `[github-pr live acceptance] harness=claude-sdk url=${pullRequestUrl} detected=true closed=true`,
      );
      await provider.stopSession(binding);
      binding = undefined;
      db.close();
    } finally {
      if (provider && binding) await provider.stopSession(binding);
      try {
        const openUrl = execFileSync(
          gh,
          [
            "pr",
            "list",
            "--repo",
            repository,
            "--state",
            "open",
            "--head",
            branch,
            "--json",
            "url",
            "--jq",
            ".[0].url // empty",
          ],
          { encoding: "utf8" },
        ).trim();
        if (openUrl)
          execFileSync(gh, ["pr", "close", openUrl, "--delete-branch"], { stdio: "ignore" });
        else
          execFileSync(git, ["push", "origin", "--delete", branch], {
            cwd: checkout,
            stdio: "ignore",
          });
      } catch {
        // The branch may already be gone.
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
  180_000,
);
