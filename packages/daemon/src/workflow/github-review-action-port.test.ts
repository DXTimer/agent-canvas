import { describe, expect, test } from "bun:test";
import { createGitHubReviewSnapshotPort } from "./github-review-action-port";

const binding = {
  integrationId: "github-agent-canvas",
  bindingId: "binding-1",
  githubHost: "github.com",
  repositoryId: "1234",
  repositoryFullName: "DXTimer/agent-canvas",
  token: "provider-token",
  webhookSecret: "provider-webhook-secret",
};

function json(value: unknown) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

describe("GitHub review snapshot port", () => {
  test("reads an exact bound pull request without exposing its credential", async () => {
    const requests: Array<{ url: string; authorization: string | null }> = [];
    const port = createGitHubReviewSnapshotPort({
      resolveBinding: () => binding,
      now: () => "2026-09-09T12:00:00.000Z",
      fetchImpl: async (input, init) => {
        const url = String(input);
        requests.push({
          url,
          authorization: new Headers(init?.headers).get("authorization"),
        });
        if (url.endsWith("/pulls/20")) {
          return json({
            number: 20,
            title: "Historical review fixture",
            html_url: "https://github.com/DXTimer/agent-canvas/pull/20",
            state: "closed",
            draft: false,
            changed_files: 1,
            base: {
              ref: "main",
              sha: "a".repeat(40),
              repo: { id: 1234, full_name: "DXTimer/agent-canvas" },
            },
            head: { sha: "b".repeat(40) },
          });
        }
        if (url.includes("/pulls/20/files")) {
          return json([
            {
              filename: "packages/daemon/src/index.ts",
              status: "modified",
              additions: 3,
              deletions: 1,
            },
          ]);
        }
        if (url.includes("/check-runs")) {
          return json({
            total_count: 1,
            check_runs: [{ name: "test", status: "completed", conclusion: "success" }],
          });
        }
        if (url.includes("/status?")) return json({ total_count: 0, statuses: [] });
        if (url.endsWith("/branches/main")) return json({ protected: false });
        throw new Error(`Unexpected request: ${url}`);
      },
    });

    const snapshot = await port.snapshot({
      integrationId: binding.integrationId,
      repositoryId: binding.repositoryId,
      pullRequestNumber: 20,
    });
    expect(snapshot).toMatchObject({
      integrationId: binding.integrationId,
      repositoryId: binding.repositoryId,
      repositoryIdentity: "https://github.com/DXTimer/agent-canvas.git",
      pullRequestNumber: 20,
      state: "closed",
      filesComplete: true,
      checksComplete: true,
      provenance: {
        adapterId: "github.workflow-review.read-only",
        adapterVersion: 1,
        installationBindingId: binding.bindingId,
      },
    });
    expect(snapshot.checks).toEqual([{ name: "test", state: "passed", required: false }]);
    expect(requests).toHaveLength(5);
    expect(requests.every((request) => request.authorization === "Bearer provider-token")).toBe(
      true,
    );
    expect(JSON.stringify(snapshot)).not.toContain(binding.token);
  });

  test("rejects a repository outside the stored binding before provider access", async () => {
    let fetched = false;
    const port = createGitHubReviewSnapshotPort({
      resolveBinding: () => binding,
      fetchImpl: async () => {
        fetched = true;
        return json({});
      },
    });
    await expect(
      port.snapshot({
        integrationId: binding.integrationId,
        repositoryId: "9999",
        pullRequestNumber: 20,
      }),
    ).rejects.toThrow("outside the configured repository binding");
    expect(fetched).toBe(false);
  });
});
