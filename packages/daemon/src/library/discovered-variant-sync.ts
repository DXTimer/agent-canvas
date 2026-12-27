import type {
  LibraryMcpVariant,
  LibrarySkillTranslationLink,
  LibrarySkillVariant,
} from "@agent-canvas/shared";
import type { McpLocation } from "./mcp-config";
import type { SkillLocation } from "./local-discovery";
import { translationLinkStatus } from "./records";
import {
  mcpVariantFromLocation as mcpVariantFromLocationWithHost,
  skillVariantFromLocation,
} from "./variant-mappers";

export function discoveredSkillVariant(hostId: string, location: SkillLocation, seenAt: string) {
  return skillVariantFromLocation(hostId, location, seenAt);
}

export function discoveredMcpVariant(hostId: string, location: McpLocation, seenAt: string) {
  return mcpVariantFromLocationWithHost(hostId, location, seenAt);
}

export function upsertDiscoveredSkillVariants(
  hostId: string,
  locations: SkillLocation[],
  seenAt: string,
  persistVariant: (variant: LibrarySkillVariant) => void,
) {
  const variants = locations.map((location) => discoveredSkillVariant(hostId, location, seenAt));
  for (const variant of variants) persistVariant(variant);
  return variants;
}

export function upsertDiscoveredMcpVariants(
  hostId: string,
  locations: McpLocation[],
  seenAt: string,
  persistVariant: (variant: LibraryMcpVariant) => void,
) {
  const variants = locations.map((location) => discoveredMcpVariant(hostId, location, seenAt));
  for (const variant of variants) persistVariant(variant);
  return variants;
}

export function refreshSkillTranslationLinksForVariants(
  variants: LibrarySkillVariant[],
  links: LibrarySkillTranslationLink[],
  now: () => string,
  persistLink: (link: LibrarySkillTranslationLink) => void,
) {
  const variantsById = new Map(variants.map((variant) => [variant.id, variant]));
  const nextLinks: LibrarySkillTranslationLink[] = [];
  for (const link of links) {
    const status = translationLinkStatus(link, variantsById);
    const next = status === link.status ? link : { ...link, status, updatedAt: now() };
    if (next !== link) persistLink(next);
    nextLinks.push(next);
  }
  return nextLinks;
}
