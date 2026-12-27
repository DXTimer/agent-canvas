import type { CanvasPagePoint } from "./types";

export type CanvasPageCoordinateAdapter = {
  screenToPage(point: CanvasPagePoint): CanvasPagePoint;
  viewportCenterPage(): CanvasPagePoint;
};

export function placementFromClientPoint(
  point: { clientX: number; clientY: number },
  adapter: CanvasPageCoordinateAdapter,
): CanvasPagePoint {
  return finitePoint(adapter.screenToPage({ x: point.clientX, y: point.clientY }));
}

export function placementFromViewportCenter(adapter: CanvasPageCoordinateAdapter): CanvasPagePoint {
  return finitePoint(adapter.viewportCenterPage());
}

export function createCanvasPageCoordinateAdapter(input: {
  screenToPage(point: CanvasPagePoint): CanvasPagePoint;
  viewportScreenBounds(): { x: number; y: number; width: number; height: number };
}): CanvasPageCoordinateAdapter {
  return {
    screenToPage: (point) => finitePoint(input.screenToPage(point)),
    viewportCenterPage: () => {
      const bounds = input.viewportScreenBounds();
      if (
        !Number.isFinite(bounds.x) ||
        !Number.isFinite(bounds.y) ||
        !Number.isFinite(bounds.width) ||
        !Number.isFinite(bounds.height)
      ) {
        throw new Error("Canvas viewport bounds must be finite.");
      }
      return finitePoint(
        input.screenToPage({
          x: bounds.x + bounds.width / 2,
          y: bounds.y + bounds.height / 2,
        }),
      );
    },
  };
}

function finitePoint(point: CanvasPagePoint) {
  if (!Number.isFinite(point.x) || !Number.isFinite(point.y)) {
    throw new Error("Canvas page coordinates must be finite.");
  }
  return { x: point.x, y: point.y };
}
