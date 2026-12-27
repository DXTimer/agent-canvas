import { describe, expect, test } from "bun:test";
import type { RuntimeEvent } from "@agent-canvas/shared";
import type { ClaudeHookRecord } from "../../terminal/claude-hook-events";
import { mapClaudeHookRecord, mapCodexJsonEvent } from "./runtime-event-mappers";
import { projectRuntimeEvent } from "./normalized-event-projection";

// Verification-driver end-to-end check: start from the exact raw serialized
// lines the live pipeline consumes (a Claude hook-log JSONL line and a Codex
// stdout JSON line), run parse -> mapper -> projection, and confirm the
// projected NormalizedEventRecord's coarse type/level and concrete summary/body.
// The mapper + projection ARE the sole NormalizedEventRecord path for these
// sources now, so the expectations are pinned explicitly (no old direct
// normalizer to diff against — it has been deleted).

const envelope = {
  sessionId: "s1",
  providerInstanceId: "p1",
  providerKind: "claude-code" as const,
  timestamp: "2026-07-04T00:00:00.000Z",
};

function firstProjected(events: RuntimeEvent[]) {
  for (const event of events) {
    const projected = projectRuntimeEvent(event);
    if (projected) return projected;
  }
  throw new Error("no projectable event produced");
}

describe("e2e projection from raw serialized lines", () => {
  test("Claude PermissionRequest hook line -> observation without a fictitious actionable approval", () => {
    const rawHookLine = JSON.stringify({
      timestamp: "2026-07-04T12:34:56.000Z",
      input: {
        hook_event_name: "PermissionRequest",
        tool_name: "Bash",
        file_path: "/repo/danger.sh",
        tool_input: { command: "rm -rf build" },
      },
    });

    // Parse the JSONL line exactly as the ingestor does, then map -> project.
    const hookRecord = JSON.parse(rawHookLine) as ClaudeHookRecord;
    const events = mapClaudeHookRecord(hookRecord, envelope);
    expect(events).toEqual([
      expect.objectContaining({
        type: "runtime_observation",
        source: "claude-hooks",
        attention: expect.objectContaining({ kind: "approval", state: "waiting" }),
      }),
    ]);
    expect(events.map(projectRuntimeEvent)).toEqual([null]);
  });

  test("Codex command_execution completed line -> tool_activity/info", () => {
    const rawJsonLine = JSON.stringify({
      type: "item.completed",
      item: { type: "command_execution", id: "cmd_1", command: "bun test", exit_code: 0 },
    });

    const event = JSON.parse(rawJsonLine) as Record<string, unknown>;
    const projected = firstProjected(
      mapCodexJsonEvent(event, { ...envelope, rawLine: rawJsonLine }),
    );

    expect(projected.type).toBe("tool_activity");
    expect(projected.level).toBe("info");
    expect(projected.summary).toBe("Finished bun test.");
  });

  test("Codex nonzero exit line projects a failed tool summary", () => {
    const event = {
      type: "item.completed",
      item: { type: "command_execution", command: "bun test", exit_code: 2 },
    };
    const projected = firstProjected(mapCodexJsonEvent(event, envelope));
    expect(projected.type).toBe("tool_activity");
    expect(projected.summary).toBe("bun test failed.");
  });
});
