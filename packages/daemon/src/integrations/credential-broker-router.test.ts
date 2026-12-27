import { describe, expect, test } from "bun:test";
import type {
  CredentialBackendKind,
  CredentialBackendProfile,
  HostCredentialBroker,
  SecretFields,
} from "./credential-broker";
import { createCredentialBrokerRouter } from "./credential-broker-router";

describe("credential broker router", () => {
  test("routes opaque references to an explicitly selected backend profile", () => {
    const device = memoryBroker("device-default", "macos_keychain", "device");
    const remote = memoryBroker("team-vault", "infisical", "remote");
    const router = createCredentialBrokerRouter({
      defaultProfileId: "device-default",
      brokers: [device.broker, remote.broker],
    });

    const defaultRef = router.allocateRef();
    const remoteRef = router.allocateRef("team-vault");
    router.put(defaultRef, { token: "device-secret" });
    router.put(remoteRef, { token: "remote-secret" });

    expect(router.read(defaultRef)).toEqual({ token: "device-secret" });
    expect(router.read(remoteRef)).toEqual({ token: "remote-secret" });
    expect(router.profileIdForRef?.(defaultRef)).toBe("device-default");
    expect(router.profileIdForRef?.(remoteRef)).toBe("team-vault");
    expect(router.profiles?.().map((profile) => profile.id)).toEqual([
      "device-default",
      "team-vault",
    ]);
  });

  test("fails closed for unknown, overlapping, unavailable, and invalid profiles", () => {
    const one = memoryBroker("one", "macos_keychain", "same");
    const two = memoryBroker("two", "infisical", "same");
    const router = createCredentialBrokerRouter({
      defaultProfileId: "one",
      brokers: [one.broker, two.broker],
    });
    expect(() => router.read("same:value")).toThrow("one configured backend");
    expect(() => router.read("unknown:value")).toThrow("one configured backend");
    expect(() => router.allocateRef("missing")).toThrow("profile is unavailable");

    const unavailable = memoryBroker("offline", "infisical", "offline", false);
    const offlineRouter = createCredentialBrokerRouter({
      defaultProfileId: "offline",
      brokers: [unavailable.broker],
    });
    expect(() => offlineRouter.allocateRef()).toThrow("offline for test");
    expect(() => offlineRouter.read("offline:existing")).toThrow("offline for test");
    expect(() => offlineRouter.put("offline:existing", { token: "denied" })).toThrow(
      "offline for test",
    );
    expect(() => offlineRouter.delete("offline:existing")).toThrow("offline for test");
  });

  test("does not expose mutable backend profile state", () => {
    const device = memoryBroker("device-default", "macos_keychain", "device");
    const router = createCredentialBrokerRouter({
      defaultProfileId: "device-default",
      brokers: [device.broker],
    });
    const exposed = router.profile!();
    exposed.id = "mutated";
    exposed.capabilities.length = 0;
    expect(router.profile!()).toEqual(device.profile);
  });

  test("registers and unregisters a reviewed backend without restarting", () => {
    const device = memoryBroker("device-default", "macos_keychain", "device");
    const remote = memoryBroker("team-vault", "infisical", "remote");
    const router = createCredentialBrokerRouter({
      defaultProfileId: "device-default",
      brokers: [device.broker],
    });

    router.registerBackend(remote.broker);
    const ref = router.allocateRef("team-vault");
    router.put(ref, { token: "remote-secret" });
    expect(router.read(ref)).toEqual({ token: "remote-secret" });
    expect(router.status().profiles?.map((profile) => profile.id)).toEqual([
      "device-default",
      "team-vault",
    ]);
    expect(() => router.registerBackend(remote.broker)).toThrow("already registered");

    router.unregisterBackend("team-vault");
    expect(() => router.read(ref)).toThrow("one configured backend");
    expect(router.status().profiles?.map((profile) => profile.id)).toEqual(["device-default"]);
    expect(() => router.unregisterBackend("device-default")).toThrow("cannot be unregistered");
  });

  test("atomically replaces a non-default backend profile", () => {
    const device = memoryBroker("device-default", "macos_keychain", "device");
    const oldRemote = memoryBroker("team-vault", "infisical", "old");
    const newRemote = memoryBroker("team-vault", "infisical", "new");
    const router = createCredentialBrokerRouter({
      defaultProfileId: "device-default",
      brokers: [device.broker, oldRemote.broker],
    });

    router.replaceBackend(newRemote.broker);
    expect(router.allocateRef("team-vault")).toMatch(/^new:/);
    expect(() => router.read("old:existing")).toThrow("one configured backend");
    expect(() => router.replaceBackend(device.broker)).toThrow("cannot be replaced");
    expect(() =>
      router.replaceBackend(memoryBroker("missing", "infisical", "missing").broker),
    ).toThrow("not registered");
  });
});

function memoryBroker(
  id: string,
  kind: CredentialBackendKind,
  prefix: string,
  available = true,
): { broker: HostCredentialBroker; profile: CredentialBackendProfile } {
  const stored = new Map<string, SecretFields>();
  const profile: CredentialBackendProfile = {
    id,
    kind,
    location: kind === "infisical" ? "remote" : "device",
    hostBinding: "required",
    onlineRequired: kind === "infisical",
    bootstrap: kind === "infisical" ? "device_secret" : "device_store",
    capabilities: ["put", "read", "delete"],
  };
  return {
    profile,
    broker: {
      status: () => ({
        backend: kind,
        available,
        hostBound: true,
        portable: false,
        reason: available ? undefined : "offline for test",
      }),
      profile: () => profile,
      profiles: () => [profile],
      ownsRef: (secretRef) => secretRef.startsWith(`${prefix}:`),
      profileIdForRef: () => id,
      allocateRef: () => `${prefix}:${crypto.randomUUID()}`,
      put: (secretRef, fields) => stored.set(secretRef, { ...fields }),
      read: (secretRef) => {
        const fields = stored.get(secretRef);
        if (!fields) throw new Error("missing");
        return { ...fields };
      },
      delete: (secretRef) => void stored.delete(secretRef),
    },
  };
}
