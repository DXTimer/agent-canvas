/**
 * Plain words for the Library's internal values. Transport names, hashes,
 * setup states and placement statuses never reach the page as raw tokens.
 */

export function mcpTransportLabel(transport: string) {
  if (transport === "stdio") return "Local command";
  if (transport === "http") return "Remote (HTTP)";
  if (transport === "sse") return "Remote (streaming)";
  return transport;
}

/** "v1.4.0" for a real version; nothing for a content hash. */
export function libraryVersionLabel(version: string | undefined) {
  return version && /^\d+\.\d+/.test(version) ? `v${version}` : "";
}

export function harnessLabel(harness: string) {
  if (harness === "claude") return "Claude Code";
  if (harness === "codex") return "Codex";
  if (harness === "gemini") return "Gemini";
  if (harness === "cursor") return "Cursor";
  return harness;
}

export function setupStatusLabel(status: string) {
  if (status === "applied") return "Applied";
  if (status === "drift") return "Changed on the host since";
  if (status === "draft") return "Not applied yet";
  return status;
}

export function placementStatusLabel(status: string) {
  if (status === "active") return "On";
  if (status === "disabled") return "Turned off";
  if (status === "yanked") return "Removed";
  if (status === "invalid") return "Broken";
  return status;
}

/** What applying a bundle will do to one item on the host. */
export function changeActionLabel(action: string) {
  if (action === "add") return "Will add";
  if (action === "remove") return "Will remove";
  if (action === "keep") return "Already there";
  if (action === "conflict") return "Different copy on the host";
  if (action === "missing") return "Can't install yet";
  return action;
}

/** The daemon's reason for a change, in words, with hosts by name. */
export function changeReasonLabel(
  reason: string | undefined,
  hostName: (hostId: string) => string,
) {
  if (!reason) return "";
  if (reason === "Skill asset missing" || reason === "MCP asset missing")
    return "No longer in the Library";
  const bind = /^Bind on ([^:]+): (.*)$/.exec(reason);
  if (bind) {
    const slots = bind[2]!
      .split(",")
      .map((slot) => slot.trim().replace(/^(env|header|config):/, ""))
      .join(", ");
    return `Set its secrets for ${hostName(bind[1]!)} first: ${slots}`;
  }
  return reason;
}

export function readinessLabel(state: string | undefined, missing: number) {
  if (state === "missing_secrets") return `Needs ${missing} secret${missing === 1 ? "" : "s"}`;
  return "Ready";
}

export function itemCountLabel(skills: number, mcps: number) {
  const parts = [
    skills ? `${skills} skill${skills === 1 ? "" : "s"}` : "",
    mcps ? `${mcps} MCP server${mcps === 1 ? "" : "s"}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : "Empty";
}

/** The swatches a bundle's color is picked from. */
export const BUNDLE_COLORS = [
  "#4493f8",
  "#3fb950",
  "#d29922",
  "#db6d28",
  "#f85149",
  "#a371f7",
  "#db61a2",
  "#8b949e",
] as const;
