import { expect, test } from "bun:test";
import type { ProviderSessionBinding, SessionRecord } from "@agent-canvas/shared";
import {
  authoritativeNativeBinding,
  permitsLegacyIdentityBackfill,
} from "./native-session-identity";
import { createRuntimeAdapterDispatch } from "../runtime-adapter-dispatch";

const session = { id: "canvas", runtimeAdapter: "claude-code" } as SessionRecord;
const binding: ProviderSessionBinding = {
  sessionId: "canvas",
  providerInstanceId: "sdk",
  status: "starting",
  runtimePayload: { cwd: "/private/workspace" },
};

test("slow structured startup cannot invoke legacy Canvas-ID discovery; PTY keeps its fallback", () => {
  const adopted: string[] = [];
  const make = (transport: "claude-sdk" | "claude-pty") =>
    createRuntimeAdapterDispatch({
      handlers: {
        "claude-code": {
          start: () => {},
          resume: () => {},
          followUp: () => {},
          resolveAdapterSessionId: () => "canvas",
        },
      },
      canResolveAdapterSessionId: () => permitsLegacyIdentityBackfill(transport),
      onMissingFollowUp: () => {},
      onResolvedAdapterSessionId: (_, id) => adopted.push(id),
    });
  expect(make("claude-sdk").resolveAdapterSessionId(session)).toBe("");
  expect(adopted).toEqual([]);
  expect(make("claude-pty").resolveAdapterSessionId(session)).toBe("canvas");
  expect(adopted).toEqual(["canvas"]);
  expect(permitsLegacyIdentityBackfill(undefined)).toBe(false);
});

test("native identity adopts missing/poisoned bindings, synchronizes resume cursor, and fences foreign or stale identities", () => {
  const adopted = authoritativeNativeBinding(session, binding, "sdk", "native");
  expect(adopted).toEqual({ ...binding, adapterSessionId: "native", resumeCursor: "native" });
  expect(
    authoritativeNativeBinding(
      { ...session, adapterSessionId: "canvas" },
      { ...binding, adapterSessionId: "canvas", resumeCursor: "canvas" },
      "sdk",
      "native",
    ),
  ).toEqual(adopted);
  expect(authoritativeNativeBinding(session, binding, "wrong-instance", "native")).toBeUndefined();
  expect(
    authoritativeNativeBinding(session, { ...binding, adapterSessionId: "known" }, "sdk", "other"),
  ).toBeUndefined();
  expect(
    authoritativeNativeBinding({ ...session, adapterSessionId: "known" }, binding, "sdk", "other"),
  ).toBeUndefined();
  expect(authoritativeNativeBinding(session, binding, "sdk", "canvas")?.adapterSessionId).toBe(
    "canvas",
  );
  // Native rewind explicitly commits the new binding before updating the row.
  expect(
    authoritativeNativeBinding(
      { ...session, adapterSessionId: "old" },
      { ...binding, adapterSessionId: "rewound" },
      "sdk",
      "rewound",
    )?.resumeCursor,
  ).toBe("rewound");
});
