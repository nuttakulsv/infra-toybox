import { newNodeData, type NodeData, type Value } from './catalog.ts';

export type TNode = {
  id: string;
  type: 'toy' | 'box';
  position: { x: number; y: number };
  data: NodeData;
  parentId?: string;
  style?: { width: number; height: number };
};

export type TEdge = {
  id: string;
  source: string;
  target: string;
  type: 'flow';
  data: { calls: number; weight: number };
};

export type Template = {
  id: string;
  emoji: string;
  title: string;
  lesson: string;
  build: () => { nodes: TNode[]; edges: TEdge[] };
};

function toy(id: string, kind: string, x: number, y: number, overrides: Record<string, Value> = {}, parentId?: string): TNode {
  return { id, type: 'toy', position: { x, y }, data: newNodeData(kind, id, overrides), parentId };
}

function box(id: string, kind: string, x: number, y: number, width: number, height: number, overrides: Record<string, Value> = {}, parentId?: string): TNode {
  return {
    id,
    type: 'box',
    position: { x, y },
    data: newNodeData(kind, id, { ...overrides, w: width, h: height }),
    parentId,
    style: { width, height },
  };
}

function edge(source: string, target: string, calls = 1, weight = 1): TEdge {
  return { id: `e-${source}-${target}`, source, target, type: 'flow', data: { calls, weight } };
}

export const TEMPLATES: Template[] = [
  {
    id: 'monolith-docker',
    emoji: '🐳',
    title: 'Monolith on Docker',
    lesson: 'One box is simple, so watch the host CPU bar as traffic grows.',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 100, { rps: 400 }),
        box('docker-host', 'docker', 260, 50, 980, 230, { vCPU: 4, ramGB: 8 }),
        toy('nginx', 'nginx', 40, 50, { instances: 1, vCPU: 1 }, 'docker-host'),
        toy('monolith', 'monolith', 390, 50, { runtime: 'nestjs', replicas: 2, workers: 2, ramGB: 1 }, 'docker-host'),
        toy('app-db', 'postgres', 740, 50, { ramGB: 4, workingSetGB: 2 }, 'docker-host'),
      ],
      edges: [
        edge('users', 'nginx'),
        edge('nginx', 'monolith'),
        edge('monolith', 'app-db', 3),
      ],
    }),
  },
  {
    id: 'monolith-scaled',
    emoji: '🏰',
    title: 'Scaled monolith',
    lesson: 'Cache and replicas buy time before you need to split the app.',
    build: () => ({
      nodes: [
        toy('web-users', 'users', 0, 80),
        toy('mobile', 'mobile', 0, 280),
        toy('static-cdn', 'cdn', 300, 80, { cacheHit: 0.9 }),
        toy('assets', 's3', 650, 80),
        toy('load-balancer', 'alb', 300, 280),
        toy('monolith', 'monolith', 650, 280, { runtime: 'nestjs', replicas: 4, workers: 2, autoscale: true, minReplicas: 4 }),
        toy('redis', 'redis', 1000, 280, { hitRate: 0.8 }),
        toy('app-db', 'postgres', 1350, 280, { readReplicas: 1 }),
      ],
      edges: [
        edge('web-users', 'static-cdn'),
        edge('mobile', 'static-cdn'),
        edge('static-cdn', 'assets'),
        edge('web-users', 'load-balancer'),
        edge('mobile', 'load-balancer'),
        edge('load-balancer', 'monolith'),
        edge('monolith', 'redis', 3),
        edge('redis', 'app-db'),
      ],
    }),
  },
  {
    id: 'microservices-k8s',
    emoji: '☸️',
    title: 'Microservices on Kubernetes',
    lesson: 'Each piece scales alone, but every hop adds latency and another way to fail.',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 100),
        toy('mobile', 'mobile', 0, 350),
        toy('static-cdn', 'cdn', 260, 100, { cacheHit: 0.9 }),
        toy('assets', 's3', 0, 600),
        toy('api-gateway', 'apigw-managed', 260, 350),
        box('k8s-cluster', 'k8s-cluster', 520, 0, 600, 830),
        toy('ingress', 'ingress', 40, 350, {}, 'k8s-cluster'),
        box('node-a', 'k8s-node', 280, 50, 280, 350, {}, 'k8s-cluster'),
        toy('auth-api', 'go', 40, 50, { reuseConns: true }, 'node-a'),
        toy('catalog-api', 'go', 40, 190, { reuseConns: true }, 'node-a'),
        box('node-b', 'k8s-node', 280, 440, 280, 350, {}, 'k8s-cluster'),
        toy('orders-api', 'nestjs', 40, 50, {}, 'node-b'),
        toy('payments-api', 'spring', 40, 190, {}, 'node-b'),
        toy('auth-db', 'postgres', 1160, 100),
        toy('catalog-db', 'mongodb', 1160, 240),
        toy('orders-db', 'postgres', 1160, 390),
        toy('payments-db', 'postgres', 1160, 680),
        toy('order-events', 'kafka', 1160, 530, { partitions: 32 }),
        toy('notifier', 'worker', 1380, 530, { concurrency: 50 }), // mostly waiting on the push API: many jobs at once
        toy('chat-sms', 'messaging-api', 1600, 530),
        toy('payment-provider', 'payment', 1160, 840),
      ],
      edges: [
        edge('users', 'static-cdn'),
        edge('static-cdn', 'assets'),
        edge('users', 'api-gateway'),
        edge('mobile', 'api-gateway'),
        edge('api-gateway', 'ingress'),
        edge('ingress', 'auth-api', 1, 2),
        edge('ingress', 'catalog-api', 1, 5),
        edge('ingress', 'orders-api', 1, 2),
        edge('ingress', 'payments-api'),
        edge('auth-api', 'auth-db'),
        edge('catalog-api', 'catalog-db', 2),
        edge('orders-api', 'orders-db', 3),
        edge('payments-api', 'payments-db', 2),
        edge('orders-api', 'order-events'),
        edge('order-events', 'notifier'),
        edge('notifier', 'chat-sms'),
        edge('payments-api', 'payment-provider'),
      ],
    }),
  },
  {
    id: 'nest-vs-go',
    emoji: '⚔️',
    title: 'NestJS vs Go',
    lesson: 'Same resources and code shape, different runtimes, so open each API to compare its limits.',
    build: () => ({
      nodes: [
        toy('users-a', 'users', 0, 80, { rps: 1500 }),
        toy('nginx-a', 'nginx', 300, 80),
        toy('nestjs-api', 'nestjs', 650, 80, { replicas: 2, vCPU: 1 }),
        toy('nestjs-db', 'postgres', 1000, 80),
        toy('users-b', 'users', 0, 340, { rps: 1500 }),
        toy('nginx-b', 'nginx', 300, 340),
        toy('go-api', 'go', 650, 340, { reuseConns: true, replicas: 2, vCPU: 1 }),
        toy('go-db', 'postgres', 1000, 340),
      ],
      edges: [
        edge('users-a', 'nginx-a'),
        edge('nginx-a', 'nestjs-api'),
        edge('nestjs-api', 'nestjs-db', 3),
        edge('users-b', 'nginx-b'),
        edge('nginx-b', 'go-api'),
        edge('go-api', 'go-db', 3),
      ],
    }),
  },
  {
    id: 'event-driven',
    emoji: '📜',
    title: 'Event-driven system',
    lesson: 'Queues absorb spikes, so user requests still succeed while a consumer falls behind. But a consumer slower than the average rate (the search indexer here) builds a backlog that never drains.',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 240, { rps: 300 }),
        toy('events-api', 'go', 300, 240, { reuseConns: true }),
        toy('events', 'kafka', 650, 240, { fanout: true, partitions: 64 }), // enough for the slow email consumer group
        toy('email-worker', 'worker', 980, 60, { replicas: 2, concurrency: 40 }),
        toy('analytics-worker', 'worker', 980, 240, { replicas: 2 }),
        toy('search-indexer', 'worker', 980, 420, { replicas: 1, cpuMs: 20 }),
        toy('chat-sms', 'messaging-api', 1310, 60),
        toy('analytics-db', 'cassandra', 1310, 240),
        toy('search-db', 'elasticsearch', 1310, 420),
      ],
      edges: [
        edge('users', 'events-api'),
        edge('events-api', 'events'),
        edge('events', 'email-worker'),
        edge('events', 'analytics-worker'),
        edge('events', 'search-indexer'),
        edge('email-worker', 'chat-sms'),
        edge('analytics-worker', 'analytics-db'),
        edge('search-indexer', 'search-db'),
      ],
    }),
  },
  {
    id: 'compose-fullstack',
    emoji: '🧰',
    title: 'Docker Compose full-stack',
    lesson: 'In a classic Docker Compose full-stack, everything competes for the same eight CPU cores.',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 220),
        box('docker-host', 'docker', 260, 0, 1480, 530, { vCPU: 8, ramGB: 16 }),
        toy('traefik', 'traefik', 40, 220, { instances: 1, vCPU: 1 }, 'docker-host'),
        toy('web', 'nextjs', 280, 50, { replicas: 4 }, 'docker-host'),
        toy('api', 'express', 520, 220, {}, 'docker-host'),
        toy('redis', 'redis', 760, 50, {}, 'docker-host'),
        toy('jobs', 'rabbitmq', 760, 370, {}, 'docker-host'),
        toy('worker', 'worker', 1000, 370, { replicas: 4 }, 'docker-host'),
        toy('app-db', 'postgres', 1240, 220, {}, 'docker-host'),
      ],
      edges: [
        edge('users', 'traefik'),
        edge('traefik', 'web'),
        edge('traefik', 'api'),
        edge('web', 'api', 2),
        edge('api', 'redis', 2),
        edge('redis', 'app-db'),
        edge('api', 'jobs'),
        edge('jobs', 'worker'),
        edge('worker', 'app-db'),
      ],
    }),
  },
  {
    id: 'ai-app',
    emoji: '🧠',
    title: 'AI app',
    lesson: 'The LLM rate limit sets your real capacity: answer repeats from the cache, queue only the misses, and hold the worker under the quota. Push the traffic up and the backlog grows instead of a storm of 429s.',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 230, { rps: 80 }),
        toy('ai-api', 'fastapi', 300, 230),
        toy('answer-cache', 'redis', 650, 50, { hitRate: 0.45 }),
        toy('app-db', 'postgres', 650, 230),
        toy('ai-jobs', 'sqs', 650, 410, { pullLimit: 45 }), // a queue only buffers: the worker is held under the LLM quota
        toy('ai-worker', 'worker', 980, 410, { reuseConns: true, runtime: 'go', concurrency: 120 }), // each job waits seconds on the LLM
        toy('llm-api', 'llm', 1320, 50, { rateLimit: 50 }),
      ],
      edges: [
        edge('users', 'ai-api'),
        edge('ai-api', 'answer-cache'),
        edge('answer-cache', 'ai-jobs'), // a miss becomes a job
        edge('ai-api', 'app-db'),
        edge('ai-jobs', 'ai-worker'),
        edge('ai-worker', 'llm-api'),
      ],
    }),
  },
  {
    id: 'zone-outage',
    emoji: '🗺️',
    title: 'Zone outage',
    lesson: 'Select a zone and toggle Down to see whether the surviving zone has enough spare capacity (N+1).',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 310, { rps: 6000 }),
        toy('load-balancer', 'alb', 300, 310),
        box('zone-a', 'zone', 650, 40, 360, 300),
        box('node-a', 'k8s-node', 40, 50, 280, 210, { vCPU: 3, ramGB: 8 }, 'zone-a'),
        toy('orders-api-a', 'go', 40, 50, { reuseConns: true, replicas: 3 }, 'node-a'),
        box('zone-b', 'zone', 650, 380, 360, 300),
        box('node-b', 'k8s-node', 40, 50, 280, 210, { vCPU: 3, ramGB: 8 }, 'zone-b'),
        toy('orders-api-b', 'go', 40, 50, { reuseConns: true, replicas: 3 }, 'node-b'),
        toy('orders-db', 'postgres', 1100, 310),
      ],
      edges: [
        edge('users', 'load-balancer'),
        edge('load-balancer', 'orders-api-a'),
        edge('load-balancer', 'orders-api-b'),
        edge('orders-api-a', 'orders-db'),
        edge('orders-api-b', 'orders-db'),
      ],
    }),
  },
  {
    id: 'retry-storm',
    emoji: '🌪️',
    title: 'Retry storm',
    lesson: 'Retries multiply the load on a struggling dependency, so set retries to zero and compare.',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 100, { rps: 2000 }),
        toy('nginx', 'nginx', 300, 100),
        toy('checkout-api', 'nestjs', 650, 100, { retries: 3, replicas: 4, workers: 2, vCPU: 2 }),
        toy('inventory-api', 'go', 980, 100, { reuseConns: true, replicas: 1, vCPU: 0.5 }),
        toy('inventory-db', 'postgres', 1310, 100),
      ],
      edges: [
        edge('users', 'nginx'),
        edge('nginx', 'checkout-api'),
        edge('checkout-api', 'inventory-api'),
        edge('inventory-api', 'inventory-db'),
      ],
    }),
  },
  {
    id: 'n-plus-one',
    emoji: '🐘',
    title: 'N+1 queries',
    lesson: 'An N+1 query pattern hammers the database, so set calls to two and watch it relax.',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 100, { rps: 300 }),
        toy('orders-api', 'spring', 650, 100),
        toy('orders-db', 'postgres', 1000, 100, { queryMs: 0.2 }),
      ],
      edges: [
        edge('users', 'orders-api'),
        edge('orders-api', 'orders-db', 21), // 1 list query + 20 lookups
      ],
    }),
  },
  {
    id: 'runtime-traps',
    emoji: '🧬',
    title: 'Runtime traps',
    lesson: 'Four services, four runtime traps: libuv pool, JVM heap, GOMAXPROCS throttling, thread-pool starvation. Click each one and read 🧬 Runtime internals, then run a spike.',
    build: () => ({
      nodes: [
        toy('logins', 'users', 0, 50, { rps: 24 }),
        toy('browsers', 'users', 0, 210, { rps: 400 }),
        toy('searchers', 'users', 0, 370, { rps: 3000 }),
        toy('buyers', 'users', 0, 530, { rps: 400 }),
        box('node-1', 'k8s-node', 300, 0, 420, 700, { vCPU: 64, ramGB: 256 }),
        toy('login-api', 'nestjs', 60, 50, { vCPU: 8, workers: 1, cryptoMs: 260 }, 'node-1'),
        toy('catalog-api', 'spring', 60, 210, { vCPU: 1, ramGB: 1, cacheMB: 90 }, 'node-1'),
        toy('search-api', 'go', 60, 370, { reuseConns: true, vCPU: 2, cpuAware: false, cacheMB: 300, allocKB: 200 }, 'node-1'),
        toy('orders-api', 'dotnet', 60, 530, { vCPU: 2, waitMs: 20, syncOverAsync: true }, 'node-1'),
        toy('app-db', 'postgres', 900, 300, { vCPU: 8, ramGB: 32, maxConnections: 400 }),
      ],
      edges: [
        edge('logins', 'login-api'),
        edge('browsers', 'catalog-api'),
        edge('searchers', 'search-api'),
        edge('buyers', 'orders-api'),
        edge('login-api', 'app-db'),
        edge('catalog-api', 'app-db', 2),
        edge('search-api', 'app-db', 1),
        edge('orders-api', 'app-db', 3),
      ],
    }),
  },
  {
    id: 'tail-at-scale',
    emoji: '🎯',
    title: 'Tail at scale',
    lesson: 'The API asks all 30 database shards at once and waits for the slowest: each is quick most of the time, but one of 30 is often not. Compare p50 and p99 in ⏱️ Latency, then drop the fan-out to 3.',
    build: () => ({
      nodes: [
        toy('users', 'users', 0, 100, { rps: 300 }),
        toy('search-api', 'go', 320, 100, { reuseConns: true, parallel: true, replicas: 3, dbPool: 64 }),
        toy('shards', 'postgres', 680, 100, { shards: 30, queryMs: 1, vCPU: 2 }),
      ],
      edges: [
        edge('users', 'search-api'),
        edge('search-api', 'shards', 30), // scatter-gather done by the app: one query per shard
      ],
    }),
  },
];
