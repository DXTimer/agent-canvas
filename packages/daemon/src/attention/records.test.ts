import { describe, expect, test } from "bun:test";
import { attentionTypeForEvent } from "./records";

describe("attentionTypeForEvent", () => {
  test("makes both a completed turn and a completed session reviewable", () => {
    expect(attentionTypeForEvent("turn_finished")).toBe("review_ready");
    expect(attentionTypeForEvent("session_finished")).toBe("review_ready");
  });

  test("keeps progress events out of the attention inbox", () => {
    expect(attentionTypeForEvent("progress")).toBeNull();
  });
});
