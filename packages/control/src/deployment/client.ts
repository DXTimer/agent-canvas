import type {
  ChatGptAccounts,
  DeploymentInvitation,
  DeploymentSnapshot,
  ResourceKind,
  ResourceSharing,
  SharingGrant,
  ResourceAccess,
} from "@agent-canvas/shared";
import { jsonRequest } from "../data/client-request";
import { controlDaemonOrigin } from "../data/control-daemon-origin";
export const deploymentClient = {
  snapshot: () => jsonRequest<DeploymentSnapshot>("/api/deployment"),
  initialize: (input: { name: string; memberName: string; controllerHostId?: string }) =>
    jsonRequest<DeploymentSnapshot>("/api/deployment/initialize", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  join: (invitation: string) =>
    jsonRequest<DeploymentSnapshot>("/api/deployment/join", {
      method: "POST",
      body: JSON.stringify({ invitation }),
    }),
  invite: (input: { name?: string; memberId?: string }) =>
    jsonRequest<DeploymentInvitation>("/api/deployment/invitations", {
      method: "POST",
      body: JSON.stringify(input),
    }),
  accounts: () => jsonRequest<ChatGptAccounts>("/api/chatgpt/accounts"),
  beginSignIn: (connectionId?: string) =>
    jsonRequest<{ authorizationUrl: string }>("/api/chatgpt/oauth/start", {
      method: "POST",
      body: JSON.stringify({
        connectionId,
        redirectUri: `http://127.0.0.1:${new URL(controlDaemonOrigin()).port || "43187"}/api/chatgpt/oauth/callback`,
      }),
    }),
  setDefault: (id: string) =>
    jsonRequest(`/api/chatgpt/accounts/${encodeURIComponent(id)}/default`, { method: "POST" }),
  retryUsage: (id: string) =>
    jsonRequest(`/api/chatgpt/accounts/${encodeURIComponent(id)}/retry`, { method: "POST" }),
  disconnect: (id: string) =>
    jsonRequest<{ warning?: string }>(`/api/chatgpt/accounts/${encodeURIComponent(id)}`, {
      method: "DELETE",
    }),
  rotation: (enabled: boolean) =>
    jsonRequest("/api/chatgpt/rotation", { method: "PUT", body: JSON.stringify({ enabled }) }),
  sharing: (kind: ResourceKind, id: string) =>
    jsonRequest<ResourceSharing & { access: ResourceAccess }>(
      `/api/deployment/sharing/${kind}/${encodeURIComponent(id)}`,
    ),
  share: (kind: ResourceKind, id: string, grants: SharingGrant[]) =>
    jsonRequest<ResourceSharing>(`/api/deployment/sharing/${kind}/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify({ grants }),
    }),
};
