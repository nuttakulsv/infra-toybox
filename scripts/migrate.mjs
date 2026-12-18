import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';
import { parseIntoClientConfig } from 'pg-connection-string';

const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) {
  console.error('Migration failed: DATABASE_URL is required.');
  process.exit(1);
}

const directory = new URL('../db/migrations/', import.meta.url);
let phase = 'configuring the database connection';

function reportError(error) {
  const message = error.message.replaceAll(databaseUrl, '[redacted]');
  console.error(`Migration failed while ${phase}: ${message}`);
  process.exitCode = 1;
}

async function migrate() {
  // Parse first so URL SSL options cannot override the explicit dev setting.
  const config = parseIntoClientConfig(databaseUrl);
  if (process.env.DATABASE_SSL_NO_VERIFY === '1') {
    console.warn('WARNING: Disabling database TLS certificate verification is for dev only.');
    config.ssl = { ...config.ssl, rejectUnauthorized: false };
  }

  const client = new pg.Client({ connectionTimeoutMillis: 10000, ...config });
  client.on('error', reportError);

  try {
    phase = 'connecting to the database';
    await client.connect();

    // A session-level lock serializes migrations and is released on disconnect.
    phase = 'acquiring the migration lock';
    await client.query("SELECT pg_advisory_lock(hashtext('infra-toybox:schema_migrations'))");
    phase = 'reading the migration history';
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      filename text PRIMARY KEY,
      applied_at timestamptz DEFAULT now()
    )`);
    const { rows } = await client.query('SELECT filename FROM schema_migrations');
    const applied = new Set(rows.map(row => row.filename));

    phase = 'reading migration files';
    const filenames = (await readdir(directory)).filter(name => name.endsWith('.sql')).sort();
    for (const filename of filenames) {
      if (applied.has(filename)) continue;

      phase = `applying ${filename}`;
      const sql = await readFile(new URL(encodeURIComponent(filename), directory), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO schema_migrations (filename) VALUES ($1)', [filename]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
      }
      console.log(`Applied ${filename}`);
    }
    console.log('Migrations complete.');
  } finally {
    await client.end();
  }
}

await migrate().catch(reportError);
