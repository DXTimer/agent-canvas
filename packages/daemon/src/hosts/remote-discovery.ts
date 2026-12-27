import type {
  DaemonIdentityResponse,
  HostRecord,
  TestConnectionResponse,
} from "@agent-canvas/shared";
import { fetchJson } from "../http-client";
import { now } from "../system/ids";
import { normalizeDaemonAddress } from "./address";

export async function testHostAddress(address: string): Promise<TestConnectionResponse> {
  const base = normalizeDaemonAddress(address);
  try {
    const health = await fetchJson<{ ok?: boolean; daemonVersion?: string }>(`${base}/health`);
    return {
      ok: health.ok === true,
      detail: health.daemonVersion ? `daemon ${health.daemonVersion} reachable at ${base}` : base,
    };
  } catch (error) {
    return { ok: false, detail: error instanceof Error ? error.message : String(error) };
  }
}

export async function remoteHostRecord(address: string): Promise<HostRecord | null> {
  const base = normalizeDaemonAddress(address);
  try {
    const identity = await fetchJson<DaemonIdentityResponse>(`${base}/api/identity`);
    return {
      ...identity.host,
      address: base,
      reachableVia: "tailscale",
      pairing: {
        state: "unpaired",
        lastSeen: now(),
        address: base,
        publicKey: identity.publicKey,
      },
    };
  } catch {
    return null;
  }
}
