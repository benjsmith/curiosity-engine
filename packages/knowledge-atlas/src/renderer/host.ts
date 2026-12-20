/**
 * Host sizing for the Atlas canvas.
 *
 * Embedded panes (Switchbay, parked wiki-view canvases) often report
 * 0×0 for a frame while layout settles. The minimap paints into its
 * own fixed-size bitmap, so a collapsed main canvas looks like "layout
 * loaded, graph missing". Keep the last usable viewport and never
 * allocate a 0-sized backing store.
 */

import type { LayoutPoint } from "../core/types.ts";

export type ViewportSize = { width: number; height: number };

export const FALLBACK_VIEWPORT: ViewportSize = { width: 800, height: 600 };

/** Upper bound used when allocating the canvas backing store. */
export const MAX_CANVAS_DIM = 8192;
export const MAX_CANVAS_AREA = 8192 * 8192;

/** Overview scales shrink Classic radii below a CSS pixel; keep a mark. */
export const MIN_NODE_PAINT_RADIUS = 0.65;

export function readHostViewport(
  host: { clientWidth: number; clientHeight: number },
  previous?: ViewportSize,
): ViewportSize {
  const width = host.clientWidth;
  const height = host.clientHeight;
  if (width > 0 && height > 0) return { width, height };
  if (previous && previous.width > 0 && previous.height > 0) {
    return { width: previous.width, height: previous.height };
  }
  return { ...FALLBACK_VIEWPORT };
}

export function isUsableViewport(viewport: ViewportSize): boolean {
  return viewport.width > 0 && viewport.height > 0;
}

/**
 * Backing-store size for a CSS viewport. Clamps dimensions and area to
 * MAX_CANVAS_DIM / MAX_CANVAS_AREA and returns the transform scale that
 * still maps one CSS pixel onto the visible canvas.
 */
export function canvasBackingStore(
  cssWidth: number,
  cssHeight: number,
  dpr: number,
): { bufW: number; bufH: number; scaleX: number; scaleY: number } {
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  const cssW = Math.max(1, cssWidth);
  const cssH = Math.max(1, cssHeight);
  let bufW = Math.max(1, Math.round(cssW * safeDpr));
  let bufH = Math.max(1, Math.round(cssH * safeDpr));
  const dimScale = Math.min(1, MAX_CANVAS_DIM / bufW, MAX_CANVAS_DIM / bufH);
  const area = bufW * bufH;
  const areaScale = area > MAX_CANVAS_AREA ? Math.sqrt(MAX_CANVAS_AREA / area) : 1;
  const k = Math.min(dimScale, areaScale);
  if (k < 1) {
    bufW = Math.max(1, Math.floor(bufW * k));
    bufH = Math.max(1, Math.floor(bufH * k));
  }
  return {
    bufW,
    bufH,
    scaleX: bufW / cssW,
    scaleY: bufH / cssH,
  };
}

export function paintNodeRadius(radius: number): number {
  if (!Number.isFinite(radius) || radius <= 0) return 0;
  return Math.max(radius, MIN_NODE_PAINT_RADIUS);
}

export function finitePoint(p: LayoutPoint | null | undefined): p is LayoutPoint {
  return Boolean(
    p && Number.isFinite(p.x) && Number.isFinite(p.y) && Number.isFinite(p.r),
  );
}
