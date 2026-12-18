import { Pool } from 'pg';
import { parseIntoClientConfig } from 'pg-connection-string';

// One pool per server process. Without DATABASE_URL the app still works; saving designs is just off.
// Keep `max` small: every replica opens its own pool, and they all share the database's max_connections
// (the simulator shows exactly this problem).
const g = globalThis as unknown as { pgPool?: Pool | null };

export function db(): Pool | null {
  if (g.pgPool !== undefined) return g.pgPool;
  const url = process.env.DATABASE_URL;
  if (!url) return (g.pgPool = null);
  // parse first so the dev-only switch below wins over ?sslmode in the URL (same as scripts/migrate.mjs)
  const config = parseIntoClientConfig(url);
  if (process.env.DATABASE_SSL_NO_VERIFY === '1') config.ssl = { ...(typeof config.ssl === 'object' ? config.ssl : {}), rejectUnauthorized: false };
  g.pgPool = new Pool({ ...config, max: Number(process.env.DATABASE_POOL_MAX ?? 5), idleTimeoutMillis: 30_000, connectionTimeoutMillis: 5_000 });
  return g.pgPool;
}
