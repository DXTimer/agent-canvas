import type {
  ProjectEnvironments,
  ResolvedEnvironment,
  SecretReference,
} from "./secret-environments";
import type { SecretSourceRecord } from "./secrets";

export type EnvironmentCheckout = {
  id: string;
  projectId: string;
  hostId: string;
  path: string;
  branch: string;
};
export type EnvironmentDocument = {
  checkout: EnvironmentCheckout;
  revision: string | null;
  specification: ProjectEnvironments | null;
  inventory: Array<SecretSourceRecord & { keys: string[]; generated: boolean }>;
  enrollment: { provider: "infisical" | null; scope: "local-clone" };
};
export type EnvironmentSelection = { environment: string; target?: string; revision: string };
export type EnvironmentReadiness = {
  environment: string;
  targets: Record<string, Omit<ResolvedEnvironment, "values"> & { keys: string[] }>;
};
export type EnvironmentRenderResult = {
  environment: string;
  outputs: Array<{ target: string; file: string; keys: number }>;
};
export type EnvironmentMutationInput = EnvironmentSelection & {
  target: string;
  operator?: boolean;
} & (
    | { kind: "write"; key: string; value: string }
    | { kind: "import"; file: string; keys: string[] }
  );
/** Approval metadata only: values remain in bounded, expiring daemon memory. */
export type EnvironmentMutationReview = {
  id: string;
  hostId: string;
  checkout: EnvironmentCheckout;
  environment: string;
  target: string;
  kind: "write" | "import";
  file?: string;
  references: Record<string, SecretReference>;
  operator: boolean;
  payloadBinding: string;
  expiresAt: string;
};
export type EnvironmentMutationResult = { keys: string[]; verified: true };
