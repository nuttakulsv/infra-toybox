// Everything you can drop on the canvas, with default numbers.
// Numbers are conservative estimates for a small JSON endpoint on a modern cloud vCPU,
// not benchmark peaks. Tune them per node in the inspector; they are starting points.

export type Role = 'source' | 'router' | 'service' | 'cache' | 'database' | 'queue' | 'external' | 'group';
export type Value = number | string | boolean;
export type NodeData = { kind: string; name: string; [key: string]: Value };

export type Runtime = {
  id: string;
  label: string;
  rpsPerCore: number;    // framework overhead only: 1000 / rpsPerCore = ms of CPU per request
  model: 'event-loop' | 'goroutines' | 'async' | 'threads' | 'sync';
  allCores: boolean;     // false = one core per process (Node, Python, Ruby, PHP)
  workers: number;       // default processes per container
  threads: number;       // default slots per worker for threads/sync models (0 = no slot limit)
  memPerInflightKB: number; // memory a request keeps alive while it waits
  cpuCost: number;       // business logic cost vs Go = 1
  startupSec: number;    // time until a new pod passes readiness
  gc: 'go' | 'jvm' | 'v8' | 'jsc' | 'dotnet' | 'cpython' | 'ruby' | 'php' | 'none';
  allocKB: number;       // heap allocated per request (small JSON endpoint, 1-3 queries)
  nativeMB: number;      // per process outside the managed heap: runtime, code, stacks, JIT
  liveMB: number;        // live heap per process at idle (framework, metadata)
  warmSec: number;       // JIT warm-up: seconds to recover 95% of the cold deficit
  coldFactor: number;    // share of steady throughput right after start
  cv: number;            // service time variability (lognormal coefficient of variation)
};

// Lookup tables are null-prototype: user data indexes them, and 'constructor' or '__proto__'
// must come back undefined, not a function from Object.prototype.
const table = <T>(entries: Iterable<readonly [string, T]>): Record<string, T> => Object.assign(Object.create(null), Object.fromEntries(entries));

export const RUNTIMES: Record<string, Runtime> = table(
  ([
    // id, label, rpsPerCore, model, allCores, workers, threads, memPerInflightKB, cpuCost, startupSec, gc, allocKB, nativeMB, liveMB, warmSec, coldFactor, cv
    ['go', 'Go (net/http, Gin)', 18000, 'goroutines', true, 1, 0, 20, 1, 2, 'go', 12, 20, 8, 0, 1, 0.34],
    ['rust', 'Rust (Axum)', 25000, 'async', true, 1, 0, 12, 0.85, 1, 'none', 6, 12, 3, 0, 1, 0.32],
    ['node-express', 'Node.js (Express)', 7500, 'event-loop', false, 1, 0, 48, 2, 3, 'v8', 40, 35, 20, 8, 0.65, 0.4],
    ['nestjs', 'NestJS (Express)', 4500, 'event-loop', false, 1, 0, 64, 2, 5, 'v8', 90, 35, 40, 8, 0.65, 0.44],
    ['nestjs-fastify', 'NestJS (Fastify)', 7000, 'event-loop', false, 1, 0, 56, 2, 5, 'v8', 50, 35, 35, 8, 0.65, 0.4],
    ['bun-elysia', 'Bun + Elysia', 15000, 'event-loop', false, 1, 0, 40, 1.8, 1, 'jsc', 18, 35, 15, 5, 0.7, 0.36],
    ['spring', 'Spring Boot (Tomcat, 200 threads)', 8500, 'threads', true, 1, 200, 80, 1.15, 25, 'jvm', 65, 120, 120, 60, 0.35, 0.38],
    ['spring-vt', 'Spring Boot (virtual threads)', 8500, 'async', true, 1, 0, 40, 1.15, 25, 'jvm', 65, 120, 120, 60, 0.35, 0.38],
    ['dotnet', 'ASP.NET Core', 16000, 'async', true, 1, 0, 32, 1.1, 4, 'dotnet', 28, 60, 40, 20, 0.6, 0.36],
    ['fastapi', 'Python FastAPI (uvicorn)', 3000, 'event-loop', false, 1, 0, 64, 5, 4, 'cpython', 120, 30, 35, 1, 0.95, 0.42],
    ['django', 'Python Django (gunicorn sync)', 1000, 'sync', false, 2, 1, 160, 5, 6, 'cpython', 250, 30, 55, 1, 0.95, 0.46],
    ['laravel', 'PHP Laravel (php-fpm)', 350, 'sync', false, 8, 1, 128, 3, 3, 'php', 4096, 15, 0, 2, 0.4, 0.43],
    ['laravel-octane', 'PHP Laravel Octane', 1200, 'sync', false, 4, 1, 128, 3, 4, 'php', 400, 15, 60, 2, 0.4, 0.39],
    ['rails', 'Ruby on Rails (Puma, YJIT)', 800, 'threads', false, 1, 3, 160, 5, 10, 'ruby', 450, 109, 90, 30, 0.75, 0.48],
    ['nextjs', 'Next.js SSR', 350, 'event-loop', false, 1, 0, 384, 2, 6, 'v8', 1500, 35, 120, 8, 0.65, 0.5],
  ] as const).map(([id, label, rpsPerCore, model, allCores, workers, threads, memPerInflightKB, cpuCost, startupSec, gc, allocKB, nativeMB, liveMB, warmSec, coldFactor, cv]) => [
    id,
    { id, label, rpsPerCore, model, allCores, workers, threads, memPerInflightKB, cpuCost, startupSec, gc, allocKB, nativeMB, liveMB, warmSec, coldFactor, cv },
  ]),
);

export type Field = {
  label: string;
  type: 'number' | 'select' | 'toggle';
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  options?: { value: string; label: string }[];
  help?: string;
  show?: (d: NodeData) => boolean;
};

const threaded = (d: NodeData) => RUNTIMES[d.runtime as string]?.model === 'threads'; // (a sync worker runs one request at a time)
const perProcess = (d: NodeData) => !RUNTIMES[d.runtime as string]?.allCores;
const gcIs = (...gc: Runtime['gc'][]) => (d: NodeData) => gc.includes(RUNTIMES[d.runtime as string]?.gc);

export const FIELDS: Record<string, Field> = {
  rps: { label: 'Requests / sec', type: 'number', min: 0, step: 50, unit: 'rps' },
  runtime: {
    label: 'Runtime',
    type: 'select',
    options: Object.values(RUNTIMES).map((r) => ({ value: r.id, label: r.label })),
  },
  vCPU: { label: 'vCPU', type: 'number', min: 0.25, max: 192, step: 0.25, help: 'per instance / replica' },
  ramGB: { label: 'RAM', type: 'number', min: 0.125, max: 1024, step: 0.125, unit: 'GB', help: 'per instance / replica' },
  replicas: { label: 'Replicas (pods)', type: 'number', min: 1, max: 500, step: 1 },
  instances: { label: 'Instances', type: 'number', min: 1, max: 200, step: 1 },
  workers: {
    label: 'Worker processes',
    type: 'number',
    min: 1,
    max: 256,
    step: 1,
    help: 'cluster mode / gunicorn -w / pm.max_children / puma workers. One process uses at most one core.',
    show: perProcess,
  },
  threads: { label: 'Threads per worker', type: 'number', min: 1, max: 4000, step: 1, help: 'request slots: a slot is held while waiting on the DB too', show: threaded },
  cpuMs: { label: 'Handler CPU work', type: 'number', min: 0, step: 0.1, unit: 'ms (Go-equivalent)', help: 'business logic per request; the runtime multiplies it. Each outgoing call adds ~0.05 ms of driver/serialization work. Paste code below to estimate.' },
  waitMs: { label: 'Fixed wait', type: 'number', min: 0, step: 1, unit: 'ms', help: 'sleeps, slow disk, anything that waits without CPU' },
  blockMs: { label: 'Blocks the event loop', type: 'number', min: 0, max: 600000, step: 1, unit: 'ms', help: 'time.sleep, readFileSync or execSync inside an async handler: the loop runs nothing else meanwhile, though the CPU sits idle (a sync HTTP or DB client in Python async code: set Handlers instead)', show: (d) => RUNTIMES[d.runtime as string]?.model === 'event-loop' },
  dbPool: { label: 'DB pool size', type: 'number', min: 0, max: 1000, step: 1, help: "connections per worker process. 0 = no cap (Go's database/sql default): one per query in flight until max_connections refuses more (HikariCP can't be uncapped: 0 means its default of 10). A process serving one request at a time (php-fpm, gunicorn sync) uses one" },
  reuseConns: { label: 'Reuse DB connections', type: 'toggle', show: (d) => ['django', 'laravel', 'go'].includes(String(d.runtime)), help: "Off is the framework default: Django (CONN_MAX_AGE = 0) and php-fpm connect on every request, Go's database/sql keeps only 2 idle connections per pool. On: CONN_MAX_AGE = 60, persistent PDO, SetMaxIdleConns = pool size" },
  parallel: { label: 'Call dependencies in parallel', type: 'toggle', help: 'Promise.all / errgroup: latency = slowest call instead of the sum' },
  retries: { label: 'Retries on failure', type: 'number', min: 0, max: 5, step: 1, help: 'each retry multiplies load on a struggling dependency' },
  timeoutMs: { label: 'Request timeout', type: 'number', min: 100, step: 100, unit: 'ms' },
  autoscale: { label: 'Autoscale (HPA)', type: 'toggle' },
  minReplicas: { label: 'HPA min', type: 'number', min: 1, max: 500, step: 1, show: (d) => !!d.autoscale },
  maxReplicas: { label: 'HPA max', type: 'number', min: 1, max: 500, step: 1, show: (d) => !!d.autoscale },
  targetCpu: { label: 'HPA target CPU', type: 'number', min: 10, max: 100, step: 5, unit: '%', show: (d) => !!d.autoscale },
  rpsPerCore: { label: 'Throughput per core', type: 'number', min: 1, step: 500, unit: 'rps' },
  limit: { label: 'Managed limit', type: 'number', min: 0, step: 500, unit: 'rps', help: 'quota of the managed service (0 = practically unlimited)' },
  latencyMs: { label: 'Base latency', type: 'number', min: 0, step: 0.1, unit: 'ms' },
  algorithm: {
    label: 'Routing',
    type: 'select',
    options: [
      { value: 'round-robin', label: 'Round robin (by weight)' },
      { value: 'least-conn', label: 'Least connections' },
      { value: 'path', label: 'By host / path' },
    ],
    help: 'round robin / least conn: the wires are copies of one backend, and a dead one is skipped. By host / path: each wire is its own route (/orders, /pay); a route with nothing ready answers 503.',
  },
  cacheHit: { label: 'Cache hit ratio', type: 'number', min: 0, max: 1, step: 0.05, help: 'answered here without going further. A CDN caches static files (~0.9) but passes API and HTML responses through unless they send Cache-Control' },
  rateLimit: { label: 'Rate limit', type: 'number', min: 0, step: 100, unit: 'rps', help: '0 = off. Extra requests get 429.' },
  hitRate: { label: 'Hit rate', type: 'number', min: 0, max: 1, step: 0.05 },
  opsPerCore: { label: 'Ops per core', type: 'number', min: 1, step: 1000, unit: 'ops/s' },
  queryMs: { label: 'CPU per query', type: 'number', min: 0.01, step: 0.05, unit: 'ms', help: 'simple indexed query; joins/aggregates cost 10-100x. Elasticsearch: one search over the whole index, split across its shards' },
  maxConnections: { label: 'max_connections', type: 'number', min: 1, step: 10 },
  readReplicas: { label: 'Read replicas', type: 'number', min: 0, max: 15, step: 1, show: (d) => d.kind !== 'cassandra', help: 'Elasticsearch: copies of each shard; each serves searches and indexes every document again' },
  shards: { label: 'Shards / nodes', type: 'number', min: 1, max: 256, step: 1, help: 'Cassandra: nodes in the ring (every write goes to 3 of them). Elasticsearch: primary shards, and every search asks all of them' },
  readRatio: { label: 'Read ratio', type: 'number', min: 0, max: 1, step: 0.05, help: 'share of queries that read. With a primary, writes cost ~3x and always hit it; Cassandra has none, and a write is a cheap log append on each replica. Elasticsearch: share that are searches' },
  workingSetGB: { label: 'Hot data size', type: 'number', min: 0, step: 1, unit: 'GB', help: 'if it does not fit in RAM, queries go to disk' },
  perInstance: { label: 'Throughput per broker', type: 'number', min: 1, step: 1000, unit: 'msg/s' },
  fanout: { label: 'Fan-out (pub/sub)', type: 'toggle', help: 'on: every consumer gets every message. off: consumers share the work' },
  handlers: {
    label: 'Handlers',
    type: 'select',
    options: [
      { value: 'async', label: 'async, non-blocking I/O' },
      { value: 'threadpool', label: 'plain def / sync (thread pool, 40)' },
      { value: 'blocking', label: 'async with sync I/O (blocks the loop)' },
    ],
    help: "how request code waits on I/O. A plain def route runs in Starlette's thread pool (40 threads per process); a sync client (requests, psycopg2) inside async code stops the loop for the whole round trip, so a process serves one request at a time",
    show: (d) => RUNTIMES[d.runtime as string]?.gc === 'cpython' && RUNTIMES[d.runtime as string]?.model === 'event-loop',
  },
  partitions: { label: 'Partitions', type: 'number', min: 1, max: 10000, step: 1, help: "a consumer group reads each partition with one consumer, in order: it works on at most this many messages at once however many consumers it runs (extra ones sit idle). The broker's own default is 1" },
  concurrency: { label: 'Jobs at once', type: 'number', min: 0, max: 10000, step: 1, help: "messages one pod works on together (BullMQ concurrency, Celery -c, Sidekiq threads, a Go worker pool). Throughput = this ÷ time per job (Little's law). 0 = no limit", show: (d) => d.kind === 'worker' },
  maxReceives: { label: 'Deliveries before DLQ', type: 'number', min: 1, max: 1000, step: 1, help: 'a message is deleted only when its consumer succeeds; a failed one comes back after the visibility timeout, this many times, then goes to the dead-letter queue (SQS maxReceiveCount, RabbitMQ delivery-limit). Kafka: the failed record is retried while its partition waits, then skipped or sent to a dead-letter topic (Spring DefaultErrorHandler: 10 tries)' },
  pullLimit: { label: 'Consumer rate limit', type: 'number', min: 0, step: 5, unit: 'msg/s', help: '0 = off. Consumers take at most this many per second in all (BullMQ limiter, Celery rate_limit, Lambda max concurrency), to keep a rate-limited API behind them happy: the rest waits in the backlog' },
  jetstream: { label: 'JetStream (stored)', type: 'toggle', help: 'off = core NATS: at most once, so a subscriber that is offline or too slow misses those messages for good. on = a stored stream that consumers replay from' },
  errorRate: { label: 'Error rate', type: 'number', min: 0, max: 1, step: 0.01 },
  // runtime internals
  cryptoMs: { label: 'Hashing / crypto / zlib', type: 'number', min: 0, step: 5, unit: 'ms CPU', help: 'bcrypt cost 10 ≈ 65 ms, cost 12 ≈ 260 ms. Node and Bun run it on a small thread pool; Python async blocks the event loop; the rest use the request thread.' },
  uvThreads: { label: 'UV_THREADPOOL_SIZE', type: 'number', min: 1, max: 1024, step: 1, help: 'libuv pool for bcrypt, crypto.pbkdf2, zlib, fs, dns.lookup. Default 4, per process.', show: (d) => gcIs('v8', 'jsc')(d) && Number(d.cryptoMs) > 0 },
  allocKB: { label: 'Allocations per request', type: 'number', min: 0, step: 10, unit: 'KiB', help: '0 = typical for this runtime. ORMs and big JSON allocate more; this drives GC.', show: gcIs('go', 'jvm', 'v8', 'jsc', 'dotnet', 'cpython', 'ruby') },
  cacheMB: { label: 'In-memory data', type: 'number', min: 0, step: 50, unit: 'MiB', help: 'local caches, sessions, loaded models: live heap that never goes away (per process)' },
  gogc: { label: 'GOGC', type: 'number', min: 10, max: 2000, step: 10, help: 'heap grows to live × (1 + GOGC/100) before the next GC. Higher = less GC CPU, more memory.', show: gcIs('go') },
  goMemLimit: { label: 'GOMEMLIMIT (85% of limit)', type: 'toggle', help: 'soft memory limit: GC runs harder near it instead of getting OOMKilled', show: gcIs('go') },
  heapPct: { label: 'Max heap', type: 'number', min: 0, max: 100, step: 5, unit: '% of RAM', help: '0 = default. JVM -XX:MaxRAMPercentage (25%), .NET GCHeapHardLimitPercent (75%).', show: gcIs('jvm', 'dotnet') },
  jvmGc: {
    label: 'Garbage collector',
    type: 'select',
    options: [
      { value: 'auto', label: 'JVM default (Serial if <2 CPU or <1792 MiB, else G1)' },
      { value: 'g1', label: 'G1' },
      { value: 'zgc', label: 'Generational ZGC' },
      { value: 'parallel', label: 'Parallel' },
    ],
    show: gcIs('jvm'),
  },
  oldSpaceMB: { label: '--max-old-space-size', type: 'number', min: 0, max: 65536, step: 64, unit: 'MiB', help: '0 = auto: half the container memory, for every worker process', show: gcIs('v8') },
  cpuAware: { label: 'Runtime sees the CPU limit', type: 'toggle', help: 'off: thread count follows the host cores (Go < 1.25 without automaxprocs, old JVMs, hard-coded pools) → CFS throttling', show: (d) => RUNTIMES[d.runtime as string]?.allCores },
  syncOverAsync: { label: 'Blocks on async code (.Result / .Wait())', type: 'toggle', help: 'each blocked request holds a thread-pool thread; the pool starts at one thread per core and grows a few threads per second', show: (d) => d.runtime === 'dotnet' },
  pinned: { label: 'synchronized around blocking I/O (JDK 21–23)', type: 'toggle', help: 'pins the virtual thread to its carrier: only one carrier per core. JDK 24+ (JEP 491) fixed this.', show: (d) => d.runtime === 'spring-vt' },
  scope: {
    label: 'This box is',
    type: 'select',
    options: [
      { value: 'az', label: 'An availability zone' },
      { value: 'region', label: 'A region' },
    ],
    help: 'calls between parts in different AZs pay ~1 ms more per round trip; between regions, the region RTT',
  },
  rttMs: { label: 'RTT to other regions', type: 'number', min: 1, max: 400, step: 5, unit: 'ms', help: 'Singapore↔Tokyo ~70, Virginia↔Oregon ~65, Frankfurt↔Virginia ~90', show: (d) => d.scope === 'region' },
};

export type Kind = {
  id: string;
  label: string;
  emoji: string;
  role: Role;
  category: string;
  blurb: string;
  fields: string[];
  defaults: Record<string, Value>;
};

const svcFields = ['runtime', 'handlers', 'concurrency', 'replicas', 'vCPU', 'ramGB', 'workers', 'threads', 'cpuMs', 'waitMs', 'blockMs', 'dbPool', 'reuseConns', 'parallel', 'retries', 'timeoutMs', 'autoscale', 'minReplicas', 'maxReplicas', 'targetCpu', 'cryptoMs', 'uvThreads', 'allocKB', 'cacheMB', 'gogc', 'goMemLimit', 'heapPct', 'jvmGc', 'oldSpaceMB', 'cpuAware', 'syncOverAsync', 'pinned'];
const svcDefaults = (runtime: string, extra: Record<string, Value> = {}) => ({
  runtime,
  replicas: 2,
  vCPU: 1,
  ramGB: 1,
  workers: RUNTIMES[runtime].workers,
  threads: RUNTIMES[runtime].threads || 1,
  cpuMs: 0.5,
  waitMs: 0,
  blockMs: 0,
  handlers: 'async',
  dbPool: runtime === 'go' ? 0 : runtime === 'dotnet' ? 100 : 10, // database/sql: unlimited, Npgsql: 100, Hikari/pg/sqlx: 10
  reuseConns: false,
  parallel: false,
  retries: 0,
  timeoutMs: 10000,
  autoscale: false,
  minReplicas: 2,
  maxReplicas: 10,
  targetCpu: 70,
  cryptoMs: 0,
  uvThreads: 4,
  allocKB: 0,
  cacheMB: 0,
  gogc: 100,
  goMemLimit: false,
  heapPct: 0,
  jvmGc: 'auto',
  oldSpaceMB: 0,
  cpuAware: true,
  syncOverAsync: false,
  pinned: false,
  ...extra,
});
const routerFields = ['instances', 'vCPU', 'rpsPerCore', 'latencyMs', 'algorithm', 'cacheHit', 'rateLimit'];
const managedFields = ['limit', 'latencyMs', 'algorithm', 'cacheHit', 'rateLimit'];
const router = (rpsPerCore: number, latencyMs: number, extra: Record<string, Value> = {}) => ({
  instances: 2, vCPU: 2, rpsPerCore, latencyMs, algorithm: 'round-robin', cacheHit: 0, rateLimit: 0, ...extra,
});
const managed = (limit: number, latencyMs: number, extra: Record<string, Value> = {}) => ({
  managed: true, limit, latencyMs, algorithm: 'round-robin', cacheHit: 0, rateLimit: 0, ...extra,
});
const dbFields = ['vCPU', 'ramGB', 'queryMs', 'latencyMs', 'maxConnections', 'readReplicas', 'shards', 'readRatio', 'workingSetGB'];
const db = (queryMs: number, latencyMs: number, maxConnections: number, extra: Record<string, Value> = {}) => ({
  vCPU: 2, ramGB: 8, queryMs, latencyMs, maxConnections, readReplicas: 0, shards: 1, readRatio: 0.8, workingSetGB: 4, ...extra,
});
const queueFields = ['instances', 'perInstance', 'latencyMs', 'fanout', 'pullLimit'];
const extFields = ['latencyMs', 'rateLimit', 'errorRate'];
const hostFields = ['vCPU', 'ramGB'];

export const KINDS: Kind[] = [
  // clients
  { id: 'users', label: 'Web users', emoji: '🧑‍💻', role: 'source', category: 'Clients', blurb: 'Browsers running your frontend. Each call edge sends this traffic.', fields: ['rps'], defaults: { rps: 500 } },
  { id: 'mobile', label: 'Mobile app', emoji: '📱', role: 'source', category: 'Clients', blurb: 'iOS / Android clients hitting your API.', fields: ['rps'], defaults: { rps: 300 } },
  { id: 'partner', label: 'Partners & bots', emoji: '🤖', role: 'source', category: 'Clients', blurb: 'Webhooks, partner integrations, crawlers, cron jobs.', fields: ['rps'], defaults: { rps: 50 } },

  // edge and routing
  { id: 'cdn', label: 'CDN', emoji: '🌐', role: 'router', category: 'Edge & routing', blurb: 'Caches static files at the edge. JSON and HTML pass through to the origin unless they send Cache-Control.', fields: managedFields, defaults: managed(0, 15) },
  { id: 'waf', label: 'WAF', emoji: '🛡️', role: 'router', category: 'Edge & routing', blurb: 'Filters bad traffic before it reaches you.', fields: managedFields, defaults: managed(0, 1) },
  { id: 'alb', label: 'Load balancer (managed)', emoji: '⚖️', role: 'router', category: 'Edge & routing', blurb: 'Cloud L7 load balancer, scales by itself.', fields: managedFields, defaults: managed(0, 2) },
  { id: 'apigw-managed', label: 'API Gateway (managed)', emoji: '🚪', role: 'router', category: 'Edge & routing', blurb: 'Managed API gateway. Has an account-level rps quota.', fields: managedFields, defaults: managed(10000, 10, { algorithm: 'path' }) },
  { id: 'kong', label: 'API Gateway (Kong)', emoji: '🦍', role: 'router', category: 'Edge & routing', blurb: 'Self-hosted gateway: auth, rate limits, routing.', fields: routerFields, defaults: router(7000, 1.5, { algorithm: 'path' }) },
  { id: 'nginx', label: 'Nginx reverse proxy', emoji: '🔁', role: 'router', category: 'Edge & routing', blurb: 'Reverse proxy / load balancer / TLS termination.', fields: routerFields, defaults: router(25000, 0.4) },
  { id: 'haproxy', label: 'HAProxy', emoji: '🏎️', role: 'router', category: 'Edge & routing', blurb: 'Fast L4/L7 load balancer.', fields: routerFields, defaults: router(35000, 0.3) },
  { id: 'envoy', label: 'Envoy', emoji: '🛰️', role: 'router', category: 'Edge & routing', blurb: 'Proxy used by service meshes and gateways.', fields: routerFields, defaults: router(18000, 0.7) },
  { id: 'traefik', label: 'Traefik', emoji: '🚦', role: 'router', category: 'Edge & routing', blurb: 'Proxy that configures itself from Docker / K8s labels.', fields: routerFields, defaults: router(12000, 0.8, { algorithm: 'path' }) },
  { id: 'ingress', label: 'K8s Ingress', emoji: '🧭', role: 'router', category: 'Edge & routing', blurb: 'Ingress controller pods routing into Services by host and path.', fields: routerFields, defaults: router(18000, 0.7, { algorithm: 'path' }) },

  // services
  { id: 'nestjs', label: 'NestJS API', emoji: '😺', role: 'service', category: 'Services', blurb: 'Node.js: one event loop per process. More vCPU needs more workers.', fields: svcFields, defaults: svcDefaults('nestjs') },
  { id: 'express', label: 'Express API', emoji: '🟢', role: 'service', category: 'Services', blurb: 'Plain Node.js HTTP server.', fields: svcFields, defaults: svcDefaults('node-express') },
  { id: 'go', label: 'Go API', emoji: '🐹', role: 'service', category: 'Services', blurb: 'Goroutines use every core.', fields: svcFields, defaults: svcDefaults('go') },
  { id: 'rust', label: 'Rust API', emoji: '🦀', role: 'service', category: 'Services', blurb: 'Tokio async, every core.', fields: svcFields, defaults: svcDefaults('rust') },
  { id: 'bun', label: 'Bun + Elysia', emoji: '🥟', role: 'service', category: 'Services', blurb: 'Fast JS runtime, still one event loop per process.', fields: svcFields, defaults: svcDefaults('bun-elysia') },
  { id: 'spring', label: 'Spring Boot', emoji: '☕', role: 'service', category: 'Services', blurb: 'Thread per request: 200 Tomcat threads cap concurrency.', fields: svcFields, defaults: svcDefaults('spring', { ramGB: 2 }) },
  { id: 'dotnet', label: '.NET API', emoji: '🟣', role: 'service', category: 'Services', blurb: 'ASP.NET Core with async I/O.', fields: svcFields, defaults: svcDefaults('dotnet') },
  { id: 'fastapi', label: 'FastAPI', emoji: '🐍', role: 'service', category: 'Services', blurb: 'Python async. GIL: one core per worker.', fields: svcFields, defaults: svcDefaults('fastapi') },
  { id: 'django', label: 'Django', emoji: '🎸', role: 'service', category: 'Services', blurb: 'Sync workers: one request per worker at a time.', fields: svcFields, defaults: svcDefaults('django') },
  { id: 'laravel', label: 'Laravel', emoji: '🎈', role: 'service', category: 'Services', blurb: 'php-fpm children, one request each.', fields: svcFields, defaults: svcDefaults('laravel') },
  { id: 'rails', label: 'Rails', emoji: '💎', role: 'service', category: 'Services', blurb: 'Puma workers x threads, GVL limits CPU per worker.', fields: svcFields, defaults: svcDefaults('rails') },
  { id: 'nextjs', label: 'Next.js (SSR)', emoji: '🖼️', role: 'service', category: 'Services', blurb: 'Server-side rendering is CPU heavy.', fields: svcFields, defaults: svcDefaults('nextjs', { cpuMs: 2 }) },
  { id: 'monolith', label: 'Monolith', emoji: '🏰', role: 'service', category: 'Services', blurb: 'One app does everything: simple to run, scales as one piece.', fields: svcFields, defaults: svcDefaults('nestjs', { replicas: 2, vCPU: 2, ramGB: 2, cpuMs: 3 }) },
  { id: 'worker', label: 'Worker / consumer', emoji: '👷', role: 'service', category: 'Services', blurb: 'Pulls jobs from a queue. Its speed decides the backlog.', fields: svcFields, defaults: svcDefaults('go', { replicas: 1, cpuMs: 5, concurrency: 10 }) },

  // data
  { id: 'postgres', label: 'PostgreSQL', emoji: '🐘', role: 'database', category: 'Data', blurb: 'Process per connection: keep max_connections modest, use a pooler.', fields: dbFields, defaults: db(0.15, 0.8, 100) },
  { id: 'mysql', label: 'MySQL', emoji: '🐬', role: 'database', category: 'Data', blurb: 'Thread per connection, default max_connections 151.', fields: dbFields, defaults: db(0.15, 0.8, 151) },
  { id: 'mongodb', label: 'MongoDB', emoji: '🍃', role: 'database', category: 'Data', blurb: 'Document store; shards scale writes.', fields: dbFields, defaults: db(0.18, 0.9, 1000) },
  { id: 'cassandra', label: 'Cassandra', emoji: '🪐', role: 'database', category: 'Data', blurb: 'Write-friendly, scales by adding nodes.', fields: dbFields, defaults: db(0.25, 1.5, 2000, { shards: 3, readRatio: 0.5 }) },
  { id: 'dynamodb', label: 'DynamoDB', emoji: '⚡', role: 'database', category: 'Data', blurb: 'Managed key-value; you pay per request.', fields: ['limit', 'latencyMs'], defaults: { managed: true, limit: 40000, latencyMs: 5 } },
  { id: 'elasticsearch', label: 'Elasticsearch', emoji: '🔎', role: 'database', category: 'Data', blurb: 'Search queries are far heavier than key lookups.', fields: dbFields, defaults: db(2, 3, 5000, { shards: 3, readRatio: 0.95, vCPU: 4, ramGB: 16 }) },
  { id: 'redis', label: 'Redis', emoji: '🍒', role: 'cache', category: 'Data', blurb: 'Runs commands on one core: add shards, not vCPU.', fields: ['instances', 'opsPerCore', 'hitRate', 'latencyMs'], defaults: { instances: 1, vCPU: 1, opsPerCore: 60000, hitRate: 0.8, latencyMs: 0.35 } },
  { id: 'memcached', label: 'Memcached', emoji: '🧊', role: 'cache', category: 'Data', blurb: 'Multithreaded cache: vCPU helps.', fields: ['instances', 'vCPU', 'opsPerCore', 'hitRate', 'latencyMs'], defaults: { instances: 1, vCPU: 2, opsPerCore: 90000, hitRate: 0.8, latencyMs: 0.3, multiCore: true } },
  { id: 's3', label: 'Object storage', emoji: '🪣', role: 'external', category: 'Data', blurb: 'S3-style blobs: huge throughput, tens of ms per request.', fields: extFields, defaults: { latencyMs: 30, rateLimit: 5500, errorRate: 0 } },

  // messaging
  { id: 'kafka', label: 'Kafka topic', emoji: '📜', role: 'queue', category: 'Messaging', blurb: 'Durable log. Each consumer group reads everything.', fields: [...queueFields, 'partitions', 'maxReceives'], defaults: { instances: 3, perInstance: 80000, latencyMs: 5, fanout: true, pullLimit: 0, partitions: 12, maxReceives: 10 } },
  { id: 'rabbitmq', label: 'RabbitMQ queue', emoji: '🐰', role: 'queue', category: 'Messaging', blurb: 'Work queue: consumers share messages.', fields: [...queueFields, 'maxReceives'], defaults: { instances: 1, perInstance: 12000, latencyMs: 4, fanout: false, maxReceives: 20, pullLimit: 0 } },
  { id: 'sqs', label: 'SQS queue', emoji: '📮', role: 'queue', category: 'Messaging', blurb: 'Managed queue, scales by itself.', fields: [...queueFields, 'maxReceives'], defaults: { instances: 1, perInstance: 1e7, latencyMs: 15, fanout: false, maxReceives: 5, pullLimit: 0 } },
  { id: 'nats', label: 'NATS', emoji: '📡', role: 'queue', category: 'Messaging', blurb: 'Lightweight pub/sub. Core NATS keeps nothing: turn on JetStream to store.', fields: [...queueFields, 'jetstream'], defaults: { instances: 3, perInstance: 200000, latencyMs: 1, fanout: true, jetstream: false, pullLimit: 0 } },

  // external
  { id: 'payment', label: 'Payment API', emoji: '💳', role: 'external', category: 'Third party', blurb: 'Card payments: slow and rate limited.', fields: extFields, defaults: { latencyMs: 400, rateLimit: 100, errorRate: 0.005 } },
  { id: 'messaging-api', label: 'Chat / SMS API', emoji: '💬', role: 'external', category: 'Third party', blurb: 'Push messages to users.', fields: extFields, defaults: { latencyMs: 150, rateLimit: 1000, errorRate: 0.001 } },
  { id: 'llm', label: 'LLM API', emoji: '🧠', role: 'external', category: 'Third party', blurb: 'Seconds per call and tight rate limits.', fields: extFields, defaults: { latencyMs: 2500, rateLimit: 50, errorRate: 0.01 } },

  // infrastructure (containers you drop things into)
  { id: 'docker', label: 'Docker host', emoji: '🐳', role: 'group', category: 'Infrastructure', blurb: 'One machine running containers. They share its CPU and RAM.', fields: hostFields, defaults: { vCPU: 4, ramGB: 8, w: 460, h: 300 } },
  { id: 'k8s-cluster', label: 'K8s cluster', emoji: '☸️', role: 'group', category: 'Infrastructure', blurb: 'Drop nodes and namespaces in here.', fields: [], defaults: { w: 820, h: 480 } },
  { id: 'k8s-node', label: 'K8s node', emoji: '🖥️', role: 'group', category: 'Infrastructure', blurb: 'A worker VM. Pods on it share its CPU and RAM.', fields: hostFields, defaults: { vCPU: 8, ramGB: 32, w: 380, h: 280 } },
  { id: 'namespace', label: 'Namespace', emoji: '📦', role: 'group', category: 'Infrastructure', blurb: 'Logical grouping inside a cluster.', fields: [], defaults: { w: 380, h: 260 } },
  { id: 'vpc', label: 'VPC / network', emoji: '🏝️', role: 'group', category: 'Infrastructure', blurb: 'Private network boundary.', fields: [], defaults: { w: 900, h: 520 } },
  { id: 'zone', label: 'Region / AZ', emoji: '🗺️', role: 'group', category: 'Infrastructure', blurb: 'Kill it to rehearse a zone outage.', fields: ['scope', 'rttMs'], defaults: { scope: 'az', rttMs: 70, w: 600, h: 400 } },
];

export const KIND: Record<string, Kind> = table(KINDS.map((k) => [k.id, k] as const));

export const CATEGORY_COLOR: Record<string, string> = {
  Clients: '#ffd6e7',
  'Edge & routing': '#d6ecff',
  Services: '#dff7d4',
  Data: '#fff1c7',
  Messaging: '#ead9ff',
  'Third party': '#ffe0cc',
  Infrastructure: '#e8eef5',
};

/** Full data for a new node of `kind`, with optional overrides. */
export function newNodeData(kind: string, name?: string, overrides: Record<string, Value> = {}): NodeData {
  const k = KIND[kind];
  if (!k) throw new Error(`unknown kind ${kind}`);
  return { kind, name: name ?? k.label, down: false, ...k.defaults, ...overrides };
}

/** How long a proxy waits for an upstream before it answers 502/504 itself: to connect (a dead machine never
 *  answers the SYN), then for the response. The products' own defaults. */
export const PROXY_MS: Record<string, [connect: number, read: number]> = {
  ingress: [5000, 60000], // ingress-nginx proxy-connect-timeout, proxy-read-timeout
  nginx: [60000, 60000], // proxy_connect_timeout, proxy_read_timeout
  envoy: [5000, 15000], // cluster connect_timeout, route timeout
  haproxy: [5000, 30000], // the usual timeout connect / timeout server
  traefik: [30000, Infinity], // dialTimeout; no response timeout by default
  kong: [60000, 60000],
  'apigw-managed': [29000, 29000], // integration timeout
  alb: [10000, 60000], // target connection timeout, idle timeout
  cdn: [30000, 30000], // 3 connection attempts of 10 s, origin response timeout
  waf: [10000, 60000],
};

/** Proxies that try the next upstream after a connect error or timeout by default (proxy_next_upstream). */
export const NEXT_UPSTREAM = new Set(['nginx', 'ingress']);

export function fmt(n: number, digits = 0): string {
  if (!Number.isFinite(n)) return '∞';
  const a = Math.abs(n);
  if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
  if (a >= 1e4) return (n / 1e3).toFixed(a >= 1e5 ? 0 : 1) + 'k';
  return n.toLocaleString('en-US', { maximumFractionDigits: digits });
}

export function fmtMs(ms: number): string {
  if (!Number.isFinite(ms)) return '∞';
  if (ms >= 1000) return (ms / 1000).toFixed(ms >= 10000 ? 0 : 1) + ' s';
  return ms.toFixed(ms < 10 ? 1 : 0) + ' ms';
}
