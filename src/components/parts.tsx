'use client';

import { createContext, memo, useContext } from 'react';
import { BaseEdge, EdgeLabelRenderer, Handle, NodeResizer, Position, getBezierPath, type EdgeProps, type NodeProps, type Node, type Edge } from '@xyflow/react';
import { CATEGORY_COLOR, KIND, RUNTIMES, fmt, fmtMs, type NodeData } from '@/sim/catalog';
import type { Mood, SimResult } from '@/sim/engine';

export type ToyNode = Node<NodeData, 'toy' | 'box'>;
export type FlowEdge = Edge<{ calls: number; weight: number }, 'flow'>;

export const SimContext = createContext<SimResult | null>(null);

export const MOOD_FACE: Record<Mood, string> = { idle: '😴', chill: '😊', busy: '🙂', sweaty: '🥵', fire: '🔥', dead: '💀' };
export const LIMIT_LABEL: Record<string, string> = {
  cpu: 'CPU',
  'blocked-loop': 'a blocked event loop',
  concurrency: 'jobs at once (concurrency)',
  threads: 'request threads',
  'db-pool': 'DB connection pool',
  'max-connections': 'max_connections',
  instances: 'instances',
  quota: 'service quota',
  'rate-limit': 'rate limit',
  memory: 'memory (OOMKilled)',
  heap: 'heap limit (language OOM)',
  threadpool: 'libuv thread pool',
  disk: 'disk (data > RAM)',
  down: 'it is down',
  none: 'nothing',
};

function subtitle(d: NodeData): string {
  const k = KIND[d.kind];
  if (k.role === 'service') {
    const rt = RUNTIMES[d.runtime as string];
    const w = rt && !rt.allCores && Number(d.workers) > 1 ? ` · ${d.workers}w` : '';
    return `${d.vCPU} vCPU · ${d.ramGB} GB${w}`;
  }
  if (k.role === 'database') return d.managed ? 'managed' : `${d.vCPU} vCPU · ${d.ramGB} GB${Number(d.readReplicas) ? ` · +${d.readReplicas} replica` : ''}`;
  if (k.role === 'router') return d.managed ? 'managed' : `${d.instances} × ${d.vCPU} vCPU`;
  if (k.role === 'source') return `${fmt(Number(d.rps))} rps`;
  if (k.role === 'cache') return `${d.instances} shard · hit ${Math.round(Number(d.hitRate) * 100)}%`;
  if (k.role === 'queue') return d.fanout ? 'pub/sub' : 'work queue';
  return k.label;
}

export const ToyNodeView = memo(function ToyNodeView({ id, data, selected }: NodeProps<ToyNode>) {
  const res = useContext(SimContext);
  const st = res?.nodes[id];
  const k = KIND[data.kind];
  if (!k) return null;
  const mood: Mood = st?.mood ?? 'idle';
  const replicas = st?.replicas ?? (k.role === 'service' ? Number(data.replicas) : 1);
  const util = st && !Number.isNaN(st.util) ? Math.min(1, st.util) : 0; // a dead part shows a full bar
  const capacityLabel = st && st.capacity > 0 && Number.isFinite(st.util) ? `${Math.round(st.util * 100)}% of capacity` : 'no capacity';
  const stack = Math.min(3, replicas - 1);
  return (
    <div className={`toy mood-${mood}${selected ? ' selected' : ''}${data.down ? ' is-down' : ''}`} data-stack={stack} style={{ ['--tint' as string]: CATEGORY_COLOR[k.category] }}>
      {k.role !== 'source' && <Handle type="target" position={Position.Left} />}
      <div className="toy-avatar" aria-hidden>
        <span className="toy-emoji">{k.emoji}</span>
        <span className="toy-mood" title={mood}>{MOOD_FACE[mood]}</span>
      </div>
      <div className="toy-body">
        <div className="toy-name" title={data.name}>{data.name}</div>
        <div className="toy-sub">{subtitle(data)}</div>
        {k.role !== 'source' && (
          <div className="toy-bar" title={st ? capacityLabel : ''}>
            <i style={{ width: `${util * 100}%` }} />
          </div>
        )}
        <div className="toy-stats">
          {st && st.in > 0 ? (
            <>
              <b>{fmt(st.in)}</b>/s · {fmtMs(st.latency)}
              {st.dropped + st.limited > 0.5 && <span className="bad"> · {fmt(st.dropped + st.limited)} err</span>}
            </>
          ) : (
            <span className="muted">idle</span>
          )}
        </div>
        {(st?.backlog ?? 0) > 0.5 && <div className="toy-backlog">📥 backlog {fmt(st!.backlog!)}</div>}
      </div>
      {replicas > 1 && <span className="toy-replicas">×{replicas}{st?.pending ? <small>+{st.pending}</small> : null}</span>}
      {(st?.newShare ?? 0) > 0 && (st?.newShare ?? 0) < 1 && <span className="toy-deploy">🚀 {Math.round(st!.newShare! * 100)}%</span>}
      <Handle type="source" position={Position.Right} />
    </div>
  );
});

export const BoxNodeView = memo(function BoxNodeView({ id, data, selected }: NodeProps<ToyNode>) {
  const res = useContext(SimContext);
  const g = res?.groups[id];
  const k = KIND[data.kind];
  if (!k) return null;
  const host = data.vCPU !== undefined;
  return (
    <div className={`box box-${data.kind}${data.down ? ' is-down' : ''}${selected ? ' selected' : ''}`}>
      <NodeResizer isVisible={selected} minWidth={220} minHeight={160} />
      <header>
        <span className="box-emoji">{k.emoji}</span>
        <b title={k.label}>{data.name}</b>
        {!host && <small>{k.label}</small>}
        {data.down && <span className="bad">💥 down</span>}
        {host && g && (
          <span className="box-meters">
            <Meter label="CPU" used={g.cpu} cap={g.cpuCap} unit="vCPU" />
            <Meter label="RAM" used={g.mem / 1024} cap={g.memCap / 1024} unit="GB" />
          </span>
        )}
      </header>
    </div>
  );
});

function Meter({ label, used, cap, unit }: { label: string; used: number; cap: number; unit: string }) {
  const p = cap > 0 ? used / cap : 0;
  return (
    <div className={`meter${p > 1 ? ' over' : p > 0.8 ? ' warm' : ''}`} title={`${used.toFixed(1)} / ${cap} ${unit}`}>
      <span>{label}</span>
      <div><i style={{ width: `${Math.min(1, p) * 100}%` }} /></div>
      <span>{used.toFixed(1)}/{cap}</span>
    </div>
  );
}

export const FlowEdgeView = memo(function FlowEdgeView(props: EdgeProps<FlowEdge>) {
  const res = useContext(SimContext);
  const s = res?.edges[props.id];
  const [path, lx, ly] = getBezierPath(props);
  const rps = s?.rps ?? 0;
  const ok = s?.ok ?? 1;
  const color = rps <= 0 ? '#c9bfae' : ok >= 0.99 ? '#3fb37f' : ok >= 0.9 ? '#f2a33a' : '#e5484d';
  const dots = rps > 0 ? Math.max(1, Math.min(6, Math.round(Math.log10(rps + 1) * 1.6))) : 0;
  const dur = 2.2;
  const calls = props.data?.calls ?? 1;
  return (
    <>
      <BaseEdge id={props.id} path={path} style={{ stroke: color, strokeWidth: 1.5 + Math.min(5, Math.log10(rps + 1)), opacity: props.selected ? 1 : 0.75 }} />
      {Array.from({ length: dots }, (_, i) => (
        <circle key={i} className="flow-dot" r={4} fill={color}>
          <animateMotion dur={`${dur}s`} repeatCount="indefinite" path={path} begin={`${(-i * dur) / dots}s`} />
        </circle>
      ))}
      <EdgeLabelRenderer>
        <div className={`edge-label${props.selected ? ' selected' : ''}`} style={{ transform: `translate(-50%, -50%) translate(${lx}px, ${ly}px)`, zIndex: 1001 }}>
          {rps > 0 ? `${fmt(rps)}/s` : '·'}
          {calls !== 1 && <b> ×{calls}</b>}
        </div>
      </EdgeLabelRenderer>
    </>
  );
});
