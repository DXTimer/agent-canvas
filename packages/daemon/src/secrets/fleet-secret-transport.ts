import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { promisify } from "node:util";

const exec = promisify(execFile);
export type TailnetStatus = {
  BackendState?: string;
  Self?: { TailscaleIPs?: string[] };
  Peer?: Record<string, { DNSName?: string; TailscaleIPs?: string[] }>;
};
export async function readTailnetStatus(): Promise<TailnetStatus> {
  const macBinary = "/Applications/Tailscale.app/Contents/MacOS/Tailscale";
  const binary = process.platform === "darwin" && existsSync(macBinary) ? macBinary : "tailscale";
  try {
    const result = await exec(binary, ["status", "--json"], {
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const status = JSON.parse(result.stdout) as TailnetStatus;
    if (status.BackendState !== "Running") throw new Error();
    return status;
  } catch {
    throw new Error(
      "Cannot verify the encrypted Tailscale connection. Connect Tailscale or configure a verified HTTPS daemon address before enrollment.",
    );
  }
}
const normalizedIp = (ip: string) => ip.replace(/^::ffff:/, "").replace(/^\[|\]$/g, "");
const loopback = (ip: string) => ["127.0.0.1", "::1"].includes(normalizedIp(ip));
const dnsName = (name: string) => name.toLowerCase().replace(/\.$/, "");

/** Signed requests authenticate the daemon; TLS/tailnet supplies confidentiality.
 * Resolve a tailnet DNS name to its verified numeric peer IP before dialing.
 * Never trust HostRecord.reachableVia or follow an HTTP redirect with bootstrap data.
 */
export async function confidentialFleetAddress(address: string, read = readTailnetStatus) {
  const url = new URL(address);
  if (url.username || url.password || url.search || url.hash || !["", "/"].includes(url.pathname))
    throw new Error("Secret enrollment requires a daemon origin without credentials or a path.");
  if (url.protocol === "https:") return url.origin;
  if (url.protocol !== "http:") throw new Error("Unsupported daemon transport.");
  if (loopback(url.hostname)) return url.origin;
  const status = await read();
  if (status.BackendState !== "Running") throw new Error("Tailscale is not connected.");
  const peer = Object.values(status.Peer ?? {}).find(
    (candidate) =>
      candidate.TailscaleIPs?.includes(normalizedIp(url.hostname)) ||
      (candidate.DNSName && dnsName(candidate.DNSName) === dnsName(url.hostname)),
  );
  const ip =
    peer?.TailscaleIPs?.find((value) => isIP(value) === 4) ??
    peer?.TailscaleIPs?.find((value) => isIP(value) === 6);
  if (!ip)
    throw new Error(
      "Daemon address is not a verified Tailscale peer. Refusing to send host credentials over unencrypted HTTP.",
    );
  url.hostname = isIP(ip) === 6 ? `[${ip}]` : ip;
  return url.origin;
}

export async function assertConfidentialFleetRequest(
  request: IncomingMessage,
  read = readTailnetStatus,
) {
  if (
    (request.socket as typeof request.socket & { encrypted?: boolean }).encrypted ||
    loopback(request.socket.remoteAddress ?? "")
  )
    return;
  const status = await read();
  const remote = normalizedIp(request.socket.remoteAddress ?? "");
  const local = normalizedIp(request.socket.localAddress ?? "");
  if (
    status.BackendState !== "Running" ||
    !status.Self?.TailscaleIPs?.includes(local) ||
    !Object.values(status.Peer ?? {}).some((peer) => peer.TailscaleIPs?.includes(remote))
  )
    throw new Error(
      "Host bootstrap reception requires TLS or a verified Tailscale peer connection.",
    );
}
