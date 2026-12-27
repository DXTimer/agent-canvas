import { expect, test } from "bun:test";
import type { HostRecord } from "@agent-canvas/shared";
import { assertHostProtocol } from "./host-protocol";
test("owning-host version gates reject absent, disabled and different protocol advertisements", () => {
  for (const capability of [
    "coding.conversation.v1",
    "coding.review.v1",
    "provider.setup.v1",
  ] as const) {
    for (const capabilities of [
      [],
      [{ id: capability, available: false, values: ["1"] }],
      [{ id: capability, available: true, values: ["2"] }],
    ]) {
      try {
        assertHostProtocol({ capabilities } as HostRecord, capability);
        throw new Error("Expected rejection");
      } catch (error) {
        expect((error as { status?: number }).status).toBe(409);
      }
    }
    expect(() =>
      assertHostProtocol(
        {
          capabilities: [{ id: capability, available: true, label: capability, values: ["1"] }],
        } as HostRecord,
        capability,
      ),
    ).not.toThrow();
  }
});
