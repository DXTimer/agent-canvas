import { expect, test } from "bun:test";
import { createTriggerRegistration } from "./trigger-registration";

const collection = "https://api.provider.test/repos/team/app/hooks";
const callback = "https://events.example.test/v3/ingest/customer/endpoint/incarnation";
const registration = {
  bindingId: "binding",
  collectionUrl: collection,
  body: { active: true, events: ["pull_request"], config: { url: callback, content_type: "json" } },
  callbackPointer: "/config/url",
  secretPointer: "/config/secret",
  idPointer: "/id",
  enabledPointer: "/active",
};
function provider() {
  const hooks: Record<string, unknown>[] = [];
  const calls: { method: string; path: string }[] = [];
  let uncertainCreate = false;
  const run = createTriggerRegistration({
    authorize: async (binding, integration) => {
      expect([binding, integration]).toEqual(["binding", "connected-provider"]);
      return { urlPrefix: collection, token: "test-token" };
    },
    fetchImpl: (async (url: Parameters<typeof fetch>[0], options?: RequestInit) => {
      const method = options!.method!;
      const path = String(url);
      calls.push({ method, path });
      expect(new Headers(options!.headers).get("authorization")).toBe("Bearer test-token");
      expect(options!.redirect).toBe("error");
      if (method === "POST" || method === "PATCH") {
        const body = JSON.parse(String(options!.body));
        expect(body.config.secret).toBe("signing-key");
        delete body.config.secret;
        const hook = { id: 1, ...body };
        hooks.splice(0, hooks.length, hook);
        if (method === "POST" && uncertainCreate) {
          uncertainCreate = false;
          throw new Error("connection lost after create");
        }
        return Response.json(hook);
      }
      return Response.json(path === collection ? hooks : hooks[0]);
    }) as unknown as typeof fetch,
  });
  return {
    run,
    hooks,
    calls,
    loseCreateResponse: () => {
      uncertainCreate = true;
    },
  };
}
test("registration creates, verifies and reconciles an uncertain create without duplicating", async () => {
  const p = provider();
  p.loseCreateResponse();
  await expect(p.run(registration, "connected-provider", "signing-key", callback)).rejects.toThrow(
    "connection lost",
  );
  expect(await p.run(registration, "connected-provider", "signing-key", callback)).toEqual({
    id: "1",
    callback,
  });
  expect(p.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  expect(p.calls.filter((call) => call.method === "PATCH")).toHaveLength(1);
  p.calls.length = 0;
  await p.run(registration, "connected-provider", "", callback, true);
  expect(p.calls.every((call) => call.method === "GET")).toBe(true);
  p.hooks[0].active = false;
  await expect(p.run(registration, "connected-provider", "", callback, true)).rejects.toThrow(
    "does not match",
  );
});
test("registration refuses credentials outside the connected repository before any request", async () => {
  for (const url of [
    "https://evil.test/hooks",
    "https://api.provider.test/repos/team/another/hooks",
    `${collection}/../other`,
    `${collection}2`,
  ]) {
    const p = provider();
    await expect(
      p.run({ ...registration, collectionUrl: url }, "connected-provider", "signing-key", callback),
    ).rejects.toThrow("outside");
    expect(p.calls).toHaveLength(0);
  }
});
test("registration refuses a substituted callback, inline secrets and duplicate provider hooks", async () => {
  const p = provider();
  await expect(
    p.run(registration, "connected-provider", "signing-key", "https://other.test/"),
  ).rejects.toThrow("callback");
  await expect(
    p.run(
      { ...registration, secretPointer: "/__proto__/polluted" },
      "connected-provider",
      "signing-key",
      callback,
    ),
  ).rejects.toThrow("field path");
  expect(p.calls).toHaveLength(0);
  p.hooks.push({ id: 1, ...registration.body }, { id: 2, ...registration.body });
  await expect(p.run(registration, "connected-provider", "signing-key", callback)).rejects.toThrow(
    "Multiple",
  );
  expect(p.calls.every((call) => call.method === "GET")).toBe(true);
});
test("registration stops on provider permission failure without marking setup ready", async () => {
  const run = createTriggerRegistration({
    authorize: async () => ({ urlPrefix: collection, token: "test-token" }),
    fetchImpl: (async () =>
      new Response("private provider diagnostic", { status: 403 })) as unknown as typeof fetch,
  });
  await expect(run(registration, "connected-provider", "signing-key", callback)).rejects.toThrow(
    "HTTP 403",
  );
});
