import {
  providerContinuationRequestSchema,
  providerContinuationStateSchema,
  type ProviderContinuationRequest,
} from "@agent-canvas/shared";
import { jsonRequest } from "./client-request";

export type ContinuationIdentity = { sessionId: string; hostId?: string };
const endpoint = (sessionId: string) =>
  `/api/sessions/${encodeURIComponent(sessionId)}/provider-continuation`;

export async function loadProviderContinuation(identity: ContinuationIdentity, signal?: AbortSignal) {
  const state = providerContinuationStateSchema.parse(
    await jsonRequest<unknown>(endpoint(identity.sessionId), { signal, cache: "no-store" }),
  );
  if (identity.hostId && state.hostId !== identity.hostId)
    throw new Error("The continuation response belongs to a different execution host.");
  return state;
}

export async function continueProviderProfile(
  identity: ContinuationIdentity,
  input: ProviderContinuationRequest,
  signal: AbortSignal,
) {
  await jsonRequest<unknown>(endpoint(identity.sessionId), {
    method: "POST",
    signal,
    body: JSON.stringify(providerContinuationRequestSchema.parse(input)),
  });
  // Read the authoritative binding rather than promoting the requested label locally.
  return loadProviderContinuation(identity, signal);
}
