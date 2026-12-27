import { describe, expect, test } from "bun:test";
import { assertContainerDependencyAuthority, parseBunTestSummary } from "./docker-verification";
import {
  AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE,
  AGENT_CANVAS_PR20_CONTAINER_VERIFICATION_PROFILE,
  WORKFLOW_ACTION_PROFILES,
} from "./execution-dependencies";

const LOCKFILE_SHA256 = "a191212fb9eb5e9f86dcaa79ca81fd126f74dc2bfe6b95ceda823395eb74238d";
const CURRENT_MANIFESTS_SHA256 = "2d1131f3d6180956b59a508097ccfa9b65df6bb5b5cf957661bb346c41d197bc";
const PR20_MANIFESTS_SHA256 = "0ffb711ac9e24093980c5cac4f0c2eccdb1ec0b598c5380907f336c48bac36b0";

describe("installed container dependency authorities", () => {
  test("keeps v2 immutable and registers the historical source as additive v3", () => {
    expect(AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE).toMatchObject({
      id: "agent-canvas.verify-workflow",
      version: 2,
      argv: ["run", "verify:workflow"],
      sandbox: {
        dependencyPreparation: {
          lockfileSha256: LOCKFILE_SHA256,
          manifestsSha256: CURRENT_MANIFESTS_SHA256,
        },
      },
    });
    expect(AGENT_CANVAS_PR20_CONTAINER_VERIFICATION_PROFILE).toMatchObject({
      id: "agent-canvas.verify-workflow",
      version: 3,
      argv: ["run", "verify:workflow"],
      sandbox: {
        dependencyPreparation: {
          lockfileSha256: LOCKFILE_SHA256,
          manifestsSha256: PR20_MANIFESTS_SHA256,
        },
      },
    });
    expect(WORKFLOW_ACTION_PROFILES.map((profile) => `${profile.id}@${profile.version}`)).toEqual([
      "agent-canvas.verify-workflow@1",
      "agent-canvas.verify-workflow@2",
      "agent-canvas.verify-workflow@3",
    ]);
  });

  test("accepts Bun summaries that omit zero categories only after a clean process exit", () => {
    const clean = { code: 0, signal: null, timedOut: false, outputLimitExceeded: false };
    expect(parseBunTestSummary(" 98 pass\n 321 expect() calls\n", clean)).toEqual({
      platform: "linux-arm64",
      passed: 98,
      failed: 0,
      skipped: 0,
    });
    expect(parseBunTestSummary(" 98 pass\n 3 skip\n 0 fail\n", clean)).toEqual({
      platform: "linux-arm64",
      passed: 98,
      failed: 0,
      skipped: 3,
    });
    expect(() =>
      parseBunTestSummary(" 98 pass\n", {
        ...clean,
        code: 1,
      }),
    ).toThrow("did not contain a complete test summary");
    expect(() => parseBunTestSummary("unrelated output", clean)).toThrow(
      "did not contain a complete test summary",
    );
  });

  test("v2 refuses PR #20 while v3 accepts only its exact reviewed manifest set", () => {
    expect(() =>
      assertContainerDependencyAuthority(AGENT_CANVAS_CONTAINER_VERIFICATION_PROFILE, {
        lockfileSha256: LOCKFILE_SHA256,
        manifestsSha256: PR20_MANIFESTS_SHA256,
      }),
    ).toThrow("do not match the installed container profile");
    expect(() =>
      assertContainerDependencyAuthority(AGENT_CANVAS_PR20_CONTAINER_VERIFICATION_PROFILE, {
        lockfileSha256: LOCKFILE_SHA256,
        manifestsSha256: PR20_MANIFESTS_SHA256,
      }),
    ).not.toThrow();
    for (const source of [
      { lockfileSha256: "0".repeat(64), manifestsSha256: PR20_MANIFESTS_SHA256 },
      { lockfileSha256: LOCKFILE_SHA256, manifestsSha256: CURRENT_MANIFESTS_SHA256 },
      { lockfileSha256: LOCKFILE_SHA256, manifestsSha256: "0".repeat(64) },
    ]) {
      expect(() =>
        assertContainerDependencyAuthority(
          AGENT_CANVAS_PR20_CONTAINER_VERIFICATION_PROFILE,
          source,
        ),
      ).toThrow("do not match the installed container profile");
    }
  });
});
