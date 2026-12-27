export function terminalWebSocketUrl(sessionId: string, hostId?: string) {
  const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
  const encodedSession = encodeURIComponent(sessionId);
  const path = hostId
    ? `/ws/hosts/${encodeURIComponent(hostId)}/sessions/${encodedSession}/terminal`
    : `/ws/sessions/${encodedSession}/terminal`;
  return `${protocol}//${window.location.host}${path}`;
}

export function openTerminalSocket(sessionId: string, hostId?: string) {
  return new WebSocket(terminalWebSocketUrl(sessionId, hostId));
}
