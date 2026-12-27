import type {
  CredentialBackendProfile,
  HostCredentialBroker,
  SecretFields,
} from "./credential-broker";

type CredentialBrokerRouterOptions = {
  defaultProfileId: string;
  brokers: HostCredentialBroker[];
};

export type CredentialBrokerRouter = HostCredentialBroker & {
  registerBackend(broker: HostCredentialBroker): void;
  replaceBackend(broker: HostCredentialBroker): void;
  unregisterBackend(profileId: string): void;
};

export function createCredentialBrokerRouter(
  options: CredentialBrokerRouterOptions,
): CredentialBrokerRouter {
  let entries = options.brokers.map((broker) => {
    const profile = broker.profile?.();
    if (!profile) throw new Error("Credential broker backend has no profile metadata.");
    validateProfile(profile);
    return { broker, profile };
  });
  const byProfile = new Map(entries.map((entry) => [entry.profile.id, entry]));
  if (byProfile.size !== entries.length) {
    throw new Error("Credential broker profile ids must be unique.");
  }
  const defaultEntry = byProfile.get(options.defaultProfileId);
  if (!defaultEntry) throw new Error("Default credential broker profile is unavailable.");

  const route = (secretRef: string) => {
    const matches = entries.filter((entry) => entry.broker.ownsRef?.(secretRef) === true);
    if (matches.length !== 1) {
      throw new Error("Credential reference does not resolve to one configured backend.");
    }
    return matches[0];
  };
  const available = (secretRef: string) => {
    const entry = route(secretRef);
    const status = entry.broker.status();
    if (!status.available) {
      throw new Error(status.reason ?? "Credential backend is unavailable.");
    }
    return entry;
  };

  return {
    registerBackend(broker) {
      const profile = broker.profile?.();
      if (!profile) throw new Error("Credential broker backend has no profile metadata.");
      validateProfile(profile);
      if (byProfile.has(profile.id)) {
        throw new Error("Credential broker profile id is already registered.");
      }
      const entry = { broker, profile: copyProfile(profile) };
      entries = [...entries, entry];
      byProfile.set(profile.id, entry);
    },
    replaceBackend(broker) {
      const profile = broker.profile?.();
      if (!profile) throw new Error("Credential broker backend has no profile metadata.");
      validateProfile(profile);
      if (profile.id === options.defaultProfileId) {
        throw new Error("The default credential broker profile cannot be replaced.");
      }
      if (!byProfile.has(profile.id)) {
        throw new Error("Credential broker profile is not registered.");
      }
      const entry = { broker, profile: copyProfile(profile) };
      entries = entries.map((candidate) =>
        candidate.profile.id === profile.id ? entry : candidate,
      );
      byProfile.set(profile.id, entry);
    },
    unregisterBackend(profileId) {
      if (profileId === options.defaultProfileId) {
        throw new Error("The default credential broker profile cannot be unregistered.");
      }
      if (!byProfile.delete(profileId)) return;
      entries = entries.filter((entry) => entry.profile.id !== profileId);
    },
    status: () => ({
      ...defaultEntry.broker.status(),
      defaultProfileId: options.defaultProfileId,
      profiles: entries.map((entry) => ({
        ...copyProfile(entry.profile),
        available: entry.broker.status().available,
        ...(entry.broker.status().reason ? { reason: entry.broker.status().reason } : {}),
      })),
    }),
    profile: () => copyProfile(defaultEntry.profile),
    profiles: () => entries.map((entry) => copyProfile(entry.profile)),
    allocateRef(profileId = options.defaultProfileId) {
      const entry = byProfile.get(profileId);
      if (!entry) throw new Error("Credential backend profile is unavailable.");
      if (!entry.broker.status().available) {
        throw new Error(entry.broker.status().reason ?? "Credential backend is unavailable.");
      }
      return entry.broker.allocateRef();
    },
    put(secretRef: string, fields: SecretFields) {
      available(secretRef).broker.put(secretRef, fields);
    },
    read(secretRef: string) {
      return available(secretRef).broker.read(secretRef);
    },
    delete(secretRef: string) {
      available(secretRef).broker.delete(secretRef);
    },
    ownsRef(secretRef: string) {
      return entries.some((entry) => entry.broker.ownsRef?.(secretRef) === true);
    },
    profileIdForRef(secretRef: string) {
      return route(secretRef).profile.id;
    },
  };
}

function copyProfile(profile: CredentialBackendProfile): CredentialBackendProfile {
  return { ...profile, capabilities: [...profile.capabilities] };
}

function validateProfile(profile: CredentialBackendProfile) {
  if (!/^[a-zA-Z0-9._-]{1,64}$/.test(profile.id)) {
    throw new Error("Credential backend profile id is invalid.");
  }
  if (!profile.capabilities.includes("read")) {
    throw new Error("Credential backend profile must support reads.");
  }
}
