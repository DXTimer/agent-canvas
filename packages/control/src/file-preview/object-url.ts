import { useEffect, useState } from "react";

export type ObjectUrlAdapter = {
  createObjectURL(value: Blob): string;
  revokeObjectURL(value: string): void;
};

export type ObjectUrlLease = {
  url: string;
  revoke(): void;
};

export function createObjectUrlLease(
  blob: Blob,
  adapter: ObjectUrlAdapter = globalThis.URL,
): ObjectUrlLease {
  const url = adapter.createObjectURL(blob);
  let active = true;
  return {
    url,
    revoke() {
      if (!active) return;
      active = false;
      adapter.revokeObjectURL(url);
    },
  };
}

export class ObjectUrlSlot {
  private lease?: ObjectUrlLease;

  constructor(private readonly adapter: ObjectUrlAdapter = globalThis.URL) {}

  replace(blob?: Blob) {
    this.clear();
    if (!blob) return undefined;
    this.lease = createObjectUrlLease(blob, this.adapter);
    return this.lease.url;
  }

  clear() {
    this.lease?.revoke();
    this.lease = undefined;
  }
}

export function useManagedObjectUrl(blob: Blob | undefined) {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    if (!blob) {
      setUrl(undefined);
      return;
    }
    const lease = createObjectUrlLease(blob);
    setUrl(lease.url);
    return () => lease.revoke();
  }, [blob]);
  return url;
}
