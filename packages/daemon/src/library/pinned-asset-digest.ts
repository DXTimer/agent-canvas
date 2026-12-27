import { createHash } from "node:crypto";
import {
  canonicalWorkflowJson,
  type LibraryManagedSkill,
  type LibraryMcpDefinition,
} from "@agent-canvas/shared";
import type { SkillPayload } from "./local-discovery";

function digest(value: unknown) {
  return createHash("sha256").update(canonicalWorkflowJson(value)).digest("hex");
}

export function pinnedManagedSkillDigest(asset: LibraryManagedSkill, payload: SkillPayload) {
  return digest({
    id: asset.id,
    skillId: asset.skillId,
    name: asset.name,
    desc: asset.desc,
    revision: asset.revision,
    files: payload.files,
  });
}

export function pinnedMcpDefinitionDigest(definition: LibraryMcpDefinition) {
  return digest({
    id: definition.id,
    name: definition.name,
    desc: definition.desc,
    transport: definition.transport,
    source: definition.source,
    repo: definition.repo,
    version: definition.version,
    command: definition.command,
    args: definition.args,
    url: definition.url,
    env: definition.env,
    headers: definition.headers,
    templates: definition.templates,
    secretRequirements: definition.secretRequirements,
    secretReferences: definition.secretReferences,
    installCommand: definition.installCommand,
    discoveredFrom: definition.discoveredFrom,
  });
}
