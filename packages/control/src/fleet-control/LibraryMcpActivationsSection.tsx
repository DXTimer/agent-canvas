import { Button } from "@astryxdesign/core/Button";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** The agent configurations this server is installed into. */
export function LibraryMcpActivationsSection({ d }: { d: any }) {
  if (!d.hasActivations) return null;
  return (
    <List hasDividers density="balanced" header="Installed for">
      {d.activations.map((activation: any) => (
        <ListItem
          key={activation.id}
          startContent={
            <StatusDot
              variant={
                activation.status === "active"
                  ? "success"
                  : activation.status === "disabled"
                    ? "warning"
                    : "neutral"
              }
              label={activation.statusLabel}
            />
          }
          label={activation.whereText}
          description={`${activation.statusLabel} · ${activation.path}`}
          endContent={
            <HStack gap={1} wrap="wrap" hAlign="end">
              <Button
                label={activation.enabled ? "Turn off" : "Turn on"}
                variant="secondary"
                size="sm"
                onClick={activation.onToggle}
              />
              <Button label="Uninstall" variant="ghost" size="sm" onClick={activation.onYank} />
            </HStack>
          }
        />
      ))}
    </List>
  );
}
