// Scenarios from a review of the runtime/tracer change. Each one used to give a wrong answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newNodeData, RUNTIMES, type Value } from './catalog.ts';
import { advance, deployPhase, findMax, simulate, upgradeIdeas, type Graph, type Live } from './engine.ts';
import { analyzeCode } from './analyzer.ts';
import { TEMPLATES } from './templates.ts';
import { traceTail } from './tracer.ts';

function graph(spec: [string, string, Record<string, Value>?, string?][], links: [string, string, number?][]): Graph {
  return {
    nodes: spec.map(([id, kind, o, parentId]) => ({ id, data: newNodeData(kind, id, o), parentId })),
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

// ---- second review ----

const nest = (g: Graph, child: string, parent: string) => {
  g.nodes.find((x) => x.id === child)!.parentId = parent;
  return g;
};

test('calls past the deadline are counted as work too', () => {
  const g = graph(
    [['u', 'users', { rps: 10 }], ['a', 'rust', { parallel: true, timeoutMs: 200 }], ['b', 'rust', { parallel: true, timeoutMs: 200 }], ['far', 's3'], ['r1', 'zone', { scope: 'region', rttMs: 400 }], ['r2', 'zone', { scope: 'region', rttMs: 400 }]],
    [['u', 'a'], ['a', 'b', 1000], ['b', 'far', 1000]],
  );
  nest(g, 'a', 'r1');
  nest(g, 'b', 'r1');
  nest(g, 'far', 'r2');
  const t0 = performance.now();
  traceTail(g, simulate(g));
  assert.ok(performance.now() - t0 < 3000, `took ${(performance.now() - t0).toFixed(0)} ms`);
});

test('a connection pool and its database settle instead of oscillating', () => {
  const g = graph([['u', 'users', { rps: 1000 }], ['app', 'go', { replicas: 1, vCPU: 4, dbPool: 10, reuseConns: true }], ['db', 'postgres', { vCPU: 1, queryMs: 1, latencyMs: 1, readRatio: 1 }]], [['u', 'app'], ['app', 'db']]);
  const r = simulate(g);
  // the pool's own equilibrium: 10 connections × 1000 / (1 ms network + 1 ms query + queueing) ≈ 900 queries/s
  assert.ok(r.nodes.db.in > 850 && r.nodes.db.in < 950, `db ${r.nodes.db.in}`);
  assert.equal(r.nodes.app.limit, 'db-pool');
  const r2 = simulate(g, { scale: 1.0000001 });
  assert.ok(Math.abs(r2.total.errorRate - r.total.errorRate) < 0.01, 'same answer for the same input');
});

test('many edges to one database stay fast to simulate', () => {
  const spec: [string, string, Record<string, Value>?][] = [['u', 'users', { rps: 100 }], ['app', 'go'], ['db', 'postgres']];
  const links: [string, string, number?][] = [['u', 'app']];
  for (let i = 0; i < 1999; i++) links.push(['app', 'db', 0.001]);
  const g = graph(spec, links);
  const t0 = performance.now();
  simulate(g);
  assert.ok(performance.now() - t0 < 500, `took ${(performance.now() - t0).toFixed(0)} ms`);
});

test('parallel queries wait for a free connection', () => {
  const g = (timeoutMs: number) => graph([['u', 'users', { rps: 1 }], ['app', 'express', { replicas: 1, dbPool: 1, parallel: true, timeoutMs }], ['db', 'postgres', { latencyMs: 20 }]], [['u', 'app'], ['app', 'db', 20]]);
  const slow = simulate(g(10000));
  assert.ok(slow.total.latency > 400, `20 queries over 1 connection: ${slow.total.latency} ms`);
  const t = traceTail(g(10000), slow)!;
  assert.ok(t.p50 > 400, `tracer ${t.p50}`);
  assert.ok(simulate(g(100)).total.errorRate > 0.95);
});

test('a cache in front of slow storage: hits make the deadline, misses do not', () => {
  const g = graph([['u', 'users', { rps: 10 }], ['app', 'go', { timeoutMs: 100 }], ['cache', 'redis', { hitRate: 0.9 }], ['s3', 's3', { latencyMs: 2000 }]], [['u', 'app'], ['app', 'cache'], ['cache', 's3']]);
  const r = simulate(g);
  assert.ok(Math.abs(r.total.errorRate - 0.1) < 0.02, `errors ${r.total.errorRate}`);
  assert.ok(Math.abs(traceTail(g, r)!.okRate - 0.9) < 0.03);
});

test('requests too big to trace are left out, not counted as failures', () => {
  const g = graph([['u', 'users', { rps: 1 }], ['a', 'rust', { parallel: true }], ['b', 'rust', { parallel: true, replicas: 5 }], ['s3', 's3', { rateLimit: 0 }]], [['u', 'a'], ['a', 'b', 100], ['b', 's3', 100]]);
  const r = simulate(g);
  assert.ok(r.total.errorRate < 0.01);
  const t = traceTail(g, r);
  assert.ok(!t || t.okRate > 0.99, `ok ${t?.okRate}`);
});

test('GC runs at the rate requests get through', () => {
  const g = graph([['u', 'users', { rps: 500 }], ['app', 'nestjs', { replicas: 1, ramGB: 0.5, dbPool: 1 }], ['db', 'postgres', { latencyMs: 2000 }]], [['u', 'app'], ['app', 'db']]);
  const rt = simulate(g).nodes.app.runtime!;
  const perSec = rt.pauses.reduce((a, p) => a + p.perSec, 0);
  assert.ok(perSec < 1, `${perSec} collections per second for 0.5 rps`);
});

test('a rolling update of one replica surges a new pod first (no downtime)', () => {
  const g = graph([['u', 'users', { rps: 10 }], ['app', 'go', { replicas: 1 }]], [['u', 'app']]);
  const r = simulate(g, { live: { app: { deploy: { strategy: 'rolling', t: 1, badRate: 0 } } } });
  assert.ok(r.total.errorRate < 0.01, `errors ${r.total.errorRate}`);
  assert.equal(r.nodes.app.newShare, 0, 'no traffic before the new pod is ready');
});

test('parallel retries pay for their time', () => {
  const g = graph([['u', 'users', { rps: 5 }], ['app', 'go', { parallel: true, retries: 5, timeoutMs: 500 }], ['pay', 'payment', { latencyMs: 400, errorRate: 0.5, rateLimit: 0 }]], [['u', 'app'], ['app', 'pay']]);
  const r = simulate(g);
  assert.ok(Math.abs(r.total.errorRate - 0.5) < 0.03, `errors ${r.total.errorRate}`);
  assert.ok(Math.abs(traceTail(g, r)!.okRate - 0.5) < 0.04);
});

test('a self-hosted proxy needs host CPU', () => {
  const g = nest(graph([['u', 'users', { rps: 5000 }], ['host', 'docker', { vCPU: 1 }], ['proxy', 'nginx', { vCPU: 4, rpsPerCore: 2000 }]], [['u', 'proxy']]), 'proxy', 'host');
  const r = simulate(g);
  assert.ok(r.total.errorRate > 0.4, `errors ${r.total.errorRate}`);
  assert.ok(r.groups.host.cpu > 0.9);
});

test('a backlog is drained once, shared by competing consumers', () => {
  const g = graph([['u', 'users', { rps: 0 }], ['q', 'rabbitmq'], ['w1', 'worker'], ['w2', 'worker']], [['u', 'q'], ['q', 'w1'], ['q', 'w2']]);
  let live: Live = { q: { backlogs: { '*': 100 }, backlog: 100 } };
  const r = simulate(g, { live });
  assert.ok(r.edges.e1.rps + r.edges.e2.rps <= 100 / 1 + 1e-6, `pulled ${r.edges.e1.rps + r.edges.e2.rps}/s from 100 messages`);
  live = advance(g, live, r, 1);
  assert.ok(live.q.backlog! >= 0 && live.q.backlog! < 100);
});

test('HPA minimum is reached once, and the maximum holds', () => {
  const g = graph([['u', 'users', { rps: 500 }], ['app', 'go', { replicas: 1, autoscale: true, minReplicas: 4, maxReplicas: 4 }]], [['u', 'app']]);
  let live: Live = {};
  for (let t = 0; t < 30; t += 0.5) {
    live = advance(g, live, simulate(g, { live }), 0.5);
    const a = live.app;
    assert.ok((a.replicas ?? 1) + (a.pending?.length ?? 0) <= 4, `t=${t}: ${a.replicas} ready + ${a.pending?.length} pending`);
  }
  assert.equal(live.app.replicas, 4);
});

test('a client edge with no calls sends nothing to trace', () => {
  const g = graph([['u', 'users', { rps: 10 }], ['pay', 'payment', { errorRate: 1 }]], [['u', 'pay', 0]]);
  const r = simulate(g);
  assert.equal(r.total.errorRate, 0);
  assert.equal(traceTail(g, r)!.okRate, 1);
});

test('the tracer names the real cause of a failure', () => {
  const g = graph([['u', 'users', { rps: 10 }], ['pay', 'payment', { errorRate: 1 }]], [['u', 'pay']]);
  const worst = traceTail(g, simulate(g))!.traces.worst!;
  assert.ok(worst.spans.some((s) => s.note?.includes('error')), JSON.stringify(worst.spans.map((s) => s.note)));
});

// ---- round 4 ----

test('a database wire with no calls changes nothing', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['app', 'rust'], ['db', 'postgres']], [['u', 'app'], ['app', 'db', 0]]);
  const r = simulate(g);
  assert.equal(r.total.errorRate, 0);
  assert.ok(r.nodes.app.capacity > 1000, `capacity ${r.nodes.app.capacity}`);
});

test('pools sharing one database settle together', () => {
  const spec: [string, string, Record<string, Value>?][] = [['db', 'postgres', { vCPU: 1, queryMs: 1, latencyMs: 1, readRatio: 1 }]];
  const links: [string, string, number?][] = [];
  for (const s of ['a', 'b', 'c']) {
    spec.push([`u${s}`, 'users', { rps: 1000 }], [s, 'rust', { replicas: 1, vCPU: 4, dbPool: 10 }]);
    links.push([`u${s}`, s], [s, 'db']);
  }
  const g = graph(spec, links);
  const r = simulate(g);
  // the database does ~1000 queries/s; three pools of 10 share it instead of taking turns
  assert.ok(r.nodes.db.in > 800 && r.nodes.db.in < 1100, `db ${r.nodes.db.in}`);
  for (const e of ['e1', 'e3', 'e5']) assert.ok(Math.abs(r.edges[e].rps - r.nodes.db.in / 3) < 1, `${e} ${r.edges[e].rps}`);
  assert.ok(Math.abs(1 - r.total.errorRate - traceTail(g, r)!.okRate) < 0.03);
  assert.ok(r.nodes.db.latency < 100, `db latency ${r.nodes.db.latency}`);
});

test('no call is made after the deadline or after an earlier call failed', () => {
  const g = graph(
    [['u', 'users', { rps: 100 }], ['app', 'rust', { retries: 5, timeoutMs: 100 }], ['a', 'payment', { latencyMs: 200, errorRate: 1, rateLimit: 0 }], ['b', 'payment', { latencyMs: 1, errorRate: 0, rateLimit: 0 }]],
    [['u', 'app'], ['app', 'a'], ['app', 'b']],
  );
  const r = simulate(g);
  assert.ok(Math.abs(r.edges.e1.rps - 100) < 1, `a gets ${r.edges.e1.rps}/s`);
  assert.ok(r.edges.e2.rps < 1, `b gets ${r.edges.e2.rps}/s`);
});

test('a dead container leaves its host CPU to the others', () => {
  const g = graph([['ua', 'users', { rps: 1500 }], ['ub', 'users', { rps: 1500 }], ['host', 'docker', { vCPU: 1 }], ['a', 'rust', { replicas: 1, down: true }], ['b', 'rust', { replicas: 1 }]], [['ua', 'a'], ['ub', 'b']]);
  g.nodes.find((x) => x.id === 'a')!.parentId = 'host';
  g.nodes.find((x) => x.id === 'b')!.parentId = 'host';
  const r = simulate(g);
  assert.ok(r.nodes.b.success > 0.99, `b ok ${r.nodes.b.success}`);
});

test('a partial wave of parallel queries still has to run', () => {
  const g = graph([['u', 'users', { rps: 1 }], ['app', 'rust', { parallel: true, dbPool: 2, timeoutMs: 100 }], ['db', 'postgres', { latencyMs: 60, queryMs: 0.01 }]], [['u', 'app'], ['app', 'db', 3]]);
  const r = simulate(g);
  assert.ok(r.total.errorRate > 0.95, `three queries over two connections take two 60 ms waves: errors ${r.total.errorRate}`);
  assert.ok(traceTail(g, r)!.okRate < 0.05);
});

test('a Kafka consumer group that is offline keeps its messages', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['k', 'kafka'], ['w1', 'worker'], ['w2', 'worker', { down: true }]], [['u', 'k'], ['k', 'w1'], ['k', 'w2']]);
  let live: Live = {};
  for (let t = 0; t < 10; t++) live = advance(g, live, simulate(g, { live }), 1);
  assert.ok(Math.abs((live.k.backlogs?.e2 ?? 0) - 1000) < 20, `offline group is ${live.k.backlogs?.e2} behind`);
  assert.ok((live.k.backlogs?.e1 ?? 0) < 1, 'the online group keeps up');
});

// ---- round 5 ----

const pg = { vCPU: 1, queryMs: 1, latencyMs: 1, readRatio: 1 };

test('a service restarting all its pods takes no connections and breaks nothing else', () => {
  const g = graph([['u', 'users', { rps: 1000 }], ['a', 'rust', { replicas: 1, vCPU: 4, dbPool: 10 }], ['b', 'go'], ['db', 'postgres', pg]], [['u', 'a'], ['a', 'db'], ['b', 'db']]);
  const before = simulate(g);
  const during = simulate(g, { live: { b: { deploy: { strategy: 'recreate', t: 1, badRate: 0 } } } });
  assert.ok(Number.isFinite(during.nodes.b.cpu ?? 0));
  assert.ok(Math.abs(during.nodes.a.capacity - before.nodes.a.capacity) < 1, `${before.nodes.a.capacity} -> ${during.nodes.a.capacity}`);
});

test('two calls in a row are two calls, not "one or three"', () => {
  for (const [ms, ok] of [[60, 0], [40, 1]]) {
    const g = graph([['u', 'users', { rps: 10 }], ['app', 'rust', { timeoutMs: 100 }], ['x', 'payment', { latencyMs: ms, errorRate: 0, rateLimit: 0 }]], [['u', 'app'], ['app', 'x', 2]]);
    assert.ok(Math.abs(1 - simulate(g).total.errorRate - ok) < 0.02, `${ms} ms`);
  }
});

test('the first failure ends a long row of calls', () => {
  const g = graph([['u', 'users', { rps: 10 }], ['app', 'rust', { timeoutMs: 1000 }], ['x', 'payment', { latencyMs: 1, errorRate: 1, rateLimit: 0 }]], [['u', 'app'], ['app', 'x', 1000]]);
  assert.ok(Math.abs(simulate(g).edges.e1.rps - 10) < 0.5);
});

test('queries share a pool cut down by max_connections, whichever wire they use', () => {
  const big = graph([['u', 'users', { rps: 1 }], ['app', 'rust', { parallel: true, dbPool: 200, timeoutMs: 100 }], ['db', 'postgres', { latencyMs: 60, queryMs: 0.01 }]], [['u', 'app'], ['app', 'db', 101]]);
  assert.ok(simulate(big).total.errorRate > 0.95, '101 queries over 100 connections take two waves');
  const split = graph([['u', 'users', { rps: 1 }], ['app', 'rust', { parallel: true, dbPool: 2, timeoutMs: 100 }], ['db', 'postgres', { latencyMs: 60, queryMs: 0.01 }]], [['u', 'app'], ['app', 'db', 2], ['app', 'db', 1]]);
  const r = simulate(split);
  assert.ok(r.total.errorRate > 0.95);
  assert.ok(traceTail(split, r)!.okRate < 0.05);
});

test('a database overloaded by doomed requests settles where fluid and tracer agree', () => {
  const g = graph([['u', 'users', { rps: 150 }], ['app', 'rust', { replicas: 1, vCPU: 4, dbPool: 50, timeoutMs: 100 }], ['db', 'postgres', pg]], [['u', 'app'], ['app', 'db', 11]]);
  const r = simulate(g);
  assert.ok(r.nodes.db.in > 800 && r.nodes.db.in <= 1000, `db busy with partial requests: ${r.nodes.db.in}`);
  assert.ok(Math.abs(1 - r.total.errorRate - traceTail(g, r)!.okRate) < 0.06);
});

test('a service held back by another database does not crowd a shared one', () => {
  const g = graph(
    [['ua', 'users', { rps: 700 }], ['ub', 'users', { rps: 1000 }], ['a', 'rust', { replicas: 1, vCPU: 4, dbPool: 10 }], ['b', 'rust', { replicas: 1, vCPU: 4, dbPool: 10, parallel: true }], ['db', 'postgres', pg], ['db2', 'postgres', { ...pg, latencyMs: 1000 }]],
    [['ua', 'a'], ['ub', 'b'], ['a', 'db'], ['b', 'db'], ['b', 'db2']],
  );
  assert.ok(simulate(g).nodes.a.served > 690);
});

test('a down service holds no connections', () => {
  const g = graph([['u', 'users', { rps: 50 }], ['a', 'rust', { replicas: 1, dbPool: 10 }], ['dead', 'rust', { replicas: 10, dbPool: 10, down: true }], ['db', 'postgres', { maxConnections: 10, latencyMs: 100, queryMs: 0.1, readRatio: 1 }]], [['u', 'a'], ['a', 'db'], ['dead', 'db']]);
  assert.ok(simulate(g).nodes.a.capacity > 90);
});

test('hundreds of services on shared databases stay fast', () => {
  const spec: [string, string, Record<string, Value>?][] = [['u', 'users', { rps: 10 }]];
  const links: [string, string, number?][] = [];
  for (let k = 0; k < 4; k++) spec.push([`db${k}`, 'postgres', pg]);
  for (let i = 0; i < 400; i++) {
    spec.push([`s${i}`, 'rust', { replicas: 1, parallel: true }]);
    links.push(['u', `s${i}`]);
    for (let k = 0; k < 4; k++) links.push([`s${i}`, `db${k}`]);
  }
  const g = graph(spec, links.slice(0, 2000));
  const t0 = performance.now();
  simulate(g);
  assert.ok(performance.now() - t0 < 1500, `${performance.now() - t0} ms`);
});

test('an upstream deadline over a slow parallel fan-out: fluid and tracer agree', () => {
  for (const to of [200, 300]) {
    const g = graph([['u', 'users', { rps: 1 }], ['a', 'rust', { parallel: true, timeoutMs: 100 }], ['b', 'rust', { vCPU: 8, cpuMs: 65, timeoutMs: to }]], [['u', 'a'], ['a', 'b', 4]]);
    const r = simulate(g);
    assert.ok(Math.abs(1 - r.total.errorRate - traceTail(g, r)!.okRate) < 0.07, `B timeout ${to}`);
  }
});

// ---- round 6 ----

test('a callee near saturation settles instead of swinging', () => {
  const g = graph([['u', 'users', { rps: 500 }], ['a', 'go', { timeoutMs: 100 }], ['b', 'go'], ['db', 'postgres', pg]], [['u', 'a'], ['a', 'b', 2], ['b', 'db']]);
  const r = simulate(g);
  assert.ok(r.nodes.b.in < r.nodes.b.capacity, 'B ends up just under capacity: callers that time out skip their second call');
  assert.ok(Math.abs(1 - r.total.errorRate - traceTail(g, r)!.okRate) < 0.06);
});

test('a database after a call that always times out gets no queries', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['app', 'go', { timeoutMs: 100 }], ['pay', 'payment', { latencyMs: 150, errorRate: 0, rateLimit: 0 }], ['db', 'postgres']], [['u', 'app'], ['app', 'pay'], ['app', 'db']]);
  assert.ok(simulate(g).edges.e2.rps < 1);
});

test('a crashed service frees the shared database for the others', () => {
  const g = graph(
    [['ua', 'users', { rps: 700 }], ['ub', 'users', { rps: 1000 }], ['a', 'go', { replicas: 1, vCPU: 4, dbPool: 10 }], ['b', 'spring', { replicas: 1, vCPU: 4, dbPool: 10, ramGB: 0.5, cacheMB: 200 }], ['db', 'postgres', pg]],
    [['ua', 'a'], ['ub', 'b'], ['a', 'db'], ['b', 'db']],
  );
  const r = simulate(g);
  assert.equal(r.nodes.b.limit, 'heap');
  assert.ok(r.nodes.a.served > 690 && r.nodes.a.success > 0.99);
});

test('a load balancer skips a service whose pods are all restarting', () => {
  const g = graph([['u', 'users', { rps: 500 }], ['lb', 'alb'], ['a', 'go'], ['b', 'go']], [['u', 'lb'], ['lb', 'a'], ['lb', 'b']]);
  const r = simulate(g, { live: { a: { deploy: { strategy: 'recreate', t: 1, badRate: 0 } } } });
  assert.equal(r.edges.e1.rps, 0);
  assert.equal(r.nodes.a.capacity, 0);
  assert.ok(r.total.errorRate < 0.001);
});

test('calls in a row stop at the deadline', () => {
  const g = graph([['u', 'users', { rps: 10 }], ['app', 'go', { timeoutMs: 1000 }], ['s3', 's3', { latencyMs: 60, errorRate: 0, rateLimit: 0 }]], [['u', 'app'], ['app', 's3', 32]]);
  const calls = simulate(g).edges.e1.rps / 10;
  assert.ok(calls > 15 && calls < 19, `about 17 of 32 calls start before 1 s: ${calls}`);
});

test('read replicas take no writes', () => {
  const ok = (R: number) => {
    const g = graph([['u', 'users', { rps: 5 }], ['app', 'go', { replicas: 1, dbPool: 20, parallel: true, timeoutMs: 100 }], ['db', 'postgres', { maxConnections: 10, readRatio: 0, readReplicas: R, latencyMs: 60 }]], [['u', 'app'], ['app', 'db', 20]]);
    return 1 - simulate(g).total.errorRate;
  };
  assert.ok(ok(0) < 0.05 && ok(1) < 0.05, '20 parallel writes over 10 primary connections take two 60 ms waves');
});

// ---- round 7: how real parts behave ----

test('an ingress routes by path: a dead route fails, its traffic does not move to the other services', () => {
  const g = TEMPLATES.find((t) => t.id === 'microservices-k8s')!.build() as Graph;
  g.nodes.find((x) => x.id === 'node-b')!.data.down = true;
  const r = simulate(g);
  assert.ok(r.total.errorRate > 0.15, `orders and payments are gone: ${r.total.errorRate}`);
});

test('least connections sends less to a slow backend, and splits evenly when nothing is in flight', () => {
  // an event simulation of nginx least_conn (ties round robin) gives the slow one 1.9% at 1000 rps, 48% at 1 rps
  const share = (rps: number) => {
    const g = graph([['u', 'users', { rps }], ['lb', 'nginx', { algorithm: 'least-conn' }], ['a', 'go'], ['b', 'go', { waitMs: 200 }]], [['u', 'lb'], ['lb', 'a'], ['lb', 'b']]);
    return simulate(g).edges.e2.rps / rps;
  };
  assert.ok(share(1000) > 0.005 && share(1000) < 0.04, `${share(1000)}`);
  assert.ok(share(1) > 0.4);
});

test('writes need the primary: replicas do not add write connections', () => {
  const g = graph([['u', 'users', { rps: 1000 }], ['app', 'go', { replicas: 1, vCPU: 2, dbPool: 100 }], ['db', 'postgres', { maxConnections: 20, readReplicas: 5, readRatio: 0.5, latencyMs: 50 }]], [['u', 'app'], ['app', 'db']]);
  const r = simulate(g);
  assert.ok(r.nodes.db.capacity < 1000 && r.total.errorRate > 0.1, '25 writes in flight need more than 20 primary connections');
});

test('a work queue redelivers failed jobs and dead-letters them; core NATS drops what nobody takes', () => {
  const sqs = graph([['u', 'users', { rps: 100 }], ['api', 'go'], ['q', 'sqs'], ['w', 'go'], ['sms', 'payment', { down: true }]], [['u', 'api'], ['api', 'q'], ['q', 'w'], ['w', 'sms']]);
  const r = simulate(sqs);
  assert.ok(Math.abs(r.nodes.w.in - 500) < 5, 'maxReceives 5: every message is tried five times');
  assert.ok(r.nodes.q.notes.some((x) => x.includes('dead-letter')));
  const nats = graph([['u', 'users', { rps: 100 }], ['api', 'go'], ['q', 'nats'], ['w', 'go', { down: true }]], [['u', 'api'], ['api', 'q'], ['q', 'w']]);
  let live: Live = {};
  for (let i = 0; i < 10; i++) live = advance(nats, live, simulate(nats, { live }), 1);
  assert.equal(live.q?.backlog ?? 0, 0);
  assert.ok(simulate(nats, { live }).nodes.q.notes.some((x) => x.includes('lost')));
});

test('request threads are a queue: one thread at 90% busy waits about as long as M/M/1 says', () => {
  const g = graph([['u', 'users', { rps: 9 }], ['app', 'spring', { replicas: 1, vCPU: 4, threads: 1, waitMs: 100 }]], [['u', 'app']]);
  assert.ok(simulate(g).nodes.app.latency > 500);
});

test('HPA divides by the CPU request: one event loop on 4 vCPU never reaches a 70% target', () => {
  const g = graph([['u', 'users', { rps: 1500 }], ['app', 'nestjs', { replicas: 1, vCPU: 4, workers: 1, autoscale: true, minReplicas: 1, maxReplicas: 10, targetCpu: 70 }]], [['u', 'app']]);
  let live: Live = {};
  for (let i = 0; i < 60; i++) live = advance(g, live, simulate(g, { live }), 1);
  assert.equal(live.app?.replicas ?? 1, 1);
  assert.equal(live.app?.pending?.length ?? 0, 0);
});

test('a canary gets pods in proportion to its traffic', () => {
  const ph = deployPhase({ strategy: 'canary', t: 35, badRate: 0 }, 10, 3);
  assert.equal(ph.newShare, 0.5);
  assert.equal(ph.extraPods, 5);
});

test('blue-green waits while the green pods do not fit on the node', () => {
  const g = graph([['cl', 'k8s-cluster'], ['nd', 'k8s-node', { vCPU: 8, ramGB: 4 }, 'cl'], ['u', 'users', { rps: 1000 }], ['app', 'go', { replicas: 2, ramGB: 2 }, 'nd']], [['u', 'app']]);
  let live: Live = { app: { deploy: { strategy: 'blue-green', t: 0, badRate: 0 } } };
  for (let i = 0; i < 20; i++) live = advance(g, live, simulate(g, { live }), 1);
  assert.equal(live.app?.deploy?.t, 0);
  assert.ok(live.app?.deploy?.stuck);
});

test('time.sleep in async def blocks the event loop', () => {
  const a = analyzeCode('import time\n@app.get("/")\nasync def route():\n    time.sleep(0.1)\n    return 1\n');
  assert.equal(a.blockMs, 100);
  const g = graph([['u', 'users', { rps: 200 }], ['app', 'fastapi', { replicas: 1, workers: 1, cpuMs: a.cpuMs, blockMs: a.blockMs }]], [['u', 'app']]);
  assert.ok(simulate(g).nodes.app.capacity < 11);
});

test('cache misses use the caller own connection pool (cache-aside)', () => {
  const pg20 = { latencyMs: 20, readRatio: 1 };
  const g = graph([['u', 'users', { rps: 500 }], ['app', 'go', { replicas: 1, dbPool: 2 }], ['c', 'redis', { hitRate: 0 }], ['db', 'postgres', pg20]], [['u', 'app'], ['app', 'c'], ['c', 'db']]);
  const r = simulate(g);
  assert.equal(r.nodes.app.limit, 'db-pool');
  assert.ok(r.nodes.app.capacity < 120);
  assert.ok(Math.abs(r.edges.e2.rps - r.nodes.db.in) < 1, 'the cache-to-db wire shows the misses');
});

test('the AI template: cache hits never reach the LLM', () => {
  const g = TEMPLATES.find((t) => t.id === 'ai-app')!.build() as Graph;
  const llm = (hit: number) => {
    g.nodes.find((x) => x.id === 'answer-cache')!.data.hitRate = hit;
    return simulate(g).nodes['llm-api'].in;
  };
  assert.ok(Math.abs(llm(0.45) - 80 * 0.55) < 1, 'only misses become jobs');
  assert.ok(llm(1) < 0.5);
});

test('cache-aside rewiring stays bounded for a huge shared design', () => {
  const spec: [string, string, Record<string, Value>?][] = [['u', 'users', { rps: 10 }], ['c', 'redis']];
  const links: [string, string, number?][] = [];
  for (let i = 0; i < 300; i++) {
    spec.push([`s${i}`, 'go'], [`d${i}`, 'postgres']);
    links.push(['u', `s${i}`], [`s${i}`, 'c'], ['c', `d${i}`]);
  }
  const g = graph(spec, links);
  const t0 = performance.now();
  simulate(g);
  assert.ok(performance.now() - t0 < 5000);
});

// ---- round 8 ----

test('cache hits never wait for a database connection', () => {
  const g = graph([['u', 'users', { rps: 500 }], ['app', 'go', { replicas: 1, dbPool: 1 }], ['c', 'redis', { hitRate: 0.9 }], ['db', 'postgres', { latencyMs: 100, readRatio: 1 }]], [['u', 'app'], ['app', 'c'], ['c', 'db']]);
  const r = simulate(g);
  // one connection, 100 ms a query: 10 of the 50 misses a second get through, all 450 hits do
  assert.ok(Math.abs(1 - r.total.errorRate - 0.92) < 0.02, `${1 - r.total.errorRate}`);
  assert.ok(Math.abs(traceTail(g, r)!.okRate - 0.92) < 0.03);
  assert.ok(r.nodes.db.in < 12);
});

test('redelivery never makes messages up: what leaves plus what piles up is what came in', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['api', 'go'], ['q', 'sqs'], ['w', 'go', { replicas: 1, vCPU: 1, cpuMs: 10 }], ['pay', 'payment', { errorRate: 1, rateLimit: 0 }]], [['u', 'api'], ['api', 'q'], ['q', 'w'], ['w', 'pay']]);
  const r = simulate(g);
  assert.ok(Math.abs((r.nodes.q.dlq ?? 0) + (r.nodes.q.lag ?? 0) - 100) < 1);
  assert.ok(Math.abs((r.nodes.q.dlq ?? 0) * 5 - r.nodes.w.in) < 1, 'five tries for every dead letter');
});

test('a broker that is down delivers nothing from its backlog', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['api', 'go'], ['q', 'sqs'], ['w', 'go', { down: true }]], [['u', 'api'], ['api', 'q'], ['q', 'w']]);
  let live: Live = {};
  for (let i = 0; i < 10; i++) live = advance(g, live, simulate(g, { live }), 1);
  g.nodes.find((x) => x.id === 'w')!.data.down = false;
  g.nodes.find((x) => x.id === 'q')!.data.down = true;
  for (let i = 0; i < 5; i++) live = advance(g, live, simulate(g, { live }), 1);
  assert.equal(Math.round(live.q?.backlog ?? 0), 1000);
});

test('the scheduler: pods that do not fit stay Pending, for replicas, rollouts and HPA', () => {
  const node = (vCPU: number, ramGB: number): [string, string, Record<string, Value>?, string?][] => [['cl', 'k8s-cluster'], ['nd', 'k8s-node', { vCPU, ramGB }, 'cl'], ['u', 'users', { rps: 3000 }]];
  const four = graph([...node(2, 8), ['app', 'go', { replicas: 4, vCPU: 1, ramGB: 1 }, 'nd']], [['u', 'app']]);
  assert.equal(simulate(four).nodes.app.replicas, 2);
  const one = graph([...node(1, 1), ['app', 'go', { replicas: 1, vCPU: 1, ramGB: 1, autoscale: true, maxReplicas: 5 }, 'nd']], [['u', 'app']]);
  let live: Live = { app: { deploy: { strategy: 'rolling', t: 0, badRate: 0 } } };
  for (let i = 0; i < 10; i++) live = advance(one, live, simulate(one, { live }), 1);
  assert.ok(live.app?.deploy?.stuck, 'one replica: the surge pod has nowhere to go');
  live = {};
  for (let i = 0; i < 60; i++) live = advance(one, live, simulate(one, { live }), 1);
  assert.equal(live.app?.replicas, 1);
});

test('under one vCPU, long CPU work waits out every CFS period', () => {
  const g = graph([['u', 'users', { rps: 0.1 }], ['app', 'go', { replicas: 1, vCPU: 0.25, cryptoMs: 260, timeoutMs: 2000 }]], [['u', 'app']]);
  const lat = simulate(g).nodes.app.latency;
  assert.ok(lat > 900 && lat < 1200, `260 ms of CPU at 25 ms per 100 ms period: ${lat}`);
});

test('a blocked event loop burns no CPU, so HPA has nothing to scale on', () => {
  const g = graph([['u', 'users', { rps: 300 }], ['app', 'fastapi', { replicas: 1, vCPU: 1, workers: 1, blockMs: 100, autoscale: true, minReplicas: 1, maxReplicas: 10, targetCpu: 70 }]], [['u', 'app']]);
  let live: Live = {};
  for (let i = 0; i < 20; i++) live = advance(g, live, simulate(g, { live }), 1);
  assert.ok((simulate(g, { live }).nodes.app.cpu ?? 1) < 0.1);
  assert.equal(live.app?.replicas ?? 1, 1);
});

test('the primary holds its share of reads too', () => {
  const g = graph([['u', 'users', { rps: 180 }], ['app', 'go', { replicas: 1, dbPool: 20, parallel: true }], ['db', 'postgres', { maxConnections: 10, readReplicas: 1, readRatio: 0.5, latencyMs: 100 }]], [['u', 'app'], ['app', 'db']]);
  assert.ok(simulate(g).nodes.db.capacity < 140, '75% of queries land on the primary: 10 connections carry 133/s');
});

test('an ingress route with nothing ready answers 503 at once', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['in', 'ingress'], ['a', 'go'], ['b', 'go']], [['u', 'in'], ['in', 'a'], ['in', 'b']]);
  const r = simulate(g, { live: { a: { deploy: { strategy: 'recreate', t: 1, badRate: 0 } } } });
  assert.ok(Math.abs(r.total.errorRate - 0.5) < 0.01 && r.total.latency < 5);
});

test('the analyzer knows which sleep blocks', () => {
  assert.equal(analyzeCode('from asyncio import sleep\n\nasync def handler():\n    await sleep(1)\n').blockMs, 0);
  assert.equal(analyzeCode('import time\n\ndef helper():\n    time.sleep(0.2)\n\nasync def route():\n    return 1\n').blockMs, 0);
  assert.equal(analyzeCode('from time import sleep\n\nasync def route():\n    sleep(0.3)\n').blockMs, 300);
});

test('queues: the capacity finder tells request capacity and background capacity apart', () => {
  const m = findMax(TEMPLATES.find((t) => t.id === 'event-driven')!.build() as Graph)!;
  assert.ok(m.backgroundRps !== undefined && m.backgroundRps < m.saturationRps / 10);
});

// ---- round 9 ----

test('a database that is down refuses at once: the pool never fills and nothing waits', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['api', 'go', { replicas: 1 }], ['db', 'postgres', { down: true }]], [['u', 'api'], ['api', 'db']]);
  const r = simulate(g);
  assert.notEqual(r.nodes.api.limit, 'db-pool');
  assert.ok(r.nodes.api.latency < 10 && r.total.errorRate > 0.99);
});

test('a blocking sleep holds the loop but uses no CPU quota', () => {
  const g = graph([['u', 'users', { rps: 1 }], ['a', 'fastapi', { replicas: 1, vCPU: 0.25, blockMs: 250 }]], [['u', 'a']]);
  const r = simulate(g);
  assert.ok(r.nodes.a.capacity > 3, `one loop, ~253 ms a request: ~4 rps, whatever the quota (${r.nodes.a.capacity})`);
  assert.ok(r.nodes.a.latency < 500);
});

test('autoscaling never evicts a running neighbour: the new pod stays Pending', () => {
  const g = graph(
    [['host', 'k8s-node', { vCPU: 2 }], ['u', 'users', { rps: 1700 }], ['a', 'go', { replicas: 1, minReplicas: 1, autoscale: true }, 'host'], ['b', 'go', { replicas: 1 }, 'host']],
    [['u', 'a'], ['a', 'b']],
  );
  let live: Live = {};
  for (let i = 0; i < 40; i++) live = advance(g, live, simulate(g, { live }), 1);
  const r = simulate(g, { live });
  assert.equal(live.a.replicas, 1);
  assert.notEqual(r.nodes.b.limit, 'down');
  assert.ok(r.nodes.a.notes.some((x) => /Pending/.test(x)));
});

test('thread-pool work (bcrypt) shares the pod CPU quota with the event loop', () => {
  const lat = (vCPU: number) => simulate(graph([['u', 'users', { rps: 0.1 }], ['a', 'express', { replicas: 1, vCPU, cryptoMs: 260, timeoutMs: 2000 }]], [['u', 'a']])).nodes.a.latency;
  assert.ok(lat(0.25) > 3 * lat(1), `260 ms of CPU at 25 ms per 100 ms period takes about a second (${lat(0.25)} vs ${lat(1)})`);
});

test('a process that serves one request at a time holds one connection, whatever its pool size says', () => {
  const r = simulate(graph([['u', 'users', { rps: 200 }], ['api', 'laravel', { replicas: 10 }], ['db', 'postgres']], [['u', 'api'], ['api', 'db', 3]]));
  assert.ok(!r.nodes.db.notes.some((x) => /Connection pools want/.test(x)), '10 pods × 8 php-fpm children = 80 connections, under 100');
});

test("Go's database/sql has no pool cap by default: CPU, not a pool of 10, limits it", () => {
  const r = simulate(graph([['u', 'users', { rps: 1500 }], ['api', 'go', { reuseConns: true }], ['db', 'postgres']], [['u', 'api'], ['api', 'db', 3]]));
  assert.equal(r.nodes.api.limit, 'cpu');
  assert.equal(r.total.errorRate, 0);
});

test("Tomcat's 200 request threads run at once: a 2 vCPU limit on a big node gets throttled", () => {
  const r = simulate(graph([['u', 'users', { rps: 700 }], ['n', 'k8s-node', { vCPU: 16, ramGB: 64 }], ['api', 'spring', { replicas: 1, vCPU: 2, ramGB: 2, cpuMs: 2 }, 'n']], [['u', 'api']]));
  assert.ok((r.nodes.api.runtime?.throttled ?? 0) > 0.1, `throttled ${r.nodes.api.runtime?.throttled}`);
});

test('Cassandra has no primary: writes are cheaper than reads and nodes add capacity', () => {
  const cap = (readRatio: number, shards: number) => simulate(graph([['u', 'users', { rps: 100 }], ['db', 'cassandra', { readRatio, shards }]], [['u', 'db']])).nodes.db.capacity;
  assert.ok(cap(0, 3) > cap(1, 3));
  assert.ok(Math.abs(cap(0.5, 6) / cap(0.5, 3) - 2) < 0.01);
});

test('a CDN passes API traffic through unless told to cache it', () => {
  const r = simulate(graph([['u', 'users', { rps: 1000 }], ['cdn', 'cdn'], ['api', 'go']], [['u', 'cdn'], ['cdn', 'api']]));
  assert.ok(r.nodes.api.in > 990);
});

test('notes: a blocked loop is not CPU, and a pool that is not busy is not "running dry"', () => {
  const r = simulate(graph([['u', 'users', { rps: 10 }], ['a', 'express', { replicas: 2, blockMs: 50 }]], [['u', 'a']]));
  assert.ok(r.nodes.a.notes.some((x) => /loop blocked/.test(x)));
  const p = simulate(graph([['u', 'users', { rps: 100 }], ['api', 'go', { dbPool: 2, replicas: 1 }], ['db', 'postgres']], [['u', 'api'], ['api', 'db']]));
  assert.ok(!p.nodes.api.notes.some((x) => /runs dry/.test(x)));
});

test('a crashed process refuses at once, a dead zone answers nothing and drains the callers threads', () => {
  const build = (o: { pdown?: boolean; zdown?: boolean }) =>
    graph(
      [['u', 'users', { rps: 800 }], ['api', 'spring', { replicas: 2 }], ['z', 'zone', { down: !!o.zdown }], ['pay', 'payment', { rateLimit: 0, errorRate: 0, down: !!o.pdown }, 'z'], ['db', 'postgres']],
      [['u', 'api'], ['api', 'db'], ['api', 'pay', 0.2]],
    );
  const crashed = simulate(build({ pdown: true }));
  assert.ok(Math.abs(crashed.total.errorRate - 0.2) < 0.01 && crashed.nodes.api.latency < 10, 'RST: only the calls to it fail, fast');
  const g = build({ zdown: true });
  const dead = simulate(g);
  assert.equal(dead.nodes.api.limit, 'threads');
  assert.ok(dead.total.errorRate > 0.7, `calls hang until the timeout and use up every thread (${dead.total.errorRate})`);
  assert.ok(Math.abs(traceTail(g, dead)!.okRate - (1 - dead.total.errorRate)) < 0.03);
});

test("a worker does concurrency ÷ job time (Little's law); the wait stays in the queue", () => {
  const g = graph([['u', 'users', { rps: 150 }], ['q', 'sqs'], ['w', 'worker', { concurrency: 10 }], ['x', 'payment', { latencyMs: 2500, rateLimit: 0, errorRate: 0 }]], [['u', 'q'], ['q', 'w'], ['w', 'x']]);
  const s = simulate(g);
  assert.ok(Math.abs(s.nodes.w.in - 3.8) < 0.3, `10 jobs ÷ 2.5 s ≈ 4/s, pulled at ~95% (${s.nodes.w.in})`);
  assert.equal(s.nodes.w.limit, 'concurrency');
  assert.ok(s.nodes.w.success > 0.99 && s.nodes.w.latency < 2600, 'nothing queues inside the worker');
  assert.ok((s.nodes.q.lag ?? 0) > 140);
});

test('a Kafka consumer group works on at most one message per partition: extra pods sit idle', () => {
  const took = (replicas: number) => simulate(graph([['u', 'users', { rps: 1000 }], ['k', 'kafka', { partitions: 12 }], ['w', 'worker', { replicas, cpuMs: 20, concurrency: 0 }]], [['u', 'k'], ['k', 'w']])).nodes.w.in;
  assert.ok(took(12) > 1.8 * took(6));
  assert.ok(took(24) < 1.1 * took(12), `${took(24)} vs ${took(12)}`);
});

test('a Kafka record that fails is retried, then skipped or dead-lettered, and background capacity says so', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['api', 'go'], ['q', 'kafka'], ['w', 'worker'], ['x', 'payment', { down: true }]], [['u', 'api'], ['api', 'q'], ['q', 'w'], ['w', 'x']]);
  const r = simulate(g);
  assert.ok((r.nodes.q.dlq ?? 0) > 1, `dlq ${r.nodes.q.dlq}`);
  assert.ok(r.nodes.q.notes.some((x) => /retried while its partition waits/.test(x)));
  assert.ok((findMax(g)?.backgroundRps ?? Infinity) < 1);
});

test('analyzer: a sync client inside async def blocks the loop, a plain def route uses the thread pool', () => {
  const head = 'import requests\nfrom fastapi import FastAPI\napp = FastAPI()\n\n@app.get("/x")\n';
  assert.equal(analyzeCode(`${head}async def x():\n    return requests.get("https://a.example/y").json()\n`).handlers, 'blocking');
  assert.equal(analyzeCode(`${head}def x():\n    return requests.get("https://a.example/y").json()\n`).handlers, 'threadpool');
  assert.equal(analyzeCode(`${head}async def x():\n    r = await client.get("https://a.example/y")\n    return r.json()\n`).handlers, undefined);
});

test('one request at a time per process when sync I/O holds the loop; 40 at a time on the thread pool', () => {
  const cap = (handlers: string) => simulate(graph([['u', 'users', { rps: 5 }], ['api', 'fastapi', { replicas: 1, handlers }], ['dep', 'payment', { latencyMs: 100, rateLimit: 0, errorRate: 0 }]], [['u', 'api'], ['api', 'dep']])).nodes.api;
  const held = cap('blocking');
  assert.equal(held.limit, 'blocked-loop');
  assert.ok(held.capacity > 8 && held.capacity < 11, `1 process × 1000 / ~100 ms (${held.capacity})`);
  assert.ok(cap('threadpool').capacity > 30 * held.capacity || cap('threadpool').limit === 'cpu');
});

// ---- round 10 ----

test('a slow consumer at a low rate still falls behind, and background capacity says how far it keeps up', () => {
  const g = graph([['u', 'users', { rps: 0.5 }], ['q', 'sqs'], ['w', 'worker', { concurrency: 1 }], ['x', 'payment', { latencyMs: 2500, rateLimit: 0, errorRate: 0 }]], [['u', 'q'], ['q', 'w'], ['w', 'x']]);
  const r = simulate(g);
  assert.ok(r.nodes.q.notes.some((x) => /too slow/.test(x)));
  const bg = findMax(g)?.backgroundRps ?? 0;
  assert.ok(bg > 0.3 && bg < 0.45, `1 job ÷ 2.5 s ≈ 0.4/s (${bg})`);
});

test('JetStream redelivers a failed message until it works: no dead letters by default', () => {
  const r = simulate(graph([['u', 'users', { rps: 20 }], ['q', 'nats', { jetstream: true }], ['w', 'worker'], ['x', 'payment', { errorRate: 0.05, rateLimit: 0 }]], [['u', 'q'], ['q', 'w'], ['w', 'x']]));
  assert.equal(r.nodes.q.dlq, 0);
  assert.ok(r.nodes.q.notes.some((x) => /redelivers/.test(x)));
});

test('a RabbitMQ queue lives on one node, a Kafka topic uses at most one broker per partition', () => {
  const cap = (kind: string, o: Record<string, Value>) => simulate(graph([['u', 'users', { rps: 1 }], ['q', kind, o], ['w', 'worker']], [['u', 'q'], ['q', 'w']])).nodes.q.capacity;
  assert.equal(cap('rabbitmq', { instances: 3 }), cap('rabbitmq', { instances: 1 }));
  assert.equal(cap('kafka', { instances: 6, partitions: 1 }), cap('kafka', { instances: 3, partitions: 1 }));
  assert.ok(cap('kafka', { instances: 3, partitions: 12 }) > 2 * cap('kafka', { instances: 3, partitions: 1 }));
});

test('the Python handlers setting does nothing on Node', () => {
  const lat = (runtime: string) => simulate(graph([['u', 'users', { rps: 5 }], ['api', 'express', { replicas: 1, runtime, handlers: 'blocking' }], ['dep', 'payment', { latencyMs: 100, rateLimit: 0, errorRate: 0 }]], [['u', 'api'], ['api', 'dep']])).nodes.api.limit;
  assert.notEqual(lat('node-express'), 'blocked-loop');
});

test('max_connections: HikariCP holds its whole pool, lazy pools hold what is in flight and get refused past the room', () => {
  const dotnet = simulate(graph([['u', 'users', { rps: 50 }], ['api', 'dotnet'], ['db', 'postgres']], [['u', 'api'], ['api', 'db']]));
  assert.ok(!dotnet.nodes.db.notes.some((x) => /connections/.test(x)), 'Npgsql opens connections as it needs them');
  const r = simulate(graph([['u', 'users', { rps: 200 }], ['s', 'spring', { replicas: 10 }], ['g', 'go'], ['db', 'postgres']], [['u', 's'], ['u', 'g'], ['s', 'db'], ['g', 'db']]));
  assert.ok(r.nodes.g.success < 0.1, `10 × 10 Hikari connections leave nothing under 100 - 3 superuser slots (${r.nodes.g.success})`);
  assert.ok(r.nodes.db.notes.some((x) => /too many clients/.test(x)));
});

test('a proxy gives up on a dead machine at its connect timeout, and Kubernetes routes away once the node is NotReady', () => {
  const g = graph([['u', 'users', { rps: 100 }], ['ing', 'ingress', { algorithm: 'path' }], ['host', 'docker', { down: true }], ['a', 'go', {}, 'host']], [['u', 'ing'], ['ing', 'a']]);
  const r = simulate(g);
  assert.ok(Math.abs(r.nodes.u.latency - 5000) < 100, `ingress-nginx connect timeout is 5 s (${r.nodes.u.latency})`);
  assert.ok(traceTail(g, r)!.okRate < 0.01, 'every request ends in a 504');
  const k = graph([['u', 'users', { rps: 100 }], ['api', 'go'], ['n', 'k8s-node', { down: true, vCPU: 8, ramGB: 32 }], ['b', 'go', {}, 'n']], [['u', 'api'], ['api', 'b']]);
  let live: Live = {};
  assert.ok(simulate(k, { live }).nodes.api.latency > 9000, 'at first nothing answers');
  for (let t = 0; t < 45; t++) live = advance(k, live, simulate(k, { live }), 1);
  assert.ok(simulate(k, { live }).nodes.api.latency < 10, 'NotReady: the pods left the endpoints, calls are refused at once');
});

test('a machine out of memory: the kernel kills the biggest process, one pod at a time', () => {
  const r = simulate(graph([['u', 'users', { rps: 300 }], ['h', 'docker', { vCPU: 8, ramGB: 4 }], ['api', 'go', { replicas: 4, ramGB: 2, allocKB: 800, cacheMB: 1000 }, 'h']], [['u', 'api']]));
  if ((r.groups.h.mem ?? 0) > 4096) {
    assert.ok((r.nodes.api.replicas ?? 4) < 4);
    assert.ok(r.nodes.api.notes.some((x) => /OOM killer/.test(x)));
  } else assert.fail(`the design should overfill the host (${r.groups.h.mem} MB)`);
});

test('Elasticsearch: a search goes to every shard and waits for the slowest; replicas add search throughput, not write throughput', () => {
  const es = (x: Record<string, number>) => graph([['u', 'users', { rps: 300 }], ['api', 'go', { dbPool: 64, replicas: 3 }], ['es', 'elasticsearch', { vCPU: 2, queryMs: 1, ...x }]], [['u', 'api'], ['api', 'es']]);
  const cap = (x: Record<string, number>) => simulate(es(x)).nodes.es.capacity;
  assert.ok(cap({ shards: 3, readReplicas: 2 }) > 2.5 * cap({ shards: 3 }), 'searches spread over every copy');
  assert.ok(Math.abs(cap({ shards: 3, readReplicas: 2, readRatio: 0 }) / cap({ shards: 3, readRatio: 0 }) - 1) < 0.01, 'every copy indexes every document again');
  const many = simulate(es({ shards: 30 }));
  assert.ok(many.nodes.es.notes.some((x) => /per-shard overhead/.test(x)), 'tiny shards: most of a search is fixed cost');
  const g = es({ shards: 10, queryMs: 5 });
  const r = simulate(g);
  const t = traceTail(g, r, { n: 6000 })!;
  assert.ok(Math.abs(t.mean - r.nodes.u.latency) / r.nodes.u.latency < 0.08, `tracer ${t.mean} vs fluid ${r.nodes.u.latency}`);
  assert.ok(r.nodes.es.latency > 3 + 0.5 + 0.5 + 0.1, 'the slowest of 10 shards is slower than an average one');
});

test('opening connections: Django and php-fpm connect per request, Go reconnects past 2 idle, and Postgres forks for each', () => {
  const mk = (rt: string, x: Record<string, Value>, rps: number) => graph([['u', 'users', { rps }], ['api', rt, x], ['db', 'postgres']], [['u', 'api'], ['api', 'db', 3]]);
  const per = simulate(mk('django', { replicas: 4 }, 200));
  const kept = simulate(mk('django', { replicas: 4, reuseConns: true }, 200));
  assert.ok(per.nodes.api.latency - kept.nodes.api.latency > 2, 'three round trips and a fork before the first query');
  assert.ok((per.nodes.db.cpu ?? 0) > 2 * (kept.nodes.db.cpu ?? 0), 'a backend forked for every request');
  assert.ok(per.nodes.db.notes.some((x) => /forks a backend/.test(x)));
  const quiet = simulate(mk('go', {}, 100));
  assert.ok(!quiet.nodes.api.notes.some((x) => /idle connections/.test(x)), 'under 2 in flight per pod, the idle ones are enough');
  const busy = simulate(mk('go', {}, 4000));
  const note = busy.nodes.api.notes.find((x) => /idle connections/.test(x));
  assert.ok(note && /\b3[0-3]%/.test(note), `about 1 query in 3 opens a connection: ${note}`);
});

test('round 11: a handshake lands on the requests that query, and a lazy pool past max_connections is refused', () => {
  // 10% of requests make one query; a new connection costs 3 round trips of 400 ms, so only those miss a 1.5 s deadline
  const sparse = (reuseConns: boolean) => simulate(graph([['u', 'users', { rps: 10 }], ['api', 'django', { timeoutMs: 1500, reuseConns }], ['db', 'postgres', { latencyMs: 400 }]], [['u', 'api'], ['api', 'db', 0.1]]));
  assert.ok(Math.abs(sparse(false).nodes.api.success - 0.9) < 0.03, `${sparse(false).nodes.api.success}`);
  assert.ok(sparse(true).nodes.api.success > 0.99);
  // a single worker can't serve 500 rps: Postgres forks only for the queries that really arrive
  const over = simulate(graph([['u', 'users', { rps: 500 }], ['api', 'django', { replicas: 1, workers: 1 }], ['db', 'postgres']], [['u', 'api'], ['api', 'db']]));
  assert.ok(over.nodes.db.latency < 50, `no fork storm from requests that never ran: ${over.nodes.db.latency}`);
  // five parallel queries, one usable connection (4 - 3 superuser slots): the other four get "too many clients"
  const g = graph([['u', 'users', { rps: 1 }], ['api', 'go', { replicas: 1, dbPool: 10, parallel: true }], ['db', 'postgres', { maxConnections: 4, latencyMs: 20 }]], [['u', 'api'], ['api', 'db', 5]]);
  const r = simulate(g);
  assert.ok(r.nodes.api.success < 0.05 && traceTail(g, r)!.okRate < 0.05, `refused, not queued: ${r.nodes.api.success}`);
});

test('round 11: connection budgets count every server, the queue inside, and HikariCP whatever its threads', () => {
  const reps = simulate(graph([['u', 'users', { rps: 150 }], ['api', 'rust', { replicas: 1, dbPool: 100 }], ['db', 'postgres', { maxConnections: 4, readReplicas: 3, readRatio: 1, latencyMs: 50 }]], [['u', 'api'], ['api', 'db']]));
  assert.ok((reps.nodes.db.served * reps.nodes.db.latency) / 1000 < 4.05, '4 servers × (4 - 3 reserved) = 4 connections in flight at most');
  const busy = simulate(graph([['u', 'users', { rps: 1000 }], ['api', 'go', { reuseConns: true }], ['db', 'postgres', { vCPU: 1, queryMs: 5, latencyMs: 1, readRatio: 1, maxConnections: 10 }]], [['u', 'api'], ['api', 'db']]));
  assert.ok((busy.nodes.db.served * busy.nodes.db.latency) / 1000 < 7.05, 'queue, query and round trip all hold one of the 7 connections');
  const go = (threads: number) => simulate(graph([['u', 'users', { rps: 10 }], ['s', 'spring', { replicas: 1, dbPool: 10, threads }], ['api', 'go'], ['db', 'postgres', { maxConnections: 13 }]], [['u', 'api'], ['s', 'db'], ['api', 'db']])).nodes.api.success;
  assert.equal(go(1), go(200), 'Hikari opens its 10 at start either way');
  const pair = simulate(graph([['u', 'users', { rps: 200 }], ['api', 'go', { replicas: 1, dbPool: 2 }], ['db', 'postgres', { latencyMs: 50 }]], [['u', 'api'], ['api', 'db']]));
  assert.ok(!pair.nodes.api.notes.some((x) => /idle connections/.test(x)), 'a pool of 2 fits in the 2 idle slots');
  const my = simulate(graph([['u', 'users', { rps: 10 }], ['api', 'django'], ['db', 'mysql']], [['u', 'api'], ['api', 'db']]));
  assert.ok(my.nodes.db.notes.some((x) => /ProxySQL/.test(x)) && !my.nodes.db.notes.some((x) => /PgBouncer/.test(x)));
});

test('round 11: the OOM killer takes the biggest process first, and proxies keep or drop dead upstreams the way each product does', () => {
  const oom = simulate(graph([['u', 'users', { rps: 10 }], ['h', 'docker', { ramGB: 1, vCPU: 8 }], ['a', 'go', { replicas: 5, cacheMB: 200 }, 'h'], ['b', 'go', { replicas: 1, cacheMB: 700, ramGB: 2 }, 'h']], [['u', 'a'], ['u', 'b']]));
  assert.equal(oom.nodes.b.limit, 'memory', 'the 1.4 GB process goes first');
  assert.ok((oom.nodes.a.replicas ?? 0) >= 1 && (oom.nodes.a.replicas ?? 0) < 5, 'then small pods until the rest fit');
  const sole = (kind: string) => simulate(graph([['u', 'users', { rps: 10 }], ['lb', kind], ['h', 'docker', { down: true }], ['a', 'go', {}, 'h']], [['u', 'lb'], ['lb', 'a']])).nodes.u.latency;
  assert.ok(Math.abs(sole('nginx') - 60000) < 100, 'nginx never marks a sole upstream down: proxy_connect_timeout');
  assert.ok(Math.abs(sole('alb') - 10000) < 100, 'an ALB with no healthy target fails open');
  assert.ok(sole('haproxy') < 5, 'HAProxy health checks: 503 at once');
  const ing = graph([['u', 'users', { rps: 10 }], ['lb', 'ingress', { algorithm: 'round-robin' }], ['h', 'k8s-node', { down: true, vCPU: 8, ramGB: 32 }], ['a', 'go', {}, 'h'], ['b', 'go']], [['u', 'lb'], ['lb', 'a'], ['lb', 'b']]);
  const r = simulate(ing);
  const t = traceTail(ing, r, { n: 4000 })!;
  assert.ok(r.nodes.u.success > 0.99 && t.okRate > 0.99, 'the dead pod is still an endpoint: 5 s connect timeout, then the next upstream');
  assert.ok(Math.abs(r.nodes.u.latency - 2500) < 150 && Math.abs(t.mean - r.nodes.u.latency) < 250, `${r.nodes.u.latency} vs tracer ${t.mean}`);
});

test('round 12: every cache lookup is a hit or a miss with its own fetch, and consumers split work the way brokers really do', () => {
  // ten lookups at 90% hits, a 2 s fetch on a miss, a 100 ms deadline: only requests that miss nothing make it
  for (const parallel of [false, true]) {
    const g = graph([['u', 'users', { rps: 10 }], ['api', 'go', { timeoutMs: 100, parallel }], ['c', 'redis', { hitRate: 0.9 }], ['s3', 's3', { latencyMs: 2000 }]], [['u', 'api'], ['api', 'c', 10], ['c', 's3']]);
    const r = simulate(g);
    assert.ok(Math.abs(r.nodes.api.success - 0.9 ** 10) < 0.02 && Math.abs(traceTail(g, r, { n: 4000 })!.okRate - 0.9 ** 10) < 0.03, `${r.nodes.api.success}`);
  }
  // a crashed consumer takes nothing: the healthy one takes it all, and nobody's failures are invented
  const g = graph([['u', 'users', { rps: 100 }], ['q', 'sqs'], ['w1', 'worker', { cacheMB: 900 }], ['w2', 'worker', { replicas: 4 }]], [['u', 'q'], ['q', 'w1'], ['q', 'w2']]);
  let live = {};
  for (let t = 0; t < 30; t++) live = advance(g, live, simulate(g, { live }), 1);
  const r = simulate(g, { live });
  assert.equal(r.nodes.w1.limit, 'memory');
  assert.ok(Math.abs(r.nodes.w2.in - 100) < 1 && (r.nodes.q.dlq ?? 0) < 0.01, `${r.nodes.w2.in} ${r.nodes.q.dlq}`);
  // one partition has one owner in a group: the second consumer sits idle
  const k = simulate(graph([['u', 'users', { rps: 100 }], ['k', 'kafka', { partitions: 1, fanout: false }], ['a', 'worker'], ['b', 'worker']], [['u', 'k'], ['k', 'a'], ['k', 'b']]));
  assert.ok(Math.abs(k.nodes.a.in - 100) < 1 && k.nodes.b.in < 0.01);
  // SQS brings a failed message back after 30 s; RabbitMQ requeues it at once
  const q = (kind: string, sec: number) => {
    const g = graph([['u', 'users', { rps: 10 }], ['q', kind, { maxReceives: 5 }], ['w', 'worker'], ['p', 'payment', { errorRate: 1, latencyMs: 1 }]], [['u', 'q'], ['q', 'w'], ['w', 'p']]);
    let live = {};
    for (let t = 0; t < sec; t++) live = advance(g, live, simulate(g, { live }), 1);
    return simulate(g, { live }).nodes.q;
  };
  assert.ok((q('sqs', 5).dlq ?? 0) < 0.01 && (q('sqs', 140).dlq ?? 0) < 0.01 && (q('sqs', 160).dlq ?? 0) > 9, 'five receives 30 s apart, then the DLQ when it would come back a sixth time');
  assert.ok((q('rabbitmq', 5).dlq ?? 0) > 9);
});

test('round 12: sync workers run one request each, rollouts and HPA respect what fits, and costs multiply through nested loops', () => {
  const fpm = (threads: number) => simulate(graph([['u', 'users', { rps: 50 }], ['api', 'laravel', { replicas: 1, workers: 1, waitMs: 100, threads }]], [['u', 'api']])).nodes.api.capacity;
  assert.equal(fpm(20), fpm(1), 'a php-fpm child has no request threads');
  // four pods fill the node: no surge pod fits, so each round replaces only the one it may take down
  const g = graph([['u', 'users', { rps: 20 }], ['n', 'k8s-node', { vCPU: 4, ramGB: 32 }], ['api', 'go', { replicas: 4 }, 'n']], [['u', 'api']]);
  let live: Live = { api: { deploy: { strategy: 'rolling', t: 0, badRate: 0.5 } } };
  for (let t = 0; t < 2; t++) live = advance(g, live, simulate(g, { live }), 1);
  assert.match(simulate(g, { live }).nodes.api.notes.join('\n'), /1\/4 pods updated/);
  const hpa = graph([['u', 'users', { rps: 12500 }], ['api', 'go', { replicas: 10, autoscale: true, minReplicas: 1, maxReplicas: 3 }]], [['u', 'api']]);
  let lh: Live = {};
  for (let t = 0; t < 30; t++) lh = advance(hpa, lh, simulate(hpa, { live: lh }), 1);
  assert.equal(lh.api.replicas, 3, 'above maxReplicas the HPA scales to max whatever the metric says');
  const a = analyzeCode('async def handler():\n    for i in range(10):\n        for j in range(10):\n            await cursor.execute(sql)\n            await asyncio.sleep(.01)');
  assert.equal(a.dbCalls, 100);
  assert.equal(a.waitMs, 1000);
  // libuv pool threads use the other cores: no "never scales" warning for a crypto-bound Node service
  const node = simulate(graph([['u', 'users', { rps: 55 }], ['api', 'nestjs', { replicas: 1, workers: 1, vCPU: 4, cryptoMs: 65, autoscale: true, minReplicas: 1 }]], [['u', 'api']])).nodes.api;
  assert.ok((node.cpu ?? 0) > 3 && !node.notes.some((x) => /never scales/.test(x)));
});

test('round 13: retries cannot beat a full database, and misses take what the pool really has', () => {
  // ten usable connections at 20 ms: about 500 queries a second however often a refused one is retried
  for (const retries of [0, 3]) {
    const r = simulate(graph([['u', 'users', { rps: 1000 }], ['api', 'go', { reuseConns: true, retries }], ['db', 'postgres', { maxConnections: 13, latencyMs: 20 }]], [['u', 'api'], ['api', 'db']]));
    const ok = r.nodes.api.served * r.nodes.api.success;
    assert.ok(ok < 510 && Math.abs(ok - r.nodes.db.served) < 10, `${ok} successes, ${r.nodes.db.served} queries`);
  }
  // two caches in front of one origin miss independently: 0.9 × 0.1 of requests miss neither
  const two = graph([['u', 'users', { rps: 100 }], ['api', 'go', { timeoutMs: 100 }], ['r', 'redis', { hitRate: 0.9 }], ['m', 'memcached', { hitRate: 0.1 }], ['s3', 's3', { latencyMs: 200 }]], [['u', 'api'], ['api', 'r'], ['api', 'm'], ['r', 's3'], ['m', 's3']]);
  assert.ok(Math.abs(simulate(two).nodes.api.success - 0.09) < 0.01);
  // a full pool turns away misses, not the requests that hit all five lookups (0.8^5 of them)
  const hits = simulate(graph([['u', 'users', { rps: 100 }], ['api', 'go', { replicas: 1, dbPool: 1, parallel: true, timeoutMs: 1000 }], ['c', 'redis', { hitRate: 0.8 }], ['db', 'postgres', { latencyMs: 100 }]], [['u', 'api'], ['api', 'c', 5], ['c', 'db']])).nodes.api;
  assert.ok(hits.served * hits.success > 32, `${hits.served * hits.success}`);
  // two misses at once on one connection: 2 × 60 ms is past a 100 ms deadline
  const g = graph([['u', 'users', { rps: 1 }], ['api', 'go', { replicas: 1, dbPool: 1, parallel: true, timeoutMs: 100 }], ['c', 'redis', { hitRate: 0 }], ['db', 'postgres', { latencyMs: 60 }]], [['u', 'api'], ['api', 'c', 2], ['c', 'db']]);
  const r = simulate(g);
  assert.ok(r.nodes.api.success < 0.05 && traceTail(g, r)!.okRate < 0.05);
});

test('round 13: Kafka members keep their partitions, SQS brings hidden messages back, and proxies pay for their retries', () => {
  const kg = graph([['u', 'users', { rps: 100 }], ['k', 'kafka', { partitions: 2, fanout: false }], ['a', 'worker', { concurrency: 1, waitMs: 95 }], ['b', 'worker']], [['u', 'k'], ['k', 'a'], ['k', 'b']]);
  let live: Live = {};
  for (let t = 0; t < 10; t++) live = advance(kg, live, simulate(kg, { live }), 1);
  const k = simulate(kg, { live });
  assert.ok(Math.abs(k.nodes.b.in - 50) < 1 && (k.nodes.k.lag ?? 0) > 35, "the fast member may not read the slow one's partition");
  // ten seconds of failures, then the payment provider recovers and nothing new arrives: the hidden ones come back
  const sq = (err: number, rps: number) => graph([['u', 'users', { rps }], ['q', 'sqs', { maxReceives: 5 }], ['w', 'worker'], ['p', 'payment', { errorRate: err, latencyMs: 1 }]], [['u', 'q'], ['q', 'w'], ['w', 'p']]);
  let ls: Live = {};
  for (let t = 0; t < 11; t++) ls = advance(sq(t ? 1 : 0, 10), ls, simulate(sq(t ? 1 : 0, 10), { live: ls }), 1);
  let back = 0;
  for (let t = 0; t < 60; t++) {
    const r = simulate(sq(0, 0), { live: ls });
    back += r.nodes.w.in;
    ls = advance(sq(0, 0), ls, r, 1);
  }
  assert.ok(Math.abs(back - 100) < 5, `${back}`);
  // ingress retries a dead pod's share on the live one, which has to carry it
  const ing = simulate(graph([['u', 'users', { rps: 100 }], ['lb', 'ingress', { algorithm: 'round-robin' }], ['h', 'k8s-node', { down: true, vCPU: 8, ramGB: 32 }], ['a', 'go', {}, 'h'], ['b', 'go', { replicas: 1, cpuMs: 15 }]], [['u', 'lb'], ['lb', 'a'], ['lb', 'b']]));
  assert.ok(Math.abs(ing.nodes.b.in - 100) < 1 && ing.nodes.u.success < 0.8);
  // the tracer drops an answer that comes after API Gateway's 29 s, even a good one
  const gw = graph([['u', 'users', { rps: 5 }], ['gw', 'apigw-managed'], ['api', 'go', { waitMs: 40000, timeoutMs: 60000 }]], [['u', 'gw'], ['gw', 'api']]);
  assert.ok(traceTail(gw, simulate(gw))!.okRate < 0.01);
  // a Pending pod already uses the one pod a rolling update may take down: nothing can be replaced
  const rg = graph([['u', 'users', { rps: 20 }], ['n', 'k8s-node', { vCPU: 3, ramGB: 32 }], ['api', 'go', { replicas: 4 }, 'n']], [['u', 'api']]);
  let lr: Live = { api: { deploy: { strategy: 'rolling', t: 0, badRate: 1 } } };
  for (let t = 0; t < 8; t++) lr = advance(rg, lr, simulate(rg, { live: lr }), 1);
  assert.ok(lr.api.deploy?.stuck && lr.api.deploy.t === 0);
});

test('round 14: the clock keeps its books: no time moves nothing, a long tick drains no more than is there, SQS judges what it delivers', () => {
  // the first tick after Play has dt = 0
  const ai = TEMPLATES.find((t) => t.id === 'ai-app')!.build() as Graph;
  let live: Live = advance(ai, {}, simulate(ai, { dt: 0 }), 0);
  for (let t = 0; t < 10; t++) live = advance(ai, live, simulate(ai, { live, dt: 0.5 }), 0.5);
  assert.ok(Object.values(simulate(ai, { live }).nodes).every((s) => Number.isFinite(s.in) && Number.isFinite(s.backlog ?? 0)));
  // ten queued messages move to the next queue exactly once, whatever the tick
  for (const dt of [1, 2.5, 10]) {
    const g = graph([['u', 'users', { rps: 0 }], ['q1', 'rabbitmq'], ['w', 'worker'], ['q2', 'rabbitmq']], [['u', 'q1'], ['q1', 'w'], ['w', 'q2']]);
    let lq: Live = { q1: { backlogs: { '*': 10 }, backlog: 10 } };
    for (let t = 0; t < 10; t += dt) lq = advance(g, lq, simulate(g, { live: lq, dt }), dt);
    assert.ok(Math.abs((lq.q2?.backlog ?? 0) - 10) < 0.5, `dt ${dt}: ${lq.q2?.backlog}`);
  }
  // ten messages fail once, come back 30 s later and fail again: hidden again, then dead-lettered (maxReceives 2)
  const sq = (rps: number) => graph([['u', 'users', { rps }], ['q', 'sqs', { maxReceives: 2 }], ['w', 'worker'], ['p', 'payment', { errorRate: 1, latencyMs: 1 }]], [['u', 'q'], ['q', 'w'], ['w', 'p']]);
  let ls: Live = { q: { hidden: [] } };
  ls = advance(sq(10), ls, simulate(sq(10), { live: ls }), 1);
  let dead = 0;
  for (let t = 0; t < 70; t++) {
    const r = simulate(sq(0), { live: ls });
    dead += r.nodes.q.dlq ?? 0;
    ls = advance(sq(0), ls, r, 1);
  }
  assert.ok(Math.abs(dead - 10) < 0.5, `${dead}`);
});

test('round 14: retries fetch again, pools see only reachable queries, and capacity counts what can really scale or pass', () => {
  // half the lookups miss and the LLM takes 10 a second: 50 hits plus 10 generations, retried or not
  const llm = graph([['u', 'users', { rps: 100 }], ['api', 'go', { retries: 1 }], ['c', 'redis', { hitRate: 0.5 }], ['m', 'llm', { rateLimit: 10, errorRate: 0 }]], [['u', 'api'], ['api', 'c'], ['c', 'm']]);
  const lr = simulate(llm);
  assert.ok(Math.abs(lr.nodes.api.success - 0.6) < 0.03 && Math.abs(traceTail(llm, lr, { n: 4000 })!.okRate - 0.6) < 0.03, `${lr.nodes.api.success}`);
  // a single event loop on 4 vCPU never reaches the HPA target: no capacity from pods it will never get
  const ex = graph([['u', 'users', { rps: 1000 }], ['api', 'express', { workers: 1, vCPU: 4, replicas: 1, autoscale: true, minReplicas: 1, maxReplicas: 5 }]], [['u', 'api']]);
  assert.ok(!upgradeIdeas(ex).some((x) => /Max replicas/.test(x.change)) && findMax(ex)!.saturationRps < 1500);
  // A never gets to its queries (a 200 ms call first, 100 ms deadline): B keeps the connections
  const b = (withA: boolean) => {
    const nodes: [string, string, Record<string, Value>?][] = [['ub', 'users', { rps: 10 }], ['b', 'go', { reuseConns: true }], ['db', 'postgres', { maxConnections: 13, latencyMs: 20 }]];
    const links: [string, string][] = [['ub', 'b'], ['b', 'db']];
    if (withA) {
      nodes.push(['ua', 'users', { rps: 1000 }], ['a', 'go', { timeoutMs: 100, reuseConns: true }], ['pay', 'payment', { latencyMs: 200, errorRate: 0 }]);
      links.push(['ua', 'a'], ['a', 'pay'], ['a', 'db']);
    }
    return simulate(graph(nodes, links)).nodes.b.success;
  };
  assert.ok(b(true) > 0.99);
  // two caches miss at once into one connection: 2 × 60 ms is past 100 ms
  const two = graph([['u', 'users', { rps: 1 }], ['api', 'go', { replicas: 1, dbPool: 1, parallel: true, timeoutMs: 100 }], ['r', 'redis', { hitRate: 0 }], ['m', 'memcached', { hitRate: 0 }], ['db', 'postgres', { latencyMs: 60 }]], [['u', 'api'], ['api', 'r'], ['api', 'm'], ['r', 'db'], ['m', 'db']]);
  assert.ok(simulate(two).nodes.api.success < 0.05);
  // a gateway's rate limit is its capacity: it is the bottleneck, and raising it is the upgrade
  const gw = graph([['u', 'users', { rps: 100 }], ['gw', 'apigw-managed', { rateLimit: 100 }], ['api', 'go']], [['u', 'gw'], ['gw', 'api']]);
  assert.equal(findMax(gw)!.breaksAt?.id, 'gw');
  assert.ok(upgradeIdeas(gw).some((x) => x.id === 'gw' && /Rate limit/.test(x.change)));
});

test('round 14: a Kafka partition moves whole, and a rollout keeps replicas minus maxUnavailable, Pending pods counted', () => {
  const mk = (rps: number, aDown: boolean) => graph([['u', 'users', { rps }], ['k', 'kafka', { partitions: 2, fanout: false }], ['a', 'worker', { concurrency: 1, waitMs: 95, down: aDown }], ['b', 'worker'], ['c', 'worker']], [['u', 'k'], ['k', 'a'], ['k', 'b'], ['k', 'c']]);
  let live: Live = {};
  for (let t = 0; t < 3; t++) live = advance(mk(100, false), live, simulate(mk(100, false), { live }), 1);
  const r = simulate(mk(0, true), { live });
  assert.ok(Math.min(r.nodes.b.in, r.nodes.c.in) < 0.01 && Math.max(r.nodes.b.in, r.nodes.c.in) > 100, `${r.nodes.b.in} ${r.nodes.c.in}`);
  // eight replicas, room for seven: the rollout runs on six, and never completes while one is Pending
  const g = graph([['u', 'users', { rps: 100 }], ['n', 'k8s-node', { vCPU: 7, ramGB: 64 }], ['api', 'go', { replicas: 8 }, 'n']], [['u', 'api']]);
  let lr: Live = { api: { deploy: { strategy: 'rolling', t: 0, badRate: 0 } } };
  lr = advance(g, lr, simulate(g, { live: lr }), 1);
  assert.match(simulate(g, { live: lr }).nodes.api.notes.join('\n'), /× 6 pod/);
  for (let t = 0; t < 40; t++) lr = advance(g, lr, simulate(g, { live: lr }), 1);
  assert.ok(lr.api.deploy?.waiting);
});

test('round 15: SQS hands out only the messages it has, and a fast clock does not copy them', () => {
  for (const [scale, pullLimit] of [[1, 0], [20, 0], [1, 2]]) {
    const mk = (rps: number) => graph([['u', 'users', { rps }], ['q', 'sqs', { maxReceives: 2, pullLimit }], ['w', 'worker'], ['p', 'payment', { errorRate: 1, latencyMs: 1 }]], [['u', 'q'], ['q', 'w'], ['w', 'p']]);
    let live: Live = { q: { hidden: [] } };
    live = advance(mk(20), live, simulate(mk(20), { live, dt: 0.5 }), 0.5); // ten messages
    let hidden = 0;
    let delivered = 0;
    let dead = 0;
    for (let t = 0; t < 120; t++) {
      const r = simulate(mk(0), { live, scale, dt: 1 });
      delivered += r.nodes.w.in;
      dead += r.nodes.q.dlq ?? 0;
      live = advance(mk(0), live, r, 1);
      hidden = Math.max(hidden, (live.q.hidden ?? []).reduce((a, c) => a + c.n, 0));
    }
    assert.ok(hidden <= 10.01 && delivered <= 20.01 && Math.abs(dead - 10) < 0.01, `${scale} ${pullLimit}: hidden ${hidden} delivered ${delivered} dead ${dead}`);
  }
});

test('round 15: an uncapped HikariCP pool, an HPA that cannot reach its target, and a fetch after the deadline', () => {
  const spring = graph([['u', 'users', { rps: 100 }], ['s', 'spring', { dbPool: 0, parallel: true }], ['db', 'postgres']], [['u', 's'], ['s', 'db']]);
  assert.ok(Number.isFinite(simulate(spring).nodes.db.served) && simulate(spring).nodes.db.served > 99);
  const blocked = (autoscale: boolean) => graph([['u', 'users', { rps: 1000 }], ['s', 'express', { workers: 1, vCPU: 1, blockMs: 100, autoscale, minReplicas: 1, maxReplicas: 10, targetCpu: 70 }]], [['u', 's']]);
  assert.ok(Math.abs(findMax(blocked(true))!.saturationRps - findMax(blocked(false))!.saturationRps) < 0.5);
  // a 200 ms lookup cannot leave time for a fetch inside 100 ms
  const late = graph([['u', 'users', { rps: 100 }], ['s', 'go', { timeoutMs: 100 }], ['c', 'redis', { hitRate: 0, latencyMs: 200 }], ['db', 'postgres']], [['u', 's'], ['s', 'c'], ['c', 'db']]);
  assert.ok(simulate(late).nodes.db.in < 1);
  // a failed fetch is retried at the source, not looked up again: both models agree
  const retry = graph([['u', 'users', { rps: 10 }], ['s', 'go', { timeoutMs: 150, retries: 1 }], ['c', 'redis', { hitRate: 0, latencyMs: 40 }], ['p', 'payment', { latencyMs: 40, errorRate: 0.5 }]], [['u', 's'], ['s', 'c'], ['c', 'p']]);
  const r = simulate(retry);
  assert.ok(Math.abs(r.total.ok / r.total.in - 0.75) < 0.02 && Math.abs(traceTail(retry, r, { n: 4000 })!.okRate - 0.75) < 0.03);
});

test('round 15: queries and cache misses share one pool, and a loop hides only the wire that closes it', () => {
  const pool = graph([['u', 'users', { rps: 1 }], ['s', 'go', { replicas: 1, parallel: true, dbPool: 1, timeoutMs: 100 }], ['c', 'redis', { hitRate: 0 }], ['db', 'postgres', { latencyMs: 60 }]], [['u', 's'], ['s', 'c'], ['s', 'db'], ['c', 'db']]);
  const rp = simulate(pool);
  assert.ok(rp.nodes.s.success < 0.05 && traceTail(pool, rp, { n: 2000 })!.okRate < 0.05);
  const loop = graph([['u', 'users', { rps: 100 }], ['p', 'payment', { down: true }], ['a', 'go'], ['b', 'go']], [['u', 'a'], ['a', 'b'], ['b', 'a'], ['b', 'p']]);
  const rl = simulate(loop);
  assert.ok(rl.nodes.p.in > 99 && rl.total.ok / rl.total.in < 0.01);
  assert.ok(!rl.nodes.p.notes.some((x) => /loop/.test(x)));
});

test('round 15: turning fan-out off keeps one backlog, and a rollout sends traffic to the pods that are ready', () => {
  const mk = (rps: number, fanout: boolean) => graph([['u', 'users', { rps }], ['k', 'kafka', { partitions: 2, fanout }], ['w1', 'worker', { down: true }], ['w2', 'worker', { down: true }]], [['u', 'k'], ['k', 'w1'], ['k', 'w2']]);
  let live: Live = advance(mk(100, true), {}, simulate(mk(100, true), { dt: 1 }), 1);
  live = advance(mk(0, false), live, simulate(mk(0, false), { live, dt: 0 }), 0);
  assert.ok(Math.abs(live.k.backlog! - 100) < 0.01, `${live.k.backlog}`);
  // eight replicas, room for six to run: at 14 s seven are updated and one old pod is still up, of six ready
  const g = graph([['u', 'users', { rps: 100 }], ['n', 'k8s-node', { vCPU: 7 }], ['s', 'go', { replicas: 8, vCPU: 1 }, 'n']], [['u', 's']]);
  let lr: Live = { s: { deploy: { strategy: 'rolling', t: 0, badRate: 1 } } };
  for (let t = 0; t < 14; t++) lr = advance(g, lr, simulate(g, { live: lr, dt: 1 }), 1);
  const r = simulate(g, { live: lr });
  assert.ok(Math.abs(r.total.ok / r.total.in - 1 / 6) < 0.02, `${r.total.ok / r.total.in}`);
});
