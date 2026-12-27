import {
  MINIMUM_TERMINAL_CONTRAST_RATIO,
  terminalTheme,
  type TerminalColorScheme,
} from "../terminalAppearance";
import type { GhosttyColor, GhosttyTheme } from "./core";

function rgb(hex: string): GhosttyColor {
  const value = Number.parseInt(hex.slice(1), 16);
  return { r: (value >>> 16) & 255, g: (value >>> 8) & 255, b: value & 255 };
}

export function ghosttyTheme(scheme: TerminalColorScheme): GhosttyTheme {
  const theme = terminalTheme(scheme);
  return {
    foreground: rgb(theme.foreground),
    background: rgb(theme.background),
    cursor: rgb(theme.cursor),
    selectionBackground: theme.selectionBackground,
    minimumContrastRatio: MINIMUM_TERMINAL_CONTRAST_RATIO,
  };
}
