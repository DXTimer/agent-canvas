import { CheckboxInput } from "@astryxdesign/core/CheckboxInput";
import { Grid } from "@astryxdesign/core/Grid";
import { VStack } from "@astryxdesign/core/Stack";
import { Heading, Text } from "@astryxdesign/core/Text";
import { TextArea } from "@astryxdesign/core/TextArea";

/* eslint-disable @typescript-eslint/no-explicit-any */

export function RegisterHostTrustPolicy({ v }: { v: any }) {
  return (
    <VStack gap={3}>
      <VStack gap={0.5}>
        <Heading level={3}>Trust policy</Heading>
        <Text type="supporting" color="secondary">
          Limit filesystem, runtime, and external-context access on this host.
        </Text>
      </VStack>
      <TextArea
        label="Approved roots"
        value={v.rApprovedRoots}
        onChange={v.onRApprovedRootsValue}
        placeholder="/Users/me/code/project, /tmp/work"
        rows={3}
        width="100%"
      />
      {v.editingLocalHost && (
        <Text type="supporting" color="secondary">
          Applies on save, without restarting the daemon. Projects can only be added under these
          roots.
        </Text>
      )}
      <Grid columns={{ minWidth: 190, max: 2, repeat: "fit" }} gap={2}>
        <CheckboxInput
          label="Allow Claude"
          value={v.rAllowClaude}
          onChange={v.toggleRAllowClaude}
        />
        <CheckboxInput label="Allow Codex" value={v.rAllowCodex} onChange={v.toggleRAllowCodex} />
        <CheckboxInput
          label="Terminal access"
          value={v.rTerminalPermission}
          onChange={v.toggleRTerminalPermission}
        />
        <CheckboxInput label="Read-only host" value={v.rReadOnly} onChange={v.toggleRReadOnly} />
      </Grid>
      <Text type="label" weight="semibold">
        External context allowed on this host
      </Text>
      <Grid columns={{ minWidth: 150, max: 4, repeat: "fit" }} gap={2}>
        <CheckboxInput
          label="Public"
          value={v.rAllowSourcePublic}
          onChange={v.toggleRAllowSourcePublic}
        />
        <CheckboxInput
          label="Internal"
          value={v.rAllowSourceInternal}
          onChange={v.toggleRAllowSourceInternal}
        />
        <CheckboxInput
          label="Confidential"
          value={v.rAllowSourceConfidential}
          onChange={v.toggleRAllowSourceConfidential}
        />
        <CheckboxInput
          label="Restricted"
          value={v.rAllowSourceRestricted}
          onChange={v.toggleRAllowSourceRestricted}
        />
      </Grid>
    </VStack>
  );
}
