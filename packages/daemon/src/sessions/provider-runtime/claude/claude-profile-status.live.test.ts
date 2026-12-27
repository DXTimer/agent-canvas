import { expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Database } from "bun:sqlite";
import type { ProviderInstanceRecord } from "@agent-canvas/shared";
import { claudeProfileSnapshotSchema } from "@agent-canvas/shared";
import { initializeDaemonDatabase } from "../../../db/schema";
import { insertProviderInstance, getProviderInstance } from "../../store";
import { createProviderInstanceCrud } from "../../provider-instance-crud";
import { createProviderProfilesHttp } from "../../provider-profiles-http";
import { signedRequestHeaders } from "../../../auth/signed-requests";
import { verifySignedRequestIfRequired } from "../../../auth/signed-mutations";
import { httpError } from "../../../http";
import { createClaudeProfileStatusService } from "./claude-profile-status-service";
import { createClaudeProfileObservationHost } from "./claude-profile-observation-host";
import { createClaudeProfileProbe } from "./claude-profile-probe";
import { commandPath } from "../../../system/commands";

const live = process.env.AGENT_CANVAS_LIVE_PROVIDER_ACCEPTANCE === "1" ? test : test.skip;
live.each(["claude-sdk", "claude-pty"] as const)(
  "real %s profile account and subscription usage are observed without an inference prompt",
  async (transport) => {
    const profile: ProviderInstanceRecord = {
      id: `claude-status-native-${transport}`,
      hostId: "local",
      kind: "claude-code",
      transport,
      label: "Native account probe",
      config: { homePath: "", command: commandPath("claude"), authMode: "subscription" },
      enabled: true,
      createdAt: "",
      updatedAt: "",
    };
    const db = new Database(":memory:");
    initializeDaemonDatabase(db);
    insertProviderInstance(db, profile);
    let readonly = false,
      nativeQueries = 0;
    const assertWritable = () => {
      if (readonly) throw httpError(403, "Host is read-only.");
    };
    const nativeProbe = createClaudeProfileProbe();
    const service = createClaudeProfileStatusService({
      hostId: "local",
      now: Date.now,
      readProfile: (id) => getProviderInstance(db, id),
      resolve: createClaudeProfileObservationHost({
        hostId: "local",
        defaultCwd: process.cwd(),
        getContext: () => undefined,
        authorizeContext: () => {},
      }),
      probe: (input) => {
        nativeQueries++;
        return nativeProbe(input);
      },
      assertCanCheck: assertWritable,
    });
    const catalog = createProviderInstanceCrud({
      db,
      hostId: "local",
      now: () => new Date().toISOString(),
      assertWritable,
    });
    const route = createProviderProfilesHttp({
      hostId: "local",
      catalog,
      status: service,
      findHost: () => undefined,
      assertHostWritable: () => {},
      fetchRemote: async () => {
        throw new Error("This acceptance targets the actual owning endpoint.");
      },
    });
    const keys = generateKeyPairSync("ed25519", {
      privateKeyEncoding: { type: "pkcs8", format: "pem" },
      publicKeyEncoding: { type: "spki", format: "pem" },
    });
    const server = createServer((request, response) => {
      void (async () => {
        const url = new URL(request.url!, "http://owner");
        await verifySignedRequestIfRequired(request, url, (id) =>
          id === "acceptance-caller" ? { publicKey: keys.publicKey } : undefined,
        );
        await route(request, response, url);
      })().catch((error) => {
        response.statusCode = error.status ?? 500;
        response.end(JSON.stringify({ error: "Acceptance HTTP request failed." }));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/provider-instances/${profile.id}/claude-status?hostId=local`;
    const signed = (init: RequestInit = {}) =>
      fetch(url, {
        ...init,
        headers: signedRequestHeaders({
          targetUrl: url,
          init,
          hostId: "acceptance-caller",
          privateKey: keys.privateKey,
          timestamp: new Date().toISOString(),
          nonce: crypto.randomUUID(),
        }),
      });
    try {
      expect(claudeProfileSnapshotSchema.parse(await (await signed()).json()).account.state).toBe(
        "unknown",
      );
      expect(nativeQueries).toBe(0);
      const response = await signed({
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      expect(response.status).toBe(200);
      const snapshot = claudeProfileSnapshotSchema.parse(await response.json());
      console.log(
        JSON.stringify({
          scenario: "native-profile-initialization-and-usage-no-prompt",
          profile: snapshot.profile,
          override: snapshot.identity.configDirectoryOverride,
          account:
            snapshot.account.state === "current"
              ? {
                  state: snapshot.account.state,
                  loginState: snapshot.account.value.loginState,
                  authMode: snapshot.account.value.authMode,
                  subscriptionType: snapshot.account.value.subscriptionType,
                  accountAlias: createHash("sha256")
                    .update(
                      snapshot.account.value.accountId ?? snapshot.account.value.email ?? "unknown",
                    )
                    .digest("hex")
                    .slice(0, 12),
                  hasAccountId: !!snapshot.account.value.accountId,
                  hasOrganizationId: !!snapshot.account.value.organizationId,
                }
              : snapshot.account,
          quota: snapshot.quota,
        }),
      );
      expect(
        snapshot.account.state === "current" &&
          snapshot.account.value.loginState === "authenticated" &&
          snapshot.account.value.authMode === "subscription",
      ).toBe(true);
      expect(snapshot.quota.state).toBe("current");
      const cached = claudeProfileSnapshotSchema.parse(await (await signed()).json());
      expect(JSON.stringify(cached.account) === JSON.stringify(snapshot.account)).toBe(true);
      readonly = true;
      expect(
        (
          await signed({
            method: "POST",
            headers: { "content-type": "application/json" },
            body: "{}",
          })
        ).status,
      ).toBe(403);
      expect((await signed()).status).toBe(200);
      expect(nativeQueries).toBe(1);
    } finally {
      service.invalidate();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
    }
  },
  40_000,
);
