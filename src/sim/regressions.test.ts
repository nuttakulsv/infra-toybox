// Scenarios from a review of the runtime/tracer change. Each one used to give a wrong answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newNodeData, RUNTIMES, type Value } from './catalog.ts';
import { advance, simulate, type Graph, type Live } from './engine.ts';
import { traceTail } from './tracer.ts';

function graph(spec: [string, string, Record<string, Value>?][], links: [string, string, number?][]): Graph {
  return {
    nodes: spec.map(([id, kind, o]) => ({ id, data: newNodeData(kind, id, o) })),
    edges: links.map(([s, t, calls], i) => ({ id: `e${i}`, source: s, target: t, data: { calls: calls ?? 1 } })),
  };
}

test('retries stop at the deadline: a deep chain of retries to a dead service stays cheap to trace', () => {
  const spec: [string, string, Record<string, Value>?][] = [['u', 'users', { rps: 10 }]];
  const links: [string, string, number?][] = [];
  for (let i = 0; i < 6; i++) {
    spec.push([`s${i}`, 'go', { retries: 5, timeoutMs: 100 }]);
    links.push([i ? `s${i - 1}` : 'u', `s${i}`]);
  }
  spec.push(['dead', 'go', { down: true }]);
  links.push(['s5', 'dead']);
  const g = graph(spec, links);
  const t0 = performance.now();
  const t = traceTail(g, simulate(g), { n: 500 })!;
  assert.ok(performance.now() - t0 < 2000, 'finishes');
  assert.equal(t.okRate, 0);
  assert.ok(t.traces.worst!.ms <= 101, `nothing runs past the first timeout: ${t.traces.worst!.ms}`);
});

test('a heap crash behind a load balancer stays crashed instead of flapping between passes', () => {
  const g = graph([['u', 'users', { rps: 500 }], ['lb', 'alb'], ['app', 'nestjs', { replicas: 1, ramGB: 0.5, cacheMB: 200, waitMs: 1000 }]], [['u', 'lb'], ['lb', 'app']]);
  const r = simulate(g);
  assert.equal(r.nodes.app.mood, 'dead');
  assert.ok(r.total.errorRate > 0.99, `errors ${r.total.errorRate}`);
  assert.ok(traceTail(g, r)!.okRate < 0.01);
});

test('an idle .NET service does not grow its thread pool', () => {
  const g = graph([['u', 'users', { rps: 0 }], ['app', 'dotnet', { replicas: 1, ramGB: 0.125, waitMs: 1000, syncOverAsync: true }]], [['u', 'app']]);
  let live: Live = {};
  for (let i = 0; i < 40; i++) live = advance(g, live, simulate(g, { live }), 0.5);
  assert.ok((live.app.poolThreads ?? 0) <= 4, `pool ${live.app.poolThreads}`);
  assert.notEqual(simulate(g, { live }).nodes.app.mood, 'dead');
});

test('a full libuv pool queues requests once, in the pool', () => {
  const g = graph([['u', 'users', { rps: 16 }], ['app', 'nestjs', { replicas: 1, vCPU: 8, workers: 1, cryptoMs: 260 }]], [['u', 'app']]);
  const tail = simulate(g).nodes.app.tail!; // 4 threads x 1000 / 260 = 15.4 rps: the pool is over capacity
  assert.ok(tail.waitMs < 5, `event loop wait ${tail.waitMs}`);
  assert.ok(tail.pool!.waitMs >= 1000, `pool wait ${tail.pool!.waitMs}`);
});

test('GC pauses follow the traffic that gets through, not the traffic that arrives', () => {
  const g = graph([['u', 'users', { rps: 500 }], ['app', 'spring', { replicas: 1, vCPU: 1, ramGB: 2, cacheMB: 300, allocKB: 4000, cpuMs: 1 }]], [['u', 'app']]);
  const st = simulate(g).nodes.app;
  const paused = st.runtime!.pauses.reduce((a, p) => a + p.perSec * p.ms, 0);
  assert.ok(paused < 1000, `paused ${paused.toFixed(0)} ms per second`);
});

test('a dependency that always takes longer than the timeout never succeeds', () => {
  const g = graph([['u', 'users', { rps: 5 }], ['app', 'go', { timeoutMs: 1000 }], ['llm', 'llm', { rateLimit: 0, errorRate: 0, latencyMs: 3000 }]], [['u', 'app'], ['app', 'llm']]);
  const r = simulate(g);
  assert.ok(r.total.errorRate > 0.99, `errors ${r.total.errorRate}`);
  assert.ok(Math.abs(r.total.latency - 1000) < 5);
});

test('a parallel call made 10% of the time costs 10% of its latency, and fails 10% of the time at worst', () => {
  const g = (errorRate: number) => graph([['u', 'users', { rps: 5 }], ['app', 'go', { parallel: true }], ['ext', 'payment', { rateLimit: 0, errorRate, latencyMs: 1000 }]], [['u', 'app'], ['app', 'ext', 0.1]]);
  const fine = simulate(g(0));
  assert.ok(fine.total.latency > 90 && fine.total.latency < 120, `latency ${fine.total.latency}`);
  const broken = simulate(g(1));
  assert.ok(Math.abs(broken.total.errorRate - 0.1) < 0.01, `errors ${broken.total.errorRate}`);
  const t = traceTail(g(1), broken)!;
  assert.ok(Math.abs(t.okRate - 0.9) < 0.03);
});

test('fixed latency is not stretched by the slowest-of-N estimate', () => {
  const g = graph([['u', 'users', { rps: 1 }], ['app', 'go', { parallel: true }], ['lb', 'alb'], ['s3', 's3', { latencyMs: 100 }]], [['u', 'app'], ['app', 'lb', 10], ['lb', 's3']]);
  const r = simulate(g);
  const mean = traceTail(g, r)!.mean;
  assert.ok(Math.abs(r.total.latency - mean) / mean < 0.1, `fluid ${r.total.latency.toFixed(1)} tracer ${mean.toFixed(1)}`);
});

test('hashing in Go is counted once for CFS throttling', () => {
  const g = (o: Record<string, Value>) => graph([['u', 'users', { rps: 10 }], ['app', 'go', { replicas: 1, vCPU: 1, ...o }]], [['u', 'app']]);
  const a = simulate(g({ cryptoMs: 65, cpuMs: 0 })).nodes.app.runtime!.throttled;
  const b = simulate(g({ cryptoMs: 0, cpuMs: 65 })).nodes.app.runtime!.throttled;
  assert.ok(Math.abs(a - b) < 0.05, `${a} vs ${b}`);
});

test('a rolled-back canary takes its cold pod with it', () => {
  const g = graph([['u', 'users', { rps: 1 }], ['app', 'spring', { replicas: 1, vCPU: 2, ramGB: 2 }]], [['u', 'app']]);
  const before = simulate(g).nodes.app.capacity;
  let live: Live = { app: { deploy: { strategy: 'canary', t: 0, badRate: 0.5 } } };
  for (let t = 0; t < RUNTIMES.spring.startupSec + 20; t += 0.5) live = advance(g, live, simulate(g, { live }), 0.5);
  assert.ok(live.app.deploy?.rolledBack);
  assert.ok(!live.app.cold?.length, `cold ${live.app.cold}`);
  assert.ok(simulate(g, { live }).nodes.app.capacity > before * 0.95);
});

test('the worst fan-out a share link allows cannot freeze the tracer', () => {
  // the sanitizer caps calls at 1000 and retries at 5: three levels of 1000-way fan-out into a dead service
  const g = graph(
    [['u', 'users', { rps: 10 }], ['a', 'go', { parallel: true, retries: 5 }], ['b', 'go', { parallel: true, retries: 5 }], ['c', 'go', { parallel: true, retries: 5 }], ['dead', 'go', { down: true }]],
    [['u', 'a'], ['a', 'b', 1000], ['b', 'c', 1000], ['c', 'dead', 1000]],
  );
  const r = simulate(g);
  const t0 = performance.now();
  const t = traceTail(g, r)!;
  assert.ok(performance.now() - t0 < 3000, `took ${(performance.now() - t0).toFixed(0)} ms`);
  assert.ok(t.n >= 100 && t.n < 4000, `sampled ${t.n}`);
  assert.equal(t.okRate, 0);
});
