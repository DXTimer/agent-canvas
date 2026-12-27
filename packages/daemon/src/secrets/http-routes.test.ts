import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleSecretsHttpRoute } from "./http-routes";
test("retired value-copy and file-mutation endpoints do not dispatch actions", async () => {
  for (const [method, path] of [
    ["POST", "/api/secrets/sync"],
    ["POST", "/api/secrets/internal/export"],
    ["PUT", "/api/secrets/internal/import"],
    ["POST", "/api/secrets/sources/s/keys"],
    ["GET", "/api/secrets/sources/s/keys/k"],
    ["PATCH", "/api/secrets/sources/s/keys/k"],
    ["DELETE", "/api/secrets/sources/s/keys/k"],
  ]) {
    expect(
      await handleSecretsHttpRoute({
        request: { method } as IncomingMessage,
        response: {} as ServerResponse,
        url: new URL(path, "http://localhost"),
        actions: {} as never,
      }),
    ).toBe(false);
  }
});
