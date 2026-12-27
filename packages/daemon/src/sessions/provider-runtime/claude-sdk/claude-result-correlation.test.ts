import { expect, test } from "bun:test";
import { claudeResultCorrelation } from "./claude-result-correlation";
const current = "11111111-2222-3333-4444-555555555555",
  old = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
test("native result membership is exact, bounded and never inferred from result UUID or text", () => {
  expect(claudeResultCorrelation({}, current).status).toBe("absent");
  expect(claudeResultCorrelation({ user_message_uuid: current }, current).status).toBe("matched");
  expect(
    claudeResultCorrelation({ user_message_uuid: old, user_message_uuids: [current, old] }, current)
      .status,
  ).toBe("matched");
  expect(claudeResultCorrelation({ user_message_uuids: [current] }, current).status).toBe(
    "matched",
  );
  expect(claudeResultCorrelation({ user_message_uuid: old }, current).status).toBe("mismatched");
  expect(claudeResultCorrelation({ user_message_uuid: current }, undefined).status).toBe(
    "mismatched",
  );
  for (const input of [
    { user_message_uuid: null },
    { user_message_uuid: "not-uuid" },
    { user_message_uuids: [] },
    { user_message_uuids: [1] },
    { user_message_uuids: Array(65).fill(current) },
    { user_message_uuid: old, user_message_uuids: [current] },
  ])
    expect(claudeResultCorrelation(input, current)).toEqual({ status: "malformed" });
});
