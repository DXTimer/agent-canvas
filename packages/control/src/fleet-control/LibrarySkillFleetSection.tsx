import { List, ListItem } from "@astryxdesign/core/List";
import { StatusDot } from "@astryxdesign/core/StatusDot";
import { Text } from "@astryxdesign/core/Text";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Each place this skill is installed: host, agent, and project or everywhere. */
export function LibrarySkillFleetSection({ d }: { d: any }) {
  if (!d.nodeRows.length)
    return (
      <Text type="supporting" color="secondary">
        Not installed on any host. Use More → Make available on a host.
      </Text>
    );
  return (
    <List hasDividers density="compact">
      {d.nodeRows.map((row: any) => (
        <ListItem
          key={row.id}
          startContent={
            <StatusDot
              variant={row.state === "drift" ? "warning" : "success"}
              label={row.state === "drift" ? "Out of date" : "Up to date"}
            />
          }
          label={row.name}
          description={row.info}
          endContent={
            <Text type="supporting" color="secondary">
              {row.label}
            </Text>
          }
        />
      ))}
    </List>
  );
}
