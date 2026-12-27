import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  automationInputSchema,
  automationReportSchema,
} from "@agent-canvas/shared/schemas/automations";
import type { AgentSessionOrchestrationOperation } from "@agent-canvas/shared";
import type { AutomationService } from "./service";
import { httpError } from "../http";

export type AutomationMcpAuthority = {
  service: AutomationService;
  authorize(operation: AgentSessionOrchestrationOperation): { sessionId: string };
  contextId(sessionId: string): string;
};
export function registerAutomationTools(server: McpServer, authority: AutomationMcpAuthority) {
  const text = (value: unknown) => ({
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
  });
  const id = z.string().min(1).max(200);
  function accessible(automationId: string, sessionId: string) {
    const automation = authority.service.get(automationId);
    if (
      automation.createdBySessionId !== sessionId &&
      !(automation.target.kind === "heartbeat" && automation.target.sessionId === sessionId) &&
      !authority.service.runs(automationId).some((run) => run.sessionId === sessionId)
    )
      throw httpError(403, "This automation is outside this conversation's scope.");
    return automation;
  }
  server.registerTool(
    "automation_list",
    {
      title: "List conversation automations",
      description:
        "Inspect automations authored by or targeting this conversation, including current run IDs for reporting results.",
      inputSchema: z.object({}).strict(),
    },
    async () => {
      const { sessionId } = authority.authorize("automation.read");
      const automations = authority.service
        .list()
        .filter(
          (a) =>
            a.createdBySessionId === sessionId ||
            (a.target.kind === "heartbeat" && a.target.sessionId === sessionId) ||
            authority.service.runs(a.id).some((r) => r.sessionId === sessionId),
        );
      return text({
        automations,
        runs: automations.flatMap((a) =>
          authority.service.runs(a.id).filter((r) => r.sessionId === sessionId),
        ),
      });
    },
  );
  server.registerTool(
    "automation_get",
    {
      title: "Inspect automation",
      description: "Read settings and run history for an automation in this conversation's scope.",
      inputSchema: z.object({ id }).strict(),
    },
    async ({ id }) => {
      const { sessionId } = authority.authorize("automation.read");
      return text({ automation: accessible(id, sessionId), runs: authority.service.runs(id) });
    },
  );
  server.registerTool(
    "automation_create",
    {
      title: "Create automation",
      description:
        "Create a fresh job in this conversation's workspace or a heartbeat of this same native conversation. The owning daemon schedules it while the UI is closed.",
      inputSchema: z.object({ request: automationInputSchema }).strict(),
    },
    async ({ request }) => {
      const { sessionId } = authority.authorize("automation.create");
      if (
        request.target.kind === "heartbeat"
          ? request.target.sessionId !== sessionId
          : request.target.contextId !== authority.contextId(sessionId)
      )
        throw httpError(403, "Automation target must be this conversation or its workspace.");
      return text({ automation: await authority.service.create(request, sessionId) });
    },
  );
  server.registerTool(
    "automation_update",
    {
      title: "Edit automation",
      description: "Change future occurrences. Kind, owning host and heartbeat binding stay fixed.",
      inputSchema: z
        .object({
          id,
          expectedRevision: z.number().int().positive(),
          request: automationInputSchema,
        })
        .strict(),
    },
    async ({ id, expectedRevision, request }) => {
      const { sessionId } = authority.authorize("automation.mutate");
      accessible(id, sessionId);
      if (
        request.target.kind === "job" &&
        request.target.contextId !== authority.contextId(sessionId)
      )
        throw httpError(403, "Fresh jobs are scoped to this workspace.");
      return text({ automation: await authority.service.edit(id, request, expectedRevision) });
    },
  );
  server.registerTool(
    "automation_control",
    {
      title: "Control automation",
      description:
        "Pause, resume, complete, delete or manually test an automation. Pause leaves active turns running. Manual testing does not shift its schedule.",
      inputSchema: z
        .object({ id, action: z.enum(["pause", "resume", "complete", "delete", "runNow"]) })
        .strict(),
    },
    async ({ id, action }) => {
      const { sessionId } = authority.authorize("automation.mutate");
      accessible(id, sessionId);
      return text(await authority.service[action](id));
    },
  );
  server.registerTool(
    "automation_report",
    {
      title: "Report automation result",
      description:
        "Report no_change to keep a successful run quiet, result to surface useful work, or needs_attention. Only the executing conversation can report. Optionally complete this automation.",
      inputSchema: automationReportSchema,
    },
    async (request) => {
      const { sessionId } = authority.authorize("automation.report");
      return text(await authority.service.report(request, sessionId));
    },
  );
}
