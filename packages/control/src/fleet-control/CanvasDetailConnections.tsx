import { Button } from "@astryxdesign/core/Button";
import { EmptyState } from "@astryxdesign/core/EmptyState";
import { List, ListItem } from "@astryxdesign/core/List";
import { HStack, VStack } from "@astryxdesign/core/Stack";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Heading, Text } from "@astryxdesign/core/Text";

/* eslint-disable @typescript-eslint/no-explicit-any */

type CanvasDetailConnectionsProps = {
  detail: any;
};

function connectionList(label: string, connections: any[]) {
  return (
    <List hasDividers density="compact" header={label}>
      {connections.map((connection, index) => (
        <ListItem
          key={`${connection.label}-${index}`}
          startContent={<StatusDot variant="accent" label={label} />}
          label={connection.label}
          description={connection.portLabel}
          endContent={
            <Button label="Disconnect" variant="destructive" size="sm" onClick={connection.onCut} />
          }
        />
      ))}
    </List>
  );
}

export function CanvasDetailConnections({ detail: d }: CanvasDetailConnectionsProps) {
  return (
    <VStack gap={3}>
      <HStack gap={2} vAlign="center">
        <Heading level={3}>Connections</Heading>
        <Text type="supporting" color="secondary">
          {d.inCount} incoming · {d.outCount} outgoing
        </Text>
      </HStack>
      {d.hasIn && connectionList("Incoming", d.incoming)}
      {d.hasOut && connectionList("Outgoing", d.outgoing)}
      {d.noConn && (
        <EmptyState
          isCompact
          title="No connections yet"
          description="Drag from a colored port into another node to route context through the canvas."
        />
      )}
    </VStack>
  );
}
