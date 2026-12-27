export type ClaudeNativeTaskFact = {
  workId: string;
  workKind: "background" | "subagent" | "workflow";
  status: "in_progress" | "paused" | "completed" | "failed" | "cancelled";
};

const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

/** Only provider lifecycle records carry authority; ordinary conversation text does not. */
export function claudeNativeTaskFacts(entry: Record<string, unknown>): ClaudeNativeTaskFact[] {
  const attachment = entry.type === "attachment" ? object(entry.attachment) : undefined;
  if (attachment?.type === "task_status") {
    const workId = attachment.taskId;
    const workKind =
      attachment.taskType === "local_bash"
        ? "background"
        : attachment.taskType === "local_agent"
          ? "subagent"
          : attachment.taskType === "local_workflow"
            ? "workflow"
            : undefined;
    const status = taskStatus(attachment.status);
    return typeof workId === "string" &&
      workId.length > 0 &&
      workId.length <= 256 &&
      workKind &&
      status
      ? [
          {
            workId,
            workKind,
            status,
          },
        ]
      : [];
  }
  let text: string | undefined;
  const nativeQueue =
    entry.type === "queue-operation" &&
    entry.operation === "enqueue" &&
    typeof entry.sessionId === "string";
  if (
    attachment?.type === "queued_command" &&
    object(attachment.origin)?.kind === "task-notification"
  ) {
    text = typeof attachment.prompt === "string" ? attachment.prompt : undefined;
  } else if (nativeQueue && typeof entry.content === "string") {
    text = entry.content;
  } else if (
    entry.type === "user" &&
    entry.promptSource === "system" &&
    object(entry.origin)?.kind === "task-notification"
  ) {
    const content = object(entry.message)?.content;
    text =
      typeof content === "string"
        ? content
        : Array.isArray(content)
          ? content
              .filter((block) => object(block)?.type === "text")
              .map((block) => object(block)?.text)
              .join("\n")
          : undefined;
  }
  if (!text) return [];
  const facts: ClaudeNativeTaskFact[] = [];
  for (const match of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const workId = match[1]?.match(/<task-id>([^<\s]{1,256})<\/task-id>/)?.[1];
    const status = taskStatus(match[1]?.match(/<status>([^<\s]+)<\/status>/)?.[1]);
    if (nativeQueue) {
      const toolId = match[1]?.match(/<tool-use-id>(toolu_[^<\s]{1,256})<\/tool-use-id>/)?.[1];
      const output = match[1]
        ?.match(/<output-file>([^<]+)<\/output-file>/)?.[1]
        ?.split("/")
        .at(-1);
      if (
        text.trim() !== match[0] ||
        !toolId ||
        (output !== `${workId}.output` && output !== `agent-${workId}.output`)
      )
        continue;
    }
    if (workId && status && status !== "in_progress" && status !== "paused")
      facts.push({ workId, workKind: "background", status });
  }
  return facts;
}

function taskStatus(value: unknown): ClaudeNativeTaskFact["status"] | undefined {
  switch (value) {
    case "running":
    case "in_progress":
      return "in_progress";
    case "paused":
      return "paused";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
    case "killed":
    case "cancelled":
      return "cancelled";
  }
}
