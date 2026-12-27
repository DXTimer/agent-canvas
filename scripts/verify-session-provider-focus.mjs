import assert from "node:assert/strict";
import { projectApprovalRequest } from "../packages/daemon/src/sessions/approval-lifecycle-store.ts";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import {
  insertRuntimeEvent,
  insertSession,
  upsertProviderSessionBinding,
} from "../packages/daemon/src/sessions/store.ts";

// Browser regression for session attention focus. Provider requests are
// fixtures; this checks keyboard navigation, not real provider acceptance.
export async function verifySessionProviderFocus({ page, db, context, output, restartDaemon }) {
  await page.setViewportSize({ width: 1440, height: 900 });
  for (const kind of ["approval", "input"]) {
    const id = `keyboard-${kind}`;
    const title = `Keyboard ${kind} request`;
    const timestamp = new Date().toISOString();
    insertSession(db, {
      id,
      hostId: context.hostId,
      contextId: context.id,
      title,
      prompt: "Keyboard navigation fixture",
      runtimeAdapter: "codex-cli",
      status: "needs_attention",
      createdAt: timestamp,
      updatedAt: timestamp,
    });
    upsertProviderSessionBinding(db, {
      sessionId: id,
      providerInstanceId: "codex-app-server",
      adapterSessionId: id,
      status: "running",
    });
    const event = {
      sessionId: id,
      providerInstanceId: "codex-app-server",
      providerKind: "codex-cli",
      timestamp,
      requestId: id,
      ...(kind === "approval"
        ? {
            type: "approval_request",
            approvalId: id,
            bindingId: id,
            tool: "Read fixture",
            detail: { path: "fixture.txt" },
          }
        : { type: "user_input_request", prompt: "Which output format?" }),
    };
    // The production provider service loads persisted bindings on startup.
    await restartDaemon();
    const sequence = insertRuntimeEvent(db, event);
    projectApprovalRequest(db, event, sequence);
    try {
      await page.goto(new URL(`?view=sessions&sessionId=${id}`, page.url()).href);
      const heading = page.getByRole("heading", { name: title, exact: true });
      await heading.waitFor();
      const control =
        kind === "approval"
          ? page.getByRole("button", { name: "Approve", exact: true })
          : page.getByRole("textbox", { name: "Answer", exact: true });
      await control.waitFor();
      await heading.click();
      await page.keyboard.press("Enter");
      await page.waitForFunction(
        (element) => element === document.activeElement,
        await control.elementHandle(),
        { timeout: 2000 },
      );
      await page.screenshot({ path: join(output, `keyboard-${kind}.png`), fullPage: true });
      assert(
        await control.evaluate((element) => element === document.activeElement),
        `Enter must focus the live ${kind} control after clicking session chrome`,
      );
      if (kind === "input") {
        await page.keyboard.type("JSON");
        assert.equal(await control.inputValue(), "JSON");
      }
    } catch (error) {
      await page.screenshot({ path: join(output, `keyboard-${kind}-failure.png`), fullPage: true });
      writeFileSync(
        join(output, `keyboard-${kind}-failure.txt`),
        await page.locator("body").innerText(),
      );
      throw error;
    }
  }
  console.log("Session provider keyboard focus browser regression passed.");
}
