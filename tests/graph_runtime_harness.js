/* Runtime harness for classic Graph layout guards.
 *
 * Loads graph.js with a tiny d3/DOM stub, then checks:
 *   - a 0×0 pane does not write viewBox "0 0 0 0" (or "-0,-0,0,0")
 *   - translateOf({x: NaN, y: NaN}) is a finite transform
 */
'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');

const GRAPH = path.join(
  __dirname, '..', 'skills', 'curiosity-engine', 'template',
  'wiki-view', 'static', 'graph.js',
);

function makeNode(tag) {
  const node = {
    tag,
    attrs: {},
    children: [],
    style: {},
    dataset: {},
    classList: { toggle() {}, add() {}, remove() {}, contains() { return false; } },
    hidden: false,
    width: 0,
    height: 0,
    getBoundingClientRect() {
      return { width: global.__paneW, height: global.__paneH, top: 0, left: 0 };
    },
    getContext() {
      return {
        setTransform() {},
        fillRect() {},
        beginPath() {},
        arc() {},
        fill() {},
      };
    },
    addEventListener() {},
    removeEventListener() {},
    closest() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    appendChild(child) { this.children.push(child); return child; },
    append() {},
    insertBefore() {},
    contains() { return false; },
    remove() {},
    setAttribute(key, value) { this.attrs[key] = value; },
    getAttribute(key) { return this.attrs[key]; },
  };
  return node;
}

function chain(node) {
  const api = {
    node: () => node,
    attr(key, value) {
      if (arguments.length === 1) return node.attrs[key];
      node.attrs[key] = typeof value === 'function'
        ? value({ type: 'concept', id: 'a', source: 'a', target: 'a' })
        : value;
      return api;
    },
    style() { return api; },
    append(tag) {
      const child = makeNode(tag);
      node.children.push(child);
      return chain(child);
    },
    select() { return api; },
    selectAll() { return api; },
    data() { return api; },
    enter() { return api; },
    exit() { return api; },
    remove() { return api; },
    on() { return api; },
    call() { return api; },
    each() { return api; },
    filter() { return api; },
    classed() { return api; },
    property() { return api; },
    html() { return api; },
    text() { return api; },
    datum() { return api; },
    raise() { return api; },
    lower() { return api; },
  };
  return api;
}

function force() {
  const f = {
    id() { return f; },
    distance() { return f; },
    strength() { return f; },
    distanceMax() { return f; },
  };
  return f;
}

const graphEl = makeNode('div');
const labelMode = makeNode('button');
const labelState = makeNode('span');
global.__paneW = 0;
global.__paneH = 0;

const documentStub = {
  documentElement: { dataset: { theme: 'dark' } },
    querySelector(sel) {
    if (sel === '#graph') return graphEl;
    if (sel === '#label-mode') return labelMode;
    if (sel === '#label-mode-state') return labelState;
    return null;
  },
  querySelectorAll() { return []; },
  createElement(tag) { return makeNode(tag); },
  addEventListener() {},
};

const d3 = {
  select(el) { return chain(el && el.attrs ? el : makeNode('div')); },
  zoom() {
    const z = () => {};
    z.scaleExtent = () => z;
    z.filter = () => z;
    z.on = () => z;
    z.transform = () => {};
    return z;
  },
  zoomIdentity: {
    translate() { return this; },
    scale() { return this; },
    k: 1, x: 0, y: 0,
  },
  drag() {
    const d = () => {};
    d.clickDistance = () => d;
    d.on = () => d;
    return d;
  },
  forceSimulation() {
    const s = new Proxy({}, {
      get(_t, prop) {
        if (prop === 'alpha') return () => s;
        return () => s;
      },
    });
    return s;
  },
  forceLink: force,
  forceManyBody: force,
  forceCenter: force,
  forceCollide: force,
  pointer() { return [0, 0]; },
};

const windowStub = {
  Graph: null,
  addEventListener() {},
  removeEventListener() {},
  devicePixelRatio: 1,
  location: { hash: '' },
  SplitPanel: null,
};

const context = {
  window: windowStub,
  document: documentStub,
  d3,
  console,
  setTimeout,
  clearTimeout,
  requestAnimationFrame: (fn) => setTimeout(fn, 0),
  cancelAnimationFrame: (id) => clearTimeout(id),
  MutationObserver: class {
    observe() {}
    disconnect() {}
  },
  Number,
  Math,
  Map,
  Set,
  Object,
  String,
  Array,
};
context.global = context;
context.window.window = context.window;
vm.createContext(context);
vm.runInContext(fs.readFileSync(GRAPH, 'utf8'), context);

const Graph = context.window.Graph;
if (!Graph || typeof Graph.init !== 'function') {
  throw new Error('graph.js did not export Graph.init');
}

Graph.init({
  nodes: [{ id: 'a', type: 'concept', title: 'A' }],
  edges: [],
  palette: {},
});

const svg = graphEl.children.find((c) => c.tag === 'svg') || graphEl.children[0];
if (!svg) throw new Error('init did not append an svg');

global.__paneW = 0;
global.__paneH = 0;
Graph.resize();
const zeroBox = String(svg.attrs.viewBox || '');
if (zeroBox === '0,0,0,0' || zeroBox === '-0,-0,0,0' || zeroBox.replace(/\s+/g, '') === '0,0,0,0') {
  throw new Error('0x0 pane wrote viewBox ' + zeroBox);
}

const transform = Graph.translateOf({ x: NaN, y: NaN });
if (transform !== 'translate(0,0)') {
  throw new Error('translateOf NaN was not finite: ' + transform);
}
if (/NaN|Infinity/.test(transform)) {
  throw new Error('translateOf produced a non-finite transform: ' + transform);
}

global.__paneW = 400;
global.__paneH = 300;
Graph.resize();
const laid = String(svg.attrs.viewBox || '');
if (!laid || laid.includes('0,0,0,0')) {
  throw new Error('laid-out pane did not write a real viewBox: ' + laid);
}

console.log(JSON.stringify({ ok: true, zeroBox, transform, laid }));
