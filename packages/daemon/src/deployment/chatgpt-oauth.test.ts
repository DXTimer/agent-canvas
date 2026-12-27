import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  CHATGPT_CALLBACK_PATH,
  createAuthorizationAttempt,
  verifyChatGptIdToken,
} from "./chatgpt-oauth";

test("new registrations bind fresh PKCE, state, nonce and the exact local callback", () => {
  const input = {
    memberId: "member",
    deviceId: "device",
    hostId: "urn:uuid:367bfe98-e4eb-4d5f-b190-f3e9ca026b03",
    redirectUri: `http://127.0.0.1:43187${CHATGPT_CALLBACK_PATH}`,
  };
  const first = createAuthorizationAttempt(input),
    second = createAuthorizationAttempt(input);
  const url = new URL(first.authorizationUrl);
  expect(url.searchParams.get("client_id")).toBe("dynamic_agent_client");
  expect(url.searchParams.get("agent_name_hint")).toBe("Agent Canvas");
  expect(url.searchParams.get("ext_agent_host_id")).toBe(input.hostId);
  expect(url.searchParams.get("scope")).toContain("chatgpt.tokens.use.direct");
  expect(url.searchParams.get("code_challenge")).not.toBe(first.attempt.verifier);
  expect(first.attempt.state).not.toBe(second.attempt.state);
  expect(first.attempt.nonce).not.toBe(second.attempt.nonce);
  expect(() =>
    createAuthorizationAttempt({
      ...input,
      redirectUri: `http://localhost:43187${CHATGPT_CALLBACK_PATH}`,
    }),
  ).toThrow();
  expect(() =>
    createAuthorizationAttempt({ ...input, redirectUri: "https://attacker.test/callback" }),
  ).toThrow();
});
test("issued clients retain their account hints and never repeat dynamic registration", () => {
  const { authorizationUrl } = createAuthorizationAttempt(
    {
      clientId: "issued-client",
      subject: "original",
      memberId: "member",
      deviceId: "device",
      hostId: "urn:uuid:367bfe98-e4eb-4d5f-b190-f3e9ca026b03",
      redirectUri: `http://127.0.0.1:45187${CHATGPT_CALLBACK_PATH}`,
    },
    { idToken: "hint", email: "user@example.test" },
  );
  const url = new URL(authorizationUrl);
  expect(url.searchParams.get("client_id")).toBe("issued-client");
  expect(url.searchParams.has("agent_name_hint")).toBe(false);
  expect(url.searchParams.get("id_token_hint")).toBe("hint");
});
test("ID-token validation checks the actual RSA signature, issuer, audience, expiry and nonce", async () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = {
    iss: "https://auth.openai.com",
    sub: "subject",
    aud: "issued-client",
    exp: Date.now() / 1000 + 60,
    nonce: "expected",
  };
  const token = (changes = {}) => {
    const payload = `${encode({ alg: "RS256", kid: "key" })}.${encode({ ...claims, ...changes })}`;
    return `${payload}.${sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url")}`;
  };
  const fetcher = (async () =>
    Response.json({
      keys: [{ ...publicKey.export({ format: "jwk" }), kid: "key", alg: "RS256", use: "sig" }],
    })) as unknown as typeof fetch;
  expect((await verifyChatGptIdToken(token(), "issued-client", "expected", fetcher)).sub).toBe(
    "subject",
  );
  for (const changes of [
    { iss: "https://attacker.test" },
    { aud: "other-client" },
    { exp: 1 },
    { nonce: "other-attempt" },
  ])
    await expect(
      verifyChatGptIdToken(token(changes), "issued-client", "expected", fetcher),
    ).rejects.toThrow();
  const parts = token().split(".");
  parts[1] = encode({ ...claims, sub: "forged" });
  await expect(
    verifyChatGptIdToken(parts.join("."), "issued-client", "expected", fetcher),
  ).rejects.toThrow();
});
