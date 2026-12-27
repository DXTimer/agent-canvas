/* Skills + MCP library — fallback client-side model for the Library view.
 *
 * The daemon owns the live registry. These seeds remain as a design-time and
 * offline fallback so the Library view still renders if the daemon is down.
 */
import type {
  AgentHarness,
  LibraryMachine,
  LibraryMachineStatus,
  LibraryMcp,
  LibraryNodeState,
  LibraryPlugin,
  LibraryPreset,
  LibrarySkill,
  LibrarySource,
} from "@agent-canvas/shared";

export type Harness = AgentHarness;
export type NodeState = LibraryNodeState;

export interface HarnessMeta {
  mark: string;
  name: string;
  color: string;
  tint: string;
  line: string;
}

export const harnessMeta: Record<Harness, HarnessMeta> = {
  claude: { mark: "cc", name: "Claude Code", color: "#d98a4f", tint: "rgba(217,138,79,.14)", line: "rgba(217,138,79,.4)" },
  codex: { mark: "cx", name: "Codex", color: "#7aa7e0", tint: "rgba(122,167,224,.14)", line: "rgba(122,167,224,.4)" },
  gemini: { mark: "gm", name: "Gemini", color: "#a371f7", tint: "rgba(163,113,247,.14)", line: "rgba(163,113,247,.4)" },
  cursor: { mark: "cu", name: "Cursor", color: "#7fd4c8", tint: "rgba(127,212,200,.14)", line: "rgba(127,212,200,.4)" },
};

export const sourceMeta: Record<LibrarySource, { label: string }> = {
  github: { label: "github" },
  local: { label: "local" },
  marketplace: { label: "marketplace" },
};

export type LibMachineStatus = LibraryMachineStatus;
export type LibMachine = LibraryMachine;

/** The library's own representative node fleet (ported from the design). */
export const libMachines: LibMachine[] = [
  { id: "mac-mini-01", status: "live" },
  { id: "studio-imac", status: "live" },
  { id: "mac-mini-02", status: "live" },
  { id: "pi-04", status: "flaky" },
  { id: "nuc-01", status: "offline" },
  { id: "pi-05", status: "new" },
];

export const libNodes: string[] = libMachines.map((machine) => machine.id);

export type Skill = LibrarySkill;
export type Mcp = LibraryMcp;
export type Preset = LibraryPreset;
export type Plugin = LibraryPlugin;
export { seedMcps } from "./library-mcp-seeds";
export { seedSkills } from "./library-skill-seeds";

export function seedPresets(): Preset[] {
  return [];
}

export function seedPlugins(): Plugin[] {
  return [
    {
      id: "office-toolkit",
      name: "office-toolkit",
      source: "marketplace",
      repo: "mcp-registry",
      version: "3.2.0",
      desc: "Document generation bundle — decks, docs and sheets.",
      skills: ["pptx-export", "docx-export", "xlsx-export"],
      mcps: [],
      installed: true,
    },
    {
      id: "observability",
      name: "observability",
      source: "github",
      repo: "acme/plugins",
      version: "1.0.0",
      desc: "Monitoring and alerting for shipped agents.",
      skills: ["log-triage"],
      mcps: ["sentry"],
      installed: true,
    },
    {
      id: "browser-suite",
      name: "browser-suite",
      source: "marketplace",
      repo: "mcp-registry",
      version: "2.4.0",
      desc: "Headless browsing, scraping and visual diffing.",
      skills: ["web-scraper", "screenshot-diff"],
      mcps: ["playwright"],
      installed: false,
    },
  ];
}
