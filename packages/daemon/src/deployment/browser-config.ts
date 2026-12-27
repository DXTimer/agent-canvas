import { readFileSync, statSync } from "node:fs";
import type { ManagedCredentialBroker } from "../integrations/managed-credential-broker";

export async function browserConfiguration(broker: ManagedCredentialBroker) {
  const configuredOrigin = process.env.AGENT_CANVAS_BROWSER_ORIGIN;
  if (!configuredOrigin) return undefined;
  const parsedOrigin = new URL(configuredOrigin);
  if (
    parsedOrigin.protocol !== "https:" ||
    parsedOrigin.username ||
    parsedOrigin.password ||
    parsedOrigin.pathname !== "/" ||
    parsedOrigin.search ||
    parsedOrigin.hash
  )
    throw new Error("Browser access requires an explicit HTTPS origin.");
  const origin = parsedOrigin.origin;
  const port = Number(process.env.AGENT_CANVAS_BROWSER_PORT ?? "44391");
  const bindHost = process.env.AGENT_CANVAS_BROWSER_BIND_HOST ?? "127.0.0.1";
  if (
    !/^(127\.0\.0\.1|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3})$/.test(
      bindHost,
    )
  )
    throw new Error("The browser listener must bind to loopback or a private ingress network.");
  if (!Number.isInteger(port) || port < 1024 || port > 65535)
    throw new Error("Invalid pilot browser port.");
  let credentials: { clientId?: string; clientSecret?: string };
  const ref = process.env.AGENT_CANVAS_GOOGLE_OAUTH_CREDENTIAL_REF;
  const file = process.env.AGENT_CANVAS_GOOGLE_OAUTH_CREDENTIAL_FILE;
  if (ref) credentials = await broker.read(ref);
  else if (file) {
    if (statSync(file).mode & 0o077)
      throw new Error("The Google OAuth credential file must be private (mode 0600).");
    const raw = JSON.parse(readFileSync(file, "utf8")) as {
      web?: { client_id?: string; client_secret?: string };
      clientId?: string;
      clientSecret?: string;
    };
    credentials = {
      clientId: raw.web?.client_id ?? raw.clientId,
      clientSecret: raw.web?.client_secret ?? raw.clientSecret,
    };
  } else
    throw new Error(
      "Browser access requires a Google OAuth credential reference or private credential file.",
    );
  if (!credentials.clientId || !credentials.clientSecret)
    throw new Error("Google OAuth credentials are incomplete.");
  if (process.env.AGENT_CANVAS_MANAGED_SESSIONS_ONLY !== "1")
    throw new Error("Browser pilots require isolated managed-only session state.");
  return {
    origin,
    port,
    bindHost,
    clientId: credentials.clientId,
    clientSecret: credentials.clientSecret,
  };
}
