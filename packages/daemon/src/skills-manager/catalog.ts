import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { httpError } from "../http";
import type { LibraryManagedSkill } from "@agent-canvas/shared";
import { listRelativeFiles, directorySha } from "../library/skill-files";
import {
  listManagedSkills,
  persistManagedSkill,
  type ManagedSkillDatabase,
} from "../library/managed-skill-store";
import { managedSkillAssetPath } from "../library/managed-skill-files";
import type { SkillsManagerProcess } from "./service";
type Source = {
  id: string;
  name: string;
  description: string | null;
  central_path: string;
  source_ref: string | null;
  content_hash: string | null;
  created_at: number;
  updated_at: number;
};
type Entry = { path: string; upstreamId: string; baseline?: string; revision?: string };
export function createSkillsManagerCatalog(options: {
  dataDir: string;
  hostId: string;
  db: ManagedSkillDatabase;
}) {
  const path = join(options.dataDir, "library", "skills-manager-assets.json");
  const namespace = createHash("sha256").update(options.hostId).digest("hex").slice(0, 16);
  const canonicalId = (id: string) => `skm-${namespace}-${id}`;
  let migration: Promise<void> | undefined;
  let refresh: Promise<void> | undefined;
  let registrations: Promise<void> = Promise.resolve();
  const read = (): Record<string, Entry> =>
    existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : {};
  const save = (entries: Record<string, Entry>) => {
    mkdirSync(join(options.dataDir, "library"), { recursive: true });
    const temporary = path + ".tmp";
    writeFileSync(temporary, JSON.stringify(entries), { mode: 0o600 });
    renameSync(temporary, path);
  };
  async function update(engine: SkillsManagerProcess) {
    const sources = (await engine.invoke("__catalog")) as Source[];
    const previous = read();
    const entries: Record<string, Entry> = {};
    for (const source of sources) {
      const revision = directorySha(source.central_path);
      const files = listRelativeFiles(source.central_path).sort();
      const aliases = Object.keys(previous).filter(
        (id) => !id.startsWith("skm-") && previous[id].upstreamId === source.id,
      );
      const ids = aliases.length ? aliases : [canonicalId(source.id)];
      for (const id of ids) {
        const old = previous[id];
        const assetRevision = old?.baseline === revision && old.revision ? old.revision : revision;
        entries[id] = {
          path: source.central_path,
          upstreamId: source.id,
          baseline: old?.baseline,
          revision: old?.revision,
        };
        const existing = listManagedSkills(options.db).find((asset) => asset.id === id);
        const record: LibraryManagedSkill = {
          id,
          skillId: existing?.skillId ?? canonicalId(source.id),
          name: source.name,
          desc: source.description ?? "",
          revision: assetRevision,
          files,
          ownerHostId: options.hostId,
          sourceVariantIds: existing?.sourceVariantIds ?? [],
          createdAt: existing?.createdAt ?? new Date(source.created_at).toISOString(),
          updatedAt: new Date(source.updated_at).toISOString(),
        };
        persistManagedSkill(options.db, record);
      }
    }
    save(entries);
    for (const id of Object.keys(previous)) {
      if (!(id in entries))
        options.db
          .prepare("DELETE FROM library_managed_skills WHERE id = ? AND owner_host_id = ?")
          .run(id, options.hostId);
    }
  }
  const legacy = () => {
    const entries = read();
    return listManagedSkills(options.db).filter(
      (asset) =>
        asset.ownerHostId === options.hostId && !asset.id.startsWith("skm-") && !entries[asset.id],
    );
  };
  function preview() {
    const skills = legacy().map((asset) => ({
      id: asset.id,
      name: asset.name,
      path: managedSkillAssetPath(options.dataDir, asset.id),
      revision: directorySha(managedSkillAssetPath(options.dataDir, asset.id)),
    }));
    const annotated = skills.map((skill) => ({
      ...skill,
      differentContent: skills.some(
        (other) => other.name === skill.name && other.revision !== skill.revision,
      ),
    }));
    return {
      skills: annotated,
      revision: createHash("sha256").update(JSON.stringify(skills)).digest("hex"),
    };
  }
  return {
    preview,
    document(assetId: string, file: string) {
      const asset = legacy().find((asset) => asset.id === assetId);
      if (!asset) throw httpError(404, "This Library source is no longer awaiting import.");
      if (!asset.files.includes(file)) throw httpError(400, "Choose a file listed for this skill.");
      const path = join(managedSkillAssetPath(options.dataDir, asset.id), file);
      if (!existsSync(path))
        throw httpError(409, "This file is missing. Restore it before importing.");
      const bytes = readFileSync(path);
      if (bytes.length > 256 * 1024)
        throw httpError(
          400,
          "This file is too large for the preview. Inspect it at the source path before importing.",
        );
      return { name: asset.name, file, files: asset.files, content: bytes.toString("utf8") };
    },
    async registerContexts(
      engine: SkillsManagerProcess,
      contexts: Array<{ id: string; path: string; name?: string; hostId?: string }>,
    ) {
      registrations = registrations
        .catch(() => {})
        .then(async () => {
          const mapPath = join(options.dataDir, "library", "skills-manager-contexts.json");
          const mapping: Record<string, string> = existsSync(mapPath)
            ? JSON.parse(readFileSync(mapPath, "utf8"))
            : {};
          const pending = contexts.filter(
            (context) =>
              (!context.hostId || context.hostId === options.hostId) &&
              !mapping[context.id] &&
              existsSync(context.path),
          );
          if (!pending.length) return;
          const projects = (await engine.invoke("get_projects")) as Array<{
            id: string;
            path: string;
          }>;
          let changed = false;
          for (const context of pending) {
            if (
              (context.hostId && context.hostId !== options.hostId) ||
              mapping[context.id] ||
              !existsSync(context.path)
            )
              continue;
            const found = projects.find((p) => p.path === context.path);
            const id = found?.id ?? randomUUID();
            if (!found)
              await engine.invoke("__register_project", {
                id,
                path: context.path,
                name: context.name ?? context.path.split("/").at(-1) ?? context.id,
              });
            projects.push({ id, path: context.path });
            mapping[context.id] = id;
            changed = true;
          }
          if (changed) {
            mkdirSync(join(options.dataDir, "library"), { recursive: true });
            writeFileSync(mapPath + ".tmp", JSON.stringify(mapping), { mode: 0o600 });
            renameSync(mapPath + ".tmp", mapPath);
          }
        });
      await registrations;
    },
    async adopt(engine: SkillsManagerProcess, revision: string) {
      if (refresh) await refresh;
      if (revision !== preview().revision)
        throw httpError(409, "Existing Library skills changed. Review the import again.");
      const backup = join(
        options.dataDir,
        "library",
        `skills-manager-migration-${Date.now()}.json`,
      );
      mkdirSync(join(options.dataDir, "library"), { recursive: true });
      writeFileSync(backup, JSON.stringify({ assets: legacy(), index: read() }), { mode: 0o600 });
      migration ??= (async () => {
        const entries = read();
        let sources = (await engine.invoke("__catalog")) as Source[];
        for (const asset of listManagedSkills(options.db).filter(
          (asset) =>
            asset.ownerHostId === options.hostId &&
            !asset.id.startsWith("skm-") &&
            !entries[asset.id],
        )) {
          const legacyPath = managedSkillAssetPath(options.dataDir, asset.id);
          if (!existsSync(join(legacyPath, "SKILL.md")))
            throw httpError(409, `Restore SKILL.md for ${asset.name} before importing it.`);
          let source = sources.find((source) => source.source_ref === legacyPath);
          if (!source) {
            await engine.invoke("install_local", { sourcePath: legacyPath, name: asset.name });
            sources = (await engine.invoke("__catalog")) as Source[];
            source = sources.find((source) => source.source_ref === legacyPath);
          }
          if (!source) throw new Error(`Could not retain the Library reference for ${asset.name}.`);
          const identical =
            directorySha(legacyPath) === directorySha(source.central_path) &&
            asset.files.every(
              (file) =>
                existsSync(join(source!.central_path, file)) &&
                readFileSync(join(legacyPath, file)).equals(
                  readFileSync(join(source!.central_path, file)),
                ),
            );
          if (!identical)
            throw new Error(
              `The imported content of ${asset.name} differs. Its existing Library copy was retained.`,
            );
          entries[asset.id] = {
            path: source.central_path,
            upstreamId: source.id,
            baseline: directorySha(source.central_path),
            revision: asset.revision === directorySha(legacyPath) ? asset.revision : undefined,
          };
          save(entries);
        }
      })().finally(() => {
        migration = undefined;
      });
      await migration;
      return { backup };
    },
    async refresh(engine: SkillsManagerProcess): Promise<void> {
      if (migration) await migration;
      if (refresh) {
        await refresh;
        return this.refresh(engine);
      }
      refresh = update(engine);
      try {
        await refresh;
      } finally {
        refresh = undefined;
      }
    },
  };
}
