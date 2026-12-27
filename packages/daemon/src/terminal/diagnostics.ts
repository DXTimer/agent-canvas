import { RMUX, version as rmuxSdkVersion } from "@rmux/sdk";
import type { RmuxDiagnosticsResponse } from "@agent-canvas/shared";
import { commandPath, commandVersion } from "../system/commands";
import type { LiveTerminalBackend } from "./backends";

export async function rmuxDiagnostics(
  liveTerminalSessions: Map<string, LiveTerminalBackend>,
): Promise<RmuxDiagnosticsResponse> {
  const rmuxPath = commandPath("rmux");
  const version = rmuxPath ? commandVersion("rmux", ["-V"]) : undefined;
  const activeBackends: RmuxDiagnosticsResponse["activeBackends"] = [];

  for (const [agentCanvasSessionId, backend] of liveTerminalSessions) {
    const endpoint = backend.rmuxEndpoint?.();
    if (!endpoint) continue;

    try {
      const rmux = new RMUX({ binary: rmuxPath || "rmux", socketName: endpoint.socketName });
      const [sessions, panes] = await Promise.all([
        rmux.listSessions(),
        rmux.listPanes({ allSessions: true }),
      ]);
      activeBackends.push({
        agentCanvasSessionId,
        socketName: endpoint.socketName,
        sessionName: endpoint.sessionName,
        sessions: sessions.map((row) => ({
          id: jsonString(row, "session_id"),
          name: jsonString(row, "session_name"),
          windows: jsonNumber(row, "session_windows"),
          attached: jsonBoolean(row, "session_attached"),
        })),
        panes: panes.map((row) => ({
          id: jsonString(row, "pane_id"),
          sessionName: jsonString(row, "session_name"),
          windowIndex: jsonNumber(row, "window_index"),
          paneIndex: jsonNumber(row, "pane_index"),
          currentCommand: jsonString(row, "pane_current_command"),
          dead: jsonBoolean(row, "pane_dead"),
          deadStatus: jsonNumber(row, "pane_dead_status"),
        })),
      });
    } catch (error) {
      activeBackends.push({
        agentCanvasSessionId,
        socketName: endpoint.socketName,
        sessionName: endpoint.sessionName,
        sessions: [],
        panes: [],
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return {
    backend: "rmux",
    available: Boolean(rmuxPath),
    version,
    sdkVersion: rmuxSdkVersion,
    generatedAt: new Date().toISOString(),
    activeBackends,
  };
}

function jsonString(row: Record<string, unknown>, key: string) {
  const value = row[key];
  return typeof value === "string" ? value : undefined;
}

function jsonNumber(row: Record<string, unknown>, key: string) {
  const value = row[key];
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim()) {
    const number = Number(value);
    if (Number.isFinite(number)) return number;
  }
  return undefined;
}

function jsonBoolean(row: Record<string, unknown>, key: string) {
  const value = row[key];
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") {
    if (value === "1" || value.toLowerCase() === "true") return true;
    if (value === "0" || value.toLowerCase() === "false") return false;
  }
  return undefined;
}
