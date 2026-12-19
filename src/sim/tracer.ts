// Single-request view of the system. The fluid model in engine.ts gives averages; real systems are
// judged by their tail (p99, p99.9). Here we send thousands of simulated requests through the graph,
// one at a time, sampling at every hop:
//
//   service time   lognormal around the node's mean CPU time (cv per runtime)
//   queue wait     M/M/c: wait only with Erlang-C probability, then exponential; same mean as the fluid model
//   pauses         GC / loop-blocking pauses hit a request if they overlap it
//   throttling     CFS quota throttling delays some requests by up to the rest of a 100 ms period
//   calls          N calls per request (fractional = sometimes), sequential or parallel (fan-out waits for the slowest)
//   retries        a failed call is tried again, adding load and time
//   timeouts       a service gives up after its timeout
//
// Everything is seeded, so the same state gives the same percentiles (no flicker between ticks).

import { KIND, NEXT_UPSTREAM, PROXY_MS } from './catalog.ts';
import { erlangC } from './mix.ts';
import type { Graph, SimEdge, SimResult, TailParams } from './engine.ts';

export type SpanPart = 'net' | 'queue' | 'work' | 'gc' | 'throttle';
export type Span = {
  id: string;
  name: string;
  depth: number;
  start: number;  // ms from the start of the request
  end: number;    // when this node answered, including everything it waited on
  parts: Partial<Record<SpanPart, number>>; // where this node's own time went
  ok: boolean;
  note?: string;  // 'timeout', 'retry 2', 'cache hit', 'overloaded', 'async'...
};
export type Trace = { ms: number; ok: boolean; spans: Span[] };
export type Tail = {
  n: number;       // requests sampled
  cut: number;     // requests too big to trace (more than MAX_HOPS node visits), left out of everything
  okRate: number;
  mean: number;    // ms, successful requests
  p50: number;
  p90: number;
  p99: number;
  p999: number;
  max: number;
  hist: { lo: number; hi: number; ok: number; err: number }[]; // log-spaced latency buckets
  perNode: Record<string, { n: number; p50: number; p99: number }>; // time from entering the node to its answer
  traces: { p50?: Trace; p99?: Trace; worst?: Trace };
};

// mulberry32: tiny, fast, good enough for sampling
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export { erlangC };

const MAX_HOPS = 5000; // node visits per sampled request
const BUDGET = 500_000; // node visits per traceTail call; past it, stop sampling (keeping at least 100 requests)

const quantile = (sorted: number[], q: number) => (sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] : NaN);

/** budgetMs: stop sampling after this much wall time (keeping at least 100 requests), so a UI tick stays responsive */
export function traceTail(g: Graph, res: SimResult, opts: { n?: number; seed?: number; budgetMs?: number } = {}): Tail | null {
  let N = opts.n ?? 4000;
  const seed = opts.seed ?? 42;
  const byId = new Map(g.nodes.map((x) => [x.id, x]));
  const role = (id: string) => KIND[byId.get(id)?.data.kind ?? '']?.role ?? 'external';
  const out = new Map<string, SimEdge[]>();
  for (const e of g.edges) {
    if (!byId.has(e.source) || !byId.has(e.target) || role(e.source) === 'group' || role(e.target) === 'group') continue;
    if (!out.has(e.source)) out.set(e.source, []);
    out.get(e.source)!.push(e);
  }
  const sources = g.nodes.filter((x) => role(x.id) === 'source' && (res.nodes[x.id]?.in ?? 0) > 0);
  const totalIn = sources.reduce((s, x) => s + res.nodes[x.id].in, 0);
  if (!sources.length || totalIn <= 0) return null;

  const perNode = new Map<string, number[]>();
  const num = (v: unknown, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);

  // one request; spans are only collected when asked (for the traces we show)
  const run = (i: number, spans: Span[] | null) => {
    const r = rng(seed * 1_000_003 + i);
    const normal = () => Math.sqrt(-2 * Math.log(1 - r())) * Math.cos(2 * Math.PI * r());
    const lognormal = (mean: number, cv: number) => {
      if (mean <= 0) return 0;
      const s2 = Math.log(1 + cv * cv);
      return Math.exp(Math.log(mean) - s2 / 2 + Math.sqrt(s2) * normal());
    };
    const pick = (list: SimEdge[]) => {
      const w = list.map((e) => Math.max(0, (res.edges[e.id]?.rps ?? 0) - (res.edges[e.id]?.retried ?? 0))); // first tries only
      const sum = w.reduce((a, b) => a + b, 0);
      if (sum <= 0) return undefined; // nothing flows on (calls = 0, or every target is down)
      let x = r() * sum;
      for (let k = 0; k < list.length; k++) if ((x -= w[k]) <= 0) return list[k];
      return list[list.length - 1];
    };
    // one draw from an M/M/c wait: nothing for most at low load, at least half the cap when saturated
    const waitIn = (q: { c: number; rho: number; waitMs: number }) => {
      if (q.waitMs <= 0) return 0;
      if (q.rho >= 1) return q.waitMs * 0.5 - Math.log(1 - r()) * q.waitMs * 0.5;
      const pw = erlangC(q.c, q.rho);
      return pw > 0 && r() < pw ? -Math.log(1 - r()) * (q.waitMs / pw) : 0;
    };
    // each query first takes a connection from the caller's pool; when the pool is full, some never get one
    // and wait until the caller gives up. Returns when the query can start.
    const connAt = (from: TailParams | undefined, target: string, now: number, until: number) => {
      const c = from?.conn;
      if (!c || c.db !== target) return now;
      return c.fail && r() < c.fail ? Math.max(now, until) : now + waitIn(c);
    };
    const count = (e: SimEdge) => {
      const c = Math.max(0, e.data?.calls ?? 1);
      return Math.floor(c) + (r() < c - Math.floor(c) ? 1 : 0);
    };

    // the node's own time: network/base + queue + CPU + stalls
    const ownTime = (tp: TailParams) => {
      const parts: Partial<Record<SpanPart, number>> = {};
      if (tp.baseMs > 0) parts.net = tp.baseMs;
      const sc = tp.scatter;
      if (sc) {
        // Elasticsearch: each shard request queues on its node, then runs; a search waits for the slowest
        const shard = (ms: number) => waitIn(tp) + lognormal(ms, tp.cv);
        const slowest = (ms: number, k: number) => {
          let m = 0;
          for (let i = 0; i < Math.floor(k) + (r() < k - Math.floor(k) ? 1 : 0); i++) m = Math.max(m, shard(ms));
          return m;
        };
        parts.work = r() < sc.share ? slowest(sc.searchMs, sc.k) : shard(sc.indexMs) + slowest(sc.indexMs, sc.replicas);
        return { parts, total: (parts.net ?? 0) + parts.work };
      }
      if (tp.waitMs > 0) {
        const pw = erlangC(tp.c, tp.rho);
        if (tp.rho >= 1) parts.queue = tp.waitMs * 0.5 - Math.log(1 - r()) * tp.waitMs * 0.5; // saturated: at least half the cap, then a tail (as mix.ts assumes)
        else if (pw > 0 && r() < pw) parts.queue = -Math.log(1 - r()) * (tp.waitMs / pw);
      }
      let work = lognormal(tp.svcMs, tp.cv);
      if (tp.cold && r() < tp.cold.share) work /= tp.cold.factor; // landed on a pod still warming up (JIT)
      let cpu = work * (tp.cpuShare ?? 1);
      if (tp.pool) {
        // Node/Bun thread pool (bcrypt, zlib): its own M/M/c queue
        const pw = erlangC(tp.pool.c, tp.pool.rho);
        if (tp.pool.rho >= 1) parts.queue = (parts.queue ?? 0) + tp.pool.waitMs * 0.5 - Math.log(1 - r()) * tp.pool.waitMs * 0.5;
        else if (pw > 0 && r() < pw) parts.queue = (parts.queue ?? 0) - Math.log(1 - r()) * (tp.pool.waitMs / pw);
        const poolWork = lognormal(tp.pool.svcMs, 0.2);
        work += poolWork;
        cpu += poolWork;
      }
      if (tp.quotaMs) work += (Math.max(0, cpu - tp.quotaMs) * (100 - tp.quotaMs)) / tp.quotaMs; // under one vCPU: wait out each CFS period (pool threads share the quota)
      // waiting for a request thread: an M/M/c queue of its own (connections are waited for per query)
      if (tp.slot) parts.queue = (parts.queue ?? 0) + waitIn(tp.slot);
      if (work > 0) parts.work = work;
      const busy = (parts.queue ?? 0) + work;
      const resumes = tp.resumes ?? 1; // a pause also catches replies that arrive while it runs
      for (const p of tp.pauses) {
        if (r() < Math.min(1, (p.perSec * (busy + p.ms * resumes)) / 1000)) parts.gc = (parts.gc ?? 0) + r() * lognormal(p.ms, 0.5);
      }
      if (tp.throttle && r() < tp.throttle.prob) parts.throttle = r() * tp.throttle.maxMs;
      const total = Object.values(parts).reduce((a, b) => a + (b ?? 0), 0);
      return { parts, total };
    };

    // connections a request's own parallel fetches hold, per service and database: when each comes back
    const held = new Map<TailParams, Map<string, number[]>>();
    const lanesHeld = (tp: TailParams, db: string, L: number) => {
      const m = held.get(tp) ?? new Map<string, number[]>();
      held.set(tp, m);
      if (!m.has(db)) m.set(db, Array.from({ length: Math.max(1, L) }, () => -Infinity));
      return m.get(db)!;
    };
    // deadline: once a caller has timed out, nothing below it matters for this request. The work cap
    // keeps pathological designs (deep chains, retries at every level) from freezing the page.
    let work = 0;
    // `caller`: the service that looked in this cache over wire `via`, and fetches a miss itself (cache-aside)
    type Caller = { tp: TailParams; via: string; retries: number };
    const visit = (id: string, t0: number, depth: number, path: Set<string>, deadline: number, note?: string, caller?: Caller): { end: number; ok: boolean; miss?: boolean } => {
      if (++work > MAX_HOPS || t0 >= deadline) return { end: t0, ok: false };
      const node = byId.get(id)!;
      const st = res.nodes[id];
      const tp = st?.tail;
      const span: Span | null = spans ? { id, name: node.data.name, depth, start: t0, end: t0, parts: {}, ok: true, note } : null;
      if (span) spans!.push(span);
      const done = (end: number, ok: boolean, why?: string) => {
        perNode.get(id)?.push(end - t0) ?? perNode.set(id, [end - t0]);
        if (span) {
          span.end = end;
          span.ok = ok;
          if (why) span.note = span.note ? `${span.note}, ${why}` : why;
        }
        return { end, ok };
      };
      // a crashed process refuses at once; a dead machine never answers, so the caller waits out its deadline
      if (st.silent) return done(Math.min(deadline, t0 + 127000), false, 'no answer, its machine is down');
      if (!tp || st.mood === 'dead') return done(t0 + 1, false, 'down');
      const own = ownTime(tp);
      if (span) span.parts = own.parts;
      let t = t0 + own.total;
      if (r() < tp.fail) {
        let x = r() * tp.fail;
        let why = 'failed';
        for (const c of tp.causes ?? []) if ((x -= c.p) <= 0) {
          why = c.why;
          break;
        }
        return done(t, false, why);
      }

      const kind = role(id);
      const kids = (out.get(id) ?? []).filter((e) => !path.has(e.target));
      const next = new Set(path).add(id);
      const d = node.data;
      if (kind === 'queue') return done(t, true, 'enqueued, consumers run async');
      if (kind === 'router' || kind === 'cache' || kind === 'source') {
        const hit = kind === 'router' ? num(d.cacheHit) : kind === 'cache' ? num(d.hitRate) : 0;
        if (hit > 0 && r() < hit) return done(t, true, 'cache hit');
        if (!kids.length) return done(t, true);
        const e = pick(kids);
        if (!e) return kind === 'source' ? done(t, true) : done(t, false, 'no healthy target');
        const fw = kind === 'cache' && caller ? res.edges[`${caller.via}>${e.id}`] : undefined;
        if (fw) {
          // cache-aside: the caller fetches a miss itself, over its own wire to the source (its handshake, its
          // refusals, its pool: misses in flight at once beyond the pool's size wait for a connection), and
          // retries the fetch, not the lookup: the key is still missing. (Marked, so it doesn't look again.)
          const fh = fw.hopMs / 2;
          const L = caller!.tp.lanes?.[e.target];
          const free = L !== undefined && L < 1000 ? lanesHeld(caller!.tp, e.target, L) : undefined;
          let tt = t;
          for (let a = 0; a <= caller!.retries && tt < deadline && work <= MAX_HOPS; a++) {
            tt = connAt(caller!.tp, e.target, tt, deadline);
            const w = fw.connect;
            if (w && w.refuse > 0 && r() < w.refuse) {
              tt += w.ms; // "too many clients": the attempt fails at once
              continue;
            }
            if (w && w.p > 0 && r() < w.p) tt += w.ms;
            const li = free ? free.indexOf(Math.min(...free)) : -1;
            const res2 = visit(e.target, Math.max(tt, free ? free[li] : -Infinity) + fh, depth + 1, next, deadline, a ? `fetch retry ${a}` : 'fetch on a miss');
            if (free) free[li] = res2.end + fh;
            tt = res2.end + fh;
            if (res2.end > deadline) return { ...done(deadline, false, 'fetch timed out'), miss: true };
            if (res2.ok) return { ...done(tt, true, 'miss, fetched'), miss: true };
          }
          return { ...done(Math.min(tt, deadline), false, 'fetch failed'), miss: true };
        }
        const half = (res.edges[e.id]?.hopMs ?? 0) / 2;
        // a proxy gives up on its upstream after its connect timeout (a dead machine) or read timeout: 504
        const T = kind === 'router' ? PROXY_MS[String(d.kind)] : undefined;
        const lim = T ? Math.min(deadline, t + (res.nodes[e.target]?.silent ? T[0] : T[1])) : deadline;
        const res2 = visit(e.target, t + half, depth + 1, next, lim);
        if (res2.end > lim || (!res2.ok && res2.end >= lim)) { // late, or nothing answered before the limit
          // nothing answered the connect: nginx and ingress-nginx try another upstream that does answer
          const alt = T && NEXT_UPSTREAM.has(String(d.kind)) && d.algorithm !== 'path' && res.nodes[e.target]?.silent ? pick(kids.filter((k) => !res.nodes[k.target]?.silent)) : undefined;
          if (!alt) return done(lim + half, false, 'upstream timed out (504)');
          const half2 = (res.edges[alt.id]?.hopMs ?? 0) / 2;
          const lim2 = Math.min(deadline, lim + half + T![1]);
          const res3 = visit(alt.target, lim + half + half2, depth + 1, next, lim2);
          if (res3.end > lim2) return done(lim2 + half2, false, 'upstream timed out (504)');
          return done(res3.end + half2, res3.ok);
        }
        return done(res2.end + half, res2.ok);
      }
      // services (and anything else that calls on): every outgoing edge, N calls each
      const retries = kind === 'service' ? num(d.retries) : 0;
      const timeout = tp.timeoutMs ?? Infinity;
      const until = Math.min(deadline, t0 + timeout);
      const call = (e: SimEdge, at: number) => {
        const half = (res.edges[e.id]?.hopMs ?? 0) / 2; // cross-AZ / cross-region: half out, half back
        let tt = at;
        const wire = res.edges[e.id]?.connect; // opening a connection first, or being refused one
        for (let a = 0; a <= retries && tt < until && work <= MAX_HOPS; a++) {
          tt = connAt(tp, e.target, tt, until);
          if (wire && wire.refuse > 0 && r() < wire.refuse) {
            tt += wire.ms; // "too many clients": the attempt fails at once
            continue;
          }
          if (wire && wire.p > 0 && r() < wire.p) tt += wire.ms;
          const res2 = visit(e.target, tt + half, depth + 1, next, until, a ? `retry ${a}` : undefined, { tp, via: e.id, retries });
          tt = res2.end + half;
          if (res2.ok) return { end: tt, ok: true };
          if (res2.miss) break; // the fetch made its own retries
        }
        return { end: tt, ok: false };
      };
      let ok = true;
      if (d.parallel) {
        // every call at once, except that each query needs a connection: queries to one database share
        // its pool (whichever wire they come from) and run in waves of what the pool holds
        const queues = new Map<string, SimEdge[]>();
        let room = MAX_HOPS - work; // never line up more calls than the work cap lets run
        for (const e of kids) {
          const list = queues.get(e.target) ?? [];
          for (let k = count(e); k > 0; k--, room--) {
            if (room <= 0) {
              work = MAX_HOPS + 1; // more calls than we trace: the request counts as too big, not as a success
              break;
            }
            list.push(e);
          }
          queues.set(e.target, list);
        }
        let end = t;
        // queries first: they start now and hold their connections until they come back, so a cache miss
        // that comes back wanting one of the same pool's connections waits for it
        const pooled = (id: string) => (tp.lanes?.[id] ?? Infinity) < 1000;
        for (const [target, list] of [...queues].sort(([a], [b]) => Number(pooled(b)) - Number(pooled(a)))) {
          const lanes = tp.lanes?.[target] ?? Infinity;
          const free = pooled(target) ? lanesHeld(tp, target, lanes) : undefined;
          let tw = t;
          for (let i = 0; i < list.length && tw < until && work <= MAX_HOPS; i += lanes) {
            let we = tw;
            for (let j = i; j < Math.min(list.length, i + lanes) && work <= MAX_HOPS; j++) {
              const c = call(list[j], tw);
              if (free) free[j - i] = c.end;
              we = Math.max(we, c.end);
              ok &&= c.ok;
            }
            tw = we;
          }
          end = Math.max(end, tw);
        }
        t = end;
      } else {
        outer: for (const e of kids) for (let k = count(e); k > 0 && work <= MAX_HOPS; k--) {
          const c = call(e, t);
          t = c.end;
          if (!c.ok) {
            ok = false;
            break outer; // most code throws on the first failed call
          }
          if (t - t0 > timeout) break outer;
        }
      }
      if (t - t0 > timeout) return done(t0 + timeout, false, 'timeout');
      return done(t, ok);
    };

    // which client sends this request
    let x = r() * totalIn;
    let src = sources[sources.length - 1];
    for (const s of sources) if ((x -= res.nodes[s.id].in) <= 0) {
      src = s;
      break;
    }
    work = 0;
    held.clear();
    const v = visit(src.id, 0, 0, new Set(), Infinity);
    spent += work;
    return { ...v, cut: work > MAX_HOPS };
  };
  let spent = 0;

  const ms = new Float64Array(N);
  const okFlags = new Uint8Array(N);
  const seedOf = new Uint32Array(N);
  const stopAt = opts.budgetMs ? performance.now() + opts.budgetMs : Infinity;
  let kept = 0;
  let cut = 0;
  for (let i = 0; i < N; i++) {
    const v = run(i, null);
    if (v.cut) cut++;
    else {
      ms[kept] = v.end;
      okFlags[kept] = v.ok ? 1 : 0;
      seedOf[kept++] = i;
    }
    if ((spent > BUDGET || (i % 50 === 49 && performance.now() > stopAt)) && i >= 99) break;
  }
  N = kept;
  if (!N) return null;
  const okIdx = [...Array(N).keys()].filter((i) => okFlags[i]).sort((a, b) => ms[a] - ms[b]);
  const okMs = okIdx.map((i) => ms[i]);
  const traceOf = (i: number | undefined): Trace | undefined => {
    if (i === undefined) return undefined;
    const spans: Span[] = [];
    perNode.clear(); // re-running records nodes again; per-node stats are rebuilt below anyway
    const v = run(seedOf[i], spans);
    return { ms: v.end, ok: v.ok, spans };
  };

  // per-node stats from the main pass (collect before re-running traces)
  const nodeStats: Tail['perNode'] = {};
  for (const [id, list] of perNode) {
    list.sort((a, b) => a - b);
    nodeStats[id] = { n: list.length, p50: quantile(list, 0.5), p99: quantile(list, 0.99) };
  }

  // log-spaced histogram, 4 buckets per decade from 0.1 ms to 100 s
  const hist: Tail['hist'] = [];
  for (let k = -4; k < 20; k++) hist.push({ lo: 10 ** (k / 4), hi: 10 ** ((k + 1) / 4), ok: 0, err: 0 });
  for (let i = 0; i < N; i++) {
    const v = Math.max(ms[i], 0.1);
    const b = Math.min(hist.length - 1, Math.max(0, Math.floor(Math.log10(v) * 4) + 4));
    if (okFlags[i]) hist[b].ok++;
    else hist[b].err++;
  }
  while (hist.length && hist[hist.length - 1].ok + hist[hist.length - 1].err === 0) hist.pop();
  while (hist.length && hist[0].ok + hist[0].err === 0) hist.shift();

  let worst = 0;
  for (let i = 1; i < N; i++) if (ms[i] > ms[worst]) worst = i;
  const traces = {
    p50: traceOf(okIdx[Math.floor(okIdx.length * 0.5)]),
    p99: traceOf(okIdx[Math.min(okIdx.length - 1, Math.floor(okIdx.length * 0.99))]),
    worst: traceOf(worst),
  };

  return {
    n: N,
    cut,
    okRate: okIdx.length / N,
    mean: okMs.length ? okMs.reduce((a, b) => a + b, 0) / okMs.length : NaN,
    p50: quantile(okMs, 0.5),
    p90: quantile(okMs, 0.9),
    p99: quantile(okMs, 0.99),
    p999: quantile(okMs, 0.999),
    max: okMs.length ? okMs[okMs.length - 1] : NaN,
    hist,
    perNode: nodeStats,
    traces,
  };
}
