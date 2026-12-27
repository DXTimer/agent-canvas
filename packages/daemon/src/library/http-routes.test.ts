import { expect, test } from "bun:test";
import type { IncomingMessage, ServerResponse } from "node:http";
import { handleLibraryHttpRoute } from "./http-routes";

test("legacy MCP binding endpoint returns 410 without reading a credential body", async () => {
  let bodyRead = false;
  const request = {
    method: "PUT",
    headers: {},
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          bodyRead = true;
          throw new Error("credential body must not be read");
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    },
  } as unknown as IncomingMessage;
  const result = { status: 0, body: "" };
  const response = {
    writeHead(status: number) {
      result.status = status;
      return this;
    },
    end(body?: string) {
      result.body = body ?? "";
      return this;
    },
  } as unknown as ServerResponse;

  const handled = await handleLibraryHttpRoute({
    request,
    response,
    url: new URL("http://127.0.0.1/api/library/mcp-definitions/legacy/bindings"),
    actions: {} as Parameters<typeof handleLibraryHttpRoute>[0]["actions"],
  });

  expect(handled).toBe(true);
  expect(result.status).toBe(410);
  expect(bodyRead).toBe(false);
  expect(JSON.parse(result.body).error).toContain("Integration Setup");
});
