/**
 * Node painting for the Canvas 2D renderer. Marks are flushed in short
 * batches so a large overview does not build one enormous path.
 */

import { typeColour } from "./theme.ts";
import type { LayoutPoint } from "../core/types.ts";
import type { Frame } from "./types.ts";
import { paintNodeRadius } from "./host.ts";

export const NODE_ARC_BATCH = 64;

export type NodeMark = { x: number; y: number; r: number };

export function pathMarks(
  ctx: CanvasRenderingContext2D,
  marks: readonly NodeMark[],
  paint: "fill" | "stroke",
  batch = NODE_ARC_BATCH,
): void {
  for (let i = 0; i < marks.length; i += batch) {
    ctx.beginPath();
    const end = Math.min(marks.length, i + batch);
    for (let j = i; j < end; j++) {
      const m = marks[j];
      ctx.moveTo(m.x + m.r, m.y);
      ctx.arc(m.x, m.y, m.r, 0, Math.PI * 2);
    }
    if (paint === "fill") ctx.fill();
    else ctx.stroke();
  }
}

export function paintNodes(
  ctx: CanvasRenderingContext2D,
  frame: Frame,
  positions: Map<string, LayoutPoint>,
  T: Frame["theme"]["tokens"],
): void {
  const coreByColour = new Map<string, NodeMark[]>();
  const unclassified: NodeMark[] = [];
  const boundary: Array<NodeMark & { colour: string }> = [];
  const decorated: Array<{
    n: Frame["scene"]["nodes"][number];
    p: LayoutPoint;
    r: number;
    colour: string;
  }> = [];

  for (const n of frame.scene.nodes) {
    const p = positions.get(n.id);
    if (!p || p.r <= 0) continue;
    const r = paintNodeRadius(p.r);
    if (r <= 0) continue;
    const colour = typeColour(n.item.type, frame.theme);
    const inBoundary = Boolean(n.shell || frame.layout.boundaryIds?.has(n.id));
    const decoratedNode =
      n.role === "focus" ||
      n.role === "bridge" ||
      frame.selection.has(n.id) ||
      frame.pinned.has(n.id) ||
      frame.hoverId === n.id;
    if (decoratedNode) {
      decorated.push({ n, p, r, colour });
      continue;
    }
    if (inBoundary) {
      boundary.push({ x: p.x, y: p.y, r, colour });
      continue;
    }
    if (n.item.type === "unclassified") {
      unclassified.push({ x: p.x, y: p.y, r });
      continue;
    }
    const list = coreByColour.get(colour) ?? [];
    list.push({ x: p.x, y: p.y, r });
    coreByColour.set(colour, list);
  }

  const fillMarks = (marks: NodeMark[], colour: string, alpha = 1) => {
    if (!marks.length) return;
    ctx.fillStyle = colour;
    ctx.globalAlpha = alpha;
    pathMarks(ctx, marks, "fill");
    ctx.globalAlpha = 1;
  };

  for (const [colour, marks] of coreByColour) fillMarks(marks, colour);
  fillMarks(unclassified, typeColour("unclassified", frame.theme));
  if (unclassified.length) {
    ctx.strokeStyle = "#000";
    ctx.lineWidth = 1.5;
    pathMarks(ctx, unclassified, "stroke");
  }

  const boundaryByColour = new Map<string, NodeMark[]>();
  for (const m of boundary) {
    const list = boundaryByColour.get(m.colour) ?? [];
    list.push(m);
    boundaryByColour.set(m.colour, list);
  }
  for (const [colour, marks] of boundaryByColour) {
    fillMarks(marks, colour, 0.18);
    ctx.strokeStyle = colour;
    ctx.lineWidth = 1.4;
    ctx.globalAlpha = 1;
    pathMarks(ctx, marks, "stroke");
  }

  for (const { n, p, r, colour } of decorated) {
    ctx.beginPath();
    ctx.arc(p.x, p.y, r, 0, Math.PI * 2);
    if (n.shell || frame.layout.boundaryIds?.has(n.id)) {
      ctx.fillStyle = colour;
      ctx.globalAlpha = 0.18;
      ctx.fill();
      ctx.globalAlpha = 1;
      ctx.strokeStyle = colour;
      ctx.lineWidth = 1.4;
      ctx.stroke();
    } else {
      ctx.fillStyle = colour;
      ctx.fill();
      if (n.item.type === "unclassified") {
        ctx.strokeStyle = "#000";
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    }
    const isFocus = n.role === "focus";
    const isSelected = frame.selection.has(n.id);
    const isPinned = frame.pinned.has(n.id);
    const isHover = frame.hoverId === n.id;
    if (isFocus || isSelected || isHover) {
      ctx.strokeStyle = T.accent;
      ctx.lineWidth = isFocus ? 2.5 : 1.8;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r + 3, 0, Math.PI * 2);
      ctx.stroke();
    }
    if (isPinned) {
      ctx.strokeStyle = T.text;
      ctx.setLineDash([2, 2]);
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r + 6, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
    if (n.role === "bridge") {
      ctx.strokeStyle = colour;
      ctx.setLineDash([3, 2]);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(p.x, p.y, r + 4, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
    }
  }
}
