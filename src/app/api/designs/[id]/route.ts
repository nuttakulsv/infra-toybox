import { db } from '@/lib/db';

export async function GET(_req: Request, ctx: { params: Promise<{ id: string }> }) {
  const { id } = await ctx.params;
  if (!/^[A-Za-z0-9]{6,16}$/.test(id)) return Response.json({ error: 'Not found.' }, { status: 404 });
  const pool = db();
  if (!pool) return Response.json({ error: 'Sharing is off: no DATABASE_URL configured.' }, { status: 503 });
  const { rows } = await pool.query('select title, graph, created_at from designs where id = $1', [id]);
  if (!rows.length) return Response.json({ error: 'Not found.' }, { status: 404 });
  return Response.json(rows[0], { headers: { 'cache-control': 'public, max-age=31536000, immutable' } });
}
