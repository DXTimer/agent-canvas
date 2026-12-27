import { Button } from "@astryxdesign/core/Button";
import { Dialog, DialogHeader } from "@astryxdesign/core/Dialog";
import { Divider } from "@astryxdesign/core/Divider";
import { Grid } from "@astryxdesign/core/Grid";
import { Layout, LayoutContent, LayoutFooter } from "@astryxdesign/core/Layout";
import { SegmentedControl, SegmentedControlItem } from "@astryxdesign/core/SegmentedControl";
import { HStack, StackItem, VStack } from "@astryxdesign/core/Stack";
import { TextInput } from "@astryxdesign/core/TextInput";
import { RegisterHostDialogActions } from "./RegisterHostDialogActions";
import { RegisterHostTrustPolicy } from "./RegisterHostTrustPolicy";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function renderRegisterHostDialog(v: any) {
  return (
    <Dialog
      isOpen
      onOpenChange={(open) => !open && v.closeRegister()}
      width={560}
      maxHeight="92vh"
      purpose="form"
    >
      <Layout
        height="fill"
        header={
          <DialogHeader
            title={v.registerTitle}
            subtitle={v.registerSubtitle}
            onOpenChange={(open) => !open && v.closeRegister()}
          />
        }
        content={
          <LayoutContent padding={4}>
            <VStack gap={4}>
              {/* Every field in this grid is conditional; rendering it empty for
                  the controller host leaves a blank band above the divider. */}
              {(v.showRegisterAddress || v.showRegisterAuth || v.showSetupFields) && (
                <Grid columns={{ minWidth: 210, max: 2, repeat: "fit" }} gap={3}>
                  {v.showRegisterAddress && (
                    <TextInput
                      label="Host or IP"
                      value={v.rAddress}
                      onChange={v.onRAddressValue}
                      placeholder="10.0.0.50"
                      width="100%"
                    />
                  )}
                  {v.showRegisterAuth && (
                    <TextInput
                      label="User"
                      value={v.rUser}
                      onChange={v.onRUserValue}
                      placeholder="admin"
                      width="100%"
                    />
                  )}
                  {v.showSetupFields && (
                    <>
                      <TextInput
                        label="SSH port"
                        value={v.rSshPort}
                        onChange={v.onRSshPortValue}
                        placeholder="22"
                        width="100%"
                      />
                      <TextInput
                        label="Daemon port"
                        value={v.rDaemonPort}
                        onChange={v.onRDaemonPortValue}
                        placeholder="43187"
                        width="100%"
                      />
                      <TextInput
                        label="Install directory"
                        value={v.rInstallDir}
                        onChange={v.onRInstallDirValue}
                        placeholder="~/.agent-canvas/daemon"
                        width="100%"
                      />
                    </>
                  )}
                </Grid>
              )}

              {v.showRegisterAuth && (
                <VStack gap={3}>
                  <SegmentedControl
                    label="Authentication"
                    value={v.rAuth}
                    onChange={(value) => (value === "key" ? v.setAuthKey() : v.setAuthPw())}
                  >
                    <SegmentedControlItem value="key" label="SSH key" />
                    <SegmentedControlItem value="pw" label="Password" />
                  </SegmentedControl>
                  <HStack gap={2} vAlign="end">
                    <StackItem size="fill">
                      <TextInput
                        label={v.rAuth === "key" ? "SSH key" : "Password"}
                        type={v.secretInputType as "text" | "password"}
                        value={v.rSecret}
                        onChange={v.onRSecretValue}
                        placeholder={v.authPlaceholder}
                        width="100%"
                      />
                    </StackItem>
                    {v.showSecretToggle && (
                      <Button
                        label={v.rSecretVisible ? "Hide" : "Show"}
                        variant="ghost"
                        onClick={v.toggleRSecretVisible}
                      />
                    )}
                  </HStack>
                </VStack>
              )}

              {v.showPairingToken && (
                <TextInput
                  label="Pairing token"
                  value={v.rPairingToken}
                  onChange={v.onRPairingTokenValue}
                  placeholder="One-time token from the remote daemon"
                  width="100%"
                />
              )}

              <Divider />
              <RegisterHostTrustPolicy v={v} />
            </VStack>
          </LayoutContent>
        }
        footer={
          <LayoutFooter hasDivider padding={3}>
            <RegisterHostDialogActions v={v} />
          </LayoutFooter>
        }
      />
    </Dialog>
  );
}
