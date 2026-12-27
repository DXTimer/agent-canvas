import {
  PROVIDER_PROFILES_CAPABILITY,
  claudeProfileKey,
  type ClaudeObservation,
  type ClaudeProfileFailure,
  type ClaudeProfileSnapshot,
  type HostRecord,
  type ProviderInstanceRecord,
} from "@agent-canvas/shared";

/** Presentation aliases use the owning host's credential namespace, never an email. */
export function sharedClaudeProfileLabels(
  instance: ProviderInstanceRecord,
  instances: ProviderInstanceRecord[],
  snapshots: Record<string, ClaudeProfileSnapshot>,
) {
  const current = snapshots[claudeProfileKey({ hostId: instance.hostId, instanceId: instance.id })];
  if (!current || instance.kind !== "claude-code") return [];
  return instances
    .filter(
      (other) =>
        other.hostId === instance.hostId &&
        other.id !== instance.id &&
        other.kind === "claude-code" &&
        snapshots[claudeProfileKey({ hostId: other.hostId, instanceId: other.id })]?.identity
          .credentialScopeKey === current.identity.credentialScopeKey,
    )
    .map((other) => other.label);
}

/** Presentation policy only: no credential resolution or provider effects. */
export function profileHostAccess(host?: HostRecord) {
  const supported =
    host?.capabilities.some(
      (c) =>
        c.id === PROVIDER_PROFILES_CAPABILITY &&
        c.available &&
        (!c.values || c.values.includes("1")),
    ) === true;
  const reason = !supported
    ? "Update the owning daemon to manage profiles and check accounts."
    : host?.status !== "online"
      ? "The owning host is offline."
      : host.pairing?.readOnly || (host.access !== undefined && host.access !== "owner")
        ? "This host is read-only for profile management and account checks."
        : undefined;
  return { supported, writable: !reason, reason };
}

export function ageProfileObservation<T>(
  observation: ClaudeObservation<T>,
  now: number,
): ClaudeObservation<T> {
  return observation.state === "current" && Date.parse(observation.validUntil) <= now
    ? { ...observation, state: "stale" }
    : observation;
}

export function accountPresentation(snapshot: ClaudeProfileSnapshot | undefined, now: number) {
  const observation = snapshot
    ? ageProfileObservation(snapshot.account, now)
    : { state: "unknown" as const };
  const measured = observation.state === "current" || observation.state === "stale";
  const value = measured ? observation.value : undefined;
  const identity = value?.email ?? value?.organizationName ?? "Identity not reported";
  const mode =
    value?.authMode === "subscription"
      ? value.subscriptionType
        ? /^claude\b/i.test(value.subscriptionType)
          ? value.subscriptionType
          : `Claude ${value.subscriptionType}`
        : "Claude subscription"
      : value?.authMode === "api"
        ? "API credentials"
        : value?.authMode === "cloud"
          ? "Cloud provider"
          : value?.authMode === "gateway"
            ? "Gateway"
            : "Authentication not confirmed";
  const login =
    value?.loginState === "authenticated"
      ? "Signed in"
      : value?.loginState === "unauthenticated"
        ? "Login required"
        : "Login not confirmed";
  return {
    observation,
    value,
    identity,
    mode,
    label:
      observation.state === "unknown"
        ? "Account not checked"
        : observation.state === "unavailable"
          ? "Account unavailable"
          : `${login}${observation.state === "stale" ? " · stale" : ""}`,
    verified: observation.state === "current" && value?.loginState === "authenticated",
  };
}

export function profileFailureMessage(failure?: ClaudeProfileFailure) {
  if (!failure) return "The account status request failed. Try again on the owning host.";
  const messages: Record<ClaudeProfileFailure["code"], string> = {
    invalid_configuration: "Review this profile’s configuration.",
    configuration_conflict:
      "Subscription login conflicts with effective API, gateway, or cloud settings. Review the profile and workspace environment.",
    login_required:
      "Sign in to Claude on this profile’s owning host, then check the account again.",
    provider_unavailable:
      "Claude could not report status on the owning host. Check its executable and connection, then retry.",
    busy: "Another account operation is in progress. Try again shortly.",
    identity_changed: "The profile or login changed during the check. Check the account again.",
    cancelled: "Account check cancelled.",
    unsupported: "Update the owning daemon to check Claude accounts.",
    forbidden: "Account checks require profile management access on the owning host.",
    not_found: "The profile or its owning host is unavailable. Reload the profile list.",
  };
  return messages[failure.code];
}

/** Quote data as a single POSIX argument; never interpolate credentials or env. */
export const quoteProfileShellArgument = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;

export function claudeLoginGuidance(
  snapshot?: ClaudeProfileSnapshot,
  shell: "posix" | "powershell" = "posix",
) {
  if (!snapshot) return undefined;
  const account = snapshot.account;
  if (
    (account.state === "current" || account.state === "stale") &&
    ["api", "cloud", "gateway"].includes(account.value.authMode)
  )
    return undefined;
  const { identity, cwd } = snapshot;
  // Configured env can contain auth overrides that cannot safely be copied to a
  // terminal. Require subscription intent or a current native observation.
  if (
    (identity.authMode !== "subscription" &&
      !(account.state === "current" && account.value.authMode === "subscription")) ||
    /[\0\r\n]/.test(cwd + (identity.executable ?? "") + identity.configDirectory)
  )
    return undefined;
  const q =
    shell === "powershell"
      ? (value: string) => `'${value.replaceAll("'", "''")}'`
      : quoteProfileShellArgument;
  const launch = `env ${
    identity.configDirectoryOverride
      ? q(`CLAUDE_CONFIG_DIR=${identity.configDirectory}`)
      : "-u CLAUDE_CONFIG_DIR"
  } ${q(identity.executable ?? "claude")} auth login`;
  return shell === "powershell"
    ? `Set-Location -LiteralPath ${q(cwd)} -ErrorAction Stop; & ${launch}`
    : `cd ${q(cwd)} && ${launch}`;
}

export type ClaudeProfileFields = {
  homePath: string;
  command: string;
  authMode: "subscription" | "configured";
};
export function claudeProfileFields(config: Record<string, unknown>): ClaudeProfileFields {
  return {
    homePath: typeof config.homePath === "string" ? config.homePath : "",
    command:
      typeof config.command === "string"
        ? config.command
        : typeof config.binPath === "string"
          ? config.binPath
          : "",
    authMode: config.authMode === "subscription" ? "subscription" : "configured",
  };
}
export function withClaudeProfileFields(
  config: Record<string, unknown>,
  fields: ClaudeProfileFields,
) {
  const next = { ...config };
  // Clearing typed fields must remove legacy aliases too, rather than exposing
  // a hidden JSON value that silently overrides the visible form.
  delete next.homePath;
  delete next.command;
  delete next.binPath;
  if (fields.homePath.trim()) next.homePath = fields.homePath.trim();
  if (fields.command.trim()) next.command = fields.command.trim();
  next.authMode = fields.authMode;
  return next;
}
