import type { FleetFailure, HostRecord } from "@agent-canvas/shared";

/** Shared alias for the ~20 hand-redeclared copies. Export and adopt everywhere. */
export type FetchSignedJson = <T>(
  host: HostRecord,
  url: string,
  timeoutMs?: number,
  init?: RequestInit,
) => Promise<T>;

export type FanOutToFleetOptions<T> = {
  remoteHosts: HostRecord[];
  fetch: (host: HostRecord) => Promise<T>;
  /** Side-effect sink; pass markHostFetchFailed for host-record demotion. Optional. */
  onHostFailure?: (host: HostRecord, error: unknown) => void;
};

export type FleetFanOutResult<T> = {
  /** One entry per successful host, in remoteHosts order. */
  results: Array<{ host: HostRecord; value: T }>;
  partial: boolean;
  failures: FleetFailure[]; // in remoteHosts order — deterministic (fixes usage/fleet-page)
};

function failureMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Fan a request out across every host in `remoteHosts`, in parallel, and never throw
 * for a per-host failure. Results and failures are rebuilt by index so their order is
 * deterministic (remoteHosts order), regardless of settle order.
 */
export async function fanOutToFleet<T>(
  options: FanOutToFleetOptions<T>,
): Promise<FleetFanOutResult<T>> {
  const { remoteHosts, fetch, onHostFailure } = options;
  const settled = await Promise.allSettled(remoteHosts.map((host) => fetch(host)));

  const results: Array<{ host: HostRecord; value: T }> = [];
  const failures: FleetFailure[] = [];

  for (let index = 0; index < remoteHosts.length; index += 1) {
    const host = remoteHosts[index]!;
    const outcome = settled[index]!;
    if (outcome.status === "fulfilled") {
      results.push({ host, value: outcome.value });
    } else {
      onHostFailure?.(host, outcome.reason);
      failures.push({
        hostId: host.id,
        address: host.address,
        message: failureMessage(outcome.reason),
      });
    }
  }

  return { results, partial: failures.length > 0, failures };
}

/** Sequential owner-search: probe hosts in order, return first non-null, mark failures. */
export async function findOnFleet<T>(options: {
  remoteHosts: HostRecord[];
  probe: (host: HostRecord) => Promise<T | null>;
  onHostFailure?: (host: HostRecord, error: unknown) => void;
}): Promise<T | null> {
  const { remoteHosts, probe, onHostFailure } = options;
  for (const host of remoteHosts) {
    try {
      const value = await probe(host);
      if (value !== null) return value;
    } catch (error) {
      onHostFailure?.(host, error);
    }
  }
  return null;
}
