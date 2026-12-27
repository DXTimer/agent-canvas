import type { IncomingMessage } from "node:http";

export function normalizeDaemonAddress(address: string) {
  const trimmed = address.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed.replace(/\/$/, "");
  if (trimmed.includes(":")) return `http://${trimmed}`;
  return `http://${trimmed}:43187`;
}

function daemonAddressHostname(address: string) {
  try {
    return new URL(normalizeDaemonAddress(address)).hostname.replace(/^\[|\]$/g, "").toLowerCase();
  } catch {
    return "";
  }
}

function isLocalOnlyDaemonAddress(address: string) {
  const hostname = daemonAddressHostname(address);
  return (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "0.0.0.0" ||
    hostname === "::"
  );
}

function peerSocketHost(request: IncomingMessage) {
  const remoteAddress = request.socket.remoteAddress;
  if (!remoteAddress) return "";
  const address = remoteAddress.startsWith("::ffff:") ? remoteAddress.slice(7) : remoteAddress;
  if (address === "::1" || address === "127.0.0.1") return "";
  return address.includes(":") ? `[${address}]` : address;
}

export function peerReachableDaemonAddress(advertisedAddress: string, request: IncomingMessage) {
  const normalized = normalizeDaemonAddress(advertisedAddress);
  if (!isLocalOnlyDaemonAddress(normalized)) return normalized;
  const socketHost = peerSocketHost(request);
  if (!socketHost) return normalized;
  const parsed = new URL(normalized);
  return `${parsed.protocol}//${socketHost}:${parsed.port || "43187"}`;
}
