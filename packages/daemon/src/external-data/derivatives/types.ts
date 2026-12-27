import type {
  SourceDerivationDurability,
  SourceDerivationRecord,
  SourceDerivedResourceRecord,
  SourceRevisionResourceRecord,
} from "@agent-canvas/shared";
import type { BoundedProcessResult } from "./runner";

export type DerivativeLimits = {
  wallClockMs: number;
  maximumCpuMs: number;
  maximumMemoryBytes: number;
  maximumFileCount: number;
  maximumPageCount: number;
  maximumOutputCount: number;
  maximumOutputBytes: number;
  maximumLogBytes: number;
};

export type DerivativeProcessorInput = {
  sourceRevisionId: string;
  resources: SourceRevisionResourceRecord[];
  inputPaths: ReadonlyMap<string, string>;
  configuration: Record<string, unknown>;
  outputDirectory: string;
  signal: AbortSignal;
  limits: DerivativeLimits;
  runSandboxedProcess(request: {
    executable: string;
    allowedExecutables?: string[];
    args: string[];
    env?: Record<string, string>;
    timeoutMs?: number;
    maximumLogBytes?: number;
  }): Promise<BoundedProcessResult>;
};

export type DerivativeProcessorOutput =
  | {
      role: string;
      mediaType: string;
      fileName: string;
      bytes: Uint8Array;
    }
  | {
      role: string;
      mediaType: string;
      fileName: string;
      path: string;
    };

export type DerivativeProcessor = {
  id: string;
  version: string;
  /**
   * `bounded_process` processors must delegate active or complex parsing to a
   * separately launched process. The service never treats an in-process
   * parser as evidence of sandboxing.
   */
  isolation: "in_process_safe" | "bounded_process";
  process(input: DerivativeProcessorInput): Promise<DerivativeProcessorOutput[]>;
};

export type RequestDerivationInput = {
  sourceRevisionId: string;
  processor: string;
  processorVersion: string;
  configuration?: Record<string, unknown>;
  durability: SourceDerivationDurability;
  correlationId?: string;
};

export type DerivationResult = {
  derivation: SourceDerivationRecord;
  resources: SourceDerivedResourceRecord[];
  outcome: "created" | "reused" | "regenerated";
};

export class DerivativeQuarantineError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "DerivativeQuarantineError";
    this.code = code;
  }
}
