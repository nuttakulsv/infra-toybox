'use client';

import { useState, type JSX } from 'react';
import { fmt, fmtMs } from '@/sim/catalog';
import type { Tail, Trace, SpanPart } from '@/sim/tracer';

const TRACE_CHOICES = [
  { id: 'p50', label: 'Typical (p50)' },
  { id: 'p99', label: 'Slow (p99)' },
  { id: 'worst', label: 'Slowest (incl. failed)' },
] as const;

const PARTS: { id: SpanPart; label: string }[] = [
  { id: 'net', label: 'network' },
  { id: 'queue', label: 'queue' },
  { id: 'work', label: 'CPU' },
  { id: 'gc', label: 'GC' },
  { id: 'throttle', label: 'throttled' },
];

const DECADES = [
  { ms: 1, label: '1 ms' },
  { ms: 10, label: '10 ms' },
  { ms: 100, label: '100 ms' },
  { ms: 1000, label: '1 s' },
  { ms: 10000, label: '10 s' },
];

function chipTone(ms: number) {
  if (Number.isNaN(ms)) return '';
  if (ms < 100) return 'tail-chip-calm';
  if (ms < 500) return 'tail-chip-warn';
  return 'tail-chip-bad';
}

function LatencyHistogram({ tail }: { tail: Tail }) {
  const { hist } = tail;
  if (!hist.length) return <p className="muted small">No latency samples yet.</p>;

  const lo = hist[0].lo;
  const hi = hist[hist.length - 1].hi;
  const left = 18;
  const right = 282;
  const top = 24;
  const bottom = 72;
  const x = (ms: number) => left + (right - left) * Math.log(Math.max(lo, Math.min(ms, hi)) / lo) / Math.log(hi / lo);
  const tallest = Math.max(1, ...hist.map((b) => Math.sqrt(b.ok + b.err)));

  return (
    <svg className="tail-chart" viewBox="0 0 300 90" role="img" aria-label="Latency histogram">
      {hist.map((bucket) => {
        const count = bucket.ok + bucket.err;
        const height = (bottom - top) * Math.sqrt(count) / tallest;
        const okHeight = count ? height * bucket.ok / count : 0;
        const width = Math.max(0, x(bucket.hi) - x(bucket.lo) - 1.5);
        const lower = fmtMs(bucket.lo);
        const upper = fmtMs(bucket.hi);
        const unit = upper.slice(upper.lastIndexOf(' '));
        const range = `${lower.endsWith(unit) ? lower.slice(0, -unit.length) : lower}–${upper}`;
        return (
          <g key={bucket.lo}>
            <title>{range}: {fmt(bucket.ok)} ok, {fmt(bucket.err)} failed</title>
            <rect x={x(bucket.lo)} y={top} width={width} height={bottom - top} fill="transparent" />
            <rect x={x(bucket.lo)} y={bottom - okHeight} width={width} height={okHeight} fill="#3b3355" opacity={0.8} />
            <rect x={x(bucket.lo)} y={bottom - height} width={width} height={height - okHeight} fill="var(--bad)" />
          </g>
        );
      })}
      <line className="tail-axis" x1={left} y1={bottom} x2={right} y2={bottom} />
      {DECADES.filter(({ ms }) => ms >= lo && ms <= hi).map(({ ms, label }) => (
        <g key={ms}>
          <line className="tail-axis" x1={x(ms)} y1={bottom} x2={x(ms)} y2={bottom + 3} />
          <text className="tail-axis-text" x={x(ms)} y={85} textAnchor="middle">{label}</text>
        </g>
      ))}
      {(['p50', 'p99'] as const).map((percentile, i) => {
        if (!Number.isFinite(tail[percentile])) return null;
        const marker = x(tail[percentile]);
        const labelY = 10 + i * 11;
        return (
          <g key={percentile} className="tail-marker">
            <line x1={marker} y1={labelY + 2} x2={marker} y2={bottom} />
            <text x={marker} y={labelY} textAnchor="middle">{percentile}</text>
          </g>
        );
      })}
    </svg>
  );
}

export function LatencyCard({ tail, onSelectNode }: { tail: Tail | null; onSelectNode: (id: string) => void }): JSX.Element {
  const [choice, setChoice] = useState<keyof Tail['traces']>('p99');

  if (!tail) return (
    <section className="card tail-card">
      <h3>⏱️ Latency, request by request</h3>
      <p className="muted">Add a client with traffic to see the latency spread.</p>
    </section>
  );

  const percentiles = [
    { label: 'p50', ms: tail.p50 },
    { label: 'p90', ms: tail.p90 },
    { label: 'p99', ms: tail.p99 },
    { label: 'p99.9', ms: tail.p999 },
  ];
  const okPercent = tail.okRate * 100;
  const ratio = tail.p99 / tail.p50;
  const ratioLabel = Number.isFinite(ratio) ? `${ratio.toFixed(1)}×` : ratio === Infinity ? '∞×' : '—';
  const trace = tail.traces[choice];

  return (
    <section className="card tail-card">
      <h3>⏱️ Latency, request by request</h3>
      <p className="muted">Latency of {fmt(Math.round(tail.n * tail.okRate))} successful requests ({fmt(tail.n)} sampled{tail.cut > 0 ? `, ${fmt(tail.cut)} too big to trace` : ''})</p>
      <div className="tail-chips">
        {percentiles.map(({ label, ms }) => (
          <div className={`tail-chip ${chipTone(ms)}`} key={label}>
            <span>{label}</span>
            <strong>{Number.isNaN(ms) ? '—' : fmtMs(ms)}</strong>
          </div>
        ))}
      </div>
      <div className="tail-summary">
        <span>✅ {okPercent.toFixed(okPercent > 99 && okPercent < 100 ? 2 : 1)}% ok</span>
        <strong>p99 / p50 = {ratioLabel}</strong>
      </div>
      <LatencyHistogram tail={tail} />
      <div className="seg tail-switch" role="group" aria-label="Example request">
        {TRACE_CHOICES.map(({ id, label }) => (
          <button type="button" key={id} className={choice === id ? 'on' : ''} aria-pressed={choice === id} onClick={() => setChoice(id)}>
            {label}
          </button>
        ))}
      </div>
      {trace ? <TraceWaterfall trace={trace} onSelectNode={onSelectNode} /> : <p className="muted small">No trace available for this percentile.</p>}
      <p className="muted small">Bars: own time split into network, queue, CPU work, GC pause and CPU throttling; the light part is waiting on calls it made.</p>
    </section>
  );
}

function partTime(ms: number) {
  return ms < 1000 ? `${fmt(ms, 1)} ms` : fmtMs(ms);
}

export function TraceWaterfall({ trace, onSelectNode }: { trace: Trace; onSelectNode: (id: string) => void }): JSX.Element {
  const end = trace.spans.reduce((latest, span) => Math.max(latest, span.end), trace.ms);
  const scale = end > 0 ? end : 1;
  const responsePosition = `${trace.ms / scale * 100}%`;
  const timedOut = !trace.ok && trace.spans.some((span) => !span.ok && span.note?.split(', ').includes('timeout'));
  const responseLabel = timedOut ? 'client gave up' : 'response';
  const failure = trace.spans
    .filter((span) => !span.ok)
    .map((span) => span.note?.replace(/^retry \d+(, )?/, ''))
    .find(Boolean);

  return (
    <div className="waterfall">
      <div className="wf-header">
        <strong>{fmtMs(trace.ms)}</strong> · {trace.ok ? 'ok' : <span className="wf-failed">failed{failure && ` (${failure})`}</span>}
      </div>
      <div className="wf-axis">
        <div />
        <div className="wf-end-label">
          <span style={{ left: responsePosition, transform: `translateX(-${responsePosition})` }}>{responseLabel}</span>
        </div>
      </div>
      <div className="wf-timeline">
        <div className="wf-end-overlay" aria-hidden="true">
          <div className="wf-end-line" style={{ left: responsePosition }} />
        </div>
        {trace.spans.map((span, i) => {
          const duration = span.end - span.start;
          const own = PARTS.reduce((sum, { id }) => sum + (span.parts[id] ?? 0), 0);
          return (
            <div className="wf-row" key={`${span.id}-${i}`} title={`${span.name}: ${fmtMs(duration)} (own ${partTime(own)})`}>
              <div className="wf-label" style={{ paddingLeft: `min(${span.depth * 8}px, 50%)` }}>
                <button type="button" className="wf-node" onClick={() => onSelectNode(span.id)}>{span.name}</button>
                {span.note && <span className="wf-note muted small">{span.note}</span>}
              </div>
              <div className="wf-track">
                <div className={`wf-bar${span.ok ? '' : ' wf-bar-failed'}`} style={{ left: `${span.start / scale * 100}%`, width: `${duration / scale * 100}%` }}>
                  {PARTS.map(({ id, label }) => {
                    const ms = span.parts[id] ?? 0;
                    if (ms <= 0 || duration <= 0) return null;
                    return <span key={id} className={`wf-part wf-${id}`} style={{ width: `${ms / duration * 100}%` }} title={`${label} ${partTime(ms)}`} />;
                  })}
                  <span className="wf-waiting wf-remainder" title={`waiting on calls ${partTime(Math.max(0, duration - own))}`} />
                </div>
              </div>
            </div>
          );
        })}
      </div>
      <div className="wf-axis">
        <div />
        <div className="wf-axis-labels">
          <span>0</span><span>{fmtMs(scale / 2)}</span><span>{fmtMs(scale)}</span>
        </div>
      </div>
      <div className="wf-legend" role="group" aria-label="Time breakdown legend">
        {[...PARTS, { id: 'waiting', label: 'waiting on calls' }].map(({ id, label }) => (
          <span key={id}><i className={`wf-dot wf-${id}`} aria-hidden="true" />{label}</span>
        ))}
      </div>
    </div>
  );
}
