import type { HostRecord } from "@agent-canvas/shared";
import { WebSocket as WsClient, type RawData, type WebSocket } from "ws";
import { keepSocketAlive } from "./socket-keepalive";

const MAX_PENDING_INPUT_FRAMES = 512;
const MAX_PENDING_INPUT_BYTES = 1024 * 1024;

function copyWebSocketData(data: RawData) {
  if (Buffer.isBuffer(data)) return Buffer.from(data);
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

/**
 * Is this host worth trying to reach?
 *
 * Deliberately NOT `pairing.state === "paired"`. `error` is a transient state a
 * healthy remote host passes through on any blip — measured at 4 of 8 terminal
 * connections to a live tailscale peer, each cleared by the next heartbeat —
 * and rejecting on it killed the terminal for every session on that host, which
 * a user experiences as a session that has gone dead. A host that was paired
 * once is worth an attempt; if it really is unreachable the upstream connection
 * fails on its own, which is better evidence than a cached flag.
 *
 * `unpaired` and `pairing` still reject: those have never completed a handshake,
 * so there is nothing to connect with. Mirrors the predicate `pairedRemoteHosts`
 * already uses to decide which hosts stay in the fan-out.
 */
function hostIsConnectable(host: HostRecord): boolean {
  const pairing = host.pairing;
  if (!pairing) return false;
  if (pairing.state === "paired") return true;
  return pairing.state === "error" && Boolean(pairing.pairedAt);
}

function remoteTerminalUrl(host: HostRecord, sessionId: string) {
  const base = new URL(host.address);
  base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
  base.pathname = `/ws/sessions/${encodeURIComponent(sessionId)}/terminal`;
  base.search = "";
  base.hash = "";
  return base.toString();
}

export function bridgeRemoteTerminal({
  client,
  targetHostId,
  sessionId,
  findHost,
  assertWritable,
  assertTerminal,
  signedRequestHeaders,
  targetPath,
}: {
  client: WebSocket;
  targetHostId: string;
  sessionId: string;
  findHost: (hostId: string) => HostRecord | undefined;
  assertWritable: (host: HostRecord, action: string) => void;
  assertTerminal: (host: HostRecord, action: string) => void;
  signedRequestHeaders: (targetUrl: string, init?: RequestInit) => Headers;
  targetPath?: string;
}) {
  const host = findHost(targetHostId);
  if (!host || !hostIsConnectable(host)) {
    client.close(1008, `Host is not paired: ${targetHostId}`);
    return;
  }
  try {
    assertWritable(host, "Terminal WebSocket");
    assertTerminal(host, "Terminal WebSocket");
  } catch (error) {
    client.close(1008, error instanceof Error ? error.message : "Terminal WebSocket blocked");
    return;
  }

  const targetUrl = targetPath
    ? new URL(targetPath, remoteTerminalUrl(host, sessionId)).toString()
    : remoteTerminalUrl(host, sessionId);
  const headers = Object.fromEntries(signedRequestHeaders(targetUrl, { method: "GET" }).entries());
  const remote = new WsClient(targetUrl, { headers });
  // daemon -> remote-daemon is the hop that actually flaps (tailscale), and
  // unlike a browser this peer surfaces real pong events.
  const stopRemoteKeepalive = keepSocketAlive(remote);
  const pendingInput: Array<{ data: Buffer; isBinary: boolean }> = [];
  let pendingInputBytes = 0;
  let closed = false;
  const closeBoth = (code = 1000, reason = "terminal bridge closed") => {
    if (closed) return;
    closed = true;
    stopRemoteKeepalive();
    pendingInput.length = 0;
    pendingInputBytes = 0;
    if (client.readyState === client.OPEN || client.readyState === client.CONNECTING) {
      client.close(code, reason);
    }
    if (remote.readyState === remote.OPEN || remote.readyState === remote.CONNECTING) {
      remote.close(code, reason);
    }
  };

  client.on("message", (data, isBinary) => {
    if (remote.readyState === remote.OPEN) {
      remote.send(data, { binary: isBinary });
      return;
    }
    if (remote.readyState !== remote.CONNECTING) return;

    const ownedData = copyWebSocketData(data);
    if (
      pendingInput.length >= MAX_PENDING_INPUT_FRAMES ||
      pendingInputBytes + ownedData.byteLength > MAX_PENDING_INPUT_BYTES
    ) {
      closeBoth(1009, "terminal bridge input queue exceeded");
      return;
    }
    pendingInput.push({ data: ownedData, isBinary });
    pendingInputBytes += ownedData.byteLength;
  });
  remote.on("open", () => {
    if (closed) return;
    for (const frame of pendingInput) {
      remote.send(frame.data, { binary: frame.isBinary });
    }
    pendingInput.length = 0;
    pendingInputBytes = 0;
  });
  remote.on("message", (data, isBinary) => {
    if (client.readyState === client.OPEN) client.send(data, { binary: isBinary });
  });
  client.on("close", () => closeBoth());
  client.on("error", () => closeBoth(1011, "terminal client error"));
  remote.on("close", () => closeBoth());
  remote.on("error", () => closeBoth(1011, "remote terminal error"));
}
