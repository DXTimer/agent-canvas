import type { CanvasNode } from "./types";

function recordValue(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stringValue(value: unknown) {
  return typeof value === "string" ? value : "";
}

export function stringListValue(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function aiRunMetadata(node: CanvasNode) {
  return recordValue(recordValue(node.metadata).aiRun);
}

export function aiRunState(node: CanvasNode) {
  const state = stringValue(aiRunMetadata(node).state);
  return state === "starting" || state === "running" || state === "finished" || state === "failed"
    ? state
    : "";
}

export function runnableCanvasNode(node: CanvasNode) {
  if (node.kind === "source") return false;
  return (
    ["report", "data", "task", "agent_task"].includes(node.type) ||
    (node.type === "image" && !node.imageDataUrl)
  );
}
