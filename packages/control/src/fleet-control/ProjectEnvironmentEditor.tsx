import { useEffect, useState } from "react";
import type {
  EnvironmentDocument,
  EnvironmentMutationReview,
  EnvironmentReadiness,
  ProjectEnvironments,
  SecretReference,
} from "@agent-canvas/shared";
import { Banner } from "@astryxdesign/core/Banner";
import { StatusNotice } from "../status/StatusCenter";
import { Button } from "@astryxdesign/core/Button";
import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";
import { TextInput } from "@astryxdesign/core/TextInput";
import { projectEnvironmentApi as api } from "../data/client-project-environments";
import { integrationApi } from "../data/client-integrations";
import { SecretReferenceFields, emptySecretReference } from "./SecretReferenceFields";

export function ProjectEnvironmentEditor({ checkoutId }: { checkoutId: string }) {
  const [document, setDocument] = useState<EnvironmentDocument>();
  const [draft, setDraft] = useState("");
  const [environment, setEnvironment] = useState("");
  const [target, setTarget] = useState("");
  const [readiness, setReadiness] = useState<EnvironmentReadiness>();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [message, setMessage] = useState("");
  const [editing, setEditing] = useState(false),
    [adopt, setAdopt] = useState(false);
  const [outputKey, setOutputKey] = useState("");
  const [reference, setReference] = useState<SecretReference>(emptySecretReference);
  const [reveal, setReveal] = useState<{ key: string; value: string }>();
  const [writeKey, setWriteKey] = useState(""),
    [value, setValue] = useState("");
  const [importFile, setImportFile] = useState(""),
    [importKeys, setImportKeys] = useState("");
  const [operator, setOperator] = useState(false),
    [review, setReview] = useState<EnvironmentMutationReview>();
  const [humanReady, setHumanReady] = useState(false);
  const accept = (next: EnvironmentDocument) => {
    if (!next.enrollment)
      throw new Error(
        "Update and restart this host's daemon to use the current environment controls.",
      );
    setDocument(next);
    setDraft(JSON.stringify(next.specification ?? { version: 1, environments: {} }, null, 2));
    setReadiness(undefined);
    setReveal(undefined);
    setReview(undefined);
  };
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError("");
    setMessage("");
    try {
      await work();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Environment operation failed.");
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    let active = true;
    void api
      .document(checkoutId)
      .then((next) => {
        if (active) accept(next);
      })
      .catch((reason) => {
        if (active) setError(String(reason));
      });
    void integrationApi
      .humanControlStatus()
      .then((status) => {
        if (active) setHumanReady(status.configured);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [checkoutId]);
  useEffect(() => {
    setTarget("");
    setOperator(false);
    setImportFile("");
    setImportKeys("");
    setReadiness(undefined);
    setReveal(undefined);
    setReview(undefined);
    setValue("");
    setWriteKey("");
    setAdopt(false);
    setOutputKey("");
    setReference(emptySecretReference());
  }, [environment]);
  useEffect(() => {
    setOperator(false);
    setImportFile("");
    setImportKeys("");
    setReveal(undefined);
    setReview(undefined);
    setValue("");
    setWriteKey("");
    setAdopt(false);
    setOutputKey("");
    setReference(emptySecretReference());
  }, [target]);
  useEffect(() => {
    if (!reveal) return;
    const timer = setTimeout(() => setReveal(undefined), 60000);
    return () => clearTimeout(timer);
  }, [reveal]);
  const spec = document?.specification;
  const selected = spec?.environments[environment];
  const output = selected?.targets[target];
  const selection = () => {
    if (!document?.revision || !selected || !target)
      throw new Error("Select a saved environment and target first.");
    return { environment, target, revision: document.revision };
  };
  const save = (next: ProjectEnvironments) =>
    run(async () => {
      if (!document) return;
      accept(await api.save(checkoutId, document.revision, next));
      setMessage("Saved working-tree mappings. Nothing was committed or published.");
    });
  const disabled = busy || !output || !document?.revision;
  const refLabel = (ref: SecretReference) =>
    `${ref.connection} · ${ref.projectId} · ${ref.environment}${ref.path} · ${ref.key}`;
  return (
    <VStack gap={4}>
      <Text type="supporting">
        {document?.enrollment.provider === "infisical"
          ? "Managed environments enabled for this local clone and its worktrees. New Agent Canvas sessions receive a private environment skill."
          : "Managed environments are not enabled for this local clone. Saving mappings does not opt in teammates or other hosts."}
      </Text>
      {document && document.enrollment.provider !== "infisical" && (
        <Button
          label="Enable for this local clone"
          isDisabled={busy || !document.revision}
          onClick={() =>
            void run(async () => {
              if (!document.revision) return;
              accept(await api.enable(checkoutId, document.revision));
              setMessage(
                "Enabled locally. No AGENTS.md or shared hooks changed; no access granted or values rendered.",
              );
            })
          }
        />
      )}
      <HStack gap={2} wrap="wrap">
        <Button
          label="Reload checkout"
          isDisabled={busy}
          onClick={() => void run(async () => accept(await api.document(checkoutId)))}
        />
        <Button
          label={editing ? "Hide specification editor" : "Edit environment specification"}
          onClick={() => setEditing(!editing)}
        />
      </HStack>
      {!spec && (
        <Banner
          status="info"
          title="No environment specification"
          description="Create a version 1 specification here. Only references and ordinary configuration belong in this versioned file; never paste secret values."
        />
      )}
      {editing && (
        <VStack gap={2}>
          <TextArea
            label="Environment specification (references and ordinary configuration only)"
            description="Define named environments, targets, files, defaults, localOverrides, and preview mappings. Saving changes this checkout only."
            value={draft}
            onChange={setDraft}
            rows={16}
            width="100%"
          />
          <Button
            label="Save specification"
            isDisabled={busy}
            onClick={() =>
              void run(async () => {
                const next = JSON.parse(draft) as ProjectEnvironments;
                if (!document) return;
                accept(await api.save(checkoutId, document.revision, next));
                setMessage("Specification saved as an uncommitted working-tree change.");
              })
            }
          />
        </VStack>
      )}
      <Selector
        label="Logical environment"
        placeholder="Select explicitly"
        value={environment}
        options={Object.keys(spec?.environments ?? {})}
        onChange={setEnvironment}
        width="100%"
        isDisabled={busy}
      />
      {selected && (
        <>
          <Text type="supporting">
            Purpose: {selected.purpose}. Precedence: defaults → Infisical → local overrides →
            preview-owned values.
          </Text>
          {selected.purpose === "production" && (
            <Banner
              status="warning"
              title="Production selected"
              description="Resolution requires a successful fresh cloud read. Development, local, and preview overrides are not inherited. These actions do not deploy anything."
            />
          )}
          <Selector
            label="Output target"
            placeholder="Select a target"
            value={target}
            options={Object.keys(selected.targets)}
            onChange={setTarget}
            width="100%"
            isDisabled={busy}
          />
          {output && (
            <>
              <Text type="supporting">
                Output: {output.file ?? "process environment only"}. Local overrides:{" "}
                {output.localOverrides ?? "none"}. Preview-owned keys:{" "}
                {Object.keys(output.preview ?? {}).join(", ") || "none"}.
              </Text>
              <HStack gap={2} wrap="wrap">
                <Button
                  label="Check readiness"
                  isDisabled={disabled}
                  onClick={() =>
                    void run(async () => setReadiness(await api.inspect(checkoutId, selection())))
                  }
                />
                <Button
                  label="Refresh and verify"
                  isDisabled={disabled}
                  onClick={() =>
                    void run(async () =>
                      setReadiness(await api.inspect(checkoutId, selection(), true)),
                    )
                  }
                />
                <Button
                  label="Render output"
                  isDisabled={disabled || !output.file}
                  onClick={() =>
                    void run(async () => {
                      const result = await api.render(checkoutId, { ...selection(), adopt });
                      setAdopt(false);
                      setMessage(
                        `Rendered ${result.outputs.length} private output file(s). Values were not published.`,
                      );
                      accept(await api.document(checkoutId));
                    })
                  }
                />
              </HStack>
              {output.file && (
                <CheckboxInput
                  label="Explicitly adopt an existing unmanaged output"
                  description="Requires matching fresh source values. Local-only values must have a declared override destination. This does not import edited generated files."
                  value={adopt}
                  onChange={setAdopt}
                />
              )}
              {readiness && (
                <StatusNotice
                  source="Project environment"
                  status="success"
                  title="Selected inputs are available"
                  description={
                    Object.values(readiness.targets).some((item) =>
                      item.sources.some((source) => source.delivery === "cache-eligible"),
                    )
                      ? "Native cached values may have been used; this is not a fresh cloud verification."
                      : "Selected sources were resolved; cloud sources, if any, were fetched fresh."
                  }
                />
              )}
              <List header="Selected source mappings" hasDividers density="compact">
                {Object.entries(output.secrets).map(([key, ref]) => (
                  <ListItem
                    key={key}
                    label={key}
                    description={
                      <VStack gap={1}>
                        <Text type="supporting" wordBreak="break-all">
                          {refLabel(ref)}
                        </Text>
                        <Text type="supporting">
                          Effective source:{" "}
                          {readiness?.targets[target]?.provenance[key] ?? "not checked"}
                          {output.preview?.[key]
                            ? `; preview override: ${output.preview[key]}`
                            : ""}
                        </Text>
                        {reveal?.key === key && (
                          <Text type="code" wordBreak="break-all">
                            {reveal.value}
                          </Text>
                        )}
                        <HStack gap={2} wrap="wrap">
                          <Button
                            label={`Edit mapping ${key}`}
                            size="sm"
                            onClick={() => {
                              setOutputKey(key);
                              setReference(ref);
                            }}
                          />
                          <Button
                            label={reveal?.key === key ? `Hide ${key}` : `Reveal source ${key}`}
                            size="sm"
                            isDisabled={busy}
                            onClick={() => {
                              if (reveal?.key === key) setReveal(undefined);
                              else
                                void run(async () =>
                                  setReveal({
                                    key,
                                    ...(await api.reveal(checkoutId, { ...selection(), key })),
                                  }),
                                );
                            }}
                          />
                        </HStack>
                      </VStack>
                    }
                  />
                ))}
              </List>
              <VStack gap={2}>
                <Heading level={3}>Add or update a source mapping</Heading>
                <TextInput
                  label="Output variable"
                  value={outputKey}
                  onChange={setOutputKey}
                  width="100%"
                />
                <SecretReferenceFields
                  key={`${checkoutId}/${environment}/${target}`}
                  value={reference}
                  onChange={setReference}
                />
                <Button
                  label="Save key mapping"
                  isDisabled={disabled || !outputKey}
                  onClick={() => {
                    if (!spec) return;
                    const next = structuredClone(spec);
                    next.environments[environment].targets[target].secrets[outputKey] = reference;
                    void save(next);
                  }}
                />
              </VStack>
              <VStack gap={2}>
                <Heading level={3}>Publish selected values</Heading>
                <Text type="supporting">
                  Only mapped keys can be published. This is separate from saving mappings or
                  rendering. Import never removes its source file.
                </Text>
                <CheckboxInput
                  label="Use the setup host administrative credential"
                  description="Explicit management only. Leave off to use this host's granted runtime write access."
                  value={operator}
                  onChange={(next) => {
                    setOperator(next);
                    setReview(undefined);
                  }}
                />
                <Selector
                  label="Mapped key to set"
                  value={writeKey}
                  options={Object.keys(output.secrets).filter(
                    (key) => !Object.hasOwn(output.preview ?? {}, key),
                  )}
                  onChange={(next) => {
                    setWriteKey(next);
                    setValue("");
                    setReview(undefined);
                  }}
                  width="100%"
                />
                <TextInput
                  label="New secret value"
                  type="password"
                  value={value}
                  onChange={(next) => {
                    setValue(next);
                    setReview(undefined);
                  }}
                  width="100%"
                />
                <Button
                  label="Review secret publication"
                  isDisabled={disabled || !writeKey}
                  onClick={() =>
                    void run(async () => {
                      setReview(
                        await api.propose(checkoutId, {
                          ...selection(),
                          kind: "write",
                          key: writeKey,
                          value,
                          operator,
                        }),
                      );
                      setValue("");
                    })
                  }
                />
                <Selector
                  label="Local import source"
                  value={importFile}
                  options={(document?.inventory ?? [])
                    .filter(
                      (item) =>
                        !item.generated &&
                        item.classification === "managed" &&
                        item.relativePath !== ".env.preview",
                    )
                    .map((item) => item.relativePath)}
                  onChange={(next) => {
                    setImportFile(next);
                    setReview(undefined);
                  }}
                  width="100%"
                />
                <TextInput
                  label="Selected import keys (comma-separated)"
                  description="Each selected file key must have a saved source mapping above."
                  value={importKeys}
                  onChange={(next) => {
                    setImportKeys(next);
                    setReview(undefined);
                  }}
                  width="100%"
                />
                <Button
                  label="Review selected-key import"
                  isDisabled={disabled || !importFile || !importKeys.trim()}
                  onClick={() =>
                    void run(async () =>
                      setReview(
                        await api.propose(checkoutId, {
                          ...selection(),
                          kind: "import",
                          file: importFile,
                          keys: importKeys
                            .split(",")
                            .map((key) => key.trim())
                            .filter(Boolean),
                          operator,
                        }),
                      ),
                    )
                  }
                />
              </VStack>
            </>
          )}
        </>
      )}
      {review && (
        <VStack gap={2}>
          <Banner
            status="warning"
            title={`Confirm ${review.kind} to ${review.environment}/${review.target}`}
            description={`${Object.keys(review.references).join(", ")} · ${review.operator ? "setup operator" : "runtime identity"}. Source: ${review.file ?? "newly entered value"}. Values remain redacted.`}
          />
          <List header="Publication destinations" hasDividers>
            {Object.entries(review.references).map(([key, ref]) => (
              <ListItem
                key={key}
                label={key}
                description={
                  <Text type="supporting" wordBreak="break-all">
                    {refLabel(ref)}
                  </Text>
                }
              />
            ))}
          </List>
          <Button
            label="Approve publication with Touch ID"
            isDisabled={busy || !humanReady}
            onClick={() =>
              void run(async () => {
                const result = await integrationApi.approveEnvironmentMutation(review);
                setReview(undefined);
                setReadiness(undefined);
                setReveal(undefined);
                setMessage(
                  `Published and verified ${result.keys.length} selected key(s). Local outputs were not changed.`,
                );
              })
            }
          />
          {!humanReady && (
            <Button
              label="Enable Touch ID"
              onClick={() =>
                void run(async () => {
                  await integrationApi.registerHumanControl();
                  setHumanReady(true);
                })
              }
            />
          )}
          <Button label="Cancel publication" onClick={() => setReview(undefined)} />
        </VStack>
      )}
      <List header="Local file inventory and Git exposure" hasDividers density="compact">
        {document?.inventory.map((item) => (
          <ListItem
            key={item.id}
            label={item.relativePath}
            description={
              <Text type="supporting">
                {item.generated ? "Generated output" : item.classification} · {item.keyCount} keys ·{" "}
                {item.risk === "ok" ? "Git protected" : item.risk}. {item.reason ?? ""}
              </Text>
            }
          />
        ))}
      </List>
      {message && <StatusNotice source="Project environment" status="success" title={message} />}
      {error && (
        <StatusNotice
          source="Project environment"
          status="error"
          title="Environment action needs attention"
          description={error}
        />
      )}
    </VStack>
  );
}
