import type React from "react";

// Parse a CSS declaration string into a React style object. Hyphenated
// properties (incl. -webkit-*) become camelCase; values pass through verbatim.
export function css(s: string): React.CSSProperties {
  const out: Record<string, string> = {};
  for (const decl of s.split(";")) {
    const i = decl.indexOf(":");
    if (i < 0) continue;
    const prop = decl.slice(0, i).trim();
    if (!prop) continue;
    const val = decl.slice(i + 1).trim();
    const key = prop.replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase());
    out[key] = val;
  }
  return out as React.CSSProperties;
}
