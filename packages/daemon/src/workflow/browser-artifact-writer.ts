import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { canonicalWorkflowJson, type WorkflowExecutionArtifact } from "@agent-canvas/shared";
import type { BrowserArtifactWriter } from "./browser-actions";

export type BrowserArtifactVerificationInput = {
  artifact: WorkflowExecutionArtifact;
  expected: {
    runId: string;
    stepId: string;
    attempt: number;
    kind: "screenshot" | "video";
    mediaType: "image/png" | "video/mp4";
    digest: string;
    applicability: WorkflowExecutionArtifact["applicability"];
  };
};

export type BrowserArtifactVerificationReceipt = {
  version: 1;
  storage: "local_digest_addressed_browser_artifact";
  artifactId: string;
  runId: string;
  stepId: string;
  attempt: number;
  kind: "screenshot" | "video";
  mediaType: "image/png" | "video/mp4";
  digest: string;
  applicability: WorkflowExecutionArtifact["applicability"];
  uriDigest: string;
  verifiedAt: string;
};

export type BrowserArtifactVerifier = {
  verify(input: BrowserArtifactVerificationInput): Promise<BrowserArtifactVerificationReceipt>;
};

function sha256(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

function extension(mediaType: string) {
  if (mediaType === "image/png") return "png";
  if (mediaType === "video/mp4") return "mp4";
  throw new Error(`Unsupported browser artifact media type: ${mediaType}`);
}

function assertWithinRoot(root: string, path: string) {
  if (path !== root && !path.startsWith(`${root}${sep}`)) {
    throw new Error("Browser artifact path escaped its durable root.");
  }
}

export function createLocalBrowserArtifactWriter(rootDirectory: string): BrowserArtifactWriter {
  if (!isAbsolute(rootDirectory)) {
    throw new Error("Browser artifact root must be an absolute path.");
  }
  mkdirSync(rootDirectory, { recursive: true, mode: 0o700 });
  const root = realpathSync(rootDirectory);
  const destination = (
    runId: string,
    stepId: string,
    attempt: number,
    digest: string,
    mediaType: string,
  ) => {
    const directory = join(root, sha256(runId), sha256(stepId), String(attempt));
    return { directory, path: join(directory, `${digest}.${extension(mediaType)}`) };
  };
  return {
    persist: async ({ runId, stepId, attempt, artifact }) => {
      if (!Number.isInteger(attempt) || attempt < 1) {
        throw new Error("Browser artifact attempt must be a positive integer.");
      }
      if (sha256(artifact.bytes) !== artifact.digest) {
        throw new Error("Browser artifact bytes do not match their declared digest.");
      }
      const selected = destination(runId, stepId, attempt, artifact.digest, artifact.mediaType);
      const directory = selected.directory;
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const resolvedDirectory = realpathSync(directory);
      assertWithinRoot(root, resolvedDirectory);
      const artifactPath = selected.path;
      assertWithinRoot(root, artifactPath);
      try {
        const existing = readFileSync(artifactPath);
        if (sha256(existing) !== artifact.digest) {
          throw new Error("Existing browser artifact conflicts with the captured digest.");
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== "ENOENT") throw error;
        const staging = join(resolvedDirectory, `.${artifact.digest}.${randomUUID()}.tmp`);
        try {
          writeFileSync(staging, artifact.bytes, { flag: "wx", mode: 0o600 });
          renameSync(staging, artifactPath);
        } finally {
          rmSync(staging, { force: true });
        }
      }
      return { uri: pathToFileURL(artifactPath).href };
    },
  };
}

export function createLocalBrowserArtifactVerifier(
  rootDirectory: string,
  now = () => new Date().toISOString(),
): BrowserArtifactVerifier {
  if (!isAbsolute(rootDirectory))
    throw new Error("Browser artifact root must be an absolute path.");
  const root = realpathSync(rootDirectory);
  return {
    verify: async ({ artifact, expected }) => {
      if (
        !artifact.id.trim() ||
        artifact.runId !== expected.runId ||
        artifact.stepId !== expected.stepId ||
        artifact.attempt !== expected.attempt ||
        artifact.kind !== expected.kind ||
        artifact.mediaType !== expected.mediaType ||
        artifact.digest !== expected.digest ||
        canonicalWorkflowJson(artifact.applicability) !==
          canonicalWorkflowJson(expected.applicability)
      ) {
        throw new Error(
          "Persisted browser artifact metadata does not match its expected identity.",
        );
      }
      if (!artifact.uri || artifact.content !== undefined) {
        throw new Error(
          "Persisted browser artifact must reference exactly one durable URI payload.",
        );
      }
      const directory = join(
        root,
        sha256(expected.runId),
        sha256(expected.stepId),
        String(expected.attempt),
      );
      const expectedPath = join(directory, `${expected.digest}.${extension(expected.mediaType)}`);
      const uri = new URL(artifact.uri);
      if (uri.protocol !== "file:" || uri.username || uri.password || uri.search || uri.hash) {
        throw new Error("Persisted browser artifact URI is not a credential-free local file URI.");
      }
      const artifactPath = fileURLToPath(uri);
      if (artifactPath !== expectedPath) {
        throw new Error(
          "Persisted browser artifact URI does not match its digest-addressed identity.",
        );
      }
      const resolvedPath = realpathSync(artifactPath);
      assertWithinRoot(root, resolvedPath);
      const bytes = readFileSync(resolvedPath);
      if (sha256(bytes) !== expected.digest) {
        throw new Error(
          "Persisted browser artifact bytes do not match their authenticated digest.",
        );
      }
      return {
        version: 1,
        storage: "local_digest_addressed_browser_artifact",
        artifactId: artifact.id,
        runId: artifact.runId,
        stepId: artifact.stepId,
        attempt: expected.attempt,
        kind: expected.kind,
        mediaType: expected.mediaType,
        digest: expected.digest,
        applicability: expected.applicability,
        uriDigest: sha256(artifact.uri),
        verifiedAt: now(),
      };
    },
  };
}
