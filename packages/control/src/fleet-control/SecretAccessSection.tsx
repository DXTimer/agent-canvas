import { useEffect, useState } from "react";
import type {
  SecretAccessOperation,
  SecretAccessReview,
  SecretAccessSnapshot,
  SecretReference,
  SecretProjectAccessSnapshot,
  SecretMachineIdentity,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { secretAccessApi } from "../data/client-secret-access";
import { integrationApi } from "../data/client-integrations";
import { controlSettingsHandoffUrl } from "../browser-origin";
import { TouchIdBrowserHandoff } from "./TouchIdBrowserHandoff";

/** Lives inside the existing Infisical settings column: no second console.
 * Parent owns the frame; full-width rows and wrapping actions work at 360px+.
 */
export function SecretAccessSection({
  connection,
  canApprove,
  register,
}: {
  connection: string;
  canApprove: boolean;
  register?: () => void;
}) {
  const [snapshot, setSnapshot] = useState<SecretAccessSnapshot>();
  const [projectAccess, setProjectAccess] = useState<
    SecretProjectAccessSnapshot & { connection: string }
  >();
  const [hostId, setHostId] = useState("");
  const [identityChoice, setIdentityChoice] = useState("");
  const [identities, setIdentities] = useState<SecretMachineIdentity[]>([]);
  const [identitiesLoaded, setIdentitiesLoaded] = useState(false);
  const [projectId, setProjectId] = useState("");
  const [writes, setWrites] = useState(false);
  const [references, setReferences] = useState<SecretReference[]>([]);
  const [environment, setEnvironment] = useState("dev");
  const [path, setPath] = useState("/");
  const [key, setKey] = useState("");
  const [review, setReview] = useState<SecretAccessReview>();
  const [expiredReviewId, setExpiredReviewId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [warning, setWarning] = useState(false);
  const load = async () => setSnapshot(await secretAccessApi.status(connection));
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await work();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Secret access operation failed.");
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let active = true;
    setSnapshot(undefined);
    setProjectAccess(undefined);
    setReferences([]);
    setHostId("");
    setIdentityChoice("");
    setIdentities([]);
    setIdentitiesLoaded(false);
    setProjectId("");
    setWrites(false);
    setReview(undefined);
    setError("");
    void secretAccessApi
      .status(connection)
      .then((value) => {
        if (active) setSnapshot(value);
      })
      .catch((reason) => {
        if (active) setError(String(reason));
      });
    const requestId = new URL(window.location.href).searchParams.get("secretAccessRequestId");
    if (requestId)
      void secretAccessApi
        .review(requestId)
        .then((value) => {
          if (active && value.operation.connection === connection) setReview(value);
        })
        .catch((reason) => {
          if (active) setError(String(reason));
        });
    return () => {
      active = false;
    };
  }, [connection]);
  useEffect(() => {
    if (!review) return;
    const timer = window.setTimeout(
      () => setExpiredReviewId(review.id),
      Math.max(0, Date.parse(review.expiresAt) - Date.now()),
    );
    return () => window.clearTimeout(timer);
  }, [review]);
  const reviewExpired = Boolean(review && expiredReviewId === review.id);
  const selected = snapshot?.hosts.find((item) => item.hostId === hostId);
  const cancelReview = () => {
    setReview(undefined);
    const url = new URL(window.location.href);
    url.searchParams.delete("secretAccessRequestId");
    window.history.replaceState({}, "", url);
  };
  const showReview = (next: SecretAccessReview) => {
    setReview(next);
    setMessage("");
    const url = new URL(window.location.href);
    url.searchParams.set("secretAccessRequestId", next.id);
    window.history.replaceState({}, "", url);
  };
  const refreshReview = () =>
    run(async () => {
      if (review) showReview(await secretAccessApi.propose(review.operation));
    });
  const propose = (kind: SecretAccessOperation["kind"]) =>
    run(async () => {
      const operation: SecretAccessOperation =
        kind === "enroll"
          ? {
              kind,
              connection,
              hostId,
              ...(identityChoice !== "create" ? { reuseIdentityId: identityChoice } : {}),
            }
          : kind === "revoke"
            ? { kind, connection, hostId, projectId }
            : {
                kind,
                connection,
                hostId,
                projectId,
                role: writes ? "member" : "viewer",
                references,
              };
      showReview(await secretAccessApi.propose(operation));
    });
  const approve = () =>
    run(async () => {
      if (!review) return;
      // Recheck on click as browsers can suspend timers in background tabs.
      if (Date.parse(review.expiresAt) <= Date.now()) {
        setExpiredReviewId(review.id);
        return;
      }
      const result = await integrationApi.approveSecretAccess(review);
      setProjectAccess(undefined);
      setWarning(Boolean(result.warning));
      setMessage(
        result.warning ??
          (result.operation === "enroll"
            ? review.operation.kind === "enroll" && review.operation.reuseIdentityId
              ? "Host enrolled using the shared identity and its existing permissions."
              : "Host enrolled with a new identity and no project access."
            : "Project access updated. Provider enforcement may take time; running processes retain their environment."),
      );
      cancelReview();
      await load();
    });
  const disabled = busy || !snapshot?.operatorConfigured || !hostId;
  const handoff = new URL(controlSettingsHandoffUrl(window.location.href, "credentials"));
  if (review) handoff.searchParams.set("secretAccessRequestId", review.id);

  return (
    <VStack gap={3} data-testid="secret-access-section">
      <HStack hAlign="between" vAlign="center" wrap="wrap" gap={2}>
        <Heading level={4}>Fleet access</Heading>
        <Button
          label="Refresh host status"
          size="sm"
          isLoading={busy}
          onClick={() => void run(load)}
        />
      </HStack>
      <Text type="supporting">
        A new identity starts with no project access. Reusing an identity inherits all its existing
        permissions. Grants and revocations affect every machine using that identity; every grant
        covers the whole Infisical project, not only selected keys.
      </Text>
      {snapshot && !snapshot.operatorConfigured && (
        <Banner
          status="info"
          title="Use the setup host"
          description="This host has no administrative credential. Ordinary secret use is still available; manage fleet access on the separately configured setup host."
        />
      )}
      {snapshot && (
        <List header="Host readiness" density="compact" hasDividers>
          {snapshot.hosts.map((item) => (
            <ListItem
              key={item.hostId}
              label={item.name}
              startContent={
                <StatusDot
                  variant={item.error ? "warning" : item.identityId ? "success" : "neutral"}
                  label={
                    item.error ? "Unverified" : item.identityId ? "Enrolled" : "Setup required"
                  }
                />
              }
              description={
                <Text type="supporting">
                  {item.error ??
                    (item.status?.configured
                      ? `Enrolled · ${item.status.authentication} · proxy ${item.status.proxy}. Cached status is not a fresh cloud check.`
                      : "Setup required; pairing grants no secrets access.")}
                  {item.identityId &&
                    ` Identity: ${item.identityId}. Used by ${snapshot.hosts.filter((host) => host.identityId === item.identityId).length} known host(s).`}
                </Text>
              }
            />
          ))}
        </List>
      )}
      <Selector
        label="Host to manage"
        value={hostId}
        options={snapshot?.hosts.map((item) => ({ value: item.hostId, label: item.name })) ?? []}
        onChange={(value) => {
          setHostId(value);
          setIdentityChoice("");
          setReferences([]);
          setWrites(false);
          cancelReview();
        }}
        width="100%"
      />
      {hostId && !selected?.identityId && (
        <VStack gap={2}>
          <Button
            label={identitiesLoaded ? "Refresh reusable identities" : "Load reusable identities"}
            isDisabled={disabled}
            onClick={() =>
              void run(async () => {
                setIdentities(await secretAccessApi.identities(connection));
                setIdentitiesLoaded(true);
                setIdentityChoice("");
                cancelReview();
              })
            }
          />
          <Selector
            label="Machine identity"
            placeholder="Choose an existing identity or create a new one"
            description="Reuse saves an identity slot. Each host receives a separate client secret; permissions remain shared. Only No Access organization identities with Universal Auth are eligible."
            value={identityChoice}
            options={[
              ...identities.map((item) => ({
                value: item.identityId,
                label: `Reuse ${item.name} · ${item.identityId}`,
              })),
              { value: "create", label: "Create a new identity (uses an identity slot)" },
            ]}
            onChange={(value) => {
              setIdentityChoice(value);
              cancelReview();
            }}
            width="100%"
          />
          {identitiesLoaded && !identities.length && (
            <Text type="supporting">No eligible identities found in this organization.</Text>
          )}
        </VStack>
      )}
      <Button
        label="Review host enrollment"
        isDisabled={disabled || Boolean(selected?.identityId) || !identityChoice}
        onClick={() => void propose("enroll")}
      />
      <Selector
        label="Whole Infisical project"
        value={projectId}
        options={
          snapshot?.projects.map((project) => ({
            value: project.id,
            label: `${project.name} · ${project.purpose}`,
          })) ?? []
        }
        onChange={(value) => {
          setProjectId(value);
          setProjectAccess(undefined);
          setReferences([]);
          setKey("");
          setEnvironment(
            snapshot?.projects.find((project) => project.id === value)?.purpose === "production"
              ? "prod"
              : "dev",
          );
          cancelReview();
        }}
        width="100%"
      />
      {projectId && (
        <>
          <Button
            label="Check project permissions"
            isDisabled={busy || !snapshot?.operatorConfigured}
            onClick={() =>
              void run(async () =>
                setProjectAccess({
                  ...(await secretAccessApi.projectAccess(connection, projectId)),
                  connection,
                }),
              )
            }
          />
          {projectAccess?.projectId === projectId && projectAccess.connection === connection && (
            <>
              <Text type="supporting">
                Provider-reported permissions checked at {projectAccess.checkedAt}. Enforcement may
                take time; this does not verify secret values or cached freshness.
              </Text>
              <List header="Project permissions" density="compact" hasDividers>
                {projectAccess.hosts.map((item) => (
                  <ListItem
                    key={item.hostId}
                    label={
                      snapshot?.hosts.find((host) => host.hostId === item.hostId)?.name ??
                      item.hostId
                    }
                    description={
                      item.identityId
                        ? item.roles.length
                          ? item.roles.join(", ")
                          : "No project membership"
                        : "No runtime identity enrolled by this setup host"
                    }
                  />
                ))}
              </List>
            </>
          )}
          <Text type="supporting">
            Optionally include references for the receiving host's environment and MCP editors. This
            replaces its shared-reference list for this project, not its saved mappings. No values
            are transferred; the grant still covers the whole project.
          </Text>
          <TextInput
            label="Shared reference environment"
            value={environment}
            onChange={setEnvironment}
            width="100%"
          />
          <TextInput label="Shared reference folder" value={path} onChange={setPath} width="100%" />
          <TextInput label="Shared reference key" value={key} onChange={setKey} width="100%" />
          <Button
            label="Include reference"
            isDisabled={
              busy ||
              !key.trim() ||
              !environment.trim() ||
              !path.startsWith("/") ||
              references.length >= 500
            }
            onClick={() => {
              const ref = {
                connection,
                projectId,
                environment: environment.trim(),
                path,
                key: key.trim(),
              };
              setReferences((current) =>
                current.some((entry) => JSON.stringify(entry) === JSON.stringify(ref))
                  ? current
                  : [...current, ref],
              );
              setKey("");
              cancelReview();
            }}
          />
          {references.length > 0 && (
            <List header="References to share" density="compact" hasDividers>
              {references.map((ref, index) => (
                <ListItem
                  key={JSON.stringify(ref)}
                  label={ref.key}
                  description={
                    <Text type="supporting" wordBreak="break-all">
                      {ref.environment}
                      {ref.path}
                    </Text>
                  }
                  endContent={
                    <Button
                      label={`Remove shared reference ${ref.key}`}
                      size="sm"
                      variant="ghost"
                      isDisabled={busy}
                      onClick={() => {
                        setReferences((current) =>
                          current.filter((_, position) => position !== index),
                        );
                        cancelReview();
                      }}
                    />
                  }
                />
              ))}
            </List>
          )}
        </>
      )}
      <CheckboxInput
        label="Allow writes (Member)"
        description="Only enable for credential editing, creation, or OAuth refresh. Viewer is the default."
        value={writes}
        onChange={(value) => {
          setWrites(value);
          cancelReview();
        }}
      />
      <HStack gap={2} wrap="wrap">
        <Button
          label="Review project access"
          isDisabled={disabled || !selected?.identityId || !projectId}
          onClick={() => void propose("grant")}
        />
        <Button
          label="Review revocation"
          isDisabled={disabled || !selected?.identityId || !projectId}
          onClick={() => void propose("revoke")}
        />
      </HStack>
      {review && (
        <VStack gap={2}>
          <Banner
            status="warning"
            title={`Confirm ${review.operation.kind} · ${review.hostName}`}
            description={
              review.operation.kind === "enroll"
                ? review.operation.reuseIdentityId
                  ? `Reuse ${review.inheritedAccess?.name ?? review.operation.reuseIdentityId}. This host inherits that identity's existing permissions, including production access if listed below. A separate host client secret will be transferred over the verified secure channel; no new identity is created.`
                  : "Create a new runtime identity (uses an identity slot) and transfer its bootstrap over the verified secure channel. No project permissions are granted."
                : `${review.operation.kind === "grant" ? review.operation.role : "Revoke"} · whole project ${review.operation.projectId}. This does not change checkout environment mappings or integration execution ownership.`
            }
          />
          {review.inheritedAccess && (
            <List
              header="Existing identity permissions inherited by this host"
              density="compact"
              hasDividers
            >
              {review.inheritedAccess.projects.map((project) => (
                <ListItem
                  key={project.projectId}
                  label={project.name}
                  description={`${project.projectId} · ${project.roles.join(", ")}`}
                />
              ))}
              {!review.inheritedAccess.projects.length && (
                <ListItem label="No project memberships" />
              )}
            </List>
          )}
          {Boolean(review.identityId) && (
            <Text type="supporting">
              Identity: {review.identityId}. Known hosts:{" "}
              {review.affectedHosts?.map((host) => host.name).join(", ") || "none yet"}. Permission
              changes and project revocation affect every client using this identity, including
              clients outside this fleet. They cannot isolate one host.
            </Text>
          )}
          {review.operation.kind === "grant" && (
            <List header="Reviewed shared references" density="compact" hasDividers>
              {review.operation.references.map((ref, index) => (
                <ListItem
                  key={index}
                  label={ref.key}
                  description={
                    <Text type="supporting" wordBreak="break-all">
                      {ref.connection} · {ref.projectId} · {ref.environment}
                      {ref.path}
                    </Text>
                  }
                />
              ))}
              {!review.operation.references.length && (
                <ListItem
                  label="No reference metadata selected"
                  description="Existing shared-reference metadata for this project will be cleared; saved mappings are unchanged."
                />
              )}
            </List>
          )}
          {reviewExpired && (
            <Banner
              status="warning"
              title="Access review expired"
              description="Reviews expire after five minutes. Refresh this review, check its details, then approve with Touch ID."
            />
          )}
          {error && (
            <Banner status="error" title="Fleet access needs attention" description={error} />
          )}
          {(reviewExpired || error) && (
            <Button
              label="Refresh access review"
              isDisabled={busy}
              isLoading={busy}
              onClick={() => void refreshReview()}
            />
          )}
          <Button
            label="Approve fleet access with Touch ID"
            variant="primary"
            isDisabled={busy || !canApprove || reviewExpired}
            isLoading={busy}
            onClick={() => void approve()}
          />
          {!canApprove && register && (
            <Button label="Enable Touch ID for fleet access" onClick={register} />
          )}
          <Button label="Cancel review" variant="ghost" isDisabled={busy} onClick={cancelReview} />
          <TouchIdBrowserHandoff
            handoffUrl={handoff.toString()}
            ariaLabel="Secret access approval handoff URL"
          />
        </VStack>
      )}
      {message && <Banner status={warning ? "warning" : "success"} title={message} />}
      {error && !review && (
        <Banner status="error" title="Fleet access needs attention" description={error} />
      )}
    </VStack>
  );
}
