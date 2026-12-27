import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { isAbsolute, posix, resolve as resolvePath, sep } from "node:path";
import type { BrowserCaptureTargetV1 } from "./browser-action-contracts";
import type { BrowserActionContextPort, BrowserTargetPort } from "./browser-actions";

const MARKER_ID = "agent-canvas-browser-evidence-marker";
const MARKER_SELECTOR = `#${MARKER_ID}`;
const DEFAULT_MAX_TARGETS = 64;
const DEFAULT_MAX_MATERIALIZATIONS = 128;
const DEFAULT_MAX_SOURCE_BYTES = 2 * 1_024 * 1_024;
const DEFAULT_GIT_TIMEOUT_MS = 5_000;
const TARGET_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;
const GIT_OBJECT_ID = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
const MARKER_TEXT = /^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,255}$/u;

export type TrackedBrowserTargetDefinition = {
  targetId: string;
  contextId: string;
  /** POSIX path of an HTML document tracked in the context repository. */
  trackedHtmlPath: string;
};

export type TrackedBrowserTargetRegistry = {
  targets: BrowserTargetPort;
  /** Trusted daemon configuration seam. This is intentionally not an HTTP action. */
  register(definition: TrackedBrowserTargetDefinition): void;
  /** Sanitized configured identities only; no materialized URL or revision-derived data. */
  configuredTargets(): readonly TrackedBrowserTargetDefinition[];
  close(): Promise<void>;
};

export type TrackedBrowserTargetOptions = {
  contexts: BrowserActionContextPort;
  gitExecutablePath: string;
  /** Stable daemon-owned port; it is part of every pinned target URL. */
  listenPort: number;
  definitions?: readonly TrackedBrowserTargetDefinition[];
  maxTargets?: number;
  maxMaterializations?: number;
  maxSourceBytes?: number;
  gitTimeoutMs?: number;
};

type MaterializedDocument = {
  bytes: Buffer;
};

function sha256(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function boundedInteger(value: number, label: string, minimum: number, maximum: number) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${label} must be an integer between ${minimum} and ${maximum}.`);
  }
  return value;
}

function assertDefinition(input: TrackedBrowserTargetDefinition): TrackedBrowserTargetDefinition {
  const targetId = input.targetId.trim();
  const contextId = input.contextId.trim();
  const trackedHtmlPath = input.trackedHtmlPath.trim();
  if (
    !TARGET_ID.test(targetId) ||
    !contextId ||
    contextId.length > 512 ||
    /[\r\n]/u.test(contextId)
  ) {
    throw new Error("Tracked browser target identity is invalid.");
  }
  if (
    !trackedHtmlPath ||
    trackedHtmlPath.length > 512 ||
    trackedHtmlPath.includes("\\") ||
    trackedHtmlPath.startsWith("/") ||
    posix.normalize(trackedHtmlPath) !== trackedHtmlPath ||
    trackedHtmlPath.split("/").includes("..") ||
    posix.extname(trackedHtmlPath).toLowerCase() !== ".html"
  ) {
    throw new Error(
      "Tracked browser target path must be a normalized repository-relative .html path.",
    );
  }
  return { targetId, contextId, trackedHtmlPath };
}

function markerText(source: string) {
  const matches = [
    ...source.matchAll(
      /<([A-Za-z][A-Za-z0-9:-]*)\b[^>]*\bid=(['"])agent-canvas-browser-evidence-marker\2[^>]*>([^<>]+)<\/\1\s*>/giu,
    ),
  ];
  if (matches.length !== 1) {
    throw new Error(
      `Tracked browser document must contain exactly one visible ${MARKER_SELECTOR} marker.`,
    );
  }
  const value = matches[0]?.[3]?.trim() ?? "";
  if (!MARKER_TEXT.test(value)) {
    throw new Error("Tracked browser document marker text is invalid or exceeds its limit.");
  }
  return value;
}

function runGit(input: {
  gitExecutablePath: string;
  rootPath: string;
  args: readonly string[];
  maxSourceBytes: number;
  timeoutMs: number;
  unavailableMessage: string;
}) {
  return new Promise<Buffer>((resolve, reject) => {
    execFile(
      input.gitExecutablePath,
      ["--no-optional-locks", "-C", input.rootPath, ...input.args],
      {
        encoding: "buffer",
        maxBuffer: input.maxSourceBytes + 1,
        timeout: input.timeoutMs,
        killSignal: "SIGKILL",
      },
      (error, stdout) => {
        if (error) {
          reject(new Error(input.unavailableMessage));
          return;
        }
        const bytes = Buffer.from(stdout);
        if (!bytes.length || bytes.length > input.maxSourceBytes) {
          reject(new Error("Tracked browser document is empty or exceeds its byte limit."));
          return;
        }
        resolve(bytes);
      },
    );
  });
}

async function readGitBlob(input: {
  gitExecutablePath: string;
  rootPath: string;
  revisionId: string;
  trackedHtmlPath: string;
  maxSourceBytes: number;
  timeoutMs: number;
}) {
  const treeEntry = await runGit({
    ...input,
    args: ["ls-tree", "-z", input.revisionId, "--", input.trackedHtmlPath],
    unavailableMessage: "Tracked browser document tree entry is unavailable.",
  });
  const match = /^(100644|100755) blob ([a-f0-9]{40,64})\t([^\0]+)\0$/u.exec(
    treeEntry.toString("utf8"),
  );
  if (!match || match[3] !== input.trackedHtmlPath) {
    throw new Error("Tracked browser document must be one exact regular Git blob, not a symlink.");
  }
  return runGit({
    ...input,
    args: ["cat-file", "blob", match[2] as string],
    unavailableMessage: "Tracked browser document is unavailable at the exact context revision.",
  });
}

async function trustedGitExecutable(path: string) {
  if (!isAbsolute(path)) throw new Error("Git executable path must be absolute.");
  const canonical = await realpath(path);
  await access(canonical, fsConstants.R_OK | fsConstants.X_OK);
  const metadata = await stat(canonical);
  if (!metadata.isFile() || (metadata.mode & 0o022) !== 0) {
    throw new Error("Git executable must be a non-writable regular executable file.");
  }
  return canonical;
}

function assertGitOutsideContext(gitExecutablePath: string, rootPath: string) {
  const root = resolvePath(rootPath);
  if (gitExecutablePath === root || gitExecutablePath.startsWith(`${root}${sep}`)) {
    throw new Error("Git executable is controlled by the workflow context.");
  }
}

function closeServer(server: Server | undefined) {
  if (!server) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    server.close((error) => (error ? reject(error) : resolve()));
    server.closeAllConnections();
  });
}

/**
 * A daemon-owned producer for immutable, self-contained browser targets.
 *
 * Workflow input selects only a registered target id. The URL, revision, marker,
 * and source digest are all derived here from a tracked Git blob at the context
 * revision returned by the daemon's context port.
 */
export function createTrackedBrowserTargetRegistry(
  options: TrackedBrowserTargetOptions,
): TrackedBrowserTargetRegistry {
  const maxTargets = boundedInteger(
    options.maxTargets ?? DEFAULT_MAX_TARGETS,
    "maxTargets",
    1,
    256,
  );
  const maxMaterializations = boundedInteger(
    options.maxMaterializations ?? DEFAULT_MAX_MATERIALIZATIONS,
    "maxMaterializations",
    1,
    512,
  );
  const maxSourceBytes = boundedInteger(
    options.maxSourceBytes ?? DEFAULT_MAX_SOURCE_BYTES,
    "maxSourceBytes",
    1_024,
    8 * 1_024 * 1_024,
  );
  const gitTimeoutMs = boundedInteger(
    options.gitTimeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    "gitTimeoutMs",
    500,
    30_000,
  );
  const listenPort = boundedInteger(options.listenPort, "listenPort", 1, 65_535);
  const definitions = new Map<string, TrackedBrowserTargetDefinition>();
  const materializations = new Map<string, MaterializedDocument>();
  let gitExecutable: Promise<string> | undefined;
  let server: Server | undefined;
  let origin: string | undefined;
  let serverStart: Promise<string> | undefined;
  let closed = false;

  const register = (raw: TrackedBrowserTargetDefinition) => {
    if (closed) throw new Error("Tracked browser target registry is closed.");
    const definition = assertDefinition(raw);
    const current = definitions.get(definition.targetId);
    if (current) {
      if (JSON.stringify(current) !== JSON.stringify(definition)) {
        throw new Error(`Tracked browser target ${definition.targetId} cannot be replaced.`);
      }
      return;
    }
    if (definitions.size >= maxTargets) throw new Error("Tracked browser target limit is reached.");
    definitions.set(definition.targetId, definition);
  };

  const ensureServer = async () => {
    if (closed) throw new Error("Tracked browser target registry is closed.");
    if (origin) return origin;
    if (serverStart) return serverStart;
    serverStart = (async () => {
      server = createServer((request, response) => {
        const requestPath = request.url ?? "";
        const document = materializations.get(requestPath);
        if (!document || !["GET", "HEAD"].includes(request.method ?? "")) {
          response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
          response.end("Not found");
          return;
        }
        response.writeHead(200, {
          "cache-control": "no-store",
          "content-length": String(document.bytes.length),
          "content-security-policy":
            "default-src 'none'; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
          "content-type": "text/html; charset=utf-8",
          "x-content-type-options": "nosniff",
        });
        response.end(request.method === "HEAD" ? undefined : document.bytes);
      });
      await new Promise<void>((resolve, reject) => {
        server?.once("error", reject);
        server?.listen(listenPort, "127.0.0.1", () => {
          server?.removeListener("error", reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === "string") {
        await closeServer(server);
        server = undefined;
        throw new Error("Tracked browser target server did not bind a loopback port.");
      }
      origin = `http://127.0.0.1:${address.port}`;
      return origin;
    })();
    try {
      return await serverStart;
    } catch (error) {
      serverStart = undefined;
      throw error;
    }
  };

  for (const definition of options.definitions ?? []) register(definition);

  return {
    register,
    configuredTargets: () =>
      [...definitions.values()]
        .sort((left, right) => left.targetId.localeCompare(right.targetId))
        .map((definition) => ({ ...definition })),
    targets: {
      resolve: async ({ targetId, contextId, contextRevisionId }) => {
        if (closed) throw new Error("Tracked browser target registry is closed.");
        const definition = definitions.get(targetId);
        if (!definition || definition.contextId !== contextId) {
          throw new Error("Tracked browser target is not registered for this workflow context.");
        }
        if (!GIT_OBJECT_ID.test(contextRevisionId)) {
          throw new Error("Tracked browser target requires an exact Git object id.");
        }
        const context = await options.contexts.resolve({ contextId, contextRevisionId });
        if (context.contextId !== contextId || context.contextRevisionId !== contextRevisionId) {
          throw new Error("Tracked browser target context identity changed during resolution.");
        }
        gitExecutable ??= trustedGitExecutable(options.gitExecutablePath);
        const resolvedGitExecutable = await gitExecutable;
        assertGitOutsideContext(resolvedGitExecutable, context.rootPath);
        const bytes = await readGitBlob({
          gitExecutablePath: resolvedGitExecutable,
          rootPath: context.rootPath,
          revisionId: contextRevisionId,
          trackedHtmlPath: definition.trackedHtmlPath,
          maxSourceBytes,
          timeoutMs: gitTimeoutMs,
        });
        let source: string;
        try {
          source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        } catch {
          throw new Error("Tracked browser document must be valid UTF-8.");
        }
        const expectedText = markerText(source);
        const sourceDigest = sha256(bytes);
        const materializationPath = `/workflow-browser-target/${encodeURIComponent(targetId)}/${contextRevisionId}/${sourceDigest}.html`;
        const current = materializations.get(materializationPath);
        if (current && !current.bytes.equals(bytes)) {
          throw new Error("Tracked browser target materialization digest collision.");
        }
        if (!current) {
          if (materializations.size >= maxMaterializations) {
            throw new Error("Tracked browser target materialization limit is reached.");
          }
          materializations.set(materializationPath, {
            bytes: Buffer.from(bytes),
          });
        }
        const serverOrigin = await ensureServer();
        return {
          bindingId: targetId,
          contextId,
          contextRevisionId,
          url: `${serverOrigin}${materializationPath}`,
          marker: { selector: MARKER_SELECTOR, expectedText },
          sourceDigest,
        } satisfies BrowserCaptureTargetV1;
      },
    },
    close: async () => {
      if (closed) return;
      closed = true;
      await closeServer(server);
      server = undefined;
      origin = undefined;
      serverStart = undefined;
      materializations.clear();
      definitions.clear();
    },
  };
}
