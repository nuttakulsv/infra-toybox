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

import { FIELDS, KIND, RUNTIMES, fmt, fmtMs, type NodeData, type Role, type Value } from './catalog.ts';
import { runtimeView, warmFactor, type Pause } from './runtime.ts';
export type { Pause };

export type SimNode = { id: string; data: NodeData; parentId?: string };
export type SimEdge = { id: string; source: string; target: string; data?: { calls?: number; weight?: number } };
export type Graph = { nodes: SimNode[]; edges: SimEdge[] };

export type Strategy = 'recreate' | 'rolling' | 'blue-green' | 'canary';
export type Deploy = { strategy: Strategy; t: number; badRate: number; rolledBack?: boolean; done?: boolean };
/** State that changes with the clock: autoscaled replicas, rollouts, queue backlog. */
export type Live = Record<string, { replicas?: number; pending?: number[]; lowFor?: number; sinceScale?: number; deploy?: Deploy; backlog?: number; cold?: number[]; poolThreads?: number }>;

export type Limit = 'cpu' | 'threads' | 'threadpool' | 'db-pool' | 'max-connections' | 'instances' | 'quota' | 'rate-limit' | 'memory' | 'heap' | 'disk' | 'down' | 'none';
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
  mem?: number;      // MB per replica
  memCap?: number;
  replicas?: number;
  pending?: number;
  lag?: number;      // msg/s the backlog grows by (negative = draining)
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
  baseMs: number;   // fixed latency: network/base latency plus fixed waits
  svcMs: number;    // mean service (CPU) time per request
  cv: number;       // service-time variability (lognormal coefficient of variation)
  c: number;        // servers per queue (cores per pod, vCPU per instance)
  rho: number;      // utilization of one queue
  waitMs: number;   // mean queueing delay
  pauses: Pause[];  // GC pauses etc. that stall requests in flight
  throttle?: { prob: number; maxMs: number }; // CFS quota throttling
  cold?: { share: number; factor: number };    // share of pods still warming up, and their speed
  pool?: { svcMs: number; c: number; rho: number; waitMs: number }; // Node/Bun thread pool (bcrypt, zlib) per process
  fail: number;     // chance this node itself fails a request (overload, 429, errors, bad deploy)
  timeoutMs?: number;
  resumes?: number; // times a request wakes up here (start + each call it makes)
};
export type GroupStats = { cpu: number; cpuCap: number; mem: number; memCap: number; contention: number; down: boolean };
export type Totals = { in: number; ok: number; errorRate: number; latency: number; inflight: number; bottleneck?: { id: string; name: string; limit: Limit; util: number } };
export type SimResult = { nodes: Record<string, NodeStats>; edges: Record<string, { rps: number; ok: number; hopMs: number }>; groups: Record<string, GroupStats>; total: Totals };

const SATURATED_MS = 5000; // what "the queue is full" feels like for nodes without a timeout
const ITERATIONS = 60;
const CALL_CPU_MS = 0.05; // Go-equivalent CPU per outgoing call (driver, serialization)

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

/** Where a rollout is at time t: how much capacity is up and how much traffic the new version takes. */
export function deployPhase(dep: Deploy | undefined, replicas: number, startupSec: number) {
  if (!dep) return { avail: 1, newShare: 0, extraPods: 0, label: '' };
  if (dep.rolledBack) return { avail: 1, newShare: 0, extraPods: 0, label: 'rolled back' };
  const t = dep.t;
  const s = startupSec;
  switch (dep.strategy) {
    case 'recreate': // stop everything, start the new version: simple, has downtime
      return t < s ? { avail: 0, newShare: 0, extraPods: 0, label: 'recreate: all pods down' } : { avail: 1, newShare: 1, extraPods: 0, label: 'recreate: done' };
    case 'rolling': {
      const step = Math.max(1, Math.floor(replicas * 0.25)); // k8s default maxUnavailable 25%
      const dur = Math.ceil(replicas / step) * s;
      if (t >= dur) return { avail: 1, newShare: 1, extraPods: 0, label: 'rolling: done' };
      return { avail: (replicas - step) / replicas, newShare: Math.min(1, t / dur), extraPods: 1, label: `rolling: ${Math.floor((t / dur) * replicas)}/${replicas} pods updated` };
    }
    case 'blue-green': // run a full second copy, then flip all traffic at once
      return t < s ? { avail: 1, newShare: 0, extraPods: replicas, label: 'blue-green: green warming up (2x pods)' } : { avail: 1, newShare: 1, extraPods: 0, label: 'blue-green: switched to green' };
    case 'canary': {
      if (t < s) return { avail: 1, newShare: 0, extraPods: 1, label: 'canary: starting canary pod' };
      const share = t < s + 30 ? 0.1 : t < s + 60 ? 0.5 : 1;
      return { avail: 1, newShare: share, extraPods: share < 1 ? 1 : 0, label: share < 1 ? `canary: ${share * 100}% of traffic on new version` : 'canary: promoted' };
    }
  }
}

/** New-version pods that became ready between t0 and t1 (they start cold). */
function podsReady(strategy: Strategy, t0: number, t1: number, replicas: number, s: number): number {
  const crossed = (at: number) => t0 < at && t1 >= at;
  if (strategy === 'recreate' || strategy === 'blue-green') return crossed(s) ? replicas : 0;
  if (strategy === 'canary') return (crossed(s) ? 1 : 0) + (crossed(s + 60) ? replicas - 1 : 0);
  const step = Math.max(1, Math.floor(replicas * 0.25));
  let k = 0;
  for (let i = 1; i <= Math.ceil(replicas / step); i++) if (crossed(i * s)) k += Math.min(step, replicas - (i - 1) * step);
  return k;
}

export function deployDuration(strategy: Strategy, replicas: number, startupSec: number): number {
  if (strategy === 'rolling') return Math.ceil(replicas / Math.max(1, Math.floor(replicas * 0.25))) * startupSec;
  if (strategy === 'canary') return startupSec + 60;
  return startupSec + 2;
}

export function simulate(g: Graph, opts: { scale?: number; live?: Live } = {}): SimResult {
  const scale = opts.scale ?? 1;
  const live = opts.live ?? {};
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const role = (id: string): Role => KIND[byId.get(id)?.data.kind ?? '']?.role ?? 'external';
  const out = new Map<string, SimEdge[]>();
  for (const x of g.nodes) out.set(x.id, []);
  const edges = g.edges.filter((e) => byId.has(e.source) && byId.has(e.target) && role(e.source) !== 'group' && role(e.target) !== 'group');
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
  const down = new Set(g.nodes.filter((x) => x.data.down || ancestors(x.id).some((a) => byId.get(a)!.data.down)).map((x) => x.id));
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
  // N parallel calls wait for the slowest one: E[max of N] ≈ mean + sd·sqrt(2 ln N) on the part that varies
  // (only the part that varies; fixed latency such as a 100 ms third-party call does not get a tail)
  const cvOf = new Map<string, number>();
  const fixedOf = new Map<string, number>(); // a node's own fixed latency
  const fixedLat = new Map<string, number>(); // fixed latency including everything it waits on
  const fixedEdge = (e: SimEdge) => (fixedLat.get(e.target) ?? 0) + hop.get(e.id)!;
  const latPar = (e: SimEdge) => {
    const k = calls(e);
    const all = lat(e);
    if (k < 1) return k * all; // a call that happens k of the time
    if (k === 1) return all;
    const fixed = Math.min(all, fixedEdge(e));
    return fixed + (all - fixed) * (1 + (cvOf.get(e.target) ?? 0.5) * Math.sqrt(2 * Math.log(k)));
  };
  // chance all calls on an edge succeed: floor(k) calls for sure, one more with the fractional part
  const okPow = (okc: number, k: number) => okc ** Math.floor(k) * (1 - (k - Math.floor(k)) + (k - Math.floor(k)) * okc);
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
  const inCycle = g.nodes.filter((x) => !order.includes(x.id)).map((x) => x.id);
  order.push(...inCycle);
  const pos = new Map(order.map((id, i) => [id, i]));
  const forwardEdges = (id: string) => out.get(id)!.filter((e) => pos.get(e.target)! > pos.get(id)!);

  // connection budget: if pools together want more than max_connections, each gets a share
  const svcPoolSlots = (id: string) => {
    const d = byId.get(id)!.data;
    const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
    const reps = live[id]?.replicas ?? n(d, 'replicas', 1);
    return n(d, 'dbPool', 10) * (rt.allCores ? 1 : Math.max(1, n(d, 'workers', 1))) * reps;
  };
  const poolShare = new Map<string, number>();
  const poolWant = new Map<string, number>();
  for (const x of g.nodes) {
    if (role(x.id) !== 'database' || x.data.managed) continue;
    const callers = new Set(edges.filter((e) => e.target === x.id && role(e.source) === 'service').map((e) => e.source));
    const want = [...callers].reduce((s, id) => s + svcPoolSlots(id), 0);
    const max = n(x.data, 'maxConnections', 100) * n(x.data, 'shards', 1) * (1 + n(x.data, 'readReplicas'));
    poolWant.set(x.id, want);
    poolShare.set(x.id, want > max ? max / want : 1);
  }

  const S: Record<string, NodeStats> = {};
  const blank = (): NodeStats => ({ in: 0, served: 0, dropped: 0, limited: 0, capacity: Infinity, util: 0, latency: 0, own: 0, success: 1, inflight: 0, limit: 'none', mood: 'idle', notes: [] });
  for (const x of g.nodes) S[x.id] = blank();
  const contention = new Map<string, number>();
  const groupCpu = new Map<string, number>();
  const edgeFlow: Record<string, number> = {};
  // per-node scratch kept between passes
  const share = new Map<string, Map<string, number>>(); // router/cache/queue split shares per edge
  const ownMs = new Map<string, number>();
  const svcInfo = new Map<string, { sMs: number; holdMs: number; timeoutMs: number; newShare: number; badRate: number }>();
  const tailExtra = new Map<string, { cold?: TailParams['cold']; pool?: { svcMs: number; c: number; share: number } }>();

  for (let it = 0; it < ITERATIONS; it++) {
    const last = it === ITERATIONS - 1;
    const lam = new Map(g.nodes.map((x) => [x.id, 0]));
    for (const e of edges) edgeFlow[e.id] = 0;
    for (const id of order) {
      if (role(id) === 'source' && !down.has(id)) lam.set(id, n(byId.get(id)!.data, 'rps') * scale);
    }
    // host contention from last pass's CPU demand, damped so it settles
    for (const x of g.nodes) {
      if (!isHost(x.id)) continue;
      let demand = 0;
      for (const [id, h] of hostOf) if (h === x.id) demand += S[id].cpu ?? 0;
      groupCpu.set(x.id, demand);
      const target = demand > 0 ? Math.min(1, n(x.data, 'vCPU', 1) / demand) : 1;
      contention.set(x.id, it < 2 ? target : 0.5 * ((contention.get(x.id) ?? 1) + target));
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
        }
      } else if (r === 'service') {
        const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
        const lv = live[id] ?? {};
        const reps = lv.replicas ?? n(d, 'replicas', 1);
        const ph = deployPhase(lv.deploy, reps, rt.startupSec);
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
        const appMs = 1000 / rt.rpsPerCore + (n(d, 'cpuMs') + callWork) * rt.cpuCost + (onPool ? 0 : crypto);
        // what one request holds a slot for: its own CPU plus every downstream wait
        let depMs = 0;
        for (const e of kids) depMs = d.parallel ? Math.max(depMs, latPar(e)) : depMs + calls(e) * lat(e);
        const pinned = rt.id === 'spring-vt' && !!d.pinned;
        const starving = rt.id === 'dotnet' && !!d.syncOverAsync;
        const threaded = rt.model === 'threads' || rt.model === 'sync' || pinned || starving;
        const slots = pinned
          ? Math.max(1, Math.ceil(vcpu)) // carriers = cores; a pinned virtual thread holds one for the whole request
          : starving
            ? (lv.poolThreads ?? Infinity) // the pool grew to fit before the clock started
            : threaded
              ? workers * Math.max(1, n(d, 'threads', 1))
              : Infinity;
        // the runtime under this load. A crashed pod gets no traffic from a load balancer, but it would
        // the moment it came back, so judge it by the load it was offered.
        const lamLoad = lamIn > 0 ? lamIn : (offered.get(id) ?? 0);
        if (lamIn > 0) offered.set(id, lamIn);
        const holdEst = appMs + n(d, 'waitMs') + depMs + (onPool ? crypto : 0);
        const hostId = hostOf.get(id);
        const hostCores = hostId ? Math.max(1, Math.ceil(n(byId.get(hostId)!.data, 'vCPU', 16))) : 16;
        const memCap = n(d, 'ramGB', 1) * 1024;
        const poolCap = onPool ? (workers * n(d, 'uvThreads', 4) * up * 1000) / crypto : Infinity;
        const viewAt = (adm: number) =>
          runtimeView(rt, d, {
            rps: up > 0 ? adm / up / workers : 0,
            inflight: up > 0 ? Math.min((adm * holdEst) / 1000 / up, slots) / workers : 0,
            memMB: memCap,
            vcpu,
            workers,
            hostCores,
            cpuMs: appMs,
            podRps: up > 0 ? adm / up : 0,
          });
        // two passes: GC costs CPU, which lowers what gets through, which lowers the GC rate
        const slotCap = (slots * up * 1000) / holdEst;
        const rv1 = viewAt(Math.min(lamLoad, (cores * upEff * 1000 * cont) / appMs, slotCap, poolCap));
        const gc1 = rt.allCores ? rv1.gcCpuMs : rv1.gcLoopMs;
        const cpuCapGc = Math.min((cores * upEff * 1000 * cont) / (appMs + gc1), rt.allCores ? Infinity : (cores * upEff * 1000 * cont) / (appMs + rv1.gcCpuMs));
        const admittedEst = Math.min(lamLoad, cpuCapGc, slotCap, poolCap);
        const rv = viewAt(admittedEst);
        const gcMs = rt.allCores ? rv.gcCpuMs : rv.gcLoopMs; // event loops and GIL processes stop for the pause itself
        sMs = appMs + gcMs;
        cv = Math.sqrt(rt.cv ** 2 + 0.05);
        pauses = rv.pauses;
        throttle = rv.throttle;
        servers = cores;
        queues = Math.max(up, 1e-9);
        tighten((cores * upEff * 1000 * cont) / sMs, 'cpu');
        if (onPool) tighten((vcpu * upEff * 1000 * cont) / (appMs + rv.gcCpuMs + crypto), 'cpu');
        else if (!rt.allCores) tighten((cores * upEff * 1000 * cont) / (appMs + rv.gcCpuMs), 'cpu');
        const holdMs = sMs + n(d, 'waitMs') + depMs + (onPool ? crypto : 0);
        if (threaded) tighten((slots * up * 1000) / holdMs, 'threads');
        for (const e of kids) {
          if (role(e.target) !== 'database' || byId.get(e.target)!.data.managed) continue;
          const dbCalls = kids.filter((k) => k.target === e.target).reduce((s, k) => s + calls(k), 0);
          const connMs = dbCalls * Math.max(0.1, lat(e));
          const conns = n(d, 'dbPool', 10) * workers * up * (poolShare.get(e.target) ?? 1);
          tighten((conns * 1000) / connMs, 'db-pool');
        }
        // the libuv pool is its own queue: requests wait there, not in front of the event loop
        muQueue = mu;
        if (onPool) tighten(poolCap, 'threadpool');
        // memory per replica: every process's heap and native memory, thread stacks, shared caches
        const stacks = threaded && Number.isFinite(slots) ? slots * 0.5 : 0;
        const mem = workers * rv.rssMB + rv.podExtraMB + stacks;
        st.mem = mem;
        st.memCap = memCap;
        st.replicas = reps;
        st.pending = lv.pending?.length ?? 0;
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
        if (rv.crash) {
          mu = 0;
          muQueue = 0;
          limit = 'heap';
        } else if (mem > memCap) {
          mu = 0;
          muQueue = 0;
          limit = 'memory';
        }
        const cpuPerReq = appMs + rv.gcCpuMs + crypto * (onPool ? 1 : 0);
        const coreCap = onPool ? vcpu : cores;
        st.cpu = Math.min((lamIn * cpuPerReq * (up > 0 ? up / upEff : 1)) / 1000, coreCap * reps);
        st.surge = ph.extraPods; // rollout pods: little CPU, full memory
        st.cpuCap = coreCap * reps;
        tailExtra.set(id, {
          cold: cold.length ? { share: Math.min(1, cold.length / Math.max(1, up)), factor: cold.reduce((a, age) => a + warmFactor(rt, age), 0) / cold.length } : undefined,
          pool: onPool ? { svcMs: crypto, c: n(d, 'uvThreads', 4), share: 1 / Math.max(1e-9, up * workers) } : undefined,
        });
        svcInfo.set(id, { sMs, holdMs, timeoutMs: n(d, 'timeoutMs', 10000), newShare: ph.newShare, badRate: lv.deploy?.rolledBack ? 0 : lv.deploy?.badRate ?? 0 });
        if (last) {
          notes.push(`CPU: ${fmt(cores, 2)} core × ${fmt(upEff, 1)} pod at ${sMs.toFixed(2)} ms/req ≈ ${fmt((cores * upEff * 1000 * cont) / sMs)} rps`);
          if (!rt.allCores && vcpu > workers) notes.push(`Only ${workers} of ${vcpu} vCPU used: ${rt.label} runs one process per core. Raise workers (cluster mode / PM2 / gunicorn -w) or run more, smaller pods.`);
          if ((limit as Limit) === 'db-pool') notes.push(`DB pool runs dry: connections are held for every query round trip. A slow database shows up here first.`);
          if (threaded && Number.isFinite(slots)) notes.push(`${fmt(slots)} request slots per pod, each held ${fmtMs(holdMs)} ⇒ ${fmt((slots * up * 1000) / holdMs)} rps (Little's law)`);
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
          const primaryLoad = rr / (1 + R) + (1 - rr) * 3; // writes cost ~3x and all land on the primary
          const replicaLoad = R > 0 ? rr / (1 + R) + (1 - rr) * 0.5 : 0; // replicas also replay writes
          servers = n(d, 'vCPU', 1);
          queues = (1 + R) * shards;
          cv = ondisk ? 1.2 : 0.8; // disk reads and the odd slow plan make databases spiky
          tighten((shards * perNode) / Math.max(primaryLoad, replicaLoad), ondisk ? 'disk' : 'cpu');
          const maxConn = n(d, 'maxConnections', 100) * shards * (1 + R);
          tighten((maxConn * 1000) / (n(d, 'latencyMs', 1) + sMs), 'max-connections');
          st.cpu = Math.min((lamIn * sMs * primaryLoad) / 1000, n(d, 'vCPU', 1) * shards) + (R ? (lamIn * sMs * replicaLoad * R) / 1000 : 0);
          st.cpuCap = servers * queues;
          if (last) {
            if (ondisk) notes.push(`Hot data ${n(d, 'workingSetGB')} GB does not fit in ${n(d, 'ramGB')} GB RAM: queries hit disk (~4x slower). Add RAM before CPU.`);
            if ((poolShare.get(id) ?? 1) < 1) notes.push(`Connection pools want ${fmt(poolWant.get(id)!)} connections, max_connections is ${fmt(maxConn)}: put PgBouncer/ProxySQL in front or shrink pools.`);
            notes.push(`Primary does ${(primaryLoad * 100).toFixed(0)}% of a query's work per request (writes 3x, reads split over ${1 + R} node(s)).`);
          }
        }
      } else if (r === 'queue') {
        tighten(n(d, 'perInstance', 10000) * n(d, 'instances', 1), 'instances');
      } else if (r === 'external') {
        if (n(d, 'rateLimit') > 0) tighten(n(d, 'rateLimit'), 'rate-limit');
      }

      if (down.has(id)) {
        mu = 0;
        limit = 'down';
      }
      const rateLimit = r === 'router' ? n(d, 'rateLimit') : 0;
      const admitted = rateLimit > 0 ? Math.min(lamIn, rateLimit) : lamIn;
      const served = Math.min(admitted, mu);
      st.in = lamIn;
      st.limited = lamIn - admitted;
      st.served = served;
      st.dropped = admitted - served;
      st.capacity = mu;
      st.util = mu > 0 ? lamIn / mu : lamIn > 0 ? Infinity : 0;
      st.limit = limit;
      const svc = svcInfo.get(id);
      const muQ = muQueue ?? mu;
      const wait = sMs > 0 ? queueWait(Math.min(admitted, served + 1e-9) / queues, muQ / queues, servers, sMs, r === 'service' ? (svc?.timeoutMs ?? SATURATED_MS) : SATURATED_MS) : 0;
      const baseMs = n(d, 'latencyMs') + (r === 'service' ? n(d, 'waitMs') : 0);
      fixedOf.set(id, baseMs);
      cvOf.set(id, cv);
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
        pool = { svcMs: te.pool.svcMs, c: te.pool.c, rho: lamP / muP, waitMs: queueWait(lamP, muP, te.pool.c, te.pool.svcMs, svc?.timeoutMs ?? SATURATED_MS) };
      }
      ownMs.set(id, baseMs + sMs + wait + stall + coldMs + (pool ? pool.svcMs + pool.waitMs : 0));
      if (last) {
        st.notes = notes;
        const failHere = lamIn > 0 ? (lamIn - served) / lamIn : down.has(id) ? 1 : 0;
        const errRate = r === 'external' ? n(d, 'errorRate') : 0;
        const bad = svc ? svc.newShare * svc.badRate : 0;
        st.tail = {
          baseMs,
          svcMs: sMs,
          cv,
          c: servers,
          rho: !Number.isFinite(muQ) ? 0 : muQ > 0 ? Math.min(admitted, served + 1e-9) / muQ : admitted > 0 ? Infinity : 0,
          waitMs: wait,
          pauses,
          throttle,
          fail: 1 - (1 - failHere) * (1 - errRate) * (1 - bad),
          timeoutMs: svc?.timeoutMs,
          resumes,
          cold: te?.cold,
          pool,
        };
      }

      // send traffic on
      const healthy = kids.filter((e) => !down.has(e.target) && S[e.target].limit !== 'memory' && S[e.target].limit !== 'heap');
      const split = (amount: number, list: SimEdge[], byCapacity: boolean) => {
        const w = list.map((e) => (byCapacity ? Math.min(S[e.target].capacity, 1e12) : weight(e)));
        const sum = w.reduce((a, b) => a + b, 0);
        const m = new Map<string, number>();
        list.forEach((e, i) => m.set(e.id, sum > 0 ? w[i] / sum : 0));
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
          const f = served * calls(e) * amp;
          edgeFlow[e.id] += f;
          lam.set(e.target, lam.get(e.target)! + f);
        }
      } else if (r === 'router') {
        split(served * (1 - n(d, 'cacheHit')), healthy, d.algorithm === 'least-conn');
      } else if (r === 'cache') {
        split(served * (1 - n(d, 'hitRate')), healthy, false);
      } else if (r === 'queue') {
        // consumers pull at their own pace; whatever they cannot take piles up as backlog
        const backlog = live[id]?.backlog ?? 0;
        let lag = 0;
        const m = new Map<string, number>();
        const consumers = kids.filter((e) => !down.has(e.target));
        for (const e of consumers) {
          const part = d.fanout ? served : served / Math.max(1, consumers.length);
          const cap = S[e.target].capacity;
          const pull = cap * 0.95; // consumers that pull work run near, not at, 100%
          const take = backlog > 0 ? Math.min(pull, part + backlog) : Math.min(part, pull);
          lag += part - take;
          m.set(e.id, 1);
          edgeFlow[e.id] += take;
          lam.set(e.target, lam.get(e.target)! + take);
        }
        if (!consumers.length) lag = served;
        share.set(id, m);
        st.lag = lag;
        st.backlog = backlog;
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
      let ms = own;
      let ok = here;
      if (r === 'service' || r === 'source') {
        let dep = 0;
        let depOk = 1;
        const retries = r === 'service' ? n(d, 'retries') : 0;
        let depFixed = 0;
        for (const e of kids) {
          const c = S[e.target];
          dep = d.parallel ? Math.max(dep, latPar(e)) : dep + calls(e) * lat(e) * (1 + (1 - c.success) * retries);
          depFixed = d.parallel ? Math.max(depFixed, calls(e) >= 1 ? fixedEdge(e) : 0) : depFixed + Math.floor(calls(e)) * fixedEdge(e);
          depOk *= okPow(1 - (1 - c.success) ** (retries + 1), calls(e));
        }
        fixedLat.set(id, (fixedOf.get(id) ?? 0) + depFixed);
        if (r === 'source') {
          fixedLat.set(id, 0);
          // a client's view: averaged over everything it sends
          const w = kids.reduce((s, e) => s + edgeFlow[e.id], 0);
          ms = w > 0 ? kids.reduce((s, e) => s + edgeFlow[e.id] * lat(e), 0) / w : 0;
          ok = w > 0 ? kids.reduce((s, e) => s + edgeFlow[e.id] * S[e.target].success, 0) / w : 1;
        } else {
          const svc = svcInfo.get(id)!;
          const raw = own + dep;
          // time = fixed part + a variable part with an exponential tail: P(time > timeout) and E[min(time, timeout)]
          const T = svc.timeoutMs;
          const fixed = Math.min(raw, fixedLat.get(id)!);
          const v = Math.max(1e-6, raw - fixed);
          const pLate = fixed >= T ? 1 : Math.exp(-(T - fixed) / v);
          ms = fixed >= T ? T : fixed + v * (1 - Math.exp(-(T - fixed) / v));
          ok = here * depOk * (1 - svc.newShare * svc.badRate) * (1 - pLate);
          if (last && pLate > 0.01) st.notes.push(`Requests need ~${fmtMs(raw)} (at least ${fmtMs(fixed)}), timeout is ${fmtMs(T)}: ${Math.round(pLate * 100)}% time out.`);
        }
      } else if (r === 'router' || r === 'cache') {
        const m = share.get(id) ?? new Map();
        const pass = r === 'router' ? 1 - n(d, 'cacheHit') : 1 - n(d, 'hitRate');
        let dl = 0;
        let dok = 0;
        let df = 0;
        for (const e of kids) {
          const s = m.get(e.id) ?? 0;
          dl += s * lat(e);
          dok += s * S[e.target].success;
          df += s * fixedEdge(e);
        }
        fixedLat.set(id, (fixedOf.get(id) ?? 0) + pass * df);
        if (!kids.length) dok = 1; // a leaf answers by itself
        ms = own + pass * dl;
        ok = here * (1 - pass + pass * dok);
      } else if (r === 'external') {
        ok = here * (1 - n(d, 'errorRate'));
        fixedLat.set(id, fixedOf.get(id) ?? 0);
      } else fixedLat.set(id, fixedOf.get(id) ?? 0);
      st.latency = it < 3 ? ms : 0.5 * (st.latency + ms);
      st.success = it < 3 ? ok : 0.5 * (st.success + ok);
      st.own = own;
      st.inflight = (st.served * st.latency) / 1000;
    }
  }

  // moods, group bars, totals
  for (const x of g.nodes) {
    const st = S[x.id];
    const r = role(x.id);
    st.mood = down.has(x.id) || st.limit === 'memory' || st.limit === 'heap' ? 'dead' : st.in <= 0 ? 'idle' : st.util < 0.6 ? 'chill' : st.util < 0.85 ? 'busy' : st.util <= 1.0001 ? 'sweaty' : 'fire';
    if (r === 'source') st.mood = st.in > 0 ? (st.success > 0.99 ? 'chill' : st.success > 0.9 ? 'sweaty' : 'fire') : 'idle';
    if (inCycle.includes(x.id)) st.notes.push('Part of a loop: traffic on the edge that closes the loop is ignored.');
    if (r === 'queue' && (st.lag ?? 0) > 0.5) st.notes.push(`Consumers are too slow: backlog grows ${fmt(st.lag!)} msg/s.`);
  }
  const groups: Record<string, GroupStats> = {};
  for (const x of g.nodes) {
    if (role(x.id) !== 'group') continue;
    let mem = 0;
    for (const [id, h] of hostOf) {
      if (h !== x.id) continue;
      const st = S[id];
      const d = byId.get(id)!.data;
      mem += st.mem !== undefined ? st.mem * ((st.replicas ?? 1) + (st.surge ?? 0)) : role(id) === 'database' ? n(d, 'ramGB') * 1024 * (1 + n(d, 'readReplicas')) * n(d, 'shards', 1) : 256;
    }
    groups[x.id] = { cpu: groupCpu.get(x.id) ?? 0, cpuCap: n(x.data, 'vCPU'), mem, memCap: n(x.data, 'ramGB') * 1024, contention: contention.get(x.id) ?? 1, down: down.has(x.id) };
  }
  const edgeStats: SimResult['edges'] = {};
  for (const e of g.edges) edgeStats[e.id] = { rps: edgeFlow[e.id] ?? 0, ok: S[e.target]?.success ?? 1, hopMs: hop.get(e.id) ?? 0 };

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
  for (const x of g.nodes) {
    const d = x.data;
    const kind = KIND[d.kind];
    if (!kind) continue;
    const st = res.nodes[x.id];
    const lv = (next[x.id] ??= {});
    if (kind.role === 'queue' && st) lv.backlog = Math.max(0, (lv.backlog ?? 0) + (st.lag ?? 0) * dt);
    if (kind.role !== 'service') continue;
    const rt = RUNTIMES[d.runtime as string] ?? RUNTIMES.go;
    const reps = lv.replicas ?? n(d, 'replicas', 1);
    if (lv.deploy) {
      lv.deploy.t += dt;
      const dep = lv.deploy;
      if (dep.strategy === 'canary' && dep.badRate > 0 && !dep.rolledBack && dep.t >= rt.startupSec + 15) {
        dep.rolledBack = true; // canary analysis caught it; the canary pod goes away
        if (lv.cold?.length) lv.cold = lv.cold.sort((a, b) => b - a).slice(0, -1);
      }
      if (!dep.rolledBack) for (let i = podsReady(dep.strategy, dep.t - dt, dep.t, reps, rt.startupSec); i > 0; i--) (lv.cold ??= []).push(0);
      if (dep.t >= deployDuration(dep.strategy, reps, rt.startupSec)) {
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
    const nowReady = lv.pending.filter((t) => t <= 0).length;
    lv.replicas += nowReady;
    if (rt.warmSec > 0) for (let i = 0; i < nowReady; i++) (lv.cold ??= []).push(0);
    lv.pending = lv.pending.filter((t) => t > 0);
    lv.sinceScale = (lv.sinceScale ?? 0) + dt;
    if (lv.sinceScale < 15 || !st) continue;
    lv.sinceScale = 0;
    const util = st.cpuCap ? (st.cpu ?? 0) / st.cpuCap : 0;
    const ratio = util / (n(d, 'targetCpu', 70) / 100);
    const min = n(d, 'minReplicas', 1);
    const max = Math.max(min, n(d, 'maxReplicas', 10));
    const desired = Math.min(max, Math.max(min, Math.ceil(lv.replicas * ratio)));
    const total = lv.replicas + lv.pending.length;
    if (Math.abs(ratio - 1) <= 0.1 && lv.replicas >= min) {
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
    if (lv.replicas < min) lv.replicas = min;
  }
  return next;
}

/** Most traffic the design takes with <1% errors and <1 s latency (saturation), and with every node under 70% (planning). */
const sources = (g: Graph) => g.nodes.reduce((s, x) => s + (KIND[x.data.kind]?.role === 'source' && !x.data.down ? n(x.data, 'rps') : 0), 0);
// assume autoscalers have finished scaling out
function scaledOut(g: Graph, live: Live): Live {
  const scaled: Live = structuredClone(live);
  for (const x of g.nodes) if (x.data.autoscale) (scaled[x.id] ??= {}).replicas = n(x.data, 'maxReplicas', 10);
  return scaled;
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
const atBreak = (g: Graph, live: Live, sat: number) => simulate(g, { scale: sat * 1.05 + 1e-9, live });

export function findMax(g: Graph, live: Live = {}) {
  const base = sources(g);
  if (base <= 0) return null;
  const scaled = scaledOut(g, live);
  const healthy = healthyFor(g, scaled);
  const relaxed = (r: SimResult) => healthy(r) && Object.values(r.nodes).every((s) => s.in <= 0 || !Number.isFinite(s.capacity) || s.util <= 0.7);
  const sat = search(g, scaled, base, healthy);
  const plan = search(g, scaled, base, relaxed);
  return {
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
      twice('instances'),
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
