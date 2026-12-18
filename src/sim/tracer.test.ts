import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newNodeData, type Value } from './catalog.ts';
import { simulate, type Graph } from './engine.ts';
import { erlangC, traceTail } from './tracer.ts';

function graph(spec: [string, string, Record<string, Value>?][], links: [string, string, number?][]): Graph {
  return {
    nodes: spec.map(([id, kind, o]) => ({ id, data: newNodeData(kind, id, o) })),
    edges: links.map(([s, t, calls], i) => ({ id: `e${i}`, source: s, target: t, data: { calls: calls ?? 1 } })),
  };
}

test('Erlang C: one server waits with probability rho, many servers rarely wait at low load', () => {
  assert.ok(Math.abs(erlangC(1, 0.7) - 0.7) < 1e-9);
  assert.ok(erlangC(64, 0.5) < 1e-6);
  assert.ok(erlangC(8, 0.95) > 0.5);
});

test('tracer mean agrees with the fluid model', () => {
  const g = graph([['u', 'users', { rps: 1500 }], ['app', 'go'], ['db', 'postgres']], [['u', 'app'], ['app', 'db', 3]]);
  const res = simulate(g);
  const tail = traceTail(g, res, { n: 6000 })!;
  const fluid = res.total.latency;
  assert.ok(Math.abs(tail.mean - fluid) / fluid < 0.2, `tracer ${tail.mean.toFixed(2)} vs fluid ${fluid.toFixed(2)}`);
  assert.ok(tail.p99 > tail.p50 * 1.5, `p50 ${tail.p50} p99 ${tail.p99}`);
});

test('tail at scale: fanning out to 50 shards makes the median as slow as one call at p99', () => {
  const one = graph([['u', 'users', { rps: 100 }], ['api', 'go', { parallel: true }], ['shard', 'elasticsearch', { shards: 50 }]], [['u', 'api'], ['api', 'shard', 1]]);
  const fan = graph([['u', 'users', { rps: 100 }], ['api', 'go', { parallel: true }], ['shard', 'elasticsearch', { shards: 50 }]], [['u', 'api'], ['api', 'shard', 50]]);
  const t1 = traceTail(one, simulate(one))!;
  const t50 = traceTail(fan, simulate(fan))!;
  assert.ok(t50.p50 > t1.p50 * 1.8, `fan-out p50 ${t50.p50.toFixed(2)} vs single p50 ${t1.p50.toFixed(2)}`);
  assert.ok(t50.p50 > t1.p99 * 0.6, `fan-out p50 ${t50.p50.toFixed(2)} vs single p99 ${t1.p99.toFixed(2)}`);
});

test('retries turn a 20% error rate into about 0.8%, at the cost of time', () => {
  const g = (retries: number) => graph([['u', 'users', { rps: 10 }], ['app', 'go', { retries }], ['pay', 'payment', { errorRate: 0.2, rateLimit: 0 }]], [['u', 'app'], ['app', 'pay']]);
  const none = traceTail(g(0), simulate(g(0)), { n: 5000 })!;
  const two = traceTail(g(2), simulate(g(2)), { n: 5000 })!;
  assert.ok(Math.abs(none.okRate - 0.8) < 0.03, `no retries ok ${none.okRate}`);
  assert.ok(two.okRate > 0.985, `two retries ok ${two.okRate}`);
  assert.ok(two.p99 > none.p99 * 1.5, 'the unlucky ones pay two extra round trips');
});

test('a timeout cuts slow requests off at the timeout', () => {
  const g = graph([['u', 'users', { rps: 5 }], ['app', 'go', { timeoutMs: 1000 }], ['llm', 'llm', { rateLimit: 0, errorRate: 0, latencyMs: 3000 }]], [['u', 'app'], ['app', 'llm']]);
  const t = traceTail(g, simulate(g))!;
  assert.ok(t.okRate < 0.01, `ok ${t.okRate}`);
  const worst = t.traces.worst!;
  assert.ok(worst.spans.some((s) => s.note?.includes('timeout')));
  assert.ok(worst.ms <= 1000.5 + 1, `cut at ${worst.ms}`);
});

test('same state, same answer; traces start at the client', () => {
  const g = graph([['u', 'users', { rps: 800 }], ['lb', 'nginx'], ['app', 'nestjs'], ['db', 'postgres']], [['u', 'lb'], ['lb', 'app'], ['app', 'db', 2]]);
  const res = simulate(g);
  const a = traceTail(g, res)!;
  const b = traceTail(g, res)!;
  assert.deepEqual([a.p50, a.p99, a.p999], [b.p50, b.p99, b.p999]);
  const tr = a.traces.p99!;
  assert.equal(tr.spans[0].id, 'u');
  assert.deepEqual([...new Set(tr.spans.map((s) => s.id))], ['u', 'lb', 'app', 'db']);
  assert.ok(Math.abs(tr.ms - a.p99) < 1e-6);
});

test('placement: a call across regions pays the region round trip, across AZs about a millisecond', () => {
  const build = (where: 'same' | 'az' | 'region') => {
    const g = graph([['u', 'users', { rps: 100 }], ['app', 'go'], ['db', 'postgres']], [['u', 'app'], ['app', 'db', 2]]);
    const scope = where === 'region' ? 'region' : 'az';
    g.nodes.push({ id: 'z1', data: newNodeData('zone', 'z1', { scope, rttMs: 70 }) }, { id: 'z2', data: newNodeData('zone', 'z2', { scope, rttMs: 70 }) });
    g.nodes.find((x) => x.id === 'app')!.parentId = 'z1';
    g.nodes.find((x) => x.id === 'db')!.parentId = where === 'same' ? 'z1' : 'z2';
    return g;
  };
  const [same, az, region] = (['same', 'az', 'region'] as const).map((w) => simulate(build(w)).total.latency);
  assert.ok(az - same > 1.4 && az - same < 1.8, `cross-AZ adds ${(az - same).toFixed(2)} ms for 2 queries`);
  assert.ok(region - same > 139 && region - same < 146, `cross-region adds (plus pool queueing: connections are held 140 ms longer) ${(region - same).toFixed(1)} ms`);
  const g = build('region');
  const t = traceTail(g, simulate(g))!;
  assert.ok(t.p50 > 140, `tracer sees it too: ${t.p50}`);
});
