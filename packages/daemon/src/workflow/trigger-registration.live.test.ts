import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createTriggerRegistration } from "./trigger-registration";

// Explicit opt-in. The hook stays disabled, has a reserved .invalid destination,
// and is removed in finally. This proves provider registration, not delivery.
test.skipIf(process.env.AGENT_CANVAS_LIVE_WEBHOOK_REGISTRATION !== "1")(
  "real GitHub registration can be prepared, reconciled and verified",
  async () => {
    const repository = process.env.AGENT_CANVAS_WEBHOOK_TEST_REPOSITORY;
    if (!repository || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
      throw new Error("Set an explicit webhook acceptance repository.");
    const auth = Bun.spawn(["gh", "auth", "token", "--hostname", "github.com"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const token = (await new Response(auth.stdout).text()).trim();
    if ((await auth.exited) || !token) throw new Error("GitHub CLI authorization is unavailable.");
    const collection = `https://api.github.com/repos/${repository}/hooks`;
    const callback = `https://canvas-acceptance.invalid/${randomUUID()}`;
    const registration = {
      bindingId: "live",
      collectionUrl: collection,
      body: {
        name: "web",
        active: false,
        events: ["pull_request"],
        config: { url: callback, content_type: "json", insecure_ssl: "0" },
      },
      callbackPointer: "/config/url",
      secretPointer: "/config/secret",
      idPointer: "/id",
      enabledPointer: "/active",
    };
    const register = createTriggerRegistration({
      authorize: async () => ({ urlPrefix: collection, token }),
    });
    try {
      const first = await register(registration, "github", randomUUID(), callback);
      const again = await register(registration, "github", randomUUID(), callback);
      expect(again.id).toBe(first.id);
      expect(await register(registration, "github", "", callback, true)).toEqual(first);
    } finally {
      const response = await fetch(collection, {
        headers: { authorization: `Bearer ${token}` },
        redirect: "error",
      });
      expect(response.ok).toBe(true);
      const hooks = (await response.json()) as { id: number; config: { url: string } }[];
      for (const hook of hooks.filter((hook) => hook.config.url === callback)) {
        const deleted = await fetch(`${collection}/${hook.id}`, {
          method: "DELETE",
          headers: { authorization: `Bearer ${token}` },
          redirect: "error",
        });
        expect(deleted.status).toBe(204);
      }
    }
  },
  60_000,
);
