// Steady-state flow model of an architecture graph.
//
// Every request is a fluid: traffic flows forward along edges (who calls whom), and
// latency/success flow backward (a caller waits for its callees). The two depend on each
// other (a slow DB holds threads and pool connections upstream), so we iterate to a fixed point.
//
// Capacity of each node is the smallest of its limits: CPU, request slots (threads),
// DB pool, max_connections, memory, quota, rate limit. Queueing delay uses Sakasegawa's
// M/M/c approximation. It is a teaching model, not a benchmark: good for "which part breaks
// first and roughly when", not for exact numbers.

import { FIELDS, KIND, NEXT_UPSTREAM, PROXY_MS, RUNTIMES, fmt, fmtMs, type NodeData, type Role, type Value } from './catalog.ts';
import { attempts, blend, both, deadline, fanout, floor as lowest, instant, mean, okShare, queued, repeat, retry, shift, step, then, type Mix } from './mix.ts';
import { runtimeView, warmFactor, type Pause } from './runtime.ts';
export type { Pause };

export type SimNode = { id: string; data: NodeData; parentId?: string };
export type SimEdge = { id: string; source: string; target: string; data?: { calls?: number; weight?: number } };
export type Graph = { nodes: SimNode[]; edges: SimEdge[] };

export type Strategy = 'recreate' | 'rolling' | 'blue-green' | 'canary';
export type Deploy = { strategy: Strategy; t: number; badRate: number; rolledBack?: boolean; done?: boolean; stuck?: boolean; batch?: number; waiting?: boolean };
/** State that changes with the clock: autoscaled replicas, rollouts, queue backlog. */
export type Live = Record<string, { replicas?: number; pending?: number[]; lowFor?: number; sinceScale?: number; deploy?: Deploy; backlog?: number; backlogs?: Record<string, number>; cold?: number[]; poolThreads?: number; deadFor?: number; hidden?: { left: number; n: number; k: number }[]; back?: { n: number; k: number }[]; redelivering?: number; dlqRate?: number }>;

export type Limit = 'cpu' | 'blocked-loop' | 'concurrency' | 'threads' | 'threadpool' | 'db-pool' | 'max-connections' | 'instances' | 'quota' | 'rate-limit' | 'memory' | 'heap' | 'disk' | 'down' | 'none';
export type Mood = 'idle' | 'chill' | 'busy' | 'sweaty' | 'fire' | 'dead';

export type NodeStats = {
  in: number;        // arriving rps
  served: number;    // rps handled
  dropped: number;   // rps failed here (overload, timeouts, crash)
  limited: number;   // rps rejected by a rate limit (429)
  capacity: number;  // rps this node can take right now
  util: number;      // in / capacity
  latency: number;   // ms, this node plus everything it waits on
  own: number;       // ms spent in this node itself
  success: number;   // fraction of requests entering here that end well
  inflight: number;  // concurrent requests inside (Little's law: rps x seconds)
  limit: Limit;
  mood: Mood;
  notes: string[];
  cpu?: number;      // cores demanded
  cpuCap?: number;   // cores available
  cpuReq?: number;   // CPU requested (vCPU x pods): what HPA measures utilization against
  mem?: number;      // MB per replica
  memCap?: number;
  replicas?: number;
  pending?: number;
  unscheduled?: number;
  silent?: boolean; // down with its machine: calls get no answer at all, rather than a refusal
  lag?: number;      // msg/s the backlog grows by (negative = draining)
  lagBy?: Record<string, number>; // per subscription ('*' = shared work queue)
  dlq?: number;      // msg/s that use up their deliveries and go to the dead-letter queue
  failing?: number;  // share of deliveries that fail
  delivered?: number; // deliveries a second, redeliveries included
  hidden?: number;   // SQS: failed messages waiting out their visibility timeout
  backlog?: number;
  newShare?: number; // share of traffic on the new version during a deploy
  surge?: number;    // extra pods alive during a rollout
  tail?: TailParams; // what the request tracer needs to sample this node
  runtime?: RuntimeStats; // services: what the language runtime is doing
};
export type RuntimeStats = {
  gc: string;          // collector and its sizing
  gcCpu: number;       // share of the CPU this service uses that goes to GC
  gcOfLimit: number;   // the same GC work as a share of the pod's CPU limit
  pauses: Pause[];
  liveMB: number;      // per process
  heapMB: number;      // per process, live + room for garbage
  heapLimitMB: number; // per process, where the language gives up
  threads: number;     // threads that can run at once (vs the CPU limit)
  throttled: number;   // share of CFS periods that run out of quota
  coldPods: number;    // pods still warming up (JIT)
  warm: number;        // capacity share that is warm
  poolThreads?: number; // .NET thread pool size when blocking on async
};
/** Per-node inputs for sampling single requests (tracer.ts). Means agree with the fluid model. */
export type TailParams = {
  causes?: { p: number; why: string }[]; // what the failures are, roughly in proportion
  baseMs: number;   // fixed latency: network/base latency plus fixed waits
  // Elasticsearch: a search (share of requests) runs on k shards at once and waits for the slowest; indexing
  // runs on the primary, then on every replica at once. Each shard request queues on its own node.
  scatter?: { share: number; k: number; searchMs: number; indexMs: number; replicas: number };
  svcMs: number;    // mean service (CPU) time per request
  cv: number;       // service-time variability (lognormal coefficient of variation)
  c: number;        // servers per queue (cores per pod, vCPU per instance)
  rho: number;      // utilization of one queue
  waitMs: number;   // mean queueing delay
  pauses: Pause[];  // GC pauses etc. that stall requests in flight
  throttle?: { prob: number; maxMs: number }; // CFS quota throttling
  cold?: { share: number; factor: number };    // share of pods still warming up, and their speed
  pool?: { svcMs: number; c: number; rho: number; waitMs: number }; // Node/Bun thread pool (bcrypt, zlib) per process
  conn?: { c: number; rho: number; waitMs: number; db?: string; fail?: number }; // waiting for a database connection, per query to `db` (`fail`: never gets one in time)
  slot?: { c: number; rho: number; waitMs: number }; // waiting for a request thread, per pod
  quotaMs?: number; // CPU a thread gets per 100 ms CFS period, when the pod has less than one vCPU
  cpuShare?: number; // the part of svcMs that is CPU (the rest blocks without using quota)
  fail: number;     // chance this node itself fails a request (overload, 429, errors, bad deploy)
  timeoutMs?: number;
  resumes?: number; // times a request wakes up here (start + each call it makes)
  lanes?: Record<string, number>; // connections one process can use per pooled database (parallel queries run in waves)
};
export type GroupStats = { cpu: number; cpuCap: number; mem: number; memCap: number; contention: number; down: boolean };
export type Totals = { in: number; ok: number; errorRate: number; latency: number; inflight: number; bottleneck?: { id: string; name: string; limit: Limit; util: number } };
export type SimResult = { nodes: Record<string, NodeStats>; edges: Record<string, { rps: number; ok: number; hopMs: number; connect?: { p: number; ms: number; refuse: number }; retried?: number }>; groups: Record<string, GroupStats>; total: Totals };

const SATURATED_MS = 5000; // what "the queue is full" feels like for nodes without a timeout
const ITERATIONS = 60;
const CALL_CPU_MS = 0.05; // Go-equivalent CPU per outgoing call (driver, serialization)
const CFS_PERIOD_MS = 100;
const NODE_NOT_READY_SEC = 40; // node-monitor-grace-period
// opening a database connection: TCP, startup and auth take ~3 round trips, then Postgres forks a backend
// process for it (MySQL hands it a thread, far cheaper)
const CONNECT_RTT = 3;
const VISIBILITY_SEC = 30; // SQS default visibility timeout
// database/sql with 2 idle slots: once a pod has more than 2 queries in flight now and then, its idle count
// wanders between 0 and 2 as queries take and return connections (a walk with two walls), so about 1 query
// in 3 finds none idle and opens one, while returns that find 2 idle close theirs
const goChurn = (inflight: number) => (1 - Math.exp(-inflight) * (1 + inflight + (inflight * inflight) / 2)) / 3;
const CONNECT_CPU_MS: Record<string, number> = { postgres: 1.5, mysql: 0.2 };
const SHARD_MS = 0.5; // a search's fixed cost on each shard (parse, per-segment setup, merging its top hits)
const INDEX_MS = 1; // indexing one document on one copy (analysis, translog fsync)
const NO_ANSWER_MS = 127000; // a connect to a dead host: Linux retries the SYN 6 times (tcp_syn_retries) before giving up
const DRAIN_SEC = 1; // consumers with spare capacity work a backlog down over about this long

const n = (d: NodeData, k: string, dflt = 0) => {
  const v = Number(d[k]);
  return Number.isFinite(v) ? v : dflt;
};

/** Mean queueing delay in ms for c servers each taking sMs, at arrival lam vs capacity mu. */
export function queueWait(lam: number, mu: number, c: number, sMs: number, cap = SATURATED_MS): number {
  if (lam <= 0 || !Number.isFinite(mu)) return 0;
  const rho = lam / mu;
  if (rho >= 1) return cap;
  c = Math.max(1, c);
  return Math.min(cap, (sMs * rho ** (Math.sqrt(2 * (c + 1)) - 1)) / (c * (1 - rho)));
}

/** k8s defaults: maxSurge 25% rounded up, maxUnavailable 25% rounded down; each round replaces surge + unavailable pods. */
/** The k8s scheduler: a pod lands on a node only where its CPU and memory requests fit (request = limit
 *  when only a limit is set). A pod that doesn't fit stays Pending: it serves nothing and holds nothing.
 *  For each service on a k8s node: how many replicas run, and how many rollout pods on top (they come
 *  later, so every service's replicas are placed first). */
export function placement(g: Graph, live: Live): Map<string, { reps: number; extra: number; pending: number; node: string }> {
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const nodeOf = (id: string) => {
    for (let p = byId.get(id)?.parentId, i = 0; p && i < 50; p = byId.get(p)?.parentId, i++) if (byId.get(p)?.data.kind === 'k8s-node') return p;
  };
  const free = new Map<string, { cpu: number; mem: number }>();
  const svcs: { id: string; node: string; cpu: number; mem: number; reps: number; base: number; extra: number }[] = [];
  for (const y of g.nodes) {
    const node = nodeOf(y.id);
    if (!node) continue;
    const room = free.get(node) ?? { cpu: n(byId.get(node)!.data, 'vCPU', 1), mem: n(byId.get(node)!.data, 'ramGB', 1) * 1024 };
    free.set(node, room);
    const role = KIND[y.data.kind]?.role;
    if (role === 'service') {
      const rt = RUNTIMES[y.data.runtime as string] ?? RUNTIMES.go;
      const reps = live[y.id]?.replicas ?? n(y.data, 'replicas', 1);
      const base = Math.min(reps, n(y.data, 'replicas', 1));
      svcs.push({ id: y.id, node, cpu: n(y.data, 'vCPU', 1), mem: n(y.data, 'ramGB', 1) * 1024, reps, base, extra: deployPhase(live[y.id]?.deploy, reps, rt.startupSec).extraPods });
    } else if (role === 'database') {
      const k = (1 + n(y.data, 'readReplicas')) * n(y.data, 'shards', 1);
      room.cpu -= n(y.data, 'vCPU', 1) * k;
      room.mem -= n(y.data, 'ramGB', 1) * 1024 * k;
    } else if (role !== 'group') room.mem -= 256;
  }
  const out = new Map<string, { reps: number; extra: number; pending: number; node: string }>();
  const place = (x: (typeof svcs)[number], want: number) => {
    const room = free.get(x.node)!;
    const k = Math.max(0, Math.min(want, Math.floor(room.cpu / Math.max(1e-9, x.cpu) + 1e-9), Math.floor(room.mem / Math.max(1e-9, x.mem) + 1e-9)));
    room.cpu -= k * x.cpu;
    room.mem -= k * x.mem;
    return k;
  };
  // pods already bound keep their place: the scheduler never evicts a running pod of the same priority to
  // fit a new one, so the pods each spec asks for go first, then what the autoscaler added, then rollout surge
  for (const x of svcs) out.set(x.id, { reps: place(x, x.base), extra: 0, pending: 0, node: x.node });
  for (const x of svcs) out.get(x.id)!.reps += place(x, x.reps - x.base);
  for (const x of svcs) {
    const o = out.get(x.id)!;
    o.extra = place(x, x.extra);
    o.pending = x.reps - o.reps + x.extra - o.extra;
  }
  return out;
}

// maxSurge and maxUnavailable 25%: each round replaces the pods it may take down plus the surge pods that
// found room on a node (`batch`, once the rollout started; a surge pod left Pending replaces nothing)
function rollingPlan(replicas: number, fit?: number) {
  const unavail = Math.floor(replicas * 0.25);
  const surge = Math.max(1, Math.ceil(replicas * 0.25));
  const batch = Math.max(1, fit ?? surge + unavail);
  return { unavail, surge, batch, rounds: Math.ceil(replicas / batch) };
}

/** Where a rollout is at time t: how much capacity is up and how much traffic the new version takes. */
/** Rollout phases per service: the part of the live state that "how much can it take" depends on. */
export function rolloutKey(g: Graph, live: Live): string {
  return g.nodes
    .filter((x) => live[x.id]?.deploy)
    .map((x) => {
      const lv = live[x.id];
      const rt = RUNTIMES[x.data.runtime as string] ?? RUNTIMES.go;
      return `${x.id}:${deployPhase(lv.deploy, lv.replicas ?? n(x.data, 'replicas', 1), rt.startupSec).label}`;
    })
    .join('|');
}

export function deployPhase(dep: Deploy | undefined, replicas: number, startupSec: number) {
  if (!dep) return { avail: 1, newShare: 0, extraPods: 0, label: '' };
  if (dep.rolledBack) return { avail: 1, newShare: 0, extraPods: 0, label: 'rolled back' };
  if (dep.stuck && dep.t < startupSec) return { avail: 1, newShare: 0, extraPods: 0, label: `${dep.strategy}: new pods Pending, no room on the node` };
  const t = dep.t;
  const s = startupSec;
  switch (dep.strategy) {
    case 'recreate': // stop everything, start the new version: simple, has downtime
      return t < s ? { avail: 0, newShare: 0, extraPods: 0, label: 'recreate: all pods down' } : { avail: 1, newShare: 1, extraPods: 0, label: 'recreate: done' };
    case 'rolling': {
      const plan = rollingPlan(replicas, dep.batch);
      if (t >= plan.rounds * s) return { avail: 1, newShare: 1, extraPods: 0, label: dep.waiting ? 'rolling: every pod that fits is updated; the rest stay Pending, so the rollout never completes' : 'rolling: done' };
      const ready = Math.min(replicas, Math.floor(t / s) * plan.batch); // traffic only reaches pods that passed readiness
      return { avail: (replicas - plan.unavail) / replicas, newShare: ready / replicas, extraPods: plan.surge, label: `rolling: ${ready}/${replicas} pods updated` };
    }
    case 'blue-green': // run a full second copy, then flip all traffic at once
      return t < s ? { avail: 1, newShare: 0, extraPods: replicas, label: 'blue-green: green warming up (2x pods)' } : { avail: 1, newShare: 1, extraPods: 0, label: 'blue-green: switched to green' };
    case 'canary': {
      // the canary is scaled to its traffic weight before the weight moves (Argo Rollouts does this), so it
      // is never one pod taking half the traffic; the stable set stays at full size until promotion
      const pods = (w: number) => Math.max(1, Math.ceil(w * replicas));
      if (t < s) return { avail: 1, newShare: 0, extraPods: pods(0.1), label: 'canary: starting canary pods' };
      const share = t < s + 30 ? 0.1 : t < s + 60 ? 0.5 : 1;
      return { avail: 1, newShare: share, extraPods: share < 1 ? pods(share) : 0, label: share < 1 ? `canary: ${share * 100}% of traffic on ${pods(share)} new pod(s)` : 'canary: promoted' };
    }
  }
}

/** New-version pods that became ready between t0 and t1 (they start cold). */
function podsReady(strategy: Strategy, t0: number, t1: number, replicas: number, s: number, fit?: number): number {
  const crossed = (at: number) => t0 < at && t1 >= at;
  if (strategy === 'recreate' || strategy === 'blue-green') return crossed(s) ? replicas : 0;
  if (strategy === 'canary') {
    const pods = (w: number) => Math.max(1, Math.ceil(w * replicas)); // as in deployPhase
    return (crossed(s) ? pods(0.1) : 0) + (crossed(s + 30) ? pods(0.5) - pods(0.1) : 0) + (crossed(s + 60) ? Math.max(0, replicas - pods(0.5)) : 0);
  }
  const { batch, rounds } = rollingPlan(replicas, fit);
  let k = 0;
  for (let i = 1; i <= rounds; i++) if (crossed(i * s)) k += Math.min(batch, replicas - (i - 1) * batch);
  return k;
}

export function deployDuration(strategy: Strategy, replicas: number, startupSec: number, fit?: number): number {
  if (strategy === 'rolling') return rollingPlan(replicas, fit).rounds * startupSec;
  if (strategy === 'canary') return startupSec + 60;
  return startupSec + 2;
}

/** Cache-aside: the app looks in the cache and, on a miss, fetches from the source itself, with its own
 *  connection pool and timeout. So when only services call a cache, the cache's onward wires become calls
 *  those services make (lookups x miss rate), right after their lookup. Wires keep their ids via `via`. */
export function cacheAside(g: Graph): Graph {
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const role = (id: string) => KIND[byId.get(id)?.data.kind ?? '']?.role;
  const extra = new Map<string, SimEdge[]>(); // after this lookup wire: the fetches on a miss
  const gone = new Set<string>();
  let room = 2000; // wires added in all (a shared design has at most 2000): past that, a cache keeps its own wires
  for (const c of g.nodes) {
    if (role(c.id) !== 'cache') continue;
    const ins = g.edges.filter((e) => e.target === c.id);
    const outs = g.edges.filter((e) => e.source === c.id && byId.has(e.target) && role(e.target) !== 'group');
    if (!ins.length || !outs.length || ins.some((e) => role(e.source) !== 'service') || ins.length * outs.length > room) continue;
    room -= ins.length * outs.length;
    const miss = 1 - n(c.data, 'hitRate');
    const wsum = outs.reduce((a, e) => a + Math.max(0, e.data?.weight ?? 1), 0) || 1;
    for (const o of outs) gone.add(o.id);
    for (const i of ins)
      extra.set(
        i.id,
        outs.map((o) => ({ id: `${i.id}>${o.id}`, source: i.source, target: o.target, via: o.id, aside: { of: i.id, miss, share: Math.max(0, o.data?.weight ?? 1) / wsum }, data: { calls: Math.max(0, i.data?.calls ?? 1) * miss * (Math.max(0, o.data?.weight ?? 1) / wsum) * Math.max(0, o.data?.calls ?? 1) } })),
      );
  }
  if (!gone.size) return g;
  return { nodes: g.nodes, edges: g.edges.flatMap((e) => (gone.has(e.id) ? [] : [e, ...(extra.get(e.id) ?? [])])) };
}

/** Connections a pool may open. 0 is "no cap" for drivers that allow it (Go's database/sql); HikariCP has no
 *  such setting, so 0 there means its default maximumPoolSize of 10. */
const poolSize = (d: NodeData) => (n(d, 'dbPool', 10) > 0 ? n(d, 'dbPool', 10) : ['spring', 'spring-vt'].includes(String(d.runtime)) ? 10 : Infinity);

/** Requests one worker process runs at once: a php-fpm child, a gunicorn sync worker or an Octane worker takes one. */
const threadsOf = (d: NodeData) => (RUNTIMES[d.runtime as string]?.model === 'sync' ? 1 : Math.max(1, n(d, 'threads', RUNTIMES[d.runtime as string]?.threads || 1)));

/** `dt`: the seconds the next advance() will move the clock by, so a backlog is worked down over no less than that. */
export function simulate(g0: Graph, opts: { scale?: number; live?: Live; dt?: number } = {}): SimResult {
  const g = cacheAside(g0);
  const scale = opts.scale ?? 1;
  // (a tick of 10 s that drained a backlog in 1 s would deliver it ten times over)
  const drainSec = Math.max(DRAIN_SEC, opts.dt ?? 0);
  const live = opts.live ?? {};
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const role = (id: string): Role => KIND[byId.get(id)?.data.kind ?? '']?.role ?? 'external';
  const out = new Map<string, SimEdge[]>();
  for (const x of g.nodes) out.set(x.id, []);
  const edges = g.edges.filter((e) => byId.has(e.source) && byId.has(e.target) && role(e.source) !== 'group' && role(e.target) !== 'group');
  const byEdge = new Map(edges.map((e) => [e.id, e]));
  for (const e of edges) out.get(e.source)!.push(e);
  const calls = (e: SimEdge) => Math.max(0, e.data?.calls ?? 1);
  const weight = (e: SimEdge) => Math.max(0, e.data?.weight ?? 1);

  // ancestors: a dead group (host, zone) takes its children with it; the nearest host shares CPU
  const ancestors = (id: string) => {
    const list: string[] = [];
    for (let p = byId.get(id)?.parentId; p && byId.has(p) && !list.includes(p); p = byId.get(p)!.parentId) list.push(p);
    return list;
  };
  const isHost = (id: string) => role(id) === 'group' && byId.get(id)!.data.vCPU !== undefined;
  const hostOom = new Map<string, { used: number; ram: number; host: string; pods: number; all: boolean }>();
  // memory a part really uses on its machine (a database: its hot data and overhead, not the RAM it was given)
  const memOnHost = (id: string) => {
    const st = S[id];
    const d = byId.get(id)!.data;
    // (every pod that keeps trying to run, the crash-looping ones included)
    if (st.mem !== undefined) return st.mem * ((scheduled.get(id)?.reps ?? live[id]?.replicas ?? n(d, 'replicas', 1)) + (st.surge ?? 0));
    if (role(id) === 'database') return Math.min(n(d, 'ramGB', 1), n(d, 'workingSetGB', 1) + 0.25) * 1024 * (1 + n(d, 'readReplicas')) * n(d, 'shards', 1);
    return 256;
  };
  const down = new Set(g.nodes.filter((x) => x.data.down || ancestors(x.id).some((a) => byId.get(a)!.data.down)).map((x) => x.id));
  // a crashed process on a live machine answers a connection with RST at once; a dead machine or zone answers
  // nothing, and the caller's SYNs go unanswered until its own timeout (Linux gives up after ~127 s)
  // (Kubernetes notices a dead node: after ~40 s it is NotReady, its pods leave the Service endpoints, and
  // kube-proxy refuses connections to them at once)
  const notReady = (id: string) => ancestors(id).some((a) => byId.get(a)!.data.kind === 'k8s-node' && (live[a]?.deadFor ?? 0) >= NODE_NOT_READY_SEC);
  const silent = new Set(g.nodes.filter((x) => down.has(x.id) && (role(x.id) === 'group' || ancestors(x.id).some((a) => byId.get(a)!.data.down)) && !notReady(x.id)).map((x) => x.id));
  const hostOf = new Map<string, string>();
  for (const x of g.nodes) {
    const h = ancestors(x.id).find(isHost);
    if (h) hostOf.set(x.id, h);
  }
  // placement: base latencies assume both ends sit in one AZ; leaving it costs extra round-trip time
  const placeIn = (id: string, scope: string) => ancestors(id).find((a) => byId.get(a)!.data.kind === 'zone' && (byId.get(a)!.data.scope ?? 'az') === scope);
  const CROSS_AZ_MS = 0.8; // ~1 ms AZ-to-AZ RTT minus the ~0.2 ms already in base latency
  const hop = new Map<string, number>();
  for (const e of edges) {
    const [ra, rb] = [placeIn(e.source, 'region'), placeIn(e.target, 'region')];
    const [za, zb] = [placeIn(e.source, 'az'), placeIn(e.target, 'az')];
    const ms = ra && rb && ra !== rb ? Math.max(n(byId.get(ra)!.data, 'rttMs', 70), n(byId.get(rb)!.data, 'rttMs', 70)) : za && zb && za !== zb ? CROSS_AZ_MS : 0;
    hop.set(e.id, ms);
  }
  const lat = (e: SimEdge) => S[e.target].latency + hop.get(e.id)!;
  // every node's latency as a mixture (see mix.ts), from the last backward pass
  const mixOf = new Map<string, Mix>();
  const ownBase = new Map<string, number>(); // fixed part of a node's own time (network, think time)
  const depMeanOf = new Map<string, number>(); // what a service's calls took on average, last pass
  // Which backends a proxy still sends to. Most drop one at its first failed health check and answer 503 when
  // none is left. An ALB with every target unhealthy fails open and sends to all of them, Envoy does the same
  // below its 50% panic threshold, nginx never marks a sole upstream down, and ingress-nginx sends to every pod
  // still in the Service's endpoints, which keep a dead node's pods until the node is NotReady.
  const routable = (kind: string, kids: SimEdge[], healthy: SimEdge[]) => {
    if (kind === 'ingress') return kids.filter((e) => healthy.includes(e) || silent.has(e.target));
    if (kind === 'envoy' ? healthy.length < kids.length / 2 : !healthy.length && (kind === 'alb' || (kind === 'nginx' && kids.length === 1))) return kids;
    return healthy;
  };
  const edgeMix = (e: SimEdge) => {
    const m = shift(mixOf.get(e.target) ?? instant, hop.get(e.id)!);
    const w = wires.get(e.id);
    if (!w) return m;
    const opened = w.p > 0 ? blend([{ m: shift(m, w.ms), w: w.p }, { m, w: 1 - w.p }]) : m;
    return w.refuse > 0 ? blend([{ m: step(w.ms, 0, 0), w: w.refuse }, { m: opened, w: 1 - w.refuse }]) : opened;
  };
  // weighted branches to blend; wires to the same place with the same hop are one branch
  const branches = (list: { e: SimEdge; w: number }[]) => {
    const m = new Map<string, { e: SimEdge; w: number }>();
    for (const x of list) {
      if (!(x.w > 0)) continue;
      const key = `${x.e.target}|${hop.get(x.e.id)}`;
      const y = m.get(key);
      if (y) y.w += x.w;
      else m.set(key, { ...x });
    }
    return [...m.values()].map((x) => ({ m: edgeMix(x.e), w: x.w, e: x.e }));
  };
  // max_connections is per server, and replicas only take reads: the primary holds every write plus its
  // share of the reads, so the mix gets at most primary / (that share), however many replicas there are
  // connections one worker process opens: a process that runs one request at a time (php-fpm, gunicorn sync)
  // or a few threads (Puma) never fills a bigger pool, and 0 means no cap (Go's database/sql default): a
  // connection per query in flight, until the database's own max_connections refuses more
  const poolOf = (d: NodeData) => {
    const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
    const size = poolSize(d);
    return (rt.model === 'threads' || rt.model === 'sync') && !d.parallel ? Math.min(size, threadsOf(d)) : size;
  };
  const connBudget = (d: NodeData) => {
    // Postgres keeps superuser_reserved_connections (3) out of max_connections on every server, replicas too
    const per = Math.max(1, n(d, 'maxConnections', 100) - (d.kind === 'postgres' ? 3 : 0));
    const [M, R, rr] = [per * n(d, 'shards', 1), n(d, 'readReplicas'), n(d, 'readRatio', 0.8)];
    return M / Math.max(1e-9, 1 - rr + rr / (1 + R));
  };
  // a database can't hold more queries than it has connections: once max_connections are all busy the queue
  // inside is that long (the time to work through them), and further connections are refused instead
  const dbWaitCap = (id: string) => {
    const d = byId.get(id)!.data;
    if (role(id) !== 'database' || d.managed || !(S[id].capacity > 0) || !Number.isFinite(S[id].capacity)) return SATURATED_MS;
    // (a connection is held for the round trip and the query too, so those come out of the time to wait)
    return Math.max(0, Math.min(SATURATED_MS, (connBudget(d) * 1000) / S[id].capacity - n(d, 'latencyMs', 1) - (queueOf.get(id)?.sMs ?? n(d, 'queryMs', 0.2))));
  };
  const isPooledDb = (id: string) => role(id) === 'database' && !byId.get(id)!.data.managed;
  // connections one process of a service can use on each pooled database: its pool, cut down to its share
  // when all pools together want more than max_connections
  const lanesOf = (id: string): Record<string, number> => {
    const out: Record<string, number> = {};
    for (const db of dbCallsOf.get(id)?.keys() ?? []) out[db] = Math.max(1, Math.floor(poolOf(byId.get(id)!.data) * (eagerPool(id) ? poolShare.get(db) ?? 1 : 1)));
    return out;
  };
  // load a crashed service would get if its callers had not given up on it (keeps crash state from flapping)
  const offered = new Map<string, number>();

  // topological order (Kahn); nodes in cycles go last and their back edges carry no traffic
  const indeg = new Map(g.nodes.map((x) => [x.id, 0]));
  for (const e of edges) indeg.set(e.target, indeg.get(e.target)! + 1);
  const order: string[] = [];
  const ready = g.nodes.filter((x) => indeg.get(x.id) === 0).map((x) => x.id);
  while (ready.length) {
    const id = ready.shift()!;
    order.push(id);
    for (const e of out.get(id)!) {
      indeg.set(e.target, indeg.get(e.target)! - 1);
      if (indeg.get(e.target) === 0) ready.push(e.target);
    }
  }
  // What Kahn could not place sits in a cycle or behind one. Only the wire that closes a loop goes back:
  // group the rest into strongly connected components (Tarjan), place those in dependency order, and inside
  // each loop go breadth-first from where traffic comes in.
  const placed = new Set(order);
  const rest = g.nodes.filter((x) => !placed.has(x.id)).map((x) => x.id);
  const inCycle: string[] = [];
  const looped = new Set<string>(); // nodes really on a loop (not just behind one)
  if (rest.length) {
    const inRest = new Set(rest);
    const idx = new Map<string, number>();
    const low = new Map<string, number>();
    const comp = new Map<string, number>();
    const stack: string[] = [];
    let counter = 0;
    let comps = 0;
    for (const root of rest) {
      if (idx.has(root)) continue;
      const work: { id: string; i: number }[] = [{ id: root, i: 0 }];
      idx.set(root, counter);
      low.set(root, counter++);
      stack.push(root);
      while (work.length) {
        const top = work[work.length - 1];
        const kids = out.get(top.id)!.filter((e) => inRest.has(e.target));
        if (top.i < kids.length) {
          const t = kids[top.i++].target;
          if (!idx.has(t)) {
            idx.set(t, counter);
            low.set(t, counter++);
            stack.push(t);
            work.push({ id: t, i: 0 });
          } else if (!comp.has(t)) low.set(top.id, Math.min(low.get(top.id)!, idx.get(t)!));
          continue;
        }
        work.pop();
        if (work.length) low.set(work[work.length - 1].id, Math.min(low.get(work[work.length - 1].id)!, low.get(top.id)!));
        if (low.get(top.id) === idx.get(top.id)) {
          for (let v = stack.pop()!; ; v = stack.pop()!) {
            comp.set(v, comps);
            if (v === top.id) break;
          }
          comps++;
        }
      }
    }
    // components in dependency order (Kahn over the condensed graph), then each one from its entry points
    const cin = new Array(comps).fill(0);
    for (const e of edges) if (inRest.has(e.source) && inRest.has(e.target) && comp.get(e.source) !== comp.get(e.target)) cin[comp.get(e.target)!]++;
    const members = Array.from({ length: comps }, () => [] as string[]);
    for (const id of rest) members[comp.get(id)!].push(id);
    for (const m of members) if (m.length > 1 || out.get(m[0])!.some((e) => e.target === m[0])) for (const id of m) looped.add(id);
    const readyC = members.map((_, c) => c).filter((c) => cin[c] === 0);
    const seen = new Set(placed);
    while (readyC.length) {
      const c = readyC.shift()!;
      const mine = new Set(members[c]);
      const entry = members[c].filter((id) => edges.some((e) => e.target === id && seen.has(e.source)));
      const queue = entry.length ? entry : [members[c][0]];
      const local: string[] = [];
      for (const id of queue) if (!local.includes(id)) local.push(id);
      for (let i = 0; i < local.length; i++) for (const e of out.get(local[i])!) if (mine.has(e.target) && !local.includes(e.target)) local.push(e.target);
      for (const id of members[c]) if (!local.includes(id)) local.push(id);
      for (const id of local) seen.add(id);
      inCycle.push(...local);
      for (const e of edges) {
        if (!mine.has(e.source) || !inRest.has(e.target) || mine.has(e.target)) continue;
        if (--cin[comp.get(e.target)!] === 0) readyC.push(comp.get(e.target)!);
      }
    }
    for (const id of rest) if (!seen.has(id)) inCycle.push(id); // (cannot happen; keeps every node placed)
  }
  order.push(...inCycle);
  const pos = new Map(order.map((id, i) => [id, i]));
  const fwd = new Map(order.map((id) => [id, out.get(id)!.filter((e) => pos.get(e.target)! > pos.get(id)!)]));
  const forwardEdges = (id: string) => fwd.get(id)!;
  const pulledOnly = (id: string) => {
    const ins = edges.filter((e) => e.target === id);
    return ins.length > 0 && ins.every((e) => role(e.source) === 'queue');
  };

  // connection budget: if pools together want more than max_connections, each gets a share
  // (only pods that are running hold connections: a down service or a recreate in progress holds none)
  const svcProcs = (id: string) => {
    const d = byId.get(id)!.data;
    const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
    const { reps, ph } = podsOf(id);
    return (rt.allCores ? 1 : Math.max(1, n(d, 'workers', 1))) * (reps * ph.avail + ph.extraPods);
  };
  const svcPoolSlots = (id: string) => {
    if (down.has(id)) return 0;
    const d = byId.get(id)!.data;
    const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
    const { reps, ph } = podsOf(id);
    // (HikariCP opens minimumIdle = maximumPoolSize at start, however few threads will ever use them)
    const size = eagerPool(id) ? poolSize(d) : poolOf(d);
    return size * (rt.allCores ? 1 : Math.max(1, n(d, 'workers', 1))) * (reps * ph.avail + ph.extraPods);
  };
  // pods that run: Pending ones (no room on their k8s node) serve nothing and hold no connections
  const scheduled = placement(g, live);
  const podsOf = (id: string) => {
    const d = byId.get(id)!.data;
    const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
    const want = live[id]?.replicas ?? n(d, 'replicas', 1);
    const ph0 = deployPhase(live[id]?.deploy, want, rt.startupSec);
    const p = scheduled.get(id);
    const killed = hostOom.get(id)?.pods ?? 0; // OOM-killed pods, restarting over and over
    // a rolling update keeps replicas − maxUnavailable pods available, counting pods that are already not
    // (Pending, crashed): it takes down only what is left of its allowance, and none once that is gone
    const reps = Math.max(0, (p ? p.reps : want) - killed);
    const extraPods = p ? p.extra : ph0.extraPods;
    const avail = reps > 0 ? Math.min(1, (want * ph0.avail) / reps) : ph0.avail;
    // traffic goes to ready pods (surge pods still starting take room, not traffic). The old ReplicaSet scales
    // down its Pending pods first, so the old pods left are running ones: they are ready, and the updated
    // pods hold what is left of the pods that are up
    const up = reps * avail;
    const newShare = live[id]?.deploy?.strategy === 'rolling' && up > 0 ? Math.max(0, up - Math.min(up, want * (1 - ph0.newShare))) / up : ph0.newShare;
    const ph = { ...ph0, avail, newShare, extraPods };
    return { reps, ph, pending: p ? p.pending : 0, want };
  };
  // HikariCP fills its pool at startup (minimumIdle = maximumPoolSize) and holds it; the other pools open a
  // connection when a query needs one and close idle ones, so they hold about what is in flight (rate × time
  // a query holds it). Fixed pools that don't fit get a share; lazy ones that find no room are refused.
  const eagerPool = (id: string) => ['spring', 'spring-vt'].includes(String(byId.get(id)!.data.runtime));
  const poolShare = new Map<string, number>(); // fixed-size pools: the part of their size they get
  const poolWant = new Map<string, number>();
  const lazyRoom = new Map<string, { room: number; want: number; budget: number; idleFixed: number }>();
  const lazyMine = new Map<string, number>(); // service>db -> connections in flight
  const poolCallers = new Map<string, string[]>();
  // new connections: Django (CONN_MAX_AGE = 0) and php-fpm connect on every request; Go's database/sql keeps
  // only 2 idle connections per pool and closes the rest as they come back, so busy pods keep reconnecting
  // Per service-to-database wire: the share of its queries that open a connection first, how long that takes,
  // and the share refused because the database has none left for lazy pools ("too many clients"). Both land
  // on the queries that really go out, not spread over every request.
  const wires = new Map<string, { p: number; ms: number; refuse: number }>();
  const connects = new Map<string, { share: number; perReq: number; ms: number; inflight: number; db: string }[]>(); // per service
  const connectRate = new Map<string, number>(); // per database: new connections a second
  for (const x of g.nodes) {
    if (role(x.id) !== 'database' || x.data.managed) continue;
    poolCallers.set(x.id, [...new Set(edges.filter((e) => e.target === x.id && role(e.source) === 'service' && calls(e) > 0).map((e) => e.source))]);
  }
  const sharePools = (it: number) => {
    connects.clear();
    connectRate.clear();
    wires.clear();
    for (const [db, callers] of poolCallers) {
      const mine: { id: string; p: number; ms: number }[] = [];
      const x = byId.get(db)!;
      let fixed = 0;
      let fixedBusy = 0;
      let lazy = 0;
      for (const id of callers) {
        const link = dbCallsOf.get(id)?.get(db);
        // (time a query holds its connection: the round trip and the database's own work; queueing in front of
        // a busy database is already in the pool solve, and counting it here makes pools and queue chase)
        const answer = n(x.data, 'latencyMs', 1) + (queueOf.get(db)?.sMs ?? n(x.data, 'queryMs', 0.2));
        // (from the queries it tries to send, retries included, so a pool that gets refused still shows what
        // it wanted, and a refused query that is retried asks again)
        const tries = link ? link.edges.reduce((a, eid) => a + (attemptsOf.get(eid) ?? calls(byEdge.get(eid)!)), 0) : 0;
        // (only queries a request gets to before its deadline: ones it never reaches hold nothing)
        const busy = link ? (S[id].served * tries * (answer + hop.get(link.edges[0])!)) / 1000 : 0;
        const cd = byId.get(id)!.data;
        if (link) {
          const ms = CONNECT_RTT * (n(x.data, 'latencyMs', 1) + hop.get(link.edges[0])!);
          const sentQ = link.edges.reduce((a, eid) => a + (prevFlow[eid] ?? 0), 0); // queries that really went out
          const size = poolSize(cd);
          const inflight = Math.min(size, (sentQ * (answer + hop.get(link.edges[0])!)) / 1000 / Math.max(1e-9, svcProcs(id)));
          let p = 0;
          if (it >= 3 && CONNECT_CPU_MS[String(x.data.kind)] !== undefined && !cd.reuseConns) {
            if (cd.runtime === 'django' || cd.runtime === 'laravel') p = 1 / Math.max(1, link.calls); // before the first query of a request
            else if (cd.runtime === 'go' && size > 2) p = goChurn(inflight); // (a pool of 2 or less fits in the idle slots)
          }
          if (p < 0.01) p = 0;
          mine.push({ id, p, ms });
          if (p > 0) {
            connects.set(id, [...(connects.get(id) ?? []), { share: p, perReq: (sentQ * p) / Math.max(1e-9, S[id].in), ms, inflight, db }]);
            connectRate.set(db, (connectRate.get(db) ?? 0) + sentQ * p);
          }
        }
        if (eagerPool(id)) {
          fixed += svcPoolSlots(id);
          fixedBusy += busy;
        } else {
          // (a request that sends its queries in parallel needs that many connections at the same moment)
          const burst = byId.get(id)!.data.parallel && (link?.calls ?? 1) > 1 && busy > 0 ? link!.calls : 0;
          // (the first passes still carry start-up numbers, so wait for them to settle, then move half a step)
          const now = it < 3 ? 0 : Math.min(svcPoolSlots(id), Math.max(busy, burst));
          const was = lazyMine.get(`${id}>${x.id}`);
          const mine = it <= 3 || was === undefined ? now : 0.5 * (was + now);
          lazyMine.set(`${id}>${x.id}`, mine);
          lazy += mine;
        }
      }
      const max = connBudget(x.data);
      poolWant.set(x.id, fixed + lazy);
      poolShare.set(x.id, fixed > max ? max / fixed : 1);
      lazyRoom.set(x.id, { room: Math.max(0, max - fixed), want: lazy, budget: max, idleFixed: Math.max(0, Math.min(fixed, max) - fixedBusy) });
      // a lazy pool opens a connection when it has none idle; past the room the database refuses it at once
      const refuse = lazy > Math.max(0, max - fixed) ? 1 - Math.max(0, max - fixed) / lazy : 0;
      for (const w of mine) {
        const r = eagerPool(w.id) ? 0 : refuse;
        if (w.p > 0 || r > 0) for (const eid of dbCallsOf.get(w.id)!.get(db)!.edges) wires.set(eid, { p: w.p, ms: w.ms, refuse: r });
      }
    }
  };

  // calls from each service to each pooled database, summed over parallel edges
  // (`anyQuery`: the share of requests that make at least one. A fetch on a cache miss is made by requests
  // that miss at least once in their lookups, which is fewer than the misses on average suggest)
  const dbCallsOf = new Map<string, Map<string, { calls: number; hop: number; edges: string[]; anyQuery: number }>>();
  for (const e of edges) {
    if (role(e.source) !== 'service' || !isPooledDb(e.target) || calls(e) <= 0) continue;
    const m = dbCallsOf.get(e.source) ?? new Map();
    const x = m.get(e.target) ?? { calls: 0, hop: hop.get(e.id)!, edges: [], anyQuery: 0 };
    const as = (e as SimEdge & { aside?: { of: string; miss: number; share: number } }).aside;
    const p = as ? 1 - (1 - Math.min(1, as.miss * as.share)) ** calls(byEdge.get(as.of) ?? e) : Math.min(1, calls(e));
    x.anyQuery = 1 - (1 - x.anyQuery) * (1 - p);
    x.calls += calls(e);
    x.edges.push(e.id);
    m.set(e.target, x);
    dbCallsOf.set(e.source, m);
  }
  // each node's outgoing calls grouped by target: two edges to one place are just more calls
  const callsTo = new Map<string, { e: SimEdge; k: number; ids: string[] }[]>();
  const attemptsOf = new Map<string, number>(); // calls actually made on an edge per served request, last pass
  const attemptsSwing = new Map<string, { step: number; last: number }>();
  // every service using a pooled database: its connections, calls and how much it would like to send
  // what a service would push at a given database wait: its own limits, and request slots held longer as
  // the wait grows (hold = slot time at the wait `w0` it was measured at)
  type PoolUser = { conns: number; calls: number; lanes: number; reach: number; hop: number; want: number; slots: number; hold: number; w0: number; tLeft: number; edges: string[] };
  // At database wait w (rest = its answer time without queueing): a request makes its queries until its
  // deadline, holding a connection for each one, and holds its slot that much longer than at wait w0.
  // (queries go out one at a time, or `lanes` at a time when parallel; the one running at the deadline counts,
  // and only requests that get as far as the queries make any: `reach`)
  const perReq = (u: PoolUser, rest: number, w: number) => u.reach * Math.min(u.calls, u.lanes * (0.5 + u.tLeft / Math.max(0.1, rest + u.hop + w)));
  const holdDb = (u: PoolUser, rest: number, w: number) => perReq(u, rest, w) * Math.max(0.1, rest + u.hop + w);
  const capOf = (u: PoolUser, rest: number, w: number) => (u.conns * 1000) / Math.max(1e-9, holdDb(u, rest, w));
  const pushes = (u: PoolUser, rest: number, w: number) => Math.min(u.want, (u.slots * 1000) / Math.max(0.1, u.hold + holdDb(u, rest, w) - holdDb(u, rest, u.w0)));
  const dbWait = new Map<string, { it: number; w: number }>(); // the database wait solved this pass
  const dbCapOf = new Map<string, Map<string, number>>(); // service -> database -> what its pool allows, last pass
  const dbSends = new Map<string, number>(); // queries per served request on a pooled-database wire, at the solved wait
  const dbPrefix = new Map<string, { reach: number; spent: number }>(); // service>db: share of served requests that get to the queries, and when
  const dbUsers = new Map<string, Map<string, PoolUser>>();
  const queueOf = new Map<string, { mu: number; queues: number; servers: number; sMs: number; wait: number }>();
  let prevFlow: Record<string, number> = {};

  const S: Record<string, NodeStats> = {};
  const blank = (): NodeStats => ({ in: 0, served: 0, dropped: 0, limited: 0, capacity: Infinity, util: 0, latency: 0, own: 0, success: 1, inflight: 0, limit: 'none', mood: 'idle', notes: [] });
  for (const x of g.nodes) S[x.id] = blank();
  const contention = new Map<string, number>();
  const groupCpu = new Map<string, number>();
  const edgeFlow: Record<string, number> = {};
  const retriedOn = new Map<string, number>(); // part of an edge's flow that a proxy sent on after a dead backend
  // per-node scratch kept between passes
  const share = new Map<string, Map<string, number>>(); // router/cache/queue split shares per edge
  const redeliver = new Map<string, number>(); // work queue: share of deliveries that fail, damped
  const edgeTake = new Map<string, number>(); // deliveries each consumer took last pass
  const ownMs = new Map<string, number>();
  const workShape = new Map<string, { sMs: number; cv: number; poolMs: number; stretch: number }>(); // service time and its variability
  const scatterOf = new Map<string, NonNullable<TailParams['scatter']>>();
  const svcInfo = new Map<string, { sMs: number; holdMs: number; timeoutMs: number; newShare: number; badRate: number }>();
  type Lanes = { c: number; holdMs: number; share: number; db?: string; fail?: number; per?: number }; // per: waits a request pays
  const tailExtra = new Map<string, { cold?: TailParams['cold']; pool?: { svcMs: number; c: number; share: number }; conn?: Lanes; slot?: Lanes; quotaMs?: number; blockMs?: number }>();
  const queuesOf = new Map<string, { c: number; rho: number; wait: number }[]>(); // every queue in a node's own time
  const connOf = new Map<string, { c: number; rho: number; waitMs: number; db?: string; fail?: number }>(); // the wait for a connection, paid by each query

  // Passes until nothing moves any more (or ITERATIONS), then one last pass that also writes the notes.
  let settled = false;
  let before: number[] = [];
  let beforeLimits = '';
  for (let it = 0; it < ITERATIONS; it++) {
    const last = it === ITERATIONS - 1 || settled;
    const lam = new Map(g.nodes.map((x) => [x.id, 0]));
    prevFlow = { ...edgeFlow };
    sharePools(it); // lazy pools hold what the last pass had in flight
    for (const e of edges) edgeFlow[e.id] = 0;
    retriedOn.clear();
    for (const id of order) {
      if (role(id) === 'source' && !down.has(id)) lam.set(id, n(byId.get(id)!.data, 'rps') * scale);
    }
    // memory on each machine: when what runs there (databases by their hot data) needs more than its RAM,
    // the kernel's OOM killer kills the biggest process; it restarts and gets killed again
    hostOom.clear();
    for (const x of g.nodes) {
      if (!isHost(x.id) || it < 2) continue;
      const kids = [...hostOf].filter(([, h]) => h === x.id).map(([id]) => ({ id, mb: memOnHost(id) }));
      const used = kids.reduce((a, k) => a + k.mb, 0);
      const ram = n(x.data, 'ramGB', 1) * 1024;
      if (used > ram) {
        // the OOM killer scores processes by how much memory each one uses and kills the biggest, then the next,
        // until the rest fit. Every pod is its own process; a database is one
        const procs: { id: string; mb: number }[] = [];
        const podCount = new Map<string, number>();
        for (const k of kids) {
          const pods = S[k.id].mem !== undefined ? Math.max(1, (scheduled.get(k.id)?.reps ?? live[k.id]?.replicas ?? n(byId.get(k.id)!.data, 'replicas', 1)) + (S[k.id].surge ?? 0)) : 1;
          podCount.set(k.id, pods);
          for (let i = 0; i < Math.min(pods, 1000); i++) procs.push({ id: k.id, mb: k.mb / pods });
        }
        procs.sort((a, b) => b.mb - a.mb);
        const killed = new Map<string, number>();
        let left = used;
        for (const p of procs) {
          if (left <= ram) break;
          left -= p.mb;
          killed.set(p.id, (killed.get(p.id) ?? 0) + 1);
        }
        for (const [id, k] of killed) hostOom.set(id, { used, ram, host: String(x.data.name), pods: k, all: k >= podCount.get(id)! });
      }
    }

    // host contention from last pass's CPU demand, damped so it settles. CFS shares are max-min fair:
    // a container that wants less than its share gets what it wants, the rest split what is left in
    // proportion to their size. Every container ends up with at most `level` of the cores it asked for.
    for (const x of g.nodes) {
      if (!isHost(x.id)) continue;
      const kids: { want: number; size: number }[] = [];
      for (const [id, h] of hostOf) if (h === x.id && (S[id].cpu ?? 0) > 0) kids.push({ want: S[id].cpu!, size: Math.max(S[id].cpuCap ?? S[id].cpu!, S[id].cpu!) });
      const demand = kids.reduce((a, k) => a + k.want, 0);
      groupCpu.set(x.id, demand);
      const cores = n(x.data, 'vCPU', 1);
      let level = 1;
      if (demand > cores) {
        let lo = 0;
        let hi = 1;
        for (let k = 0; k < 40; k++) {
          const mid = (lo + hi) / 2;
          if (kids.reduce((a, c) => a + Math.min(c.want, mid * c.size), 0) > cores) hi = mid;
          else lo = mid;
        }
        level = lo;
      }
      contention.set(x.id, it < 2 ? level : 0.5 * ((contention.get(x.id) ?? 1) + level));
    }

    // ---- forward: capacity and traffic ----
    for (const id of order) {
      const d = byId.get(id)!.data;
      const r = role(id);
      const st = S[id];
      const notes: string[] = [];
      const lamIn = lam.get(id)!;
      const kids = forwardEdges(id);
      let mu = Infinity;
      let limit: Limit = 'none';
      let servers = 1; // servers in one queue
      let queues = 1;  // independent queues (pods/instances): k8s Services and round robin don't look at load
      let sMs = 0;
      let cv = 0.5;
      let pauses: Pause[] = [];
      let throttle: TailParams['throttle'];
      let muQueue: number | undefined; // capacity of the main queue when another queue (libuv pool) is the limit
      const cont = contention.get(hostOf.get(id) ?? '') ?? 1;
      const tighten = (v: number, why: Limit) => {
        if (v < mu) {
          mu = v;
          limit = why;
        }
      };

      if (r === 'router') {
        if (d.managed) {
          if (n(d, 'limit') > 0) tighten(n(d, 'limit'), 'quota');
        } else {
          servers = n(d, 'vCPU', 1);
          queues = n(d, 'instances', 1);
          sMs = 1000 / n(d, 'rpsPerCore', 10000);
          cv = 0.4;
          tighten((servers * queues * 1000 * cont) / sMs, 'instances');
          st.cpu = Math.min((lamIn * sMs) / 1000, servers * queues);
          st.cpuCap = servers * queues;
        }
      } else if (r === 'service') {
        const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
        const lv = live[id] ?? {};
        const { reps, ph, pending } = podsOf(id);
        // pods the autoscaler started that the scheduler had no room for (they retry every tick)
        const waiting = pending + (lv.pending ?? []).filter((t) => t <= 1e-6).length;
        if (last && waiting > 0) notes.push(`${waiting} pod(s) Pending: ${byId.get(scheduled.get(id)?.node ?? '')?.data.name ?? 'the node'} has no room left for another ${fmt(n(d, 'vCPU', 1), 2)} vCPU / ${fmt(n(d, 'ramGB', 1), 2)} GB request.`);
        const workers = rt.allCores ? 1 : Math.max(1, n(d, 'workers', 1));
        const vcpu = n(d, 'vCPU', 1);
        const cores = rt.allCores ? vcpu : Math.min(vcpu, workers);
        const up = reps * ph.avail;
        // JIT warm-up: young pods do less work per CPU second
        const cold = (lv.cold ?? []).slice(0, Math.ceil(up));
        const lost = cold.reduce((a, age) => a + 1 - warmFactor(rt, age), 0);
        const upEff = Math.max(1e-9, up - lost);
        const crypto = n(d, 'cryptoMs');
        const onPool = crypto > 0 && (rt.gc === 'v8' || rt.gc === 'jsc'); // libuv / Bun thread pool
        const callWork = kids.reduce((s, e) => s + calls(e), 0) * CALL_CPU_MS; // encoding queries, parsing replies
        // a blocking wait in async code holds the loop like CPU work does, but burns no CPU
        const block = rt.model === 'event-loop' ? n(d, 'blockMs') : 0;
        const appMs = 1000 / rt.rpsPerCore + (n(d, 'cpuMs') + callWork) * rt.cpuCost + (onPool ? 0 : crypto) + block;
        // what one request holds a slot for: its own CPU plus every downstream wait
        const depMs = depMeanOf.get(id) ?? kids.reduce((a, e) => a + calls(e) * lat(e), 0);
        const pinned = rt.id === 'spring-vt' && !!d.pinned;
        const starving = rt.id === 'dotnet' && !!d.syncOverAsync;
        // a queue worker runs a fixed number of jobs at once (BullMQ/Celery/Sidekiq concurrency, a worker pool)
        const jobs = d.kind === 'worker' ? n(d, 'concurrency') : 0;
        const ownThreads = rt.model === 'threads' || rt.model === 'sync';
        // event-loop code that waits the wrong way: a sync client stops the loop for the whole round trip (one
        // request at a time per process); plain def routes run in Starlette's thread pool (40 per process)
        const io = rt.model === 'event-loop' && rt.gc === 'cpython' ? String(d.handlers ?? 'async') : 'async';
        const loopHeld = io === 'blocking';
        const pooled = io === 'threadpool';
        const threaded = ownThreads || pinned || starving || jobs > 0 || loopHeld || pooled;
        const slots = jobs > 0
          ? ownThreads ? Math.min(jobs, workers * threadsOf(d)) : jobs
          : loopHeld
            ? workers
            : pooled
              ? workers * 40
              : pinned
          ? Math.max(1, Math.ceil(vcpu)) // carriers = cores; a pinned virtual thread holds one for the whole request
          : starving
            ? (lv.poolThreads ?? Infinity) // the pool grew to fit before the clock started
            : threaded
              ? workers * (ownThreads ? threadsOf(d) : 1)
              : Infinity;
        // the runtime under this load. A crashed pod gets no traffic from a load balancer, but it would
        // the moment it came back, so judge it by the load it was offered.
        const lamLoad = lamIn > 0 ? lamIn : (offered.get(id) ?? 0);
        if (lamIn > 0) offered.set(id, lamIn);
        const connMs = (connects.get(id) ?? []).reduce((a, c) => a + c.perReq * c.ms, 0); // handshakes, per request on average
        const holdEst = appMs + n(d, 'waitMs') + connMs + depMs + (onPool ? crypto : 0);
        const hostId = hostOf.get(id);
        const hostCores = hostId ? Math.max(1, Math.ceil(n(byId.get(hostId)!.data, 'vCPU', 16))) : 16;
        const memCap = n(d, 'ramGB', 1) * 1024;
        const poolCap = onPool ? (workers * n(d, 'uvThreads', 4) * up * 1000) / crypto : Infinity;
        // A connection pool closes the loop: what the service can push through depends on how fast the
        // database answers, which depends on how hard the service pushes. Solve that directly (bisection)
        // instead of letting the passes chase it, which oscillates.
        // what the loops (or cores) get through when a request takes `ms` of them: CPU work runs at the cores'
        // pace, a blocking wait holds a worker's loop without needing any CPU
        const loopCap = (ms: number) => (block > 0 ? (workers * upEff * 1000) / (((ms - block) * workers) / (cores * cont) + block) : (cores * upEff * 1000 * cont) / ms);
        const cpuCap0 = Math.min(loopCap(appMs), onPool ? (vcpu * upEff * 1000 * cont) / (appMs - block + crypto) : Infinity);
        let dbCap = Infinity;
        let dbShiftMs = 0; // how much longer (or shorter) queries take at the solved database wait than last pass
        let conn: Lanes | undefined;
        const capsBefore = dbCapOf.get(id) ?? new Map<string, number>();
        const capsNow = new Map<string, number>();
        // time a request has for its calls (handshakes are part of the calls that make them, not of every request)
        const tLeft = Math.max(1, n(d, 'timeoutMs', 10000) - (holdEst - depMs - connMs));
        for (const [db, x] of dbCallsOf.get(id) ?? []) {
          const users = dbUsers.get(db) ?? new Map<string, PoolUser>();
          dbUsers.set(db, users);
          if (up <= 0 || down.has(id)) {
            // nothing running (down, or every pod restarting): no connections and no queries
            users.delete(id);
            capsNow.set(db, 0);
            for (const eid of x.edges) dbSends.set(eid, 0);
            dbCap = 0;
            continue;
          }
          if (down.has(db) || S[db].limit === 'down' || S[db].limit === 'memory' || S[db].limit === 'heap') {
            // nothing listening: a connection attempt is refused at once, so the pool never fills up
            users.delete(id);
            capsNow.set(db, Infinity);
            for (const eid of x.edges) dbSends.delete(eid);
            continue;
          }
          // sequential queries hold one connection at a time, so busy connections never exceed request slots
          const conns = Math.min(poolOf(d) * workers * up * (eagerPool(id) ? poolShare.get(db) ?? 1 : 1), d.parallel ? Infinity : slots * up);
          const q = queueOf.get(db);
          // what limits it elsewhere (CPU, its other databases) limits what it can push here
          let want = Math.min(lamLoad, cpuCap0, poolCap);
          for (const [other, cap] of capsBefore) if (other !== db) want = Math.min(want, cap);
          const pre = dbPrefix.get(`${id}>${db}`);
          const lanes = d.parallel ? lanesOf(id)[db] ?? 1 : 1;
          const me: PoolUser = { conns, calls: x.calls, lanes, reach: pre?.reach ?? 1, hop: x.hop, want, slots: slots * up, hold: holdEst, w0: q?.wait ?? 0, tLeft: pre ? Math.max(0, n(d, 'timeoutMs', 10000) - pre.spent) : tLeft, edges: x.edges };
          // a crashed process (last pass) holds no connections and sends nothing; its own cap still counts
          if (S[id].limit === 'memory' || S[id].limit === 'heap') users.delete(id);
          else users.set(id, me);
          const rest = Math.max(0, S[db].latency - (q?.wait ?? 0)); // the database's answer time without queueing
          // Every pool on this database pushes against the same queue: solve them together, once a pass (with
          // what each wanted when last seen), or each one chases the others' last move and they never settle.
          let solved = dbWait.get(db);
          if (!solved || solved.it !== it) {
            const pools = [...users.values()];
            const pooledIn = pools.reduce((a, u) => a + u.edges.reduce((b, eid) => b + (prevFlow[eid] ?? 0), 0), 0);
            const other = Math.max(0, S[db].in - pooledIn); // traffic from elsewhere, taken as given
            const waitAt = (load: number) => (q && q.sMs > 0 ? queueWait(load / q.queues, q.mu / q.queues, q.servers, q.sMs, dbWaitCap(db)) : 0);
            const sent = (load: number) => {
              const w = waitAt(load);
              return other + pools.reduce((a, u) => a + perReq(u, rest, w) * Math.min(pushes(u, rest, w), capOf(u, rest, w)), 0);
            };
            // sent() falls as the load rises, so there is one crossing below sent(0)
            let lo = 0;
            let hi = sent(0);
            for (let k = 0; k < 40; k++) {
              const mid = (lo + hi) / 2;
              if (sent(mid) >= mid) lo = mid;
              else hi = mid;
            }
            solved = { it, w: waitAt(lo) };
            dbWait.set(db, solved);
          }
          const cap = capOf(me, rest, solved.w);
          // when only some requests query (cache misses), the pool can't turn the rest away at the door: the
          // ones that query and find it full wait for a connection until they time out, the others never notice
          const some = me.reach * x.anyQuery < 0.999;
          const overflow = some && want > cap ? 1 - cap / want : 0;
          capsNow.set(db, some ? Infinity : cap);
          // the queries a request gets through before its deadline at that wait: the load the solve assumed
          // (the latency mixtures from the last pass would lag behind and make load and wait swing)
          const sends = perReq(me, rest, solved.w);
          // "too many clients" never reaches the database; a query whose attempts are all refused never does
          const refused = (wires.get(x.edges[0])?.refuse ?? 0) ** (1 + n(d, 'retries'));
          for (const eid of x.edges) dbSends.set(eid, (sends * (1 - overflow) * (1 - refused) * calls(byEdge.get(eid)!)) / x.calls);
          if (!some) dbCap = Math.min(dbCap, cap);
          const holdMs = holdDb(me, rest, solved.w); // connection time per request
          dbShiftMs += holdMs - holdDb(me, rest, me.w0);
          // each query takes a connection from the pool and gives it back (database/sql, pg Pool, Hikari), so
          // the wait is per query: requests that make none (cache hits) never wait
          const perQ = Math.max(1e-9, sends);
          if (Number.isFinite(conns) && (!conn || conns / holdMs < conn.c / (conn.holdMs * conn.share))) conn = { c: conns / up, holdMs: holdMs / perQ, share: perQ / up, db, fail: overflow, per: perQ };
          if (last && overflow > 0.005) notes.push(`Pool to ${byId.get(db)!.data.name} is full: ${Math.round(overflow * 100)}% of the requests that query wait for a connection until they time out. The rest (cache hits) are fine.`);
        }
        dbCapOf.set(id, capsNow);
        // async runtimes keep a request in memory while it waits for a connection or the libuv pool
        // (threaded servers leave it in the accept queue instead); waiting costs ~30% of a running request
        const slotCap = up > 0 ? (slots * up * 1000) / holdEst : 0; // slots may be unlimited, pods may be zero
        const runnable = Math.min(lamLoad, cpuCap0, slotCap);
        const waitingRps = rt.model !== 'threads' && rt.model !== 'sync' ? Math.max(0, runnable - Math.min(runnable, poolCap, dbCap)) : 0;
        const viewAt = (adm: number) =>
          runtimeView(rt, d, {
            rps: up > 0 ? adm / up / workers : 0,
            inflight: up > 0 ? (Math.min((adm * holdEst) / 1000 / up, slots) + (waitingRps * n(d, 'timeoutMs', 10000) * 0.3) / 1000 / up) / workers : 0,
            memMB: memCap,
            vcpu,
            workers,
            hostCores,
            cpuMs: appMs - block,
            podRps: up > 0 ? adm / up : 0,
          });
        // two passes: GC costs CPU, which lowers what gets through, which lowers the GC rate
        const rv1 = viewAt(Math.min(lamLoad, cpuCap0, slotCap, poolCap, dbCap));
        const gc1 = rt.allCores ? rv1.gcCpuMs : rv1.gcLoopMs;
        const cpuCapGc = Math.min(loopCap(appMs + gc1), rt.allCores ? Infinity : loopCap(appMs + rv1.gcCpuMs));
        const admittedEst = Math.min(lamLoad, cpuCapGc, slotCap, poolCap, dbCap);
        const rv = viewAt(admittedEst);
        const gcMs = rt.allCores ? rv.gcCpuMs : rv.gcLoopMs; // event loops and GIL processes stop for the pause itself
        sMs = appMs + gcMs;
        cv = Math.sqrt(rt.cv ** 2 + 0.05);
        pauses = rv.pauses;
        throttle = vcpu < 1 ? undefined : rv.throttle; // under one core, the quota stretch below covers it
        servers = cores;
        queues = Math.max(up, 1e-9);
        tighten(loopCap(sMs), block > sMs - block ? 'blocked-loop' : 'cpu');
        if (onPool) tighten((vcpu * upEff * 1000 * cont) / (appMs - block + rv.gcCpuMs + crypto), 'cpu');
        else if (!rt.allCores) tighten(loopCap(appMs + rv.gcCpuMs), block > appMs - block ? 'blocked-loop' : 'cpu');
        // slots are held through the queries, at the database wait solved above (last pass's wait would
        // make slots and database chase each other)
        const holdMs = Math.max(sMs, sMs + n(d, 'waitMs') + connMs + depMs + (onPool ? crypto : 0) + dbShiftMs);
        // request slots, connection and libuv pools are queues of their own: requests wait there for a
        // thread held through every wait, not in front of the CPU
        muQueue = mu;
        if (threaded) tighten(up > 0 ? (slots * up * 1000) / holdMs : 0, jobs > 0 ? 'concurrency' : loopHeld ? 'blocked-loop' : 'threads');
        tighten(dbCap, 'db-pool');
        if (onPool) tighten(poolCap, 'threadpool');
        // memory per replica: every process's heap and native memory, thread stacks, shared caches
        const stacks = threaded && Number.isFinite(slots) ? slots * 0.5 : 0;
        const mem = workers * rv.rssMB + rv.podExtraMB + stacks;
        st.mem = mem;
        st.memCap = memCap;
        st.replicas = reps;
        st.pending = (lv.pending ?? []).filter((t) => t > 1e-6).length; // still starting
        st.unscheduled = waiting; // no room on the node: Pending until something frees up
        st.newShare = ph.newShare;
        st.runtime = {
          gc: rv.gcName,
          gcCpu: rv.gcCpuMs / (appMs + rv.gcCpuMs + (onPool ? crypto : 0)),
          gcOfLimit: up > 0 && lamIn > 0 ? (Math.min(lamIn, mu) * rv.gcCpuMs) / 1000 / (vcpu * up) : 0,
          pauses: rv.pauses,
          liveMB: rv.liveMB,
          heapMB: rv.heapMB,
          heapLimitMB: rv.heapLimitMB,
          threads: rv.threads,
          throttled: rv.throttle?.periods ?? 0,
          coldPods: cold.filter((a) => warmFactor(rt, a) < 0.95).length,
          warm: up > 0 ? upEff / up : 1,
          poolThreads: starving ? slots : undefined,
        };
        if (up <= 0) {
          mu = 0; // every pod stopped or still starting
          muQueue = 0;
          limit = 'down';
        } else if (rv.crash) {
          mu = 0;
          muQueue = 0;
          limit = 'heap';
        } else if (mem > memCap) {
          mu = 0;
          muQueue = 0;
          limit = 'memory';
        }
        const cpuPerReq = appMs - block + rv.gcCpuMs + crypto * (onPool ? 1 : 0);
        const coreCap = onPool ? vcpu : cores;
        // CPU it would use: what gets past the pools and slots (a dead process uses none)
        const runs = mu === 0 || up <= 0 ? 0 : Math.min(lamIn, mu, threaded ? (slots * up * 1000) / holdMs : Infinity, poolCap, dbCap);
        st.cpu = Math.min((runs * cpuPerReq * (up > 0 ? up / upEff : 1)) / 1000, coreCap * reps);
        st.surge = ph.extraPods; // rollout pods: little CPU, full memory
        st.cpuCap = coreCap * reps;
        st.cpuReq = vcpu * reps; // what HPA divides by: the pod's CPU request (= its limit when only that is set)
        tailExtra.set(id, {
          cold: cold.length ? { share: Math.min(1, cold.length / Math.max(1, up)), factor: cold.reduce((a, age) => a + warmFactor(rt, age), 0) / cold.length } : undefined,
          pool: onPool ? { svcMs: crypto, c: n(d, 'uvThreads', 4), share: 1 / Math.max(1e-9, up * workers) } : undefined,
          conn,
          // (a worker that pulls from a queue fetches only when a slot is free: the wait is in the broker)
          slot: threaded && Number.isFinite(slots) && up > 0 && !(jobs > 0 && pulledOnly(id)) ? { c: slots, holdMs, share: 1 / up } : undefined,
          // under one vCPU, CFS gives a thread vCPU x 100 ms per 100 ms period: long work waits out every period
          quotaMs: vcpu < 1 ? vcpu * 100 : undefined,
          blockMs: block, // a blocking sleep holds the loop but uses no quota
        });
        svcInfo.set(id, { sMs, holdMs, timeoutMs: n(d, 'timeoutMs', 10000), newShare: ph.newShare, badRate: lv.deploy?.rolledBack ? 0 : lv.deploy?.badRate ?? 0 });
        if (last) {
          if (block > 0) notes.push(`CPU: ${fmt(cores, 2)} core × ${fmt(upEff, 1)} pod at ${(sMs - block).toFixed(2)} ms/req, plus ${fmtMs(block)} with the loop blocked (no CPU, nothing else runs) ≈ ${fmt(loopCap(sMs))} rps`);
          else notes.push(`CPU: ${fmt(cores, 2)} core × ${fmt(upEff, 1)} pod at ${sMs.toFixed(2)} ms/req ≈ ${fmt((cores * upEff * 1000 * cont) / sMs)} rps`);
          // (libuv pool threads burn CPU outside the event loop, so a pool-bound service can use every core)
          if (d.autoscale && coreCap < vcpu * 0.8 && n(d, 'targetCpu', 70) / 100 > coreCap / vcpu) notes.push(`HPA measures CPU against the ${fmt(vcpu, 2)} vCPU requested, but this process can only use ${fmt(coreCap, 2)}: it tops out at ${Math.round((coreCap / vcpu) * 100)}%, below the ${n(d, 'targetCpu', 70)}% target, so it never scales. Request less CPU or add workers.`);
          if (!rt.allCores && vcpu > workers && coreCap < vcpu) notes.push(`Only ${workers} of ${vcpu} vCPU used: ${rt.label} runs one process per core. Raise workers (cluster mode / PM2 / gunicorn -w) or run more, smaller pods.`);
          if ((limit as Limit) === 'db-pool' && lamIn > 0.9 * mu) notes.push(`DB pool runs dry: connections are held for every query round trip. A slow database shows up here first.`);
          if (loopHeld) notes.push(`Sync I/O in async handlers: the loop waits out every call, so each of ${fmt(workers)} process(es) serves one request at a time, held ${fmtMs(holdMs)} ⇒ ${fmt((slots * up * 1000) / holdMs)} rps. Use an async client (httpx.AsyncClient, asyncpg) or plain def routes.`);
          else if (pooled) notes.push(`Plain def routes run in the thread pool: 40 threads × ${fmt(workers)} process(es) per pod, each held ${fmtMs(holdMs)} ⇒ ${fmt((slots * up * 1000) / holdMs)} rps (Little's law). The GIL still lets one thread at a time run Python.`);
          else if (jobs > 0) {
            const rate = (slots * up * 1000) / holdMs;
            notes.push(`${fmt(slots)} job(s) at once per pod, each taking ${fmtMs(holdMs)} ⇒ ${fmt(rate, rate < 10 ? 2 : 0)} jobs/s (Little's law). Raise concurrency or add pods.`);
          }
          else if (threaded && Number.isFinite(slots)) notes.push(`${fmt(slots)} request slots per pod, each held ${fmtMs(holdMs)} ⇒ ${fmt((slots * up * 1000) / holdMs)} rps (Little's law)`);
          if (pinned) notes.push(`Virtual threads pinned by synchronized + blocking I/O: only ${slots} carrier threads per pod. Upgrade to JDK 24+ (JEP 491) or use ReentrantLock.`);
          if (starving && (limit as Limit) === 'threads') notes.push(`Thread pool starvation: blocked .Result/.Wait() calls hold all ${fmt(slots)} pool threads. The pool adds a few threads per second; make the call path async.`);
          if (onPool && (limit as Limit) === 'threadpool') notes.push(`libuv pool: ${n(d, 'uvThreads', 4)} threads × ${workers} process × ${fmt(up, 1)} pod at ${fmtMs(crypto)} each ⇒ ${fmt((workers * n(d, 'uvThreads', 4) * up * 1000) / crypto)} rps. Raise UV_THREADPOOL_SIZE (up to the cores you have).`);
          if (rv.gcCpuMs > 0.0001 && admittedEst > 0) notes.push(`GC: ${rv.gcName}. ${((rv.gcCpuMs / (appMs + rv.gcCpuMs + (onPool ? crypto : 0))) * 100).toFixed(1)}% of the CPU this service burns goes to GC.`);
          notes.push(...rv.notes);
          if (rv.crash) notes.push(`${rv.crash}: live data ${fmt(rv.liveMB)} MiB, the language allows ${fmt(rv.heapLimitMB)} MiB. The process dies and restarts in a loop.`);
          if (lost > 0.05) notes.push(`${cold.length} pod${cold.length > 1 ? 's' : ''} still warming up (JIT): ${Math.round((1 - upEff / up) * 100)}% of capacity missing.`);
          if (mem > memCap && !rv.crash) notes.push(`Needs ~${fmt(mem)} MB, limit ${fmt(memCap)} MB → OOMKilled, CrashLoopBackOff.`);
          if (cont < 0.99) notes.push(`Host CPU is oversubscribed: this container gets ${(cont * 100).toFixed(0)}% of what it asked for.`);
          if (ph.label) notes.push(`Deploy ${ph.label}`);
        }
      } else if (r === 'cache') {
        servers = d.multiCore ? n(d, 'vCPU', 1) : 1;
        queues = n(d, 'instances', 1);
        sMs = 1000 / n(d, 'opsPerCore', 50000);
        cv = 0.3;
        tighten((servers * queues * 1000 * cont) / sMs, d.multiCore ? 'cpu' : 'instances');
        st.cpu = Math.min((lamIn * sMs) / 1000, servers * queues);
        st.cpuCap = servers * queues;
        if (last && !d.multiCore) notes.push('Redis executes commands on one core: more vCPU does not help, more shards do.');
      } else if (r === 'database') {
        if (d.managed) {
          if (n(d, 'limit') > 0) tighten(n(d, 'limit'), 'quota');
        } else {
          const R = n(d, 'readReplicas');
          const rr = n(d, 'readRatio', 0.8);
          const shards = n(d, 'shards', 1);
          const ondisk = n(d, 'workingSetGB') > n(d, 'ramGB', 1) * 0.75;
          sMs = n(d, 'queryMs', 0.2) * (ondisk ? 4 : 1);
          const perNode = (n(d, 'vCPU', 1) * 1000 * cont) / sMs;
          // Cassandra has no primary: any node coordinates, a write goes to RF replicas as a commit-log append
          // plus a memtable insert (cheaper than a read), a QUORUM read asks a majority and may merge SSTables
          const leaderless = d.kind === 'cassandra';
          const search = d.kind === 'elasticsearch';
          // CPU spent setting up new connections, per query (on the primary, where the app connects)
          const forkMs = lamIn > 0 ? ((connectRate.get(id) ?? 0) * (CONNECT_CPU_MS[String(d.kind)] ?? 0)) / lamIn : 0;
          const nodes = shards * (1 + R);
          const rf = Math.min(3, nodes);
          const clusterWork = rr * (Math.floor(rf / 2) + 1) + (1 - rr) * 0.4 * rf;
          const primaryLoad = leaderless ? clusterWork / nodes : rr / (1 + R) + (1 - rr) * 3; // writes cost ~3x and all land on the primary
          const replicaLoad = R > 0 && !leaderless ? rr / (1 + R) + (1 - rr) * 0.5 : 0; // replicas also replay writes
          servers = n(d, 'vCPU', 1);
          queues = (1 + R) * shards;
          cv = ondisk ? 1.2 : 0.8; // disk reads and the odd slow plan make databases spiky
          // Elasticsearch: a search goes to every shard (one copy of each) and each pays a fixed cost plus its
          // slice of the data; a document is indexed on its primary, then again on every replica
          const searchMs = SHARD_MS + sMs / shards;
          const indexMs = INDEX_MS * (ondisk ? 4 : 1);
          const esWork = rr * shards * searchMs + (1 - rr) * (1 + R) * indexMs; // CPU ms per request, whole cluster
          if (search) {
            sMs = esWork / (rr * shards + (1 - rr) * (1 + R)); // one shard request, on one node
            scatterOf.set(id, { share: rr, k: shards, searchMs, indexMs, replicas: R });
            tighten((nodes * n(d, 'vCPU', 1) * 1000 * cont) / esWork, ondisk ? 'disk' : 'cpu');
          } else tighten(((leaderless ? 1 : shards) * perNode) / Math.max(primaryLoad + forkMs / sMs, replicaLoad), ondisk ? 'disk' : 'cpu'); // (leaderless load is already per node)
          const lzr = lazyRoom.get(id);
          // connections that can carry a query: max_connections less the superuser slots and the idle part of
          // the fixed pools (idle or not, each one is a backend process that counts)
          const maxConn = lzr ? Math.max(1, lzr.budget - lzr.idleFixed) : connBudget(d);
          tighten((maxConn * 1000) / (n(d, 'latencyMs', 1) + sMs), 'max-connections');
          st.cpu = search ? Math.min((lamIn * esWork) / 1000, n(d, 'vCPU', 1) * nodes) : leaderless ? Math.min((lamIn * sMs * clusterWork) / 1000, n(d, 'vCPU', 1) * nodes) : Math.min((lamIn * sMs * primaryLoad) / 1000, n(d, 'vCPU', 1) * shards) + (R ? (lamIn * sMs * replicaLoad * R) / 1000 : 0);
          if (forkMs > 0 && !search && !leaderless) {
            st.cpu += (lamIn * forkMs) / 1000;
            sMs += forkMs; // (a query that waits for its backend to start waits for this too, on average)
          }
          st.cpuCap = servers * queues;
          if (last) {
            if (ondisk) notes.push(`Hot data ${n(d, 'workingSetGB')} GB does not fit in ${n(d, 'ramGB')} GB RAM: queries hit disk (~4x slower). Add RAM before CPU.`);
            if ((poolShare.get(id) ?? 1) < 1) notes.push(`Fixed-size pools (HikariCP) want ${fmt(poolWant.get(id)!)} connections, ${fmt(lzr?.budget ?? connBudget(d))} are free under max_connections: put ${d.kind === 'mysql' ? 'ProxySQL' : 'PgBouncer'} in front or shrink pools.`);
            if (lzr && lzr.want > lzr.room + 0.01) notes.push(`Pools need ${fmt(lzr.want, lzr.want < 10 ? 1 : 0)} more connections but only ${fmt(lzr.room)} are left after fixed-size pools${d.kind === 'postgres' ? ' and superuser slots' : ''}: the rest get ${d.kind === 'mysql' ? '"Too many connections"' : '"too many clients"'} errors at once. Put ${d.kind === 'mysql' ? 'ProxySQL' : 'PgBouncer'} in front or cap the pools.`);
            if (search) {
              notes.push(`Every search goes to all ${shards} shard(s), one copy of each, and waits for the slowest. Each pays ~${SHARD_MS} ms fixed plus its slice of the data; replicas add search throughput, but every document is indexed again on each of ${1 + R} copies.`);
              const fixed = (shards * SHARD_MS) / (shards * searchMs);
              if (shards > 1 && fixed > 0.5) notes.push(`${(fixed * 100).toFixed(0)}% of each search's CPU is per-shard overhead: fewer, bigger shards (10-50 GB each) do the same search for less.`);
            } else if (leaderless) notes.push(`No primary: each of ${nodes} node(s) takes its share. A write goes to ${rf} replica(s) but is a cheap log append; a QUORUM read asks ${Math.floor(rf / 2) + 1}. Add nodes to add write capacity.`);
            else if (!search) notes.push(`Primary does ${(primaryLoad * 100).toFixed(0)}% of a query's work per request (writes 3x, reads split over ${1 + R} node(s)).`);
          }
        }
      } else if (r === 'queue') {
        // a RabbitMQ queue is one process on one node (more nodes add availability, not speed); a Kafka
        // partition has one leader broker, so a topic uses at most as many brokers as it has partitions
        const brokers = d.kind === 'rabbitmq' ? 1 : d.kind === 'kafka' ? Math.min(n(d, 'instances', 1), Math.max(1, n(d, 'partitions', 1))) : n(d, 'instances', 1);
        tighten(n(d, 'perInstance', 10000) * brokers, 'instances');
      } else if (r === 'external') {
        if (n(d, 'rateLimit') > 0) tighten(n(d, 'rateLimit'), 'rate-limit');
      }

      const oom = hostOom.get(id);
      if (oom?.all) {
        mu = 0;
        limit = 'memory';
        st.cpu = 0;
      }
      if (oom && last) notes.push(`${oom.host} is out of memory (${fmt(oom.used / 1024, 1)} of ${fmt(oom.ram / 1024, 1)} GB): the kernel's OOM killer kills the biggest process, ${oom.all ? 'this one' : `${oom.pods} of these pods`}. It restarts and gets killed again.`);
      if (down.has(id)) {
        mu = 0;
        limit = 'down';
        st.cpu = 0;
      }
      const rateLimit = r === 'router' ? n(d, 'rateLimit') : 0;
      const admitted = rateLimit > 0 ? Math.min(lamIn, rateLimit) : lamIn;
      const served = Math.min(admitted, mu);
      st.in = lamIn;
      st.limited = lamIn - admitted;
      st.served = served;
      st.dropped = admitted - served;
      // a configured rate limit is what a gateway lets through: it is the capacity that counts for headroom
      st.capacity = rateLimit > 0 ? Math.min(mu, rateLimit) : mu;
      st.util = st.capacity > 0 ? lamIn / st.capacity : lamIn > 0 ? Infinity : 0;
      st.limit = rateLimit > 0 && rateLimit < mu ? 'rate-limit' : limit;
      const svc = svcInfo.get(id);
      const muQ = muQueue ?? mu;
      const cap = r === 'service' ? (svc?.timeoutMs ?? SATURATED_MS) : dbWaitCap(id);
      const wait = sMs > 0 ? queueWait(Math.min(admitted, served + 1e-9) / queues, muQ / queues, servers, sMs, cap) : 0;
      // a wait that hit the cap is a saturated queue whatever rho says (keeps its shape from flipping at rho = 1)
      const full = (rho: number, w: number) => (w >= cap - 1e-9 ? Math.max(1, rho) : rho);
      const baseMs = n(d, 'latencyMs') + (r === 'service' ? n(d, 'waitMs') : 0); // (handshakes ride on the database wires)
      ownBase.set(id, baseMs);
      queueOf.set(id, { mu: muQ, queues, servers, sMs, wait });
      // mean stall from pauses and throttling, so means match the tracer. A request can be caught by a pause
      // while it runs, and each time it wakes up after a call (the reply waits until the pause ends).
      const resumes = r === 'service' ? 1 + kids.reduce((a, e) => a + calls(e), 0) : 1;
      const stall = pauses.reduce((a, p) => a + Math.min(1, (p.perSec * (sMs + wait + p.ms * resumes)) / 1000) * p.ms * 0.5, 0) + (throttle ? throttle.prob * throttle.maxMs * 0.5 : 0);
      const te = tailExtra.get(id);
      const coldMs = te?.cold ? te.cold.share * sMs * (1 / te.cold.factor - 1) : 0;
      let pool: TailParams['pool'];
      if (te?.pool) {
        const lamP = served * te.pool.share;
        const muP = (te.pool.c * 1000) / te.pool.svcMs;
        const w = queueWait(lamP, muP, te.pool.c, te.pool.svcMs, cap);
        pool = { svcMs: te.pool.svcMs, c: te.pool.c, rho: full(lamP / muP, w), waitMs: w };
      }
      // waiting for a database connection, or for a request thread (held through every wait), per pod
      const lanesQ = (x?: Lanes): TailParams['conn'] => {
        if (!x) return undefined;
        const lam = Math.min(admitted, served + 1e-9) * x.share * (1 - (x.fail ?? 0)); // overflow gives up, it doesn't queue
        const muX = (x.c * 1000) / x.holdMs;
        const capX = cap / Math.max(1, x.per ?? 1); // a request waits once per query, all within its deadline
        const w = queueWait(lam, muX, x.c, x.holdMs, capX);
        return { c: x.c, rho: w >= capX - 1e-9 ? Math.max(1, lam / muX) : lam / muX, waitMs: w, db: x.db, fail: x.fail };
      };
      const conn = lanesQ(te?.conn);
      const slot = lanesQ(te?.slot);
      const rhoQ = full(!Number.isFinite(muQ) ? 0 : muQ > 0 ? Math.min(admitted, served + 1e-9) / muQ : admitted > 0 ? Infinity : 0, wait);
      queuesOf.set(id, [
        { c: servers, rho: rhoQ, wait },
        ...(pool ? [{ c: pool.c, rho: pool.rho, wait: pool.waitMs }] : []),
        ...(slot ? [{ c: slot.c, rho: slot.rho, wait: slot.waitMs }] : []),
      ]);
      const q = te?.quotaMs;
      // waits for the next period; the thread pool's work (bcrypt, zlib) draws on the same cgroup quota
      const stretch = q ? (Math.max(0, sMs - (te?.blockMs ?? 0) + (pool?.svcMs ?? 0) - q) * (CFS_PERIOD_MS - q)) / q : 0;
      workShape.set(id, { sMs, cv, poolMs: pool?.svcMs ?? 0, stretch });
      ownMs.set(id, baseMs + sMs + wait + stall + coldMs + (pool ? pool.svcMs + pool.waitMs : 0) + (slot?.waitMs ?? 0) + stretch);
      if (conn) connOf.set(id, conn);
      else connOf.delete(id);
      if (last) {
        st.notes = notes;
        const failHere = lamIn > 0 ? (lamIn - served) / lamIn : down.has(id) ? 1 : 0;
        const errRate = r === 'external' ? n(d, 'errorRate') : 0;
        const bad = svc ? svc.newShare * svc.badRate : 0;
        const lim = limit as Limit; // set inside tighten(), which TypeScript can't see
        const shed = lim === 'rate-limit' || lim === 'quota' ? '429' : lim === 'down' ? 'down' : lim === 'heap' || lim === 'memory' ? 'crashed' : 'overloaded';
        const causes = [
          { p: lamIn > 0 ? st.limited / lamIn : 0, why: '429' },
          { p: lamIn > 0 ? st.dropped / lamIn : failHere, why: shed },
          { p: errRate, why: 'error' },
          { p: bad, why: 'bad deploy' },
        ].filter((c) => c.p > 0);
        st.tail = {
          baseMs,
          scatter: scatterOf.get(id),
          svcMs: sMs,
          cv,
          c: servers,
          rho: rhoQ,
          waitMs: wait,
          pauses,
          throttle,
          fail: 1 - (1 - failHere) * (1 - errRate) * (1 - bad),
          causes,
          timeoutMs: svc?.timeoutMs,
          resumes,
          lanes: r === 'service' ? lanesOf(id) : undefined,
          cold: te?.cold,
          pool,
          conn,
          slot,
          quotaMs: te?.quotaMs,
          cpuShare: te?.quotaMs && sMs > 0 ? Math.max(0, 1 - (te.blockMs ?? 0) / sMs) : undefined,
        };
      }

      // send traffic on
      // load balancers skip targets with nothing ready (k8s drops unready endpoints)
      const healthy = kids.filter((e) => !down.has(e.target) && S[e.target].limit !== 'memory' && S[e.target].limit !== 'heap' && S[e.target].limit !== 'down');
      const split = (amount: number, list: SimEdge[], leastConn = false) => {
        // least connections keeps open connections (rate x time) even across backends (weighted): a slower
        // one gets less. Shares move halfway each pass so a backend and its latency can settle together.
        // (with almost nothing in flight every backend has zero open: a tie, and ties go round robin)
        const tie = leastConn ? Math.exp(-Math.max(0, S[id].inflight)) : 1;
        const rr = list.map((e) => weight(e));
        const rrSum = rr.reduce((a, b) => a + b, 0) || 1;
        const inv = list.map((e) => weight(e) / Math.max(0.05, lat(e)));
        const invSum = inv.reduce((a, b) => a + b, 0) || 1;
        const w = list.map((_, i) => tie * (rr[i] / rrSum) + (1 - tie) * (inv[i] / invSum));
        const sum = w.reduce((a, b) => a + b, 0);
        const m = new Map<string, number>();
        const was = share.get(id);
        list.forEach((e, i) => m.set(e.id, sum > 0 ? (leastConn && was?.has(e.id) && it >= 3 ? 0.5 * was.get(e.id)! + (0.5 * w[i]) / sum : w[i] / sum) : 0));
        for (const e of list) {
          const f = amount * m.get(e.id)!;
          edgeFlow[e.id] += f;
          lam.set(e.target, lam.get(e.target)! + f);
        }
        share.set(id, m);
      };
      if (r === 'source' || r === 'service') {
        for (const e of kids) {
          const ok = S[e.target].success;
          const retries = r === 'service' ? n(d, 'retries') : 0;
          const q = 1 - ok; // 1 + q + q² + … + q^retries
          const amp = q >= 1 ? retries + 1 : (1 - q ** (retries + 1)) / (1 - q);
          const f = served * (dbSends.get(e.id) ?? attemptsOf.get(e.id) ?? calls(e) * amp);
          edgeFlow[e.id] += f;
          lam.set(e.target, lam.get(e.target)! + f);
        }
      } else if (r === 'router') {
        // routes by host/path are different backends: one with nothing ready answers 503, it can't be served elsewhere
        if (d.algorithm === 'path') split(served * (1 - n(d, 'cacheHit')), kids);
        else {
          const list = routable(String(d.kind), kids, healthy);
          split(served * (1 - n(d, 'cacheHit')), list, d.algorithm === 'least-conn');
          // nginx and ingress-nginx send what found a dead backend on to the next one after the connect
          // timeout: those backends take that traffic too
          const dead = list.filter((e) => silent.has(e.target));
          const alive = list.filter((e) => !silent.has(e.target));
          if (NEXT_UPSTREAM.has(String(d.kind)) && dead.length && alive.length) {
            const retried = dead.reduce((a, e) => a + served * (1 - n(d, 'cacheHit')) * (share.get(id)!.get(e.id) ?? 0), 0);
            const wsum = alive.reduce((a, e) => a + weight(e), 0) || 1;
            for (const e of alive) {
              const f = (retried * weight(e)) / wsum;
              edgeFlow[e.id] += f;
              retriedOn.set(e.id, (retriedOn.get(e.id) ?? 0) + f);
              lam.set(e.target, lam.get(e.target)! + f);
            }
          }
        }
      } else if (r === 'cache') {
        split(served * (1 - n(d, 'hitRate')), healthy);
      } else if (r === 'queue') {
        // consumers pull at their own pace; whatever they cannot take piles up as backlog. A work queue
        // shares one backlog between its consumers; with fan-out every subscription has its own.
        // Core NATS stores nothing: what an offline or slow subscriber can't take right now is gone.
        const stored = !(d.kind === 'nats' && !d.jetstream);
        const bl = stored ? (live[id]?.backlogs ?? {}) : {};
        const lagBy: Record<string, number> = {};
        const m = new Map<string, number>();
        const consumers = kids.filter((e) => !down.has(e.target));
        // a work queue deletes a message only when its consumer succeeds: a failed one comes back after the
        // visibility timeout, up to maxReceives deliveries, then goes to the dead-letter queue
        // a stored stream (Kafka, JetStream) doesn't commit a failed record either: it is retried while its
        // partition waits, then skipped or sent to a dead-letter topic. Core NATS just drops it.
        // (JetStream's MaxDeliver is unlimited by default: a failed message comes back after AckWait until it works)
        const N = !stored ? 1 : d.kind === 'nats' ? Infinity : Math.max(1, Math.round(n(d, 'maxReceives', 1)));
        // (weighted by who really gets the deliveries: a consumer that takes none fails none)
        const failOf = (es: SimEdge[], key: string, w: (e: SimEdge) => number = () => 1) => {
          const tw = es.reduce((a, e) => a + w(e), 0);
          const fails = tw > 0 ? es.reduce((a, e) => a + w(e) * (1 - S[e.target].success), 0) / tw : 0;
          const was = redeliver.get(key);
          const q = it < 3 || was === undefined ? fails : 0.5 * (was + fails);
          redeliver.set(key, q);
          return q;
        };
        // SQS hides a failed message for the visibility timeout (30 s) before it comes back. Running live, those
        // messages are kept by when they come back and how often they were received (see advance): what
        // comes back this second is delivered again, and a message received maxReceiveCount times goes to the
        // DLQ when it would come back. RabbitMQ puts a rejected message back at once, so its redeliveries
        // happen in the same second, as they do in the steady state.
        const sqs = d.kind === 'sqs' && live[id]?.hidden !== undefined ? live[id] : undefined;
        const fresh = served + (sqs?.redelivering ?? 0); // new messages, and failed ones visible again
        const ampOf = (q: number) => (sqs || N <= 1 ? 1 : q >= 1 ? N : Number.isFinite(N) ? (1 - q ** N) / (1 - q) : 1 / (1 - q)); // deliveries per message
        // Kafka hands each partition to one consumer of a group, which works through it in order
        // (loops run over the partitions: held to the field's range whatever the design says)
        const partitions = d.kind === 'kafka' ? Math.min(FIELDS.partitions.max!, Math.max(1, Math.round(n(d, 'partitions', 1)))) : Infinity;
        const perMsgOf = (e: SimEdge) => Math.max(1e-3, svcInfo.get(e.target)?.holdMs ?? S[e.target].latency);
        // a broker that is down delivers nothing: the stored backlog waits for it
        const open = !down.has(id) && st.capacity > 0;
        // consumers can be held to a rate (BullMQ limiter, Celery rate_limit, Lambda max concurrency)
        const limit = n(d, 'pullLimit') > 0 ? n(d, 'pullLimit') : Infinity;
        const alive = (e: SimEdge) => open && !down.has(e.target) && S[e.target].capacity > 0;
        // A group's partitions go to its live members (every pod is one), as evenly as they divide: with more
        // members than partitions the rest sit idle, and a crashed member's partitions move to the others.
        // A work queue has no owners: consumers compete, so a crashed one simply takes nothing.
        const owned = new Map<string, number>();
        const range = new Map<string, [number, number]>(); // partitions [first, first + count) a consumer's members own
        if (!d.fanout && Number.isFinite(partitions)) {
          const mem = consumers.map((e) => (!alive(e) ? 0 : role(e.target) === 'service' ? Math.max(1, Math.round(podsOf(e.target).reps)) : 1));
          const M = mem.reduce((a, b) => a + b, 0);
          const quota = mem.map((m) => (M ? (partitions * m) / M : 0));
          const got = quota.map(Math.floor);
          let rest = partitions - got.reduce((a, b) => a + b, 0);
          for (const i of quota.map((q, i) => i).sort((a, b) => quota[b] - Math.floor(quota[b]) - (quota[a] - Math.floor(quota[a])) || a - b)) if (rest-- > 0) got[i]++;
          let p0 = 0;
          if (M) consumers.forEach((e, i) => {
            owned.set(e.id, got[i]); // (no live member: everything waits)
            range.set(e.id, [p0, got[i]]);
            p0 += got[i];
          });
        }
        // A group's backlog is kept per partition: only the partition's owner reads it, and when ownership moves
        // (a member crashed, joined or left) the partition takes its backlog along, whole, to its new owner.
        const pmode = d.kind === 'kafka' && !d.fanout;
        const pk = (p: number) => `p${p}`;
        const groupShare = (e: SimEdge) => (owned.size ? owned.get(e.id)! / partitions : 1 / consumers.length); // of new messages
        const pullOf = (e: SimEdge, part: number) => {
          // a group never has more in hand than the partitions it owns (Little's law: in hand = rate × time each)
          const partCap = ((d.fanout ? partitions : owned.size ? owned.get(e.id)! : partitions / consumers.length) * 1000) / perMsgOf(e);
          return { pull: !alive(e) ? 0 : Math.min(S[e.target].capacity * 0.95, part, partCap), partCap };
        };
        const lastTake = (e: SimEdge) => edgeTake.get(e.id) ?? (alive(e) ? 1 : 0);
        const qShared = d.fanout ? 0 : failOf(consumers, id, lastTake);
        // work queue: what each consumer takes when they compete for one backlog (max-min fair on what they can pull)
        const fair = new Map<string, number>();
        if (!d.fanout && !owned.size && !pmode) {
          const amp0 = ampOf(qShared);
          let want = (fresh + (bl['*'] ?? 0) / drainSec) * amp0;
          const caps = consumers.map((e) => ({ e, cap: pullOf(e, limit / consumers.length).pull })).sort((a, b) => a.cap - b.cap);
          caps.forEach((c, i) => {
            const t = Math.min(c.cap, want / (caps.length - i));
            fair.set(c.e.id, t);
            want -= t;
          });
        }
        let dlq = 0;
        let worst: { q: number; name: string; amp: number } | undefined;
        let partBound: { cap: number; lat: number } | undefined;
        let lost = 0;
        let finished = 0; // messages per second that leave the queue (done, or dead-lettered)
        let delivered = 0;
        // a subscription whose consumers are offline keeps its offset: its messages wait for it
        for (const e of d.fanout ? kids : consumers) {
          const key = d.fanout ? e.id : '*';
          const [p0, pc] = range.get(e.id) ?? [0, 0];
          let mine = 0;
          if (pmode) for (let p = p0; p < p0 + pc; p++) mine += bl[pk(p)] ?? 0;
          const part = d.fanout ? fresh : fresh * groupShare(e); // new messages
          const waiting = d.fanout ? (bl[key] ?? 0) : pmode ? mine : (bl['*'] ?? 0) * groupShare(e); // messages
          const q = d.fanout || pmode ? failOf([e], `${id}>${e.id}`) : qShared;
          const amp = ampOf(q);
          // consumers that pull work run near, not at, 100%
          const perMsg = perMsgOf(e);
          const { pull, partCap } = pullOf(e, d.fanout ? limit : limit / consumers.length);
          const take = fair.has(e.id) ? fair.get(e.id)! : Math.min(pull, (part + waiting / drainSec) * amp); // deliveries, redeliveries included
          edgeTake.set(e.id, take);
          if (partCap < S[e.target].capacity * 0.95 && take >= pull - 1e-6 && pull > 0 && part + waiting > 0) partBound = { cap: (partBound?.cap ?? 0) + partCap, lat: perMsg };
          finished += take / amp;
          delivered += take;
          if (Number.isFinite(N) && !sqs) dlq += (take / amp) * q ** N;
          if (q > 0.01 && (!worst || q > worst.q)) worst = { q, name: byId.get(e.target)!.data.name as string, amp };
          // in messages: a message is one, however often it is tried (a member works its partitions in
          // proportion to what each has waiting)
          if (stored && pmode) {
            const per = fresh / partitions;
            const ds = pc * per + mine / drainSec;
            for (let p = p0; p < p0 + pc; p++) {
              const lag = per - (ds > 0 ? ((take / amp) * (per + (bl[pk(p)] ?? 0) / drainSec)) / ds : 0);
              if (Math.abs(lag) > 1e-12) lagBy[pk(p)] = lag;
            }
          } else if (stored) lagBy[key] = (lagBy[key] ?? 0) + (fair.size ? 0 : part - take / amp);
          else if (!fair.size) lost += part - take;
          m.set(e.id, 1);
          edgeFlow[e.id] += take;
          lam.set(e.target, lam.get(e.target)! + take);
        }
        if (pmode && !owned.size) for (let p = 0; p < partitions; p++) lagBy[pk(p)] = fresh / partitions; // nobody to read them
        else if (!d.fanout && !consumers.length) {
          if (stored) lagBy['*'] = fresh;
          else lost += served;
        } else if (fair.size) {
          const left = fresh - finished; // competing consumers: what none of them took
          if (stored) lagBy['*'] = left;
          else lost += left;
        }
        share.set(id, m);
        if (last && lost > 0.5) st.notes.push(`Core NATS keeps nothing: ${fmt(lost)} msg/s reach no subscriber (offline or too slow) and are lost. JetStream stores them.`);
        st.dlq = sqs ? (sqs.dlqRate ?? 0) : dlq;
        st.failing = d.fanout || pmode ? (worst?.q ?? 0) : qShared;
        st.delivered = delivered;
        const hiddenN = (sqs?.hidden ?? []).reduce((a, c) => a + c.n, 0);
        if (sqs) st.hidden = hiddenN;
        if (last && worst && d.kind === 'kafka') st.notes.push(`${Math.round(worst.q * 100)}% of ${worst.name}'s records fail: each is retried while its partition waits (${worst.amp.toFixed(1)}x on average)${dlq > 0.05 ? `, then ${fmt(dlq)}/s are skipped or sent to a dead-letter topic` : ''}.`);
        else if (last && worst && !Number.isFinite(N)) st.notes.push(`${Math.round(worst.q * 100)}% of ${worst.name}'s deliveries fail: JetStream redelivers each after AckWait until it works (no dead-letter by default), ${worst.q >= 1 ? 'so nothing ever finishes' : `${(1 / (1 - worst.q)).toFixed(1)}x deliveries per message`}.`);
        else if (last && sqs && (worst || hiddenN > 0.5)) st.notes.push(`${worst ? `${Math.round(worst.q * 100)}% of deliveries fail. ` : ''}A failed message stays hidden for the ${VISIBILITY_SEC} s visibility timeout, then comes back: ${fmt(hiddenN)} are hidden now${st.dlq > 0.05 ? `, and ${fmt(st.dlq)}/s go to the dead-letter queue after ${N} receives` : ''}.`);
        else if (last && worst && worst.amp > 1.01) st.notes.push(`${Math.round(worst.q * 100)}% of deliveries fail: ${d.kind === 'sqs' ? 'those messages come back after the visibility timeout' : 'a rejected message goes straight back on the queue for the next consumer'}, so each is tried ${worst.amp.toFixed(worst.amp < 1.1 ? 2 : 1)}x on average${dlq > 0.05 ? `, and ${fmt(dlq)}/s end in the dead-letter ${d.kind === 'sqs' ? 'queue' : 'exchange'}` : ''}.`);
        else if (last && worst && !stored) st.notes.push(`${Math.round(worst.q * 100)}% of messages fail at ${worst.name} and are gone: core NATS delivers at most once.`);
        if (last && partBound) st.notes.push(`${fmt(partitions)} partition(s): a consumer group works on at most ${fmt(partitions)} messages at once, ${fmtMs(partBound.lat)} each ⇒ ${fmt(partBound.cap)} msg/s. Add partitions (more consumers than partitions sit idle).`);
        if (last && !open && (bl['*'] ?? Math.max(0, ...Object.values(bl))) > 0) st.notes.push('The broker is down: nothing is delivered, stored messages wait for it.');
        if (last && Number.isFinite(limit)) st.notes.push(`Consumers take at most ${fmt(limit)} msg/s: a burst waits here instead of hitting what they call.`);
        const lags = Object.values(lagBy);
        st.lagBy = lagBy;
        st.lag = d.fanout ? Math.max(0, ...lags) : lags.reduce((a, b) => a + b, 0);
        st.backlog = d.fanout ? Math.max(0, ...Object.values(bl)) : Object.values(bl).reduce((a, b) => a + b, 0);
      }
    }

    // ---- backward: latency and success ----
    for (let i = order.length - 1; i >= 0; i--) {
      const id = order[i];
      const d = byId.get(id)!.data;
      const r = role(id);
      const st = S[id];
      const kids = forwardEdges(id);
      const own = ownMs.get(id) ?? 0;
      const here = st.in > 0 ? st.served / st.in : down.has(id) || st.capacity === 0 ? 0 : 1;
      const svc = svcInfo.get(id);
      // the node's own time; failing here (overload, errors, a bad deploy) ends the request before any call
      const ownOk = here * (r === 'external' ? 1 - n(d, 'errorRate') : 1) * (svc ? 1 - svc.newShare * svc.badRate : 1);
      const base = Math.min(own, ownBase.get(id) ?? 0);
      const qs = queuesOf.get(id) ?? [];
      const queuedMs = qs.reduce((a, q) => a + q.wait, 0);
      // the work itself, once the request has its slot (queue waits come first). CPU work is far less
      // variable than an exponential: its spread is the runtime's (cv), so part of it is fixed.
      const shape = workShape.get(id);
      const firm = shape ? Math.min(shape.sMs * Math.max(0, 1 - shape.cv) + shape.poolMs * 0.8 + shape.stretch, Math.max(0, own - base - queuedMs)) : 0; // thread-pool work: cv 0.2
      const work = step(base + firm, Math.max(0, own - base - queuedMs - firm), ownOk);
      let me: Mix = instant;
      const sc = scatterOf.get(id);
      if (sc && qs[0]) {
        // each shard request queues on its node, then runs; the search answers when the slowest one does
        const cv = shape?.cv ?? 0.8;
        const shard = (ms: number) => then(queued(qs[0].c, qs[0].rho, qs[0].wait), step(ms * (1 - cv), ms * cv));
        const index = then(shard(sc.indexMs), fanout(shard(sc.indexMs), sc.replicas)); // the primary acks once every replica has it
        me = then(step(base, 0, ownOk), blend([{ m: fanout(shard(sc.searchMs), sc.k), w: sc.share }, { m: index, w: 1 - sc.share }]));
      } else {
        for (const q of qs) me = then(me, queued(q.c, q.rho, q.wait));
        me = then(me, work);
      }
      let m: Mix = me;
      if (r === 'service') {
        const retries = n(d, 'retries');
        let deps: Mix = instant;
        if (!callsTo.has(id)) {
          const m = new Map<string, { e: SimEdge; k: number; ids: string[] }>();
          for (const e of kids) {
            // (fetches on a miss stay apart from direct calls, and from the misses of another cache)
            const as = (e as SimEdge & { aside?: { of: string } }).aside;
            const tk = as ? `${e.target}>aside>${byEdge.get(as.of)?.target}` : e.target;
            const x = m.get(tk);
            if (x && hop.get(x.e.id) === hop.get(e.id)) {
              x.k += calls(e);
              x.ids.push(e.id);
            } else m.set(x ? e.id : tk, { e, k: calls(e), ids: [e.id] });
          }
          callsTo.set(id, [...m.values()]);
        }
        const T = svc!.timeoutMs;
        // Calls a served request makes are counted from when it got its slot. A request that queued past
        // its deadline makes none in reality too, but feeding that back into pool sizes makes the passes
        // swing between "everyone times out" and "nobody does"; it only shows in the tracer's waterfalls.
        // `count` units in a row after `pre`: what they add up to, and how many calls get made. Unit i runs
        // only if the ones before it worked and the deadline has not passed, so the number made falls along
        // the row: counted one by one for the first few, then in blocks, halved wherever the count drops
        // inside one (around the deadline). When the whole row ends well, all of them.
        const inRow = (pre: Mix, unit: Mix, count: number, each: (p: Mix) => number) => {
          const sum = repeat(unit, count);
          const first = each(pre);
          const endsWell = then(pre, sum).reduce((a, c) => a + (c.ok && c.f + 20 * c.v < T ? c.p : 0), 0);
          if (count <= 1 || endsWell >= 1 - 1e-9) return { sum, made: count * first };
          const whole = Math.floor(count);
          let made = 0;
          let cur = pre;
          let at = 0;
          let s0 = first;
          for (; at < Math.min(whole, 8); at++) {
            if (at > 0) s0 = each(cur);
            made += s0;
            if (s0 < 1e-9) return { sum, made };
            cur = then(cur, unit);
          }
          // calls at..at+len-1, given the state before call `at` and its chance s0
          const span = (from: Mix, s0: number, len: number): { made: number; end: Mix; s1: number } => {
            const end = then(from, repeat(unit, len));
            const s1 = each(end);
            if (len === 1) return { made: s0, end, s1 };
            if (Math.abs(s0 - s1) <= 0.02 || s0 < 1e-9) return { made: (len * (s0 + s1)) / 2, end, s1 };
            const h = Math.floor(len / 2);
            const a = span(from, s0, h);
            const b = span(a.end, a.s1, len - h);
            return { made: a.made + b.made, end: b.end, s1: b.s1 };
          };
          s0 = each(cur);
          if (at < whole && s0 >= 1e-9) {
            const rest = span(cur, s0, whole - at);
            made += rest.made;
            s0 = rest.s1;
          }
          return { sum, made: made + (count - whole) * s0 };
        };
        const cq = connOf.get(id);
        let connPaid = 0; // time spent waiting for connections, per request
        const attemptOf = (e: SimEdge) => {
          const fail = cq?.fail ?? 0;
          const wait = cq && cq.db === e.target && cq.waitMs > 1e-3 ? queued(cq.c, cq.rho, cq.waitMs) : instant;
          const getConn = cq && cq.db === e.target && fail > 0 ? blend([{ m: wait, w: 1 - fail }, { m: step(T, 0, 0), w: fail }]) : wait;
          return { getConn, a: getConn === instant ? edgeMix(e) : then(getConn, edgeMix(e)) };
        };
        // Cache-aside: every lookup is a hit, or a miss followed by the app's own fetch from the source. The
        // fetch wires ride inside their lookup (in a row, or the whole lookup-then-fetch in parallel), and
        // count the fetches the lookups that got made lead to.
        const entries = callsTo.get(id)!;
        const asideOf = (e: SimEdge) => (e as SimEdge & { aside?: { of: string; miss: number; share: number } }).aside;
        const cacheOf = (e: SimEdge) => byEdge.get(asideOf(e)!.of)!.target;
        const lookups = new Map<string, number>(); // per cache: lookups a request makes
        for (const x of entries) if (!asideOf(x.e)) lookups.set(x.e.target, (lookups.get(x.e.target) ?? 0) + x.k);
        const onMiss = new Map<string, { m: Mix; w: number; t: string }[]>();
        const missOf = new Map<string, number>();
        for (const x of entries) {
          const as = asideOf(x.e);
          if (!as || x.k <= 0 || !(as.miss > 0) || !(as.share > 0)) continue;
          const c = cacheOf(x.e);
          const per = x.k / Math.max(1e-9, (lookups.get(c) ?? 0) * as.miss); // calls to this source per miss
          missOf.set(c, as.miss);
          onMiss.set(c, [...(onMiss.get(c) ?? []), { m: repeat(retry(attemptOf(x.e).a, retries), per / Math.min(1, as.share)), w: Math.min(1, as.share), t: x.e.target }]);
        }
        // Parallel lookups whose misses fetch from one pooled database share its connections: j misses in all
        // (each cache's lookups miss independently) fetch in waves of the pool's size after the lookups
        const waved = new Set<string>(); // caches handled here
        if (d.parallel) {
          const byDb = new Map<string, { c: string; K: number; m: number; look: Mix; fetch: Mix }[]>();
          for (const x of entries) {
            const br = asideOf(x.e) || x.k <= 0 ? undefined : onMiss.get(x.e.target);
            if (!br || br.length !== 1 || br[0].w < 0.999 || !isPooledDb(br[0].t) || !Number.isFinite(lanesOf(id)[br[0].t] ?? Infinity)) continue;
            const K = Math.round(x.k);
            byDb.set(br[0].t, [...(byDb.get(br[0].t) ?? []), { c: x.e.target, K, m: missOf.get(x.e.target)!, look: fanout(retry(attemptOf(x.e).a, retries), K), fetch: br[0].m }]);
          }
          // the service's own queries to that database hold its connections too (they start at once; here they
          // wait with the lookups, which are short)
          for (const x of entries) if (!asideOf(x.e) && x.k > 0 && byDb.has(x.e.target)) byDb.get(x.e.target)!.push({ c: x.e.target, K: Math.round(x.k), m: 1, look: instant, fetch: retry(attemptOf(x.e).a, retries) });
          for (const [db, list] of byDb) {
            const L = lanesOf(id)[db];
            const total = list.reduce((s, x) => s + x.K, 0);
            if (total <= L || total > 64) continue;
            let pmf = [1];
            for (const x of list) {
              const next = new Array(pmf.length + x.K).fill(0);
              let c = 1; // K choose j
              for (let j = 0; j <= x.K; j++) {
                if (j > 0) c = (c * (x.K - j + 1)) / j;
                const pj = c * x.m ** j * (1 - x.m) ** (x.K - j);
                pmf.forEach((p, i) => (next[i + j] += p * pj));
              }
              pmf = next;
            }
            const fetch = blend(list.map((x) => ({ m: x.fetch, w: x.K * x.m })));
            const look = list.slice(1).reduce((acc, x) => both(acc, x.look), list[0].look);
            const parts: { m: Mix; w: number }[] = [];
            pmf.forEach((w, j) => {
              if (w < 1e-6) return;
              const waves = Math.floor(j / L);
              const tail = j - waves * L;
              parts.push({ m: then(look, then(repeat(fanout(fetch, L), waves), tail > 0 ? fanout(fetch, tail) : instant)), w });
            });
            deps = both(deps, blend(parts));
            for (const x of list) waved.add(x.c);
          }
        }
        const lookupMade = new Map<string, number>();
        const lookupPre = new Map<string, Mix>();
        for (const { e, k, ids } of [...entries.filter((x) => !asideOf(x.e)), ...entries.filter((x) => asideOf(x.e))]) {
          const { getConn, a } = attemptOf(e);
          const branch = onMiss.get(e.target);
          const fetch = branch ? blend([...branch, { m: instant, w: Math.max(0, 1 - branch.reduce((t, b) => t + b.w, 0)) }]) : undefined;
          const one = fetch ? then(retry(a, retries), blend([{ m: instant, w: 1 - missOf.get(e.target)! }, { m: fetch, w: missOf.get(e.target)! }])) : retry(a, retries); // a retry starts after the failed attempt came back
          if (k <= 0) continue;
          const each = (p: Mix) => attempts(p, a, retries, T);
          const as = asideOf(e);
          if (fetch) lookupPre.set(e.target, d.parallel ? work : then(work, deps));
          if (isPooledDb(e.target) && here > 0) {
            // who gets as far as these queries, and how much of the deadline is gone by then (a fetch starts
            // when its lookup came back)
            const pre = as ? then(lookupPre.get(cacheOf(e)) ?? work, retry(attemptOf(byEdge.get(as.of)!).a, retries)) : d.parallel ? work : then(work, deps);
            const inTime = deadline(pre, T).filter((c) => c.ok);
            const reach = inTime.reduce((t, c) => t + c.p, 0);
            dbPrefix.set(`${id}>${e.target}`, { reach: Math.min(1, reach / here), spent: reach > 0 ? mean(inTime) : T });
          }
          let made: number;
          if (as) {
            // a fetch follows a lookup that worked and missed, and is retried on its own when it fails
            const lk = attemptOf(byEdge.get(as.of)!).a;
            const f = 1 - okShare(a);
            const tries = f >= 1 ? 1 + retries : (1 - f ** (1 + retries)) / (1 - f);
            // ...and only when the lookup came back, and the try starts, before the deadline
            const back = then(lookupPre.get(cacheOf(e)) ?? work, retry(lk, retries));
            const all = attempts(back, a, retries, Infinity);
            const inTime = all > 0 ? attempts(back, a, retries, T) / all : 0;
            made = (lookupMade.get(cacheOf(e)) ?? 0) * okShare(lk) * (k / Math.max(1e-9, lookups.get(cacheOf(e)) ?? 0)) * tries * inTime;
          } else if (!d.parallel) {
            const row = inRow(then(work, deps), one, k, each);
            made = row.made;
            deps = then(deps, row.sum);
          } else {
            // parallel queries still need a connection each: more than the pool holds go in waves
            const lanes = lanesOf(id)[e.target] ?? Infinity;
            if (waved.has(e.target)) made = k * each(work); // (its latency is in the shared waves above)
            else if (k > lanes) {
              const waves = Math.floor(k / lanes);
              const wave = fanout(one, lanes);
              const tail = k - waves * lanes;
              const row = inRow(work, wave, waves, (p) => lanes * each(p));
              made = row.made + tail * each(then(work, row.sum));
              deps = both(deps, then(row.sum, fanout(one, tail)));
            } else {
              made = k * each(work);
              deps = both(deps, fanout(one, k));
            }
          }
          if (fetch) lookupMade.set(e.target, (lookupMade.get(e.target) ?? 0) + made);
          if (getConn !== instant) connPaid += made * mean(getConn);
          // per served request (requests turned away here made no calls)
          const perServed = here > 0 ? made / here : 0;
          for (const eid of ids) {
            const now = (perServed * calls(byEdge.get(eid)!)) / k;
            const prev = attemptsOf.get(eid);
            // calls made and the latency they cause feed each other (a saturated callee makes callers time out
            // and skip later calls, which unloads it): halve the step each time the count turns back, so a
            // swing settles where the two balance
            const delta = prev === undefined ? 0 : now - prev;
            const swing = attemptsSwing.get(eid) ?? { step: 0.5, last: 0 };
            if (it >= 3 && delta * swing.last < 0) swing.step = Math.max(0.03, swing.step / 2);
            swing.last = delta;
            attemptsSwing.set(eid, swing);
            attemptsOf.set(eid, prev === undefined || it < 3 ? now : prev + swing.step * delta);
          }
        }
        // what a request holds a slot for: its calls, but never past the timeout (the caller gave up). A dead
        // service keeps the figure from when it was alive: its own death calming things down doesn't heal it.
        // (waits for a pooled connection are left out: the pool solve already moves slot time with the database
        // wait, and counting the queue in front of the pool twice makes slots and pool chase each other)
        if (st.limit !== 'memory' && st.limit !== 'heap') depMeanOf.set(id, Math.max(0, mean(deadline(deps, svc!.timeoutMs)) - connPaid));
        const all = then(me, deps);
        m = deadline(all, svc!.timeoutMs);
        const late = okShare(all) - okShare(m);
        const atLeast = lowest(all.filter((c) => c.ok));
        if (last && late > 0.01) st.notes.push(`Requests need ~${fmtMs(mean(all.filter((c) => c.ok)))} on average${atLeast > 1 && Number.isFinite(atLeast) ? ` (at least ${fmtMs(atLeast)})` : ''}, timeout is ${fmtMs(svc!.timeoutMs)}: ${Math.round(late * 100)}% time out.`);
      } else if (r === 'source') {
        // a client's view: averaged over everything it sends
        const parts = branches(kids.map((e) => ({ e, w: edgeFlow[e.id] })));
        m = parts.length ? blend(parts) : instant;
      } else if (r === 'router' || r === 'cache') {
        const sh = share.get(id) ?? new Map<string, number>();
        const pass = r === 'router' ? 1 - n(d, 'cacheHit') : 1 - n(d, 'hitRate');
        // a proxy gives up on an upstream after its connect timeout (nothing answers on a dead machine) or its
        // read timeout, and answers 504 itself
        // nginx and ingress-nginx retry the next server of the same upstream after a connect timeout
        // (proxy_next_upstream); routes by path are different upstreams, so there is nothing to retry on
        const T = r === 'router' ? PROXY_MS[String(d.kind)] : undefined;
        const all = branches(kids.map((e) => ({ e, w: sh.get(e.id) ?? 0 })));
        const answering = all.filter((b) => !silent.has(b.e.target));
        const retryOn = T && NEXT_UPSTREAM.has(String(d.kind)) && d.algorithm !== 'path' && answering.length ? blend(answering.map((b) => ({ ...b, m: deadline(b.m, T[1]) }))) : undefined;
        const onward = all.map((b) => (!T ? b : { ...b, m: silent.has(b.e.target) ? (retryOn ? shift(retryOn, T[0]) : deadline(b.m, T[0])) : deadline(b.m, T[1]) }));
        // a leaf answers by itself; with every target down, misses fail
        const miss = !kids.length ? instant : onward.length ? blend(onward) : step(0, 0, 0);
        m = then(me, blend([{ m: instant, w: 1 - pass }, { m: miss, w: pass }]));
      }
      // nothing there to run it (down, crashed, every pod restarting): refused at once, no queue to wait in.
      // On a dead machine nothing answers at all: the call fails only when the caller's deadline runs out
      if (silent.has(id)) m = step(NO_ANSWER_MS, 0, 0);
      else if (down.has(id) || st.limit === 'down' || st.limit === 'memory' || st.limit === 'heap') m = step(1, 0, 0);
      const prev = mixOf.get(id);
      const damped = it < 3 || !prev ? m : blend([{ m: prev, w: 0.5 }, { m, w: 0.5 }]);
      mixOf.set(id, damped);
      st.latency = mean(damped);
      st.success = okShare(damped);
      st.own = own;
      st.inflight = (st.served * st.latency) / 1000;
    }
    const now = order.flatMap((id) => [S[id].in, S[id].served, S[id].latency, S[id].success, Number.isFinite(S[id].capacity) ? S[id].capacity : -1]);
    const limits = order.map((id) => S[id].limit).join();
    const still = it >= 6 && limits === beforeLimits && now.every((v, i) => Math.abs(v - before[i]) <= 1e-5 * Math.max(1, Math.abs(v)));
    before = now;
    beforeLimits = limits;
    // the notes pass must land where the passes before it settled; if it tipped something over (a pod
    // crossing its memory limit), keep going
    if (last && (still || it === ITERATIONS - 1)) break;
    settled = still;
  }

  // moods, group bars, totals
  for (const x of g.nodes) {
    const st = S[x.id];
    const r = role(x.id);
    st.mood = down.has(x.id) || st.limit === 'memory' || st.limit === 'heap' || st.limit === 'down' ? 'dead' : st.in <= 0 ? 'idle' : st.util < 0.6 ? 'chill' : st.util < 0.85 ? 'busy' : st.util <= 1.0001 ? 'sweaty' : 'fire';
    if (r === 'source') st.mood = st.in > 0 ? (st.success > 0.99 ? 'chill' : st.success > 0.9 ? 'sweaty' : 'fire') : 'idle';
    if (looped.has(x.id)) st.notes.push('Part of a loop: traffic on the edge that closes the loop is ignored.');
    for (const c of connects.get(x.id) ?? []) {
      const db = String(byId.get(c.db)!.data.name);
      if (x.data.runtime === 'go') st.notes.push(`database/sql keeps only 2 idle connections per pool: with ~${fmt(c.inflight, 1)} queries in flight per pod, ${fmt(c.share * 100)}% of queries to ${db} open a new connection (+${fmtMs(c.ms)} of handshakes each). Turn on Reuse DB connections (SetMaxIdleConns).`);
      else st.notes.push(`Connects to ${db} on every request (${x.data.runtime === 'django' ? "Django's CONN_MAX_AGE = 0" : 'php-fpm without persistent connections'}): +${fmtMs(c.ms)} of TCP, startup and auth each time, and a new backend on the database. Turn on Reuse DB connections.`);
    }
    if (role(x.id) === 'database' && (connectRate.get(x.id) ?? 0) > 0.5) {
      const rate = connectRate.get(x.id)!;
      const share = (rate * (CONNECT_CPU_MS[String(x.data.kind)] ?? 0)) / 1000 / Math.max(1e-9, st.cpu ?? 0);
      st.notes.push(`${fmt(rate)} new connections a second: ${x.data.kind === 'postgres' ? 'Postgres forks a backend process for each' : 'MySQL starts a thread and authenticates each'}, ${fmt(share * 100)}% of its CPU. Reuse connections, or put ${x.data.kind === 'postgres' ? 'PgBouncer' : 'ProxySQL'} in front.`);
    }
    if (down.has(x.id) && role(x.id) !== 'group' && st.in > 0 && notReady(x.id)) st.notes.push('Its node has been NotReady for over 40 s: Kubernetes took its pods out of the Service endpoints, so calls are refused at once. They are evicted after 5 minutes.');
    if (silent.has(x.id) && role(x.id) !== 'group' && st.in > 0) st.notes.push('Its machine is down, so nothing answers (no RST): every caller waits out its own timeout, holding a thread or connection meanwhile. Short connect timeouts and a circuit breaker stop it spreading.');
    st.silent = silent.has(x.id) || undefined;
    // a queue only keeps up if work arrives slower than it leaves: any steady lag grows without end
    if (r === 'queue' && (st.lag ?? 0) > Math.max(1e-6, 0.01 * st.in)) st.notes.push(`Consumers are too slow: backlog grows ${fmt(st.lag!, st.lag! < 10 ? 2 : 0)} msg/s (${fmt(st.lag! * 3600)} an hour).`);
  }
  const groups: Record<string, GroupStats> = {};
  for (const x of g.nodes) {
    if (role(x.id) !== 'group') continue;
    let mem = 0;
    for (const [id, h] of hostOf) if (h === x.id) mem += memOnHost(id);
    groups[x.id] = { cpu: groupCpu.get(x.id) ?? 0, cpuCap: n(x.data, 'vCPU'), mem, memCap: n(x.data, 'ramGB') * 1024, contention: contention.get(x.id) ?? 1, down: down.has(x.id) };
  }
  const edgeStats: SimResult['edges'] = {};
  for (const e of g.edges) edgeStats[e.id] = { rps: edgeFlow[e.id] ?? 0, ok: S[e.target]?.success ?? 1, hopMs: hop.get(e.id) ?? 0, connect: wires.get(e.id), retried: retriedOn.get(e.id) };
  // a cache's onward wire shows the fetches its callers made on a miss
  for (const e of g.edges as (SimEdge & { via?: string })[]) {
    if (!e.via) continue;
    const w = (edgeStats[e.via] ??= { rps: 0, ok: S[e.target]?.success ?? 1, hopMs: e.id in edgeStats ? edgeStats[e.id].hopMs : 0 });
    w.rps += edgeStats[e.id].rps;
  }

  let tin = 0;
  let tok = 0;
  let tlat = 0;
  for (const x of g.nodes) {
    if (role(x.id) !== 'source') continue;
    const st = S[x.id];
    tin += st.in;
    tok += st.in * st.success;
    tlat += st.in * st.latency;
  }
  let bottleneck: Totals['bottleneck'];
  for (const x of g.nodes) {
    const st = S[x.id];
    const r = role(x.id);
    if (r === 'source' || r === 'group' || st.in <= 0) continue;
    if (!bottleneck || st.util > bottleneck.util) bottleneck = { id: x.id, name: x.data.name, limit: st.limit, util: st.util };
  }
  return {
    nodes: S,
    edges: edgeStats,
    groups,
    total: { in: tin, ok: tok, errorRate: tin > 0 ? 1 - tok / tin : 0, latency: tin > 0 ? tlat / tin : 0, inflight: (tin * (tin > 0 ? tlat / tin : 0)) / 1000, bottleneck },
  };
}

/** Move the clock forward dt seconds: autoscaling, rollouts, queue backlog. Returns new live state. */
export function advance(g: Graph, live: Live, res: SimResult, dt: number): Live {
  const next: Live = structuredClone(live);
  // how long each k8s node has been dead (itself, or the zone it is in)
  const byIdA = new Map(g.nodes.map((x) => [x.id, x]));
  for (const x of g.nodes) {
    if (x.data.kind !== 'k8s-node') continue;
    let dead = !!x.data.down;
    for (let p = x.parentId, i = 0; p && !dead && i < 50; p = byIdA.get(p)?.parentId, i++) dead = !!byIdA.get(p)?.data.down;
    const lv = (next[x.id] ??= {});
    if (dead) lv.deadFor = (lv.deadFor ?? 0) + dt;
    else delete lv.deadFor;
  }
  // the scheduler: rollout pods and new HPA pods start only where their requests fit (see placement)
  const fitsWith = (id: string, lv: Live[string]) => placement(g, { ...next, [id]: lv }).get(id);
  for (const x of g.nodes) {
    const d = x.data;
    const kind = KIND[d.kind];
    if (!kind) continue;
    const st = res.nodes[x.id];
    const lv = (next[x.id] ??= {});
    if (kind.role === 'queue' && st) {
      const bl = (lv.backlogs ??= {});
      for (const [k, lag] of Object.entries(st.lagBy ?? {})) bl[k] = Math.max(0, (bl[k] ?? 0) + lag * dt);
      // Backlog kept the way the design used to read the queue (fan-out turned on or off, partitions or
      // consumers changed) moves to the way it is read now. Subscriptions each hold the whole log behind their
      // own offset, so theirs overlap and the furthest behind counts; a group's partitions and a work queue's
      // backlog are disjoint and add up.
      const group = d.kind === 'kafka' && !d.fanout;
      const P = group ? Math.min(FIELDS.partitions.max!, Math.max(1, Math.round(n(d, 'partitions', 1)))) : 0;
      const subs = new Set(g.edges.filter((e) => e.source === x.id).map((e) => e.id));
      const part = (k: string) => /^p(\d+)$/.exec(k)?.[1];
      const wanted = (k: string) => (d.fanout ? subs.has(k) : group ? part(k) !== undefined && Number(part(k)) < P : k === '*');
      const stray = Object.keys(bl).filter((k) => !wanted(k));
      if (stray.length) {
        let overlap = 0;
        let disjoint = 0;
        for (const k of stray) {
          const p = part(k);
          if (group && p !== undefined) bl[`p${Number(p) % P}`] = (bl[`p${Number(p) % P}`] ?? 0) + bl[k]; // fewer partitions now
          else if (p !== undefined || k === '*') disjoint += bl[k];
          else if (!d.fanout) overlap = Math.max(overlap, bl[k]); // (a removed subscription's offset just goes away)
          delete bl[k];
        }
        const total = overlap + disjoint;
        if (total > 0) {
          if (d.fanout) for (const s of subs) bl[s] = Math.max(bl[s] ?? 0, total);
          else if (group) for (let i = 0; i < P; i++) bl[`p${i}`] = (bl[`p${i}`] ?? 0) + total / P;
          else bl['*'] = (bl['*'] ?? 0) + total;
        }
      }
      const v = Object.values(bl);
      lv.backlog = d.fanout ? Math.max(0, ...v) : v.reduce((a, b) => a + b, 0);
      if (d.kind === 'sqs' && !d.fanout) {
        // failed deliveries hide for the visibility timeout; when one comes back it is delivered again, or,
        // received maxReceiveCount times already, moved to the dead-letter queue
        // (a message is judged when it is delivered: what came back last tick was delivered in this one)
        lv.hidden ??= [];
        if (dt > 0) {
          const N = Math.max(1, Math.round(n(d, 'maxReceives', 1)));
          const q = st.failing ?? 0;
          // the deliveries made this tick go to messages that came back first (keeping how often each was
          // received); what is left of them were first deliveries. Ones nobody took stay visible, counts kept
          let budget = (st.delivered ?? 0) * dt;
          const delivered: { n: number; k: number }[] = [];
          const waiting: { n: number; k: number }[] = [];
          for (const c of lv.back ?? []) {
            const take = Math.min(c.n, budget);
            budget -= take;
            if (take > 1e-9) delivered.push({ n: take, k: c.k });
            if (c.n - take > 1e-9) waiting.push({ n: c.n - take, k: c.k });
          }
          const first = Math.max(0, budget);
          const due = lv.hidden.map((c) => ({ ...c, left: c.left - dt }));
          lv.hidden = due.filter((c) => c.left > 0);
          lv.back = waiting;
          let dead = 0;
          for (const c of due) {
            if (c.left > 0) continue;
            if (c.k >= N) dead += c.n;
            else lv.back.push({ n: c.n, k: c.k });
          }
          for (const c of delivered) if (c.n * q > 1e-6) lv.hidden.push({ left: VISIBILITY_SEC, n: c.n * q, k: c.k + 1 });
          if (first * q > 1e-6) lv.hidden.push({ left: VISIBILITY_SEC, n: first * q, k: 1 });
          lv.redelivering = lv.back.reduce((a, c) => a + c.n, 0) / dt;
          lv.dlqRate = dead / dt;
        }
      }
    }
    if (kind.role !== 'service') continue;
    const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
    const reps = lv.replicas ?? n(d, 'replicas', 1);
    if (lv.deploy) {
      // the scheduler places a pod only where its memory request fits (request = limit when only a limit is
      // set): extra rollout pods that don't fit stay Pending, and the rollout waits for them
      // (a rolling update with nothing allowed unavailable, the default for one replica, can't start
      // either: it needs room for the surge pod first)
      const dep = lv.deploy;
      // (pods already Pending use up maxUnavailable: the rollout may take down only what is left of it)
      if (dep.strategy === 'rolling' && !(dep.batch! > 0) && !dep.rolledBack) {
        const plan = rollingPlan(reps);
        const got = fitsWith(x.id, lv);
        dep.batch = got ? Math.min(plan.surge, got.extra) + Math.max(0, plan.unavail - Math.max(0, reps - got.reps)) : plan.surge + plan.unavail;
      }
      const gated = dep.strategy === 'blue-green' || dep.strategy === 'canary' || (dep.strategy === 'rolling' && (rollingPlan(reps).unavail === 0 || dep.batch === 0));
      if (!dep.rolledBack && gated) {
        const at = (t: number) => ({ ...dep, t, stuck: false });
        const want = (t: number) => deployPhase(at(t), reps, rt.startupSec).extraPods;
        const t1 = want(dep.t + dt) >= want(dep.t) ? dep.t + dt : dep.t;
        const got = fitsWith(x.id, { ...lv, deploy: at(t1) });
        dep.stuck = !!got && got.extra < want(t1);
      } else delete dep.stuck;
      if (!dep.stuck) dep.t += dt;
      if (dep.strategy === 'canary' && dep.badRate > 0 && !dep.rolledBack && dep.t >= rt.startupSec + 15) {
        dep.rolledBack = true; // canary analysis caught it; the canary pod goes away
        if (lv.cold?.length) lv.cold = lv.cold.sort((a, b) => b - a).slice(0, -1);
      }
      if (!dep.rolledBack) for (let i = podsReady(dep.strategy, dep.t - dt, dep.t, reps, rt.startupSec, dep.batch); i > 0; i--) (lv.cold ??= []).push(0);
      // (a Deployment is complete only when all its replicas are updated and available: Pending ones keep it open)
      dep.waiting = dep.strategy === 'rolling' && (fitsWith(x.id, lv)?.pending ?? 0) > 0 ? true : undefined;
      if (dep.t >= deployDuration(dep.strategy, reps, rt.startupSec, dep.batch) && !dep.waiting) {
        if (dep.badRate > 0 && !dep.rolledBack) dep.done = true; // bad version is live everywhere until you roll back
        else delete lv.deploy;
      }
    }
    // JIT warm-up runs on real requests: a pod with little traffic stays cold longer
    if (lv.cold) {
      const podRps = st && reps > 0 ? st.served / reps : 0;
      lv.cold = lv.cold.map((a) => a + dt * Math.min(1, podRps / 100)).filter((a) => warmFactor(rt, a) < 0.99);
      if (lv.cold.length > reps) lv.cold = lv.cold.sort((a, b) => a - b).slice(0, reps);
      if (!lv.cold.length) delete lv.cold;
    }
    // .NET thread pool under sync-over-async: starts where steady traffic left it, then injects slowly
    if (rt.id === 'dotnet' && d.syncOverAsync && st) {
      const pc = Math.max(1, Math.ceil(n(d, 'vCPU', 1)));
      if (lv.poolThreads === undefined) lv.poolThreads = Math.ceil((st.inflight / Math.max(1, reps)) * 1.1) + pc;
      else if (st.limit === 'threads' && st.in > st.capacity * 1.001) {
        let budget = dt * 1000; // ms
        let t = lv.poolThreads;
        while (budget > 0 && t < 32767) {
          const delay = Math.min(250, 25 * Math.max(1, Math.floor((t - pc) / pc))); // blocking compensation: slower as it grows
          budget -= delay;
          t++;
        }
        lv.poolThreads = t;
      } else if (st.util < 0.5 && lv.poolThreads > pc) lv.poolThreads = Math.max(pc, lv.poolThreads - dt / 2); // idle threads retire
    } else delete lv.poolThreads;
    if (!d.autoscale) {
      delete lv.replicas;
      delete lv.pending;
      continue;
    }
    // HPA: desired = ceil(current * utilization / target), 10% tolerance, pods need startup time,
    // scale down only after load stays low for a while (real default: 300 s; shortened here)
    lv.replicas = reps;
    lv.pending = (lv.pending ?? []).map((t) => t - dt);
    // a started pod joins only if the scheduler found it a place; the rest stay Pending
    let nowReady = lv.pending.filter((t) => t <= 0).length;
    const fit = nowReady > 0 ? fitsWith(x.id, { ...lv, replicas: lv.replicas + nowReady }) : undefined;
    if (fit) nowReady = Math.max(0, Math.min(nowReady, fit.reps - lv.replicas));
    for (let i = 0, k = lv.pending.filter((t) => t <= 0).length - nowReady; i < lv.pending.length && k > 0; i++) if (lv.pending[i] <= 0) {
      lv.pending[i] = 1e-9; // still Pending: try again next tick
      k--;
    }
    lv.replicas += nowReady;
    if (rt.warmSec > 0) for (let i = 0; i < nowReady; i++) (lv.cold ??= []).push(0);
    lv.pending = lv.pending.filter((t) => t > 0);
    const floorPods = n(d, 'minReplicas', 1);
    for (let i = lv.replicas + lv.pending.length; i < floorPods; i++) lv.pending.push(rt.startupSec); // below the minimum: start pods now
    lv.sinceScale = (lv.sinceScale ?? 0) + dt;
    if (lv.sinceScale < 15 || !st) continue;
    lv.sinceScale = 0;
    // utilization against the CPU request, not against the cores the runtime can use: a single event loop
    // on 4 vCPU never shows more than 25%
    const util = st.cpuReq ? (st.cpu ?? 0) / st.cpuReq : 0;
    const ratio = util / (n(d, 'targetCpu', 70) / 100);
    const min = n(d, 'minReplicas', 1);
    const max = Math.max(min, n(d, 'maxReplicas', 10));
    const desired = Math.min(max, Math.max(min, Math.ceil(lv.replicas * ratio)));
    const total = lv.replicas + lv.pending.length;
    if (lv.replicas > max) {
      // above maxReplicas the controller scales to max at once, before it looks at any metric
      if (lv.cold) lv.cold = lv.cold.sort((a, b) => b - a).slice(0, Math.max(0, lv.cold.length - (lv.replicas - max)));
      lv.replicas = max;
      lv.pending = [];
    } else if (Math.abs(ratio - 1) <= 0.1 && lv.replicas >= min) {
      lv.lowFor = 0;
    } else if (desired > total) {
      for (let i = total; i < desired; i++) lv.pending.push(rt.startupSec);
      lv.lowFor = 0;
    } else if (desired < lv.replicas) {
      lv.lowFor = (lv.lowFor ?? 0) + 15;
      if (lv.lowFor >= 60) {
        if (lv.cold) lv.cold = lv.cold.sort((a, b) => b - a).slice(0, Math.max(0, lv.cold.length - (lv.replicas - desired))); // newest pods go first
        lv.replicas = desired;
      }
    }
  }
  return next;
}

/** Most traffic the design takes with <1% errors and <1 s latency (saturation), and with every node under 70% (planning). */
const sources = (g: Graph) => g.nodes.reduce((s, x) => s + (KIND[x.data.kind]?.role === 'source' && !x.data.down ? n(x.data, 'rps') : 0), 0);
// assume autoscalers have finished scaling out
// capacity is the steady state, every redelivery included: no SQS messages mid-way through their timeout
function steadyLive(live: Live): Live {
  const out: Live = structuredClone(live);
  for (const id in out) {
    delete out[id].hidden;
    delete out[id].redelivering;
    delete out[id].back;
    delete out[id].dlqRate;
  }
  return out;
}
function scaledOut(g: Graph, live: Live): Live {
  const scaled: Live = structuredClone(live);
  // Only where the HPA can get there. It scales on CPU against the request, so what counts is the CPU a pod
  // burns when it serves all it can: a process that can't use its cores, or that is held up by a blocked
  // loop, its slots or a pool before its CPU fills, never reaches the target. (CPU per request from how it
  // runs now, times what it can serve.)
  const now = simulate(g, { live: steadyLive(live) }).nodes;
  for (const x of g.nodes) {
    const d = x.data;
    if (!d.autoscale) continue;
    const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
    const vcpu = n(d, 'vCPU', 1);
    const usable = rt.allCores || (rt.model === 'event-loop' && n(d, 'cryptoMs') > 0) ? vcpu : Math.min(vcpu, Math.max(1, n(d, 'workers', 1)));
    const st = now[x.id];
    const atCap = st && st.served > 0 && (st.cpuReq ?? 0) > 0 && Number.isFinite(st.capacity) ? ((st.cpu ?? 0) / st.served) * st.capacity / st.cpuReq! : usable / vcpu;
    const [min, max] = [n(d, 'minReplicas', 1), Math.max(n(d, 'minReplicas', 1), n(d, 'maxReplicas', 10))];
    (scaled[x.id] ??= {}).replicas = Math.min(usable / vcpu, atCap) > (n(d, 'targetCpu', 70) / 100) * 1.1 ? max : Math.min(max, Math.max(min, live[x.id]?.replicas ?? n(d, 'replicas', 1)));
  }
  return steadyLive(scaled);
}
/** Largest traffic multiplier that still passes `ok`. */
function search(g: Graph, live: Live, base: number, ok: (r: SimResult) => boolean) {
  let lo = 0;
  let hi = 1;
  while (ok(simulate(g, { scale: hi, live })) && hi < 1e7 / base) hi *= 2;
  for (let i = 0; i < 24; i++) {
    const mid = (lo + hi) / 2;
    if (ok(simulate(g, { scale: mid, live }))) lo = mid;
    else hi = mid;
  }
  return lo;
}
// "Healthy" is judged against the system at near-zero load: errors may rise 1 point over the normal
// rate (a payment API that fails 0.5% of the time is not overload), latency may reach 1 s or twice
// normal (an LLM call takes seconds even when idle). A system that is broken when idle never passes.
function healthyFor(g: Graph, live: Live) {
  const idle = simulate(g, { scale: 1e-3, live }).total;
  const maxErr = Math.min(idle.errorRate, 0.05) + 0.01;
  const maxLatency = Math.max(1000, idle.latency * 2);
  return (r: SimResult) => r.total.errorRate <= maxErr && r.total.latency < maxLatency;
}
// work handed to a queue: a backlog that grows forever, or jobs that end in the dead-letter queue, is not a
// load the system can keep up with, even while every request gets its 202
const keepsUp = (r: SimResult) => Object.values(r.nodes).every((s) => (s.lag ?? 0) <= Math.max(1e-6, 0.01 * s.in) && (s.dlq ?? 0) <= Math.max(1e-6, 0.01 * s.in));
const atBreak = (g: Graph, live: Live, sat: number) => simulate(g, { scale: sat * 1.05 + 1e-9, live });

export function findMax(g: Graph, live: Live = {}) {
  const base = sources(g);
  if (base <= 0) return null;
  const scaled = scaledOut(g, live);
  const healthy = healthyFor(g, scaled);
  const relaxed = (r: SimResult) => healthy(r) && Object.values(r.nodes).every((s) => s.in <= 0 || !Number.isFinite(s.capacity) || s.util <= 0.7);
  const sat = search(g, scaled, base, healthy);
  const plan = search(g, scaled, base, relaxed);
  // with queues: also how far the background work keeps up (requests can be fine long after it doesn't)
  const queues = g.nodes.some((x) => KIND[x.data.kind]?.role === 'queue');
  const steady = queues ? search(g, scaled, base, (r) => healthy(r) && keepsUp(r)) : sat;
  return {
    backgroundRps: steady < sat ? base * steady : undefined,
    base,
    saturationRps: base * sat,
    plannedRps: base * plan,
    concurrent: simulate(g, { scale: plan, live: scaled }).total.inflight, // at planning load; near saturation queues explode
    breaksAt: atBreak(g, scaled, sat).total.bottleneck,
  };
}

export type Upgrade = { id: string; name: string; change: string; patch: Record<string, Value>; saturationRps: number; next?: Totals['bottleneck'] };

/**
 * "What if I upgrade it?": double one spec of a part that is (nearly) maxed out when the system
 * breaks, or of the host it runs on, re-run the saturation search, keep upgrades that move the number.
 * Looks past the first bottleneck on purpose: a dry DB pool is often a busy database behind it.
 */
export function upgradeIdeas(g: Graph, live: Live = {}, max = findMax(g, live)): Upgrade[] {
  if (!max?.breaksAt || max.saturationRps <= 0) return [];
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const hostOf = (x: SimNode) => {
    for (let p = x.parentId, i = 0; p && i < 50; p = byId.get(p)?.parentId, i++) {
      const box = byId.get(p);
      if (box && KIND[box.data.kind]?.fields.includes('vCPU')) return box;
    }
  };
  // busy parts at the max itself: one step past it a dry pool starves the database behind it to ~0%
  const stats = simulate(g, { scale: max.saturationRps / max.base, live: scaledOut(g, live) }).nodes;
  const hot = Object.entries(stats)
    .filter(([, st]) => st.util >= 0.85 && Number.isFinite(st.capacity))
    .sort((a, b) => b[1].util - a[1].util)
    .slice(0, 3)
    .flatMap(([id]) => [byId.get(id), byId.get(id) && hostOf(byId.get(id)!)]);
  const options: { node: SimNode; patch: Record<string, Value> }[] = [];
  for (const node of new Set(hot.filter((x) => x !== undefined))) {
    const d = node.data;
    const has = (k: string) => KIND[d.kind]?.fields.includes(k) && (FIELDS[k].show?.(d) ?? true);
    const up = (k: string, to: number) => {
      const v = Math.min(FIELDS[k].max ?? Infinity, to);
      return has(k) && v > n(d, k) ? { [k]: v } : undefined;
    };
    const twice = (k: string) => (n(d, k) > 0 ? up(k, n(d, k) * 2) : undefined); // 0 means "off" for limits
    const tries = [
      d.autoscale ? twice('maxReplicas') : twice('replicas'),
      twice('vCPU'),
      twice('ramGB'),
      twice('workers'),
      has('workers') && twice('vCPU') && twice('workers') ? { ...twice('vCPU'), ...twice('workers') } : undefined,
      twice('threads'),
      twice('dbPool'),
      d.kind === 'rabbitmq' ? undefined : d.kind === 'kafka' && n(d, 'instances', 1) >= n(d, 'partitions', 1) ? twice('partitions') : twice('instances'),
      twice('maxConnections'),
      up('readReplicas', n(d, 'readReplicas') + 1),
      twice('shards'),
      twice('limit'),
      twice('rateLimit'),
    ];
    for (const patch of tries) if (patch) options.push({ node, patch });
  }
  const ideas: Upgrade[] = [];
  for (const { node, patch } of options) {
    const g2: Graph = { ...g, nodes: g.nodes.map((x) => (x === node ? { ...x, data: { ...x.data, ...patch } } : x)) };
    const scaled = scaledOut(g2, live);
    const sat = search(g2, scaled, max.base, healthyFor(g2, scaled));
    if (max.base * sat <= max.saturationRps * 1.05) continue; // didn't help: the limit is somewhere else
    const num = (v: number) => fmt(v, 3);
    const change = Object.entries(patch).map(([k, v]) => `${FIELDS[k].label} ${num(n(node.data, k))} → ${num(Number(v))}`).join(', ');
    ideas.push({ id: node.id, name: node.data.name as string, change, patch, saturationRps: max.base * sat, next: atBreak(g2, scaled, sat).total.bottleneck });
  }
  return ideas.sort((a, b) => b.saturationRps - a.saturationRps).slice(0, 4);
}
