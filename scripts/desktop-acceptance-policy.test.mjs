import { expect, test } from "bun:test";
import {
  desktopAcceptanceGates,
  internalReleaseNotes,
  validateDesktopAcceptance,
} from "./desktop-acceptance-policy.mjs";

const verification = { version: "1.0.4", sha256: "a".repeat(64) };
function candidate() {
  return {
    ...verification,
    channel: "internal",
    buildChecks: { status: "passed", evidence: "TypeScript, builds and focused tests passed." },
    nativeSmoke: { status: "passed", evidence: "Packaged app opened the retained workspace." },
    ...Object.fromEntries(
      desktopAcceptanceGates.map((key) => [
        key,
        {
          status: ["canvasLicense", "freshInstall", "loginStartup"].includes(key)
            ? "deferred"
            : "pending",
          evidence: `Team acceptance still records the limitation for ${key}.`,
        },
      ]),
    ),
  };
}

test("team evidence allows explicit deferrals but cannot authorize a public release", () => {
  const evidence = candidate();
  expect(() => validateDesktopAcceptance(evidence, verification, { internal: true })).not.toThrow();
  expect(() => validateDesktopAcceptance(evidence, verification)).toThrow("public publication");
  const notes = internalReleaseNotes(evidence);
  expect(notes).toContain("For team testing only");
  expect(notes).toContain("freshInstall (deferred)");
  expect(notes).toContain("remoteHost (pending)");
  expect(notes).toContain("manual downloads");
});

test("internal publication still requires artifact-matched passing build and native checks", () => {
  for (const mutation of [
    (e) => {
      e.sha256 = "changed";
    },
    (e) => {
      e.buildChecks.status = "failed";
    },
    (e) => {
      e.nativeSmoke.status = "pending";
    },
    (e) => {
      e.remoteHost.evidence = "";
    },
    (e) => {
      e.remoteHost.status = "deferred";
    },
    (e) => {
      e.browserApproval.status = "failed";
    },
  ]) {
    const evidence = candidate();
    mutation(evidence);
    expect(() => validateDesktopAcceptance(evidence, verification, { internal: true })).toThrow();
  }
});

test("public publication continues to require every gate passed", () => {
  const evidence = {
    ...verification,
    channel: "public",
    ...Object.fromEntries(
      desktopAcceptanceGates.map((key) => [
        key,
        { status: "passed", evidence: "Actual live evidence." },
      ]),
    ),
  };
  expect(() => validateDesktopAcceptance(evidence, verification)).not.toThrow();
  evidence.canvasLicense.status = "deferred";
  expect(() => validateDesktopAcceptance(evidence, verification)).toThrow();
});
