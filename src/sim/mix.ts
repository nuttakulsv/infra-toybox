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
 *  the success rate exact. */
export function reduce(m: Mix): Mix {
  const list = m.filter((c) => c.p > EPS);
  if (list.length <= MAX) return list;
  const at = (c: Comp) => c.f + c.v;
  list.sort((a, b) => (a.ok === b.ok ? at(a) - at(b) : a.ok ? -1 : 1));
  const cost = (a: Comp, b: Comp) => (a.ok === b.ok ? Math.sqrt(a.p + b.p) * Math.abs(at(a) - at(b)) : Infinity);
  const costs = list.slice(0, -1).map((c, i) => cost(c, list[i + 1]));
  while (list.length > MAX) {
    let best = -1;
    for (let i = 0; i < costs.length; i++) if (costs[i] < Infinity && (best < 0 || costs[i] < costs[best])) best = i;
    if (best < 0) break; // only one of each outcome left
    const [a, b] = [list[best], list[best + 1]];
    const p = a.p + b.p;
    const f = (a.p * a.f + b.p * b.f) / p;
    const merged = { p, f, v: Math.max(0, (a.p * at(a) + b.p * at(b)) / p - f), ok: a.ok };
    list.splice(best, 2, merged);
    costs.splice(best, 1);
    if (best > 0) costs[best - 1] = cost(list[best - 1], merged);
    if (best < costs.length) costs[best] = cost(merged, list[best + 1]);
  }
  return list;
}

/** a, then b if a succeeded (most code throws on the first failed call). */
export function then(a: Mix, b: Mix): Mix {
  const out: Mix = [];
  for (const x of a) {
    if (!x.ok) out.push(x);
    else for (const y of b) out.push({ p: x.p * y.p, f: x.f + y.f, v: x.v + y.v, ok: y.ok });
  }
  return reduce(out);
}

/** a, and if it failed, b. */
export function orElse(a: Mix, b: Mix): Mix {
  const out: Mix = [];
  for (const x of a) {
    if (x.ok) out.push(x);
    else for (const y of b) out.push({ p: x.p * y.p, f: x.f + y.f, v: x.v + y.v, ok: y.ok });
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

/** Turn a distribution given by its CDF on a grid back into components, one per quantile band. */
function fromCdf(grid: number[], G: number[], ok: boolean, weight: number): Mix {
  const out: Mix = [];
  // inner bands become points at their mean (an exponential would leak a tail far past the band), finer
  // toward the top where timeouts bite; only the last band keeps an exponential tail, which is what the
  // slowest of N looks like
  const bands = [0, 0.3, 0.6, 0.8, 0.9, 0.95, 0.98, 0.995, 1];
  for (let b = 0; b + 1 < bands.length; b++) {
    const [lo, hi] = [bands[b], bands[b + 1]];
    let mass = 0;
    let moment = 0;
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
    }
    if (mass <= EPS) continue;
    const avg = moment / mass;
    out.push(hi < 1 ? { p: mass * weight, f: avg, v: 0, ok } : { p: mass * weight, f: start, v: Math.max(0, avg - start), ok });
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
      pts.add(c.f - 1e-9);
      if (c.v > 0) for (let x = 0.05; x < reach; x *= 1.25) pts.add(c.f + c.v * x);
    }
    const grid = [...pts].sort((a, b) => a - b);
    const F = (list: Comp[], sum: number) => grid.map((x) => list.reduce((a, c) => a + c.p * cdf(c, x), 0) / sum);
    const Gok = good.length ? F(good, okP * t).map((x) => x ** n) : [];
    const Gall = F(m, t).map((x) => x ** n);
    const allOk = okP ** n;
    // when something fails the request still waits for every call; their slowest is close enough
    return reduce([...(good.length ? fromCdf(grid, Gok, true, allOk) : []), ...fromCdf(grid, Gall, false, 1 - allOk)]);
  };
  if (frac < EPS) return at(whole);
  return blend([{ m: at(whole), w: 1 - frac }, { m: at(whole + 1), w: frac }]);
}

/** The caller gives up at T ms: anything slower becomes an error that took T. */
export function deadline(m: Mix, T: number): Mix {
  if (!Number.isFinite(T)) return m;
  const out: Mix = [];
  for (const c of m) {
    if (c.f >= T) {
      out.push({ p: c.p, f: T, v: 0, ok: false });
      continue;
    }
    const q = c.v > 0 ? Math.exp(-(T - c.f) / c.v) : 0;
    if (q < 1) {
      const inTime = c.v > 0 ? c.v - ((T - c.f) * q) / (1 - q) : 0; // E[X | X < T - f] for an exponential
      out.push({ p: c.p * (1 - q), f: c.f, v: Math.max(0, inTime), ok: c.ok });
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
