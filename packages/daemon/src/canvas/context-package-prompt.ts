import type { CanvasContextPackageRecord } from "@agent-canvas/shared";

export type ContextPackageRetrieval = {
  httpUrl?: string;
};

export function formatContextPackageForPrompt(
  contextPackage: CanvasContextPackageRecord,
  retrieval: ContextPackageRetrieval = {},
) {
  const lines = [
    `package ${contextPackage.id}`,
    `scope ${contextPackage.scope.kind}; estimated source tokens ${contextPackage.tokenEstimate}`,
  ];

  if (contextPackage.workspace) {
    lines.push(
      `workspace ${contextPackage.workspace.id} | ${quoted(contextPackage.workspace.title)}`,
      `  objective: ${singleLine(contextPackage.workspace.objective)}`,
    );
    if (contextPackage.workspace.instructions) {
      lines.push(`  instructions: ${singleLine(contextPackage.workspace.instructions)}`);
    }
  }

  lines.push("objects");
  for (const object of contextPackage.includedObjects) {
    lines.push(
      `- ${object.id} [${object.kind}; ${object.inclusion}]${object.title ? ` ${quoted(object.title)}` : ""}`,
    );
    if (object.summary) lines.push(`  summary: ${singleLine(object.summary)}`);
    if (object.content) lines.push(`  content: ${JSON.stringify(object.content)}`);
    if (object.omissionReason) lines.push(`  omitted: ${singleLine(object.omissionReason)}`);
  }

  if (contextPackage.relationSummary.length > 0) {
    lines.push("relations");
    for (const relation of contextPackage.relationSummary) {
      lines.push(
        `- ${relation.sourceObjectId} -${relation.kind}-> ${relation.targetObjectId}${
          relation.rationale ? ` | ${singleLine(relation.rationale)}` : ""
        }`,
      );
    }
  }

  if (contextPackage.excludedObjects.length > 0) {
    lines.push("excluded");
    for (const object of contextPackage.excludedObjects) {
      lines.push(`- ${object.id} | ${singleLine(object.reason)}`);
    }
  }

  if (contextPackage.permissions && Object.keys(contextPackage.permissions).length > 0) {
    lines.push(`permissions ${JSON.stringify(contextPackage.permissions)}`);
  }

  if (retrieval.httpUrl) {
    lines.push(
      "exact retrieval (use only if the compact index is insufficient)",
      `- CLI: curl -fsS ${shellQuoted(retrieval.httpUrl)}`,
    );
  }

  return lines.join("\n");
}

function quoted(value: string) {
  return JSON.stringify(singleLine(value));
}

function singleLine(value: string) {
  return value.replace(/\s+/g, " ").trim();
}

function shellQuoted(value: string) {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
