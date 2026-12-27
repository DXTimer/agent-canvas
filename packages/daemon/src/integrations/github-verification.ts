import type { IntegrationInstanceRecord } from "@agent-canvas/shared";

/** Repository scope already selected by the connection, never by a webhook request. */
export function githubWebhookCollectionUrl(instance: Pick<IntegrationInstanceRecord, "config">) {
  const { githubHost, repositoryFullName } = instance.config;
  if (
    typeof githubHost !== "string" ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(githubHost) ||
    typeof repositoryFullName !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repositoryFullName)
  )
    throw new Error("GitHub repository identity is invalid.");
  const base =
    githubHost === "github.com" ? "https://api.github.com" : `https://${githubHost}/api/v3`;
  return `${base}/repos/${repositoryFullName}/hooks`;
}

/** Read-only provider proof. A successful read never claims release/webhook write permission. */
export async function verifyGitHubRepositoryCredential(
  instance: Pick<IntegrationInstanceRecord, "config">,
  token: string,
  releaseAutomation: boolean,
  request: typeof fetch = fetch,
) {
  const { githubHost, repositoryId, repositoryFullName } = instance.config;
  if (
    typeof githubHost !== "string" ||
    !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(githubHost) ||
    typeof repositoryId !== "string" ||
    !/^[1-9][0-9]*$/.test(repositoryId) ||
    typeof repositoryFullName !== "string" ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repositoryFullName)
  )
    throw new Error("GitHub repository identity is invalid.");
  const api =
    githubHost === "github.com" ? "https://api.github.com" : `https://${githubHost}/api/v3`;
  const get = async (path: string) => {
    const response = await request(`${api}${path}`, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(15_000),
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
    });
    if (!response.ok)
      throw new Error(`GitHub credential read check failed (HTTP ${response.status}).`);
    return response.json();
  };
  const user = await get("/user");
  const repoPath = `/repos/${repositoryFullName}`;
  const repository = await get(repoPath);
  if (
    String(repository.id) !== repositoryId ||
    typeof repository.full_name !== "string" ||
    repository.full_name.toLowerCase() !== repositoryFullName.toLowerCase() ||
    typeof user.login !== "string" ||
    !/^[A-Za-z0-9-]+$/.test(user.login)
  )
    throw new Error("GitHub returned a different account or repository identity.");
  const pulls = await get(`${repoPath}/pulls?state=closed&per_page=1`);
  if (!Array.isArray(pulls)) throw new Error("GitHub returned invalid pull-request metadata.");
  if (releaseAutomation) {
    const releases = await get(`${repoPath}/releases?per_page=1`);
    const hooks = await get(`${repoPath}/hooks?per_page=1`);
    if (!Array.isArray(releases) || !Array.isArray(hooks))
      throw new Error("GitHub returned invalid release or webhook metadata.");
  }
  return {
    subject: { githubHost, repositoryId, repositoryFullName },
    detail:
      `GitHub read access verified as ${user.login} for ${repositoryFullName}.` +
      (releaseAutomation
        ? " Release and webhook write permissions remain unverified until those operations execute."
        : ""),
  };
}
