const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type ClaudeResultCorrelation = {
  status: "absent" | "matched" | "mismatched" | "malformed";
  userMessageUuid?: string;
  userMessageUuids?: string[];
};

/** These SDK fields echo consumed input UUIDs; result.uuid identifies the result itself. */
export function claudeResultCorrelation(
  value: { user_message_uuid?: unknown; user_message_uuids?: unknown },
  currentTurnId: string | undefined,
): ClaudeResultCorrelation {
  const single = value.user_message_uuid,
    list = value.user_message_uuids;
  if (single === undefined && list === undefined) return { status: "absent" };
  if (
    (single !== undefined && (typeof single !== "string" || !UUID.test(single))) ||
    (list !== undefined &&
      (!Array.isArray(list) ||
        list.length === 0 ||
        list.length > 64 ||
        list.some((id) => typeof id !== "string" || !UUID.test(id))))
  )
    return { status: "malformed" };
  const ids = list as string[] | undefined;
  if (single !== undefined && ids && !ids.includes(single as string))
    return { status: "malformed" };
  const matches = Boolean(
    currentTurnId && (ids ? ids.includes(currentTurnId) : single === currentTurnId),
  );
  return {
    status: matches ? "matched" : "mismatched",
    ...(typeof single === "string" ? { userMessageUuid: single } : {}),
    ...(ids ? { userMessageUuids: [...ids] } : {}),
  };
}
