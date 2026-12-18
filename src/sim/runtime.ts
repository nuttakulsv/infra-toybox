// What a language runtime does with one process's load: garbage collection, heap limits,
// CFS throttling under a CPU limit. Steady-state formulas, per process.
//
// Coefficients come from runtime docs and source (Go GC guide, HotSpot ergonomics, V8 heap sizing
// in Node 24, .NET GC config and DATAS, CPython gc thresholds, Linux CFS bandwidth control) plus
// rough local measurements. They are starting points: every real service needs its own profile.

import type { NodeData } from './catalog.ts';
import type { Runtime } from './catalog.ts';

export type Pause = { perSec: number; ms: number; label: string };
export type RuntimeLoad = {
  rps: number;       // requests per second, this process
  inflight: number;  // requests in flight, this process
  memMB: number;     // container memory limit (every process in the pod sees all of it)
  vcpu: number;      // container CPU limit
  workers: number;   // processes in the pod
  hostCores: number; // cores the machine really has
  cpuMs: number;     // CPU per request before GC
  podRps: number;    // requests per second, whole pod (for throttling)
};
export type RuntimeView = {
  gcCpuMs: number;     // GC CPU per request (cores it takes, spread over requests)
  gcLoopMs: number;    // time per request the request thread / event loop is stopped by GC
  pauses: Pause[];     // stop-the-world or loop-blocking pauses
  liveMB: number;      // live heap, per process
  heapMB: number;      // heap the process keeps (live + room for garbage), per process
  heapLimitMB: number; // where the language itself gives up (Infinity: only the container limit)
  rssMB: number;       // process memory the container is charged for
  podExtraMB: number;  // shared per pod (PHP OPcache)
  crash?: string;      // the language's own out-of-memory error
  gcName: string;
  threads: number;     // threads that can run at once (for throttling)
  throttle?: { prob: number; maxMs: number; periods: number };
  notes: string[];
};

const num = (d: NodeData, k: string, dflt = 0) => (Number.isFinite(Number(d[k])) ? Number(d[k]) : dflt);
const T = 100; // CFS period, ms

/** Threads that can be on a CPU at the same moment, per pod. */
export function runnableThreads(rt: Runtime, d: NodeData, vcpu: number, workers: number, hostCores: number): number {
  const aware = d.cpuAware !== false;
  const C = Math.max(0.01, vcpu);
  let p: number;
  if (rt.gc === 'go') p = aware ? Math.max(2, Math.ceil(C)) : hostCores; // Go 1.25+: GOMAXPROCS = max(2, ceil(limit))
  // JVM (JDK 10+), .NET, Tokio read the cgroup quota, but only for the threads they size themselves (GC, JIT,
  // ForkJoin): a fixed request pool like Tomcat's maxThreads=200 runs all its threads at once on the host's cores
  else if (rt.allCores) p = Math.max(aware ? Math.ceil(C) : hostCores, rt.model === 'threads' ? workers * num(d, 'threads', rt.threads) : 0);
  else p = workers + (rt.gc === 'v8' || rt.gc === 'jsc' ? (num(d, 'cryptoMs') > 0 ? workers * num(d, 'uvThreads', 4) : 0) : 0);
  return Math.max(1, Math.min(p, hostCores));
}

/**
 * Linux CFS bandwidth control: C cores of quota per 100 ms period. A period is throttled when the CPU
 * the pod wants in it is more than C x 100 ms; it can only want more if more than C threads can run.
 * Demand per period ~ Normal(mean, sd): request bursts (Poisson, a bit burstier) plus a floor for
 * background bursts, and GC cycles that dump their whole mark work into one period.
 */
export function cfsThrottle(P: number, C: number, demandCores: number, sMs: number, rps: number, gc: { perSec: number; cpuMs: number }[] = []) {
  if (P <= C || demandCores <= 0) return undefined;
  const quota = C * T;
  const cap = P * T;
  const m = Math.min(demandCores * T, cap);
  const sd = Math.sqrt(2 * ((rps * T) / 1000) * sMs * sMs * 1.2 + (0.25 * m) ** 2);
  const window = (D: number) => T * Math.max(0, 1 - quota / Math.min(cap, D)); // quota gone at C*T/(D/T) ms
  const parts: { p: number; w: number }[] = [];
  if (sd > 0) {
    const z = (quota - m) / sd;
    const tail = 0.5 * erfc(z / Math.SQRT2);
    const over = m + (sd * Math.exp((-z * z) / 2)) / Math.sqrt(2 * Math.PI) / Math.max(tail, 1e-12); // E[D | D > quota]
    if (tail > 1e-9) parts.push({ p: tail, w: window(over) });
  }
  for (const c of gc) if (c.perSec > 0 && m + c.cpuMs > quota) parts.push({ p: Math.min(1, (c.perSec * T) / 1000), w: window(m + c.cpuMs) });
  let periods = 0;
  let prob = 0;
  let wsum = 0;
  for (const { p, w } of parts) {
    periods = 1 - (1 - periods) * (1 - p);
    const hit = p * Math.min(1, w / T + sMs / T); // arrives in the dead window, or its work runs into it
    prob += hit;
    wsum += hit * w;
  }
  return prob > 1e-6 ? { prob: Math.min(1, prob), maxMs: wsum / prob, periods } : undefined;
}

// complementary error function (Numerical Recipes erfcc, |error| < 1.2e-7)
function erfc(x: number): number {
  const z = Math.abs(x);
  const t = 1 / (1 + z / 2);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 + t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

const MiB = 1048576;

export function runtimeView(rt: Runtime, d: NodeData, load: RuntimeLoad): RuntimeView {
  const { rps, inflight, memMB: M, vcpu, workers, hostCores } = load;
  const C = Math.max(0.01, vcpu);
  const alloc = num(d, 'allocKB') > 0 ? num(d, 'allocKB') : rt.allocKB;
  const A = (rps * alloc) / 1024; // MiB/s allocated by this process
  const inflightMB = (inflight * rt.memPerInflightKB) / 1024;
  const L = rt.liveMB + num(d, 'cacheMB') + inflightMB; // live heap
  const promo = 0.015 * A; // what survives long enough to reach the old generation
  const survivors = (Y: number) => Math.min(Y, 0.08 * Y + inflightMB); // in-flight requests are live at GC time
  const gcThreads = Math.max(1, rt.allCores ? Math.min(8, Math.ceil(C)) : Math.min(4, Math.ceil(C)));
  const Peff = gcThreads ** 0.8;
  const pauses: Pause[] = [];
  const notes: string[] = [];
  let cpu = 0; // GC CPU-ms per second
  let loop = 0; // ms per second the request thread is stopped
  let heap = L;
  let limit = Infinity;
  let crash: string | undefined;
  let gcName: string = rt.gc;
  let podExtraMB = 0;
  const bursts: { perSec: number; cpuMs: number }[] = []; // each collection's CPU lands in one CFS period
  let native = rt.nativeMB;
  const add = (perSec: number, W: number, D: number, label: string, stw = true) => {
    if (!(perSec > 0)) return;
    cpu += perSec * W;
    bursts.push({ perSec, cpuMs: W });
    if (stw) {
      loop += perSec * D;
      pauses.push({ perSec, ms: D, label });
    }
  };

  switch (rt.gc) {
    case 'go': {
      const gogc = Math.max(10, num(d, 'gogc', 100));
      const procs = runnableThreads(rt, d, vcpu, 1, hostCores);
      let goal = Math.max(4, L + (L * gogc) / 100);
      const memLimit = d.goMemLimit ? 0.85 * M - native : Infinity;
      if (goal > memLimit) goal = Math.max(L * 1.02, memLimit);
      const budget = Math.max(0.1, goal - L);
      const freq = A / budget;
      const W = 0.15 + (1000 * L) / 1500; // ~1.5 GiB/s of marking per core
      const want = freq * W;
      const capped = d.goMemLimit ? Math.min(want, 0.5 * procs * 1000) : want; // the GC CPU limiter
      cpu += capped;
      bursts.push({ perSec: freq, cpuMs: W });
      loop += (capped / (procs * 1000)) * 1000 * 0.25; // mark assists slow allocating goroutines
      pauses.push({ perSec: freq, ms: 0.1, label: 'GC stop-the-world' });
      heap = goal;
      gcName = `Go GC, GOGC=${gogc}${d.goMemLimit ? ', GOMEMLIMIT' : ''}, GOMAXPROCS=${procs}`;
      if (d.goMemLimit && L > memLimit * 0.95) {
        notes.push(`Live heap ${Math.round(L)} MiB is at GOMEMLIMIT: GC runs nonstop (capped at 50% CPU), then the heap passes the limit anyway → OOMKilled.`);
        heap = L * 1.05;
      } else if (d.goMemLimit && budget < L * 0.25) notes.push(`GOMEMLIMIT leaves only ${Math.round(budget)} MiB of room: ${freq.toFixed(0)} GC cycles/s.`);
      if (d.cpuAware === false) notes.push(`GOMAXPROCS=${procs} (the host's cores) on a ${C} vCPU limit: Go before 1.25 without automaxprocs. Expect CFS throttling.`);
      break;
    }
    case 'jvm': {
      const pct = num(d, 'heapPct') > 0 ? num(d, 'heapPct') : 25; // MaxRAMPercentage
      const H = (pct / 100) * M;
      limit = H;
      let which = String(d.jvmGc ?? 'auto');
      if (which === 'auto') {
        which = C < 2 || M < 1792 ? 'serial' : 'g1'; // HotSpot ergonomics
        if (which === 'serial') notes.push(`JVM picked SerialGC by itself: under 2 CPUs or 1792 MiB. One GC thread, longer pauses. Set ‑XX:+UseG1GC (or give it 2 vCPU).`);
      }
      const P1 = which === 'serial' ? 1 : Peff;
      if (which === 'g1') {
        const Y = Math.min(0.2 * H, Math.max(1, H - L - 0.1 * H));
        const S = survivors(Y);
        const yW = 0.5 + 0.015 * Y + 0.45 * S;
        add(A / Y, yW, 0.4 + yW / P1, 'G1 young pause');
        const ihop = 0.45 * H;
        const markFreq = L < ihop ? promo / Math.max(1, ihop - L) : promo / Math.max(1, 0.9 * H - L);
        add(markFreq, 0.5 * L, 1.5, 'G1 remark/cleanup');
        const mixedBudget = L < ihop ? ihop - L : Math.max(1, 0.9 * H - L);
        add(markFreq * 8, (0.4 * mixedBudget) / 8 + yW, 0.4 + (yW + (0.4 * mixedBudget) / 8) / P1, 'G1 mixed pause');
        if (L > 0.9 * H) {
          const fW = (600 * L) / 1024;
          add(promo / Math.max(0.5, H - L), fW, 5 + fW / P1, 'G1 Full GC');
        }
      } else if (which === 'zgc') {
        const Y = 0.2 * H;
        add(A / Y, 0.3 + 0.08 * Y + 0.35 * survivors(Y), 0.08, 'ZGC young pause');
        const mW = 0.65 * L;
        add(promo / Math.max(1, 0.7 * H - L), mW, 0.15, 'ZGC major pause');
        cpu += rps * load.cpuMs * 0.06; // load/store barriers
        const need = Math.max(0.3 * H, (A * mW) / (1000 * Peff));
        if (H - L < need) {
          add(A / Math.max(1, H - L), 0, 20, 'ZGC allocation stall');
          notes.push(`ZGC needs headroom: only ${Math.round(H - L)} MiB free, allocation stalls block threads. Give it a bigger heap.`);
        }
      } else {
        const Y = H / 3;
        const yW = 0.4 + 0.4 * survivors(Y);
        add(A / Y, yW, 0.3 + yW / P1, which === 'serial' ? 'Serial young pause' : 'Parallel young pause');
        const mW = (500 * L) / 1024;
        add(promo / Math.max(1, H - Y - L), mW, 3 + mW / P1, which === 'serial' ? 'Serial full GC' : 'Parallel full GC');
      }
      gcName = `${which === 'g1' ? 'G1' : which === 'zgc' ? 'Generational ZGC' : which === 'serial' ? 'SerialGC' : 'ParallelGC'}, heap ${Math.round(H)} MiB (${pct}% of ${Math.round(M)} MiB)`;
      // -Xmx is a ceiling, not what the JVM holds: it starts at InitialRAMPercentage (1/64) and grows the heap
      // after a GC while at least 40% of it isn't free (MinHeapFreeRatio) or while pauses take more than
      // 1/(1+GCTimeRatio) ≈ 8% of the time. Pauses come about as often as the free heap fills, so the heap
      // that meets the target is the free room at -Xmx shrunk by how far below 8% it runs there.
      const pauseShare = loop / 1000; // at -Xmx
      heap = Math.min(H, Math.max(M / 64, L / 0.6, L + (H - L) * Math.min(1, pauseShare / 0.08)));
      if (heap < H && H + native > M) notes.push(`‑Xmx ${Math.round(H)} MiB plus ${Math.round(native)} MiB outside the heap is more than the ${Math.round(M)} MiB container: the heap holds ${Math.round(heap)} MiB now, but once load makes it grow, the kernel OOM-kills the pod before Java ever throws OutOfMemoryError.`);
      if (L >= 0.98 * H) crash = 'java.lang.OutOfMemoryError: Java heap space';
      else if (L > 0.75 * H) notes.push(`Live data ${Math.round(L)} MiB fills ${Math.round((L / H) * 100)}% of the ${Math.round(H)} MiB heap: GC works hard. Raise ‑XX:MaxRAMPercentage (default 25%).`);
      if (pct === 25 && M >= 1024 && L < 0.75 * H) notes.push(`Heap is 25% of the container (MaxRAMPercentage default). 60-75% is common for a single-JVM container.`);
      break;
    }
    case 'v8': {
      // Node 24 in a cgroup: old space = memory/2, semi-space = memory/64 (max 64 MiB). Every worker process sees the whole container.
      const auto = Math.min(4096, M / 2);
      const H = num(d, 'oldSpaceMB') > 0 ? num(d, 'oldSpaceMB') : auto;
      const semi = M <= 512 ? 1 : Math.min(64, M / 64);
      limit = H;
      const S = survivors(semi);
      add(A / semi, 0.1 + 0.55 * S, 0.08 + (0.55 * S) / Peff, 'V8 scavenge (loop blocked)');
      const room = 0.85 * H - L;
      const budget = Math.max(1, Math.min(0.5 * L, room));
      if (room < 0.1 * L) add(promo / budget, 0.9 * L, 2 + (0.9 * L) / Peff, 'V8 emergency mark-compact');
      else add(promo / budget, 0.9 * L, 1 + 0.06 * L, 'V8 mark-compact finalize');
      heap = L + budget + 3 * semi;
      gcName = `V8, old space ${Math.round(H)} MiB${num(d, 'oldSpaceMB') > 0 ? ' (--max-old-space-size)' : ' (auto: half the container)'}, semi-space ${semi} MiB`;
      if (L >= H) crash = 'FATAL ERROR: Reached heap limit Allocation failed - JavaScript heap out of memory';
      if (workers > 1 && workers * (heap + native) > M * 0.9 && !crash) notes.push(`${workers} workers each think they own ${Math.round(M)} MiB: together they outgrow the container before V8 complains. Set --max-old-space-size per worker.`);
      break;
    }
    case 'jsc': {
      const Y = 16;
      add(A / Y, 0.15 + 0.35 * survivors(Y), 0.2, 'JSC eden collection');
      add(promo / Math.max(1, 0.5 * L), 0.7 * L, 0.5 + 0.015 * L, 'JSC full collection');
      heap = L * 1.5 + Y;
      gcName = 'JavaScriptCore (Riptide)';
      break;
    }
    case 'dotnet': {
      const pct = num(d, 'heapPct') > 0 ? num(d, 'heapPct') : 75; // GCHeapHardLimitPercent
      const H = Math.max(20, (pct / 100) * M);
      limit = H;
      const server = Math.ceil(C) > 1;
      const datasMax = Math.max(1, L * Math.min(10, Math.max(0.1, 15 / Math.sqrt(Math.max(1, L)))));
      const want = server ? Math.min(datasMax, Math.max(4, (A * 0.5) / 20)) : 4;
      const Y = Math.min(want, Math.max(1, 0.8 * H - L));
      const S = survivors(Y);
      const g0W = 0.12 + 0.3 * S;
      add(A / Y, g0W, 0.08 + g0W / Peff, 'gen0 GC');
      const g1W = 0.5 + 0.15 * Y;
      add(A / Y / 8, g1W, 0.2 + g1W / Peff, 'gen1 GC');
      const room = 0.8 * H - L;
      const g2W = 0.5 * L;
      add(promo / Math.max(1, room), g2W, room < 0.1 * L ? 1 + g2W / Peff : 0.5 + 0.025 * L, room < 0.1 * L ? 'blocking gen2 GC' : 'background gen2 GC');
      heap = L * 1.2 + Y;
      gcName = `${server ? 'Server GC + DATAS' : 'Workstation GC (1 CPU)'}, hard limit ${Math.round(H)} MiB (${pct}%)`;
      if (L >= H) crash = 'System.OutOfMemoryException';
      break;
    }
    case 'cpython': {
      const net = ((A * MiB) / 128) * 0.02; // net tracked container objects per second
      const g0 = net / 2000;
      add(g0, 0.06, 0.06, 'gc gen0');
      add(g0 / 11, 0.35, 0.35, 'gc gen1');
      const tracked = (L * MiB) / 128 / 2;
      const g2D = 0.3 + 0.00003 * tracked;
      add(g0 / 121 / 10, g2D, g2D, 'gc gen2 (full)');
      heap = L * 1.15; // refcounting frees most memory at once; fragmentation stays
      gcName = 'CPython refcounting + cyclic GC (2000,10,10)';
      break;
    }
    case 'ruby': {
      const objs = (A * MiB) / 80;
      add(objs / 50000, 0.6, 0.6, 'minor GC');
      const live = (L * MiB) / 80;
      const mW = 0.000035 * live;
      add(promo / Math.max(1, L), mW, 0.4 * mW, 'major GC');
      heap = L * 1.3;
      gcName = 'CRuby generational GC, YJIT';
      break;
    }
    case 'php': {
      cpu += rps * 0.15; // request teardown: the whole request arena is freed at once
      loop += rps * 0.15;
      heap = L + 8; // per-request peak, gone after the response
      podExtraMB = 128; // OPcache shared memory
      limit = 128 + L; // memory_limit is per request
      gcName = 'PHP: per-request memory, freed at the end of each request';
      break;
    }
    default:
      gcName = 'no GC (ownership)';
  }
  if (d.cryptoMs && (rt.gc === 'v8' || rt.gc === 'jsc')) native += num(d, 'uvThreads', 4) * 0.25;

  // CFS throttling for the pod
  const P = runnableThreads(rt, d, vcpu, workers, hostCores);
  const crypto = rt.gc === 'v8' || rt.gc === 'jsc' ? num(d, 'cryptoMs') : 0; // elsewhere it is already in cpuMs
  const demand = (load.podRps * (load.cpuMs + crypto + (rps > 0 ? cpu / rps : 0))) / 1000;
  const throttle = cfsThrottle(P, C, demand, load.cpuMs + crypto, load.podRps, bursts);
  if (throttle && throttle.periods > 0.05) notes.push(`CFS throttling: ${P} threads can run on a ${C} vCPU limit, so ${Math.round(throttle.periods * 100)}% of 100 ms periods run out of quota and stall up to ${Math.round(throttle.maxMs)} ms.`);

  return {
    gcCpuMs: rps > 0 ? cpu / rps : 0,
    gcLoopMs: rps > 0 ? loop / rps : 0,
    pauses: pauses.filter((p) => p.perSec > 1e-6 && p.ms > 0),
    liveMB: L,
    heapMB: heap,
    heapLimitMB: limit,
    rssMB: native + heap,
    podExtraMB,
    crash,
    gcName,
    threads: P,
    throttle,
    notes,
  };
}

/** JIT warm-up: share of steady throughput a pod has `age` effective seconds after it got ready. */
export function warmFactor(rt: Runtime, age: number): number {
  if (rt.warmSec <= 0) return 1;
  return 1 - (1 - rt.coldFactor) * Math.exp((-3 * Math.max(0, age)) / rt.warmSec);
}
