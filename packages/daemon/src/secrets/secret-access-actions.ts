import { createHash, randomUUID } from "node:crypto";
import { lstat, unlink } from "node:fs/promises";
import { join } from "node:path";
import type {
  ApproveSecretAccessRequest,
  HostRecord,
  SecretAccessOperation,
  SecretAccessResult,
  SecretAccessReview,
  SecretAccessSnapshot,
  SecretReference,
  SecretScope,
  SecretProjectAccessSnapshot,
} from "@agent-canvas/shared";
import { secretAccessApprovalPayload } from "@agent-canvas/shared";
import {
  secretAccessOperationSchema,
  secretConnectionNameSchema,
} from "@agent-canvas/shared/schemas/secret-access";
import {
  InfisicalHostRuntime,
  validateSecretReference,
  type InfisicalHostConnection,
} from "./infisical-host-runtime";
import { InfisicalManagement, type InfisicalProjectCatalog } from "./infisical-management";
import { readPrivateJson, withPrivateLock, writePrivateJson } from "./private-state";
import { confidentialFleetAddress } from "./fleet-secret-transport";
import { secretCatalog } from "./secret-catalog";
import {
  verifyFleetSecretResponse,
  type FleetSecretRequest,
  type FleetSecretResponse,
} from "./fleet-secret-endpoint";

type Enrollment = { hostId: string; identityId: string; siteUrl: string; clientSecretId?: string };
type PendingEnrollment = InfisicalHostConnection & {
  clientSecretId?: string;
  reusedIdentityId?: string;
};
type Approval = {
  action: string;
  targetHostId: string;
  authorizationRequestId: string;
  credentialId: string;
};
type Options = {
  hostId: string;
  runtime: InfisicalHostRuntime;
  hosts(): HostRecord[];
  assertLocalWritable(action: string): void;
  assertHostWritable(host: HostRecord, action: string): void;
  fetchSignedJson<T>(
    host: HostRecord,
    url: string,
    timeout?: number,
    init?: RequestInit,
  ): Promise<T>;
  localEndpoint(caller: string, request: FleetSecretRequest): Promise<FleetSecretResponse>;
  management?: (connection: string) => InfisicalManagement;
  confidentialAddress?: typeof confidentialFleetAddress;
  now?: () => number;
};

export function secretAccessPayloadDigest(salt: string, review: SecretAccessReview) {
  if (!/^[0-9a-f]{64}$/i.test(salt)) throw new Error("Invalid secret-access payload salt.");
  return createHash("sha256")
    .update(salt)
    .update(secretAccessApprovalPayload(review))
    .digest("hex");
}

/** Administrative workflows only. Ordinary resolution never loads operator credentials. */
export function createSecretAccessActions(options: Options) {
  const { runtime } = options;
  const now = options.now ?? Date.now;
  const management =
    options.management ?? ((connection) => new InfisicalManagement(runtime, connection));
  const proposals = new Map<string, { review: SecretAccessReview; binding: string }>();
  let verifier:
    | ((
        origin: string,
        review: SecretAccessReview,
        input: ApproveSecretAccessRequest,
      ) => Promise<Approval>)
    | undefined;
  const host = (id: string) => {
    const selected = options.hosts().find((candidate) => candidate.id === id);
    if (!selected || (id !== options.hostId && selected.pairing?.state !== "paired"))
      throw new Error("Select a paired fleet host.");
    return selected;
  };
  const binding = (value: HostRecord) =>
    JSON.stringify({ address: value.address, publicKey: value.pairing?.publicKey });
  const enrollmentPath = (connection: string) =>
    join(runtime.directory, `${secretConnectionNameSchema.parse(connection)}.enrollments.json`);
  const enrollments = async (connection: string) =>
    (await readPrivateJson<Record<string, Enrollment>>(enrollmentPath(connection))) ?? {};
  const catalog = async (connection: string) =>
    await readPrivateJson<InfisicalProjectCatalog>(
      join(runtime.directory, `${secretConnectionNameSchema.parse(connection)}.catalog.json`),
    );
  const references = async (connection = "default"): Promise<SecretReference[]> => {
    secretConnectionNameSchema.parse(connection);
    const projects = await readPrivateJson<Record<string, unknown>>(
      join(runtime.directory, `${connection}.references.json`),
    );
    if (!projects) return [];
    if (typeof projects !== "object" || Array.isArray(projects))
      throw new Error("Invalid shared reference catalog.");
    const selected = new Map<string, SecretReference>();
    for (const [projectId, entries] of Object.entries(projects)) {
      if (!Array.isArray(entries) || entries.length > 500)
        throw new Error("Invalid shared reference catalog.");
      for (const entry of entries) {
        const ref = validateSecretReference(entry);
        if (ref.connection !== connection || ref.projectId !== projectId)
          throw new Error("Shared reference scope does not match its catalog.");
        const clean = {
          connection,
          projectId,
          environment: ref.environment,
          path: ref.path,
          key: ref.key,
        };
        selected.set(JSON.stringify(clean), clean);
      }
    }
    // Local metadata only: no operator load, authentication or cloud/value fetch.
    return [...selected.values()];
  };
  const projectAccess = async (
    connection: string,
    projectId: string,
  ): Promise<SecretProjectAccessSnapshot> => {
    secretConnectionNameSchema.parse(connection);
    if (!(await catalog(connection))?.projects.some((project) => project.id === projectId))
      throw new Error("Select a managed Infisical project.");
    // Explicit administrative inspection only. Never run from status or resolution.
    const memberships = await management(connection).projectMemberships(projectId);
    const known = await enrollments(connection);
    const localIdentity = (await runtime.status(connection)).identityId;
    return {
      projectId,
      checkedAt: new Date(now()).toISOString(),
      authorizationBoundary: "project",
      hosts: options
        .hosts()
        .filter(
          (candidate) => candidate.id === options.hostId || candidate.pairing?.state === "paired",
        )
        .map((candidate) => {
          const identityId =
            candidate.id === options.hostId ? localIdentity : known[candidate.id]?.identityId;
          const membership = identityId
            ? memberships.find((item) => item.identityId === identityId)
            : undefined;
          return {
            hostId: candidate.id,
            identityId,
            roles: membership?.roles.map((item) => item.role) ?? [],
          };
        }),
    };
  };
  const identityFor = async (operation: SecretAccessOperation) => {
    if (operation.hostId === options.hostId)
      return (await runtime.status(operation.connection)).identityId;
    return (await enrollments(operation.connection))[operation.hostId]?.identityId;
  };
  const identityHosts = async (connection: string, identityId?: string) => {
    if (!identityId) return [];
    const known = await enrollments(connection);
    const ids = new Set(
      Object.values(known)
        .filter((item) => item.identityId === identityId)
        .map((item) => item.hostId),
    );
    if ((await runtime.status(connection)).identityId === identityId) ids.add(options.hostId);
    return [...ids].sort().map((hostId) => ({
      hostId,
      name: options.hosts().find((item) => item.id === hostId)?.name ?? hostId,
    }));
  };
  const identities = async (connection = "default") => {
    secretConnectionNameSchema.parse(connection);
    return management(connection).reusableIdentities();
  };
  const remote = async (
    target: HostRecord,
    input: Omit<FleetSecretRequest, "hostId" | "nonce"> | Record<string, unknown>,
  ) => {
    if (!target.pairing?.publicKey || !target.pairing.pairedAt)
      throw new Error("The host has no pinned pairing key.");
    const address = await (options.confidentialAddress ?? confidentialFleetAddress)(target.address);
    const request = { ...input, hostId: target.id, nonce: randomUUID() } as FleetSecretRequest;
    let response: FleetSecretResponse;
    try {
      response = await options.fetchSignedJson<FleetSecretResponse>(
        target,
        `${address}/api/secrets/access/internal`,
        45_000,
        {
          method: "POST",
          redirect: "error",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
        },
      );
    } catch {
      throw new Error(
        "Host secret request failed. Check secure connectivity and matching daemon versions; enrollment may need retrying.",
      );
    }
    return verifyFleetSecretResponse(response, request, target.pairing.publicKey);
  };

  const status = async (connection = "default"): Promise<SecretAccessSnapshot> => {
    secretConnectionNameSchema.parse(connection);
    const configured = await lstat(join(runtime.directory, `${connection}.operator.json`)).then(
      (info) => info.isFile() && !info.isSymbolicLink(),
      () => false,
    );
    const known = await enrollments(connection);
    const projects = (await catalog(connection))?.projects ?? [];
    return {
      operatorConfigured: configured,
      projects: projects.map(({ id, name, purpose }) => ({ id, name, purpose })),
      authorizationBoundary: "project",
      hosts: await Promise.all(
        options
          .hosts()
          .filter(
            (candidate) => candidate.id === options.hostId || candidate.pairing?.state === "paired",
          )
          .map(async (target) => {
            try {
              const state =
                target.id === options.hostId
                  ? await runtime.status(connection)
                  : (await remote(target, { kind: "status", connection })).status;
              const recorded = known[target.id]?.identityId;
              if (
                target.id !== options.hostId &&
                state.configured &&
                (!recorded || recorded !== state.identityId)
              )
                return {
                  hostId: target.id,
                  name: target.name,
                  error:
                    "Host identity is not enrolled by this setup host; no automatic adoption or grant is allowed.",
                };
              return {
                hostId: target.id,
                name: target.name,
                identityId: state.identityId,
                status: state,
              };
            } catch {
              return {
                hostId: target.id,
                name: target.name,
                identityId: known[target.id]?.identityId,
                error: "Host status unavailable; no fresh verification.",
              };
            }
          }),
      ),
    };
  };
  const propose = async (raw: SecretAccessOperation): Promise<SecretAccessReview> => {
    options.assertLocalWritable("Propose Infisical access change");
    const operation = secretAccessOperationSchema.parse(raw);
    const target = host(operation.hostId);
    if (operation.kind !== "revoke")
      options.assertHostWritable(target, "Manage Infisical host access");
    if (!(await readPrivateJson(join(runtime.directory, `${operation.connection}.operator.json`))))
      throw new Error(
        "Operator setup required on this host. Runtime identities cannot administer fleet access.",
      );
    if (operation.kind !== "enroll") {
      if (
        !(await catalog(operation.connection))?.projects.some(
          (project) => project.id === operation.projectId,
        )
      )
        throw new Error("Select a project from this connection's managed catalog.");
      if (operation.kind === "grant")
        for (const ref of operation.references) {
          validateSecretReference(ref);
          if (ref.projectId !== operation.projectId || ref.connection !== operation.connection)
            throw new Error(
              "Selected references must belong to the granted project and connection.",
            );
        }
    }
    const identityId =
      operation.kind === "enroll" && operation.reuseIdentityId
        ? operation.reuseIdentityId
        : await identityFor(operation);
    const inheritedAccess =
      operation.kind === "enroll" && operation.reuseIdentityId
        ? await management(operation.connection).identityAccess(operation.reuseIdentityId)
        : undefined;
    if (operation.kind !== "enroll" && !identityId)
      throw new Error("Enroll this host before granting project access.");
    for (const [id, entry] of proposals)
      if (Date.parse(entry.review.expiresAt) <= now()) proposals.delete(id);
    if (proposals.size >= 100)
      throw new Error("Too many pending access reviews; wait for them to expire.");
    const review: SecretAccessReview = {
      id: randomUUID(),
      operation,
      hostName: target.name,
      identityId,
      ...(inheritedAccess ? { inheritedAccess } : {}),
      affectedHosts: await identityHosts(operation.connection, identityId),
      expiresAt: new Date(now() + 5 * 60_000).toISOString(),
      authorizationBoundary: "project",
    };
    proposals.set(review.id, { review, binding: binding(target) });
    return structuredClone(review);
  };
  const review = (id: string) => {
    const entry = proposals.get(id);
    if (!entry || Date.parse(entry.review.expiresAt) <= now()) {
      proposals.delete(id);
      throw new Error("Secret access review expired or already used. Review the action again.");
    }
    return structuredClone(entry.review);
  };
  const execute = async (
    proposal: SecretAccessReview,
    expectedBinding: string,
  ): Promise<SecretAccessResult> => {
    const op = proposal.operation;
    const checkTarget = () => {
      options.assertLocalWritable("Manage Infisical host access");
      const current = host(op.hostId);
      if (binding(current) !== expectedBinding)
        throw new Error("Secret access target changed after review.");
      if (op.kind !== "revoke") options.assertHostWritable(current, "Manage Infisical host access");
      return current;
    };
    // Approval may wait on another process's management lock. Recheck trust
    // after acquiring it and after network awaits, before expanding access.
    const target = checkTarget();
    const admin = management(op.connection);
    let identityId = await identityFor(op);
    const affectedHosts = await identityHosts(op.connection, proposal.identityId);
    if (JSON.stringify(affectedHosts) !== JSON.stringify(proposal.affectedHosts ?? []))
      throw new Error("Hosts sharing this identity changed after review. Review the action again.");
    const checkInheritedAccess = async () => {
      if (
        op.kind === "enroll" &&
        op.reuseIdentityId &&
        JSON.stringify(await admin.identityAccess(op.reuseIdentityId)) !==
          JSON.stringify(proposal.inheritedAccess)
      )
        throw new Error(
          "Shared identity permissions changed after review. Review the inherited access again.",
        );
    };
    const result = (referencesDelivered: boolean, warning?: string): SecretAccessResult => ({
      hostId: op.hostId,
      connection: op.connection,
      identityId: identityId!,
      operation: op.kind,
      authorizationBoundary: "project",
      propagation: op.kind === "enroll" ? "not-applicable" : "pending-provider-enforcement",
      referencesDelivered,
      ...(warning ? { warning } : {}),
    });
    if (op.kind === "enroll") {
      await checkInheritedAccess();
      if (op.hostId === options.hostId) {
        const enrolled = await admin.enrollLocalHost(target.name, op.reuseIdentityId);
        identityId = enrolled.identityId;
        return result(false);
      }
      // Verify confidentiality and the recipient's pinned key BEFORE creating
      // credentials. A signed response prevents enrolling an impersonated daemon.
      const before = await remote(target, { kind: "status", connection: op.connection });
      checkTarget();
      const pendingPath = join(runtime.directory, `${op.connection}.pending-${op.hostId}.json`);
      let pending = await readPrivateJson<PendingEnrollment>(pendingPath);
      if (pending && pending.reusedIdentityId !== op.reuseIdentityId)
        throw new Error(
          "Pending enrollment uses a different identity choice. Retry the original enrollment; no new credential was created.",
        );
      if (before.status.configured && (!pending || before.status.identityId !== pending.identityId))
        throw new Error("Host already configured; refusing to replace its identity.");
      if (!pending) {
        const operator = await runtime.connection(op.connection, true);
        const projects = (await catalog(op.connection))?.projects ?? [];
        const organizationId = await admin.organizationId();
        checkTarget();
        const identity = op.reuseIdentityId
          ? await admin.reuseHostIdentity(op.reuseIdentityId, `${target.name} (${target.id})`)
          : await admin.createHostIdentity(organizationId, `Agent Canvas: ${target.name}`);
        pending = {
          siteUrl: operator.siteUrl,
          ...identity,
          ...(op.reuseIdentityId ? { reusedIdentityId: op.reuseIdentityId } : {}),
          platformProjectId: projects.find((project) => project.purpose === "platform")?.id,
          platformEnvironment: "prod",
          platformPath: "/",
          productionProjectIds: projects
            .filter((project) => project.purpose === "production")
            .map((project) => project.id),
        };
        // This is short-lived delivery state, not a rollback copy. Never place it
        // in SQLite, logs, or the ordinary fleet snapshot. Retry reuses the pair.
        try {
          await writePrivateJson(pendingPath, pending);
        } catch {
          if (op.reuseIdentityId)
            await admin.revokeClientSecret(identity.identityId, identity.clientSecretId);
          else await admin.deleteIdentity(identity.identityId);
          throw new Error(
            "Could not persist private enrollment delivery state; the undistributed credential was removed without changing existing identities.",
          );
        }
      }
      identityId = pending.identityId;
      await checkInheritedAccess();
      checkTarget();
      const { clientSecretId, reusedIdentityId: _reusedIdentityId, ...config } = pending;
      const received = await remote(target, {
        kind: "enroll",
        connection: op.connection,
        config,
      });
      if (
        !received.status.configured ||
        received.status.identityId !== identityId ||
        received.status.authentication !== "authenticated"
      )
        throw new Error("Host enrollment was not verified; retry the pending enrollment.");
      const known = await enrollments(op.connection);
      known[op.hostId] = {
        hostId: op.hostId,
        identityId: identityId!,
        siteUrl: pending.siteUrl,
        clientSecretId,
      };
      await writePrivateJson(enrollmentPath(op.connection), known);
      await unlink(pendingPath);
      return result(false);
    }
    if (!identityId || identityId !== proposal.identityId)
      throw new Error("Host identity changed after review.");
    if (op.kind === "grant") {
      for (const affected of affectedHosts) {
        const member = options.hosts().find((item) => item.id === affected.hostId);
        if (member)
          options.assertHostWritable(member, "Grant access to a shared Infisical identity");
      }
      // Re-verify the consuming identity before expanding permissions. Revoking
      // known cloud access remains possible while the recipient is offline.
      const current =
        op.hostId === options.hostId
          ? await runtime.status(op.connection)
          : (await remote(target, { kind: "status", connection: op.connection })).status;
      if (!current.configured || current.identityId !== identityId)
        throw new Error("Host runtime identity changed; refusing to grant access.");
      checkTarget();
      await admin.grantProjectAccess(identityId, op.projectId, op.role);
    } else {
      checkTarget();
      await admin.revokeProjectAccess(identityId, op.projectId);
    }
    const input = {
      connection: op.connection,
      projectId: op.projectId,
      ...(op.kind === "grant"
        ? { kind: "references", references: op.references }
        : { kind: "revoke" }),
    };
    const recipients =
      op.kind === "revoke" ? affectedHosts : [{ hostId: op.hostId, name: target.name }];
    const warnings: string[] = [];
    let deliveredToAll = true;
    for (const recipient of recipients)
      try {
        if (recipient.hostId === options.hostId) {
          const response = await options.localEndpoint(options.hostId, {
            ...input,
            hostId: options.hostId,
            nonce: randomUUID(),
          } as FleetSecretRequest);
          const local = JSON.parse(response.payload) as { warning?: string };
          if (local.warning) warnings.push(local.warning);
          continue;
        }
        const delivered = await remote(host(recipient.hostId), input);
        if (delivered.status.identityId !== identityId) throw new Error("Host identity changed.");
        if (delivered.warning) warnings.push(`${recipient.name}: ${delivered.warning}`);
      } catch {
        deliveredToAll = false;
        warnings.push(
          `Cloud ${op.kind} succeeded; ${recipient.name} metadata/cache refresh is unconfirmed. Retry delivery after the host reconnects. Provider enforcement may be delayed; existing processes keep their environment.`,
        );
      }
    if (affectedHosts.length > 1)
      warnings.push(
        `Permissions changed for the shared identity on ${affectedHosts.map((item) => item.name).join(", ")} and any other clients using it. Existing processes retain their environment.`,
      );
    return result(deliveredToAll, warnings.length ? warnings.join(" ") : undefined);
  };
  const approve = async (origin: string, id: string, input: ApproveSecretAccessRequest) => {
    options.assertLocalWritable("Approve Infisical access change");
    const initial = review(id);
    if (!verifier || secretAccessPayloadDigest(input.payloadSalt, initial) !== input.payloadDigest)
      throw new Error("Secret access requires approval of the exact reviewed payload.");
    const approval = await verifier(origin, initial, input);
    if (
      approval.action !== "manage_secret_access" ||
      approval.targetHostId !== initial.operation.hostId ||
      approval.authorizationRequestId !== id
    )
      throw new Error("Human approval does not match secret access change.");
    const entry = proposals.get(id);
    const target = host(initial.operation.hostId);
    if (
      !entry ||
      secretAccessApprovalPayload(review(id)) !== secretAccessApprovalPayload(initial) ||
      entry.binding !== binding(target)
    )
      throw new Error("Secret access target changed during approval.");
    if (initial.operation.kind !== "revoke")
      options.assertHostWritable(target, "Manage Infisical host access");
    proposals.delete(id); // Consume before any asynchronous mutation; no replay.
    return withPrivateLock(
      runtime.directory,
      `${initial.operation.connection}-fleet-management`,
      () => execute(initial, entry.binding),
    );
  };
  return {
    catalog: () => secretCatalog(runtime, references),
    keys: (scope: SecretScope) => runtime.listReferences(scope),
    identities,
    references,
    projectAccess,
    status,
    propose,
    review,
    approve,
    setApprovalVerifier: (value: NonNullable<typeof verifier>) => {
      verifier = value;
    },
  };
}
