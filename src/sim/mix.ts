// Latency as a small mixture of shifted exponentials, each tagged with how the request ended.
// A mean and a success rate can't tell "90% answered from cache in 1 ms, 10% wait 2 s for S3" from
// "everyone waits 200 ms", and a timeout treats those very differently. A handful of components can:
// sequential calls, retries, the slowest of N parallel calls, cache hits and timeouts all become exact
// (or close) operations on them, so the fluid model agrees with the per-request tracer.

/** With probability p: latency = f + Exp(mean v), ending in success (ok) or an error. */
export type Comp = { p: number; f: number; v: number; ok: boolean };
export type Mix = Comp[];

const MAX = 10; // components kept per mixture
const EPS = 1e-9;

const total = (m: Mix) => m.reduce((a, c) => a + c.p, 0);
export const mean = (m: Mix) => {
  const t = total(m);
  return t > 0 ? m.reduce((a, c) => a + c.p * (c.f + c.v), 0) / t : 0;
};
export const okShare = (m: Mix) => {
  const t = total(m);
  return t > 0 ? m.reduce((a, c) => a + (c.ok ? c.p : 0), 0) / t : 1;
};
/** The least time any request takes. */
export const floor = (m: Mix) => m.reduce((a, c) => (c.p > EPS ? Math.min(a, c.f) : a), Infinity);

/** One step: fixed part f, variable mean v, succeeding with probability ok. */
export function step(f: number, v: number, ok = 1): Mix {
  const m: Mix = [];
  if (ok > EPS) m.push({ p: ok, f, v, ok: true });
  if (ok < 1 - EPS) m.push({ p: 1 - ok, f, v, ok: false });
  return m;
}
export const instant: Mix = [{ p: 1, f: 0, v: 0, ok: true }];

export const shift = (m: Mix, d: number): Mix => (d ? m.map((c) => ({ ...c, f: c.f + d })) : m);

/** One of several outcomes, picked by weight. */
export function blend(parts: { m: Mix; w: number }[]): Mix {
  const sum = parts.reduce((a, x) => a + x.w, 0);
  if (sum <= 0) return instant;
  const out: Mix = [];
  for (const x of parts) if (x.w > 0) for (const c of x.m) out.push({ ...c, p: (c.p * x.w) / sum });
  return reduce(out);
}

/** Merge neighbouring components (same outcome, closest in time) until at most MAX are left. Mass counts
 *  only weakly, so the rare slow outcomes that decide timeouts keep their own components. Keeps the mean and
 *  the success rate exact. O(n log n): a heap of neighbour pairs over a linked list. */
// reduce() runs thousands of times per simulation: its work arrays are kept between calls. The heap of
// neighbour pairs lives in flat arrays: cost, left, right, and both versions when pushed.
const buffers = (n: number) => ({
  n,
  next: new Int32Array(n),
  prev: new Int32Array(n),
  ver: new Int32Array(n),
  dead: new Uint8Array(n),
  cost: new Float64Array(3 * n),
  left: new Int32Array(3 * n),
  right: new Int32Array(3 * n),
  vl: new Int32Array(3 * n),
  vr: new Int32Array(3 * n),
  heap: new Int32Array(3 * n),
});
let scratch = buffers(256);

export function reduce(m: Mix): Mix {
  const items = m.filter((c) => c.p > EPS);
  const n = items.length;
  if (n <= MAX) return items;
  const at = (c: Comp) => c.f + c.v;
  items.sort((a, b) => (a.ok === b.ok ? at(a) - at(b) : a.ok ? -1 : 1));
  if (scratch.n < n) scratch = buffers(2 * n);
  const { next, prev, ver, dead, cost, left, right, vl, vr, heap } = scratch;
  for (let i = 0; i < n; i++) {
    next[i] = i + 1 < n ? i + 1 : -1;
    prev[i] = i - 1;
    ver[i] = 0;
    dead[i] = 0;
  }
  let used = 0;
  let len = 0;
  const swap = (a: number, b: number) => {
    const t = heap[a];
    heap[a] = heap[b];
    heap[b] = t;
  };
  const push = (i: number, j: number) => {
    if (i < 0 || j < 0 || items[i].ok !== items[j].ok) return;
    const e = used++;
    cost[e] = Math.sqrt(items[i].p + items[j].p) * Math.abs(at(items[i]) - at(items[j]));
    left[e] = i;
    right[e] = j;
    vl[e] = ver[i];
    vr[e] = ver[j];
    let k = len++;
    heap[k] = e;
    while (k > 0) {
      const p = (k - 1) >> 1;
      if (cost[heap[p]] <= cost[heap[k]]) break;
      swap(p, k);
      k = p;
    }
  };
  const pop = () => {
    const top = heap[0];
    heap[0] = heap[--len];
    for (let k = 0; ; ) {
      const l = 2 * k + 1;
      const r = l + 1;
      let s = k;
      if (l < len && cost[heap[l]] < cost[heap[s]]) s = l;
      if (r < len && cost[heap[r]] < cost[heap[s]]) s = r;
      if (s === k) break;
      swap(s, k);
      k = s;
    }
    return top;
  };
  for (let i = 0; i + 1 < n; i++) push(i, i + 1);
  let count = n;
  while (count > MAX && len > 0) {
    const e = pop();
    const i = left[e];
    const j = right[e];
    if (dead[i] || dead[j] || ver[i] !== vl[e] || ver[j] !== vr[e] || next[i] !== j) continue;
    const a = items[i];
    const b = items[j];
    const p = a.p + b.p;
    const f = (a.p * a.f + b.p * b.f) / p;
    items[i] = { p, f, v: Math.max(0, (a.p * at(a) + b.p * at(b)) / p - f), ok: a.ok };
    ver[i]++;
    dead[j] = 1;
    next[i] = next[j];
    if (next[j] >= 0) prev[next[j]] = i;
    count--;
    push(prev[i], i);
    push(i, next[i]);
  }
  return items.filter((_, i) => !dead[i]);
}

// x then y: means add, and so do variances (an exponential with the summed mean alone would put far too
// much weight near zero: 100 calls of 2 ms each are never done in 10 ms). Keep both by moving part of the
// variable time into the fixed part.
function add(x: Comp, y: Comp, ok: boolean): Comp {
  const v = Math.sqrt(x.v * x.v + y.v * y.v);
  return { p: x.p * y.p, f: x.f + y.f + (x.v + y.v - v), v, ok };
}

/** a, then b if a succeeded (most code throws on the first failed call). */
export function then(a: Mix, b: Mix): Mix {
  const out: Mix = [];
  for (const x of a) {
    if (!x.ok) out.push(x);
    else for (const y of b) out.push(add(x, y, y.ok));
  }
  return reduce(out);
}

/** a, and if it failed, b. */
export function orElse(a: Mix, b: Mix): Mix {
  const out: Mix = [];
  for (const x of a) {
    if (x.ok) out.push(x);
    else for (const y of b) out.push(add(x, y, y.ok));
  }
  return reduce(out);
}

/** A call with up to `retries` more attempts after a failure. */
export function retry(m: Mix, retries: number): Mix {
  let x = m;
  for (let i = 0; i < Math.min(retries, 20); i++) x = orElse(m, x);
  return x;
}

/** k calls one after another; a fractional k means the last call happens that share of the time. */
export function repeat(m: Mix, k: number): Mix {
  if (k <= 0) return instant;
  const whole = Math.floor(k);
  const frac = k - whole;
  let acc = instant;
  let pow = m;
  for (let n = whole; n > 0; n >>= 1) {
    if (n & 1) acc = acc === instant ? pow : then(acc, pow);
    if (n > 1) pow = then(pow, pow);
  }
  if (frac < EPS) return acc;
  return blend([{ m: acc, w: 1 - frac }, { m: then(acc, m), w: frac }]);
}

/** The slowest of two independent calls (both must succeed). */
export function both(a: Mix, b: Mix): Mix {
  const out: Mix = [];
  for (const x of a) {
    for (const y of b) {
      // E[max] of two shifted exponentials, exact: lower one A, higher one B (by f)
      const [A, B] = x.f <= y.f ? [x, y] : [y, x];
      const d = B.f - A.f;
      const e = B.f + B.v + (A.v > 0 ? ((A.v * A.v) / (A.v + B.v)) * Math.exp(-d / A.v) : 0);
      const v = Math.max(A.v, B.v);
      const f = Math.max(B.f, e - v);
      out.push({ p: x.p * y.p, f, v: Math.max(0, e - f), ok: x.ok && y.ok });
    }
  }
  return reduce(out);
}

const cdf = (c: Comp, t: number) => (t < c.f ? 0 : c.v > 0 ? 1 - Math.exp(-(t - c.f) / c.v) : 1);

/** Turn a distribution given by its CDF on a grid back into components, one per quantile band. Bands also
 *  break wherever the CDF is flat (a gap between clusters, e.g. all cache hits vs. any miss), so separate
 *  outcomes never get averaged into a time nobody actually sees. */
function fromCdf(grid: number[], G: number[], ok: boolean, weight: number): Mix {
  const out: Mix = [];
  // finer bands toward the top, where timeouts bite. An inner band keeps its mean and its spread (a shifted
  // exponential with the band's own variance hardly leaks past it; dropping the spread would make later
  // sums too narrow). The last band keeps a plain exponential tail, which is what the slowest of N has.
  const edges = new Set([0, 0.3, 0.6, 0.8, 0.9, 0.95, 0.98, 0.995, 1]);
  for (let i = 1; i < grid.length; i++) {
    // almost no mass across a long stretch of time: a gap between clusters
    const flat = G[i] - G[i - 1] < 1e-5 && grid[i] - grid[i - 1] > 0.1 * (grid[i - 1] - grid[0] + 1);
    if (flat && G[i - 1] > 1e-4 && G[i - 1] < 1 - 1e-4) edges.add(G[i - 1]);
  }
  const bands = [...edges].sort((a, b) => a - b);
  for (let b = 0; b + 1 < bands.length; b++) {
    const [lo, hi] = [bands[b], bands[b + 1]];
    let mass = 0;
    let moment = 0;
    let square = 0;
    let start = NaN;
    for (let i = 1; i < grid.length; i++) {
      const g0 = Math.max(lo, Math.min(hi, G[i - 1]));
      const g1 = Math.max(lo, Math.min(hi, G[i]));
      if (g1 <= g0) continue;
      const at = (g: number) => (G[i] > G[i - 1] ? grid[i - 1] + ((grid[i] - grid[i - 1]) * (g - G[i - 1])) / (G[i] - G[i - 1]) : grid[i]);
      const [t0, t1] = [at(g0), at(g1)];
      if (Number.isNaN(start)) start = t0;
      mass += g1 - g0;
      moment += ((g1 - g0) * (t0 + t1)) / 2;
      square += ((g1 - g0) * (t0 * t0 + t0 * t1 + t1 * t1)) / 3;
    }
    if (mass <= EPS) continue;
    const avg = moment / mass;
    const sd = Math.min(Math.sqrt(Math.max(0, square / mass - avg * avg)), avg - start);
    out.push({ p: mass * weight, f: hi < 1 ? avg - sd : start, v: hi < 1 ? sd : Math.max(0, avg - start), ok });
  }
  return out;
}

/** k independent calls in parallel, waiting for the slowest: P(slowest ≤ t) = F(t)^k. */
export function fanout(m: Mix, k: number): Mix {
  if (k <= 0) return instant;
  const whole = Math.floor(k);
  const frac = k - whole;
  const at = (n: number): Mix => {
    if (n <= 0) return instant;
    if (n === 1) return m;
    const t = total(m);
    const good = m.filter((c) => c.ok);
    const okP = good.reduce((a, c) => a + c.p, 0) / t;
    // grid: each component's own scale, out to where n draws almost surely end
    const reach = Math.log(n) + 14;
    const pts = new Set<number>();
    for (const c of m) {
      pts.add(c.f);
      pts.add(c.f - Math.max(1e-9, Math.abs(c.f) * 1e-12)); // just before a jump, even at 2e7 ms
      if (c.v > 0) for (let x = 0.05; x < reach; x *= 1.25) pts.add(c.f + c.v * x);
    }
    const grid = [...pts].sort((a, b) => a - b);
    const F = (list: Comp[], sum: number) => grid.map((x) => list.reduce((a, c) => a + c.p * cdf(c, x), 0) / sum);
    const allOk = okP ** n;
    const Gok = good.length ? F(good, okP * t).map((x) => x ** n) : [];
    const Gall = F(m, t).map((x) => x ** n);
    // given that something failed: (F^n - P(all ok)·F_ok^n) / (1 - P(all ok))
    let run = 0;
    const Gbad = allOk < 1 - EPS ? Gall.map((x, i) => (run = Math.max(run, Math.min(1, Math.max(0, (x - (good.length ? allOk * Gok[i] : 0)) / (1 - allOk)))))) : [];
    const res = reduce([...(good.length && allOk > EPS ? fromCdf(grid, Gok, true, allOk) : []), ...(Gbad.length ? fromCdf(grid, Gbad, false, 1 - allOk) : [])]);
    // the grid missed everything (it can't, but if it did, the slowest of n is no faster than one)
    return total(res) > 0.5 ? res : m;
  };
  if (frac < EPS) return at(whole);
  return blend([{ m: at(whole), w: 1 - frac }, { m: at(whole + 1), w: frac }]);
}

/** The caller gives up at T ms: anything slower becomes an error that took T. What finishes in time stays
 *  below T (so a second, longer deadline can't cut it again). */
export function deadline(m: Mix, T: number): Mix {
  if (!Number.isFinite(T)) return m;
  const out: Mix = [];
  for (const c of m) {
    if (c.f >= T) {
      out.push({ p: c.p, f: T, v: 0, ok: false });
      continue;
    }
    const D = T - c.f;
    const q = c.v > 0 ? Math.exp(-D / c.v) : 0;
    if (q < 1) {
      const p = c.p * (1 - q);
      if (q < 1e-3) out.push({ p, f: c.f, v: c.v, ok: c.ok }); // hardly touched: keep the shape
      else {
        // the in-time part of an exponential cut at D, as a shifted exponential with its mean and spread.
        // Points would be exact on two moments but turn every later deadline into a cliff; this leaks a
        // little past D (at most ~6% of it, when the cut is deep) and moves smoothly.
        const mean = c.v - (D * q) / (1 - q);
        const sd = Math.min(mean, Math.sqrt(Math.max(0, c.v * c.v - (D * D * q) / (1 - q) ** 2)));
        out.push({ p, f: c.f + mean - sd, v: sd, ok: c.ok });
      }
    }
    if (q > EPS) out.push({ p: c.p * q, f: T, v: 0, ok: false });
  }
  return reduce(out);
}

/** Erlang C: probability an arrival has to wait in an M/M/c queue at utilization rho. */
export function erlangC(c: number, rho: number): number {
  if (rho <= 0) return 0;
  if (rho >= 1) return 1;
  const k = Math.max(1, Math.round(c));
  const a = k * rho;
  let b = 1; // Erlang B, built up iteratively (stable for large k)
  for (let i = 1; i <= k; i++) b = (a * b) / (i + a * b);
  return b / (1 - rho * (1 - b));
}

/** Time spent queueing: nothing for most requests at low load, close to the cap when saturated. */
export function queued(c: number, rho: number, wait: number): Mix {
  if (wait <= 0) return instant;
  if (rho >= 1) return step(0.5 * wait, 0.5 * wait); // saturated: at least half the cap, then a tail
  const pw = erlangC(c, rho);
  if (pw <= EPS) return step(0, wait);
  return blend([{ m: instant, w: 1 - pw }, { m: step(0, wait / pw), w: pw }]);
}

/** Expected attempts of one call (up to `retries` retries) made after `pre`, by a caller that gives up at T:
 *  a call is only made if everything before it succeeded and the deadline has not passed yet. */
export function attempts(pre: Mix, a: Mix, retries: number, T: number): number {
  let cur = pre.filter((c) => c.ok);
  let n = 0;
  for (let j = 0; j <= retries && cur.length; j++) {
    n += cur.reduce((s, c) => s + c.p * cdf(c, T), 0);
    // the failed attempts (with their time so far) are the ones that try again
    if (j < retries) cur = then(cur, a).filter((c) => !c.ok).map((c) => ({ ...c, ok: true }));
  }
  return n;
}
