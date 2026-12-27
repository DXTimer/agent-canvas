import { expect, test } from "bun:test";
import {
  deprovisionDataConnectionRequestSchema,
  prepareRemoteMaterializationRequestSchema,
  provisionDataConnectionRequestSchema,
} from "./external-data";

const connection = {
  id: "conn-1",
  kind: "postgresql" as const,
  label: "Reporting DB",
  connectorHostId: "host-a",
  config: { host: "db.internal" },
  syncPolicy: {},
  status: "active" as const,
  createdAt: "2026-08-01T00:00:00.000Z",
  updatedAt: "2026-08-01T00:00:00.000Z",
};

test("provision request accepts a well-shaped connection record", () => {
  const parsed = provisionDataConnectionRequestSchema.parse({
    connection,
    canonicalHostId: "host-a",
  });
  expect(parsed.canonicalHostId).toBe("host-a");
});

test("provision request tolerates an unknown field from a differently-versioned peer daemon", () => {
  const parsed = provisionDataConnectionRequestSchema.parse({
    connection: { ...connection, addedByNewerDaemon: "tolerated" },
    canonicalHostId: "host-a",
    anotherNewField: 42,
  });
  expect((parsed as unknown as Record<string, unknown>).anotherNewField).toBe(42);
});

test("provision request rejects a connection missing a required field", () => {
  const { id: _id, ...withoutId } = connection;
  expect(() =>
    provisionDataConnectionRequestSchema.parse({
      connection: withoutId,
      canonicalHostId: "host-a",
    }),
  ).toThrow();
});

test("provision request rejects a connection kind outside the closed set", () => {
  expect(() =>
    provisionDataConnectionRequestSchema.parse({
      connection: { ...connection, kind: "not-a-real-kind" },
      canonicalHostId: "host-a",
    }),
  ).toThrow();
});

test("deprovision request accepts a bare canonicalHostId and rejects a missing one", () => {
  expect(deprovisionDataConnectionRequestSchema.parse({ canonicalHostId: "host-a" })).toEqual({
    canonicalHostId: "host-a",
  });
  expect(() => deprovisionDataConnectionRequestSchema.parse({})).toThrow();
});

test("prepare-remote materialization request accepts a well-shaped body", () => {
  const parsed = prepareRemoteMaterializationRequestSchema.parse({
    sourceBaseUrl: "https://host-a.tailnet:4790",
    resources: [
      {
        id: "res-1",
        contextPackageId: "pkg-1",
        role: "primary",
        required: true,
        delivery: "materialized_file",
        trustLevel: "trusted_source",
        sensitivity: "internal",
        inclusionReason: "primary document",
      },
    ],
    blobPlan: [{ sha256: "a".repeat(64), sizeBytes: 1024 }],
    correlationId: "corr-1",
  });
  expect(parsed.correlationId).toBe("corr-1");
});

test("prepare-remote materialization request rejects a resource with an invalid sensitivity", () => {
  expect(() =>
    prepareRemoteMaterializationRequestSchema.parse({
      sourceBaseUrl: "https://host-a.tailnet:4790",
      resources: [
        {
          id: "res-1",
          contextPackageId: "pkg-1",
          role: "primary",
          required: true,
          delivery: "materialized_file",
          trustLevel: "trusted_source",
          sensitivity: "not-a-real-sensitivity",
          inclusionReason: "primary document",
        },
      ],
      blobPlan: [],
      correlationId: "corr-1",
    }),
  ).toThrow();
});
