import { createHash } from "node:crypto";
import { describe, expect, mock, test } from "bun:test";
import { createAgentOutputCapture } from "./agent-output-capture";

describe("agent output capture", () => {
  test("validates authority before storage and owns content provenance", async () => {
    const events: string[] = [];
    const putBytes = mock(async (bytes: Uint8Array, mediaType: string) => {
      events.push("put");
      return { sha256: createHash("sha256").update(bytes).digest("hex"), mediaType };
    });
    const validateOutputAsAgent = mock((_sessionId, _runId, request) => {
      events.push("validate");
      expect(request.metadata).toEqual({
        acceptanceScenario: "unit",
        mediaType: "text/plain",
        sizeBytes: 7,
        capturedByAgentSessionId: "parent-session",
      });
    });
    const recordOutputAsAgent = mock((_sessionId, _runId, request) => {
      events.push("record");
      return { id: "output-1", ...request };
    });
    const promoteOutputAsAgent = mock(async () => {
      events.push("promote");
      return { id: "output-1", promotedSourceItemId: "source-1" };
    });
    const capture = createAgentOutputCapture({
      contentStore: { putBytes } as never,
      actions: {
        validateOutputAsAgent,
        recordOutputAsAgent,
        promoteOutputAsAgent,
      } as never,
    });

    const result = await capture("parent-session", "child-run", {
      kind: "report",
      title: "Agent report",
      content: "report\n",
      mediaType: "text/plain",
      metadata: {
        acceptanceScenario: "unit",
        mediaType: "forged/type",
        capturedByAgentSessionId: "forged-session",
      },
      promote: { sensitivity: "internal" },
    });

    expect(events).toEqual(["validate", "put", "record", "promote"]);
    expect(result).toMatchObject({
      output: { id: "output-1", promotedSourceItemId: "source-1" },
      promoted: true,
    });
  });

  test("retains no bytes when authority validation fails", async () => {
    const putBytes = mock(async () => ({ sha256: "a".repeat(64) }));
    const capture = createAgentOutputCapture({
      contentStore: { putBytes } as never,
      actions: {
        validateOutputAsAgent: () => {
          throw new Error("agent did not create this child work");
        },
        recordOutputAsAgent: mock(() => undefined),
        promoteOutputAsAgent: mock(() => Promise.resolve(undefined)),
      } as never,
    });

    await expect(capture("other-session", "child-run", request())).rejects.toThrow(
      "agent did not create this child work",
    );
    expect(putBytes).not.toHaveBeenCalled();
  });

  test("rejects invalid JSON and UTF-8 payloads over one MiB before storage", async () => {
    const putBytes = mock(async () => ({ sha256: "a".repeat(64) }));
    const capture = createAgentOutputCapture({
      contentStore: { putBytes } as never,
      actions: {
        validateOutputAsAgent: mock(() => undefined),
        recordOutputAsAgent: mock(() => undefined),
        promoteOutputAsAgent: mock(() => Promise.resolve(undefined)),
      } as never,
    });

    await expect(
      capture("parent-session", "child-run", {
        ...request(),
        content: "{not-json}",
        mediaType: "application/json",
      }),
    ).rejects.toThrow("JSON output is invalid");
    await expect(
      capture("parent-session", "child-run", {
        ...request(),
        content: "é".repeat(600_000),
      }),
    ).rejects.toThrow("exceeds 1 MiB");
    expect(putBytes).not.toHaveBeenCalled();
  });
});

function request() {
  return {
    kind: "report" as const,
    title: "Agent report",
    content: "report\n",
    mediaType: "text/plain" as const,
    metadata: {},
  };
}
