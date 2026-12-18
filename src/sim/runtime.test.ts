import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newNodeData, RUNTIMES, type Value } from './catalog.ts';
import { advance, findMax, simulate, type Graph, type Live } from './engine.ts';
import { cfsThrottle, warmFactor } from './runtime.ts';
import { traceTail } from './tracer.ts';

// users -> app (-> db), app options vary per test
function api(kind: string, o: Record<string, Value> = {}, rps = 200, db = false): Graph {
  const nodes = [
    { id: 'u', data: newNodeData('users', 'u', { rps }) },
    { id: 'app', data: newNodeData(kind, 'app', o) },
  ];
  const edges = [{ id: 'e0', source: 'u', target: 'app', data: { calls: 1 } }];
  if (db) {
    nodes.push({ id: 'db', data: newNodeData('postgres', 'db') });
    edges.push({ id: 'e1', source: 'app', target: 'db', data: { calls: 2 } });
  }
  return { nodes, edges };
}
const app = (g: Graph, live?: Live) => simulate(g, { live }).nodes.app;
const notes = (g: Graph) => app(g).notes.join('\n');

test('JVM: 25% default heap is too small for 250 MiB of cache, 90% leaves no room for the JVM itself', () => {
  const small = app(api('spring', { ramGB: 1, cacheMB: 250 }));
  assert.equal(small.limit, 'heap');
  assert.equal(small.mood, 'dead');
  assert.match(small.notes.join('\n'), /Java heap space/);
  assert.notEqual(app(api('spring', { ramGB: 1, cacheMB: 250, heapPct: 70 })).mood, 'dead');
  // heap + metaspace + stacks > 1 GiB once the heap grows to its max: a warning while it is still small
  assert.match(notes(api('spring', { ramGB: 1, cacheMB: 250, heapPct: 95 })), /OOM-kills the pod/);
  // a quiet JVM holds what it needs, not -Xmx: 120 MiB live in a 90% heap of 2 GiB is no OOM kill
  const quiet = app(api('spring', { replicas: 1, ramGB: 2, heapPct: 90 }, 1));
  assert.notEqual(quiet.limit, 'memory');
  assert.ok(quiet.runtime!.heapMB < 600, `${quiet.runtime!.heapMB}`);
});

test('JVM ergonomics pick SerialGC under 2 CPUs or 1792 MiB', () => {
  assert.match(notes(api('spring', { vCPU: 1, ramGB: 2 })), /SerialGC/);
  assert.match(app(api('spring', { vCPU: 2, ramGB: 2 })).runtime!.gc, /^G1/);
  assert.match(app(api('spring', { vCPU: 1, ramGB: 2, jvmGc: 'zgc' })).runtime!.gc, /ZGC/);
});

test('Node: the heap limit is half the container, and every worker thinks it has all of it', () => {
  const dead = app(api('nestjs', { ramGB: 0.5, cacheMB: 250 }));
  assert.equal(dead.limit, 'heap');
  assert.match(dead.notes.join('\n'), /JavaScript heap out of memory/);
  const workers = app(api('nestjs', { ramGB: 1, workers: 3, vCPU: 3, cacheMB: 140 }));
  assert.equal(workers.limit, 'memory');
  assert.match(workers.notes.join('\n'), /each think they own/);
});

test('Go: GOGC=100 doubles the heap; GOMEMLIMIT keeps it inside the container at a GC cost', () => {
  assert.notEqual(app(api('go', { ramGB: 1, cacheMB: 450 })).limit, 'memory');
  assert.equal(app(api('go', { ramGB: 1, cacheMB: 520 })).limit, 'memory'); // live 528 x 2 > 1 GiB
  const capped = app(api('go', { ramGB: 1, cacheMB: 520, goMemLimit: true }, 2000));
  assert.notEqual(capped.mood, 'dead');
  const roomy = app(api('go', { ramGB: 4, cacheMB: 520 }, 2000));
  assert.ok(capped.runtime!.gcCpu > roomy.runtime!.gcCpu * 1.3, `${capped.runtime!.gcCpu} vs ${roomy.runtime!.gcCpu}`);
  const lazy = app(api('go', { ramGB: 4, cacheMB: 520, gogc: 400 }, 2000));
  assert.ok(lazy.runtime!.gcCpu < roomy.runtime!.gcCpu / 3, 'GOGC=400 marks 4x less often');
});

test('Node: bcrypt runs on 4 libuv threads per process, not on the 8 vCPU you paid for', () => {
  const g = (uv: number) => api('nestjs', { vCPU: 8, workers: 1, replicas: 1, cryptoMs: 260, uvThreads: uv }, 10);
  const four = findMax(g(4))!;
  assert.equal(four.breaksAt?.limit, 'threadpool');
  assert.ok(four.saturationRps > 13 && four.saturationRps < 16.5, `uv=4: ${four.saturationRps}`); // 4 x 1000 / 260 = 15.4
  const eight = findMax(g(8))!;
  assert.ok(eight.saturationRps > four.saturationRps * 1.8, `uv=8: ${eight.saturationRps}`);
  // Go hashes on goroutines: all 8 cores
  assert.ok(findMax(api('go', { vCPU: 8, replicas: 1, cryptoMs: 260 }, 10))!.saturationRps > 25);
});

test('CFS: no throttling when threads fit the limit; fractional limits and blind runtimes stall', () => {
  assert.equal(cfsThrottle(2, 2, 1.8, 1, 1000), undefined);
  const half = cfsThrottle(1, 0.5, 0.4, 2, 200)!;
  assert.ok(half.periods > 0.1, `0.5 vCPU at 80%: ${half.periods}`);
  assert.ok(half.maxMs > 0 && half.maxMs <= 50);
  // Go that ignores the limit on a 64-core node: GC mark bursts blow through a 2 vCPU quota
  const g = (aware: boolean) => {
    const x = api('go', { vCPU: 2, ramGB: 2, replicas: 1, cacheMB: 300, allocKB: 200, cpuMs: 0.8, cpuAware: aware }, 1200);
    x.nodes.push({ id: 'n', data: newNodeData('k8s-node', 'n', { vCPU: 64, ramGB: 256 }) });
    x.nodes.find((y) => y.id === 'app')!.parentId = 'n';
    return x;
  };
  const blind = app(g(false));
  assert.equal(app(g(true)).runtime!.throttled, 0);
  assert.ok(blind.runtime!.throttled > 0.03, `throttled ${blind.runtime!.throttled}`);
  assert.match(blind.notes.join('\n'), /GOMAXPROCS=64/);
  const tAware = traceTail(g(true), simulate(g(true)))!;
  const tBlind = traceTail(g(false), simulate(g(false)))!;
  assert.ok(tBlind.p99 > tAware.p99 + 5, `p99 ${tBlind.p99.toFixed(1)} vs ${tAware.p99.toFixed(1)}`);
});

test('JIT warm-up: new JVM pods start at a third of their speed and catch up in about a minute', () => {
  const rt = RUNTIMES.spring;
  assert.ok(Math.abs(warmFactor(rt, 0) - 0.35) < 1e-9);
  assert.ok(warmFactor(rt, 60) > 0.96);
  assert.equal(warmFactor(RUNTIMES.go, 0), 1);
  const g = api('spring', { vCPU: 2, ramGB: 2, replicas: 2, cpuMs: 2 }, 100);
  const warm = app(g).capacity;
  const cold = app(g, { app: { cold: [0, 0] } }).capacity;
  assert.ok(cold < warm * 0.5, `cold ${cold} warm ${warm}`);
  // a blue-green flip sends all traffic to green pods that never served a request
  let live: Live = { app: { deploy: { strategy: 'blue-green', t: 0, badRate: 0 } } };
  for (let t = 0; t < RUNTIMES.spring.startupSec + 1; t += 0.5) live = advance(g, live, simulate(g, { live }), 0.5);
  assert.equal(live.app.cold?.length, 2);
  const after = app(g, live).runtime!;
  assert.ok(after.warm < 0.6 && after.coldPods === 2, `warm ${after.warm}`);
});

test('.NET sync-over-async: a spike starves the thread pool, which grows a few threads per second', () => {
  const g = (rps: number) => api('dotnet', { vCPU: 2, replicas: 2, waitMs: 100, syncOverAsync: true }, rps);
  let live: Live = {};
  live = advance(g(100), live, simulate(g(100)), 0.5); // pool sized for 100 rps
  const before = live.app.poolThreads!;
  assert.ok(before < 12, `pool ${before}`);
  const spike = g(600);
  const r0 = simulate(spike, { live });
  assert.equal(r0.nodes.app.limit, 'threads');
  for (let i = 0; i < 20; i++) live = advance(spike, live, simulate(spike, { live }), 0.5);
  assert.ok(live.app.poolThreads! > before + 20, `pool grew to ${live.app.poolThreads}`);
  assert.ok(simulate(spike, { live }).nodes.app.capacity > r0.nodes.app.capacity * 2);
  assert.ok(app(api('dotnet', { vCPU: 2, replicas: 2, waitMs: 100 }, 600)).util < 0.5); // async all the way: fine
});

test('virtual threads pinned by synchronized get one carrier per core', () => {
  const g = (pinned: boolean) => api('spring', { runtime: 'spring-vt', vCPU: 2, ramGB: 2, replicas: 2, waitMs: 50, pinned }, 100);
  const pinned = findMax(g(true))!;
  assert.equal(pinned.breaksAt?.limit, 'threads');
  assert.ok(pinned.saturationRps < 90, `pinned ${pinned.saturationRps}`); // 2 carriers x 2 pods x 1000/50 = 80
  assert.ok(findMax(g(false))!.saturationRps > pinned.saturationRps * 10);
});

test('GC pauses show up in the tail, not the median', () => {
  const g = api('spring', { vCPU: 1, ramGB: 2, cacheMB: 300, allocKB: 400, cpuMs: 1 }, 400, true); // SerialGC, busy heap
  const res = simulate(g);
  const pauses = res.nodes.app.runtime!.pauses;
  assert.ok(pauses.some((p) => p.label.includes('Serial')));
  const t = traceTail(g, res, { n: 8000 })!;
  assert.ok(t.p999 > t.p50 * 3, `p50 ${t.p50.toFixed(1)} p99.9 ${t.p999.toFixed(1)}`);
  const slow = [t.traces.worst, t.traces.p99].some((tr) => tr?.spans.some((s) => (s.parts.gc ?? 0) > 0));
  assert.ok(slow, 'a slow trace shows a GC pause');
});
