import { useCallback, useEffect, useState } from "react";
import type { ChatGptAccounts, DeploymentSnapshot, HostRecord } from "@agent-canvas/shared";
import { Button } from "@astryxdesign/core/Button";
import { Divider } from "@astryxdesign/core/Divider";
import { List, ListItem } from "@astryxdesign/core/List";
import { Selector } from "@astryxdesign/core/Selector";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Switch } from "@astryxdesign/core/Switch";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextInput } from "@astryxdesign/core/TextInput";
import { platform } from "../platform";
import { deploymentClient } from "./client";
import { ShareControl } from "./ShareControl";

/** Uses the existing Settings content region; rows wrap at the region's width. */
export function DeploymentPanel({
  hosts,
  onConfigurationChange,
}: {
  hosts: HostRecord[];
  onConfigurationChange?: (configured: boolean) => void;
}) {
  const [snapshot, setSnapshot] = useState<DeploymentSnapshot | null>(null);
  const [accounts, setAccounts] = useState<ChatGptAccounts | null>(null);
  const [name, setName] = useState("My team");
  const [memberName, setMemberName] = useState("");
  const [controller, setController] = useState("");
  const [joinCode, setJoinCode] = useState("");
  const [inviteName, setInviteName] = useState("");
  const [invitation, setInvitation] = useState("");
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    const next = await deploymentClient.snapshot();
    setSnapshot(next);
    onConfigurationChange?.(Boolean(next.configuration));
    if (next.configuration) setAccounts(await deploymentClient.accounts());
  }, [onConfigurationChange]);
  useEffect(() => {
    let active = true;
    const refresh = () => {
      if (active) void load().catch((error) => setError(error.message));
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, [load]);
  async function run(action: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await action();
      await load();
    } catch (error) {
      setError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  }
  const signIn = (id?: string) =>
    run(async () => {
      const { authorizationUrl } = await deploymentClient.beginSignIn(id);
      await platform.openExternal(authorizationUrl);
      setMessage("Finish sign-in in your browser, then return here.");
    });
  return (
    <VStack gap={3}>
      <Heading level={3}>Team deployment</Heading>
      {error && <Text role="alert">{error}</Text>}
      {!snapshot ? (
        <Text color="secondary">Loading deployment…</Text>
      ) : !snapshot.configuration ? (
        <>
          <Text color="secondary">
            Choose an always-on controller once. Team members join with an invitation.
          </Text>
          <TextInput label="Deployment name" value={name} onChange={setName} />
          <TextInput label="Your name" value={memberName} onChange={setMemberName} />
          <Selector
            label="Controller"
            value={controller}
            onChange={setController}
            options={[
              { value: "", label: "This host" },
              ...hosts
                .filter((host) => host.pairing?.pairedAt)
                .map((host) => ({ value: host.id, label: host.name })),
            ]}
          />
          <Button
            label="Create deployment"
            isLoading={busy}
            isDisabled={!memberName.trim()}
            onClick={() =>
              void run(async () => {
                await deploymentClient.initialize({
                  name,
                  memberName,
                  controllerHostId: controller || undefined,
                });
                window.location.reload();
              })
            }
          />
          <Divider label="Or join your team" />
          <TextInput label="Deployment invitation" value={joinCode} onChange={setJoinCode} />
          <Button
            label="Join deployment"
            isLoading={busy}
            isDisabled={!joinCode.trim()}
            onClick={() =>
              void run(async () => {
                await deploymentClient.join(joinCode.trim());
                window.location.reload();
              })
            }
          />
        </>
      ) : (
        <>
          <Text>
            {snapshot.configuration.name} · {snapshot.member?.name}
          </Text>
          <Text type="supporting" color="secondary">
            Sessions and compute are private until their owner shares them.
          </Text>
          {snapshot.member?.administrator && (
            <HStack gap={2} wrap="wrap" vAlign="end">
              <TextInput label="New member’s name" value={inviteName} onChange={setInviteName} />
              <Button
                label="Create invitation"
                isLoading={busy}
                isDisabled={!inviteName.trim()}
                onClick={() =>
                  void run(async () => {
                    const result = await deploymentClient.invite({ name: inviteName });
                    setInvitation(result.invitation);
                  })
                }
              />
            </HStack>
          )}
          <Button
            label="Link another device"
            isLoading={busy}
            onClick={() =>
              void run(async () => {
                const result = await deploymentClient.invite({ memberId: snapshot.member!.id });
                setInvitation(result.invitation);
              })
            }
          />
          {invitation && (
            <VStack gap={2}>
              <TextInput
                label="One-use invitation · expires in five minutes"
                value={invitation}
                onChange={() => {}}
              />
              <Button
                label="Copy invitation"
                onClick={() => void navigator.clipboard.writeText(invitation)}
              />
            </VStack>
          )}
          <List header="Compute" hasDividers>
            {hosts.map((host) => (
              <ListItem
                key={host.id}
                label={host.name}
                endContent={<ShareControl kind="host" id={host.id} />}
              />
            ))}
          </List>
          <Divider />
          <Heading level={3}>ChatGPT accounts</Heading>
          <Text type="supporting" color="secondary">
            Your controller renews your account while your laptop is offline. Codex sessions use
            your ChatGPT plan and its usage limits.
          </Text>
          <Button
            label="Continue with ChatGPT"
            variant="primary"
            isLoading={busy}
            onClick={() => void signIn()}
          />
          {message && <Text role="status">{message}</Text>}
          {accounts && (
            <>
              <List header="Your connected accounts" hasDividers>
                {accounts.connections.map((account) => (
                  <ListItem
                    key={account.id}
                    label={`${account.label}${account.isDefault ? " · Default" : ""}`}
                    description={
                      account.state === "connected"
                        ? "Using ChatGPT plan"
                        : account.state.replaceAll("-", " ")
                    }
                    startContent={
                      <StatusDot
                        variant={account.state === "connected" ? "success" : "warning"}
                        label={account.state}
                      />
                    }
                    endContent={
                      <HStack gap={1} wrap="wrap">
                        {!account.isDefault && (
                          <Button
                            label="Use by default"
                            isDisabled={busy}
                            onClick={() => void run(() => deploymentClient.setDefault(account.id))}
                          />
                        )}
                        {account.state === "usage-limit" && (
                          <Button
                            label="Try again"
                            isDisabled={busy}
                            onClick={() => void run(() => deploymentClient.retryUsage(account.id))}
                          />
                        )}
                        {["needs-sign-in", "plan-disabled"].includes(account.state) && (
                          <Button
                            label="Reconnect"
                            isDisabled={busy}
                            onClick={() => void signIn(account.id)}
                          />
                        )}
                        <Button
                          label="Disconnect"
                          isDisabled={busy}
                          onClick={() =>
                            void run(async () => {
                              const result = await deploymentClient.disconnect(account.id);
                              setMessage(result.warning ?? "ChatGPT account disconnected.");
                            })
                          }
                        />
                      </HStack>
                    }
                  />
                ))}
              </List>
              {accounts.connections.length > 1 && (
                <Switch
                  label="Use another of my accounts when a limit is reached"
                  value={accounts.rotateOnLimit}
                  changeAction={(enabled) => run(() => deploymentClient.rotation(enabled))}
                  description="Applies to new jobs. Running work keeps its current account."
                />
              )}
              <Button
                label="Manage ChatGPT usage"
                variant="ghost"
                onClick={() => void platform.openExternal("https://chatgpt.com/settings/usage")}
              />
            </>
          )}
        </>
      )}
    </VStack>
  );
}
