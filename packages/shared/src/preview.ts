/**
 * Preview environments — the isolated database, cache index, ports and
 * services belonging to one worktree context.
 *
 * See docs/specs/preview-environment-spec.md. Two invariants shape this file:
 *
 * 1. Agent Canvas OBSERVES. `penv` owns ids, allocation, the ledger, locking
 *    and teardown ordering; the repo owns its `.preview/*.sh` scripts. Nothing
 *    here is authored by the daemon, and none of it is persisted — every
 *    `PreviewEnvironment` is derived on read from the ledger, `.env.preview`,
 *    and a liveness probe.
 * 2. `.env.preview` carries plaintext credentials. `label` is the display-safe
 *    projection and is what the UI renders; `value` is the full string and
 *    crosses to the client only for an explicit copy/reveal.
 */

/** What kind of thing an env allocated. Deliberately coarse — see `classifyPreviewResource`. */
export type PreviewResourceKind =
  | "postgres"
  | "redis"
  | "mongodb"
  | "sqlite"
  | "port"
  | "url"
  | "path"
  | "value";

export type PreviewResource = {
  kind: PreviewResourceKind;
  /** Env var name (`DATABASE_URL`), or ledger allocation name (`redis-app`). */
  key: string;
  /** Display-safe rendering with any credentials masked. Safe to log and render. */
  label: string;
  /** The full, unmasked value. Served only for copy/reveal. */
  value: string;
};

/**
 * Service status.
 *
 * `not_started` is load-bearing and must not be collapsed into `dead`:
 * `overmind status` lists only the processes that were actually launched, so a
 * stack started with `-l lean` omits its async group entirely. Without this
 * state, "web and api up, workers not" renders as all-green.
 */
export type PreviewServiceStatus = "running" | "dead" | "not_started" | "unknown";

export type PreviewService = {
  /** From the Procfile when supervised, else the port's allocation name. */
  name: string;
  status: PreviewServiceStatus;
  port?: number;
  /** Present when the service holds a port, so the UI can link straight to it. */
  url?: string;
  checkedAt: string;
};

/**
 * How service liveness was determined. `none` means the env is provisioned but
 * exposes no way to tell — neither a supervisor socket nor an allocated port.
 */
export type PreviewServiceSource = "supervisor" | "ports" | "none";

/**
 * `not_provisioned` — a worktree context whose repo has `.preview/provision.sh`
 * but no ledger record. `orphaned` — a ledger record whose worktree is gone.
 */
export type PreviewEnvironmentStatus = "provisioned" | "not_provisioned" | "orphaned";

/** A dangling resource the ledger alone cannot clean up. */
export type PreviewLeak =
  | { kind: "orphaned_worktree"; detail: string; destroyable: boolean }
  | { kind: "stale_supervisor_socket"; detail: string; socketPath: string };

export type PreviewEnvironment = {
  /** The penv env id. Stable across branch renames — it is anchored to the path. */
  penvId: string;
  /** Absent for an env whose worktree Agent Canvas does not track as a context. */
  contextId?: string;
  hostId: string;
  /** Git toplevel of the worktree. The join key: `realpath(context.path) === repoRoot`. */
  repoRoot: string;
  branch: string | null;
  status: PreviewEnvironmentStatus;
  resources: PreviewResource[];
  services: PreviewService[];
  serviceSource: PreviewServiceSource;
  /** Running services, and the total the env expects. Precomputed so the UI does not. */
  up: number;
  total: number;
  leaks: PreviewLeak[];
  envFilePath: string;
  createdAt: string;
  updatedAt: string;
};

export type PreviewEnvironmentResponse = {
  /** Absent when the context is not a worktree, or its repo has no `.preview/`. */
  environment?: PreviewEnvironment;
};

export type PreviewEnvironmentListResponse = {
  environments: PreviewEnvironment[];
  /** False when `penv` is not installed — the UI says so rather than showing an empty list. */
  available: boolean;
};

export type DestroyPreviewEnvironmentResponse = {
  penvId: string;
  destroyed: boolean;
  /** `penv destroy` output, surfaced verbatim on failure. */
  detail?: string;
};

/**
 * Mask credentials in a URL for display. Returns the input unchanged when it is
 * not a URL or carries no password, so it is safe to call on any value.
 *
 * Hand-rolled rather than via `new URL()`: the values here include shapes that
 * URL parses lossily (`redis://h:6379/7` keeps its path, but reserializing
 * normalizes away the exact text the user wants to recognize), and a display
 * label should never differ from the real value by more than the mask.
 */
export function maskPreviewCredentials(value: string): string {
  // Matches the whole userinfo segment, with or without a password. A URL whose
  // userinfo IS the secret — `https://<token>@sentry.io/42`, a PAT in a git
  // remote — carries no colon, and a user:password-only rule renders it in
  // full under a label documented as safe to log.
  return value.replace(
    /^([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/iu,
    (_match, scheme: string, userinfo: string) => {
      const separator = userinfo.indexOf(":");
      // `user:password` keeps the user, which is identifying and not secret.
      if (separator > 0) return `${scheme}${userinfo.slice(0, separator)}:***@`;
      return `${scheme}***@`;
    },
  );
}

/**
 * Keys whose whole value is a secret.
 *
 * `maskPreviewCredentials` only fires on `scheme://user:pass@`, so a bare
 * secret assigned to a secret-named key would otherwise reach the UI in the
 * clear — `.env.preview` files routinely carry `DATABASE_PASSWORD=<literal>`.
 * Matching on the key is unavoidable here; there is nothing in the value's
 * shape that distinguishes a password from any other short string.
 */
// WEBHOOK_URL is included deliberately: a webhook URL is a bearer credential —
// anyone holding it can post as you — even though it looks like an ordinary URL.
const SECRET_KEY = /(PASSWORD|PASSWD|_PASS|SECRET|TOKEN|CREDENTIAL|PRIVATE_KEY|_KEY|WEBHOOK_URL)$/u;

export function isSecretPreviewKey(key: string): boolean {
  return SECRET_KEY.test(key.toUpperCase());
}

/**
 * The display-safe rendering of one entry. Never returns the raw secret; the
 * full value stays on `PreviewResource.value`, behind an explicit reveal.
 */
export function previewResourceLabel(key: string, value: string): string {
  if (isSecretPreviewKey(key)) return value.length === 0 ? "" : "***";
  return maskPreviewCredentials(value);
}

const SCHEME_KINDS: ReadonlyArray<readonly [RegExp, PreviewResourceKind]> = [
  [/^postgres(ql)?:\/\//iu, "postgres"],
  [/^redis(s)?:\/\//iu, "redis"],
  [/^mongodb(\+srv)?:\/\//iu, "mongodb"],
  [/^sqlite:/iu, "sqlite"],
  [/^[a-z][a-z0-9+.-]*:\/\//iu, "url"],
];

/**
 * Classify one `.env.preview` entry.
 *
 * Intentionally small. This is a display aid, not a parser for arbitrary
 * configuration — anything it cannot place confidently becomes `value`, which
 * renders fine. `pathExists` is injected so the classifier stays pure and
 * testable; callers on the daemon pass an fs check.
 */
export function classifyPreviewResource(
  key: string,
  value: string,
  pathExists: (candidate: string) => boolean,
): PreviewResource {
  const trimmed = value.trim();
  const base = { key, value: trimmed, label: previewResourceLabel(key, trimmed) };

  for (const [pattern, kind] of SCHEME_KINDS) {
    if (pattern.test(trimmed)) return { ...base, kind };
  }
  // A bare integer under a *_PORT key is a port; the same integer under any
  // other key is just a number and must not be linkified.
  if (/(^|_)PORT$/u.test(key) && /^\d{1,5}$/u.test(trimmed)) {
    return { ...base, kind: "port" };
  }
  // Only absolute paths that actually exist. A non-existent absolute path is
  // far more likely to be a name or a template than a real directory.
  if (trimmed.startsWith("/") && pathExists(trimmed)) {
    return {
      ...base,
      kind: trimmed.endsWith(".db") || trimmed.endsWith(".sqlite") ? "sqlite" : "path",
    };
  }
  return { ...base, kind: "value" };
}

/** Ordering for display: the things you act on first, then the rest. */
const RESOURCE_KIND_ORDER: Record<PreviewResourceKind, number> = {
  postgres: 0,
  mongodb: 1,
  redis: 2,
  sqlite: 3,
  port: 4,
  url: 5,
  path: 6,
  value: 7,
};

export function sortPreviewResources(resources: PreviewResource[]): PreviewResource[] {
  return [...resources].sort(
    (a, b) =>
      RESOURCE_KIND_ORDER[a.kind] - RESOURCE_KIND_ORDER[b.kind] || a.key.localeCompare(b.key),
  );
}

/**
 * Order the two provenances: what penv's ledger allocated, then what the repo's
 * `.env.preview` wired up. The grouping IS the provenance signal, which is why
 * there is no `source` field — position carries it, and the ledger rows are the
 * authoritative ones a reader wants first.
 */
export function orderPreviewResources(
  fromLedger: PreviewResource[],
  fromEnvFile: PreviewResource[],
): PreviewResource[] {
  return [...sortPreviewResources(fromLedger), ...sortPreviewResources(fromEnvFile)];
}

/** `up` counts only `running`; `total` is every service the env expects to have. */
export function summarizePreviewServices(services: PreviewService[]): {
  up: number;
  total: number;
} {
  return {
    up: services.filter((service) => service.status === "running").length,
    total: services.length,
  };
}
