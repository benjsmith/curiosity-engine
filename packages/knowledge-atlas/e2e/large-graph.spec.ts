/**
 * Large-wiki paint smoke test, plus the collapsed-host regression.
 *
 * The 8k-node paint case is a smoke test: unfixed main also paints this
 * synthetic field when the host already has a real size. The collapse
 * case is the regression guard — main resizes the main canvas buffer to
 * 0×0 when the host is hidden, while this branch keeps the last buffer.
 */

import { expect, test } from "@playwright/test";
import { execSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const IIFE = path.join(PKG, "dist", "knowledge-atlas.iife.js");

test.beforeAll(() => {
  execSync("pnpm run build", { cwd: PKG, stdio: "inherit" });
  if (!fs.existsSync(IIFE)) throw new Error("IIFE bundle missing after build");
});

function makePayload(n: number) {
  const nodes = [];
  const pages: Record<string, unknown> = {};
  const edges = [];
  const types = ["concept", "entity", "fact", "note"];
  for (let i = 0; i < n; i++) {
    const id = `n${i}`;
    const type = types[i % types.length];
    nodes.push({ id, path: `${id}.md`, type, title: `node ${i}`, degree: 4 });
    pages[id] = { id, title: `node ${i}`, type, path: `${id}.md`, properties: {}, body_html: "" };
  }
  for (let i = 0; i < n; i++) {
    edges.push({ source: `n${i}`, target: `n${(i + 1) % n}`, type: "wikilink" });
    edges.push({ source: `n${i}`, target: `n${(i + 17) % n}`, type: "wikilink" });
  }
  return {
    workspace: "large-graph",
    generated_at: "2026-12-20T00:00:00Z",
    palette: { concept: "#38a6a5", entity: "#0f8554", fact: "#edad08", note: "#6f4070" },
    nodes,
    edges,
    pages,
  };
}

function seedPositions(n: number) {
  const out: Record<string, { x: number; y: number; r: number }> = {};
  const radius = 40 * Math.sqrt(n);
  for (let i = 0; i < n; i++) {
    const a = i * 2.399963229728653;
    const rho = radius * Math.sqrt((i + 0.5) / n);
    out[`n${i}`] = { x: Math.cos(a) * rho, y: Math.sin(a) * rho, r: 5.6 };
  }
  return out;
}

async function paintStats(page: import("@playwright/test").Page) {
  return page.evaluate(() => {
    const main = document.querySelector("#graph > canvas:not(.atlas-minimap)") as HTMLCanvasElement | null;
    const mini = document.querySelector(".atlas-minimap") as HTMLCanvasElement | null;
    const count = (canvas: HTMLCanvasElement | null) => {
      if (!canvas || canvas.width < 2 || canvas.height < 2) {
        return { bufW: canvas?.width ?? 0, bufH: canvas?.height ?? 0, nodeish: 0, edgeish: 0, samples: 0 };
      }
      const px = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
      let nodeish = 0;
      let edgeish = 0;
      let samples = 0;
      for (let i = 0; i < px.length; i += 16) {
        samples++;
        const r = px[i];
        const g = px[i + 1];
        const b = px[i + 2];
        const mx = Math.max(r, g, b);
        const mn = Math.min(r, g, b);
        if (mx - mn > 25 && mx > 40) nodeish++;
        // Theme line #3a3a46 at 0.35 alpha over #101014 lands near rgb(31,31,38).
        if (Math.abs(r - 31) < 10 && Math.abs(g - 31) < 10 && Math.abs(b - 38) < 12 && mx - mn < 12) {
          edgeish++;
        }
      }
      return { bufW: canvas.width, bufH: canvas.height, nodeish, edgeish, samples };
    };
    return { main: count(main), mini: count(mini) };
  });
}

test("smoke: large wiki paints nodes and edges on the main canvas", async ({ page }) => {
  test.setTimeout(90_000);
  const n = 8_000;
  await page.goto("/");
  await page.setContent(`
    <style>html,body,#graph{margin:0;width:100%;height:100%;background:#101014}#graph{position:relative}</style>
    <div id="graph"></div>
  `);
  await page.addScriptTag({ path: IIFE });
  await page.evaluate(
    ({ payload, n, seed }) => {
      (window as unknown as { KnowledgeAtlas: { mount: Function } }).KnowledgeAtlas.mount(
        document.getElementById("graph"),
        {
          data: payload,
          edgeMode: "on",
          config: {
            layout: "hybrid",
            corpusSize: n,
            coreCapacity: n,
            maxVisibleNodes: n,
            initialPositions: seed,
            budget: { maxNodes: n, maxAggregates: 0, maxEdges: payload.edges.length },
          },
        },
      );
    },
    { payload: makePayload(n), n, seed: seedPositions(n) },
  );

  await expect(page.locator("#graph > canvas:not(.atlas-minimap)")).toBeVisible();
  await expect(page.locator(".atlas-minimap")).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(async () => (await paintStats(page)).main.nodeish, { timeout: 20_000 })
    .toBeGreaterThan(2_000);
  const painted = await paintStats(page);
  expect(painted.main.bufW).toBeGreaterThan(100);
  expect(painted.main.bufH).toBeGreaterThan(100);
  expect(painted.main.nodeish).toBeGreaterThan(2_000);
  expect(painted.main.edgeish).toBeGreaterThan(200);
  expect(painted.mini.nodeish).toBeGreaterThan(200);
});

test("main canvas recovers after the host is briefly 0×0", async ({ page }) => {
  test.setTimeout(60_000);
  const n = 2_000;
  await page.goto("/");
  await page.setContent(`
    <style>html,body{margin:0;background:#101014}#graph{position:relative;width:0;height:0}</style>
    <div id="graph"></div>
  `);
  await page.addScriptTag({ path: IIFE });
  await page.evaluate(
    ({ payload, n, seed }) => {
      (window as unknown as { KnowledgeAtlas: { mount: Function } }).KnowledgeAtlas.mount(
        document.getElementById("graph"),
        {
          data: payload,
          edgeMode: "on",
          config: {
            layout: "hybrid",
            corpusSize: n,
            coreCapacity: n,
            maxVisibleNodes: n,
            initialPositions: seed,
            budget: { maxNodes: n, maxAggregates: 0, maxEdges: payload.edges.length },
          },
        },
      );
    },
    { payload: makePayload(n), n, seed: seedPositions(n) },
  );
  await expect(page.locator(".atlas-minimap")).toBeVisible({ timeout: 20_000 });
  await page.evaluate(() => {
    const graph = document.getElementById("graph")!;
    graph.style.width = "1100px";
    graph.style.height = "720px";
  });
  await expect
    .poll(async () => (await paintStats(page)).main.nodeish, { timeout: 15_000 })
    .toBeGreaterThan(500);
  const painted = await paintStats(page);
  expect(painted.main.bufW).toBeGreaterThan(100);
  expect(painted.main.edgeish).toBeGreaterThan(50);
});

test("collapsing a mounted host keeps the main canvas buffer", async ({ page }) => {
  test.setTimeout(60_000);
  const n = 400;
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/");
  await page.setContent(`
    <style>html,body,#graph{margin:0;width:100%;height:100%;background:#101014}#graph{position:relative}</style>
    <div id="graph"></div>
  `);
  await page.addScriptTag({ path: IIFE });
  await page.evaluate(
    ({ payload, n, seed }) => {
      (window as unknown as { KnowledgeAtlas: { mount: Function } }).KnowledgeAtlas.mount(
        document.getElementById("graph"),
        {
          data: payload,
          edgeMode: "on",
          config: {
            layout: "hybrid",
            corpusSize: n,
            coreCapacity: n,
            maxVisibleNodes: n,
            initialPositions: seed,
            budget: { maxNodes: n, maxAggregates: 0, maxEdges: payload.edges.length },
          },
        },
      );
    },
    { payload: makePayload(n), n, seed: seedPositions(n) },
  );
  await expect
    .poll(async () => (await paintStats(page)).main.nodeish, { timeout: 20_000 })
    .toBeGreaterThan(200);
  const before = await paintStats(page);
  expect(before.main.bufW).toBeGreaterThan(100);
  expect(before.main.bufH).toBeGreaterThan(100);

  await page.evaluate(() => {
    document.getElementById("graph")!.style.display = "none";
  });
  await page.waitForTimeout(300);
  const collapsed = await page.evaluate(() => {
    const main = document.querySelector("#graph > canvas:not(.atlas-minimap)") as HTMLCanvasElement;
    return { bufW: main.width, bufH: main.height };
  });
  expect(collapsed.bufW).toBeGreaterThan(100);
  expect(collapsed.bufH).toBeGreaterThan(100);

  await page.evaluate(() => {
    document.getElementById("graph")!.style.display = "block";
  });
  await expect
    .poll(async () => (await paintStats(page)).main.nodeish, { timeout: 15_000 })
    .toBeGreaterThan(200);
});
