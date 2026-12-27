import type { SourceRevisionContentView } from "@agent-canvas/shared";
import type { ExternalDataDatabase } from "./database";
import {
  sourceDerivationFromRow,
  sourceDerivedResourceFromRow,
  sourceItemFromRow,
  sourceRevisionFromRow,
  sourceRevisionResourceFromRow,
} from "./records";

export function createSourceRevisionContentViews(db: ExternalDataDatabase) {
  const get = (sourceRevisionId: string): SourceRevisionContentView | undefined => {
    const revisionRow = db
      .prepare("SELECT * FROM source_revisions WHERE id = ?")
      .get(sourceRevisionId) as Record<string, unknown> | undefined;
    if (!revisionRow) return undefined;
    const revision = sourceRevisionFromRow(revisionRow);
    const itemRow = db
      .prepare("SELECT * FROM source_items WHERE id = ?")
      .get(revision.sourceItemId) as Record<string, unknown> | undefined;
    if (!itemRow) throw new Error("Source revision has no owning source item.");
    const resources = (
      db
        .prepare(
          "SELECT * FROM source_revision_resources WHERE source_revision_id = ? ORDER BY ordinal, id",
        )
        .all(sourceRevisionId) as Record<string, unknown>[]
    ).map(sourceRevisionResourceFromRow);
    const derivations = (
      db
        .prepare(
          "SELECT * FROM source_derivations WHERE source_revision_id = ? ORDER BY created_at, id",
        )
        .all(sourceRevisionId) as Record<string, unknown>[]
    ).map((row) => {
      const derivation = sourceDerivationFromRow(row);
      const derivedResources = (
        db
          .prepare(
            "SELECT * FROM source_derived_resources WHERE source_derivation_id = ? ORDER BY ordinal, id",
          )
          .all(derivation.id) as Record<string, unknown>[]
      ).map(sourceDerivedResourceFromRow);
      return { derivation, resources: derivedResources };
    });
    const item = sourceItemFromRow(itemRow);
    return {
      // Revision content is portable/runtime-facing. Mutable provider ids,
      // local paths, and original URLs stay behind the local source inventory
      // boundary and are not required to render or materialize exact bytes.
      item: { ...item, externalId: "", externalUrl: undefined },
      revision: { ...revision, metadata: {} },
      resources,
      derivations,
    };
  };

  return { get };
}
