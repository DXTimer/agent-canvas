import { Button } from "@astryxdesign/core/Button";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Whether each host has this server's definition, by host name. */
export function LibraryMcpFleetSection({ d }: { d: any }) {
  return (
    <List hasDividers density="compact" header="On your hosts">
      {d.nodeRows.map((row: any) => (
        <ListItem
          key={row.id}
          startContent={
            <StatusDot
              variant={row.warn ? "warning" : row.state === "synced" ? "success" : "neutral"}
              label={row.label}
            />
          }
          label={row.name}
          description={row.info || undefined}
          endContent={
            <HStack gap={2} vAlign="center">
              <Text type="supporting" color="secondary">
                {row.label}
              </Text>
              {row.hasAction && (
                <Button label={row.actLabel} variant="secondary" size="sm" onClick={row.act} />
              )}
            </HStack>
          }
        />
      ))}
    </List>
  );
}
