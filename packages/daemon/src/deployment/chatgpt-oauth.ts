import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { httpError } from "../http";

export const CHATGPT_ISSUER = "https://auth.openai.com";
export const CHATGPT_RESOURCE = "https://api.openai.com/v1";
export const CHATGPT_CALLBACK_PATH = "/api/chatgpt/oauth/callback";
export const CHATGPT_SCOPES =
  "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
export type ChatGptCredentials = {
  clientId: string;
  subject: string;
  email?: string;
  hostId: string;
  accessToken: string;
  refreshToken: string;
  idToken: string;
  scopes: string[];
  expiresAt: number;
  earliestRefreshAt: number;
};
export type AuthorizationAttempt = {
  state: string;
  nonce: string;
  verifier: string;
  redirectUri: string;
  memberId: string;
  deviceId: string;
  hostId: string;
  expiresAt: number;
  connectionId?: string;
  clientId?: string;
  subject?: string;
};
const random = () => randomBytes(32).toString("base64url");
export function createAuthorizationAttempt(
  input: Omit<AuthorizationAttempt, "state" | "nonce" | "verifier" | "expiresAt">,
  hints?: { idToken: string; email?: string },
) {
  const redirect = new URL(input.redirectUri);
  if (
    redirect.protocol !== "http:" ||
    redirect.hostname !== "127.0.0.1" ||
    redirect.pathname !== CHATGPT_CALLBACK_PATH ||
    redirect.search ||
    redirect.hash ||
    redirect.username ||
    redirect.password
  )
    throw httpError(400, "ChatGPT requires the local Agent Canvas callback.");
  const attempt: AuthorizationAttempt = {
    ...input,
    state: random(),
    nonce: random(),
    verifier: random(),
    expiresAt: Date.now() + 10 * 60_000,
  };
  const url = new URL(`${CHATGPT_ISSUER}/api/accounts/authorize`);
  const params: Record<string, string> = {
    client_id: input.clientId ?? "dynamic_agent_client",
    ext_agent_host_id: input.hostId,
    response_type: "code",
    redirect_uri: input.redirectUri,
    scope: CHATGPT_SCOPES,
    resource: CHATGPT_RESOURCE,
    state: attempt.state,
    nonce: attempt.nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(attempt.verifier).digest("base64url"),
  };
  if (!input.clientId) params.agent_name_hint = "Agent Canvas";
  if (hints) {
    params.id_token_hint = hints.idToken;
    if (hints.email) params.login_hint = hints.email;
  }
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return { attempt, authorizationUrl: url.toString() };
}
export type IdTokenClaims = {
  sub: string;
  iss: string;
  aud: string | string[];
  exp: number;
  nonce?: string;
  email?: string;
  email_verified?: boolean;
};
export async function verifyChatGptIdToken(
  token: string,
  clientId: string,
  nonce?: string,
  fetcher: typeof fetch = fetch,
): Promise<IdTokenClaims> {
  const parts = token.split(".");
  if (parts.length !== 3 || token.length > 32_768)
    throw httpError(400, "Invalid ChatGPT identity token.");
  let header: { alg: string; kid: string }, claims: IdTokenClaims;
  try {
    header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString());
    claims = JSON.parse(Buffer.from(parts[1]!, "base64url").toString());
  } catch {
    throw httpError(400, "Invalid ChatGPT identity token.");
  }
  if (
    header.alg !== "RS256" ||
    !header.kid ||
    claims.iss !== CHATGPT_ISSUER ||
    !(Array.isArray(claims.aud) ? claims.aud.includes(clientId) : claims.aud === clientId) ||
    typeof claims.exp !== "number" ||
    claims.exp <= Date.now() / 1000 ||
    !claims.sub ||
    (nonce !== undefined && claims.nonce !== nonce)
  )
    throw httpError(400, "ChatGPT identity validation failed.");
  const response = await fetcher(`${CHATGPT_ISSUER}/.well-known/jwks.json`, {
    signal: AbortSignal.timeout(15_000),
    redirect: "error",
  });
  if (!response.ok)
    throw httpError(503, "ChatGPT identity verification is temporarily unavailable.");
  const jwks = (await response.json()) as {
    keys: (JsonWebKey & { kid?: string; alg?: string; use?: string })[];
  };
  const key = jwks.keys.find(
    (key) =>
      key.kid === header.kid &&
      key.kty === "RSA" &&
      (!key.alg || key.alg === "RS256") &&
      (!key.use || key.use === "sig"),
  );
  if (
    !key ||
    !verify(
      "RSA-SHA256",
      Buffer.from(`${parts[0]}.${parts[1]}`),
      createPublicKey({ key, format: "jwk" }),
      Buffer.from(parts[2]!, "base64url"),
    )
  )
    throw httpError(400, "ChatGPT identity signature validation failed.");
  return claims;
}
export class ChatGptOAuthError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
  ) {
    super(`ChatGPT authorization failed (${code}).`);
  }
}
type TokenResponse = {
  access_token: string;
  refresh_token: string;
  id_token?: string;
  expires_in: number;
  earliest_refresh_at: string | number;
  scope: string;
  token_type: string;
};
export async function exchangeChatGptToken(
  fields: Record<string, string>,
  fetcher: typeof fetch = fetch,
): Promise<TokenResponse> {
  const response = await fetcher(`${CHATGPT_ISSUER}/api/accounts/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ ...fields, resource: CHATGPT_RESOURCE }),
    redirect: "error",
    signal: AbortSignal.timeout(30_000),
  });
  const body = (await response.json()) as TokenResponse & { error?: string };
  if (!response.ok)
    throw new ChatGptOAuthError(
      response.status,
      typeof body.error === "string" && /^[a-z_]+$/.test(body.error) ? body.error : "unavailable",
    );
  if (
    !body.access_token ||
    !body.refresh_token ||
    body.token_type?.toLowerCase() !== "bearer" ||
    !Number.isFinite(body.expires_in) ||
    body.expires_in <= 0 ||
    typeof body.scope !== "string"
  )
    throw httpError(502, "ChatGPT returned an incomplete credential response.");
  return body;
}
export function credentialsFromResponse(
  body: TokenResponse,
  identity: Pick<ChatGptCredentials, "clientId" | "subject" | "email" | "hostId" | "idToken">,
): ChatGptCredentials {
  const earliest =
    typeof body.earliest_refresh_at === "number"
      ? body.earliest_refresh_at * 1000
      : Date.parse(body.earliest_refresh_at);
  if (!Number.isFinite(earliest))
    throw httpError(502, "ChatGPT returned no refresh eligibility time.");
  return {
    ...identity,
    accessToken: body.access_token,
    refreshToken: body.refresh_token,
    idToken: body.id_token ?? identity.idToken,
    scopes: body.scope.split(/\s+/).filter(Boolean),
    expiresAt: Date.now() + body.expires_in * 1000,
    earliestRefreshAt: earliest,
  };
}
