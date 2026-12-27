import type { AgentHarness } from "@agent-canvas/shared";

function harnessDisplayName(harness: AgentHarness) {
  return harness === "codex" ? "Codex" : "Claude Code";
}

export function buildSkillTranslationPrompt(args: {
  skillName: string;
  sourceHarness: AgentHarness;
  targetHarness: AgentHarness;
  sourcePath: string;
  stagingPath: string;
  targetPath: string;
  existingTargetPath?: string;
}) {
  const targetName = harnessDisplayName(args.targetHarness);
  const sourceName = harnessDisplayName(args.sourceHarness);
  return [
    `Rewrite the staged skill so it is ready for ${targetName}.`,
    "",
    `Skill: ${args.skillName}`,
    `Source harness: ${sourceName}`,
    `Target harness: ${targetName}`,
    `Original source path: ${args.sourcePath}`,
    `Writable staging path: ${args.stagingPath}`,
    `Final target path after review: ${args.targetPath}`,
    ...(args.existingTargetPath
      ? [`Existing target variant path: ${args.existingTargetPath}`]
      : []),
    "",
    "Work only inside the writable staging path. Do not edit the original source path or the final target path.",
    ...(args.existingTargetPath
      ? [
          "Use the existing target variant path only as context for preserving target-harness conventions.",
          "Update the staged files so they represent the current source behavior in the target harness.",
        ]
      : []),
    "Review every file in the staged skill, including SKILL.md, scripts, references, assets, and templates.",
    "Rewrite SKILL.md and any scripts or references that assume the source harness so the target harness can use the skill naturally.",
    "Preserve the skill's behavior and bundled resources unless a target-harness incompatibility requires a change.",
    "If any behavior cannot be supported by the target harness, document that limitation in SKILL.md.",
    "Before finishing, verify that the staging path contains a valid SKILL.md for the target harness.",
  ].join("\n");
}
