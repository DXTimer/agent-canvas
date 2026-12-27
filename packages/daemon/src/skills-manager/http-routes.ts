import type { IncomingMessage, ServerResponse } from "node:http";
import { httpError, readJson, sendJson } from "../http";
import { skillsManagerReadCommand, type SkillsManagerService } from "./service";
export async function handleSkillsManagerHttpRoute({
  request,
  response,
  url,
  service,
  readOnlyCaller,
}: {
  request: IncomingMessage;
  response: ServerResponse;
  url: URL;
  service?: SkillsManagerService;
  readOnlyCaller?: boolean;
}) {
  const match = /^\/api\/skills-manager\/hosts\/([^/]+)\/invoke$/.exec(url.pathname);
  if (!match) return false;
  if (request.method !== "POST") throw httpError(405, "Method not allowed.");
  if (!service) throw httpError(503, "Skills Manager is unavailable on this daemon.");
  if (request.headers["x-agent-canvas-host-id"] && decodeURIComponent(match[1]) !== service.hostId)
    throw httpError(409, "The selected host identity does not match this daemon.");
  const body = await readJson<{ command?: unknown; args?: unknown }>(request, 2 * 1024 * 1024);
  if (
    typeof body.command !== "string" ||
    (body.args !== undefined &&
      (!body.args || typeof body.args !== "object" || Array.isArray(body.args)))
  )
    throw httpError(400, "Invalid skill command.");
  if (readOnlyCaller && !skillsManagerReadCommand(body.command))
    throw httpError(403, "This daemon pairing permits read access only.");
  sendJson(
    response,
    await service.invoke(
      decodeURIComponent(match[1]),
      body.command,
      (body.args ?? {}) as Record<string, unknown>,
    ),
  );
  return true;
}
