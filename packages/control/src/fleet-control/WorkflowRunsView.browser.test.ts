import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

const chrome =
  process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
test.skipIf(!existsSync(chrome))(
  "rendered child navigation loads decisions/sessions, handles missing children and fences late responses",
  async () => {
    const bundle = await Bun.build({
      entrypoints: [`${import.meta.dir}/workflow-control-run.browser-fixture.tsx`],
      target: "browser",
      minify: true,
      define: { "process.env.NODE_ENV": JSON.stringify("production") },
    });
    expect(bundle.success).toBe(true);
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(request) {
        return new URL(request.url).pathname === "/fixture.js"
          ? new Response(bundle.outputs[0], { headers: { "Content-Type": "text/javascript" } })
          : new Response(
              '<!doctype html><html><body><main id="root"></main><script type="module" src="/fixture.js"></script></body></html>',
              { headers: { "Content-Type": "text/html" } },
            );
      },
    });
    const browser = await chromium.launch({ headless: true, executablePath: chrome });
    try {
      const page = await browser.newPage();
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${server.port}`);
      await page
        .getByRole("button", { name: "Review decision: decision-child", exact: true })
        .waitFor();
      await page
        .getByRole("button", { name: "Open child session: session-child", exact: true })
        .click();
      expect(await page.locator("#interaction-result").innerText()).toBe("session:session-child");
      await page.getByRole("button", { name: "Open child run: child-2", exact: true }).click();
      await page.getByText("Approve this child report?", { exact: true }).first().waitFor();
      // The decision is a form generated from its schema, not a JSON box.
      await page.locator("[data-workflow-decision-form]").first().waitFor();
      await page
        .getByRole("button", { name: "Open linked session: Child author", exact: true })
        .click();
      expect(await page.locator("#interaction-result").innerText()).toBe("session:session-child");
      await page.getByRole("textbox", { name: "Note", exact: true }).fill("Reviewed");
      await page.getByRole("button", { name: "Approve child", exact: true }).click();
      await page.waitForFunction(() =>
        document.getElementById("interaction-result")?.textContent?.startsWith("decision:"),
      );
      expect(await page.locator("#interaction-result").innerText()).toBe(
        'decision:child-2:decision-child:approve:{"note":"Reviewed"}',
      );
      await page.getByRole("button", { name: "Back to workflow run history", exact: true }).click();
      await page.getByRole("button", { name: "Open iteration 1: child-1", exact: true }).click();
      await page.getByText("Loading selected run", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Approve child", exact: true }).count()).toBe(
        0,
      );
      await page.getByRole("button", { name: "Fixture select root", exact: true }).click();
      await page.getByRole("button", { name: "Open child run: child-2", exact: true }).waitFor();
      await page.getByRole("button", { name: "Fixture release slow child", exact: true }).click();
      await page.waitForTimeout(200);
      expect(
        await page.getByRole("button", { name: "Open child run: child-2", exact: true }).count(),
      ).toBe(1);
      expect(await page.getByRole("button", { name: "Approve child", exact: true }).count()).toBe(
        0,
      );
      await page.getByRole("button", { name: "Fixture select missing", exact: true }).click();
      await page.getByText("Selected run unavailable", { exact: true }).waitFor();
      expect(await page.getByRole("button", { name: "Cancel run", exact: true }).count()).toBe(0);
      expect(
        await page.getByText("Child reservation has not started", { exact: true }).count(),
      ).toBe(1);
      for (const action of ["decision", "cancel"] as const) {
        for (const completion of ["success", "error"] as const) {
          await page.goto(`http://127.0.0.1:${server.port}`);
          await page.getByRole("button", { name: "Fixture delay actions", exact: true }).click();
          await page.getByRole("button", { name: "Open child run: child-2", exact: true }).click();
          await page
            .getByRole("button", {
              name: action === "decision" ? "Approve child" : "Cancel run",
              exact: true,
            })
            .click();
          await page.waitForFunction(
            (prefix) =>
              document.getElementById("interaction-result")?.textContent?.startsWith(prefix),
            `${action}:child-2`,
          );
          await page.getByRole("button", { name: "Fixture select root", exact: true }).click();
          await page
            .getByRole("button", { name: "Open child run: child-2", exact: true })
            .waitFor();
          // A failed subsequent read cannot repair an incorrectly applied old completion.
          await page.getByRole("button", { name: "Fixture fail reads", exact: true }).click();
          await page.getByText("Fixture refresh failed", { exact: true }).waitFor();
          await page
            .getByRole("button", {
              name: `Fixture release action ${completion}`,
              exact: true,
            })
            .click();
          await page.waitForTimeout(100);
          expect(
            await page
              .getByRole("button", {
                name: "Open child run: child-2",
                exact: true,
              })
              .count(),
          ).toBe(1);
          expect(
            await page
              .getByRole("button", {
                name: "Review decision: decision-child",
                exact: true,
              })
              .count(),
          ).toBe(1);
          expect(await page.getByText("Selected run unavailable", { exact: true }).count()).toBe(0);
          expect(await page.getByText("Stale child action failed", { exact: true }).count()).toBe(
            0,
          );
          expect(await page.getByText("Fixture refresh failed", { exact: true }).count()).toBe(1);
          expect(
            await page.getByRole("button", { name: "Cancel run", exact: true }).isEnabled(),
          ).toBe(true);
          await page
            .getByRole("button", {
              name: "Open linked session: session-root",
              exact: true,
            })
            .click();
          expect(await page.locator("#interaction-result").innerText()).toBe(
            "session:session-root",
          );
        }
      }
      expect(errors).toEqual([]);
    } finally {
      await browser.close();
      await server.stop(true);
    }
  },
  30000,
);
