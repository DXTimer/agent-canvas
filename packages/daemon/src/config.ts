import { chmodSync, existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export const daemonVersion = "0.1.0-phase1";
export const port = Number(process.env.AGENT_CANVAS_DAEMON_PORT ?? 43187);
export const bindHost = process.env.AGENT_CANVAS_DAEMON_HOST ?? "127.0.0.1";
export const repoRoot = resolve(process.cwd());
export const dataDir = resolve(
  process.env.AGENT_CANVAS_DATA_DIR ?? join(repoRoot, "data", "agent-canvas"),
);
export const rawEventDir = join(dataDir, "raw-events");
export const runtimeDir = join(dataDir, "runtime");
export const contentDir = join(dataDir, "content");
export const materializationDir = join(dataDir, "materializations");
/**
 * Conductor sessions run in daemon-owned workspaces, never a repo checkout.
 * The daemon creates this root itself, so it is approved by construction and
 * appended to `allowedRoots` below — a conductor session would otherwise be
 * refused by `assertPathApprovedForHost` during context resolution.
 */
export const workflowAuthoringWorkspaceDir = join(dataDir, "workflow-authoring");
export const releaseDistDir = join(repoRoot, "dist");
export const dbPath = join(dataDir, "agent-canvas.sqlite");
export const identityPath = join(dataDir, "identity.json");
export const releaseManifestName = "agent-canvas-daemon-release.json";
export const humanControlOrigins = parseHumanControlOrigins(
  process.env.AGENT_CANVAS_HUMAN_CONTROL_ORIGINS,
);

function parseHumanControlOrigins(value: string | undefined) {
  const controlPort = process.env.AGENT_CANVAS_CONTROL_PORT ?? "5173";
  const configured = value?.split(",") ?? [
    `http://localhost:${controlPort}`,
    `http://127.0.0.1:${controlPort}`,
  ];
  // A packaged control is served by this daemon. Never infer trust from an
  // incoming Host header, and never grant arbitrary loopback ports access.
  if (process.env.AGENT_CANVAS_CONTROL_DIR) {
    configured.push(`http://localhost:${port}`, `http://127.0.0.1:${port}`);
  }
  return configured
    .map((origin) => origin.trim())
    .filter(Boolean)
    .map((origin) => {
      const url = new URL(origin);
      if (url.protocol !== "http:" && url.protocol !== "https:") {
        throw new Error(`Human-control origin must use HTTP(S): ${origin}`);
      }
      if (url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
        throw new Error(`Human-control origin must contain only scheme, host, and port: ${origin}`);
      }
      return `${url.protocol}//${url.host}`;
    })
    .filter((origin, index, all) => all.indexOf(origin) === index);
}

const defaultAllowedRoots = [repoRoot, join(homedir(), "Projects")].filter((path) =>
  existsSync(path),
);

const configuredAllowedRoots = process.env.AGENT_CANVAS_ALLOWED_ROOTS?.split(":")
  .map((path) => path.trim())
  .filter(Boolean);

/**
 * The single spelling of an approved root.
 *
 * `assertPathApprovedForHost` resolves but does not expand `~`, so a root typed
 * as `~/code` in the fleet dialog would be stored, displayed, and then match
 * nothing. Every producer of a root runs it through here so the stored form and
 * the enforced form are the same string.
 */
export function resolveRootPath(path: string) {
  const trimmed = path.trim();
  if (trimmed === "~") return homedir();
  return resolve(trimmed.startsWith("~/") ? homedir() + trimmed.slice(1) : trimmed);
}

function normalizeRoots(paths: string[]) {
  return paths
    .filter((path) => path.trim())
    .map(resolveRootPath)
    .filter((path, index, all) => all.indexOf(path) === index);
}

/**
 * Roots the daemon creates and owns. They are approved by construction, so they
 * survive whatever an operator narrows the editable roots down to — otherwise
 * editing approved roots in the fleet UI would quietly break conductor sessions.
 */
export const alwaysApprovedRoots = normalizeRoots([workflowAuthoringWorkspaceDir]);

/**
 * The SEED for a local host that has never had its trust record written. Once a
 * record exists, `local-host-access` is the authority on the local host's
 * approved roots — this list is not consulted again.
 */
export const allowedRoots = normalizeRoots([
  ...(configuredAllowedRoots ?? defaultAllowedRoots),
  ...alwaysApprovedRoots,
]);

/**
 * A HARD ceiling on the local host's approved roots, and `undefined` when there
 * is no ceiling.
 *
 * Set only when the operator passed `AGENT_CANVAS_ALLOWED_ROOTS` explicitly: a
 * deployment that pins the daemon's filesystem reach at launch keeps that
 * guarantee, and a persisted trust record may narrow within it but never widen
 * past it. With the variable unset — the ordinary case — approved roots are
 * ordinary operator state that the fleet UI edits, because a setting that
 * governs which projects can be added is useless if changing it needs a daemon
 * restart.
 */
export const allowedRootsCeiling = configuredAllowedRoots ? allowedRoots : undefined;

export function ensureDaemonDirectories() {
  mkdirSync(workflowAuthoringWorkspaceDir, { recursive: true, mode: 0o700 });
  mkdirSync(rawEventDir, { recursive: true, mode: 0o700 });
  mkdirSync(runtimeDir, { recursive: true, mode: 0o700 });
  mkdirSync(contentDir, { recursive: true, mode: 0o700 });
  mkdirSync(materializationDir, { recursive: true, mode: 0o700 });
  mkdirSync(releaseDistDir, { recursive: true });
  chmodSync(dataDir, 0o700);
  chmodSync(rawEventDir, 0o700);
  chmodSync(runtimeDir, 0o700);
  chmodSync(contentDir, 0o700);
  chmodSync(materializationDir, 0o700);
}
