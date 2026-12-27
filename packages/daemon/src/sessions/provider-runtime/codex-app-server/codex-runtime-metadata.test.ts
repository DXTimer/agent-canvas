import { describe, expect, test } from "bun:test";
import {
  runtimeMetadataFromThreadResult,
  runtimeModelFromRerouteNotification,
} from "./codex-app-server-provider";

describe("Codex app-server runtime metadata", () => {
  test("retains the provider-reported model from thread creation", () => {
    expect(
      runtimeMetadataFromThreadResult({
        thread: { id: "thread-1" },
        model: "gpt-5.6-sol",
        modelProvider: "openai",
      }),
    ).toEqual({ reportedModel: "gpt-5.6-sol", modelProvider: "openai" });
  });

  test("supports thread-nested metadata and ignores malformed values", () => {
    expect(
      runtimeMetadataFromThreadResult({
        thread: { id: "thread-2", model: " gpt-5.5-codex ", modelProvider: " openai " },
      }),
    ).toEqual({ reportedModel: "gpt-5.5-codex", modelProvider: "openai" });
    expect(runtimeMetadataFromThreadResult({ model: 42, modelProvider: null })).toEqual({
      reportedModel: undefined,
      modelProvider: undefined,
    });
  });

  test("uses the app-server reroute destination as the new reported model", () => {
    expect(
      runtimeModelFromRerouteNotification({
        threadId: "thread-2",
        turnId: "turn-2",
        fromModel: "gpt-5.6-sol",
        toModel: " gpt-5.5-codex ",
        reason: "highRiskCyberActivity",
      }),
    ).toBe("gpt-5.5-codex");
    expect(runtimeModelFromRerouteNotification({ toModel: " " })).toBeUndefined();
  });
});
