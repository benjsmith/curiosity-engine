import { describe, expect, it } from "vitest";
import { CanvasRenderer } from "../src/renderer/canvas.ts";
import { MIN_NODE_PAINT_RADIUS } from "../src/renderer/host.ts";
import { EDGE_SEGMENT_BATCH } from "../src/renderer/edges-paint.ts";
import { NODE_ARC_BATCH } from "../src/renderer/nodes-paint.ts";
import { resolveTheme } from "../src/renderer/theme.ts";
import type { Frame } from "../src/renderer/types.ts";
import type { LayoutPoint, RenderNode, SceneData } from "../src/core/types.ts";

type ArcCall = { x: number; y: number; r: number };
type PathBatch = { arcs: number; segments: number };

function fakeCanvas() {
  const contexts: FakeCtx[] = [];
  const canvas = {
    width: 300,
    height: 150,
    getContext(kind: string) {
      if (kind !== "2d") return null;
      const ctx = new FakeCtx();
      contexts.push(ctx);
      return ctx as unknown as CanvasRenderingContext2D;
    },
  };
  return { canvas: canvas as unknown as HTMLCanvasElement, contexts };
}

class FakeCtx {
  globalAlpha = 1;
  fillStyle = "";
  strokeStyle = "";
  lineWidth = 1;
  font = "";
  textAlign = "left";
  textBaseline = "alphabetic";
  lineCap = "butt";
  dash: number[] = [];
  arcs: ArcCall[] = [];
  batches: PathBatch[] = [];
  calls: Array<{ op: string; args: unknown[] }> = [];
  private current: PathBatch = { arcs: 0, segments: 0 };
  private open = false;

  private record(op: string, args: unknown[]) {
    this.calls.push({ op, args });
  }

  setTransform(...args: unknown[]) { this.record("setTransform", args); }
  save() { this.record("save", []); }
  restore() { this.record("restore", []); }
  translate(...args: unknown[]) { this.record("translate", args); }
  scale(...args: unknown[]) { this.record("scale", args); }
  rotate(...args: unknown[]) { this.record("rotate", args); }
  fillRect(...args: unknown[]) { this.record("fillRect", args); }
  rect(...args: unknown[]) { this.record("rect", args); }
  closePath() { this.record("closePath", []); }
  fillText(...args: unknown[]) { this.record("fillText", args); }
  measureText(text: string) { return { width: text.length * 6 }; }
  ellipse(...args: unknown[]) { this.record("ellipse", args); }
  roundRect(...args: unknown[]) { this.record("roundRect", args); }
  setLineDash(dash: number[]) {
    this.dash = [...dash];
    this.record("setLineDash", [dash]);
  }
  getLineDash() { return [...this.dash]; }

  beginPath() {
    this.open = true;
    this.current = { arcs: 0, segments: 0 };
    this.record("beginPath", []);
  }
  moveTo(...args: unknown[]) { this.record("moveTo", args); }
  lineTo(...args: unknown[]) {
    if (this.open) this.current.segments++;
    this.record("lineTo", args);
  }
  arc(x: number, y: number, r: number, ...rest: unknown[]) {
    this.arcs.push({ x, y, r });
    if (this.open) this.current.arcs++;
    this.record("arc", [x, y, r, ...rest]);
  }
  fill(...args: unknown[]) {
    if (this.open) this.batches.push({ ...this.current });
    this.open = false;
    this.record("fill", args);
  }
  stroke() {
    if (this.open) this.batches.push({ ...this.current });
    this.open = false;
    this.record("stroke", []);
  }
}

function node(id: string, role: RenderNode["role"] = "context", type = "concept"): RenderNode {
  return {
    id,
    role,
    score: 1,
    item: { id, type, title: id, meta: {} },
  };
}

function frameFor(opts: {
  nodes: RenderNode[];
  edges?: SceneData["edges"];
  positions: Map<string, LayoutPoint>;
  selection?: string[];
  pinned?: string[];
  hoverId?: string | null;
  viewport?: { width: number; height: number };
}): Frame {
  const scene: SceneData = {
    nodes: opts.nodes,
    aggregates: [],
    edges: opts.edges ?? [],
    bundles: [],
    horizon: [],
    landmarks: [],
  };
  return {
    scene,
    layout: { positions: opts.positions, displacement: 0 },
    progress: 1,
    camera: { x: 0, y: 0, scale: 1 },
    viewport: opts.viewport ?? { width: 800, height: 600 },
    dpr: 1,
    theme: resolveTheme(undefined, { concept: "#38a6a5", entity: "#0f8554" }, "dark"),
    hoverId: opts.hoverId ?? null,
    selection: new Set(opts.selection ?? []),
    pinned: new Set(opts.pinned ?? []),
    maxLabels: 0,
    showHorizonRing: false,
    edgeMode: "on",
    labelMode: "off",
  };
}

describe("CanvasRenderer paint contract", () => {
  it("draws overview marks at the minimum radius and batches arcs and segments", () => {
    const { canvas, contexts } = fakeCanvas();
    const renderer = new CanvasRenderer();
    renderer.mount(canvas);

    const nodes: RenderNode[] = [];
    const positions = new Map<string, LayoutPoint>();
    const edges: SceneData["edges"] = [];
    for (let i = 0; i < 130; i++) {
      const id = `n${i}`;
      nodes.push(node(id));
      positions.set(id, { x: (i % 20) * 8, y: Math.floor(i / 20) * 8, r: 0.2 });
      if (i > 0) edges.push({ source: `n${i - 1}`, target: id, type: "wikilink", priority: 5 });
    }
    nodes.push(node("focus", "focus"));
    positions.set("focus", { x: 0, y: 0, r: 6 });
    nodes.push(node("sel"));
    positions.set("sel", { x: 20, y: 0, r: 5 });
    nodes.push(node("hov"));
    positions.set("hov", { x: 40, y: 0, r: 5 });
    nodes.push(node("pin"));
    positions.set("pin", { x: 60, y: 0, r: 5 });
    nodes.push(node("br", "bridge"));
    positions.set("br", { x: 80, y: 0, r: 5 });
    nodes.push(node("nan"));
    positions.set("nan", { x: Number.NaN, y: 0, r: 4 });

    renderer.render(frameFor({
      nodes,
      edges,
      positions,
      selection: ["sel"],
      pinned: ["pin"],
      hoverId: "hov",
    }));

    const ctx = contexts.at(-1)!;
    expect(ctx.arcs.length).toBeGreaterThan(130);
    for (const arc of ctx.arcs) {
      expect(Number.isFinite(arc.x)).toBe(true);
      expect(Number.isFinite(arc.y)).toBe(true);
      expect(Number.isFinite(arc.r)).toBe(true);
      expect(arc.r).toBeGreaterThanOrEqual(MIN_NODE_PAINT_RADIUS);
    }
    expect(ctx.arcs.filter((a) => a.r === MIN_NODE_PAINT_RADIUS).length).toBe(130);
    expect(ctx.arcs.some((a) => a.r === 6)).toBe(true);

    for (const batch of ctx.batches) {
      expect(batch.arcs).toBeLessThanOrEqual(NODE_ARC_BATCH);
      expect(batch.segments).toBeLessThanOrEqual(EDGE_SEGMENT_BATCH);
    }
    const paintedArcs = ctx.batches.reduce((sum, b) => sum + b.arcs, 0);
    expect(paintedArcs).toBe(ctx.arcs.length);
    const paintedSegs = ctx.batches.reduce((sum, b) => sum + b.segments, 0);
    expect(paintedSegs).toBe(edges.length);

    expect(ctx.globalAlpha).toBe(1);
    expect(ctx.getLineDash()).toEqual([]);

    expect(ctx.calls.some((c) => c.op === "arc" && (c.args[2] as number) === 6 + 3)).toBe(true);
    expect(ctx.calls.some((c) => c.op === "arc" && (c.args[2] as number) === 5 + 3)).toBe(true);
    expect(ctx.calls.some((c) => c.op === "arc" && (c.args[2] as number) === 5 + 6)).toBe(true);
    expect(ctx.calls.some((c) => c.op === "arc" && (c.args[2] as number) === 5 + 4)).toBe(true);

    for (const call of ctx.calls) {
      for (const arg of call.args) {
        if (typeof arg === "number") expect(Number.isFinite(arg)).toBe(true);
      }
    }
  });

  it("reacquires the 2D context after a backing-store resize", () => {
    const { canvas, contexts } = fakeCanvas();
    const renderer = new CanvasRenderer();
    renderer.mount(canvas);
    expect(contexts).toHaveLength(1);

    const positions = new Map<string, LayoutPoint>([["a", { x: 0, y: 0, r: 4 }]]);
    renderer.render(frameFor({
      nodes: [node("a")],
      positions,
      viewport: { width: 800, height: 600 },
    }));
    expect(canvas.width).toBe(800);
    expect(canvas.height).toBe(600);
    expect(contexts.length).toBeGreaterThan(1);
    expect(contexts.at(-1)!.calls.some((c) => c.op === "fillRect")).toBe(true);
  });
});
