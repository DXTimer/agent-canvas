import assert from "node:assert/strict";

export const prompt =
  "Use the native request_user_input_async tool once to ask 'Which live marker should I use?' with suggested answers Cobalt and Amber. This missing preference must be asked using the actual async tool, not plain text or the synchronous question tool. After asking, run the harmless terminal command sleep 20 so you remain working while I answer. Then reply only with the selected marker if an answer has arrived. Do not modify files.";
export const context = {
  id: "initial-context-proof",
  kind: "quote",
  label: "Initial rich context proof",
  text: "The marker choice is a missing user preference.",
};

export async function verify({
  page,
  origin,
  sessionId,
  evidence,
  screenshotPath,
  json,
  wait,
  nativeRecords,
}) {
  const endpoint = `${origin}/api/sessions/${sessionId}/conversation`;
  const history = () => json(`${endpoint}/history?limit=200`);
  let question;
  await wait(
    async () => {
      question = (await history()).events
        .map(({ event }) => event)
        .find((event) => event.type === "user_input_request" && event.responseMode === "message");
      return Boolean(question);
    },
    90000,
    "actual native asynchronous root question",
  );
  assert.ok(question.threadId && question.turnId && !question.parentThreadId);
  await page.getByRole("button", { name: "Cobalt", exact: true }).waitFor({ timeout: 20000 });
  const state = await json(endpoint);
  assert.equal(
    state.activeTurnId,
    question.turnId,
    "Answer must be sent during the same active native turn",
  );
  await page.getByRole("button", { name: "Cobalt", exact: true }).click();
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await wait(
    async () =>
      (await history()).events.some(
        ({ event }) =>
          event.type === "turn_finished" &&
          event.turnId === question.turnId &&
          !event.parentThreadId,
      ),
    90000,
    "native turn completes after asynchronous answer",
  );
  await wait(
    async () =>
      (await nativeRecords()).filter(
        (record) => record.userText !== undefined && record.turnId === question.turnId,
      ).length === 2,
    15000,
    "native initial prompt and distinct same-turn answer",
  );
  const native = (await nativeRecords()).filter(
    (record) => record.userText !== undefined && record.turnId === question.turnId,
  );
  assert.equal(native.length, 2);
  assert.notEqual(native[0].itemId, native[1].itemId);
  assert.ok(native[0].userText.includes(prompt));
  assert.ok(native[1].userText.includes("Cobalt") && !native[1].userText.includes(prompt));
  await page.setViewportSize({ width: 1440, height: 1600 });
  const checkPage = async (label) => {
    const rows = page
      .locator('article[data-sender="user"]')
      .filter({ has: page.locator(".session-activity-markdown-astryx") });
    await wait(
      async () => (await rows.count()) === 2,
      15000,
      `${label}: distinct visible user messages`,
    );
    await rows.first().scrollIntoViewIfNeeded();
    assert.equal(
      await rows.first().locator(".session-activity-markdown-astryx").innerText(),
      prompt,
    );
    assert.ok(
      (await rows.nth(1).locator(".session-activity-markdown-astryx").innerText()).includes(
        "Cobalt",
      ),
    );
    assert.ok(!(await rows.nth(1).innerText()).includes(prompt));
    assert.equal(await rows.first().getByText(context.label, { exact: true }).count(), 1);
    assert.equal(await rows.nth(1).getByText(context.label, { exact: true }).count(), 0);
    return {
      label,
      users: await rows.allTextContents(),
      initialContextCount: 1,
      answerContextCount: 0,
    };
  };
  evidence.liveProjection = await checkPage("live");
  const durable = await history();
  const users = durable.events.filter(
    ({ event }) =>
      event.type === "message_chunk" && event.role === "user" && event.turnId === question.turnId,
  );
  assert.equal(users.length, 2, "No initial-message duplicate in durable history");
  assert.equal(users[0].event.itemId, `user:${question.turnId}`);
  assert.equal(users[0].event.nativeItemId, native[0].itemId);
  assert.equal(users[1].event.itemId, native[1].itemId);
  assert.ok(users[0].event.submissionId);
  assert.ok(!users[1].event.submissionId, "Async answer cannot borrow original submission receipt");
  const submission = durable.submissions.find((value) => value.id === users[0].event.submissionId);
  assert.equal(submission.input.text, prompt);
  assert.deepEqual(submission.input.contexts, [context]);
  assert.ok(users[1].event.text.includes("Cobalt") && !users[1].event.text.includes(prompt));
  const paged = [];
  let before;
  for (let i = 0; i < 100; i++) {
    const value = await json(
      `${endpoint}/history?limit=1${before === undefined ? "" : `&beforeSequence=${before}`}`,
    );
    paged.push(...value.events);
    if (!value.hasMore) break;
    assert.ok(value.beforeSequence !== before);
    before = value.beforeSequence;
    if (i === 99) throw Error("One-item history pagination did not terminate");
  }
  const pagedUsers = paged
    .filter(
      ({ event }) =>
        event.type === "message_chunk" && event.role === "user" && event.turnId === question.turnId,
    )
    .sort((a, b) => a.firstSequence - b.firstSequence);
  assert.deepEqual(
    pagedUsers,
    users,
    "Single-item paginated history retains both complete identities and their text",
  );
  await page.screenshot({ path: screenshotPath.replace(/\.png$/, "-live.png"), fullPage: true });
  await page.reload({ waitUntil: "domcontentloaded" });
  evidence.refreshedProjection = await checkPage("refresh");
  await page.screenshot({ path: screenshotPath, fullPage: true });
  evidence.identity = {
    threadId: question.threadId,
    turnId: question.turnId,
    questionId: question.requestId,
    nativeUserItems: native.map((item) => ({ itemId: item.itemId, turnId: item.turnId })),
    projectedUserItems: users.map(({ event }) => ({
      itemId: event.itemId,
      nativeItemId: event.nativeItemId,
      submissionId: event.submissionId,
    })),
  };
  evidence.pagination = { pageSize: 1, records: paged.length, userMessages: pagedUsers.length };
  evidence.scenarios.push(
    "Actual native root async question answered from browser while its turn remains active",
    "Initial rich prompt and native same-turn answer remain visibly distinct before and after browser refresh",
    "Native user item identities and exact initial submission receipt survive durable and one-item paginated history",
  );
  evidence.limitations.push(
    "One local actual Codex session; no child async-tool claim, browser performance benchmark, daemon restart or remote-host claim.",
  );
  console.log(
    JSON.stringify({
      identity: evidence.identity,
      pagination: evidence.pagination,
      scenarios: evidence.scenarios,
    }),
  );
}
