export const desktopAcceptanceGates = [
  "canvasLicense",
  "browser",
  "tauri",
  "claudeCode",
  "codex",
  "remoteHost",
  "browserApproval",
  "freshInstall",
  "migration",
  "loginStartup",
  "daemonRecovery",
  "sparkleUpgrade",
  "activeWorkDeferral",
  "signatureRejection",
  "downloadRejection",
  "activationRollback",
  "dataRetention",
];

export function validateDesktopAcceptance(acceptance, verification, { internal = false } = {}) {
  if (acceptance.version !== verification.version || acceptance.sha256 !== verification.sha256)
    throw new Error("Acceptance must match the verified version and DMG hash.");
  const hasEvidence = (gate) =>
    typeof gate?.evidence === "string" && gate.evidence.trim().length > 0;
  if (!internal) {
    if (
      acceptance.channel === "internal" ||
      desktopAcceptanceGates.some(
        (key) => acceptance[key]?.status !== "passed" || !hasEvidence(acceptance[key]),
      )
    )
      throw new Error("Every live acceptance gate needs evidence before public publication.");
    return;
  }
  if (acceptance.channel !== "internal")
    throw new Error("Internal releases require internal acceptance evidence.");
  for (const key of ["buildChecks", "nativeSmoke"]) {
    if (acceptance[key]?.status !== "passed" || !hasEvidence(acceptance[key]))
      throw new Error(`Internal release requires a passed ${key} check with evidence.`);
  }
  for (const key of desktopAcceptanceGates) {
    const gate = acceptance[key];
    if (!hasEvidence(gate) || !["passed", "pending", "deferred"].includes(gate?.status))
      throw new Error(`Record the actual result or remaining limitation for ${key}.`);
    if (
      gate.status === "deferred" &&
      !["canvasLicense", "freshInstall", "loginStartup"].includes(key)
    )
      throw new Error(`${key} has not been authorized for deferral.`);
  }
}

export function internalReleaseNotes(acceptance) {
  const limitations = desktopAcceptanceGates
    .filter((key) => acceptance[key].status !== "passed")
    .map((key) => `- **${key} (${acceptance[key].status}):** ${acceptance[key].evidence}`);
  return (
    [
      `# Agent Canvas ${acceptance.version} — internal team preview`,
      "Signed and notarized Apple Silicon build for macOS 26. For team testing only; not approved for external distribution.",
      "Download the DMG and SHA256SUMS, verify the checksum, then copy Agent Canvas.app into Applications. Existing Host users should follow the included TEAM-TESTING.md migration instructions before opening it.",
      "Updates for this preview are manual downloads from this private repository. The public Sparkle feed is not published.",
      `DMG SHA-256: \`${acceptance.sha256}\``,
      "## Verified checks",
      `- Build: ${acceptance.buildChecks.evidence}`,
      `- Native smoke: ${acceptance.nativeSmoke.evidence}`,
      "## Remaining checks and intentional deferrals",
      ...limitations,
    ].join("\n\n") + "\n"
  );
}
