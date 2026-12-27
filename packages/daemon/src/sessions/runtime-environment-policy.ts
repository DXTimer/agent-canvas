const BLOCKED_AMBIENT_KEYS = new Set([
  "CLAUDECODE",
  "AWS_PROFILE",
  "AWS_SHARED_CREDENTIALS_FILE",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "NETRC",
  "PGPASSFILE",
]);
const SECRET_BEARING_KEY =
  /(?:PASSWORD|PASSWD|SECRET|TOKEN|API_?KEY|CREDENTIAL|COOKIE|PRIVATE_?KEY|ACCESS_?KEY|DATABASE_?URL|CONNECTION_?STRING|DSN)/i;

/** Pure environment policy shared by captured host contexts and runtime resolution. */
export function sanitizeRuntimeEnvironment(
  explicitOverrides: Readonly<Record<string, string | undefined>>,
  ambient: Readonly<Record<string, string | undefined>>,
  allowedAmbientSecretKeys: readonly string[],
): Record<string, string> {
  const allowedSecrets = new Set(allowedAmbientSecretKeys);
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(ambient)) {
    if (value === undefined) continue;
    if (/^INFISICAL_(?:TOKEN|ACCESS_TOKEN|CLIENT_ID|CLIENT_SECRET|UNIVERSAL_AUTH_.*)$/.test(key))
      continue;
    if (key.startsWith("AGENT_CANVAS_")) continue;
    if (BLOCKED_AMBIENT_KEYS.has(key)) continue;
    if (SECRET_BEARING_KEY.test(key) && !allowedSecrets.has(key)) continue;
    env[key] = value;
  }
  for (const [key, value] of Object.entries(explicitOverrides)) {
    if (/^INFISICAL_(?:TOKEN|ACCESS_TOKEN|CLIENT_ID|CLIENT_SECRET|UNIVERSAL_AUTH_.*)$/.test(key))
      continue;
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}
