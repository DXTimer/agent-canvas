/** A person owns resources; a host remains their execution location. */
export type DeploymentMember = { id: string; name: string; administrator: boolean };
export type DeploymentConfiguration = {
  id: string;
  name: string;
  controllerHostId: string;
  controllerAddress: string;
  localMemberId: string;
};
export type ResourceKind = "session" | "host";
export type ResourceAccess = "none" | "read" | "full" | "use" | "owner";
export type SharingGrant = {
  memberId: string | "deployment";
  access: "read" | "full" | "use";
};
export type ResourceSharing = {
  kind: ResourceKind;
  resourceId: string;
  ownerMemberId: string;
  grants: SharingGrant[];
};
export type DeploymentSnapshot = {
  configuration: DeploymentConfiguration | null;
  member: DeploymentMember | null;
  members: DeploymentMember[];
};
export type DeploymentInvitation = {
  invitation: string;
  expiresAt: string;
  member: DeploymentMember;
};
/** Controller-owned compute policy; provider credentials never leave the worker. */
export type DeploymentExecutionProfile = {
  id: string;
  label: string;
  hostId: string;
  providerInstanceId: string;
  runtimeAdapter: "claude-code" | "codex-cli";
  projectIds: string[];
  authentication: "host-login";
  runtimeMode: "auto-accept-edits";
  enabled: boolean;
};
export type BrowserSessionSnapshot = {
  browser: true;
  authenticated: boolean;
  member?: DeploymentMember;
  csrfToken?: string;
  expiresAt?: string;
};
export type ChatGptConnection = {
  id: string;
  ownerMemberId: string;
  label: string;
  email?: string;
  clientId: string;
  state: "connected" | "plan-disabled" | "needs-sign-in" | "usage-limit" | "disconnecting";
  expiresAt: string;
  isDefault: boolean;
};
export type ChatGptAccounts = {
  connections: ChatGptConnection[];
  rotateOnLimit: boolean;
  controllerName: string;
};
