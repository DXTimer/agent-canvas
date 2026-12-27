import { T } from "../ui/theme";
import type { Status } from "./types";

// Accents are single-sourced from the shared theme so a color change lands in
// one place. Status/tool palettes below build on these.
export const FLEET_COLORS: Record<string, string> = {
  green: T.color.green,
  amber: T.color.amber,
  blue: T.color.blue,
  red: T.color.red,
  gray: T.color.gray,
  violet: T.color.violet,
};

export const STATUS_META: Record<
  Status,
  { short: string; label: string; color: string; glyph: string; anim: boolean }
> = {
  input: {
    short: "NEEDS INPUT",
    label: "NEEDS INPUT",
    color: FLEET_COLORS.amber,
    glyph: "●",
    anim: false,
  },
  review: {
    short: "REVIEW",
    label: "READY FOR REVIEW",
    color: FLEET_COLORS.green,
    glyph: "●",
    anim: false,
  },
  progress: {
    short: "WORKING",
    label: "IN PROGRESS",
    color: FLEET_COLORS.blue,
    glyph: "✳",
    anim: true,
  },
  idle: {
    short: "IDLE",
    label: "LIVE · IDLE",
    color: "#7aa7e0",
    glyph: "◦",
    anim: false,
  },
  stopped: {
    short: "STOPPED",
    label: "STOPPED",
    color: FLEET_COLORS.gray,
    glyph: "■",
    anim: false,
  },
  done: {
    short: "DONE",
    label: "DONE",
    color: FLEET_COLORS.green,
    glyph: "✓",
    anim: false,
  },
  down: {
    short: "DOWN",
    label: "DOWN",
    color: FLEET_COLORS.red,
    glyph: "●",
    anim: false,
  },
  unknown: {
    short: "UNKNOWN",
    label: "UNKNOWN",
    color: FLEET_COLORS.gray,
    glyph: "◌",
    anim: false,
  },
};

export const TOOL_COLORS: Record<string, string> = {
  claude: "#d98a4f",
  codex: "#7aa7e0",
  gemini: "#a371f7",
  cursor: "#7fd4c8",
  image: "#e08aa7",
};
