/** Solid Unicode Block Elements are cell geometry, not font glyphs. */
export function isGeometricBlockElement(text: string): boolean {
  if (text.length !== 1) return false;
  const code = text.charCodeAt(0);
  return (code >= 0x2580 && code <= 0x2590) || (code >= 0x2594 && code <= 0x259f);
}

// Quadrant masks in Unicode order (U+2596–U+259F): TL=1, TR=2, BL=4, BR=8.
const QUADRANTS = [4, 8, 1, 13, 9, 7, 11, 2, 6, 14] as const;

export function fillCellRect(
  context: CanvasRenderingContext2D,
  left: number,
  top: number,
  width: number,
  height: number,
): void {
  const transform = context.getTransform();
  const x0 = Math.round(left * transform.a + transform.e);
  const y0 = Math.round(top * transform.d + transform.f);
  const x1 = Math.round((left + width) * transform.a + transform.e);
  const y1 = Math.round((top + height) * transform.d + transform.f);
  context.fillRect(
    (x0 - transform.e) / transform.a,
    (y0 - transform.f) / transform.d,
    (x1 - x0) / transform.a,
    (y1 - y0) / transform.d,
  );
}

export function drawBlockElement(
  context: CanvasRenderingContext2D,
  text: string,
  left: number,
  top: number,
  width: number,
  height: number,
): boolean {
  if (!isGeometricBlockElement(text)) return false;
  const code = text.charCodeAt(0);
  const transform = context.getTransform();
  // Shared boundaries must land on the same backing-store pixel at fractional
  // zoom and DPR. Separate antialiased glyphs/rectangles otherwise leave seams.
  const x = (fraction: number) =>
    (Math.round((left + width * fraction) * transform.a + transform.e) - transform.e) / transform.a;
  const y = (fraction: number) =>
    (Math.round((top + height * fraction) * transform.d + transform.f) - transform.f) / transform.d;
  const fill = (x0: number, y0: number, x1: number, y1: number) => {
    const startX = x(x0);
    const startY = y(y0);
    context.fillRect(startX, startY, x(x1) - startX, y(y1) - startY);
  };

  if (code === 0x2580) fill(0, 0, 1, 0.5);
  else if (code <= 0x2588) fill(0, 1 - (code - 0x2580) / 8, 1, 1);
  else if (code <= 0x258f) fill(0, 0, (0x2590 - code) / 8, 1);
  else if (code === 0x2590) fill(0.5, 0, 1, 1);
  else if (code === 0x2594) fill(0, 0, 1, 0.125);
  else if (code === 0x2595) fill(0.875, 0, 1, 1);
  else {
    const mask = QUADRANTS[code - 0x2596]!;
    for (let quadrant = 0; quadrant < 4; quadrant += 1) {
      if (!(mask & (1 << quadrant))) continue;
      const x0 = (quadrant % 2) / 2;
      const y0 = Math.floor(quadrant / 2) / 2;
      fill(x0, y0, x0 + 0.5, y0 + 0.5);
    }
  }
  return true;
}
