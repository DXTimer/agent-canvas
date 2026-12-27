import { Button } from "@astryxdesign/core/Button";
import { List, ListItem } from "@astryxdesign/core/List";
import { StatusDot } from "@astryxdesign/core/StatusDot";

/* eslint-disable @typescript-eslint/no-explicit-any */

/** Copies translated from one agent's version to another's, and whether they still match. */
export function LibrarySkillLineageSection({ d }: { d: any }) {
  if (!d.hasLineage) return null;
  return (
    <List hasDividers density="compact" header="Kept in step">
      {d.lineageRows.map((row: any) => (
        <ListItem
          key={row.id}
          startContent={
            <StatusDot variant={row.needsSync ? "warning" : "success"} label={row.status} />
          }
          label={`${row.source} → ${row.target}`}
          description={row.needsSync ? `Out of step: ${row.status}` : "In step"}
          endContent={
            row.needsSync ? (
              <Button label="Bring in step" variant="secondary" size="sm" onClick={row.onSync} />
            ) : undefined
          }
        />
      ))}
    </List>
  );
}
