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
import { createCodexAppServerProvider } from "../sessions/provider-runtime/codex-app-server/codex-app-server-provider";
import { commandPath } from "../system/commands";
import { createOctokitPullRequestClient } from "./github-client";
import { createPullRequestService } from "./service";

const enabled = process.env.AGENT_CANVAS_LIVE_GITHUB_PR_ACCEPTANCE === "1";
const liveTest = enabled ? test : test.skip;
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
  "one real Codex app-server session tracks multiple created GitHub PRs through closure",
  async () => {
    const gh = commandPath("gh");
    const git = commandPath("git");
    const codex = commandPath("codex");
    if (!gh || !git || !codex) throw new Error("Live PR acceptance requires gh, git, and codex.");

    const testId = Date.now();
    const branch = `codex/pr-tracking-live-${testId}`;
    const secondBranch = `${branch}-second`;
    const title = `Agent Canvas PR tracking acceptance ${testId}`;
    const secondTitle = `${title} second`;
    const directory = mkdtempSync(join(tmpdir(), "agent-canvas-pr-live-"));
    const checkout = join(directory, "repo");
    const defaultBranch = execFileSync(
      gh,
      ["repo", "view", repository, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"],
      { encoding: "utf8" },
    ).trim();
    let provider: ReturnType<typeof createCodexAppServerProvider> | undefined;
    let binding:
      | ReturnType<ReturnType<typeof createCodexAppServerProvider>["startSession"]>
      | undefined;
    const pullRequestUrls: string[] = [];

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
        join(checkout, ".agent-canvas-acceptance", `${testId}.txt`),
        `Agent Canvas pull request acceptance ${testId}\n`,
      );
      execFileSync(git, ["add", ".agent-canvas-acceptance"], { cwd: checkout });
      execFileSync(git, ["commit", "-m", title], { cwd: checkout, stdio: "ignore" });
      execFileSync(git, ["push", "-u", "origin", branch], { cwd: checkout, stdio: "ignore" });

      const timestamp = new Date().toISOString();
      const session: SessionRecord = {
        id: `github-pr-live-${testId}`,
        hostId: "local",
        contextId: `github-pr-context-${testId}`,
        runtimeAdapter: "codex-cli",
        status: "created",
        title,
        prompt: `Use your command execution tool to run exactly this command and no other GitHub command:\n\ngh pr create --repo ${repository} --base ${defaultBranch} --head ${branch} --title "${title}" --body "Disposable Agent Canvas live acceptance PR."\n\nAfter it succeeds, reply with exactly: created`,
        launchOptions: { runtimeMode: "full-access" },
        createdAt: timestamp,
        updatedAt: timestamp,
      };
      const context: FilesystemContextRecord = {
        id: session.contextId,
        hostId: "local",
        path: checkout,
        type: "repo_worktree",
        label: "live PR acceptance",
        repo: {
          root: checkout,
          branch,
          remote: `https://github.com/${repository}.git`,
        },
        createdAt: timestamp,
        lastUsedAt: timestamp,
      };
      const instance: ProviderInstanceRecord = {
        id: "codex-app-server",
        kind: "codex-cli",
        hostId: "local",
        label: "Codex (app-server)",
        transport: "codex-app-server",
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
      provider = createCodexAppServerProvider({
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
          runtimeAdapter: "codex-cli",
          prompt: session.prompt,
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
          `[github-pr live diagnostic] ${JSON.stringify(
            events
              .filter((event) => event.type === "tool_call")
              .map((event) => ({
                name: event.type === "tool_call" ? event.name : "",
                status: event.type === "tool_call" ? event.status : "",
                output:
                  event.type === "tool_call" && typeof event.output === "string"
                    ? event.output.slice(0, 500)
                    : event.type === "tool_call"
                      ? event.output
                      : undefined,
              })),
          )}`,
        );
      }
      expect(result.pullRequests).toHaveLength(1);
      expect(result.associations).toHaveLength(1);
      expect(result.associations[0].attribution).toBe("confirmed");
      expect(result.pullRequests[0].repositoryFullName).toBe(repository);
      expect(["draft", "open"]).toContain(result.pullRequests[0].state);
      pullRequestUrls.push(result.pullRequests[0].url);

      execFileSync(git, ["checkout", defaultBranch], { cwd: checkout, stdio: "ignore" });
      execFileSync(git, ["checkout", "-b", secondBranch], { cwd: checkout, stdio: "ignore" });
      mkdirSync(join(checkout, ".agent-canvas-acceptance"), { recursive: true });
      writeFileSync(
        join(checkout, ".agent-canvas-acceptance", `${testId}-second.txt`),
        `Agent Canvas second pull request acceptance ${testId}\n`,
      );
      execFileSync(git, ["add", ".agent-canvas-acceptance"], { cwd: checkout });
      execFileSync(git, ["commit", "-m", secondTitle], { cwd: checkout, stdio: "ignore" });
      execFileSync(git, ["push", "-u", "origin", secondBranch], {
        cwd: checkout,
        stdio: "ignore",
      });
      provider.sendTurn(
        binding,
        `Use your command execution tool to run exactly this command and no other GitHub command:\n\ngh pr create --repo ${repository} --base ${defaultBranch} --head ${secondBranch} --title "${secondTitle}" --body "Second disposable Agent Canvas live acceptance PR."\n\nAfter it succeeds, reply with exactly: created`,
      );
      expect(
        await waitFor(
          () => events.filter((event) => event.type === "turn_finished").length >= 2,
          120_000,
        ),
      ).toBe(true);
      await service.reconcileNow();
      const multiple = service.sessionPullRequests(session.id);
      expect(multiple.pullRequests).toHaveLength(2);
      expect(multiple.associations).toHaveLength(2);
      pullRequestUrls.push(
        ...multiple.pullRequests
          .map((pullRequest) => pullRequest.url)
          .filter((url) => !pullRequestUrls.includes(url)),
      );

      for (const url of pullRequestUrls) {
        execFileSync(gh, ["pr", "close", url, "--delete-branch"], { stdio: "ignore" });
      }
      const closed = await waitFor(async () => {
        const refreshed = await service.refreshSession(session.id);
        return (
          refreshed.pullRequests.length === 2 &&
          refreshed.pullRequests.every((pullRequest) => pullRequest.state === "closed")
        );
      }, 20_000);
      expect(closed).toBe(true);
      console.info(
        `[github-pr live acceptance] harness=codex-app-server urls=${pullRequestUrls.join(",")} detected=true multiple=true closed=true`,
      );
      await provider.stopSession(binding);
      binding = undefined;
      db.close();
    } finally {
      if (provider && binding) await provider.stopSession(binding);
      for (const candidateBranch of [branch, secondBranch]) {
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
              candidateBranch,
              "--json",
              "url",
              "--jq",
              ".[0].url // empty",
            ],
            { encoding: "utf8" },
          ).trim();
          if (openUrl) {
            execFileSync(gh, ["pr", "close", openUrl, "--delete-branch"], { stdio: "ignore" });
          } else {
            execFileSync(git, ["push", "origin", "--delete", candidateBranch], {
              cwd: checkout,
              stdio: "ignore",
            });
          }
        } catch {
          // The branch may never have been pushed or may already be deleted.
        }
      }
      rmSync(directory, { recursive: true, force: true });
    }
  },
  180_000,
);
