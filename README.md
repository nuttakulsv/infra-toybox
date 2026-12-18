# infra-toybox

[ภาษาไทย](README.th.md)

Try it: https://infra-toybox.nuttakul-sv.workers.dev (runs on Cloudflare Workers)

A drag-and-drop playground for system architecture. Put gateways, load balancers, reverse proxies, services, databases, caches, queues, Docker hosts and Kubernetes nodes on a canvas, wire them up, and watch requests flow through.

It answers the questions people usually guess at in design reviews:

- My API is NestJS. If I rewrite it in Go, how much more traffic does the same box take?
- I gave the pod 4 vCPU. Why didn't anything get faster?
- We scaled to 50 pods and the database started refusing connections. Why?
- Postgres or MongoDB? One more read replica, or more RAM?
- Rolling update, blue-green or canary, and what happens if the new version is broken?

![infra-toybox: NestJS on fire next to a calm Go service, with the code analyzer catching an N+1 query](docs/screenshot.png)

## What you can do

- Build from ~45 parts: clients, CDN, WAF, managed and self-hosted gateways (Kong, AWS-style), Nginx, HAProxy, Envoy, Traefik, Ingress, services in 14 runtimes (Go, Rust, NestJS, Express, Bun/Elysia, Spring Boot with Tomcat or virtual threads, .NET, FastAPI, Django, Laravel, Rails, Next.js SSR), Postgres, MySQL, MongoDB, Cassandra, DynamoDB, Elasticsearch, Redis, Memcached, Kafka, RabbitMQ, SQS, NATS, object storage and third-party APIs.
- Place things inside a Docker host, K8s node, namespace, VPC or zone. Containers on the same host share its CPU and RAM, and the host shows when it is oversubscribed.
- Watch requests move along the wires. Every part shows load, latency and a mood (😊 → 🥵 → 🔥 → 💀), and tells you what limits it: CPU, request threads, DB pool, `max_connections`, memory, quota or rate limit.
- Ask "how much can it take?" It pushes traffic up until errors rise more than 1% or latency passes 1 s (or doubles, for systems that are slow even when idle, like LLM calls), then tells you the saturation point, a planning number (every part under 70%), how many requests are in flight, and what breaks first. Under that it tries a few upgrades on whatever is maxed out (more pods, more vCPU, a read replica, a bigger pool) and shows which ones actually raise the number and what breaks next. One click applies it.
- Paste a handler in any common backend language. It counts queries, cache calls, HTTP calls and publishes, flags N+1 loops, bcrypt on the event loop, sync I/O, ReDoS-prone regexes and sleeps, then applies the estimate to the service.
- Break things on purpose: kill a pod, a node or a whole zone; play a traffic spike, a day/night wave or a flash sale; turn on retries and watch a retry storm; switch on HPA and watch pods start (Spring takes longer than Go).
- Deploy a new version with recreate, rolling, blue-green or canary, optionally buggy, and see downtime, capacity dips and automatic canary rollback.
- Share a design as a link (needs Postgres), or export/import JSON. Your work autosaves in the browser.

Ten templates are included: monolith on Docker, scaled monolith, microservices on Kubernetes, NestJS vs Go side by side, event-driven with Kafka, a docker-compose full stack, an LLM app, a zone outage, a retry storm and an N+1 query.

## Run it

```bash
npm install
npm run dev          # http://localhost:3000
```

That's all you need. The database is optional and only used for share links.

To turn sharing on, point `DATABASE_URL` at an empty Postgres database (see `.env.example`) and migrate:

```bash
cp .env.example .env.local   # then fill in DATABASE_URL
node --env-file=.env.local scripts/migrate.mjs
```

## Deploying it (the DevOps part)

The repo is also a small, complete example of shipping a Next.js app. Everything here is meant to be read.

| Piece | File | Notes |
|---|---|---|
| Container image | `Dockerfile` | Multi-stage, Next.js standalone output, runs as a non-root user, has a `HEALTHCHECK`. |
| Local stack | `docker-compose.yml` | Postgres, a one-shot `migrate` job, then the app once migrations succeed. |
| Migrations | `scripts/migrate.mjs`, `db/migrations/` | Plain SQL files applied in order, each in a transaction, guarded by an advisory lock so two pods can't migrate at once. |
| Kubernetes | `k8s/` | Namespace, migrate Job, Deployment with probes, resources and a locked-down security context, Service, Ingress, HPA, PodDisruptionBudget, kustomization. |
| Cloudflare Workers | `vite.config.ts`, `cloudflare.config.ts` | The same app built with [vinext](https://github.com/cloudflare/vinext) (the Next.js API on Vite) and deployed as a Worker. No code changes; the Docker image still uses Next's own standalone build. |
| CI/CD | `.github/workflows/ci.yml` | Typecheck, tests, the Next and Worker builds on every PR; image build with layer cache; a compose smoke test; pushes to GHCR on `main`. |
| Health | `src/app/api/health/route.ts` | `/api/health` checks the database, `/api/health?live` only checks the process. |
| Share API | `src/app/api/designs/`, `src/sim/design.ts` | Anonymous writes, so: body size capped while streaming, designs checked against an allowlist (server and browser), per-client limit keyed on an address the proxy sets (`X-Real-IP` or `CF-Connecting-IP`, IPv6 counted per /64) and shared across instances (Ingress limit on k8s, the Rate Limiting binding on Workers), a total storage cap, and a database login that can only read and insert. Plus body-size and rate limits on the Ingress. |

```bash
docker compose up --build                 # app on :3000 with its own Postgres

cp k8s/secret.example.yaml k8s/secret.yaml   # put the real DATABASE_URL in it (gitignored)
kubectl apply -k k8s/
```

Or skip containers and run it on Cloudflare's edge:

```bash
npm run build:vinext    # Worker bundle in .cloudflare/
npm run start:vinext    # try it locally in workerd, the Workers runtime
npx cf auth login       # once
npm run deploy:vinext
```

Both builds read the same `next.config.ts`. Standalone output is switched on only inside the Dockerfile (`NEXT_STANDALONE=1`), otherwise vinext would try to emit a Node server next to the Worker.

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

Put the Hyperdrive id in `cloudflare.config.ts` and deploy. Without it the Worker still runs; Share is just turned off.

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
- Memory: per-worker baseline plus per-request memory for in-flight requests. Go over the limit and the pod is OOMKilled.

Queueing delay uses Sakasegawa's M/M/c approximation. Databases split reads over replicas, charge writes about 3× on the primary, and slow down about 4× when the hot data doesn't fit in RAM. Queues decouple: a slow consumer shows up as a growing backlog, not as errors. HPA follows the Kubernetes formula with a 10% tolerance, pod startup time and a scale-down delay.

Defaults are conservative guesses for a small JSON endpoint on a modern cloud vCPU, not benchmark peaks. Treat the output as "which part breaks first and roughly when", and tune the numbers to what you measure. Every field is editable.

## Project layout

```
src/sim/catalog.ts     parts, runtimes and their default numbers
src/sim/engine.ts      the flow model, clock (HPA, rollouts, backlog), "how much can it take"
src/sim/analyzer.ts    the paste-a-handler estimator
src/sim/templates.ts   the ten starter designs
src/components/        canvas, nodes, inspector
src/app/api/           health check and share links
```

```bash
npm test             # node:test, no extra dependencies
npm run typecheck
```

## License

MIT
