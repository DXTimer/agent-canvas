import { describe, expect, test } from "bun:test";
import manifest from "../docs/specs/context-enabled-work-coverage.json";
import {
  validateCoverageManifest,
  validateDocumentation,
} from "./verify-context-enabled-work-coverage.mjs";

function copyManifest() {
  return structuredClone(manifest);
}

describe("context-enabled work coverage verifier", () => {
  test("accepts the checked-in manifest", () => {
    expect(validateCoverageManifest(copyManifest())).toEqual([]);
  });

  test("detects a weakened required dimension", () => {
    const candidate = copyManifest();
    candidate.dimensions.setupActor = candidate.dimensions.setupActor.filter(
      (actor) => actor !== "agent_session",
    );

    expect(validateCoverageManifest(candidate)).toContain(
      "setupActor must contain exactly: human_control, agent_session, daemon_system, remote_daemon.",
    );
  });

  test("detects an uncovered critical pair", () => {
    const candidate = copyManifest();
    const scenario = candidate.mandatoryScenarios.find((item) => item.id === "V11");
    scenario.covers.privilegedAction = scenario.covers.privilegedAction.filter(
      (action) => action !== "issue_write_grant",
    );

    expect(validateCoverageManifest(candidate)).toContain(
      "agent-cannot-self-authorize pair agent_session x issue_write_grant has no scenario coverage.",
    );
  });

  test("requires an explicit scenario mapping for every critical pair", () => {
    const candidate = copyManifest();
    delete candidate.criticalInteractions[0].pairScenarioMap["agent_session|fulfill_secret"];

    expect(validateCoverageManifest(candidate)).toContain(
      "agent-cannot-self-authorize must map every required pair to exactly one scenario.",
    );
  });

  test("requires explicit pending contract evidence", () => {
    const candidate = copyManifest();
    candidate.mandatoryScenarios[8].contractTests = [];
    candidate.mandatoryScenarios[8].pendingContractReason = "";

    expect(validateCoverageManifest(candidate)).toContain(
      "V9 needs contract tests or a pending contract reason.",
    );
  });

  test("prevents unsupported live verification claims", () => {
    const candidate = copyManifest();
    candidate.mandatoryScenarios[8].contractTests = [];
    candidate.mandatoryScenarios[8].liveEvidenceRefs = [];
    candidate.mandatoryScenarios[8].liveEvidenceStatus = "verified-live";

    expect(validateCoverageManifest(candidate)).toContain(
      "V9 cannot claim verified-live without contract tests.",
    );
    expect(validateCoverageManifest(candidate)).toContain(
      "V9 cannot claim verified-live without live evidence refs.",
    );
  });

  test("checks plan headings and evidence states", () => {
    const errors = validateDocumentation(
      "### V1: Example\n### Slice 0: Example",
      "| V1 Example | done |",
    );

    expect(errors).toContain("Evidence ledger has invalid V1 status done.");
    expect(errors).toContain("Acceptance plan is missing the V2 heading.");
    expect(errors).toContain("Acceptance plan is missing Slice 1.");
  });

  test("detects live evidence drift between manifest and ledger", () => {
    const candidate = copyManifest();
    candidate.mandatoryScenarios = [candidate.mandatoryScenarios[0]];
    candidate.mandatoryScenarios[0].liveEvidenceStatus = "verified-live";

    expect(
      validateDocumentation(
        "### V1: Example\n### Slice 0: Example",
        "| V1 Example | pending | boundary | evidence |",
        candidate,
      ),
    ).toContain("V1 live evidence status differs: manifest=verified-live, ledger=pending.");
  });
});
