import { MONO, SANS } from "./fonts";

// Central design tokens for the canvas surface (and, over time, the rest of the
// control UI). Values are plain strings so they drop straight into the inline
// `css()` template strings the components already use:
//
//   css(`color:${T.color.text}; font-family:${T.font.sans};`)
//
// Adoption is intentionally incremental — only the canvas components consume
// these today; other views keep their inline literals until they migrate. This
// is the single lever the rest of the reskin turns.

export const T = {
  font: {
    // Sans for everything a person reads; mono reserved for ids, code, tool
    // names and terminals.
    sans: SANS,
    mono: MONO,
  },
  // Type scale (px). Replaces the ad-hoc 8.5–11.5px canvas values with a small,
  // readable ramp.
  type: {
    title: "13.5px",
    body: "12.5px",
    meta: "11px",
    micro: "9.5px",
  },
  color: {
    // Surfaces — dark, but calmer than the old near-black terminal look.
    bg: "#0c0d10",
    bgRaised: "#141519",
    panel: "#141519",
    panelSolid: "#101114",
    border: "#26262d",
    borderStrong: "#33343d",
    // Text.
    text: "#ECECEF",
    textMuted: "#9b9ba6",
    textFaint: "#6f6f78",
    // Accents — canonical source; `visual-metadata.ts` re-exports these so
    // status/tool colors stay single-sourced.
    green: "#3fb950",
    amber: "#e3a008",
    blue: "#4493f8",
    red: "#f85149",
    gray: "#8b8b95",
    violet: "#a371f7",
  },
  space: { xs: "4px", sm: "8px", md: "12px", lg: "16px", xl: "24px" },
  radius: { sm: "6px", md: "8px", lg: "12px", pill: "999px" },
} as const;
