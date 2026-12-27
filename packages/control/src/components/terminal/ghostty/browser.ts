export const SELECTION_MULTI_CLICK_INTERVAL_MS = 500;

export function isMacPlatform(platform: string): boolean {
  return /mac|iphone|ipad|ipod/i.test(platform);
}

let fontProbe: CanvasRenderingContext2D | null | undefined;

export function isMonospaceFamily(family: string): boolean {
  try {
    fontProbe ??= document.createElement("canvas").getContext("2d");
    if (!fontProbe) return true;
    for (const variant of ["normal 400", "normal 700", "italic 400", "italic 700"]) {
      fontProbe.font = `${variant} 32px ${family}, monospace`;
      const widths = ["i", "M", "W", "0", "@", "#", ".", " "].map(
        (glyph) => fontProbe!.measureText(glyph).width,
      );
      if (widths.some((width) => Math.abs(width - widths[0]!) >= 0.01)) return false;
    }
  } catch {
    // Font probing is best-effort; the terminal still has a monospace fallback.
  }
  return true;
}
