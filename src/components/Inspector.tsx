'use client';

import { Fragment, useContext, useState } from 'react';
import { FIELDS, KIND, RUNTIMES, fmt, fmtMs, type NodeData, type Value } from '@/sim/catalog';
import { analyzeCode, type CodeAnalysis } from '@/sim/analyzer';
import type { Live, NodeStats, Strategy } from '@/sim/engine';
import { LIMIT_LABEL, MOOD_FACE, SimContext, type FlowEdge, type ToyNode } from './parts';

type Props = {
  node?: ToyNode;
  edge?: FlowEdge;
  nodes: ToyNode[];
  edges: FlowEdge[];
  live: Live;
  onNodeData: (id: string, patch: Partial<NodeData>) => void;
  onEdgeData: (id: string, patch: { calls?: number; weight?: number }) => void;
  onDeploy: (id: string, strategy: Strategy | null, badRate: number) => void;
  onDelete: () => void;
  children?: React.ReactNode; // overview shown when nothing is selected
};

export default function Inspector(p: Props) {
  if (p.edge) return <EdgePanel {...p} edge={p.edge} />;
  if (p.node) return <NodePanel key={p.node.id} {...p} node={p.node} />;
  return <aside className="inspector">{p.children}</aside>;
}

function EdgePanel({ edge, nodes, onEdgeData, onDelete }: Props & { edge: FlowEdge }) {
  const res = useContext(SimContext);
  const from = nodes.find((x) => x.id === edge.source);
  const to = nodes.find((x) => x.id === edge.target);
  const s = res?.edges[edge.id];
  const fromRole = from ? KIND[from.data.kind]?.role : undefined;
  return (
    <aside className="inspector">
      <h2>
        🔗 {from?.data.name} → {to?.data.name}
      </h2>
      <p className="muted">{s ? `${fmt(s.rps)} requests/s on this wire, ${(s.ok * 100).toFixed(1)}% succeed downstream.` : ''}</p>
      <NumberField label="Calls per request" help="How many times one incoming request calls this target (3 DB queries = 3). Used by clients and services." value={edge.data?.calls ?? 1} min={0} step={1} onChange={(v) => onEdgeData(edge.id, { calls: v })} />
      {(fromRole === 'router' || fromRole === 'cache' || fromRole === 'queue') && (
        <NumberField label="Weight" help="Share of traffic for round-robin balancing." value={edge.data?.weight ?? 1} min={0} step={1} onChange={(v) => onEdgeData(edge.id, { weight: v })} />
      )}
      <button className="btn danger" onClick={onDelete}>Delete connection</button>
    </aside>
  );
}

function NodePanel({ node, edges, nodes, live, onNodeData, onEdgeData, onDeploy, onDelete }: Props & { node: ToyNode }) {
  const res = useContext(SimContext);
  const d = node.data;
  const k = KIND[d.kind];
  const st = res?.nodes[node.id];
  const set = (key: string, v: Value) => {
    const patch: Partial<NodeData> = { [key]: v };
    if (key === 'runtime') {
      const rt = RUNTIMES[v as string];
      patch.workers = rt.workers;
      patch.threads = rt.threads || 1;
    }
    onNodeData(node.id, patch);
  };
  return (
    <aside className="inspector">
      <div className="insp-head" style={{ ['--tint' as string]: 'var(--paper)' }}>
        <span className="insp-emoji">{k.emoji}</span>
        <div>
          <input className="name-input" value={d.name} onChange={(e) => onNodeData(node.id, { name: e.target.value })} aria-label="Name" />
          <div className="muted">{k.label}</div>
        </div>
      </div>
      <p className="blurb">{k.blurb}</p>

      {st && k.role !== 'group' && (
        <section className="card stats">
          <div className="stats-mood">
            {MOOD_FACE[st.mood]} {st.limit !== 'none' && st.in > 0 ? <>limited by <b>{LIMIT_LABEL[st.limit]}</b></> : st.in > 0 ? 'cruising' : 'no traffic yet'}
          </div>
          <dl>
            <dt>In</dt><dd>{fmt(st.in)} rps</dd>
            <dt>Capacity</dt><dd>{fmt(st.capacity)} rps</dd>
            <dt>Busy</dt><dd className={st.util > 1 ? 'bad' : st.util > 0.85 ? 'warn' : ''}>{st.capacity > 0 && Number.isFinite(st.util) ? `${Math.round(st.util * 100)}%` : 'no capacity'}</dd>
            <dt>Latency</dt><dd>{fmtMs(st.latency)}{st.own < st.latency - 0.05 ? <small> ({fmtMs(st.own)} here)</small> : null}</dd>
            <dt>In flight</dt><dd>{fmt(st.inflight, 1)}</dd>
            <dt>Success</dt><dd className={st.success < 0.99 ? 'bad' : ''}>{(st.success * 100).toFixed(st.success < 0.999 ? 1 : 0)}%</dd>
            {st.dropped > 0.5 && <><dt>Failing</dt><dd className="bad">{fmt(st.dropped)} rps</dd></>}
            {st.limited > 0.5 && <><dt>429s</dt><dd className="warn">{fmt(st.limited)} rps</dd></>}
            {st.replicas !== undefined && <><dt>Pods</dt><dd>{st.replicas}{st.pending ? ` (+${st.pending} starting)` : ''}{st.unscheduled ? `, ${st.unscheduled} Pending (no room)` : ''}</dd></>}
            {st.mem !== undefined && <><dt>Memory/pod</dt><dd className={st.mem > (st.memCap ?? Infinity) ? 'bad' : ''}>{fmt(st.mem)} / {fmt(st.memCap ?? 0)} MB</dd></>}
            {st.backlog !== undefined && <><dt>Backlog</dt><dd>{fmt(st.backlog)} msgs ({st.lag && st.lag > 0 ? '+' : ''}{fmt(st.lag ?? 0)}/s)</dd></>}
          </dl>
          {st.notes.length > 0 && (
            <ul className="notes">
              {st.notes.map((x, i) => <li key={i}>{x}</li>)}
            </ul>
          )}
        </section>
      )}
      {st?.runtime && st.in > 0 && <RuntimeCard st={st} />}
      {k.role === 'group' && res?.groups[node.id] && <GroupNotes id={node.id} nodes={nodes} />}

      <section className="card">
        <h3>Settings</h3>
        {k.fields.map((key) => {
          const f = FIELDS[key];
          if (!f || (f.show && !f.show(d))) return null;
          if (f.type === 'toggle') return (
            <label key={key} className="field toggle" title={f.help}>
              <input type="checkbox" checked={!!d[key]} onChange={(e) => set(key, e.target.checked)} />
              <span>{f.label}</span>
              {f.help && <small>{f.help}</small>}
            </label>
          );
          if (f.type === 'select') return (
            <label key={key} className="field">
              <span>{f.label}</span>
              <select value={String(d[key])} onChange={(e) => set(key, e.target.value)}>
                {f.options!.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
              </select>
            </label>
          );
          return <NumberField key={key} label={f.label} unit={f.unit} help={f.help} value={Number(d[key] ?? 0)} min={f.min} max={f.max} step={f.step} onChange={(v) => set(key, v)} />;
        })}
        <label className="field toggle chaos">
          <input type="checkbox" checked={!!d.down} onChange={(e) => onNodeData(node.id, { down: e.target.checked })} />
          <span>💥 Down (chaos test)</span>
          <small>{k.role === 'group' ? 'Everything inside goes down with it.' : 'Load balancers stop sending traffic here.'}</small>
        </label>
      </section>

      {k.role === 'service' && <DeployPanel id={node.id} live={live} onDeploy={onDeploy} />}
      {k.role === 'service' && <CodePanel node={node} edges={edges} nodes={nodes} onNodeData={onNodeData} onEdgeData={onEdgeData} />}
      <button className="btn danger" onClick={onDelete}>Remove {k.label}</button>
    </aside>
  );
}

function GroupNotes({ id, nodes }: { id: string; nodes: ToyNode[] }) {
  const res = useContext(SimContext)!;
  const g = res.groups[id];
  const inside = nodes.filter((x) => x.parentId === id).length;
  return (
    <section className="card stats">
      <p>
        {inside} thing{inside === 1 ? '' : 's'} directly inside.{' '}
        {g.cpuCap > 0 && <>CPU wanted {g.cpu.toFixed(1)} of {g.cpuCap} vCPU, memory {(g.mem / 1024).toFixed(1)} of {(g.memCap / 1024).toFixed(0)} GB.</>}
      </p>
      {g.contention < 0.99 && <p className="bad">Oversubscribed: containers get only {Math.round(g.contention * 100)}% of the CPU they want. Add a bigger host or spread them out.</p>}
      {g.memCap > 0 && g.mem > g.memCap && <p className="bad">Memory overcommitted: the kernel OOM killer will start picking victims.</p>}
      {g.cpuCap === 0 && <p className="muted">Grouping only. Drop things in to organise; toggle Down to rehearse an outage.</p>}
    </section>
  );
}

const STRATEGIES: { id: Strategy; label: string; tip: string }[] = [
  { id: 'rolling', label: '🔄 Rolling update', tip: 'Replace pods a few at a time (k8s default). No downtime, both versions live for a while.' },
  { id: 'blue-green', label: '🟦🟩 Blue-green', tip: 'Start a full copy, then switch all traffic at once. Needs 2x capacity during the switch.' },
  { id: 'canary', label: '🐤 Canary', tip: '10% → 50% → 100%. Errors on the canary trigger an automatic rollback.' },
  { id: 'recreate', label: '💣 Recreate', tip: 'Stop everything, start the new version. Simple, with downtime.' },
];

function DeployPanel({ id, live, onDeploy }: { id: string; live: Live; onDeploy: Props['onDeploy'] }) {
  const [strategy, setStrategy] = useState<Strategy>('rolling');
  const [bad, setBad] = useState(0);
  const dep = live[id]?.deploy;
  return (
    <section className="card">
      <h3>🚀 Deploy a new version</h3>
      <div className="seg">
        {STRATEGIES.map((s) => (
          <button key={s.id} className={strategy === s.id ? 'on' : ''} onClick={() => setStrategy(s.id)} title={s.tip}>{s.label}</button>
        ))}
      </div>
      <p className="muted small">{STRATEGIES.find((s) => s.id === strategy)!.tip}</p>
      <label className="field">
        <span>New version is buggy: {Math.round(bad * 100)}% of its requests fail</span>
        <input type="range" min={0} max={1} step={0.05} value={bad} onChange={(e) => setBad(Number(e.target.value))} />
      </label>
      <div className="row">
        <button className="btn primary" onClick={() => onDeploy(id, strategy, bad)}>Deploy</button>
        {dep && <button className="btn" onClick={() => onDeploy(id, null, 0)}>↩ Roll back</button>}
      </div>
      {dep && (
        <p className="small">
          {dep.rolledBack ? '↩ Rolled back automatically: the canary failed its checks.' : dep.done ? '⚠️ The bad version is fully live. Roll back!' : `In progress: ${dep.strategy}, ${Math.round(dep.t)} s in. Press ▶ if the clock is paused.`}
        </p>
      )}
    </section>
  );
}

const SAMPLE = `@Get(':id/orders')
async orders(@Param('id') id: string) {
  const user = await this.prisma.user.findUnique({ where: { id } });
  const orders = await this.prisma.order.findMany({ where: { userId: id } });
  for (const o of orders) {
    o.items = await this.prisma.item.findMany({ where: { orderId: o.id } });
  }
  await this.redis.set(\`orders:\${id}\`, JSON.stringify(orders));
  return orders;
}`;

function CodePanel({ node, edges, nodes, onNodeData, onEdgeData }: { node: ToyNode; edges: FlowEdge[]; nodes: ToyNode[]; onNodeData: Props['onNodeData']; onEdgeData: Props['onEdgeData'] }) {
  const [code, setCode] = useState('');
  const [result, setResult] = useState<CodeAnalysis | null>(null);
  const [applied, setApplied] = useState('');
  const out = edges.filter((e) => e.source === node.id);
  const roleOf = (e: FlowEdge) => KIND[nodes.find((x) => x.id === e.target)?.data.kind ?? '']?.role;
  const apply = () => {
    if (!result) return;
    const patch: Partial<NodeData> = { cpuMs: result.cpuMs, waitMs: result.waitMs, cryptoMs: result.cryptoMs, blockMs: result.blockMs };
    const done: string[] = [`CPU ${result.cpuMs} ms`];
    if (result.blockMs) done.push(`blocks the loop ${result.blockMs} ms`);
    if (result.cryptoMs) done.push(`hashing ${result.cryptoMs} ms`);
    if (node.data.runtime === 'dotnet') {
      patch.syncOverAsync = result.syncOverAsync;
      if (result.syncOverAsync) done.push('blocks on async');
    }
    if (RUNTIMES[node.data.runtime as string]?.model === 'event-loop' && RUNTIMES[node.data.runtime as string]?.gc === 'cpython') {
      patch.handlers = result.handlers ?? 'async'; // code that waits properly puts it back
      if (result.handlers) done.push(result.handlers === 'blocking' ? 'sync I/O blocks the loop' : 'def routes on the thread pool');
    }
    if (node.data.runtime === 'spring-vt') {
      patch.pinned = result.pinned;
      if (result.pinned) done.push('pinned virtual threads');
    }
    onNodeData(node.id, patch);
    const byRole: [string, number, string][] = [
      ['database', result.dbCalls, 'DB'],
      ['cache', result.cacheCalls, 'cache'],
      ['queue', result.publishes, 'queue'],
      ['external', result.httpCalls, 'HTTP'],
      ['service', result.httpCalls, 'HTTP'],
    ];
    for (const [role, count, label] of byRole) {
      const e = out.find((x) => roleOf(x) === role);
      if (e && count > 0) {
        onEdgeData(e.id, { calls: count });
        done.push(`${label} calls ${count}`);
      }
    }
    setApplied(`Applied: ${done.join(', ')}.`);
  };
  return (
    <section className="card">
      <h3>🧪 Paste a handler</h3>
      <p className="muted small">Any language. We count queries, cache and HTTP calls, loops and heavy work, then estimate cost per request.</p>
      <textarea value={code} onChange={(e) => setCode(e.target.value)} placeholder="Paste your controller / handler code here" rows={8} spellCheck={false} />
      <div className="row">
        <button className="btn primary" onClick={() => { setResult(analyzeCode(code, 1)); setApplied(''); }} disabled={!code.trim()}>Analyze</button>
        <button className="btn" onClick={() => { setCode(SAMPLE); setResult(analyzeCode(SAMPLE, 1)); setApplied(''); }}>Try a sample</button>
      </div>
      {result && (
        <div className="analysis">
          <dl>
            <dt>Language</dt><dd>{result.language}</dd>
            <dt>CPU work</dt><dd>{result.cpuMs} ms <small>(Go-equivalent)</small></dd>
            <dt>DB queries</dt><dd>{result.dbCalls}</dd>
            <dt>Cache ops</dt><dd>{result.cacheCalls}</dd>
            <dt>HTTP calls</dt><dd>{result.httpCalls}</dd>
            <dt>Publishes</dt><dd>{result.publishes}</dd>
            {result.waitMs > 0 && <><dt>Waits</dt><dd>{result.waitMs} ms</dd></>}
            {result.blockMs > 0 && <><dt>Blocks loop</dt><dd>{result.blockMs} ms</dd></>}
          </dl>
          {result.findings.length > 0 && (
            <ul className="findings">
              {result.findings.map((f, i) => (
                <li key={i} className={f.level}>
                  {f.level === 'bad' ? '🚨' : f.level === 'warn' ? '⚠️' : '💡'} {f.line ? <b>L{f.line} </b> : null}{f.message}
                </li>
              ))}
            </ul>
          )}
          <button className="btn primary" onClick={apply}>Apply to this service</button>
          {applied && <p className="small ok">{applied} Connect a database / cache / API first if a count was skipped.</p>}
        </div>
      )}
    </section>
  );
}

function NumberField({ label, unit, help, value, min, max, step, onChange }: { label: string; unit?: string; help?: string; value: number; min?: number; max?: number; step?: number; onChange: (v: number) => void }) {
  return (
    <label className="field" title={help}>
      <span>
        {label}
        {unit && <small> {unit}</small>}
      </span>
      <input
        type="number"
        value={Number.isFinite(value) ? value : 0}
        min={min}
        max={max}
        step={step ?? 'any'}
        onChange={(e) => {
          const v = e.target.valueAsNumber;
          if (Number.isFinite(v)) onChange(max !== undefined ? Math.min(max, Math.max(min ?? -Infinity, v)) : Math.max(min ?? -Infinity, v));
        }}
      />
      {help && <small>{help}</small>}
    </label>
  );
}

// what the language runtime is doing under this load
function RuntimeCard({ st }: { st: NodeStats }) {
  const rt = st.runtime!;
  const limit = Number.isFinite(rt.heapLimitMB) ? rt.heapLimitMB : Math.max(rt.heapMB, st.memCap ?? rt.heapMB); // no heap limit: the container is the limit
  const pct = (v: number) => `${Math.min(100, (v / Math.max(limit, 1e-9)) * 100)}%`;
  const top = [...rt.pauses].sort((a, b) => b.perSec * b.ms - a.perSec * a.ms).slice(0, 3);
  return (
    <section className="card stats rt-card">
      <h3>🧬 Runtime internals</h3>
      <p className="muted small">{rt.gc}</p>
      <div className="rt-heap" title={`live ${fmt(rt.liveMB)} MiB, heap ${fmt(rt.heapMB)} MiB, limit ${Number.isFinite(rt.heapLimitMB) ? fmt(rt.heapLimitMB) + ' MiB' : 'container'}`}>
        <span className="rt-heap-total" style={{ width: pct(rt.heapMB) }} />
        <span className="rt-heap-live" style={{ width: pct(rt.liveMB) }} />
      </div>
      <div className="rt-heap-legend small muted">
        <span>live {fmt(rt.liveMB)} MiB</span>
        <span>heap {fmt(rt.heapMB)}</span>
        <span>{Number.isFinite(rt.heapLimitMB) ? `limit ${fmt(rt.heapLimitMB)}` : 'no heap limit'}</span>
      </div>
      <dl>
        <dt>GC CPU</dt><dd className={rt.gcCpu > 0.15 ? 'bad' : rt.gcCpu > 0.05 ? 'warn' : ''}>{(rt.gcCpu * 100).toFixed(rt.gcCpu < 0.01 ? 2 : 1)}% of CPU <small>({(rt.gcOfLimit * 100).toFixed(1)}% of limit)</small></dd>
        {top.map((p) => (
          <Fragment key={p.label}><dt>{p.label}</dt><dd>{p.perSec >= 1 ? `${p.perSec.toFixed(1)}/s` : `every ${fmtSec(1 / p.perSec)}`} × {fmtMs(p.ms)}</dd></Fragment>
        ))}
        <dt>Runnable threads</dt><dd>{rt.threads}</dd>
        <dt>CFS throttled</dt><dd className={rt.throttled > 0.1 ? 'bad' : rt.throttled > 0.01 ? 'warn' : ''}>{(rt.throttled * 100).toFixed(rt.throttled > 0 && rt.throttled < 0.01 ? 2 : 0)}% of periods</dd>
        {rt.coldPods > 0 && <><dt>Warming up</dt><dd className="warn">{rt.coldPods} pod{rt.coldPods > 1 ? 's' : ''}, {Math.round(rt.warm * 100)}% capacity</dd></>}
        {rt.poolThreads !== undefined && Number.isFinite(rt.poolThreads) && <><dt>Thread pool</dt><dd>{fmt(rt.poolThreads)} threads</dd></>}
      </dl>
    </section>
  );
}

function fmtSec(s: number) {
  if (s < 60) return `${s.toFixed(s < 10 ? 1 : 0)} s`;
  if (s < 3600) return `${(s / 60).toFixed(0)} min`;
  return `${(s / 3600).toFixed(0)} h`;
}
