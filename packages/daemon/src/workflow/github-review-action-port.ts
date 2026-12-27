import type { PullRequestSnapshotPort } from "./review-actions";
import type { PullRequestCheckV1, PullRequestFileV1 } from "./review-action-contracts";
import type { GitHubWorkflowTriggerBinding } from "./github-trigger-adapter";

const RESPONSE_LIMIT_BYTES = 8 * 1_024 * 1_024;
const FILE_LIMIT = 1_000;
const CHECK_LIMIT = 500;

type ResolveBinding = (
  integrationId: string,
) => GitHubWorkflowTriggerBinding | Promise<GitHubWorkflowTriggerBinding>;
type Fetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

function apiBase(binding: GitHubWorkflowTriggerBinding) {
  return binding.githubHost === "github.com"
    ? "https://api.github.com"
    : `https://${binding.githubHost}/api/v3`;
}

async function readJson(response: Response, label: string): Promise<unknown> {
  const body = await response.arrayBuffer();
  if (body.byteLength > RESPONSE_LIMIT_BYTES) {
    throw new Error(`${label} exceeded the installed response byte limit.`);
  }
  if (!response.ok) {
    throw new Error(`${label} failed with GitHub status ${response.status}.`);
  }
  try {
    return JSON.parse(Buffer.from(body).toString("utf8"));
  } catch {
    throw new Error(`${label} returned malformed JSON.`);
  }
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} returned an invalid object.`);
  }
  return value as Record<string, unknown>;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} returned an invalid list.`);
  return value;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || !value) throw new Error(`${label} is missing.`);
  return value;
}

function integer(value: unknown, label: string): number {
  if (!Number.isInteger(value)) throw new Error(`${label} is invalid.`);
  return Number(value);
}

function fileStatus(value: unknown): PullRequestFileV1["status"] {
  if (value === "added" || value === "modified" || value === "removed" || value === "renamed") {
    return value;
  }
  throw new Error("GitHub returned an unsupported pull-request file status.");
}

function checkState(value: Record<string, unknown>): PullRequestCheckV1["state"] {
  if (value.status !== "completed") return "pending";
  if (value.conclusion === "success" || value.conclusion === "neutral") return "passed";
  if (value.conclusion === "cancelled" || value.conclusion === "skipped") return "cancelled";
  if (
    value.conclusion === "failure" ||
    value.conclusion === "timed_out" ||
    value.conclusion === "action_required" ||
    value.conclusion === "stale"
  ) {
    return "failed";
  }
  return "unknown";
}

function statusState(value: unknown): PullRequestCheckV1["state"] {
  if (value === "success") return "passed";
  if (value === "failure" || value === "error") return "failed";
  if (value === "pending") return "pending";
  return "unknown";
}

export function createGitHubReviewSnapshotPort({
  resolveBinding,
  fetchImpl = fetch,
  now = () => new Date().toISOString(),
}: {
  resolveBinding: ResolveBinding;
  fetchImpl?: Fetch;
  now?: () => string;
}): PullRequestSnapshotPort {
  const request = async (
    binding: GitHubWorkflowTriggerBinding,
    path: string,
    label: string,
  ): Promise<unknown> =>
    await readJson(
      await fetchImpl(`${apiBase(binding)}${path}`, {
        headers: {
          accept: "application/vnd.github+json",
          authorization: `Bearer ${binding.token}`,
          "user-agent": "agent-canvas/workflow-review-actions",
          "x-github-api-version": "2022-11-28",
        },
        signal: AbortSignal.timeout(15_000),
      }),
      label,
    );

  return {
    snapshot: async ({ integrationId, repositoryId, pullRequestNumber }) => {
      const binding = await resolveBinding(integrationId);
      if (binding.repositoryId !== repositoryId) {
        throw new Error("GitHub review request is outside the configured repository binding.");
      }
      const [owner, repository] = binding.repositoryFullName.split("/", 2);
      if (!owner || !repository) throw new Error("Configured GitHub repository is malformed.");
      const repositoryPath = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}`;
      const pull = record(
        await request(
          binding,
          `${repositoryPath}/pulls/${pullRequestNumber}`,
          "GitHub pull request",
        ),
        "GitHub pull request",
      );
      const base = record(pull.base, "GitHub pull request base");
      const head = record(pull.head, "GitHub pull request head");
      const baseRepository = record(base.repo, "GitHub pull request base repository");
      if (
        integer(pull.number, "GitHub pull request number") !== pullRequestNumber ||
        String(baseRepository.id) !== binding.repositoryId ||
        baseRepository.full_name !== binding.repositoryFullName
      ) {
        throw new Error("GitHub pull request does not match the configured repository binding.");
      }

      const changedFiles = integer(pull.changed_files, "GitHub changed-file count");
      const files: PullRequestFileV1[] = [];
      for (
        let page = 1;
        page <= Math.ceil(FILE_LIMIT / 100) && files.length < changedFiles;
        page += 1
      ) {
        const values = array(
          await request(
            binding,
            `${repositoryPath}/pulls/${pullRequestNumber}/files?per_page=100&page=${page}`,
            "GitHub pull-request files",
          ),
          "GitHub pull-request files",
        );
        files.push(
          ...values.map((value) => {
            const item = record(value, "GitHub pull-request file");
            return {
              path: string(item.filename, "GitHub pull-request file path"),
              status: fileStatus(item.status),
              ...(typeof item.previous_filename === "string"
                ? { previousPath: item.previous_filename }
                : {}),
              additions: integer(item.additions, "GitHub file additions"),
              deletions: integer(item.deletions, "GitHub file deletions"),
            };
          }),
        );
        if (values.length < 100) break;
      }

      const headSha = string(head.sha, "GitHub pull request head SHA");
      const checkResponse = record(
        await request(
          binding,
          `${repositoryPath}/commits/${encodeURIComponent(headSha)}/check-runs?per_page=${CHECK_LIMIT}`,
          "GitHub check runs",
        ),
        "GitHub check runs",
      );
      const checkRuns = array(checkResponse.check_runs, "GitHub check runs");
      const statusResponse = record(
        await request(
          binding,
          `${repositoryPath}/commits/${encodeURIComponent(headSha)}/status?per_page=${CHECK_LIMIT}`,
          "GitHub commit statuses",
        ),
        "GitHub commit statuses",
      );
      const statuses = array(statusResponse.statuses, "GitHub commit statuses");

      const baseRef = string(base.ref, "GitHub pull request base ref");
      const branch = record(
        await request(
          binding,
          `${repositoryPath}/branches/${encodeURIComponent(baseRef)}`,
          "GitHub base branch",
        ),
        "GitHub base branch",
      );
      let required = new Set<string>();
      let requiredKnown = branch.protected === false;
      if (branch.protected === true) {
        try {
          const requiredResponse = record(
            await request(
              binding,
              `${repositoryPath}/branches/${encodeURIComponent(baseRef)}/protection/required_status_checks`,
              "GitHub required status checks",
            ),
            "GitHub required status checks",
          );
          required = new Set([
            ...array(requiredResponse.contexts ?? [], "GitHub required status contexts").map(
              String,
            ),
            ...array(requiredResponse.checks ?? [], "GitHub required checks").map((value) =>
              string(record(value, "GitHub required check").context, "GitHub required check name"),
            ),
          ]);
          requiredKnown = true;
        } catch {
          requiredKnown = false;
        }
      }
      const checks: PullRequestCheckV1[] = [
        ...checkRuns.map((value) => {
          const item = record(value, "GitHub check run");
          const name = string(item.name, "GitHub check-run name");
          return { name, state: checkState(item), required: required.has(name) };
        }),
        ...statuses.map((value) => {
          const item = record(value, "GitHub commit status");
          const name = string(item.context, "GitHub status context");
          return { name, state: statusState(item.state), required: required.has(name) };
        }),
      ].slice(0, CHECK_LIMIT);

      return {
        version: 1,
        integrationId,
        repositoryId,
        repositoryIdentity: `https://${binding.githubHost}/${binding.repositoryFullName}.git`,
        pullRequestNumber,
        title: string(pull.title, "GitHub pull request title"),
        url: string(pull.html_url, "GitHub pull request URL"),
        state: pull.state === "open" ? "open" : "closed",
        draft: pull.draft === true,
        baseSha: string(base.sha, "GitHub pull request base SHA"),
        headSha,
        files,
        checks,
        filesComplete: files.length === changedFiles,
        checksComplete:
          requiredKnown &&
          checkRuns.length === integer(checkResponse.total_count, "GitHub check-run count") &&
          statuses.length === integer(statusResponse.total_count, "GitHub status count") &&
          checkRuns.length + statuses.length <= CHECK_LIMIT,
        observedAt: now(),
        provenance: {
          adapterId: "github.workflow-review.read-only",
          adapterVersion: 1,
          installationBindingId: binding.bindingId,
        },
      };
    },
  };
}
