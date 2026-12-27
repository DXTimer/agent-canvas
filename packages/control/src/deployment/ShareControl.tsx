import { useEffect, useState } from "react";
import type {
  DeploymentSnapshot,
  ResourceKind,
  ResourceSharing,
  SharingGrant,
  ResourceAccess,
} from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { Text } from "@astryxdesign/core/Text";
import { deploymentClient } from "./client";
let deploymentRead: Promise<DeploymentSnapshot> | undefined;
export function ShareControl({ kind, id }: { kind: ResourceKind; id: string }) {
  const [deployment, setDeployment] = useState<DeploymentSnapshot | null>(null);
  const [open, setOpen] = useState(false);
  const [sharing, setSharing] = useState<(ResourceSharing & { access: ResourceAccess }) | null>(
    null,
  );
  const [grants, setGrants] = useState<SharingGrant[]>([]);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    deploymentRead ??= deploymentClient.snapshot();
    void deploymentRead
      .then((value) => {
        if (active) setDeployment(value);
      })
      .catch(() => {
        deploymentRead = undefined;
      });
    return () => {
      active = false;
    };
  }, []);
  if (!deployment?.configuration) return null;
  async function show() {
    setOpen(true);
    setError("");
    setSharing(null);
    try {
      const [result, currentDeployment] = await Promise.all([
        deploymentClient.sharing(kind, id),
        deploymentClient.snapshot(),
      ]);
      setDeployment(currentDeployment);
      setSharing(result);
      setGrants(result.grants);
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    }
  }
  const owner = sharing?.access === "owner";
  const recipients = [
    { id: "deployment", name: "Everyone in this deployment" },
    ...deployment.members.filter((member) => member.id !== sharing?.ownerMemberId),
  ];
  const options =
    kind === "host"
      ? [
          { value: "none", label: "Private" },
          { value: "use", label: "Can run sessions" },
        ]
      : [
          { value: "none", label: "No access" },
          { value: "read", label: "Read only" },
          { value: "full", label: "Full access" },
        ];
  return (
    <>
      <Button label="Share" variant="ghost" size="sm" onClick={() => void show()} />
      <Dialog isOpen={open} onOpenChange={setOpen} purpose="form">
        <DialogHeader
          title={kind === "host" ? "Share compute" : "Share session"}
          onOpenChange={setOpen}
        />
        <VStack padding={3} gap={3}>
          <Text type="supporting">
            {kind === "host"
              ? "Recipients can start new sessions on this host. Existing sessions keep their own sharing settings."
              : "Full access allows continuing this session using its attached account and that account’s plan limits."}
          </Text>
          {error && <Text role="alert">{error}</Text>}
          {sharing && (
            <List header="Access" hasDividers>
              {recipients.map((member) => (
                <ListItem
                  key={member.id}
                  label={member.name}
                  endContent={
                    <Selector
                      label={`Access for ${member.name}`}
                      value={grants.find((grant) => grant.memberId === member.id)?.access ?? "none"}
                      options={options}
                      isDisabled={!owner || busy}
                      onChange={(value) =>
                        setGrants((current) => [
                          ...current.filter((grant) => grant.memberId !== member.id),
                          ...(value === "none"
                            ? []
                            : [{ memberId: member.id, access: value as SharingGrant["access"] }]),
                        ])
                      }
                    />
                  }
                />
              ))}
            </List>
          )}
          {sharing && !owner && <Text color="secondary">Only the owner can change sharing.</Text>}
          <HStack gap={2} hAlign="end">
            <Button label="Close" onClick={() => setOpen(false)} />
            {owner && (
              <Button
                label="Save sharing"
                variant="primary"
                isLoading={busy}
                onClick={() => {
                  setBusy(true);
                  void deploymentClient
                    .share(kind, id, grants)
                    .then(() => setOpen(false))
                    .catch((error) => setError(error.message))
                    .finally(() => setBusy(false));
                }}
              />
            )}
          </HStack>
        </VStack>
      </Dialog>
    </>
  );
}
