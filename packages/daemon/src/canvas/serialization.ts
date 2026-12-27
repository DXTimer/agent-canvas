import type { CanvasNodeRecord } from "@agent-canvas/shared";
import { firstString, objectRecord, stringFromRecord } from "../system/records";

export function serializeCanvasComposition(nodes: CanvasNodeRecord[], sourceNodeId: string) {
  const source = nodes.find((node) => node.id === sourceNodeId);
  const contextNodes = nodes.filter((node) => node.id !== sourceNodeId);
  const lines = ["Use the following canvas context to start work."];
  if (source) {
    lines.push("", "## Source node", serializeCanvasNodeForPrompt(source));
  }
  if (contextNodes.length) {
    lines.push("", "## Linked context");
    for (const node of contextNodes) lines.push(serializeCanvasNodeForPrompt(node));
  }
  return lines.join("\n").trim();
}

function serializeCanvasNodeForPrompt(node: CanvasNodeRecord) {
  const content = objectRecord(node.content);
  const metadata = objectRecord(node.metadata);
  const title = firstString(content, ["title", "label", "name"]) || node.nodeType;
  const body = firstString(content, ["body", "text", "sub", "description", "dataMeta", "summary"]);
  const parts = [`- [${node.nodeType}] ${title}`];
  if (body) parts.push(`  ${body}`);
  if (node.referencedRecordId) parts.push(`  referencedRecordId: ${node.referencedRecordId}`);
  const hostId = stringFromRecord(metadata, "hostId") || stringFromRecord(content, "hostId");
  const contextId =
    stringFromRecord(metadata, "contextId") || stringFromRecord(content, "contextId");
  const projectId =
    stringFromRecord(metadata, "projectId") || stringFromRecord(content, "projectId");
  if (hostId) parts.push(`  hostId: ${hostId}`);
  if (contextId) parts.push(`  contextId: ${contextId}`);
  if (projectId) parts.push(`  projectId: ${projectId}`);
  return parts.join("\n");
}
