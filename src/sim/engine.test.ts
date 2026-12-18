import { test } from 'node:test';
import assert from 'node:assert/strict';
import { newNodeData, type Value } from './catalog.ts';
import { simulate, advance, findMax, upgradeIdeas, type Graph, type Live } from './engine.ts';

// tiny builder: chain('users', 'nginx', 'go', 'postgres') etc.
function graph(spec: [string, string, Record<string, Value>?, string?][], links: [string, string, number?][]): Graph {
  return {
    nodes: spec.map(([id, kind, o, parentId]) => ({ id, data: newNodeData(kind, id, o), parentId })),
    edges: links.map(([s, t, calls], i) => ({ id: `e${i}`, source: s, target: t, data: { calls: calls ?? 1 } })),
  };
}
const api = (kind: string, o: Record<string, Value> = {}, rps = 1000) =>
  graph(
    [['u', 'users', { rps }], ['lb', 'nginx'], ['app', kind, o], ['db', 'postgres']],
    [['u', 'lb'], ['lb', 'app'], ['app', 'db', 2]],
  );

test('healthy small system has no errors and sane latency', () => {
  const r = simulate(api('go'));
  assert.ok(r.total.errorRate < 0.001, `errors ${r.total.errorRate}`);
  assert.ok(r.total.latency > 1 && r.total.latency < 20, `latency ${r.total.latency}`);
  assert.ok(Math.abs(r.edges.e2.rps - 2000) < 0.01, `${r.edges.e2.rps}`); // 2 queries per request
});

test('Go takes more traffic than NestJS on the same box', () => {
  const go = findMax(api('go'))!;
  const nest = findMax(api('nestjs'))!;
  assert.ok(go.saturationRps > nest.saturationRps * 1.5, `${go.saturationRps} vs ${nest.saturationRps}`);
});

test('NestJS ignores extra vCPU until you add workers', () => {
  const one = findMax(api('nestjs', { vCPU: 4, workers: 1, cpuMs: 3 }))!;
  const four = findMax(api('nestjs', { vCPU: 4, workers: 4, cpuMs: 3 }))!;
  assert.ok(four.saturationRps > one.saturationRps * 3, `${one.saturationRps} -> ${four.saturationRps}`);
  const r = simulate(api('nestjs', { vCPU: 4, workers: 1 }));
  assert.ok(r.nodes.app.notes.some((x) => x.includes('Only 1 of 4 vCPU')));
});

test('slow database exhausts Spring threads before CPU', () => {
  const g = api('spring', { replicas: 1, vCPU: 8 }, 3000);
  g.nodes[3].data.queryMs = 20; // heavy query: ~20 ms each, 2 per request
  g.nodes[3].data.vCPU = 64;
  g.nodes[3].data.maxConnections = 5000;
  g.nodes[2].data.dbPool = 500;
  const r = simulate(g);
  assert.equal(r.nodes.app.limit, 'threads');
  assert.ok(r.total.errorRate > 0.1);
});

test('too many pods for max_connections is called out', () => {
  const r = simulate(api('spring', { replicas: 50, dbPool: 10 })); // HikariCP holds its whole pool from startup
  assert.ok(r.nodes.db.notes.some((x) => x.includes('max_connections')), r.nodes.db.notes.join('\n'));
});

test('tiny memory limit means OOMKilled', () => {
  // slow requests pile up in memory: 500 rps per pod x 2 s = 1000 in flight per pod
  const r = simulate(api('nestjs', { ramGB: 0.125, waitMs: 2000, workers: 2, vCPU: 2 }));
  assert.equal(r.nodes.app.mood, 'dead');
  assert.equal(simulate(api('nestjs', { ramGB: 0.125 }, 300)).nodes.app.mood, 'chill');
  assert.ok(r.total.errorRate > 0.99);
});

test('load balancer routes around a dead backend', () => {
  const g = graph(
    [['u', 'users', { rps: 500 }], ['lb', 'nginx'], ['a', 'go', { down: true }], ['b', 'go']],
    [['u', 'lb'], ['lb', 'a'], ['lb', 'b']],
  );
  const r = simulate(g);
  assert.equal(r.edges.e1.rps, 0);
  assert.equal(r.edges.e2.rps, 500);
  assert.ok(r.total.errorRate < 0.001);
});

test('killing a docker host takes its containers down', () => {
  const g = graph(
    [['h', 'docker', { down: true }], ['u', 'users'], ['app', 'go', {}, 'h']],
    [['u', 'app']],
  );
  assert.equal(simulate(g).nodes.app.mood, 'dead');
});

test('least-conn balances uneven backends better than round robin', () => {
  const g = (algorithm: string) =>
    graph(
      [['u', 'users', { rps: 9000 }], ['lb', 'haproxy', { algorithm }], ['big', 'go', { vCPU: 4 }], ['small', 'go', { vCPU: 0.5 }]],
      [['u', 'lb'], ['lb', 'big'], ['lb', 'small']],
    );
  assert.ok(simulate(g('least-conn')).total.errorRate < simulate(g('round-robin')).total.errorRate);
});

test('slow consumers grow a queue backlog over time', () => {
  const g = graph(
    [['u', 'users', { rps: 2000 }], ['api', 'go', { replicas: 4 }], ['q', 'kafka'], ['w', 'worker', { cpuMs: 10 }]],
    [['u', 'api'], ['api', 'q'], ['q', 'w']],
  );
  let live: Live = {};
  const r = simulate(g, { live });
  assert.ok(r.nodes.q.lag! > 0);
  assert.ok(r.total.errorRate < 0.001, 'async work does not fail the request');
  live = advance(g, live, r, 10);
  assert.ok(live.q.backlog! > 0);
});

test('HPA adds pods after load rises, once they start', () => {
  const g = api('go', { replicas: 2, autoscale: true, minReplicas: 2, maxReplicas: 20, cpuMs: 4 }, 2000);
  let live: Live = {};
  for (let t = 0; t < 60; t++) live = advance(g, live, simulate(g, { live }), 1);
  assert.ok(live.app.replicas! > 2, `replicas ${live.app.replicas}`);
});

test('recreate deploy has downtime, rolling does not drop everything', () => {
  const g = api('go', { replicas: 4 });
  const recreate = simulate(g, { live: { app: { deploy: { strategy: 'recreate', t: 0, badRate: 0 } } } });
  const rolling = simulate(g, { live: { app: { deploy: { strategy: 'rolling', t: 1, badRate: 0 } } } });
  assert.ok(recreate.total.errorRate > 0.99);
  assert.ok(rolling.total.errorRate < 0.01);
});

test('canary catches a bad version and rolls back', () => {
  const g = api('go');
  let live: Live = { app: { deploy: { strategy: 'canary', t: 0, badRate: 0.5 } } };
  for (let t = 0; t < 40; t++) live = advance(g, live, simulate(g, { live }), 1);
  assert.equal(live.app.deploy?.rolledBack, true);
  assert.ok(simulate(g, { live }).total.errorRate < 0.01);
});

test('findMax reports a bottleneck and planning headroom', () => {
  const m = findMax(api('nestjs'))!;
  assert.ok(m.plannedRps < m.saturationRps);
  assert.equal(m.breaksAt?.id, 'app');
});

test('cache hit rate shields the database', () => {
  const g = graph(
    [['u', 'users', { rps: 1000 }], ['app', 'go'], ['c', 'redis', { hitRate: 0.9 }], ['db', 'postgres']],
    [['u', 'app'], ['app', 'c'], ['c', 'db']],
  );
  assert.ok(Math.abs(simulate(g).edges.e2.rps - 100) < 1);
});

test('upgrade ideas: NestJS on one worker needs pods or vCPU+workers, not vCPU alone', () => {
  const g = api('nestjs');
  const max = findMax(g)!;
  const ideas = upgradeIdeas(g, {}, max);
  const pods = ideas.find((i) => i.id === 'app' && i.patch.replicas === 4);
  assert.ok(pods && pods.saturationRps > max.saturationRps * 1.8, JSON.stringify(ideas));
  assert.ok(ideas.some((i) => i.patch.vCPU === 2 && i.patch.workers === 2));
  assert.ok(!ideas.some((i) => Object.keys(i.patch).join() === 'vCPU'), 'vCPU alone does nothing for one event loop');
});

test('upgrade ideas look behind a dry pool at the busy database', () => {
  const g = graph([['u', 'users', { rps: 300 }], ['app', 'spring'], ['db', 'postgres', { queryMs: 0.2 }]], [['u', 'app'], ['app', 'db', 21]]);
  const max = findMax(g)!;
  assert.equal(simulate(g, { scale: max.saturationRps / max.base }).nodes.app.limit, 'db-pool'); // the pool runs dry...
  const ideas = upgradeIdeas(g, {}, max); // ...but the fix is the database behind it
  assert.equal(ideas[0]?.id, 'db', JSON.stringify(ideas));
});

test('a slow-by-design dependency does not make the max zero', () => {
  const g = graph([['u', 'users', { rps: 10 }], ['app', 'go'], ['llm', 'llm']], [['u', 'app'], ['app', 'llm']]);
  const max = findMax(g)!;
  assert.ok(max.saturationRps > 30 && max.saturationRps < 60, `${max.saturationRps}`); // 50 rps rate limit, 1% errors normal
  assert.equal(max.breaksAt?.limit, 'rate-limit');
});
