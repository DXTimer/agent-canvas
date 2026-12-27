import type { MaestroConfiguration, MaestroConversation, MaestroSnapshot, MaestroUtterance, MaestroVoiceLease } from "@agent-canvas/shared";
import { controlDaemonOrigin } from "./control-daemon-origin";
import { jsonRequest } from "./client-request";
const post = <T>(path: string, body: unknown) => jsonRequest<T>(controlDaemonOrigin() + `/api/maestro${path}`, { method: "POST", body: JSON.stringify(body) });
export const maestroClient = {
  snapshot: () => jsonRequest<MaestroSnapshot>(controlDaemonOrigin() + "/api/maestro", { cache: "no-store" }),
  chat: (configuration?: MaestroConfiguration) => post<MaestroConversation>("/chat", { configuration }),
  voice: (sessionId: string, clientId: string, takeover = false) => post<MaestroVoiceLease>("/voice", { sessionId, clientId, takeover }),
  heartbeat: (lease: MaestroVoiceLease) => post<MaestroVoiceLease>("/voice/heartbeat", { sessionId: lease.sessionId, clientId: lease.clientId, leaseId: lease.id }),
  endVoice: (lease: MaestroVoiceLease) => post("/voice/end", { sessionId: lease.sessionId, clientId: lease.clientId, leaseId: lease.id }),
  voiceState: () => jsonRequest<{ sessionId?: string; lease?: MaestroVoiceLease; utterances: MaestroUtterance[] }>(controlDaemonOrigin() + "/api/maestro/voice/state", { cache: "no-store" }),
  acknowledge: (lease: MaestroVoiceLease, utteranceId: string, state: "started" | "completed" | "interrupted" | "error", error?: string) => post("/voice/ack", { sessionId: lease.sessionId, clientId: lease.clientId, leaseId: lease.id, utteranceId, state, error }),
  transcript: (lease: MaestroVoiceLease, utteranceId: string, text: string) => post("/voice/transcript", { sessionId: lease.sessionId, clientId: lease.clientId, leaseId: lease.id, utteranceId, text }),
};
