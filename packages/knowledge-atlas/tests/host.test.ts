import { describe, expect, it } from "vitest";
import {
  canvasBackingStore,
  MAX_CANVAS_AREA,
  MAX_CANVAS_DIM,
  MIN_NODE_PAINT_RADIUS,
  paintNodeRadius,
  readHostViewport,
} from "../src/renderer/host.ts";
import { GraphIndex } from "../src/core/graphindex.ts";
import { hybridLayout } from "../src/core/layout/hybrid.ts";
import { buildScene } from "../src/core/scene/builder.ts";
import { viewScaleToFit } from "../src/core/scene/shells.ts";
import { projectCamera } from "../src/interaction/camera.ts";
import { DEFAULT_LENS, LARGE_WIKI_PHYSICS } from "../src/core/types.ts";

describe("readHostViewport", () => {
  it("keeps the last usable size when the host collapses to 0×0", () => {
    expect(readHostViewport({ clientWidth: 0, clientHeight: 0 }, { width: 1280, height: 800 })).toEqual({
      width: 1280,
      height: 800,
    });
  });

  it("reads a live host size", () => {
    expect(readHostViewport({ clientWidth: 1440, clientHeight: 900 })).toEqual({
      width: 1440,
      height: 900,
    });
  });
});

describe("canvasBackingStore", () => {
  it("uses devicePixelRatio when the bitmap fits the clamp", () => {
    const backing = canvasBackingStore(1280, 800, 2);
    expect(backing).toEqual({ bufW: 2560, bufH: 1600, scaleX: 2, scaleY: 2 });
  });

  it("clamps an oversized Retina bitmap and keeps CSS mapping", () => {
    const backing = canvasBackingStore(6000, 4000, 2);
    expect(backing.bufW).toBeLessThanOrEqual(MAX_CANVAS_DIM);
    expect(backing.bufH).toBeLessThanOrEqual(MAX_CANVAS_DIM);
    expect(backing.bufW * backing.bufH).toBeLessThanOrEqual(MAX_CANVAS_AREA);
    expect(backing.scaleX).toBeCloseTo(backing.bufW / 6000, 8);
    expect(backing.scaleY).toBeCloseTo(backing.bufH / 4000, 8);
  });
});

describe("paintNodeRadius", () => {
  it("lifts sub-pixel overview marks to a drawable radius", () => {
    expect(paintNodeRadius(0.2)).toBe(MIN_NODE_PAINT_RADIUS);
    expect(paintNodeRadius(4)).toBe(4);
    expect(paintNodeRadius(0)).toBe(0);
    expect(paintNodeRadius(Number.NaN)).toBe(0);
  });
});

describe("large full-graph projection", () => {
  it("keeps every node finite and inside the viewport on a BioCure-scale field", () => {
    const n = 12_000;
    const viewport = { width: 1280, height: 800 };
    const g = new GraphIndex();
    for (let i = 0; i < n; i++) {
      g.addItem({
        id: `n${i}`,
        type: i % 2 ? "concept" : "entity",
        title: `node ${i}`,
        meta: { degree: 2 },
      });
    }
    for (let i = 0; i < n; i++) {
      g.addEdge(`n${i}`, `n${(i + 17) % n}`, "wikilink");
    }
    const scene = buildScene(
      g,
      {
        focusId: "n0",
        lens: DEFAULT_LENS,
        viewport,
        semanticScale: 2,
        coreCapacity: n,
        fullGraphCapacity: n,
        budget: {
          maxNodes: n,
          maxAggregates: 0,
          maxEdges: g.edges.length,
          maxBundles: 0,
          maxLabels: 0,
        },
      },
      42,
    );
    const positions = new Map(
      scene.nodes.map((node, i) => {
        const a = i * 2.399963229728653;
        const rho = 40 * Math.sqrt(n) * Math.sqrt((i + 0.5) / n);
        return [node.id, { x: Math.cos(a) * rho, y: Math.sin(a) * rho, r: 5.6 }] as const;
      }),
    );
    const layout = { positions, displacement: 0 };
    const camera = { x: 0, y: 0, scale: viewScaleToFit(n, viewport, n) };
    const projected = projectCamera(layout, scene, camera, false, 1, viewport, undefined, true);
    expect(projected.positions.size).toBe(n);
    let onScreen = 0;
    let drawable = 0;
    for (const p of projected.positions.values()) {
      expect(Number.isFinite(p.x)).toBe(true);
      expect(Number.isFinite(p.y)).toBe(true);
      expect(Number.isFinite(p.r)).toBe(true);
      expect(p.r).toBeGreaterThan(0);
      if (paintNodeRadius(p.r) >= MIN_NODE_PAINT_RADIUS) drawable++;
      if (Math.abs(p.x) <= viewport.width / 2 + 8 && Math.abs(p.y) <= viewport.height / 2 + 8) {
        onScreen++;
      }
    }
    expect(onScreen).toBe(n);
    expect(drawable).toBe(n);
    // Layout adapter still accepts the same scene; seeded previous skips
    // the force solve so this stays a projection contract, not a timer.
    const reused = hybridLayout.layout(scene, {
      viewport,
      seed: 42,
      previous: layout,
      physics: LARGE_WIKI_PHYSICS,
    });
    expect(reused.positions.size).toBe(n);
  });
});
