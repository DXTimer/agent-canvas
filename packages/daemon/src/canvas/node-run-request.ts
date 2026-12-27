import type {
  CanvasNodeRecord,
  ComposeCanvasContextResponse,
  RunCanvasNodeRequest,
  RuntimeAdapter,
} from "@agent-canvas/shared";
import { firstString, objectRecord, stringFromRecord } from "../system/records";

export function runtimeAdapterFromCanvasNode(
  node: CanvasNodeRecord,
  request: RunCanvasNodeRequest,
): RuntimeAdapter {
  if (request.runtimeAdapter) return request.runtimeAdapter;
  const content = objectRecord(node.content);
  const metadata = objectRecord(node.metadata);
  const value =
    stringFromRecord(metadata, "runtimeAdapter") ||
    stringFromRecord(content, "runtimeAdapter") ||
    stringFromRecord(metadata, "tool") ||
    stringFromRecord(content, "tool");
  if (value === "claude" || value === "claude-code") return "claude-code";
  if (value === "codex" || value === "codex-cli") return "codex-cli";
  return "claude-code";
}

export function canvasNodeRunTitle(node: CanvasNodeRecord) {
  const content = objectRecord(node.content);
  const title = firstString(content, ["title", "label", "name"]) || node.nodeType;
  return `Run ${node.nodeType}: ${title}`;
}

export function canvasNodeRunPrompt(
  node: CanvasNodeRecord,
  composed: ComposeCanvasContextResponse,
  request: RunCanvasNodeRequest,
) {
  const instructionByType: Record<string, string> = {
    report:
      "Produce a concise report from this canvas node and its linked context. Summarize findings and name any artifact references you create.",
    data: "Inspect this data-oriented canvas node and its linked context. Produce a structured summary and note any files or data artifacts you create.",
    task: "Complete the task described by this canvas node using the linked context. Report what changed and any follow-up needed.",
    image:
      "Create an agent-backed image brief from this canvas node and its linked context. Do not call direct raster image generation; produce brief text or artifact references only.",
  };
  const parts = [
    instructionByType[node.nodeType] ?? "Run this canvas node using its linked context.",
    "",
    composed.prompt,
  ];
  const extra = request.prompt?.trim();
  if (extra) parts.push("", "## Additional run instruction", extra);
  return parts.join("\n").trim();
}
