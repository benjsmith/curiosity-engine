/**
 * IIFE entry for the Curiosity Engine wiki-view embedding (PLAN §14.4):
 * `window.KnowledgeAtlas.mount(container, { data, initialFocus, … })`
 * — framework-free, self-contained, vendorable next to d3.min.js.
 */

import { AtlasEngine } from "./core/engine.ts";
import { CanvasRenderer } from "./renderer/canvas.ts";
import { AtlasMinimap } from "./renderer/minimap.ts";
import { resolveTheme } from "./renderer/theme.ts";
import { isUsableViewport, readHostViewport } from "./renderer/host.ts";
import { CuriosityDataSource, type CEData } from "./datasources/curiosity.ts";
import { coreRadius, isFullGraphScene, populatedShellBands } from "./core/layout/hybrid.ts";
import { viewScaleToFit } from "./core/scene/shells.ts";
import { hybridLayout } from "./core/layout/hybrid.ts";
import { clampCameraScale, projectCamera, responsiveNodeScale, wheelZoomFactor } from "./interaction/camera.ts";
import {
  boundsFromPositions,
  computeAtlasCameraFit,
  computeFitTransform,
  type AtlasCamera,
  type FitBounds,
} from "./animation/replayCamera.ts";
import {
  clientRubberToScene,
  clientToScenePoint,
  defaultPartitionPolicyForType,
  idsInRubberBand,
  isRubberClick,
  normalizeRubberRect,
} from "./partition/rubberBand.ts";
import { boundaryHoverDelay, projectedBoundaryDepth } from "./interaction/hover.ts";
import { AggregateTooltip, LONG_PRESS_MS } from "./interaction/tooltip.ts";
import {
  LensTraversal,
  shellTotalsFromLayout,
  shellTotalsFromScene,
} from "./interaction/traversal.ts";
import type { MotionOverlay } from "./renderer/types.ts";
import { DEFAULT_PHYSICS, type AtlasConfig, type AtlasEvent, type AtlasPhysics, type LayoutResult } from "./core/types.ts";
import type { Camera } from "./renderer/types.ts";

export type MountOptions = {
  data: CEData;
  initialFocus?: string;
  config?: AtlasConfig;
  /** Label policy (classic parity): auto (default) / on / off. */
  labelMode?: "auto" | "on" | "off";
  /** Types whose labels are eligible; null/undefined = all types. */
  labelTypes?: readonly string[] | null;
  /**
   * Edge stroke policy (mirrors labels): auto (default, sparse on large)
   * / on (full draw) / off (highlights only). Drawing-only.
   */
  edgeMode?: "auto" | "on" | "off";
  onOpenItem?: (id: string) => void;
  onEvent?: (event: AtlasEvent) => void;
};

export type MountHandle = {
  engine: AtlasEngine;
  /** Drop hover intent / visible hover (pointer leave). */
  clearHover: () => void;
  /** Clear hover + selection + focus decoration (pointer leave). */
  clearHighlights: () => void;
  /** Update the label policy live (wired to the host's label picker). */
  setLabels: (mode: "auto" | "on" | "off", types?: readonly string[] | null) => void;
  /** Update edge stroke policy live (wired to the host's edges control). */
  setEdges: (mode: "auto" | "on" | "off") => void;
  /** Update the classic force controls and re-solve the central graph. */
  setPhysics: (physics: Partial<AtlasPhysics>) => void;
  /** Live camera (centre-origin) for host rubber-band / replay fit. */
  getCamera: () => AtlasCamera;
  setCamera: (next: Partial<AtlasCamera>) => void;
  /** Fit camera to layout-space bounds (curation-replay / host autofit). */
  fitToBounds: (bounds: FitBounds, opts?: { maxScale?: number }) => void;
  /** Fit camera to current layout positions (whole scene). */
  fitToContent: (opts?: { maxScale?: number }) => void;
  destroy: () => void;
};

export function mount(container: HTMLElement, opts: MountOptions): MountHandle {
  const corpusSize =
    opts.config?.corpusSize ??
    (Array.isArray(opts.data.nodes) ? opts.data.nodes.length : Object.keys(opts.data.pages || {}).length);
  const source = new CuriosityDataSource(opts.data, { seed: opts.config?.seed });
  const engine = new AtlasEngine(source, { ...opts.config, corpusSize });
  const renderer = new CanvasRenderer();

  const canvas = document.createElement("canvas");
  canvas.style.cssText =
    "display:block;width:100%;height:100%;outline:none;touch-action:none;" +
    "user-select:none;-webkit-user-select:none;-webkit-touch-callout:none;";
  canvas.tabIndex = 0;
  container.appendChild(canvas);
  renderer.mount(canvas);

  const mode = document.documentElement.dataset.theme === "light" ? "light" : "dark";
  let theme = resolveTheme(undefined, source.palette, mode);
  if (getComputedStyle(container).position === "static") container.style.position = "relative";
  const tooltip = new AggregateTooltip(container, theme, (aggId) => {
    const agg = engine.snapshot().scene?.aggregates.find((a) => a.id === aggId);
    const member = agg?.memberIds[0];
    tooltip.hide();
    if (member) {
      engine.focus(member, "user");
    }
  });
  let longPressTimer = 0;
  let longPressFired = false;
  const maybeShowTooltip = (id: string | null, clientX: number, clientY: number) => {
    const agg = id ? engine.snapshot().scene?.aggregates.find((a) => a.id === id) : undefined;
    if (agg) {
      const rect = container.getBoundingClientRect();
      tooltip.show(agg, clientX - rect.left, clientY - rect.top, rect);
    } else {
      tooltip.hide();
    }
  };

  let prevLayout: LayoutResult | undefined;
  let animStart = 0;
  let raf = 0;
  let hoverId: string | null = null;
  let hoverTimer = 0;
  let pendingHoverId: string | null = null;
  let projectedForHover: LayoutResult | undefined;
  let hoverScene = null as ReturnType<typeof engine.snapshot>["scene"];
  let hoverBands = 1;
  const hoverShell = new Map<string, number>();
  const camera: Camera = { x: 0, y: 0, scale: 1 };
  let viewport = readHostViewport(container);
  const layoutKind = opts.config?.layout ?? "focus";
  const isHybrid = layoutKind === "hybrid" || layoutKind === "adaptive-hybrid";
  const boundaryShape = opts.config?.boundaryShape;
  let motion: MotionOverlay | undefined;
  let traverseRaf = 0;
  let lastTraverseAt = 0;
  const traversal = new LensTraversal(
    engine,
    viewport,
    () => {
      const snap = engine.snapshot();
      if (snap.scene && isFullGraphScene(snap.scene) && projectedForHover) {
        return shellTotalsFromLayout(
          projectedForHover.positions.values(),
          viewport,
          boundaryShape,
        );
      }
      return shellTotalsFromScene(snap.scene);
    },
    (type) => {
      camera.scale = clampCameraScale(camera.scale * 0.88);
      scheduleDensity();
      void type;
    },
    boundaryShape,
  );
  let overviewLayout: LayoutResult | undefined;
  let overviewScene = null as ReturnType<typeof engine.snapshot>["scene"];
  let overviewTimer = 0;
  let overviewPending = false;
  let destroyed = false;
  let overviewPhysics = { ...DEFAULT_PHYSICS, ...opts.config?.physics };
  let densityTimer = 0;
  const scheduleDensity = () => {
    clearTimeout(densityTimer);
    densityTimer = window.setTimeout(() => engine.setViewScale(camera.scale), 120);
  };
  const minimap = new AtlasMinimap(container, (worldX, worldY) => {
    camera.x = -worldX * camera.scale;
    camera.y = -worldY * camera.scale;
    draw(1);
  });

  const labelCapFor = (mode: "auto" | "on" | "off") =>
    mode === "off" ? 0 : mode === "on" ? 120 : 48;
  const labelState = {
    mode: opts.labelMode ?? "auto",
    types: opts.labelTypes ? new Set(opts.labelTypes) : null,
    labelCap: labelCapFor(opts.labelMode ?? "auto"),
  } as {
    mode: "auto" | "on" | "off";
    types: ReadonlySet<string> | null;
    labelCap: number;
  };
  let edgeMode: "auto" | "on" | "off" = opts.edgeMode ?? "auto";

  const draw = (progress: number) => {
    const snap = engine.snapshot();
    if (!snap.scene || !snap.layout) return;
    viewport = readHostViewport(container, viewport);
    if (!isUsableViewport(viewport)) return;
    const full = isFullGraphScene(snap.scene);
    const bands = Math.max(1, populatedShellBands(snap.scene));
    traversal.setCoreBands(bands);
    const layout = snap.layout;
    const nodeScale = responsiveNodeScale(viewport);
    const projected = projectCamera(
      layout,
      snap.scene,
      camera,
      isHybrid && !full,
      nodeScale,
      viewport,
      boundaryShape,
      isHybrid && full,
    );
    projectedForHover = projected;
    hoverBands = bands;
    if (hoverScene !== snap.scene) {
      hoverScene = snap.scene;
      hoverShell.clear();
      for (const node of snap.scene.nodes) if (node.shell) hoverShell.set(node.id, node.shell);
      for (const aggregate of snap.scene.aggregates) {
        if (aggregate.shell) hoverShell.set(aggregate.id, aggregate.shell);
      }
    }
    const projectedPrev = prevLayout
      ? projectCamera(
          prevLayout,
          snap.scene,
          camera,
          isHybrid && !full,
          nodeScale,
          viewport,
          boundaryShape,
          isHybrid && full,
        )
      : undefined;
    engine.hitTester.update(
      projected.positions,
      snap.scene.nodes.map((node) => node.id),
      snap.scene.aggregates.map((aggregate) => aggregate.id),
    );
    renderer.render({
      scene: snap.scene,
      layout: projected,
      prevLayout: projectedPrev,
      progress,
      camera: { x: 0, y: 0, scale: 1 },
      viewport,
      dpr: window.devicePixelRatio || 1,
      theme,
      hoverId,
      selection: new Set(snap.state.selection),
      pinned: new Set(snap.state.pinned),
      maxLabels:
        labelState.labelCap ??
        snap.stats?.labelCount ??
        opts.config?.budget?.maxLabels ??
        60,
      showHorizonRing: (opts.config?.layout ?? "focus") !== "force" && !full,
      coreRadius: isHybrid ? coreRadius(viewport, bands) : undefined,
      shellBands: bands,
      boundaryShape,
      labelMode: labelState.mode,
      labelTypes: labelState.types,
      edgeMode,
      motion,
    });
    canvas.dataset.hoverId = hoverId ?? "";
    if (full) {
      overviewLayout = snap.layout;
      overviewScene = snap.scene;
    }
    minimap.update(overviewLayout, overviewScene, camera, viewport, theme, boundaryShape);
  };
  const themeObserver = new MutationObserver(() => {
    const nextMode = document.documentElement.dataset.theme === "light" ? "light" : "dark";
    theme = resolveTheme(undefined, source.palette, nextMode);
    tooltip.setTheme(theme);
    draw(1);
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
  const ensureOverview = () => {
    if (destroyed || overviewScene || overviewPending || !source.getOverviewScene) return;
    overviewPending = true;
    // Let the primary scene paint first; the overview solve is secondary
    // work and must not delay first interaction on a phone.
    overviewTimer = window.setTimeout(() => {
      Promise.resolve(source.getOverviewScene?.(engine.getState().focusId))
        .then((scene) => {
          if (!scene || destroyed) return;
          overviewScene = scene;
          overviewLayout = hybridLayout.layout(scene, {
            viewport,
            seed: opts.config?.seed ?? 42,
            boundaryShape,
            physics: overviewPhysics,
          });
          draw(1);
        })
        .finally(() => {
          overviewPending = false;
        });
    }, 0);
  };
  const animate = () => {
    const t = Math.min(1, (performance.now() - animStart) / 300);
    draw(t);
    if (t < 1) raf = requestAnimationFrame(animate);
    else prevLayout = engine.snapshot().layout ?? undefined;
  };
  const off = engine.on((e) => {
    if (e.kind === "scene-ready") {
      clearHoverIntent(true);
      if (traversal.isActive()) {
        draw(1);
      } else {
        cancelAnimationFrame(raf);
        animStart = performance.now();
        raf = requestAnimationFrame(animate);
      }
      if (!isFullGraphScene(engine.snapshot().scene!)) ensureOverview();
    }
    if (e.kind === "item-open-requested") opts.onOpenItem?.(e.id);
    opts.onEvent?.(e);
  });

  const toScene = (ev: MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: ev.clientX - rect.left - viewport.width / 2,
      y: ev.clientY - rect.top - viewport.height / 2,
    };
  };
  let dragging = false;
  let dragMoved = false;
  let traversing = false;
  let traversalChecked = false;
  let pressPos = { x: 0, y: 0 };
  let last = { x: 0, y: 0 };
  const tickTraversal = (now: number) => {
    traverseRaf = 0;
    const frame = traversal.tick(now);
    motion = frame.active && frame.intensity > 0.01
      ? {
          angle: frame.angle,
          intensity: frame.intensity,
          odometer: frame.odometer,
          rate: frame.rate,
          phase: frame.phase,
        }
      : undefined;
    draw(1);
    if (frame.active) {
      traverseRaf = requestAnimationFrame(tickTraversal);
    }
  };
  // Touch: pinch = semantic zoom, double-tap = open (see React adapter).
  const pointers = new Map<number, { x: number; y: number }>();
  let pinchDist = 0;
  let pinched = false;
  let lastTap = { t: 0, x: 0, y: 0 };
  let lastClickFocus = { id: "", t: 0 };
  let userZoomed = false;
  const clearHoverIntent = (clearVisible = false) => {
    clearTimeout(hoverTimer);
    hoverTimer = 0;
    pendingHoverId = null;
    if (clearVisible && hoverId !== null) {
      hoverId = null;
      tooltip.hide();
      draw(1);
    }
  };
  const hoverDelay = (id: string): number => {
    const projected = projectedForHover;
    const scene = hoverScene;
    if (!projected || !scene) return 0;
    const shell = hoverShell.get(id);
    const inBoundary = Boolean(shell) || Boolean(projected.boundaryIds?.has(id));
    if (!inBoundary) return 0;
    const point = projected.positions.get(id);
    const depth = shell
      ? Math.max(0, Math.min(1, (shell - 1) / 3))
      : point
        ? projectedBoundaryDepth(point, viewport, boundaryShape, hoverBands)
        : 0;
    return boundaryHoverDelay(depth, scene.stats?.totalNodes ?? scene.nodes.length);
  };
  const scheduleHover = (hit: ReturnType<typeof engine.hitTester.pointAt>, ev: PointerEvent) => {
    const id = hit?.id ?? null;
    canvas.style.cursor = id ? "pointer" : "default";
    if (id === hoverId || id === pendingHoverId) return;
    clearHoverIntent(false);
    if (hoverId !== null) {
      hoverId = null;
      tooltip.hide();
      draw(1);
    }
    if (!hit || ev.pointerType === "touch") return;
    const hitId = hit.id;
    const { clientX, clientY } = ev;
    const commit = () => {
      if (pendingHoverId !== hitId || dragging) return;
      pendingHoverId = null;
      hoverTimer = 0;
      hoverId = hitId;
      maybeShowTooltip(hit.kind === "aggregate" ? hitId : null, clientX, clientY);
      draw(1);
    };
    const delay = hoverDelay(hitId);
    pendingHoverId = hitId;
    if (delay === 0) commit();
    else hoverTimer = window.setTimeout(commit, delay);
  };
  const onDown = (ev: PointerEvent) => {
    clearHoverIntent(true);
    try { canvas.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
      pinched = true;
      dragging = false;
      return;
    }
    dragging = true;
    dragMoved = false;
    traversing = false;
    traversalChecked = false;
    last = { x: ev.clientX, y: ev.clientY };
    pressPos = toScene(ev);
    if (ev.pointerType === "touch") {
      tooltip.hide();
      const p = toScene(ev);
      const hit = engine.hitTester.pointAt(p.x, p.y, 12);
      if (hit?.kind === "aggregate") {
        const { clientX, clientY } = ev;
        longPressTimer = window.setTimeout(() => {
          if (!dragMoved && !pinched) {
            maybeShowTooltip(hit.id, clientX, clientY);
            longPressFired = true;
          }
        }, LONG_PRESS_MS);
      }
    }
  };
  const onMove = (ev: PointerEvent) => {
    if (pointers.has(ev.pointerId)) {
      pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    }
    if (pointers.size === 2 && pinchDist > 0) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const ratio = d / pinchDist;
      if (ratio > 1.025 || ratio < 0.975) {
        const rect = canvas.getBoundingClientRect();
        const anchor = {
          x: (a.x + b.x) / 2 - rect.left - viewport.width / 2,
          y: (a.y + b.y) / 2 - rect.top - viewport.height / 2,
        };
        const old = camera.scale;
        userZoomed = true;
        camera.scale = clampCameraScale(old * Math.max(0.94, Math.min(1.06, ratio)));
        const k = camera.scale / old;
        camera.x = anchor.x - (anchor.x - camera.x) * k;
        camera.y = anchor.y - (anchor.y - camera.y) * k;
        scheduleDensity();
        pinchDist = d;
        draw(1);
      }
      return;
    }
    if (dragging) {
      const dx = ev.clientX - last.x;
      const dy = ev.clientY - last.y;
      if (Math.abs(dx) + Math.abs(dy) > 3) dragMoved = true;
      if (dragMoved && isHybrid && !traversalChecked) {
        traversalChecked = true;
        traversal.setViewport(viewport);
        if (traversal.start(pressPos.x, pressPos.y, performance.now())) {
          traversing = true;
          lastTraverseAt = performance.now();
        }
      }
      if (dragMoved) {
        // Boundary hyperspace still pans so points stream through the
        // rim. Overlay/commits fire only above MIN_HYPERSPACE_RATE.
        camera.x += dx;
        camera.y += dy;
        last = { x: ev.clientX, y: ev.clientY };
        if (traversing) {
          const now = performance.now();
          traversal.drag(dx, dy, Math.max(8, now - lastTraverseAt));
          lastTraverseAt = now;
          if (!traverseRaf) traverseRaf = requestAnimationFrame(tickTraversal);
        } else {
          draw(1);
        }
      }
      return;
    }
    const p = toScene(ev);
    const hit = engine.hitTester.pointAt(p.x, p.y);
    scheduleHover(hit, ev);
  };
  const onUp = (ev: PointerEvent) => {
    clearTimeout(longPressTimer);
    pointers.delete(ev.pointerId);
    if (longPressFired) {
      longPressFired = false;
      dragging = false;
      dragMoved = false;
      return;
    }
    if (pointers.size === 0 && pinched) {
      pinched = false;
      pinchDist = 0;
      dragging = false;
      dragMoved = false;
      return;
    }
    if (pinched) return;
    const wasDrag = dragMoved;
    const wasTraverse = traversing;
    dragging = false;
    dragMoved = false;
    traversing = false;
    traversalChecked = false;
    if (wasTraverse) {
      traversal.release();
      if (!traverseRaf) traverseRaf = requestAnimationFrame(tickTraversal);
      return;
    }
    if (wasDrag) {
      return;
    }
    const p = toScene(ev);
    const hit = engine.hitTester.pointAt(p.x, p.y, ev.pointerType === "touch" ? 12 : 4);
    if (ev.pointerType === "touch") {
      const now = performance.now();
      const isDouble =
        now - lastTap.t < 350 && Math.hypot(ev.clientX - lastTap.x, ev.clientY - lastTap.y) < 30;
      lastTap = { t: now, x: ev.clientX, y: ev.clientY };
      if (isDouble) {
        if (hit?.kind === "node") engine.openItem(hit.id);
        else if (performance.now() - lastClickFocus.t < 700 && lastClickFocus.id) {
          engine.openItem(lastClickFocus.id);
        }
        return;
      }
    }
    if (!hit) {
      // Empty canvas click: clear selection + focus decoration + hover.
      engine.select([], "replace");
      engine.clearFocus();
      hoverId = null;
      draw(1);
      return;
    }
    if (hit.kind === "node") {
      lastClickFocus = { id: hit.id, t: performance.now() };
      engine.select([hit.id], "replace");
      engine.focus(hit.id, "user");
      hoverId = hit.id;
      draw(1);
    } else {
      // Aggregates are selectable: click focuses the top member so the
      // region unfolds into the graph zone.
      const agg = engine.snapshot().scene?.aggregates.find((a) => a.id === hit.id);
      const member = agg?.memberIds[0];
      if (member) {
        engine.select([member], "replace");
        engine.focus(member, "user");
        hoverId = member;
        draw(1);
      } else {
        engine.zoomTo(engine.getState().semanticScale + 1);
      }
    }
  };
  const onCancel = (ev: PointerEvent) => {
    pointers.delete(ev.pointerId);
    if (pointers.size === 0) {
      pinched = false;
      pinchDist = 0;
      dragging = false;
      dragMoved = false;
      traversalChecked = false;
      if (traversing) {
        traversing = false;
        traversal.cancel();
        motion = undefined;
        if (traverseRaf) cancelAnimationFrame(traverseRaf);
        traverseRaf = 0;
        draw(1);
      }
    }
  };
  const onDbl = (ev: MouseEvent) => {
    const p = toScene(ev);
    const hit = engine.hitTester.pointAt(p.x, p.y);
    if (hit?.kind === "node") engine.openItem(hit.id);
    else if (performance.now() - lastClickFocus.t < 600 && lastClickFocus.id) {
      engine.openItem(lastClickFocus.id);
    } else if (engine.getState().focusId) {
      // A focus-driven scene transition may move the node between the
      // two clicks; opening the active focus preserves classic behavior.
      engine.openItem(engine.getState().focusId!);
    }
  };
  const onWheel = (ev: WheelEvent) => {
    ev.preventDefault();
    clearHoverIntent(true);
    if (isHybrid) {
      const p = toScene(ev);
      const old = camera.scale;
      userZoomed = true;
      camera.scale = clampCameraScale(old * wheelZoomFactor(ev.deltaY, ev.deltaMode));
      const k = camera.scale / old;
      camera.x = p.x - (p.x - camera.x) * k;
      camera.y = p.y - (p.y - camera.y) * k;
      scheduleDensity();
      draw(1);
      return;
    }
    engine.zoomTo(engine.getState().semanticScale + (ev.deltaY < 0 ? 0.2 : -0.2));
  };
  const onPointerLeave = () => {
    // Leaving the canvas must drop hover AND selection/focus — otherwise
    // accent rings / hover halos stick after the pointer exits the graph.
    clearHoverIntent(true);
    try {
      engine.select([], "replace");
      engine.clearFocus();
    } catch {
      /* ignore */
    }
    draw(1);
  };
  canvas.addEventListener("pointerdown", onDown);
  canvas.addEventListener("pointermove", onMove);
  canvas.addEventListener("pointerup", onUp);
  canvas.addEventListener("pointercancel", onCancel);
  canvas.addEventListener("pointerleave", onPointerLeave);
  canvas.addEventListener("dblclick", onDbl);
  canvas.addEventListener("wheel", onWheel, { passive: false });

  const syncViewport = () => {
    const next = readHostViewport(container, viewport);
    if (container.clientWidth <= 0 || container.clientHeight <= 0) return;
    viewport = next;
    if (!userZoomed && corpusSize > 0) {
      const fitted = viewScaleToFit(corpusSize, viewport, opts.config?.maxVisibleNodes);
      if (fitted > 0) camera.scale = fitted;
    }
    engine.resize(viewport.width, viewport.height);
    traversal.setViewport(viewport);
    // Keep camera.scale as the user's zoom. Do not reset to 1 — that
    // undid start()'s viewScaleToFit and snapped back to type clusters.
    engine.setViewScale(camera.scale);
    draw(1);
  };
  const ro = new ResizeObserver(() => {
    syncViewport();
  });
  ro.observe(container);
  window.addEventListener("resize", syncViewport);

  engine.resize(viewport.width, viewport.height);
  engine.start(opts.initialFocus);
  const fitted = engine.getState().viewScale;
  if (fitted > 0) camera.scale = fitted;
  engine.setViewScale(camera.scale);

  return {
    engine,
    clearHover: () => clearHoverIntent(true),
    clearHighlights: () => {
      clearHoverIntent(true);
      try {
        engine.select([], "replace");
        engine.clearFocus();
      } catch {
        /* ignore */
      }
      draw(1);
    },
    setLabels: (mode, types) => {
      labelState.mode = mode;
      if (types !== undefined) labelState.types = types ? new Set(types) : null;
      labelState.labelCap = labelCapFor(mode);
      draw(1);
    },
    setEdges: (mode) => {
      edgeMode = mode;
      draw(1);
    },
    setPhysics: (physics) => {
      overviewPhysics = { ...overviewPhysics, ...physics };
      if (overviewScene) {
        overviewLayout = hybridLayout.layout(overviewScene, {
          viewport,
          seed: opts.config?.seed ?? 42,
          boundaryShape,
          physics: overviewPhysics,
        });
      }
      engine.setPhysics(physics);
    },
    getCamera: () => ({ x: camera.x, y: camera.y, scale: camera.scale }),
    setCamera: (next) => {
      if (typeof next.x === "number") camera.x = next.x;
      if (typeof next.y === "number") camera.y = next.y;
      if (typeof next.scale === "number") {
        userZoomed = true;
        camera.scale = clampCameraScale(next.scale);
        scheduleDensity();
      }
      draw(1);
    },
    fitToBounds: (bounds, fitOpts) => {
      const fitted = computeAtlasCameraFit(bounds, {
        viewW: viewport.width,
        viewH: viewport.height,
        maxScale: fitOpts?.maxScale,
      });
      userZoomed = true;
      camera.x = fitted.x;
      camera.y = fitted.y;
      camera.scale = clampCameraScale(fitted.scale);
      scheduleDensity();
      draw(1);
    },
    fitToContent: (fitOpts) => {
      const snap = engine.snapshot();
      const layout = snap.layout;
      if (!layout?.positions?.size) return;
      const pts: { x: number; y: number }[] = [];
      for (const p of layout.positions.values()) pts.push({ x: p.x, y: p.y });
      const b = boundsFromPositions(pts);
      if (!b) return;
      const fitted = computeAtlasCameraFit(b, {
        viewW: viewport.width,
        viewH: viewport.height,
        maxScale: fitOpts?.maxScale ?? 1.5,
      });
      userZoomed = true;
      camera.x = fitted.x;
      camera.y = fitted.y;
      camera.scale = clampCameraScale(fitted.scale);
      scheduleDensity();
      draw(1);
    },
    destroy: () => {
      destroyed = true;
      cancelAnimationFrame(raf);
      cancelAnimationFrame(traverseRaf);
      traversal.cancel();
      clearTimeout(longPressTimer);
      clearTimeout(densityTimer);
      clearTimeout(overviewTimer);
      clearTimeout(hoverTimer);
      themeObserver.disconnect();
      tooltip.destroy();
      minimap.destroy();
      ro.disconnect();
      window.removeEventListener("resize", syncViewport);
      off();
      renderer.destroy();
      engine.destroy();
      canvas.remove();
    },
  };
}

/** Host-facing pure helpers (also on window.KnowledgeAtlas after IIFE build). */
export {
  clientToScenePoint,
  clientRubberToScene,
  normalizeRubberRect,
  isRubberClick,
  idsInRubberBand,
  defaultPartitionPolicyForType,
  computeAtlasCameraFit,
  computeFitTransform,
  boundsFromPositions,
};
