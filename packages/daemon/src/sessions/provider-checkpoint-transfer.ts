import { createHash } from "node:crypto";
import type { SessionRelocationOperation } from "@agent-canvas/shared";
import type {
  SessionRelocationAdapterContext,
  SessionRelocationCheckpointTransfer,
} from "./relocation-adapters";

export const MAX_PROVIDER_CHECKPOINT_TRANSFER_BYTES = 48 * 1024 * 1024;

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, child]) => [key, canonical(child)]),
  );
}

function payloadBytes(payload: unknown) {
  return Buffer.from(JSON.stringify(canonical(payload)), "utf8");
}

export function sealProviderCheckpointTransfer({
  context,
  kind,
  continuityMode,
  payload,
}: {
  context: SessionRelocationAdapterContext;
  kind: SessionRelocationCheckpointTransfer["kind"];
  continuityMode: SessionRelocationCheckpointTransfer["continuityMode"];
  payload: unknown;
}): SessionRelocationCheckpointTransfer {
  if (!context.operation.checkpointRef) {
    throw new Error("Provider checkpoint reference is missing from the relocation operation.");
  }
  const bytes = payloadBytes(payload);
  if (bytes.byteLength > MAX_PROVIDER_CHECKPOINT_TRANSFER_BYTES) {
    throw new Error("Provider checkpoint exceeds the signed transfer limit.");
  }
  return {
    schemaVersion: 1,
    kind,
    operationId: context.operation.id,
    attempt: context.operation.attempt,
    sourceHostId: context.operation.sourceHostId,
    targetHostId: context.operation.targetHostId,
    targetPlacementEpoch: context.operation.targetPlacementEpoch,
    checkpointRef: context.operation.checkpointRef,
    continuityMode,
    payload,
    payloadSizeBytes: bytes.byteLength,
    payloadSha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function assertProviderCheckpointTransfer(
  transfer: SessionRelocationCheckpointTransfer,
  operation: SessionRelocationOperation,
  expectedKind: SessionRelocationCheckpointTransfer["kind"],
) {
  if (
    !transfer ||
    transfer.schemaVersion !== 1 ||
    transfer.kind !== expectedKind ||
    transfer.operationId !== operation.id ||
    transfer.attempt !== operation.attempt ||
    transfer.sourceHostId !== operation.sourceHostId ||
    transfer.targetHostId !== operation.targetHostId ||
    transfer.targetPlacementEpoch !== operation.targetPlacementEpoch ||
    transfer.checkpointRef !== operation.checkpointRef ||
    (transfer.continuityMode !== "exact" && transfer.continuityMode !== "replay") ||
    (operation.continuityMode !== undefined &&
      transfer.continuityMode !== operation.continuityMode) ||
    !Number.isSafeInteger(transfer.payloadSizeBytes) ||
    transfer.payloadSizeBytes < 0 ||
    transfer.payloadSizeBytes > MAX_PROVIDER_CHECKPOINT_TRANSFER_BYTES ||
    !/^[a-f0-9]{64}$/u.test(transfer.payloadSha256)
  ) {
    throw new Error("Provider checkpoint transfer metadata does not match the relocation.");
  }
  const bytes = payloadBytes(transfer.payload);
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (bytes.byteLength !== transfer.payloadSizeBytes || digest !== transfer.payloadSha256) {
    throw new Error("Provider checkpoint transfer payload digest mismatch.");
  }
}
