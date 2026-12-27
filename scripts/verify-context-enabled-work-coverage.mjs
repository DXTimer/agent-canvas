import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const manifestPath = `${root}/docs/specs/context-enabled-work-coverage.json`;
const planPath = `${root}/docs/specs/context-enabled-work-acceptance-plan.md`;
const evidencePath = `${root}/docs/specs/context-enabled-work-acceptance.md`;

export const REQUIRED_DIMENSIONS = Object.freeze({
  setupSurface: ["control_form", "agent_mcp_api", "human_cli"],
  setupActor: ["human_control", "agent_session", "daemon_system", "remote_daemon"],
  accessRoute: ["native", "mcp", "managed_cli"],
  authorization: ["none_ambient", "static_secret", "oauth_expiring"],
  authorizationState: [
    "missing",
    "awaiting_user",
    "active",
    "invalid",
    "needs_reauthentication",
    "revoked",
  ],
  privilegedAction: [
    "fulfill_secret",
    "approve_ambient",
    "complete_oauth",
    "install_software",
    "reuse_binding",
    "replicate_binding",
    "issue_write_grant",
    "configure_credential_backend",
    "revoke_credential_backend",
  ],
  bindingUse: [
    "new",
    "compatible_reuse",
    "incompatible_reuse_denied",
    "cross_host_reauthorization",
  ],
  credentialPlacement: [
    "connector_host_only",
    "host_binding_reference",
    "explicit_reauthorization",
  ],
  runtimeAdapter: ["claude", "codex"],
  topology: ["all_local", "remote_connector", "remote_runtime", "separate_connector_runtime_hosts"],
  contextMode: ["pinned", "live", "hybrid"],
  resultDurability: ["live_only_evidence", "deliberate_capture", "output_promoted_to_context"],
  workForm: ["one_off", "continued_conversation", "template_rerun", "exact_reproduction"],
  output: [
    "conversation_decision",
    "generated_report",
    "file_code_change",
    "canvas_artifact_visualization",
  ],
  freshness: ["original_pinned", "explicitly_updated", "current_live"],
  sensitivity: [
    "public_internal",
    "confidential_restricted_denied",
    "confidential_restricted_approved",
  ],
  softwareState: ["present", "missing_install_approved", "install_denied", "version_drift"],
  providerClass: ["database", "document_project_saas", "analytics_logs", "local_internal_context"],
  credentialRiskProfile: ["none", "task_scoped", "broad_high_risk_denied"],
});

export const REQUIRED_SCENARIO_IDS = Object.freeze(
  Array.from({ length: 11 }, (_, index) => `V${index + 1}`),
);

export const REQUIRED_INTERACTION_IDS = Object.freeze([
  "agent-cannot-self-authorize",
  "route-authorization-lifecycle",
  "mcp-adapter-binding",
  "topology-credential-placement",
  "context-work-semantics",
  "cli-install-safety",
  "output-capture-promotion",
  "least-privilege-route-choice",
]);

const EVIDENCE_STATUSES = new Set([
  "pending",
  "contract-only",
  "partially-live",
  "verified-live",
  "blocked",
]);

function sameMembers(actual, required) {
  return (
    Array.isArray(actual) &&
    actual.length === required.length &&
    new Set(actual).size === actual.length &&
    required.every((value) => actual.includes(value))
  );
}

export function validateCoverageManifest(manifest) {
  const errors = [];
  if (manifest?.version !== 1) errors.push("Manifest version must be 1.");
  if (!manifest?.dimensions || typeof manifest.dimensions !== "object") {
    return [...errors, "Manifest dimensions are required."];
  }

  for (const [dimension, requiredValues] of Object.entries(REQUIRED_DIMENSIONS)) {
    const actualValues = manifest.dimensions[dimension];
    if (!sameMembers(actualValues, requiredValues)) {
      errors.push(`${dimension} must contain exactly: ${requiredValues.join(", ")}.`);
    }
  }
  for (const dimension of Object.keys(manifest.dimensions)) {
    if (!(dimension in REQUIRED_DIMENSIONS)) errors.push(`Unknown dimension: ${dimension}.`);
  }

  const scenarios = Array.isArray(manifest.mandatoryScenarios) ? manifest.mandatoryScenarios : [];
  const scenarioIds = scenarios.map((scenario) => scenario?.id);
  if (!sameMembers(scenarioIds, REQUIRED_SCENARIO_IDS)) {
    errors.push(`Mandatory scenarios must be exactly: ${REQUIRED_SCENARIO_IDS.join(", ")}.`);
  }

  for (const scenario of scenarios) {
    const label = scenario?.id ?? "scenario-without-id";
    if (!scenario?.name) errors.push(`${label} must have a name.`);
    if (!Array.isArray(scenario?.ownerSlices) || scenario.ownerSlices.length === 0) {
      errors.push(`${label} must name at least one owner slice.`);
    }
    if (!Array.isArray(scenario?.records) || scenario.records.length === 0) {
      errors.push(`${label} must name at least one owned record.`);
    }
    if (!scenario?.covers || typeof scenario.covers !== "object") {
      errors.push(`${label} must define coverage.`);
      continue;
    }
    for (const [dimension, values] of Object.entries(scenario.covers)) {
      if (!(dimension in REQUIRED_DIMENSIONS)) {
        errors.push(`${label} covers unknown dimension ${dimension}.`);
        continue;
      }
      if (!Array.isArray(values) || values.length === 0 || new Set(values).size !== values.length) {
        errors.push(`${label}.${dimension} must be a non-empty unique list.`);
        continue;
      }
      for (const value of values) {
        if (!REQUIRED_DIMENSIONS[dimension].includes(value)) {
          errors.push(`${label}.${dimension} contains unknown value ${value}.`);
        }
      }
    }
    const tests = Array.isArray(scenario.contractTests) ? scenario.contractTests : [];
    if (tests.length === 0 && !scenario.pendingContractReason) {
      errors.push(`${label} needs contract tests or a pending contract reason.`);
    }
    if (!EVIDENCE_STATUSES.has(scenario.liveEvidenceStatus)) {
      errors.push(`${label} has invalid live evidence status ${scenario.liveEvidenceStatus}.`);
    }
    if (
      ["contract-only", "partially-live", "verified-live"].includes(scenario.liveEvidenceStatus) &&
      tests.length === 0
    ) {
      errors.push(`${label} cannot claim ${scenario.liveEvidenceStatus} without contract tests.`);
    }
    if (
      ["partially-live", "verified-live"].includes(scenario.liveEvidenceStatus) &&
      (!Array.isArray(scenario.liveEvidenceRefs) || scenario.liveEvidenceRefs.length === 0)
    ) {
      errors.push(
        `${label} cannot claim ${scenario.liveEvidenceStatus} without live evidence refs.`,
      );
    }
    if (scenario.liveEvidenceStatus === "blocked" && !scenario.liveBlocker) {
      errors.push(`${label} cannot be blocked without a concrete live blocker.`);
    }
  }

  for (const [dimension, values] of Object.entries(REQUIRED_DIMENSIONS)) {
    for (const value of values) {
      const covered = scenarios.some((scenario) => scenario.covers?.[dimension]?.includes(value));
      if (!covered) errors.push(`No mandatory scenario covers ${dimension}=${value}.`);
    }
  }

  const interactions = Array.isArray(manifest.criticalInteractions)
    ? manifest.criticalInteractions
    : [];
  const interactionIds = interactions.map((interaction) => interaction?.id);
  if (!sameMembers(interactionIds, REQUIRED_INTERACTION_IDS)) {
    errors.push(`Critical interactions must be exactly: ${REQUIRED_INTERACTION_IDS.join(", ")}.`);
  }
  for (const interaction of interactions) {
    const label = interaction?.id ?? "interaction-without-id";
    const dimensions = interaction?.dimensions;
    if (
      !Array.isArray(dimensions) ||
      dimensions.length !== 2 ||
      dimensions.some((dimension) => !(dimension in REQUIRED_DIMENSIONS))
    ) {
      errors.push(`${label} must reference exactly two known dimensions.`);
      continue;
    }
    if (!Array.isArray(interaction.requiredPairs) || interaction.requiredPairs.length === 0) {
      errors.push(`${label} must define required pairs.`);
      continue;
    }
    const expectedPairKeys = interaction.requiredPairs.map((pair) => pair.join("|"));
    const pairScenarioMap = interaction.pairScenarioMap;
    if (
      !pairScenarioMap ||
      typeof pairScenarioMap !== "object" ||
      !sameMembers(Object.keys(pairScenarioMap), expectedPairKeys)
    ) {
      errors.push(`${label} must map every required pair to exactly one scenario.`);
    }
    for (const pair of interaction.requiredPairs) {
      if (
        !Array.isArray(pair) ||
        pair.length !== 2 ||
        !REQUIRED_DIMENSIONS[dimensions[0]].includes(pair[0]) ||
        !REQUIRED_DIMENSIONS[dimensions[1]].includes(pair[1])
      ) {
        errors.push(`${label} contains invalid pair ${JSON.stringify(pair)}.`);
        continue;
      }
      const mappedScenarioId = pairScenarioMap?.[pair.join("|")];
      const mappedScenario = scenarios.find((scenario) => scenario.id === mappedScenarioId);
      if (!mappedScenario) {
        errors.push(
          `${label} pair ${pair.join(" x ")} maps to unknown scenario ${mappedScenarioId}.`,
        );
        continue;
      }
      const covered =
        mappedScenario.covers?.[dimensions[0]]?.includes(pair[0]) &&
        mappedScenario.covers?.[dimensions[1]]?.includes(pair[1]);
      if (!covered) errors.push(`${label} pair ${pair.join(" x ")} has no scenario coverage.`);
    }
  }
  return errors;
}

export function validateDocumentation(plan, evidence, manifest) {
  const errors = [];
  for (const scenarioId of REQUIRED_SCENARIO_IDS) {
    if (!new RegExp(`^### ${scenarioId}:`, "m").test(plan)) {
      errors.push(`Acceptance plan is missing the ${scenarioId} heading.`);
    }
    const row = evidence
      .split("\n")
      .find((line) => new RegExp(`^\\| ${scenarioId}(?: |\\b)`).test(line));
    if (!row) {
      errors.push(`Evidence ledger is missing the ${scenarioId} row.`);
      continue;
    }
    const cells = row
      .split("|")
      .slice(1, -1)
      .map((cell) => cell.trim());
    if (!EVIDENCE_STATUSES.has(cells[1])) {
      errors.push(`Evidence ledger has invalid ${scenarioId} status ${cells[1] ?? "<missing>"}.`);
    }
    const manifestScenario = manifest?.mandatoryScenarios?.find(
      (scenario) => scenario.id === scenarioId,
    );
    if (manifestScenario && cells[1] !== manifestScenario.liveEvidenceStatus) {
      errors.push(
        `${scenarioId} live evidence status differs: manifest=${manifestScenario.liveEvidenceStatus}, ledger=${cells[1]}.`,
      );
    }
  }
  for (let slice = 0; slice <= 7; slice += 1) {
    if (!new RegExp(`^### Slice ${slice}:`, "m").test(plan)) {
      errors.push(`Acceptance plan is missing Slice ${slice}.`);
    }
  }
  return errors;
}

export async function verifyCoverageFiles(paths = {}) {
  const [manifestText, plan, evidence] = await Promise.all([
    readFile(paths.manifestPath ?? manifestPath, "utf8"),
    readFile(paths.planPath ?? planPath, "utf8"),
    readFile(paths.evidencePath ?? evidencePath, "utf8"),
  ]);
  let manifest;
  try {
    manifest = JSON.parse(manifestText);
  } catch (error) {
    return [`Coverage manifest is invalid JSON: ${error.message}`];
  }
  return [
    ...validateCoverageManifest(manifest),
    ...validateDocumentation(plan, evidence, manifest),
  ];
}

if (import.meta.main) {
  const errors = await verifyCoverageFiles();
  if (errors.length > 0) {
    console.error(errors.map((error) => `- ${error}`).join("\n"));
    process.exitCode = 1;
  } else {
    console.log("Context-enabled work coverage contract verified.");
  }
}
