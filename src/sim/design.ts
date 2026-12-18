// Strict allowlist for designs coming from outside: share links, imported files, localStorage.
// Only known fields survive, so a crafted design can't smuggle styles, class names or
// React Flow props into someone else's browser.

import { FIELDS, KIND, RUNTIMES, type NodeData, type Value } from './catalog.ts';

export type DesignNode = {
  id: string;
  type: 'toy' | 'box';
  position: { x: number; y: number };
  data: NodeData;
  parentId?: string;
  style?: { width: number; height: number };
};
export type DesignEdge = { id: string; source: string; target: string; type: 'flow'; data: { calls: number; weight: number } };
export type Design = { title: string; nodes: DesignNode[]; edges: DesignEdge[] };

export const LIMITS = { nodes: 500, edges: 2000, title: 120, name: 80, id: 64 };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);
// ids become keys of plain objects in the engine: "__proto__" or "constructor" would reach Object.prototype
const key = (v: unknown, max: number) => {
  const s = str(v, max);
  return s !== undefined && !(s in Object.prototype) ? s : undefined;
};
const num = (v: unknown, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : undefined);

function cleanValue(key: string, v: unknown, dflt: Value): Value | undefined {
  if (typeof dflt === 'boolean') return typeof v === 'boolean' ? v : undefined;
  if (typeof dflt === 'number') {
    const f = FIELDS[key];
    return num(v, f?.min ?? 0, f?.max ?? 1e9);
  }
  if (key === 'runtime') return typeof v === 'string' && Object.hasOwn(RUNTIMES, v) ? v : undefined;
  const opts = FIELDS[key]?.options;
  if (opts) return opts.some((o) => o.value === v) ? (v as string) : undefined;
  return str(v, LIMITS.name);
}

/** Returns a clean copy, or throws with a short reason. Unknown keys are dropped. */
export function sanitizeDesign(raw: unknown): Design {
  if (!isObj(raw)) throw new Error('not a design');
  const graph = isObj(raw.graph) ? raw.graph : raw;
  if (!Array.isArray(graph.nodes) || !Array.isArray(graph.edges)) throw new Error('missing nodes or edges');
  if (graph.nodes.length > LIMITS.nodes || graph.edges.length > LIMITS.edges) throw new Error('design too big');

  const nodes: DesignNode[] = [];
  const ids = new Set<string>();
  for (const n of graph.nodes) {
    if (!isObj(n) || !isObj(n.data) || !isObj(n.position)) throw new Error('bad node');
    const id = key(n.id, LIMITS.id);
    const kind = typeof n.data.kind === 'string' && Object.hasOwn(KIND, n.data.kind) ? KIND[n.data.kind] : undefined;
    const x = num(n.position.x, -1e6, 1e6);
    const y = num(n.position.y, -1e6, 1e6);
    if (!id || ids.has(id) || !kind || x === undefined || y === undefined) throw new Error('bad node');
    ids.add(id);
    const data: NodeData = { kind: kind.id, name: str(n.data.name, LIMITS.name) ?? kind.label, down: n.data.down === true };
    for (const [k, dflt] of Object.entries(kind.defaults)) data[k] = cleanValue(k, n.data[k], dflt) ?? dflt;
    const isBox = kind.role === 'group';
    const node: DesignNode = { id, type: isBox ? 'box' : 'toy', position: { x, y }, data };
    if (typeof n.parentId === 'string') node.parentId = n.parentId;
    if (isBox) {
      const s = isObj(n.style) ? n.style : {};
      node.style = { width: num(s.width, 160, 5000) ?? Number(kind.defaults.w), height: num(s.height, 120, 5000) ?? Number(kind.defaults.h) };
    }
    nodes.push(node);
  }
  // parents must exist and be boxes; otherwise drop the link
  const boxes = new Set(nodes.filter((n) => n.type === 'box').map((n) => n.id));
  for (const n of nodes) if (n.parentId && (!boxes.has(n.parentId) || n.parentId === n.id)) delete n.parentId;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const n of nodes) {
    const seen = new Set([n.id]);
    for (let p = n.parentId; p; p = byId.get(p)?.parentId) {
      if (seen.has(p)) {
        delete n.parentId; // parent loop: detach
        break;
      }
      seen.add(p);
    }
  }

  const edges: DesignEdge[] = [];
  const edgeIds = new Set<string>();
  for (const e of graph.edges) {
    if (!isObj(e)) throw new Error('bad edge');
    const id = key(e.id, LIMITS.id * 2 + 8);
    const source = str(e.source, LIMITS.id);
    const target = str(e.target, LIMITS.id);
    if (!id || edgeIds.has(id) || !source || !target || !ids.has(source) || !ids.has(target)) throw new Error('bad edge');
    edgeIds.add(id);
    const d = isObj(e.data) ? e.data : {};
    edges.push({ id, source, target, type: 'flow', data: { calls: num(d.calls, 0, 1000) ?? 1, weight: num(d.weight, 0, 1000) ?? 1 } });
  }
  return { title: str(typeof raw.title === 'string' ? raw.title.trim() : '', LIMITS.title) ?? 'Untitled', nodes, edges };
}
