import type { IncomingMessage, ServerResponse } from "node:http";
import type { ClaudeSessionDiscoverySnapshot, SessionRecord } from "@agent-canvas/shared";
import { httpError, sendJson } from "../../http";

/** Discovery is local to the daemon serving this endpoint, including its profile scope. */
export function createClaudeDiscoveryHttpHandler(options: {
  snapshot: () => ClaudeSessionDiscoverySnapshot;
  refresh: () => Promise<void>;
  adopt: (id: string) => Promise<SessionRecord>;
  assertWritable: () => void;
}) {
  const adoptions = new Map<string, Promise<SessionRecord>>();
  return async (request: IncomingMessage, response: ServerResponse, url: URL) => {
    if (url.pathname === "/api/session-discovery") {
      if (request.method !== "GET") throw httpError(405, "Discovery requires GET.");
      sendJson(response, options.snapshot());
      return true;
    }
    if (url.pathname === "/api/session-discovery/refresh") {
      if (request.method !== "POST") throw httpError(405, "Refreshing discovery requires POST.");
      await options.refresh();
      sendJson(response, options.snapshot());
      return true;
    }
    const match = /^\/api\/session-discovery\/([a-f0-9]{64})\/adopt$/u.exec(url.pathname);
    if (!match) return false;
    if (request.method !== "POST") throw httpError(405, "Adding a session requires POST.");
    options.assertWritable();
    const id = match[1]!;
    let pending = adoptions.get(id);
    if (!pending) {
      pending = options.adopt(id);
      adoptions.set(id, pending);
    }
    try {
      sendJson(response, { session: await pending });
    } finally {
      if (adoptions.get(id) === pending) adoptions.delete(id);
    }
    return true;
  };
}
