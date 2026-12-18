import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blend, both, deadline, fanout, mean, okShare, repeat, retry, step, then, type Mix } from './mix.ts';

const near = (a: number, b: number, tol: number, what: string) => assert.ok(Math.abs(a - b) <= tol, `${what}: ${a} vs ${b}`);

test('a deadline on one exponential is exact', () => {
  const m = deadline(step(0, 100), 100);
  near(okShare(m), 1 - Math.exp(-1), 1e-9, 'in time');
  near(mean(m), 100 * (1 - Math.exp(-1)), 1e-9, 'E[min(X, T)]');
});

test('a cache in front of a slow store: hits make the deadline, misses do not', () => {
  const m = deadline(blend([{ m: step(1, 0.2), w: 0.9 }, { m: step(2000, 50), w: 0.1 }]), 100);
  near(okShare(m), 0.9, 1e-6, 'success');
});

test('retries cannot finish after the deadline', () => {
  // 400 ms call failing half the time, 5 retries, caller waits 500 ms: only the first attempt can make it
  const m = deadline(retry(step(400, 0, 0.5), 5), 500);
  near(okShare(m), 0.5, 1e-9, 'success');
  near(okShare(retry(step(400, 0, 0.5), 5)), 1 - 0.5 ** 6, 1e-9, 'without a deadline');
});

test('sequential and fractional calls', () => {
  near(mean(repeat(step(10, 0), 3)), 30, 1e-9, '3 calls');
  near(mean(repeat(step(10, 0), 0.5)), 5, 1e-9, 'half a call');
  near(okShare(repeat(step(10, 0, 0.9), 2)), 0.81, 1e-9, 'both must succeed');
});

test('slowest of N parallel calls follows H(N)', () => {
  const h100 = [...Array(100).keys()].reduce((a, i) => a + 1 / (i + 1), 0);
  near(mean(fanout(step(0, 1), 100)), h100, 0.05 * h100, 'E[max of 100 exponentials]');
  near(mean(fanout(step(100, 0), 1000)), 100, 1e-9, 'fixed latency does not grow');
  near(mean(both(step(0, 1), step(0, 1))), 1.5, 1e-9, 'max of two');
});

// sample the same model request by request
test('compositions agree with Monte Carlo', () => {
  let seed = 7;
  const r = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const exp = (v: number) => -Math.log(1 - r()) * v;
  const T = 15;
  const N = 200_000;
  // service: own 1 + Exp(3), 1% errors; then 7 parallel cache lookups with one retry each;
  // cache: 0.3 + Exp(0.1), 20% misses go on to a DB 0.5 + Exp(2) with 0.5% errors
  const lookup = () => {
    let t = 0.3 + exp(0.1);
    let ok = true;
    if (r() < 0.2) {
      t += 0.5 + exp(2);
      ok = r() >= 0.005;
    }
    return { t, ok };
  };
  let ok = 0;
  let sum = 0;
  for (let i = 0; i < N; i++) {
    let t = 1 + exp(3);
    let good = r() >= 0.01;
    if (good) {
      let end = 0;
      for (let k = 0; k < 7; k++) {
        let a = lookup();
        let tt = a.t;
        if (!a.ok) {
          a = lookup();
          tt += a.t;
        }
        end = Math.max(end, tt);
        good &&= a.ok;
      }
      t += end;
    }
    if (t <= T && good) ok++;
    sum += Math.min(t, T);
  }
  const cache = blend([{ m: step(0.3, 0.1), w: 0.8 }, { m: then(step(0.3, 0.1), step(0.5, 2, 0.995)), w: 0.2 }]);
  const m = deadline(then(step(1, 3, 0.99), fanout(retry(cache, 1), 7)), T);
  near(okShare(m), ok / N, 0.02, 'success with deadline');
  near(mean(m), sum / N, 0.08 * (sum / N), 'mean with deadline');
});

test('the slowest of N draws from overlapping components', () => {
  // 96% take 3 + Exp(1) ms, 4% take 3 + Exp(2.1) ms: the slowest of 30 is ~3 + H(30) at least
  const m = blend([{ m: step(3, 1), w: 0.96 }, { m: step(3, 2.1), w: 0.04 }]);
  let seed = 3;
  const r = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  let sum = 0;
  const N = 100_000;
  for (let i = 0; i < N; i++) {
    let mx = 0;
    for (let k = 0; k < 30; k++) mx = Math.max(mx, 3 - Math.log(1 - r()) * (r() < 0.96 ? 1 : 2.1));
    sum += mx;
  }
  near(mean(fanout(m, 30)), sum / N, 0.03 * (sum / N), 'E[max of 30]');
  // and its tail: share of fan-outs slower than 10 ms
  const late = 1 - okShare(deadline(fanout(m, 30), 10));
  seed = 3;
  let over = 0;
  for (let i = 0; i < N; i++) {
    let mx = 0;
    for (let k = 0; k < 30; k++) mx = Math.max(mx, 3 - Math.log(1 - r()) * (r() < 0.96 ? 1 : 2.1));
    if (mx > 10) over++;
  }
  // the mixture resolves a tail in quantile bands (p90, p95, p98, p99.5), so this is a staircase:
  // within about a band's width. The per-request tracer is the exact view.
  near(late, over / N, 0.02, 'P(slowest > 10 ms)');
});
