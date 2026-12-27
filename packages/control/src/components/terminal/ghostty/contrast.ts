import type { GhosttyColor } from "./core";

function luminance(color: GhosttyColor): number {
  const linear = (channel: number) => {
    const value = channel / 255;
    return value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * linear(color.r) + 0.7152 * linear(color.g) + 0.0722 * linear(color.b);
}

export function contrastRatio(a: GhosttyColor, b: GhosttyColor): number {
  const left = luminance(a);
  const right = luminance(b);
  return (Math.max(left, right) + 0.05) / (Math.min(left, right) + 0.05);
}

// Applied only to text after inverse/dim resolution. Indexed background colors
// (including Claude's black logo) must remain untouched. Bound the cache because
// a long-running true-color session can emit arbitrarily many color pairs.
const colors = new Map<number, { minimum: number; color: GhosttyColor }>();
export function readableForeground(
  foreground: GhosttyColor,
  background: GhosttyColor,
  minimum: number,
): GhosttyColor {
  if (minimum <= 1) return foreground;
  // Two RGB byte triples fit exactly in a 48-bit number. Avoid allocating a
  // long cache-key string for every cell in every terminal redraw.
  const rgb = (color: GhosttyColor) => color.r * 65_536 + color.g * 256 + color.b;
  const key = rgb(foreground) * 16_777_216 + rgb(background);
  const cached = colors.get(key);
  if (cached?.minimum === minimum) return cached.color;
  let result = foreground;
  if (contrastRatio(foreground, background) < minimum) {
    const endpoint = luminance(background) < 0.179 ? 255 : 0;
    let low = 0;
    let high = 1;
    const blend = (amount: number): GhosttyColor => ({
      r: Math.round(foreground.r + (endpoint - foreground.r) * amount),
      g: Math.round(foreground.g + (endpoint - foreground.g) * amount),
      b: Math.round(foreground.b + (endpoint - foreground.b) * amount),
    });
    for (let step = 0; step < 12; step += 1) {
      const middle = (low + high) / 2;
      if (contrastRatio(blend(middle), background) >= minimum) high = middle;
      else low = middle;
    }
    result = blend(high);
  }
  if (colors.size >= 4096) colors.clear();
  colors.set(key, { minimum, color: result });
  return result;
}
