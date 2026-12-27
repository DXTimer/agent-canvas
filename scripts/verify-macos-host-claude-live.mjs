const baseUrl = process.env.AGENT_CANVAS_BASE_URL ?? "http://127.0.0.1:43187";
const contextPath = process.env.AGENT_CANVAS_CONTEXT_PATH ?? process.cwd();
const turnTimeoutMs = Number(process.env.AGENT_CANVAS_TURN_TIMEOUT_MS ?? 120_000);

const firstMarker = "AGENT_CANVAS_HOST_TURN_ONE_OK";
const secondMarker = "AGENT_CANVAS_HOST_TURN_TWO_OK";
let sessionId;

async function jsonRequest(path, init) {
  const response = await fetch(new URL(path, baseUrl), {
    ...init,
    headers: {
      "content-type": "application/json",
      ...init?.headers,
    },
  });
  if (!response.ok) {
    throw new Error(`${path} returned ${response.status}: ${await response.text()}`);
  }
  return response.json();
}

async function waitForTurn(afterSequence, marker) {
  const deadline = Date.now() + turnTimeoutMs;
  let cursor = afterSequence;
  let assistantText = "";
  let sawTurn = false;
  let stopReason;
  let finishedAt;

  while (Date.now() < deadline) {
    const response = await jsonRequest(
      `/api/sessions/${encodeURIComponent(sessionId)}/runtime-events?afterSequence=${cursor}`,
    );
    for (const entry of response.events) {
      cursor = Math.max(cursor, entry.sequence);
      const event = entry.event;
      if (event.type === "turn_started") sawTurn = true;
      if (event.type === "message_chunk" && event.role === "assistant") {
        assistantText += event.text;
      }
      if (
        /401|oauth access token has expired|organization has disabled Claude subscription access/i.test(
          event.text ?? event.message ?? "",
        )
      ) {
        throw new Error(`Claude PTY authentication failed: ${event.text ?? event.message}`);
      }
      if (event.type === "error" && event.fatal) {
        throw new Error(`Claude PTY failed: ${event.message}`);
      }
      if (sawTurn && event.type === "turn_finished") {
        stopReason = event.stopReason;
        finishedAt = Date.now();
      }
    }
    if (finishedAt && assistantText.includes(marker)) {
      return { cursor, assistantText: assistantText.trim(), stopReason };
    }
    if (finishedAt && Date.now() - finishedAt > 5_000) {
      throw new Error(
        `Claude PTY turn finished without ${marker}. Output: ${assistantText.trim()}`,
      );
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
  }
  throw new Error(`Timed out waiting for Claude PTY turn containing ${marker}.`);
}

try {
  const contexts = await jsonRequest("/api/contexts?scope=local");
  const context = contexts.find((candidate) => candidate.path === contextPath);
  if (!context) throw new Error(`No local context exists for ${contextPath}.`);

  const created = await jsonRequest("/api/sessions", {
    method: "POST",
    body: JSON.stringify({
      contextId: context.id,
      runtimeAdapter: "claude-code",
      providerInstanceId: "claude-code",
      mode: "real",
      title: "Agent Canvas Host live Claude verification",
      prompt: `Use the Bash tool exactly once to run printf '${firstMarker}'. Then reply with exactly ${firstMarker}.`,
      launchOptions: {
        bypassPermissions: true,
        networkAccess: true,
      },
    }),
  });
  sessionId = created.session.id;

  const firstTurn = await waitForTurn(0, firstMarker);
  await jsonRequest(`/api/sessions/${encodeURIComponent(sessionId)}/follow-ups`, {
    method: "POST",
    body: JSON.stringify({
      text: `Use the Bash tool exactly once to run printf '${secondMarker}'. Then reply with exactly ${secondMarker}.`,
    }),
  });
  const secondTurn = await waitForTurn(firstTurn.cursor, secondMarker);

  console.log(
    JSON.stringify(
      {
        ok: true,
        provider: "claude-code",
        transport: "claude-pty",
        sessionId,
        firstTurn,
        secondTurn,
      },
      null,
      2,
    ),
  );
} finally {
  if (sessionId) {
    await fetch(new URL(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, baseUrl), {
      method: "POST",
    }).catch(() => {});
  }
}
