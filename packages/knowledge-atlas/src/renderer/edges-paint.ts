/**
 * Edge painting for the Canvas 2D renderer. Strokes are flushed in
 * short batches; highlight strokes paint after the resting graph.
 */

import type { LayoutPoint } from "../core/types.ts";
import type { Frame } from "./types.ts";
import { classifyEdgeDraw, edgeStroke, type EdgeMode } from "./edges.ts";

export const EDGE_SEGMENT_BATCH = 128;

type Segment = { x1: number; y1: number; x2: number; y2: number };

type Bucket = {
  stroke: string;
  alpha: number;
  width: number;
  dash: number[];
  segs: Segment[];
};

function flushBucket(ctx: CanvasRenderingContext2D, bucket: Bucket): void {
  if (!bucket.segs.length) return;
  ctx.strokeStyle = bucket.stroke;
  ctx.globalAlpha = bucket.alpha;
  ctx.lineWidth = bucket.width;
  ctx.setLineDash(bucket.dash);
  for (let i = 0; i < bucket.segs.length; i += EDGE_SEGMENT_BATCH) {
    ctx.beginPath();
    const end = Math.min(bucket.segs.length, i + EDGE_SEGMENT_BATCH);
    for (let j = i; j < end; j++) {
      const s = bucket.segs[j];
      ctx.moveTo(s.x1, s.y1);
      ctx.lineTo(s.x2, s.y2);
    }
    ctx.stroke();
  }
}

export function strokeEdges(
  ctx: CanvasRenderingContext2D,
  frame: Frame,
  positions: Map<string, LayoutPoint>,
  edgeMode: EdgeMode,
  edgeCount: number,
  edgeBudget: number,
  line: string,
  accent: string,
): void {
  const buckets = new Map<string, Bucket>();
  const highlightBuckets = new Map<string, Bucket>();

  for (const e of frame.scene.edges) {
    const kind = classifyEdgeDraw(e, edgeMode, {
      hoverId: frame.hoverId,
      selection: frame.selection,
      edgeCount,
      budget: edgeBudget,
    });
    if (kind === "skip") continue;
    const s = positions.get(e.source);
    const t = positions.get(e.target);
    if (!s || !t) continue;
    const highlighted = kind === "highlight";
    const stroke = edgeStroke(e, highlighted, line, accent);
    const alpha = (highlighted ? 0.9 : 0.35) * (e.confidence ?? 1);
    const width = highlighted ? 1.4 : 1;
    const dash = e.type === "depicts" ? [3, 3] : e.type === "co-cited" ? [1.5, 3] : [];
    const key = `${stroke}|${alpha}|${width}|${dash.join(",")}`;
    const target = highlighted ? highlightBuckets : buckets;
    const bucket = target.get(key) ?? { stroke, alpha, width, dash, segs: [] };
    bucket.segs.push({ x1: s.x, y1: s.y, x2: t.x, y2: t.y });
    target.set(key, bucket);
  }
  for (const bucket of buckets.values()) flushBucket(ctx, bucket);
  for (const bucket of highlightBuckets.values()) flushBucket(ctx, bucket);
  ctx.setLineDash([]);
  ctx.globalAlpha = 1;
}
