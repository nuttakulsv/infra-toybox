import { db } from '@/lib/db';

export const dynamic = 'force-dynamic';

// GET /api/health        full check, includes the database (Docker HEALTHCHECK, smoke tests, monitoring)
// GET /api/health?live   process is up; for Kubernetes liveness/readiness. The simulator works without
//                        the database, so a DB outage must not restart pods or pull them out of the Service.
export async function GET(req: Request) {
  if (new URL(req.url).searchParams.has('live')) return Response.json({ ok: true });
  const pool = db();
  if (!pool) return Response.json({ ok: true, db: 'off' });
  try {
    await pool.query('select 1');
    return Response.json({ ok: true, db: 'up' });
  } catch {
    return Response.json({ ok: false, db: 'down' }, { status: 503 });
  }
}
