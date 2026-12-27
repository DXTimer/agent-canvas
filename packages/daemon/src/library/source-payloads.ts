import { httpError } from "../http";
import { portableMcpPayload, type McpPayload } from "./mcp-portable-payload";
import type { McpDefinitionWithRawConfigs } from "./records";
import { skillPayloadFromLocation, type SkillLocation, type SkillPayload } from "./local-discovery";
import { slugId } from "./skill-files";

export function sourceSkillPayload({
  skillId,
  provided,
  sourceVariantId,
  discoverLocalSkills,
}: {
  skillId: string;
  provided?: SkillPayload;
  sourceVariantId?: string;
  discoverLocalSkills: () => SkillLocation[];
}) {
  if (provided) return provided;
  const locations = discoverLocalSkills().filter((skill) => slugId(skill.name) === skillId);
  if (!locations.length) throw httpError(404, `Unknown skill: ${skillId}`);
  const source = sourceVariantId
    ? locations.find((location) => location.id === sourceVariantId)
    : locations[0];
  if (!source) throw httpError(404, `Unknown skill source variant: ${sourceVariantId}`);
  return skillPayloadFromLocation(source);
}

export function sourceMcpPayload({
  mcpId,
  provided,
  getDefinition,
}: {
  mcpId: string;
  provided?: McpPayload;
  getDefinition: (definitionId: string) => McpDefinitionWithRawConfigs | undefined;
}) {
  if (provided) {
    if (provided.definition.id !== mcpId) {
      throw httpError(400, "Portable MCP payload does not match the requested definition.");
    }
    return provided;
  }
  const definition = getDefinition(mcpId);
  if (!definition) throw httpError(404, `Unknown MCP server: ${mcpId}`);
  return portableMcpPayload(definition);
}
