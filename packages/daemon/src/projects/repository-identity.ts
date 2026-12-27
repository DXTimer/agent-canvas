function repositoryPath(value: string) {
  return value.replace(/^\/+|\/+$/gu, "").replace(/\.git$/iu, "");
}

function canonicalRemote(host: string, path: string) {
  if (!host) return undefined;
  const normalizedPath = repositoryPath(path);
  return normalizedPath ? `https://${host.toLowerCase()}/${normalizedPath}.git` : undefined;
}

function schemeLessRemote(remote: string) {
  const match = remote.match(/^([^/:\\\s]+)\/(.+)$/u);
  if (!match) return undefined;
  const host = match[1];
  if (host.startsWith(".") || host.endsWith(".")) return undefined;
  if (host !== "localhost" && !host.includes(".")) return undefined;
  return canonicalRemote(host, match[2]);
}

/**
 * Returns a transport-independent identity for a Git remote while leaving the
 * original remote available for clone and fetch operations.
 */
export function canonicalRepositoryIdentity(remote: string): string {
  const trimmed = remote.trim();
  if (/^[a-z]:/iu.test(trimmed)) return trimmed;

  if (!trimmed.includes("://")) {
    const scpLike = trimmed.match(/^(?:[^@\s/]+@)?([^:/\s]+):(.+)$/u);
    if (scpLike) {
      const canonical = canonicalRemote(scpLike[1], scpLike[2]);
      if (canonical) return canonical;
    }

    const canonical = schemeLessRemote(trimmed);
    if (canonical) return canonical;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "file:") return trimmed;
    const canonical = canonicalRemote(parsed.host, parsed.pathname);
    if (canonical) return canonical;
  } catch {
    // Preserve unrecognized remote forms as stable identities.
  }

  return trimmed;
}
