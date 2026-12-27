import { describe, expect, test } from "bun:test";
import {
  LEGACY_SESSION_RUNTIME_MODES,
  SESSION_RUNTIME_MODES_CAPABILITY_ID,
  sessionRuntimeModesForHost,
} from "./host";
import { SESSION_RUNTIME_MODES } from "./sessions";

describe("session runtime-mode capability negotiation", () => {
  test("uses the explicitly advertised bounded mode set", () => {
    expect(
      sessionRuntimeModesForHost({
        capabilities: [
          {
            id: SESSION_RUNTIME_MODES_CAPABILITY_ID,
            label: "Runtime modes",
            available: true,
            values: [...SESSION_RUNTIME_MODES, "future-mode"],
          },
        ],
      }),
    ).toEqual(SESSION_RUNTIME_MODES);
  });

  test("limits pre-negotiation daemons to safe legacy-compatible modes", () => {
    expect(sessionRuntimeModesForHost({ capabilities: [] })).toEqual(LEGACY_SESSION_RUNTIME_MODES);
  });
});
