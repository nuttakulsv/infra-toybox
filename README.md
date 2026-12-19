# infra-toybox

[ภาษาไทย](README.th.md)

Try it: https://infra-toybox.nuttakul-sv.workers.dev (the static web edition)
or https://infra-toybox-fullstack.nuttakul-sv.workers.dev (the fullstack edition, with Postgres behind it)

A drag-and-drop playground for system architecture. Put gateways, load balancers, reverse proxies, services, databases, caches, queues, Docker hosts and Kubernetes nodes on a canvas, wire them up, and watch requests flow through.

It answers the questions people usually guess at in design reviews:

- My API is NestJS. If I rewrite it in Go, how much more traffic does the same box take?
- I gave the pod 4 vCPU. Why didn't anything get faster?
- We scaled to 50 pods and the database started refusing connections. Why?
- Postgres or MongoDB? One more read replica, or more RAM?
- Rolling update, blue-green or canary, and what happens if the new version is broken?
- Our average latency is 20 ms. Why is p99 400 ms?
- The JVM pod has 1 GiB. Why does it die with `OutOfMemoryError` at 300 MiB of data?

![infra-toybox: NestJS on fire next to a calm Go service, with the code analyzer catching an N+1 query](docs/screenshot.png)

## What you can do

- Build from ~45 parts: clients, CDN, WAF, managed and self-hosted gateways (Kong, AWS-style), Nginx, HAProxy, Envoy, Traefik, Ingress, services in 15 runtimes (Go, Rust, NestJS, Express, Bun/Elysia, Spring Boot with Tomcat or virtual threads, .NET, FastAPI, Django, Laravel on php-fpm or Octane, Rails, Next.js SSR), Postgres, MySQL, MongoDB, Cassandra, DynamoDB, Elasticsearch, Redis, Memcached, Kafka, RabbitMQ, SQS, NATS, object storage and third-party APIs.
- Place things inside a Docker host, K8s node, namespace, VPC or zone. Containers on the same host share its CPU and RAM, and the host shows when it is oversubscribed.
- Watch requests move along the wires. Every part shows load, latency and a mood (😊 → 🥵 → 🔥 → 💀), and tells you what limits it: CPU, request threads, DB pool, `max_connections`, memory, quota or rate limit.
- Look inside each runtime. Every service shows its garbage collector and how it is sized, live heap against the heap limit, GC CPU, the pauses it causes, how many threads can run against the CPU limit, CFS throttling and JIT warm-up. The knobs are the real ones: `GOGC`, `GOMEMLIMIT`, `-XX:MaxRAMPercentage`, the JVM collector (G1, ZGC, Parallel, or whatever the JVM picks by itself), `--max-old-space-size`, `UV_THREADPOOL_SIZE`, `.Result`/`.Wait()` in .NET, `synchronized` around I/O with virtual threads.
![Runtime traps template: the libuv pool caps a bcrypt login at 31 rps on 8 vCPU, and the p99 request spends most of its time in a SerialGC pause](docs/runtime-traps.png)

- See the tail, not just the average. A few thousand simulated requests go through the design one by one, each drawing its own service time, queue wait, GC pause, throttling stall, retries and timeouts, so you get p50/p90/p99/p99.9, a latency histogram, and a waterfall of a typical, a p99 and the slowest request showing where its time went.
- Put parts in availability zones or regions. Calls across AZs pay about a millisecond more per round trip, calls across regions pay the region RTT.
- Ask "how much can it take?" It pushes traffic up until errors rise more than 1% or latency passes 1 s (or doubles, for systems that are slow even when idle, like LLM calls), then tells you the saturation point, a planning number (every part under 70%), how many requests are in flight, and what breaks first. Under that it tries a few upgrades on whatever is maxed out (more pods, more vCPU, a read replica, a bigger pool) and shows which ones actually raise the number and what breaks next. One click applies it.
- Paste a handler in any common backend language. It counts queries, cache calls, HTTP calls and publishes, flags N+1 loops, bcrypt (and its cost factor), blocking on Tasks in C#, `synchronized` around I/O in Java, sync I/O, ReDoS-prone regexes and sleeps, then applies the estimate to the service.
- Break things on purpose: kill a pod, a node or a whole zone; play a traffic spike, a day/night wave or a flash sale; turn on retries and watch a retry storm; switch on HPA and watch pods start (Spring takes longer than Go).
- Deploy a new version with recreate, rolling, blue-green or canary, optionally buggy, and see downtime, capacity dips and automatic canary rollback.
- Share a design as a link, or export/import JSON. Your work autosaves in the browser. Without a database the link carries the whole design in its `#` part (compressed, never sent to a server); with one, you get a short link to a stored snapshot.

Twelve templates are included: monolith on Docker, scaled monolith, microservices on Kubernetes, NestJS vs Go side by side, event-driven with Kafka, a docker-compose full stack, an LLM app, a zone outage, a retry storm, an N+1 query, four runtime traps side by side, and tail latency at scale (an API that asks 30 database shards at once).

## Run it

The simulator runs entirely in the browser, so the app comes in two editions built from the same code:

| | web (default) | fullstack |
|---|---|---|
| What it is | A static site: HTML, JS and CSS in `out/` | The Next.js server plus Postgres |
| Needs | Any static host (nginx, S3, Pages, Workers assets) | Node or a Worker, and a database |
| Share links | The design rides in the link's `#` part | Short links to snapshots stored in Postgres (falls back to `#` links if the database is down) |
| Build | `npm run build` | `npm run build:fullstack` |

```bash
npm install
npm run dev          # http://localhost:3000, the web edition
```

That's all you need. To try the fullstack edition, point `DATABASE_URL` at an empty Postgres database (see `.env.example`), migrate, and start it:

```bash
cp .env.example .env.local   # then fill in DATABASE_URL
node --env-file=.env.local scripts/migrate.mjs
npm run dev:fullstack
```

`next.config.ts` holds the switch: the web edition is a static export (`output: 'export'`) and leaves out the API routes, the fullstack edition (`EDITION=fullstack`) keeps them.

## Deploying it (the DevOps part)

The repo is also a small, complete example of shipping a Next.js app. Everything here is meant to be read.

| Piece | File | Notes |
|---|---|---|
| Container images | `Dockerfile`, `deploy/nginx.conf` | Two targets. `web` (the default, last stage) is the static export on unprivileged nginx. `fullstack` is the Next.js standalone server. Both run as non-root users and have a `HEALTHCHECK`. |
| Local stack | `docker-compose.yml` | `docker compose up` starts the web edition only. The `fullstack` profile adds Postgres, a one-shot `migrate` job, then the server once migrations succeed. |
| Migrations | `scripts/migrate.mjs`, `db/migrations/` | Plain SQL files applied in order, each in a transaction, guarded by an advisory lock so two pods can't migrate at once. |
| Kubernetes | `k8s/`, `k8s/fullstack/` | `k8s/` is the web edition: Deployment with probes, resources and a locked-down security context, Service, Ingress, HPA, PodDisruptionBudget. `k8s/fullstack/` adds the database Secret and a migrate Job, in its own namespace. |
| Cloudflare Workers | `deploy/cloudflare-web/`, `vite.config.ts`, `cloudflare.config.ts` | The web edition goes up as static assets, no code running. The fullstack edition is built with [vinext](https://github.com/cloudflare/vinext) (the Next.js API on Vite) and runs as a Worker, no code changes; the Docker image still uses Next's own standalone build. |
| CI/CD | `.github/workflows/ci.yml` | Typecheck, tests, both editions and the Worker build on every PR; both images built with layer cache; compose smoke tests for both; pushes to GHCR on `main` (`latest` is web, `fullstack` is the server). |
| Health | `src/app/api/health/route.ts` | `/api/health` checks the database, `/api/health?live` only checks the process. |
| Share API | `src/app/api/designs/`, `src/sim/design.ts` | Anonymous writes, so: body size capped while streaming, designs checked against an allowlist (server and browser), per-client limit keyed on an address the proxy sets (`X-Real-IP` or `CF-Connecting-IP`, IPv6 counted per /64) and shared across instances (Ingress limit on k8s, the Rate Limiting binding on Workers), a total storage cap, and a database login that can only read and insert. Plus body-size and rate limits on the Ingress. |

```bash
docker compose up --build                          # web edition on :3000
docker compose --profile fullstack up --build      # plus the fullstack edition on :3001 with its own Postgres

kubectl apply -k k8s/                              # web edition
cp k8s/fullstack/secret.example.yaml k8s/fullstack/secret.yaml   # real DATABASE_URL goes here (gitignored)
kubectl apply -k k8s/fullstack/                    # fullstack edition
```

Or skip containers and run it on Cloudflare's edge:

```bash
npx cf auth login       # once
npm run deploy:web      # static export uploaded as Workers static assets

npm run build:vinext    # fullstack Worker bundle in .cloudflare/
npm run start:vinext    # try it locally in workerd, the Workers runtime
npm run deploy:vinext
```

Every build reads the same `next.config.ts`. Standalone output is switched on only inside the Dockerfile (`NEXT_STANDALONE=1`), otherwise vinext would try to emit a Node server next to the Worker. The web edition on Workers sends old short links (`?d=<id>`) on to the fullstack edition, where they live.

On Workers the database goes through Hyperdrive. A Worker can't keep a pool between requests the way a pod can, so `src/lib/db.workers.ts` opens a client per query and Hyperdrive keeps the real pool next to Postgres. `vite.config.ts` swaps that file in for the Cloudflare build only. Setting it up:

```bash
# a login that can only read and insert designs (run as the admin, after migrations)
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 \
  -c "select set_config('app.password', '<long random password>', false)" -f db/app-role.sql

# trust only your database's CA, then point Hyperdrive at the app login
npx cf ssl mtls-certificates create --ca --name db-root --certificates="$(cat root-ca.pem)"
npx cf hyperdrive create --name infra-toybox --origin-scheme postgresql --origin-host <host> \
  --origin-database infra_toybox --origin-user infra_toybox_app --origin-password=<password> \
  --mtls-ca-certificate-id <id> --mtls-sslmode verify-full --origin-connection-limit 5
```

Put the Hyperdrive id in `cloudflare.config.ts` and deploy. Without it the Worker still runs; Share just makes `#` links instead of short ones.

The live demo's Postgres server also hosts other apps' databases. That is why the app login has a connection limit and a 5 s statement timeout, why Hyperdrive may open at most 5 connections, and why saves stop once the designs table reaches `SHARE_STORAGE_MB` (100 MB by default). Anonymous writes on a shared server should never be able to take the neighbours down.

Rate limits on Workers need one more thing. Every isolate has its own memory, so the in-memory limiter alone can be dodged by landing on fresh isolates. `src/lib/shared-limit.workers.ts` asks the Rate Limiting binding first (10 saves a minute per client, configured in `cloudflare.config.ts`), which the isolates in a Cloudflare location share. It is eventually consistent, so a fast burst can slip a few extra through, and that is what the storage cap is for.

One choice worth pointing out: the Kubernetes probes use `/api/health?live`, not the database check. The simulator works without the database, so a database hiccup shouldn't restart every pod or pull them all out of the Service. The full check is still there for compose, smoke tests and monitoring.

Connection pools are kept small on purpose (`DATABASE_POOL_MAX`, default 5). Each replica opens its own pool and they all share the database's `max_connections`, which is exactly the trap the simulator shows you.

## How the numbers work

It's a steady-state flow model, not a load test. Traffic flows forward along the wires (who calls whom); latency and success flow back (callers wait for callees). The two depend on each other, because a slow database holds threads and pool connections upstream, so the engine iterates until they settle.

For a service, capacity is the smallest of:

- CPU: cores × replicas ÷ (framework overhead + handler work × runtime cost factor). Node, Python, Ruby and PHP use one core per process, so extra vCPU does nothing until you add workers.
- Request slots, for thread-per-request runtimes: slots ÷ how long each request holds one, downstream waits included (Little's law).
- DB pool: connections ÷ time each request holds them. If all pools together want more than `max_connections`, each gets its share.
- Memory: every process's native memory plus its heap, thread stacks and shared caches. Go over the container limit and the pod is OOMKilled; go over the language's own heap limit first and the process dies with its own error.
- Thread pools that are smaller than they look: the libuv pool in Node (bcrypt, zlib, `dns.lookup`), carrier threads for pinned virtual threads, the .NET thread pool when code blocks on async.

Queueing delay uses Sakasegawa's M/M/c approximation, in front of the CPU and in front of every pool a request waits for (request threads, DB connections, the libuv pool). Databases split reads over replicas, charge writes about 3× on the primary (Cassandra has no primary: a write is a cheap log append on each replica and every node adds capacity), and slow down about 4× when the hot data doesn't fit in RAM; writes only get the primary's `max_connections`, however many replicas there are. Queues decouple: a slow consumer shows up as a growing backlog, not as errors. A work queue (SQS, RabbitMQ) deletes a message only when its consumer succeeds: SQS hides a failed one for the visibility timeout before it comes back, RabbitMQ puts it straight back on the queue, and after maxReceiveCount (or the quorum queue's delivery limit) it goes to the dead-letter queue; core NATS keeps nothing for a subscriber that is offline or too slow. HPA follows the Kubernetes formula against the pod's CPU request, with a 10% tolerance, pod startup time and a scale-down delay. Blue-green and canary pods that don't fit on a node stay Pending and the rollout waits; a canary is scaled to its traffic weight.

Routing follows what the part does: round robin and least connections treat their wires as copies of one backend and skip dead ones (least connections keeps open connections even, so a slow copy gets less); an ingress or API gateway routes by host and path, so a route with nothing ready answers 503. A cache is read cache-aside: on a miss the calling service fetches the data itself, with its own connection pool, and only those misses ever wait for a connection. Each query takes a connection and gives it back, so the wait is paid per query.

Kubernetes placement follows the scheduler: a pod lands on a node only where its CPU and memory requests fit, so extra replicas, rollout pods and HPA pods that don't fit stay Pending. Under one vCPU, a long request waits out each CFS period (260 ms of work at 0.25 vCPU takes about a second). A consumer can be held to a rate, which turns a storm of 429s from a rate-limited API into a backlog. With queues in the design, "how much can it take" also says how far the background work keeps up, which can be far below what the request path takes.

A crashed process refuses a connection at once, but a dead machine or zone answers nothing: callers wait out their own timeout while holding a thread or connection, which is how one dead dependency takes down a service that barely uses it. A worker does as many jobs at once as its concurrency allows (BullMQ, Celery, Sidekiq), so its throughput is concurrency divided by job time, and a Kafka consumer group never has more messages in hand than the topic has partitions. A Kafka record that fails is retried while its partition waits, then skipped or sent to a dead-letter topic. Connection pools count what each runtime really opens: a php-fpm child or gunicorn sync worker holds one, Go's database/sql has no cap unless you set one. Python handlers matter too: a plain def route runs in Starlette's 40-thread pool, and a sync client like requests inside async def stops the event loop for the whole round trip. Tomcat's 200 threads run at once on the host's cores, so a small CPU limit gets throttled even though the JVM sizes its own threads to the limit. Opening a connection costs too: Django and php-fpm connect on every request by default, Go's database/sql keeps only 2 idle connections per pool, and each new one is a few round trips plus a forked backend on Postgres. An Elasticsearch search goes to every shard and waits for the slowest. A proxy gives up on a dead upstream at its own connect timeout, Kubernetes stops routing to a dead node once it is NotReady, and a machine out of memory has its biggest process killed.

### Runtimes

Each runtime has an allocation rate per request, a live heap, native memory and a collector model:

- Go: the heap grows to live × (1 + GOGC/100) before the next cycle; each cycle marks the live heap (about 1.5 GiB/s per core) and stops the world for ~0.1 ms. With `GOMEMLIMIT` the GC runs harder near the limit, capped at 50% CPU, instead of letting the pod get OOMKilled. Since Go 1.25 `GOMAXPROCS` follows the CPU limit (at least 2).
- JVM: the heap is 25% of the container unless you set `MaxRAMPercentage`, and that is only a ceiling: the JVM holds what its live data and pause-time goal need, so a quiet service sits far below it and a high `MaxRAMPercentage` gets OOM-killed only once load grows the heap. Under 2 CPUs or 1792 MiB the JVM quietly picks SerialGC. G1 young pauses grow with what survives, concurrent marking starts at 45% occupancy, and a heap that is nearly full means full GCs and then `OutOfMemoryError`. ZGC pauses stay under a millisecond but cost CPU and need headroom.
- V8 (Node 24): old space defaults to half the container and every worker process sees the whole container, so four workers can outgrow it before V8 complains. Scavenges and mark-compact finalization block the event loop.
- .NET: Server GC with DATAS, a hard heap limit at 75% of the container, Workstation GC on one CPU.
- CPython, Ruby, PHP: reference counting plus a small cyclic collector, generational GC with YJIT memory, and per-request memory that is thrown away after each request.

CPU limits are modelled the way CFS enforces them: a quota per 100 ms period. A period gets throttled when the pod wants more CPU in it than the quota, which is only possible when more threads can run than the limit allows. Request bursts and GC cycles both count. New JVM, .NET and JS pods start slower (JIT warm-up) and catch up as they serve traffic, so a blue-green switch or an HPA scale-out lands on cold pods.

The coefficients come from runtime documentation and source (the Go GC guide, HotSpot ergonomics, V8 heap sizing, .NET GC settings, CPython's gc thresholds, the kernel's CFS bandwidth docs) and a few local measurements. They are starting points; profile your own service.

### Tail latency

The flow model gives averages. The request tracer samples single requests through the graph: lognormal service times (variability depends on the runtime), M/M/c queue waits that only some requests pay, GC pauses that catch requests while they run or when a reply arrives, throttling stalls, cold pods, fractional call counts, retries and timeouts. Parallel calls wait for the slowest one, which is why a page that fans out to 30 shards has a median close to one shard's p99. The sampler is seeded, so the same design gives the same percentiles.

The flow model doesn't pass a single average around either. Each part's latency is a small mixture of shifted exponentials, each tagged with how the request ended, so "90% answered from cache in 1 ms, 10% wait 2 s for S3" stays two outcomes instead of becoming "everyone waits 200 ms". Sequential calls, retries (which take time before the caller's deadline), the slowest of N parallel calls (P(max ≤ t) = F(t)^N), cache hits and timeouts are operations on that mixture, and on the templates and the regression tests its answers agree with the tracer's within a point or two (odd designs can still differ more; the tracer is the closer of the two). A few loops are solved directly instead of iterated: a connection pool and the database behind it (the pool can only push what the database answers), and CPU shares on a crowded host (max-min fair, like CFS weights).

Defaults are conservative guesses for a small JSON endpoint on a modern cloud vCPU, not benchmark peaks. Treat the output as "which part breaks first and roughly when", and tune the numbers to what you measure. Every field is editable.

## Project layout

```
src/sim/catalog.ts     parts, runtimes and their default numbers
src/sim/engine.ts      the flow model, clock (HPA, rollouts, backlog, warm-up), "how much can it take"
src/sim/runtime.ts     GC, heap limits, CFS throttling and JIT warm-up per runtime
src/sim/tracer.ts      per-request sampling: percentiles, histogram, waterfalls
src/sim/mix.ts         latency as a mixture: sequential, retry, slowest-of-N, deadline
src/sim/analyzer.ts    the paste-a-handler estimator
src/sim/templates.ts   the twelve starter designs
src/components/        canvas, nodes, inspector
src/app/api/           health check and share links
```

```bash
npm test             # node:test, no extra dependencies
npm run typecheck
```

## License

MIT
