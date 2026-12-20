import { describe, expect, it } from "vitest";
import { resolvableLinks } from "../src/core/layout/links.ts";

describe("resolvableLinks", () => {
  it("drops dangling endpoints and keeps input order", () => {
    const ids = new Set(["a", "b", "c"]);
    const edges = [
      { source: "a", target: "b", type: "wikilink" },
      { source: "b", target: "missing", type: "wikilink" },
      { source: "c", target: "a", type: "related" },
      { source: "ghost", target: "a", type: "wikilink" },
    ];
    expect(resolvableLinks(ids, edges)).toEqual([
      { source: "a", target: "b", type: "wikilink" },
      { source: "c", target: "a", type: "related" },
    ]);
  });

  it("filters 100k edges over 50k nodes in well under a second", () => {
    const nodeIds = new Set<string>();
    for (let i = 0; i < 50_000; i++) nodeIds.add(`n${i}`);
    const edges = [];
    for (let i = 0; i < 100_000; i++) {
      edges.push({
        source: `n${i % 50_000}`,
        target: i % 17 === 0 ? "missing" : `n${(i * 7) % 50_000}`,
      });
    }
    const started = performance.now();
    const kept = resolvableLinks(nodeIds, edges);
    const elapsed = performance.now() - started;
    expect(kept.length).toBe(100_000 - Math.ceil(100_000 / 17));
    expect(kept[0]).toEqual({ source: "n1", target: "n7" });
    expect(kept.every((e) => e.target !== "missing")).toBe(true);
    expect(elapsed).toBeLessThan(1000);
  });
});
