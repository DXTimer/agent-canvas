export const CANVAS_TOOL_DOTS: Record<string, string> = {
  claude: "#d98a4f",
  codex: "#7aa7e0",
  gemini: "#a371f7",
  cursor: "#7fd4c8",
  "image-gen": "#e08aa7",
  postgres: "#7aa7e0",
  agent: "#7a7a83",
  source: "#7aa7e0",
};

// Plain, human-readable labels for each node kind (shown on the card in sentence
// case, replacing the raw snake_case/uppercase machine names).
export const CANVAS_KIND_LABELS: Record<string, string> = {
  chat: "Note",
  text: "Note",
  session: "Session",
  source: "Source",
  report: "Report",
  image: "Image",
  data: "Data",
  task: "Task",
  agent_task: "Agent task",
};

// `kind` is a free-form string, so any value not in the map above still gets a
// tidy label: underscores → spaces, first letter capitalized (e.g. "host_status"
// → "Host status") instead of a raw machine name.
export function canvasKindLabel(kind: string): string {
  const mapped = CANVAS_KIND_LABELS[kind];
  if (mapped) return mapped;
  const spaced = kind.replaceAll("_", " ").trim();
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : kind;
}

export const CANVAS_KIND_META: Record<string, { fg: string; bg: string }> = {
  chat: { fg: "#d8a9c4", bg: "rgba(224,138,167,.12)" },
  session: { fg: "#9bc0f0", bg: "rgba(68,147,248,.12)" },
  source: { fg: "#9bbef0", bg: "rgba(122,167,224,.12)" },
  report: { fg: "#e0b48a", bg: "rgba(217,138,79,.12)" },
  image: { fg: "#e0a9c0", bg: "rgba(224,138,167,.12)" },
  data: { fg: "#9bbef0", bg: "rgba(122,167,224,.12)" },
  task: { fg: "#b7c68a", bg: "rgba(178,190,112,.12)" },
  agent_task: { fg: "#d8b4fe", bg: "rgba(216,180,254,.12)" },
  claude_todo_list: { fg: "#e4a56f", bg: "rgba(217,138,79,.14)" },
  claude_plan_document: { fg: "#e4a56f", bg: "rgba(217,138,79,.14)" },
  claude_artifact: { fg: "#e4a56f", bg: "rgba(217,138,79,.14)" },
  claude_task: { fg: "#e4a56f", bg: "rgba(217,138,79,.14)" },
  codex_turn_plan: { fg: "#9bc0f0", bg: "rgba(68,147,248,.14)" },
  codex_plan_item: { fg: "#9bc0f0", bg: "rgba(68,147,248,.14)" },
  acp_session_plan: { fg: "#d8b4fe", bg: "rgba(163,113,247,.14)" },
};

export function canvasPortColor(colors: Record<string, string>, port: string) {
  return port === "green" ? colors.green : colors.blue;
}

export function canvasAiRunStyle(colors: Record<string, string>, state: string) {
  if (state === "running" || state === "starting")
    return { label: state === "starting" ? "starting" : "running", fg: colors.blue, bg: "#101827" };
  if (state === "finished") return { label: "finished", fg: colors.green, bg: "#0f1c14" };
  if (state === "failed") return { label: "failed", fg: colors.red, bg: "#211012" };
  return { label: "", fg: "#7a7a83", bg: "#17171b" };
}
