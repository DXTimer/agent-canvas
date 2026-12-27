import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "bun:test";
import type { WorkflowExecutionArtifact } from "@agent-canvas/shared";
import {
  createLocalBrowserArtifactVerifier,
  createLocalBrowserArtifactWriter,
} from "./browser-artifact-writer";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sha256(value: Buffer | string) {
  return createHash("sha256").update(value).digest("hex");
}

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "browser-artifact-verifier-"));
  roots.push(root);
  const writer = createLocalBrowserArtifactWriter(root);
  const bytes = Buffer.from("authenticated screenshot bytes");
  const digest = sha256(bytes);
  const persisted = await writer.persist({
    runId: "run-1",
    stepId: "browser",
    attempt: 1,
    artifact: {
      name: "browser.png",
      mediaType: "image/png",
      bytes,
      digest,
      width: 1_280,
      height: 720,
    },
  });
  const applicability = {
    kind: "context_revision" as const,
    contextId: "context-1",
    revisionId: "head-a",
  };
  const artifact: WorkflowExecutionArtifact = {
    id: "artifact-1",
    runId: "run-1",
    stepId: "browser",
    attempt: 1,
    kind: "screenshot",
    name: "browser.png",
    mediaType: "image/png",
    uri: persisted.uri,
    digest,
    applicability,
    createdAt: "2026-09-09T00:00:00.000Z",
  };
  const expected = {
    runId: "run-1",
    stepId: "browser",
    attempt: 1,
    kind: "screenshot" as const,
    mediaType: "image/png" as const,
    digest,
    applicability,
  };
  const verifier = createLocalBrowserArtifactVerifier(root, () => "2026-09-09T00:01:00.000Z");
  return { artifact, expected, verifier };
}

describe("local browser artifact verification", () => {
  test("authenticates exact persisted bytes and metadata without returning content or URI", async () => {
    const { artifact, expected, verifier } = await fixture();
    const receipt = await verifier.verify({ artifact, expected });
    expect(receipt).toMatchObject({
      artifactId: "artifact-1",
      runId: "run-1",
      stepId: "browser",
      attempt: 1,
      kind: "screenshot",
      mediaType: "image/png",
      digest: expected.digest,
      applicability: expected.applicability,
      verifiedAt: "2026-09-09T00:01:00.000Z",
    });
    expect(JSON.stringify(receipt)).not.toContain(artifact.uri);
    expect(JSON.stringify(receipt)).not.toContain("authenticated screenshot bytes");
  });

  test("rejects changed artifact bytes", async () => {
    const { artifact, expected, verifier } = await fixture();
    writeFileSync(fileURLToPath(artifact.uri as string), "tampered bytes");
    await expect(verifier.verify({ artifact, expected })).rejects.toThrow(
      "bytes do not match their authenticated digest",
    );
  });

  test("rejects a URI that is not the exact digest-addressed identity", async () => {
    const { artifact, expected, verifier } = await fixture();
    await expect(
      verifier.verify({
        artifact: { ...artifact, uri: `${artifact.uri}.other` },
        expected,
      }),
    ).rejects.toThrow("URI does not match its digest-addressed identity");
  });

  test("rejects stale or mismatched applicability", async () => {
    const { artifact, expected, verifier } = await fixture();
    await expect(
      verifier.verify({
        artifact,
        expected: {
          ...expected,
          applicability: {
            kind: "context_revision",
            contextId: "context-1",
            revisionId: "head-b",
          },
        },
      }),
    ).rejects.toThrow("metadata does not match its expected identity");
  });
});
