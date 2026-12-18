// Cloudflare build of ./db.ts (vite.config.ts swaps it in). A Worker can't keep a pool between
// requests, so each query opens a client through Hyperdrive, which keeps the real connection pool
// warm next to the database and verifies its TLS certificate.
import { env } from 'cloudflare:workers';
import pg from 'pg';

export function db() {
  const hyperdrive = (env as { HYPERDRIVE?: { connectionString: string } }).HYPERDRIVE;
  if (!hyperdrive) return null;
  return {
    async query(text: string, values?: unknown[]) {
      const client = new pg.Client({ connectionString: hyperdrive.connectionString });
      await client.connect();
      try {
        return await client.query(text, values);
      } finally {
        await client.end();
      }
    },
  };
}
