import type { CanvasNode } from "./types";

export type HarnessOutputStep = {
  text: string;
  status: string;
  detail?: string;
};

export type HarnessDocumentBlock =
  | { kind: "heading"; level: number; text: string }
  | { kind: "paragraph"; text: string }
  | { kind: "quote"; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "code"; language: string; text: string };

export type HarnessOutputView =
  | {
      kind: "checklist";
      schema: string;
      label: string;
      state: string;
      revision: number;
      updatedAt: string;
      historyCount: number;
      steps: HarnessOutputStep[];
      explanation: string;
    }
  | {
      kind: "document";
      schema: string;
      label: string;
      state: string;
      revision: number;
      updatedAt: string;
      historyCount: number;
      text: string;
      sourcePath?: string;
    }
  | {
      kind: "artifact";
      schema: string;
      label: string;
      state: string;
      revision: number;
      updatedAt: string;
      historyCount: number;
      filePath: string;
      url: string;
      version: string;
      description: string;
      warnings: string[];
    }
  | {
      kind: "task";
      schema: string;
      label: string;
      state: string;
      revision: number;
      updatedAt: string;
      historyCount: number;
      taskId: string;
      subject: string;
      description: string;
      activeForm: string;
      owner: string;
      blockedBy: string[];
    };

export function harnessOutputView(node: CanvasNode | undefined): HarnessOutputView | null {
  if (!node) return null;
  const stored = record(node.persistedContent?.harnessOutput);
  const schema = string(stored.schema);
  if (!schema) return null;
  const payload = record(stored.payload);
  const common = {
    schema,
    label: schemaLabel(schema),
    state: string(stored.state) || "current",
    revision: number(stored.revision, 1),
    updatedAt: string(stored.updatedAt),
    historyCount: Array.isArray(stored.history) ? stored.history.length : 0,
  };

  if (schema === "claude.todo-list@1") {
    return {
      ...common,
      kind: "checklist",
      explanation: "",
      steps: records(payload.todos).map((todo) => ({
        text: string(todo.content),
        status: string(todo.status) || "pending",
        detail: string(todo.activeForm) || undefined,
      })),
    };
  }
  if (schema === "codex.turn-plan@1") {
    return {
      ...common,
      kind: "checklist",
      explanation: string(payload.explanation),
      steps: records(payload.plan).map((step) => ({
        text: string(step.step),
        status: string(step.status) || "pending",
      })),
    };
  }
  if (schema === "acp.session-plan@1") {
    return {
      ...common,
      kind: "checklist",
      explanation: "",
      steps: records(payload.entries).map((entry) => ({
        text: string(entry.content),
        status: string(entry.status) || "pending",
        detail: string(entry.priority) || undefined,
      })),
    };
  }
  if (schema === "claude.plan-document@1") {
    const sourcePath = string(payload.planPath);
    return {
      ...common,
      kind: "document",
      text: string(payload.plan),
      ...(sourcePath ? { sourcePath } : {}),
    };
  }
  if (schema === "codex.plan-item@1") {
    return {
      ...common,
      kind: "document",
      text: string(payload.text),
    };
  }
  if (schema === "claude.artifact@1") {
    const input = record(payload.input);
    const output = record(payload.output);
    return {
      ...common,
      kind: "artifact",
      filePath: string(output.path) || string(input.filePath),
      url: string(output.url),
      version: string(output.version),
      description: string(input.description),
      warnings: stringArray(output.warnings),
    };
  }
  if (schema === "claude.task@1") {
    const task = record(payload.task);
    return {
      ...common,
      kind: "task",
      taskId: string(task.taskId),
      subject: string(task.subject),
      description: string(task.description),
      activeForm: string(task.activeForm),
      owner: string(task.owner),
      blockedBy: stringArray(task.blockedBy),
    };
  }
  return null;
}

export function harnessOutputDone(status: string) {
  return status === "completed" || status === "done";
}

export function harnessOutputActive(status: string) {
  return status === "in_progress" || status === "inProgress";
}

export function harnessDocumentBlocks(value: string): HarnessDocumentBlock[] {
  const lines = value.replaceAll("\r\n", "\n").split("\n");
  const blocks: HarnessDocumentBlock[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index++;
      continue;
    }

    const fence = line.match(/^\s*```([\w-]*)\s*$/);
    if (fence) {
      const content: string[] = [];
      index++;
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index] ?? "")) {
        content.push(lines[index] ?? "");
        index++;
      }
      if (index < lines.length) index++;
      blocks.push({ kind: "code", language: fence[1] ?? "", text: content.join("\n") });
      continue;
    }

    const heading = line.match(/^\s*(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      blocks.push({
        kind: "heading",
        level: heading[1]?.length ?? 1,
        text: heading[2] ?? "",
      });
      index++;
      continue;
    }

    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = [];
      while (index < lines.length && /^\s*>\s?/.test(lines[index] ?? "")) {
        quote.push((lines[index] ?? "").replace(/^\s*>\s?/, ""));
        index++;
      }
      blocks.push({ kind: "quote", text: quote.join("\n") });
      continue;
    }

    const list = line.match(/^\s*(?:(\d+)[.)]|([-*+]))\s+(.+)$/);
    if (list) {
      const ordered = Boolean(list[1]);
      const items: string[] = [];
      while (index < lines.length) {
        const candidate = (lines[index] ?? "").match(/^\s*(?:(\d+)[.)]|([-*+]))\s+(.+)$/);
        if (!candidate || Boolean(candidate[1]) !== ordered) break;
        items.push(candidate[3] ?? "");
        index++;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    const paragraph: string[] = [line.trim()];
    index++;
    while (index < lines.length) {
      const candidate = lines[index] ?? "";
      if (
        !candidate.trim() ||
        /^\s*```/.test(candidate) ||
        /^\s*#{1,6}\s+/.test(candidate) ||
        /^\s*>\s?/.test(candidate) ||
        /^\s*(?:(\d+)[.)]|[-*+])\s+/.test(candidate)
      ) {
        break;
      }
      paragraph.push(candidate.trim());
      index++;
    }
    blocks.push({ kind: "paragraph", text: paragraph.join(" ") });
  }

  return blocks;
}

function schemaLabel(schema: string) {
  switch (schema) {
    case "claude.todo-list@1":
      return "Claude task list";
    case "claude.plan-document@1":
      return "Claude plan document";
    case "claude.artifact@1":
      return "Claude artifact";
    case "claude.task@1":
      return "Claude task";
    case "codex.turn-plan@1":
      return "Codex turn plan";
    case "codex.plan-item@1":
      return "Codex plan item";
    case "acp.session-plan@1":
      return "ACP session plan";
    default:
      return schema;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function records(value: unknown) {
  return Array.isArray(value) ? value.map(record) : [];
}

function string(value: unknown) {
  return typeof value === "string" ? value : "";
}

function number(value: unknown, fallback: number) {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function stringArray(value: unknown) {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}
