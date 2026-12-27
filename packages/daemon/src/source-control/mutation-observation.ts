import { AsyncLocalStorage } from "node:async_hooks";

export interface SourceControlMutationEvidence {
  branchUpdateBaseSha?: string;
  mergeRebaseBaseSha?: string;
  mergeRebaseHeadSha?: string;
}

export interface MutationObservation {
  uncertain: boolean;
  writes: number;
  persistEvidence?: (evidence: SourceControlMutationEvidence) => Promise<void>;
}
export const sourceControlMutationObservation = new AsyncLocalStorage<MutationObservation>();
