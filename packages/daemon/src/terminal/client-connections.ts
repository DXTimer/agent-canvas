import type { WebSocket } from "ws";
import type { TerminalClientChannel } from "./client-flow-control";

// Each client is registered with the channel that owns its send queue, so one
// slow viewer can fall behind (and be resynced) without touching the others.
const terminalClients = new Map<string, Map<WebSocket, TerminalClientChannel>>();
const backendListeners = new Map<string, Set<() => void>>();

export function onTerminalBackendAttached(sessionId: string, listener: () => void) {
  const listeners = backendListeners.get(sessionId) ?? new Set<() => void>();
  listeners.add(listener);
  backendListeners.set(sessionId, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) backendListeners.delete(sessionId);
  };
}

export function notifyTerminalBackendAttached(sessionId: string) {
  for (const listener of backendListeners.get(sessionId) ?? []) listener();
}

export function addTerminalClient(
  sessionId: string,
  client: WebSocket,
  channel: TerminalClientChannel,
) {
  const clients = terminalClients.get(sessionId) ?? new Map<WebSocket, TerminalClientChannel>();
  clients.set(client, channel);
  terminalClients.set(sessionId, clients);
  return () => {
    clients.delete(client);
    if (!clients.size) terminalClients.delete(sessionId);
  };
}

export function broadcastTerminalOutput(sessionId: string, text: string, sequence?: number) {
  const clients = terminalClients.get(sessionId);
  if (!clients?.size) return;
  for (const [client, channel] of clients) {
    if (client.readyState === client.OPEN) channel.send(text, sequence);
  }
}

export function closeTerminalClients(sessionId: string, code = 1000, reason = "Session deleted") {
  const clients = terminalClients.get(sessionId);
  if (!clients) return;
  for (const [client, channel] of clients) {
    channel.dispose();
    client.close(code, reason);
  }
  terminalClients.delete(sessionId);
}
