import { useEffect, useMemo, useState } from "react";
import type {
  HumanControlStatusResponse,
  HostRecord,
  IntegrationAuthorizationRequestResponse,
  IntegrationConfigPropertySchema,
  IntegrationBindingReuseReview,
  IntegrationDefinitionRecord,
  IntegrationSetupPlanRecord,
  ManagedCliInstallationReview,
  IntegrationCredentialInput,
  IntegrationCredentialRequirements,
} from "@agent-canvas/shared";
import {
  browserPlatformAuthenticatorAvailable,
  controlAuthorizationHandoffUrl,
  controlAuthorizationRequestId,
} from "../browser-origin";
import { integrationApi } from "../data/client-integrations";
import { Banner } from "@astryxdesign/core/Banner";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Grid } from "@astryxdesign/core/Grid";
import { List, ListItem } from "@astryxdesign/core/List";
import { NumberInput } from "@astryxdesign/core/NumberInput";
import { RadioList, RadioListItem } from "@astryxdesign/core/RadioList";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { Token } from "@astryxdesign/core/Token";
import { fulfilledAuthorizationTarget } from "./integration-authorization-model";
import { TouchIdBrowserHandoff } from "./TouchIdBrowserHandoff";
import { credentialInputComplete, IntegrationCredentialField } from "./IntegrationCredentialField";

export function IntegrationSetupPanel({
  hosts,
  onPlan,
  onVerified,
  onError,
}: {
  hosts: HostRecord[];
  onPlan: (plan: IntegrationSetupPlanRecord) => void;
  onVerified: (instanceId: string) => void;
  onError: (message: string) => void;
}) {
  const [definitions, setDefinitions] = useState<IntegrationDefinitionRecord[]>([]);
  const [localHostId, setLocalHostId] = useState("");
  const [planHostId, setPlanHostId] = useState("");
  const [targetHostId, setTargetHostId] = useState("");
  const [definitionId, setDefinitionId] = useState("");
  const [restoredPlan, setRestoredPlan] = useState<IntegrationSetupPlanRecord>();
  const [label, setLabel] = useState("");
  const [objective, setObjective] = useState("");
  const [routeId, setRouteId] = useState("");
  const [capabilities, setCapabilities] = useState<string[]>([]);
  const [runtimeAdapters, setRuntimeAdapters] = useState<Array<"claude" | "codex">>([]);
  const [config, setConfig] = useState<Record<string, unknown>>({});
  const [advanced, setAdvanced] = useState(false);
  const [json, setJson] = useState("{}");
  const [busy, setBusy] = useState(false);
  const [authorization, setAuthorization] =
    useState<IntegrationAuthorizationRequestResponse | null>(null);
  const [humanControl, setHumanControl] = useState<HumanControlStatusResponse | null>(null);
  const [secretValues, setSecretValues] = useState<IntegrationCredentialRequirements>({});
  const credentialBackendProfileId = humanControl?.credentialBroker?.defaultProfileId ?? "default";
  const [authorizationMessage, setAuthorizationMessage] = useState("");
  const [authorizationError, setAuthorizationError] = useState("");
  const [configuredInstanceId, setConfiguredInstanceId] = useState("");
  const [installationReview, setInstallationReview] = useState<ManagedCliInstallationReview | null>(
    null,
  );
  const [bindingReuse, setBindingReuse] = useState<IntegrationBindingReuseReview | null>(null);
  const [selectedReuseBindingIds, setSelectedReuseBindingIds] = useState<string[]>([]);
  const [browserHumanControlAvailable, setBrowserHumanControlAvailable] = useState(false);
  const requestedAuthorizationId = controlAuthorizationRequestId(window.location.href);
  const humanControlHandoffUrl = authorization
    ? controlAuthorizationHandoffUrl(window.location.href, authorization.request.id)
    : window.location.href;

  useEffect(() => {
    let active = true;
    void browserPlatformAuthenticatorAvailable(window.PublicKeyCredential).then((available) => {
      if (active) setBrowserHumanControlAvailable(available);
    });
    return () => {
      active = false;
    };
  }, []);

  const definition = definitions.find((item) => item.id === definitionId);
  const route = definition?.routes.find((item) => item.id === routeId);
  const orderedFields = useMemo(
    () =>
      definition
        ? Object.entries(definition.configSchema.properties).sort(
            ([left], [right]) =>
              (definition.uiHints[left]?.order ?? 1_000) -
              (definition.uiHints[right]?.order ?? 1_000),
          )
        : [],
    [definition],
  );

  useEffect(() => {
    void (async () => {
      try {
        if (requestedAuthorizationId === null) {
          throw new Error("The integration authorization handoff is malformed.");
        }
        const catalog = await integrationApi.catalog();
        setLocalHostId(catalog.hostId);
        setTargetHostId(catalog.hostId);
        setDefinitions(catalog.definitions);
        if (catalog.definitions[0]) setDefinitionId(catalog.definitions[0].id);
        const selectedRequest = requestedAuthorizationId
          ? await integrationApi.authorizationRequest(requestedAuthorizationId, catalog.hostId)
          : (await integrationApi.authorizationRequests(catalog.hostId)).find(
              (request) => request.state === "awaiting_user",
            );
        const actionable =
          selectedRequest?.state === "awaiting_user" || selectedRequest?.state === "fulfilled"
            ? selectedRequest
            : undefined;
        if (requestedAuthorizationId && !actionable) {
          throw new Error("The requested integration authorization is no longer awaiting a human.");
        }
        if (actionable) {
          const selectedPlan = catalog.setupPlans.find(
            (plan) => plan.id === actionable.setupPlanId,
          );
          if (selectedPlan) {
            setRestoredPlan(selectedPlan);
            setDefinitionId(selectedPlan.definitionId);
            setTargetHostId(selectedPlan.hostId);
            setLabel(selectedPlan.instanceLabel);
            setObjective(selectedPlan.objective);
          }
          const requirements = await integrationApi.authorizationRequirements(
            actionable.setupPlanId,
            catalog.hostId,
          );
          setAuthorization({ request: actionable, requirements });
          setPlanHostId(catalog.hostId);
          setHumanControl(await integrationApi.humanControlStatus());
          if (actionable.state === "fulfilled") {
            const target = fulfilledAuthorizationTarget(
              actionable,
              await integrationApi.authorizationBindings(catalog.hostId),
            );
            setConfiguredInstanceId(target.instanceId);
            setAuthorizationMessage(
              target.active
                ? "Provider access is verified. You can verify it again or use the published connection."
                : "Credential stored on this host. Verify read-only provider access to publish the connection.",
            );
          } else {
            setAuthorizationMessage("Authorization is waiting on this host.");
          }
        } else {
          const reusablePlan = catalog.setupPlans.find(
            (plan) =>
              plan.hostId === catalog.hostId &&
              catalog.definitions.some(
                (definition) =>
                  definition.id === plan.definitionId &&
                  definition.version === plan.definitionVersion,
              ) &&
              plan.blockers.includes("human_authorization_required") &&
              !plan.blockers.includes("software_missing") &&
              !plan.blockers.includes("route_not_implemented"),
          );
          if (reusablePlan) {
            const reuse = await integrationApi.bindingReuseReview(reusablePlan.id);
            if (reuse.candidates.length) {
              setBindingReuse(reuse);
              setSelectedReuseBindingIds(
                reuse.candidates.length === 1 ? reuse.candidates[0].bindingIds : [],
              );
              setPlanHostId(catalog.hostId);
              setHumanControl(await integrationApi.humanControlStatus());
              setAuthorizationMessage(
                "A compatible credential reuse decision is waiting on this host.",
              );
            }
          }
        }
        const pendingInstallation = (await integrationApi.managedCliInstallations()).find(
          (request) => request.state === "awaiting_user",
        );
        if (pendingInstallation) {
          setInstallationReview(
            await integrationApi.managedCliInstallationReview(pendingInstallation.id),
          );
          setHumanControl(await integrationApi.humanControlStatus());
          setAuthorizationMessage("Software installation is waiting for a human decision.");
        }
      } catch (reason) {
        onError(errorText(reason));
      }
    })();
  }, [onError, requestedAuthorizationId]);

  const selectTargetHost = async (hostId: string) => {
    setBusy(true);
    setAuthorization(null);
    setInstallationReview(null);
    setBindingReuse(null);
    setSelectedReuseBindingIds([]);
    setHumanControl(null);
    setAuthorizationMessage("");
    try {
      const catalog = await integrationApi.catalog(hostId);
      setTargetHostId(catalog.hostId);
      setDefinitions(catalog.definitions);
      setDefinitionId(catalog.definitions[0]?.id ?? "");
    } catch (reason) {
      onError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!definition) return;
    if (restoredPlan?.definitionId === definition.id) {
      setConfig(restoredPlan.config);
      setJson(JSON.stringify(restoredPlan.config, null, 2));
      setRouteId(restoredPlan.routeId);
      setCapabilities(restoredPlan.capabilityProfileIds);
      setRuntimeAdapters(restoredPlan.runtimeAdapters);
      return;
    }
    const defaults = Object.fromEntries(
      Object.entries(definition.configSchema.properties)
        .filter(([, property]) => property.default !== undefined)
        .map(([key, property]) => [key, property.default]),
    );
    const firstRoute =
      definition.routes.find((candidate) => candidate.implementationStatus === "available") ??
      definition.routes[0];
    setConfig(defaults);
    setJson(JSON.stringify(defaults, null, 2));
    setRouteId(firstRoute?.id ?? "");
    setCapabilities(firstRoute?.capabilityProfileIds.slice(0, 1) ?? []);
    setRuntimeAdapters(firstRoute?.kind === "mcp" ? [...firstRoute.runtimeAdapters] : []);
  }, [definition, restoredPlan]);

  useEffect(() => {
    if (!definition || !route) return;
    setCapabilities((current) => {
      const supported = current.filter((id) => route.capabilityProfileIds.includes(id));
      return supported.length ? supported : route.capabilityProfileIds.slice(0, 1);
    });
  }, [definition, route]);

  useEffect(() => {
    setRuntimeAdapters(route?.kind === "mcp" ? [...route.runtimeAdapters] : []);
  }, [route]);

  const propose = async () => {
    if (!definition || !route) return;
    setBusy(true);
    setAuthorizationError("");
    try {
      const proposedConfig = advanced ? (JSON.parse(json) as Record<string, unknown>) : config;
      const plan = await integrationApi.proposeSetup({
        objective,
        definitionId: definition.id,
        instanceLabel: label,
        hostId: targetHostId,
        routeId: route.id,
        capabilityProfileIds: capabilities,
        runtimeAdapters: route.kind === "mcp" ? runtimeAdapters : undefined,
        config: proposedConfig,
        requestSurface: "control_form",
      });
      onPlan(plan);
      setAuthorization(null);
      setInstallationReview(null);
      setBindingReuse(null);
      setSelectedReuseBindingIds([]);
      setHumanControl(null);
      setSecretValues({});
      setAuthorizationMessage("");
      setConfiguredInstanceId("");
      setPlanHostId(plan.hostId);
      if (plan.blockers.includes("software_missing") && plan.managedCliInstallation) {
        if (plan.hostId !== localHostId) {
          setAuthorizationMessage(
            `Installation is waiting on ${plan.hostId}. Open Agent Canvas on that host; software approval is not relayed through this daemon.`,
          );
          return;
        }
        const installation = await integrationApi.requestManagedCliInstallation(plan.id);
        setInstallationReview(await integrationApi.managedCliInstallationReview(installation.id));
        setHumanControl(await integrationApi.humanControlStatus());
        setAuthorizationMessage("Review and approve or deny the exact installation plan.");
        return;
      }
      if (plan.blockers.includes("human_authorization_required")) {
        if (plan.hostId === localHostId) {
          const reuse = await integrationApi.bindingReuseReview(plan.id);
          if (reuse.candidates.length) {
            setBindingReuse(reuse);
            setSelectedReuseBindingIds(
              reuse.candidates.length === 1 ? reuse.candidates[0].bindingIds : [],
            );
            setHumanControl(await integrationApi.humanControlStatus());
            setAuthorizationMessage(
              "A compatible credential is already stored on this host. Reuse requires a fresh Touch ID approval and does not copy the secret.",
            );
            return;
          }
        }
        const pending = await integrationApi.requestAuthorization(plan.id, plan.hostId);
        setAuthorization(pending);
        if (plan.hostId === localHostId) {
          setHumanControl(await integrationApi.humanControlStatus());
        } else {
          setAuthorizationMessage(
            `Authorization is waiting on ${plan.hostId}. Open Agent Canvas on that host; credentials are not relayed through this daemon.`,
          );
        }
      }
    } catch (reason) {
      onError(errorText(reason));
    } finally {
      setBusy(false);
    }
  };

  const registerHumanControl = async () => {
    setBusy(true);
    setAuthorizationError("");
    try {
      await integrationApi.registerHumanControl("This Mac");
      setHumanControl(await integrationApi.humanControlStatus());
      setAuthorizationMessage("Human control enabled for this browser origin.");
    } catch (reason) {
      const message = `Touch ID registration failed: ${errorText(reason)}`;
      setAuthorizationError(message);
      onError(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <VStack gap={4}>
      <VStack gap={0.5}>
        <Heading level={3}>Agentic integration setup</Heading>
        <Text type="supporting" color="secondary">
          Choose the provider, host, capabilities, and route. Credentials are approved separately.
        </Text>
      </VStack>
      <Selector
        label="Credential host"
        data-testid="integration-host"
        value={targetHostId}
        options={[
          ...hosts
            .filter(
              (host, index, values) =>
                values.findIndex((candidate) => candidate.id === host.id) === index,
            )
            .map((host) => ({
              value: host.id,
              label: `${host.name} · ${host.id}${host.id === localHostId ? " (this host)" : ""}`,
            })),
          ...(localHostId && !hosts.some((host) => host.id === localHostId)
            ? [{ value: localHostId, label: `${localHostId} (this host)` }]
            : []),
        ]}
        isDisabled={busy}
        onChange={(value) => void selectTargetHost(value)}
        width="100%"
      />
      <Selector
        label="Integration"
        data-testid="integration-definition"
        value={definitionId}
        options={definitions.map((item) => ({ value: item.id, label: item.label }))}
        onChange={setDefinitionId}
        width="100%"
      />
      {definition && (
        <VStack gap={3}>
          <Text type="supporting" color="secondary">
            {definition.description}
          </Text>
          <TextInput
            label="Instance label"
            value={label}
            placeholder="Instance label"
            onChange={setLabel}
            width="100%"
          />
          <TextInput
            label="Objective"
            value={objective}
            placeholder="What should the agent use it for?"
            onChange={setObjective}
            width="100%"
          />
          <Selector
            label="Setup route"
            data-testid="integration-route"
            value={routeId}
            options={definition.routes.map((item) => ({
              value: item.id,
              label: `${item.label} · ${item.kind}${item.implementationStatus === "planned" ? " · planned" : ""}`,
            }))}
            onChange={setRouteId}
            width="100%"
          />
          <Grid columns={{ minWidth: 220, max: 2, repeat: "fit" }} gap={2}>
            {definition.capabilityProfiles
              .filter((profile) => route?.capabilityProfileIds.includes(profile.id))
              .map((profile) => (
                <CheckboxInput
                  key={profile.id}
                  label={profile.label}
                  description={profile.description}
                  value={capabilities.includes(profile.id)}
                  onChange={(checked) =>
                    setCapabilities((current) =>
                      checked
                        ? [...new Set([...current, profile.id])]
                        : current.filter((id) => id !== profile.id),
                    )
                  }
                />
              ))}
          </Grid>
          {route?.kind === "mcp" && (
            <HStack gap={3} wrap="wrap">
              {route.runtimeAdapters.map((adapter) => (
                <CheckboxInput
                  key={adapter}
                  label={`${adapter === "claude" ? "Claude" : "Codex"} adapter`}
                  value={runtimeAdapters.includes(adapter)}
                  onChange={(checked) =>
                    setRuntimeAdapters((current) =>
                      checked
                        ? [...new Set([...current, adapter])]
                        : current.filter((item) => item !== adapter),
                    )
                  }
                />
              ))}
            </HStack>
          )}
          {!advanced &&
            orderedFields.map(([key, property]) => (
              <ConfigField
                key={key}
                name={key}
                property={property}
                value={config[key]}
                control={definition.uiHints[key]?.control}
                onChange={(value) => {
                  const next = { ...config };
                  if (value === "") delete next[key];
                  else next[key] = value;
                  setConfig(next);
                  setJson(JSON.stringify(next, null, 2));
                }}
              />
            ))}
          {advanced && (
            <TextArea
              label="Advanced configuration JSON"
              data-testid="integration-config-json"
              value={json}
              onChange={setJson}
              rows={7}
              width="100%"
            />
          )}
          <HStack gap={2} vAlign="center">
            <Button
              data-testid="integration-propose"
              label="Propose setup"
              variant="primary"
              isLoading={busy}
              isDisabled={
                busy ||
                !label.trim() ||
                !objective.trim() ||
                capabilities.length === 0 ||
                (route?.kind === "mcp" && runtimeAdapters.length === 0)
              }
              onClick={() => void propose()}
            />
            <Button
              label={advanced ? "Use form" : "Advanced JSON"}
              variant="ghost"
              onClick={() => setAdvanced((value) => !value)}
            />
          </HStack>
          <Banner
            status="info"
            title="Credentials are requested separately"
            description="Secrets do not belong in this setup form and are only entered after plan review."
          />
          {authorizationError && (
            <StatusNotice
              source="Integration setup"
              status="error"
              title="Authorization failed"
              description={authorizationError}
            />
          )}
          {authorization && !humanControl && authorizationMessage && (
            <Banner status="warning" title={authorizationMessage} />
          )}
          {authorization && humanControl && (
            <AuthorizationPanel
              authorization={authorization}
              status={humanControl}
              browserSupported={browserHumanControlAvailable}
              handoffUrl={humanControlHandoffUrl}
              values={secretValues}
              busy={busy}
              message={authorizationMessage}
              configuredInstanceId={configuredInstanceId}
              credentialBackendProfileId={credentialBackendProfileId}
              onValue={(requirementId, fieldId, value) =>
                setSecretValues((current) => ({
                  ...current,
                  [requirementId]: { ...current[requirementId], [fieldId]: value },
                }))
              }
              onRegister={registerHumanControl}
              onFulfill={async () => {
                setBusy(true);
                setAuthorizationMessage("");
                setAuthorizationError("");
                const submitted = secretValues;
                try {
                  const result = await integrationApi.fulfillAuthorization(
                    authorization.request.id,
                    submitted,
                    credentialBackendProfileId,
                  );
                  setAuthorization({ ...authorization, request: result.request });
                  setConfiguredInstanceId(result.instance.id);
                  setAuthorizationMessage(
                    "Credential stored on this host. Provider verification is still pending.",
                  );
                } catch (reason) {
                  const message = `Credential authorization failed: ${errorText(reason)}`;
                  setAuthorizationError(message);
                  onError(message);
                } finally {
                  setSecretValues({});
                  setBusy(false);
                }
              }}
              onApproveAmbient={async () => {
                setBusy(true);
                setAuthorizationMessage("");
                try {
                  const result = await integrationApi.approveAmbientAuthorization(
                    authorization.request.id,
                  );
                  setAuthorization({ ...authorization, request: result.request });
                  setConfiguredInstanceId(result.instance.id);
                  setAuthorizationMessage(
                    "Approved root recorded on this host. Filesystem verification is still pending.",
                  );
                } catch (reason) {
                  onError(errorText(reason));
                } finally {
                  setBusy(false);
                }
              }}
              onOAuth={async () => {
                if (isDesktop()) {
                  try {
                    await platform.openApproval(humanControlHandoffUrl);
                  } catch (reason) {
                    onError(errorText(reason));
                  }
                  return;
                }
                const popup = window.open(
                  "about:blank",
                  "agent-canvas-oauth",
                  "popup,width=720,height=760",
                );
                if (!popup) {
                  onError("Allow popups for Agent Canvas to complete provider authorization.");
                  return;
                }
                setBusy(true);
                setAuthorizationMessage("");
                try {
                  const begun = await integrationApi.beginOAuth(authorization.request.id);
                  popup.location.href = begun.authorizationUrl;
                  setAuthorizationMessage("Complete provider consent in the authorization window.");
                  await waitForPopupClose(popup);
                  const request = await integrationApi.authorizationRequest(
                    authorization.request.id,
                    planHostId,
                  );
                  setAuthorization({ ...authorization, request });
                  if (request.state === "fulfilled") {
                    const requirementIds = new Set(
                      authorization.requirements.map((item) => item.id),
                    );
                    const binding = (await integrationApi.authorizationBindings(planHostId)).find(
                      (item) => requirementIds.has(item.requirementId),
                    );
                    if (binding) setConfiguredInstanceId(binding.integrationInstanceId);
                    setAuthorizationMessage(
                      "OAuth tokens are stored on this host. Verify provider access.",
                    );
                  }
                } catch (reason) {
                  popup.close();
                  onError(errorText(reason));
                } finally {
                  setBusy(false);
                }
              }}
              onVerify={async () => {
                if (!configuredInstanceId) return;
                setBusy(true);
                try {
                  const verified = await integrationApi.verifyInstance(
                    configuredInstanceId,
                    planHostId,
                  );
                  setAuthorizationMessage(verified.detail);
                  onVerified(verified.instanceId);
                } catch (reason) {
                  onError(errorText(reason));
                } finally {
                  setBusy(false);
                }
              }}
            />
          )}
          {bindingReuse && humanControl && (
            <BindingReusePanel
              review={bindingReuse}
              status={humanControl}
              browserSupported={browserHumanControlAvailable}
              handoffUrl={humanControlHandoffUrl}
              selectedBindingIds={selectedReuseBindingIds}
              busy={busy}
              message={authorizationMessage}
              configuredInstanceId={configuredInstanceId}
              onSelect={setSelectedReuseBindingIds}
              onRegister={registerHumanControl}
              onApprove={async () => {
                setBusy(true);
                setAuthorizationMessage("");
                try {
                  const result = await integrationApi.approveBindingReuse(
                    bindingReuse.setupPlanId,
                    selectedReuseBindingIds,
                  );
                  setBindingReuse(result.review);
                  setConfiguredInstanceId(result.instance.id);
                  setAuthorizationMessage(
                    "Existing credential authorized for this exact plan. The stored secret was not copied.",
                  );
                } catch (reason) {
                  onError(errorText(reason));
                } finally {
                  setBusy(false);
                }
              }}
              onUseDifferentCredential={async () => {
                setBusy(true);
                try {
                  const pending = await integrationApi.requestAuthorization(
                    bindingReuse.setupPlanId,
                    bindingReuse.targetHostId,
                  );
                  setBindingReuse(null);
                  setSelectedReuseBindingIds([]);
                  setAuthorization(pending);
                  setAuthorizationMessage("Enter a different credential for this setup plan.");
                } catch (reason) {
                  onError(errorText(reason));
                } finally {
                  setBusy(false);
                }
              }}
              onVerify={async () => {
                if (!configuredInstanceId) return;
                setBusy(true);
                try {
                  const verified = await integrationApi.verifyInstance(
                    configuredInstanceId,
                    bindingReuse.targetHostId,
                  );
                  setAuthorizationMessage(verified.detail);
                  onVerified(verified.instanceId);
                } catch (reason) {
                  onError(errorText(reason));
                } finally {
                  setBusy(false);
                }
              }}
            />
          )}
          {installationReview && humanControl && (
            <InstallationAuthorizationPanel
              review={installationReview}
              status={humanControl}
              browserSupported={browserHumanControlAvailable}
              handoffUrl={humanControlHandoffUrl}
              busy={busy}
              message={authorizationMessage}
              onRegister={registerHumanControl}
              onInstall={async () => {
                setBusy(true);
                setAuthorizationMessage("");
                try {
                  const installed = await integrationApi.installManagedCli(installationReview);
                  setInstallationReview({
                    ...installationReview,
                    request: installed,
                  });
                  setAuthorizationMessage(
                    "CLI installed and verified. Re-propose the integration so authorization binds to the installed executable inventory.",
                  );
                } catch (reason) {
                  onError(errorText(reason));
                } finally {
                  setBusy(false);
                }
              }}
              onDeny={async () => {
                setBusy(true);
                try {
                  const denied = await integrationApi.denyManagedCliInstallation(
                    installationReview.request.id,
                  );
                  setInstallationReview({ ...installationReview, request: denied });
                  setAuthorizationMessage("Software installation denied; no command was run.");
                } catch (reason) {
                  onError(errorText(reason));
                } finally {
                  setBusy(false);
                }
              }}
            />
          )}
        </VStack>
      )}
    </VStack>
  );
}

export function renderIntegrationApprovalPanelsForTest() {
  const noop = async () => undefined;
  const status: HumanControlStatusResponse = {
    configured: true,
    credentials: [],
    supported: true,
    credentialBroker: {
      backend: "macos_keychain",
      available: true,
      hostBound: true,
      portable: false,
      defaultProfileId: "device-default",
      profiles: [
        {
          id: "device-default",
          kind: "macos_keychain",
          location: "device",
          hostBinding: "required",
          onlineRequired: false,
          bootstrap: "device_store",
          capabilities: ["put", "read", "delete"],
          available: true,
        },
      ],
    },
  };
  return (
    <VStack gap={6}>
      <BindingReusePanel
        review={{
          setupPlanId: "plan-reuse",
          provider: "Notion",
          integrationLabel: "Product workspace",
          targetHostId: "host-local",
          routeId: "notion-api",
          runtimeAdapters: ["codex"],
          capabilityProfileIds: ["read-pages"],
          authorizationProfileIds: ["notion-token"],
          candidates: [
            {
              integrationInstanceId: "instance-existing",
              bindingIds: ["binding-existing"],
              authorizationProfileIds: ["notion-token"],
              subject: { workspace: "Product" },
              sourceSetupPlanIds: ["plan-existing"],
            },
          ],
        }}
        status={status}
        browserSupported
        handoffUrl="http://localhost/sources"
        selectedBindingIds={["binding-existing"]}
        busy={false}
        message=""
        configuredInstanceId=""
        onSelect={() => undefined}
        onRegister={noop}
        onApprove={noop}
        onUseDifferentCredential={noop}
        onVerify={noop}
      />
      <InstallationAuthorizationPanel
        review={{
          request: {
            id: "install-request",
            setupPlanId: "plan-install",
            hostId: "host-local",
            planDigest: "sha256:plan",
            state: "awaiting_user",
            requestedAt: "2026-08-13T00:00:00.000Z",
            updatedAt: "2026-08-13T00:00:00.000Z",
          },
          integrationLabel: "Linear CLI",
          provider: "Linear",
          plan: {
            command: "brew",
            manager: "homebrew",
            packageName: "linear-cli",
            requestedVersion: "1.0.0",
            installerInventory: {
              command: "brew",
              executablePath: "/opt/homebrew/bin/brew",
              sha256: "sha256:installer",
              version: "4.0.0",
            },
            installArgs: ["install", "linear-cli"],
            rollbackArgs: ["uninstall", "linear-cli"],
            executableCandidates: ["/opt/homebrew/bin/linear"],
            expectedVersionPattern: "^1\\.",
            planDigest: "sha256:plan",
          },
        }}
        status={status}
        browserSupported
        handoffUrl="http://localhost/sources"
        busy={false}
        message=""
        onRegister={noop}
        onInstall={noop}
        onDeny={noop}
      />
      <AuthorizationPanel
        authorization={{
          request: {
            id: "authorization-request",
            setupPlanId: "plan-auth",
            requirementIds: ["requirement-token"],
            requestSurface: "control_form",
            state: "awaiting_user",
            expiresAt: "2026-08-14T00:00:00.000Z",
            createdAt: "2026-08-13T00:00:00.000Z",
            updatedAt: "2026-08-13T00:00:00.000Z",
          },
          requirements: [
            {
              id: "requirement-token",
              setupPlanId: "plan-auth",
              authorizationProfileId: "notion-token",
              method: "static_secret",
              risk: "task_scoped",
              fields: [{ id: "token", label: "Integration token", secret: true }],
              scopes: ["pages:read"],
              hostId: "host-local",
              createdAt: "2026-08-13T00:00:00.000Z",
            },
          ],
        }}
        status={status}
        browserSupported
        handoffUrl="http://localhost/sources"
        values={{ "requirement-token": { token: "secret" } }}
        busy={false}
        message=""
        configuredInstanceId=""
        credentialBackendProfileId="default"
        onValue={() => undefined}
        onRegister={noop}
        onFulfill={noop}
        onApproveAmbient={noop}
        onOAuth={noop}
        onVerify={noop}
      />
    </VStack>
  );
}

function BindingReusePanel({
  review,
  status,
  browserSupported,
  handoffUrl,
  selectedBindingIds,
  busy,
  message,
  configuredInstanceId,
  onSelect,
  onRegister,
  onApprove,
  onUseDifferentCredential,
  onVerify,
}: {
  review: IntegrationBindingReuseReview;
  status: HumanControlStatusResponse;
  browserSupported: boolean;
  handoffUrl: string;
  selectedBindingIds: string[];
  busy: boolean;
  message: string;
  configuredInstanceId: string;
  onSelect: (bindingIds: string[]) => void;
  onRegister: () => Promise<void>;
  onApprove: () => Promise<void>;
  onUseDifferentCredential: () => Promise<void>;
  onVerify: () => Promise<void>;
}) {
  const selectedCandidateValue = [...selectedBindingIds].sort().join(":");
  return (
    <VStack data-testid="integration-binding-reuse" gap={3}>
      <VStack gap={0.5}>
        <HStack gap={1.5} wrap="wrap" vAlign="center">
          <Heading level={3}>Reuse a host credential</Heading>
          <Token label="Touch ID required" color="yellow" size="sm" />
        </HStack>
        <Text type="supporting" color="secondary">
          {review.provider} · {review.integrationLabel} · {review.runtimeAdapters.join(" + ")}. This
          grants the selected plan access to an existing binding without revealing or duplicating
          the credential.
        </Text>
      </VStack>
      <RadioList
        label="Available credential bindings"
        value={selectedCandidateValue}
        isDisabled={busy || Boolean(configuredInstanceId)}
        onChange={(value) => {
          const candidate = review.candidates.find(
            (item) => [...item.bindingIds].sort().join(":") === value,
          );
          if (candidate) onSelect(candidate.bindingIds);
        }}
        width="100%"
      >
        {review.candidates.map((candidate) => {
          const value = [...candidate.bindingIds].sort().join(":");
          return (
            <RadioListItem
              key={value}
              value={value}
              label={candidate.authorizationProfileIds.join(", ")}
              description={`Approved by plan ${candidate.sourceSetupPlanIds.join(", ")}`}
            />
          );
        })}
      </RadioList>
      {!configuredInstanceId && (
        <TouchIdBrowserHandoff handoffUrl={handoffUrl} ariaLabel="Binding reuse handoff URL" />
      )}
      {!status.configured && browserSupported && (
        <Button
          label="Enable with Touch ID"
          variant="secondary"
          isDisabled={busy || !status.supported}
          onClick={() => void onRegister()}
        />
      )}
      {!configuredInstanceId && (
        <HStack gap={2} wrap="wrap">
          {status.configured && (
            <Button
              data-testid="integration-binding-reuse-approve"
              label="Approve with Touch ID and reuse"
              variant="primary"
              isLoading={busy}
              isDisabled={busy || !browserSupported || selectedBindingIds.length === 0}
              onClick={() => void onApprove()}
            />
          )}
          <Button
            data-testid="integration-binding-reuse-new-credential"
            label="Use a different credential"
            variant="ghost"
            isDisabled={busy}
            onClick={() => void onUseDifferentCredential()}
          />
        </HStack>
      )}
      {configuredInstanceId && (
        <Button
          label="Verify read-only provider access"
          variant="primary"
          isLoading={busy}
          isDisabled={busy}
          onClick={() => void onVerify()}
        />
      )}
      {message && <StatusNotice source="Integration setup" status="success" title={message} />}
    </VStack>
  );
}

function InstallationAuthorizationPanel({
  review,
  status,
  browserSupported,
  handoffUrl,
  busy,
  message,
  onRegister,
  onInstall,
  onDeny,
}: {
  review: ManagedCliInstallationReview;
  status: HumanControlStatusResponse;
  browserSupported: boolean;
  handoffUrl: string;
  busy: boolean;
  message: string;
  onRegister: () => Promise<void>;
  onInstall: () => Promise<void>;
  onDeny: () => Promise<void>;
}) {
  const plan = review.plan;
  return (
    <VStack data-testid="managed-cli-installation-authorization" gap={3}>
      <Banner
        status="warning"
        title="Software installation · this host only"
        description="Review the exact command, rollback, executable, and digest before approving."
      />
      <List hasDividers density="balanced" header="Installation review">
        <ListItem
          startContent={<StatusDot variant="warning" label="Install command" />}
          label="Install"
          description={`${plan.installerInventory.command} ${plan.installArgs.join(" ")}`}
        />
        <ListItem
          startContent={<StatusDot variant="neutral" label="Rollback command" />}
          label="Rollback"
          description={`${plan.installerInventory.command} ${plan.rollbackArgs.join(" ")}`}
        />
        <ListItem label="Installer" description={plan.installerInventory.executablePath} />
        <ListItem label="Installer SHA-256" description={plan.installerInventory.sha256} />
        <ListItem label="Approved plan" description={plan.planDigest} />
      </List>
      {review.request.state === "awaiting_user" && (
        <TouchIdBrowserHandoff
          handoffUrl={handoffUrl}
          ariaLabel="Software authorization handoff URL"
        />
      )}
      {!status.configured && browserSupported && review.request.state === "awaiting_user" && (
        <Button
          label="Enable with Touch ID"
          variant="secondary"
          isDisabled={busy || !status.supported}
          onClick={() => void onRegister()}
        />
      )}
      {review.request.state === "awaiting_user" && (
        <HStack gap={2} wrap="wrap">
          {status.configured && (
            <Button
              data-testid="managed-cli-install-approve"
              label="Approve with Touch ID and install"
              variant="primary"
              isLoading={busy}
              isDisabled={busy || !browserSupported}
              onClick={() => void onInstall()}
            />
          )}
          <Button
            data-testid="managed-cli-install-deny"
            label="Deny"
            variant="ghost"
            isDisabled={busy}
            onClick={() => void onDeny()}
          />
        </HStack>
      )}
      {message && <StatusNotice source="Integration setup" status="success" title={message} />}
    </VStack>
  );
}

function AuthorizationPanel({
  authorization,
  status,
  browserSupported,
  handoffUrl,
  values,
  busy,
  message,
  configuredInstanceId,
  credentialBackendProfileId,
  onValue,
  onRegister,
  onFulfill,
  onApproveAmbient,
  onOAuth,
  onVerify,
}: {
  authorization: IntegrationAuthorizationRequestResponse;
  status: HumanControlStatusResponse;
  browserSupported: boolean;
  handoffUrl: string;
  values: IntegrationCredentialRequirements;
  busy: boolean;
  message: string;
  configuredInstanceId: string;
  credentialBackendProfileId: string;
  onValue: (requirementId: string, fieldId: string, value: IntegrationCredentialInput) => void;
  onRegister: () => Promise<void>;
  onFulfill: () => Promise<void>;
  onApproveAmbient: () => Promise<void>;
  onOAuth: () => Promise<void>;
  onVerify: () => Promise<void>;
}) {
  const complete = authorization.requirements.every((requirement) =>
    requirement.fields.every((field) =>
      credentialInputComplete(values[requirement.id]?.[field.id]),
    ),
  );
  const backendProfiles = status.credentialBroker?.profiles ?? [];
  const selectedBackend = backendProfiles.find(
    (profile) => profile.id === credentialBackendProfileId,
  );
  const brokerReady = selectedBackend
    ? selectedBackend.available
    : status.credentialBroker?.available === true;
  const oauthOnly = authorization.requirements.every(
    (requirement) => requirement.method === "oauth_expiring",
  );
  const ambientOnly = authorization.requirements.every(
    (requirement) => requirement.method === "none_ambient",
  );
  return (
    <VStack data-testid="integration-authorization" gap={3}>
      <VStack gap={0.5}>
        <HStack gap={1.5} wrap="wrap" vAlign="center">
          <Heading level={3}>Human authorization</Heading>
          <Token label="This host only" color="yellow" size="sm" />
        </HStack>
        <Text type="supporting" color="secondary">
          {ambientOnly
            ? "Review the approved filesystem root. Touch ID approves this exact host-local root; no provider credential is created or stored."
            : "Review the requested credentials below. Touch ID approves this setup once. Credentials are stored in Infisical; background use does not require repeated approval."}
        </Text>
      </VStack>
      {!ambientOnly && !brokerReady && (
        <Banner
          status="warning"
          title="Infisical setup required"
          description={
            status.credentialBroker?.reason ??
            "Configure Infisical on this host before saving managed credentials."
          }
        />
      )}
      {!ambientOnly && brokerReady && (
        <Text type="supporting" color="secondary">
          Credential store: Infisical. Execution and OAuth refresh remain owned by this host.
        </Text>
      )}
      {authorization.request.state === "awaiting_user" && (
        <TouchIdBrowserHandoff
          handoffUrl={handoffUrl}
          ariaLabel="Human authorization handoff URL"
        />
      )}
      {!status.configured && browserSupported && (
        <Button
          data-testid="human-control-register"
          label="Enable with Touch ID"
          variant="secondary"
          isLoading={busy}
          isDisabled={busy || !status.supported}
          onClick={() => void onRegister()}
        />
      )}
      {authorization.request.state === "awaiting_user" && (
        <VStack gap={3}>
          {!oauthOnly &&
            !ambientOnly &&
            authorization.requirements.map((requirement) => (
              <VStack key={requirement.id} gap={2}>
                <HStack gap={1.5} wrap="wrap" vAlign="center">
                  <Text type="label" weight="semibold">
                    {requirement.authorizationProfileId}
                  </Text>
                  <Token
                    label={requirement.risk.replaceAll("_", " ")}
                    color={requirement.risk.includes("high") ? "red" : "yellow"}
                    size="sm"
                  />
                </HStack>
                {requirement.fields.map((field) => (
                  <IntegrationCredentialField
                    key={field.id}
                    testId={`credential-${requirement.authorizationProfileId}-${field.id}`}
                    label={field.label}
                    value={values[requirement.id]?.[field.id] ?? ""}
                    onChange={(value) => onValue(requirement.id, field.id, value)}
                  />
                ))}
              </VStack>
            ))}
          {oauthOnly ? (
            <Button
              data-testid="integration-oauth-authorize"
              label="Authorize with provider"
              variant="primary"
              isLoading={busy}
              isDisabled={busy || !brokerReady}
              onClick={() => void onOAuth()}
            />
          ) : ambientOnly ? (
            <Button
              data-testid="integration-ambient-authorize"
              label="Approve this root with Touch ID"
              variant="primary"
              isLoading={busy}
              isDisabled={busy}
              onClick={() => void onApproveAmbient()}
            />
          ) : (
            <Button
              data-testid="integration-authorize"
              label="Authorize and store on this Mac"
              variant="primary"
              isLoading={busy}
              isDisabled={busy || !status.configured || !brokerReady || !complete}
              onClick={() => void onFulfill()}
            />
          )}
        </VStack>
      )}
      {authorization.request.state === "fulfilled" && configuredInstanceId && (
        <Button
          data-testid="integration-verify"
          label="Verify read-only provider access"
          variant="primary"
          isLoading={busy}
          isDisabled={busy}
          onClick={() => void onVerify()}
        />
      )}
      {message && <StatusNotice source="Integration setup" status="success" title={message} />}
    </VStack>
  );
}

async function waitForPopupClose(popup: Window) {
  const deadline = Date.now() + 10 * 60_000;
  while (!popup.closed && Date.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 500));
  }
  if (!popup.closed) throw new Error("Provider authorization timed out.");
}

function ConfigField({
  name,
  property,
  value,
  control,
  onChange,
}: {
  name: string;
  property: IntegrationConfigPropertySchema;
  value: unknown;
  control?: string;
  onChange: (value: unknown) => void;
}) {
  if (property.enum) {
    return (
      <Selector
        label={property.title}
        value={String(value ?? "")}
        options={[
          { value: "", label: `Select ${property.title}` },
          ...property.enum.map((item) => ({ value: String(item), label: String(item) })),
        ]}
        onChange={onChange}
        width="100%"
      />
    );
  }
  if (property.type === "boolean") {
    return <CheckboxInput label={property.title} value={value === true} onChange={onChange} />;
  }
  if (property.type === "number" || property.type === "integer") {
    return (
      <NumberInput
        label={property.title}
        value={value === undefined || value === "" ? null : Number(value)}
        min={property.minimum}
        max={property.maximum}
        isIntegerOnly={property.type === "integer"}
        hasClear
        onChange={(nextValue) => onChange(nextValue ?? "")}
        width="100%"
      />
    );
  }
  return (
    <TextInput
      label={property.title}
      type="text"
      {...(control === "url" ? { inputMode: "url" } : {})}
      value={value === undefined ? "" : String(value)}
      placeholder={property.title}
      onChange={onChange}
      htmlName={name}
      width="100%"
    />
  );
}

function errorText(reason: unknown) {
  return reason instanceof Error ? reason.message : String(reason);
}
import { isDesktop, platform } from "../platform";
