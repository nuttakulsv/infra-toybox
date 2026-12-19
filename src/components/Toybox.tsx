'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Background, BackgroundVariant, Controls, MiniMap, ReactFlow, ReactFlowProvider, addEdge, useEdgesState, useNodesInitialized, useNodesState, useReactFlow, type Connection, type XYPosition } from '@xyflow/react';
import { CATEGORY_COLOR, KIND, KINDS, fmt, fmtMs, newNodeData, type NodeData } from '@/sim/catalog';
import { advance, findMax, rolloutKey, simulate, upgradeIdeas, type Graph, type Live, type SimResult, type Strategy, type Upgrade } from '@/sim/engine';
import { TEMPLATES } from '@/sim/templates';
import { sanitizeDesign } from '@/sim/design';
import { packDesign, unpackDesign } from '@/lib/share-link';
import { BoxNodeView, FlowEdgeView, LIMIT_LABEL, MOOD_FACE, SimContext, ToyNodeView, type FlowEdge, type ToyNode } from './parts';
import Inspector from './Inspector';
import { LatencyCard } from './TailPanel';
import { traceTail, type Tail } from '@/sim/tracer';
import type { CapacityReply, CapacityRequest } from './capacity.worker';

const nodeTypes = { toy: ToyNodeView, box: BoxNodeView };
const edgeTypes = { flow: FlowEdgeView };
const SAVE_KEY = 'toybox:design';
const PREV_KEY = 'toybox:previous';
// web (the default build): a static site with no server or database. fullstack: Next server + Postgres
const WEB = process.env.NEXT_PUBLIC_EDITION === 'web';
const FULLSTACK_URL = process.env.NEXT_PUBLIC_FULLSTACK_URL ?? ''; // where the web edition sends old short links
const TICK_MS = 500;
const TAIL_INTERVAL_MS = 2000;
const THINK_SEC = 5; // "a user clicks something every 5 s" when turning rps into active users

type Pattern = 'steady' | 'wave' | 'spike' | 'ramp' | 'flash';
const PATTERNS: Record<Pattern, { label: string; at: (t: number) => number }> = {
  steady: { label: '➖ Steady', at: () => 1 },
  wave: { label: '🌊 Day/night wave', at: (t) => 1 + 0.6 * Math.sin((2 * Math.PI * t) / 120) },
  spike: { label: '📈 Spike every minute', at: (t) => (t % 60 > 45 ? 3 : 1) },
  ramp: { label: '🧗 Ramp up', at: (t) => 0.1 + ((t % 180) / 180) * 2.9 },
  flash: { label: '🛒 Flash sale (10x)', at: (t) => (t % 90 > 70 ? 10 : 1) },
};
type Sample = { in: number; ok: number; lat: number };

export default function Toybox() {
  return (
    <ReactFlowProvider>
      <App />
    </ReactFlowProvider>
  );
}

function toGraph(nodes: ToyNode[], edges: FlowEdge[]): Graph {
  return {
    nodes: nodes.map((n) => ({ id: n.id, data: n.data, parentId: n.parentId })),
    edges: edges.map((e) => ({ id: e.id, source: e.source, target: e.target, data: e.data })),
  };
}

// parents must come before children; boxes before toys so they render underneath
function sortByDepth(nodes: ToyNode[]): ToyNode[] {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const depth = (n: ToyNode) => {
    let d = 0;
    for (let p = n.parentId; p && byId.has(p) && d < 50; p = byId.get(p)!.parentId) d++;
    return d;
  };
  return nodes
    .map((n, i) => ({ n, i, d: depth(n) * 2 + (n.type === 'box' ? 0 : 1) }))
    .sort((a, b) => a.d - b.d || a.i - b.i)
    .map((x) => x.n);
}

function App() {
  const [nodes, setNodes, onNodesChange] = useNodesState<ToyNode>([]);
  const [edges, setEdges, onEdgesChange] = useEdgesState<FlowEdge>([]);
  const rf = useReactFlow<ToyNode, FlowEdge>();
  const [title, setTitle] = useState('My system');
  const [res, setRes] = useState<SimResult | null>(null);
  const [live, setLive] = useState<Live>({});
  const liveRef = useRef<Live>({});
  const clock = useRef(0);
  const [running, setRunning] = useState(true);
  const [speed, setSpeed] = useState(1);
  const [traffic, setTraffic] = useState(1);
  const [pattern, setPattern] = useState<Pattern>('steady');
  const [history, setHistory] = useState<Sample[]>([]);
  const [liveRevision, setLiveRevision] = useState(0);
  const [tail, setTail] = useState<Tail | null>(null);
  const [capacityRequest, setCapacityRequest] = useState<(CapacityRequest & { graphKey: string; rollout: string })>();
  const [capacityReply, setCapacityReply] = useState<CapacityReply>();
  const capacityRevision = useRef(0);
  const [toast, setToast] = useState<{ msg: string; action?: { label: string; run: () => void } } | null>(null);
  const [dbOn, setDbOn] = useState(false); // the fullstack edition with its database up: short share links
  const [filter, setFilter] = useState('');
  const [loaded, setLoaded] = useState(false);
  // Moving or selecting a part does not change the simulation graph.
  const graphKey = useMemo(() => JSON.stringify(toGraph(nodes, edges)), [nodes, edges]);
  const graph = useMemo(() => JSON.parse(graphKey) as Graph, [graphKey]);
  const simSettings = useMemo(() => ({ graph, speed, traffic, pattern, liveRevision }), [graph, speed, traffic, pattern, liveRevision]);
  const lastTrace = useRef<{ settings: typeof simSettings; at: number } | null>(null);
  const selNode = nodes.find((n) => n.selected);
  const selEdge = selNode ? undefined : edges.find((e) => e.selected);
  const overview = !selNode && !selEdge;
  // a result holds for the design and the rollout phase it was measured in
  const rollout = useMemo(() => rolloutKey(graph, live), [graph, live]);
  const activeRequest = capacityRequest?.graphKey === graphKey && capacityRequest.rollout === rollout ? capacityRequest : undefined;
  const capacity = activeRequest && capacityReply?.revision === activeRequest.revision ? capacityReply : undefined;
  const thinking = !!activeRequest && capacity?.ideas === undefined;
  const maxInfo = capacity ? capacity.max ?? 'none' : undefined;
  const ideas = capacity?.ideas;

  const say = useCallback((msg: string, action?: { label: string; run: () => void }) => setToast({ msg, action }), []);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.action ? 9000 : 3500);
    return () => clearTimeout(t);
  }, [toast]);

  const clearCapacity = useCallback(() => {
    capacityRevision.current++;
    setCapacityRequest(undefined);
    setCapacityReply(undefined);
  }, []);

  const resetClock = useCallback(() => {
    liveRef.current = {};
    clock.current = 0;
    setLive({});
    setHistory([]);
    setLiveRevision((revision) => revision + 1);
    clearCapacity();
  }, [clearCapacity]);
  // every design from outside (share link, file, localStorage) goes through the same allowlist; throws if invalid
  const load = useCallback(
    (raw: unknown, fit = true) => {
      const d = sanitizeDesign(raw);
      setTitle(d.title);
      setNodes(sortByDepth(d.nodes as ToyNode[]));
      setEdges(d.edges as FlowEdge[]);
      resetClock();
      fitPending.current = fit;
    },
    [setNodes, setEdges, resetClock],
  );
  // fit once React Flow has measured the freshly loaded nodes
  const fitPending = useRef(false);
  const measured = useNodesInitialized();
  useEffect(() => {
    if (measured && fitPending.current && nodes.length && nodes.every((n) => n.measured?.width)) {
      fitPending.current = false;
      rf.fitView({ padding: 0.12, duration: 300 });
    }
  }, [measured, nodes, rf]);
  const loadTemplate = (id: string) => {
    const t = TEMPLATES.find((x) => x.id === id);
    if (!t) return;
    localStorage.setItem(PREV_KEY, JSON.stringify({ title, nodes, edges }));
    load({ title: t.title, ...t.build() });
    say(`${t.emoji} ${t.lesson}`, { label: '↩ Restore previous', run: () => {
        try {
          load(JSON.parse(localStorage.getItem(PREV_KEY) ?? 'null'));
        } catch {
          say('Could not restore the previous design.');
        }
      } });
  };

  // first load: shared link > last session > a starter template. Autosave waits until one of them is in, so a
  // slow link can't overwrite the last session with an empty canvas
  useEffect(() => {
    if (!WEB) fetch('/api/health').then((r) => r.json()).then((h) => setDbOn(h.db === 'up')).catch(() => {});
    const shared = new URLSearchParams(location.search).get('d');
    const packed = location.hash.startsWith('#d=') ? location.hash.slice(3) : '';
    // a short link (?d=id) lives in the fullstack edition's database: send it there
    if (shared && !packed && WEB && FULLSTACK_URL) return location.replace(FULLSTACK_URL + location.search);
    const fallback = () => {
      const saved = localStorage.getItem(SAVE_KEY);
      if (saved) {
        try {
          load(JSON.parse(saved));
          return;
        } catch {}
      }
      const t = TEMPLATES[0];
      load({ title: t.title, ...t.build() });
    };
    const open = (design: Promise<unknown>, failed: string) =>
      design
        .then((d) => load(d))
        .catch(() => {
          say(failed);
          fallback();
        })
        .finally(() => setLoaded(true));
    // the link has done its job: a reload must not bring the shared design back over later edits
    if (packed || shared) window.history.replaceState(null, '', location.pathname);
    if (packed) open(unpackDesign(packed), 'That link is damaged or too large to open.');
    else if (shared && !WEB) open(fetch(`/api/designs/${encodeURIComponent(shared)}`).then((r) => (r.ok ? r.json() : Promise.reject())), 'That shared design was not found.');
    else {
      if (shared) say('Short links (?d=…) are stored by the fullstack edition, and this copy has no database.');
      fallback();
      setLoaded(true);
    }
  }, [load, say]);

  useEffect(() => {
    if (!loaded) return;
    const t = setTimeout(() => localStorage.setItem(SAVE_KEY, JSON.stringify({ title, nodes, edges })), 300);
    return () => clearTimeout(t);
  }, [nodes, edges, title, loaded]);

  // the clock: simulate every tick, advance autoscalers/rollouts/backlogs while running
  useEffect(() => {
    const { graph: g, speed, traffic, pattern } = simSettings;
    // the first call only recomputes (settings or the selection changed); only the interval moves the clock
    const tick = (step = true) => {
      const dt = running && step ? (TICK_MS / 1000) * speed : 0;
      // the traffic of the interval this tick covers, averaged every half second, so a fast-forward tick
      // that spans a spike sends as much as the slow ticks would have
      const steps = Math.max(1, Math.ceil(dt / 0.5));
      let at = 0;
      for (let i = 0; i < steps; i++) at += PATTERNS[pattern].at(clock.current + (dt * (i + 0.5)) / steps);
      clock.current += dt;
      const r = simulate(g, { scale: (traffic * at) / steps, live: liveRef.current, dt });
      if (running) liveRef.current = advance(g, liveRef.current, r, dt);
      if (dt > 0) setHistory((h) => [...h.slice(-119), { in: r.total.in, ok: r.total.ok, lat: r.total.latency }]);
      setRes(r);
      setLive(liveRef.current);
      const now = performance.now();
      const previous = lastTrace.current;
      if (overview && (previous?.settings !== simSettings || (running && now - previous.at >= TAIL_INTERVAL_MS))) {
        lastTrace.current = { settings: simSettings, at: now };
        setTail(traceTail(g, r, { n: 2000, budgetMs: 40 }));
      }
    };
    tick(false);
    if (!running) return;
    const id = setInterval(() => tick(), TICK_MS);
    return () => clearInterval(id);
  }, [running, simSettings, overview]);

  useEffect(() => {
    if (!capacityRequest) return;
    if (capacityRequest.graphKey !== graphKey) {
      clearCapacity();
      return;
    }
    if (capacityRequest.rollout !== rollout) {
      clearCapacity();
      say('The rollout moved on: measure again for the new phase.');
      return;
    }
    const { revision, graph: g, live: snapshot } = capacityRequest;
    let worker: Worker | undefined;
    let timer: number | undefined;
    let closed = false;
    const current = () => !closed && revision === capacityRevision.current;
    const receive = (reply: CapacityReply) => {
      if (!current() || reply.revision !== revision) return;
      setCapacityReply(reply);
      if (reply.ideas !== undefined) {
        closed = true;
        worker?.terminate();
        worker = undefined;
      }
    };
    const fallback = () => {
      worker?.terminate();
      worker = undefined;
      if (!current() || timer !== undefined) return;
      timer = window.setTimeout(() => {
        if (!current()) return;
        try {
          const max = findMax(g, snapshot);
          receive({ revision, max, ideas: max ? upgradeIdeas(g, snapshot, max) : [] });
        } catch {
          clearCapacity();
          say('Could not measure capacity.');
        }
      }, 30);
    };
    try {
      worker = new Worker(new URL('./capacity.worker.ts', import.meta.url), { type: 'module' });
      worker.onmessage = (event: MessageEvent<CapacityReply>) => receive(event.data);
      worker.onerror = (event) => { event.preventDefault(); fallback(); };
      worker.onmessageerror = fallback;
      worker.postMessage({ revision, graph: g, live: snapshot });
    } catch {
      fallback();
    }
    return () => {
      closed = true;
      worker?.terminate();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [capacityRequest, graphKey, rollout, clearCapacity, say]);

  // ---- placing things ----
  const absPos = useCallback((id: string): XYPosition => rf.getInternalNode(id)?.internals.positionAbsolute ?? { x: 0, y: 0 }, [rf]);
  const sizeOf = (n: ToyNode) => ({ w: n.measured?.width ?? Number(n.style?.width ?? 200), h: n.measured?.height ?? Number(n.style?.height ?? 110) });
  const boxAt = useCallback(
    (p: XYPosition, list: ToyNode[], exclude: Set<string>) => {
      let best: ToyNode | undefined;
      let area = Infinity;
      for (const b of list) {
        if (b.type !== 'box' || exclude.has(b.id)) continue;
        const a = absPos(b.id);
        const { w, h } = sizeOf(b);
        if (p.x >= a.x && p.x <= a.x + w && p.y >= a.y && p.y <= a.y + h && w * h < area) {
          best = b;
          area = w * h;
        }
      }
      return best;
    },
    [absPos],
  );
  const addNode = (kind: string, at?: XYPosition) => {
    const k = KIND[kind];
    const isBox = k.role === 'group';
    const w = isBox ? Number(k.defaults.w) : 200;
    const h = isBox ? Number(k.defaults.h) : 110;
    const pane = document.querySelector('.canvas')!.getBoundingClientRect();
    const center = at ?? rf.screenToFlowPosition({ x: pane.left + pane.width / 2, y: pane.top + pane.height / 2 });
    const pos = { x: center.x - w / 2, y: center.y - (isBox ? 24 : h / 2) };
    const parent = boxAt(center, nodes, new Set());
    const pa = parent ? absPos(parent.id) : { x: 0, y: 0 };
    const taken = new Set(nodes.map((n) => n.data.name));
    let name = k.label;
    for (let i = 2; taken.has(name); i++) name = `${k.label} ${i}`;
    const node: ToyNode = {
      id: `${kind}-${Math.random().toString(36).slice(2, 8)}`,
      type: isBox ? 'box' : 'toy',
      position: { x: pos.x - pa.x, y: pos.y - pa.y },
      data: newNodeData(kind, name),
      parentId: parent?.id,
      style: isBox ? { width: w, height: h } : undefined,
      selected: true,
    };
    setNodes((ns) => sortByDepth([...ns.map((n) => ({ ...n, selected: false })), node]));
    setEdges((es) => es.map((e) => ({ ...e, selected: false })));
  };
  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    const kind = e.dataTransfer.getData('application/x-toy');
    if (KIND[kind]) addNode(kind, rf.screenToFlowPosition({ x: e.clientX, y: e.clientY }));
  };
  // drop a node into (or out of) a Docker host / K8s node / zone box
  const onNodeDragStop = (_: unknown, __: ToyNode, dragged: ToyNode[]) => {
    setNodes((ns) => {
      const kids = new Map<string, string[]>();
      for (const n of ns) if (n.parentId) kids.set(n.parentId, [...(kids.get(n.parentId) ?? []), n.id]);
      const family = (id: string, acc = new Set<string>()) => {
        acc.add(id);
        for (const c of kids.get(id) ?? []) family(c, acc);
        return acc;
      };
      let next = ns;
      for (const d of dragged) {
        const a = absPos(d.id);
        const { w, h } = sizeOf(d);
        const target = boxAt({ x: a.x + w / 2, y: a.y + (d.type === 'box' ? 20 : h / 2) }, ns, family(d.id));
        if (target?.id === d.parentId) continue;
        const pa = target ? absPos(target.id) : { x: 0, y: 0 };
        next = next.map((n) => (n.id === d.id ? { ...n, parentId: target?.id, position: { x: a.x - pa.x, y: a.y - pa.y } } : n));
      }
      return next === ns ? ns : sortByDepth(next);
    });
  };
  const onConnect = (c: Connection) => setEdges((es) => addEdge({ ...c, type: 'flow', data: { calls: 1, weight: 1 } }, es));

  // ---- editing ----
  const onNodeData = (id: string, patch: Partial<NodeData>) => rf.updateNodeData(id, patch);
  const onEdgeData = (id: string, patch: { calls?: number; weight?: number }) =>
    setEdges((es) => es.map((e) => (e.id === id ? { ...e, data: { calls: 1, weight: 1, ...e.data, ...patch } } : e)));
  const onDeploy = (id: string, strategy: Strategy | null, badRate: number) => {
    const next = structuredClone(liveRef.current);
    next[id] ??= {};
    if (strategy) next[id].deploy = { strategy, t: 0, badRate };
    else delete next[id].deploy;
    liveRef.current = next;
    setLive(next);
    setLiveRevision((revision) => revision + 1);
    clearCapacity();
    if (strategy && !running) say('The clock is paused: press ▶ to watch the rollout.');
  };
  const onDelete = () => {
    if (selNode) rf.deleteElements({ nodes: [{ id: selNode.id }] });
    else if (selEdge) rf.deleteElements({ edges: [{ id: selEdge.id }] });
  };
  const measure = (g: Graph) => {
    setCapacityRequest({ revision: ++capacityRevision.current, graph: g, graphKey: JSON.stringify(g), rollout: rolloutKey(g, liveRef.current), live: liveRef.current });
    setCapacityReply(undefined);
  };
  const applyIdea = (u: Upgrade) => {
    setNodes((ns) => ns.map((n) => n.id === u.id ? { ...n, data: { ...n.data, ...u.patch } } : n));
    measure({ ...graph, nodes: graph.nodes.map((x) => (x.id === u.id ? { ...x, data: { ...x.data, ...u.patch } } : x)) });
    say(`${u.name}: ${u.change}`);
  };
  const selectNode = (id: string) => {
    setNodes((ns) => ns.map((n) => ({ ...n, selected: n.id === id })));
    setEdges((es) => es.map((e) => ({ ...e, selected: false })));
  };

  // ---- saving and sharing ----
  const exportJson = () => {
    const blob = new Blob([JSON.stringify({ title, nodes, edges }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `${title.replace(/[^\w-]+/g, '-').toLowerCase() || 'design'}.toybox.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  const importJson = (file: File) =>
    file
      .text()
      .then((t) => {
        const d = sanitizeDesign(JSON.parse(t));
        localStorage.setItem(PREV_KEY, JSON.stringify({ title, nodes, edges }));
        load(d);
      })
      .catch(() => say('That file is not an infra-toybox design.'));
  // with a database: a short link to a stored snapshot. Without one (or if saving fails): a link that carries
  // the whole design in its hash, which works on any static host and stores nothing
  const share = async () => {
    let url = '';
    let why = '';
    if (dbOn) {
      const r = await fetch('/api/designs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title, graph: { nodes, edges } }) }).catch(() => null);
      const body = r ? await r.json().catch(() => ({})) : {};
      if (r?.ok && body.id) url = `${location.origin}/?d=${body.id}`;
      else why = `${body.error ?? 'Could not save.'} `;
    }
    const copy = async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false; // plain http, or the permission was refused
      }
    };
    if (url) return say((await copy(url)) ? `Link copied: ${url}` : `Link: ${url}`);
    try {
      url = `${location.origin}${location.pathname}#d=${await packDesign({ title, nodes, edges })}`;
    } catch {
      return say(`${why}This design is too big for a link. Use ⬇ Export to share it as a file.`);
    }
    if (await copy(url)) return say(`${why}Link copied (${fmt(url.length / 1024, 1)} KB): the design rides in the link itself, nothing is stored.`);
    window.history.replaceState(null, '', url);
    say(`${why}Could not copy it automatically, so the link is in the address bar now. The design rides in it; nothing is stored.`);
  };

  const t = res?.total;
  const scaleNow = traffic * PATTERNS[pattern].at(clock.current);
  const categories = [...new Set(KINDS.map((k) => k.category))];
  const q = filter.trim().toLowerCase();

  return (
    <SimContext.Provider value={res}>
      <div className="app">
        <header className="topbar">
          <div className="logo">🧸 infra<span>toybox</span></div>
          <select className="pill" value="" onChange={(e) => e.target.value && loadTemplate(e.target.value)} aria-label="Load a template">
            <option value="">📚 Templates…</option>
            {TEMPLATES.map((x) => <option key={x.id} value={x.id}>{x.emoji} {x.title}</option>)}
          </select>
          <div className="sep" />
          <button className="pill" onClick={() => setRunning(!running)} title="Start / pause the clock (autoscaling, rollouts, backlogs)">{running ? '⏸ Pause' : '▶ Play'}</button>
          <select className="pill" value={speed} onChange={(e) => setSpeed(Number(e.target.value))} aria-label="Clock speed">
            {[1, 5, 20].map((s) => <option key={s} value={s}>{s}x time</option>)}
          </select>
          <label className="pill traffic" title="Multiply every client's traffic">
            🚦 traffic ×{traffic < 1 ? traffic.toFixed(2) : traffic.toFixed(1)}
            <input type="range" min={-1} max={1.7} step={0.01} value={Math.log10(traffic)} onChange={(e) => setTraffic(Number((10 ** Number(e.target.value)).toPrecision(2)))} />
          </label>
          <select className="pill" value={pattern} onChange={(e) => setPattern(e.target.value as Pattern)} aria-label="Traffic pattern">
            {Object.entries(PATTERNS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </select>
          <button className="pill accent" aria-busy={thinking} onClick={() => measure(graph)}>{thinking ? '🔍 Thinking…' : '🔍 How much can it take?'}</button>
          <div className="grow" />
          <button className="pill" onClick={share} title={dbOn ? 'Save a snapshot and copy a short link' : 'Copy a link that carries the whole design (nothing is stored)'}>🔗 Share</button>
          <button className="pill" onClick={exportJson}>⬇ Export</button>
          <label className="pill">
            ⬆ Import
            <input type="file" accept=".json,application/json" hidden onChange={(e) => e.target.files?.[0] && importJson(e.target.files[0])} />
          </label>
        </header>

        <nav className="palette">
          <input className="search" placeholder="Find a part…" value={filter} onChange={(e) => setFilter(e.target.value)} />
          {categories.map((c) => {
            const items = KINDS.filter((k) => k.category === c && (!q || k.label.toLowerCase().includes(q) || k.id.includes(q)));
            if (!items.length) return null;
            return (
              <div key={c} className="cat">
                <h4>{c}</h4>
                <div className="items">
                  {items.map((k) => (
                    <button
                      key={k.id}
                      className="item"
                      style={{ ['--tint' as string]: CATEGORY_COLOR[c] }}
                      draggable
                      onDragStart={(e) => {
                        e.dataTransfer.setData('application/x-toy', k.id);
                        e.dataTransfer.effectAllowed = 'move';
                      }}
                      onClick={() => addNode(k.id)}
                      title={`${k.blurb}\nDrag onto the canvas (or click to add).`}
                    >
                      <span>{k.emoji}</span>
                      {k.label}
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </nav>

        <main className="canvas" onDragOver={(e) => e.preventDefault()} onDrop={onDrop}>
          <ReactFlow
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onNodeDragStop={onNodeDragStop}
            isValidConnection={(c) => c.source !== c.target}
            elevateNodesOnSelect={false}
            defaultEdgeOptions={{ type: 'flow' }}
            minZoom={0.1}
            fitView
            proOptions={{ hideAttribution: false }}
          >
            <Background variant={BackgroundVariant.Dots} gap={22} size={2} color="#e3d5bf" />
            <Controls showInteractive={false} />
            <MiniMap pannable zoomable nodeColor={(n) => CATEGORY_COLOR[KIND[(n.data as NodeData).kind]?.category] ?? '#eee'} maskColor="rgba(251,247,240,.7)" />
          </ReactFlow>
          {!nodes.length && <div className="empty">Drag parts from the left, connect the dots, watch requests flow. Or pick a 📚 template.</div>}
        </main>

        <Inspector node={selNode} edge={selEdge} nodes={nodes} edges={edges} live={live} onNodeData={onNodeData} onEdgeData={onEdgeData} onDeploy={onDeploy} onDelete={onDelete}>
          <input className="title-input" value={title} onChange={(e) => setTitle(e.target.value)} aria-label="Design title" />
          {t && (
            <section className="card stats">
              <dl>
                <dt>Traffic in</dt><dd>{fmt(t.in)} rps <small>(×{scaleNow.toFixed(2)})</small></dd>
                <dt>Succeeding</dt><dd className={t.errorRate > 0.01 ? 'bad' : ''}>{((1 - t.errorRate) * 100).toFixed(t.errorRate > 0 && t.errorRate < 0.001 ? 2 : 1)}%</dd>
                <dt>Avg latency</dt><dd>{fmtMs(t.latency)}</dd>
                <dt>In flight</dt><dd>{fmt(t.inflight, 1)} requests</dd>
              </dl>
              {t.bottleneck && t.bottleneck.util > 0.5 && (
                <p>
                  Busiest part: <a onClick={() => selectNode(t.bottleneck!.id)}>{t.bottleneck.name}</a> {Number.isFinite(t.bottleneck.util) ? `at ${Math.round(t.bottleneck.util * 100)}%` : '(no capacity)'}, limited by {LIMIT_LABEL[t.bottleneck.limit]}.
                </p>
              )}
            </section>
          )}
          <LatencyCard tail={tail} onSelectNode={selectNode} />
          <section className="card">
            <h3>🔍 How much can it take?</h3>
            {thinking && maxInfo === undefined && <p className="muted" role="status">Thinking…</p>}
            {!thinking && maxInfo === undefined && <p className="muted">Press the button at the top: we push traffic up until something breaks.</p>}
            {maxInfo === 'none' && <p className="muted">Add a client (🧑‍💻 Web users) with some traffic first.</p>}
            {maxInfo && maxInfo !== 'none' && (
              <>
                <p className="big">≈ {fmt(maxInfo.saturationRps)} rps</p>
                <p>
                  before errors rise more than 1% or latency passes 1 s (or doubles, if your system is slow even when idle). Plan for about <b>{fmt(maxInfo.plannedRps)} rps</b>, where every part stays under 70% busy (room for spikes and a lost pod).
                </p>
                {maxInfo.backgroundRps !== undefined && (maxInfo.backgroundRps <= 1e-9 ? (
                  <p>
                    Background jobs fail or fall behind at <b>any</b> load: a queue grows without end, or messages go to the dead-letter queue, even though requests succeed. Look at what the consumers call.
                  </p>
                ) : (
                  <p>
                    Background work keeps up only to <b>{fmt(maxInfo.backgroundRps, maxInfo.backgroundRps < 10 ? 2 : 0)} rps</b>: past that a queue grows without end (or jobs go to the dead-letter queue) even though requests still succeed.
                  </p>
                ))}
                <p>
                  At that load about <b>{fmt(maxInfo.concurrent, 1)}</b> requests are in flight at once, roughly <b>{fmt(maxInfo.plannedRps * THINK_SEC)}</b> active users if each clicks every {THINK_SEC} s.
                </p>
                {maxInfo.breaksAt && (
                  <p>
                    Breaks first: <a onClick={() => selectNode(maxInfo.breaksAt!.id)}>{maxInfo.breaksAt.name}</a> ({LIMIT_LABEL[maxInfo.breaksAt.limit]}).
                  </p>
                )}
                {ideas === undefined && <p className="muted small" role="status">Trying upgrades…</p>}
                {Array.isArray(ideas) && ideas.length > 0 && (
                  <div className="ideas">
                    <p><b>What if you upgrade?</b> Each line doubles one thing and measures again:</p>
                    {ideas.map((u) => (
                      <div className="idea" key={u.id + u.change}>
                        <div>
                          <a onClick={() => selectNode(u.id)}>{u.name}</a>: {u.change}
                          <br />
                          <b>≈ {fmt(u.saturationRps)} rps</b> (×{(u.saturationRps / maxInfo.saturationRps).toFixed(1)})
                          {u.next && <span className="muted">, then {u.next.name} ({LIMIT_LABEL[u.next.limit]})</span>}
                        </div>
                        <button className="btn" onClick={() => applyIdea(u)}>Apply</button>
                      </div>
                    ))}
                  </div>
                )}
                {Array.isArray(ideas) && ideas.length === 0 && maxInfo.breaksAt && (
                  <p className="muted small">Doubling specs doesn't move this one. Change the design instead: cache it, make fewer calls, or move work to a queue.</p>
                )}
                <button className="btn" onClick={() => setTraffic(Number((maxInfo.saturationRps / maxInfo.base).toPrecision(2)))}>Set traffic to that and watch</button>
                <p className="muted small">Autoscaled services count at their HPA max when their CPU can reach the target (one that can't, never scales). Change something (runtime, vCPU, workers, DB) and press again.</p>
              </>
            )}
          </section>
          <section className="card help">
            <h3>How to play</h3>
            <ul>
              <li>Drag parts from the left. Drop services into a 🐳 Docker host or 🖥️ K8s node box to share its CPU.</li>
              <li>Connect right dot → left dot: “this calls that”. Click a wire to set calls per request.</li>
              <li>Click a part to tune it, paste code, deploy a new version, or 💥 kill it.</li>
              <li>{Object.entries(MOOD_FACE).map(([k, v]) => `${v} ${k}`).join(' · ')}</li>
            </ul>
          </section>
        </Inspector>

        <footer className="statusbar">
          {t && (
            <>
              <span>🚦 {fmt(t.in)} rps</span>
              <span className={t.errorRate > 0.01 ? 'bad' : 'ok'}>✅ {fmt(t.ok)} ok</span>
              <span className={t.errorRate > 0.01 ? 'bad' : ''}>❌ {(t.errorRate * 100).toFixed(1)}%</span>
              <span>⏱ {fmtMs(t.latency)}</span>
              <span>🧵 {fmt(t.inflight, 1)} in flight</span>
              <span className="muted">⏰ t = {Math.round(clock.current)} s</span>
            </>
          )}
          <Spark data={history} />
        </footer>

        {toast && (
          <div className="toast" role="status">
            {toast.msg}
            {toast.action && <button className="btn" onClick={() => { toast.action!.run(); setToast(null); }}>{toast.action.label}</button>}
          </div>
        )}
      </div>
    </SimContext.Provider>
  );
}

function Spark({ data }: { data: Sample[] }) {
  if (data.length < 2) return <svg className="spark" />;
  const W = 260;
  const H = 34;
  const max = Math.max(1, ...data.map((d) => d.in));
  const line = (f: (d: Sample) => number) => data.map((d, i) => `${(i / 119) * W},${H - (f(d) / max) * (H - 2) - 1}`).join(' ');
  return (
    <svg className="spark" viewBox={`0 0 ${W} ${H}`} width={W} height={H} aria-label="traffic history">
      <polyline points={line((d) => d.in)} fill="none" stroke="#9b8fb5" strokeWidth={1.5} />
      <polyline points={line((d) => d.ok)} fill="none" stroke="#3fb37f" strokeWidth={2} />
    </svg>
  );
}
