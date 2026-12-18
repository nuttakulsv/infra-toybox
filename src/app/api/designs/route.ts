import { randomBytes } from 'node:crypto';
import { db } from '@/lib/db';

const MAX_BYTES = 512 * 1024;
const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Best-effort per-IP limit for anonymous saves. Per process only: put a real limiter
// (gateway, Redis) in front when running several replicas.
const hits = new Map<string, number[]>();
function tooMany(ip: string) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.set(ip, recent);
  if (hits.size > 10_000) hits.clear();
  return recent.length > 20;
}

// Saves an immutable snapshot of a design and returns its share id.
export async function POST(req: Request) {
  const pool = db();
  if (!pool) return Response.json({ error: 'Sharing is off: no DATABASE_URL configured.' }, { status: 503 });
  const ip = req.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'local';
  if (tooMany(ip)) return Response.json({ error: 'Too many saves, try again in a minute.' }, { status: 429 });

  const text = await req.text();
  if (text.length > MAX_BYTES) return Response.json({ error: 'Design too large.' }, { status: 413 });
  let body: { title?: unknown; graph?: { nodes?: unknown; edges?: unknown } };
  try {
    body = JSON.parse(text);
  } catch {
    return Response.json({ error: 'Invalid JSON.' }, { status: 400 });
  }
  const { graph } = body;
  if (!graph || !Array.isArray(graph.nodes) || !Array.isArray(graph.edges) || graph.nodes.length > 500 || graph.edges.length > 2000) {
    return Response.json({ error: 'Expected { graph: { nodes: [], edges: [] } }.' }, { status: 400 });
  }
  const title = typeof body.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 120) : 'Untitled';
  const bytes = randomBytes(10);
  const id = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join('');
  await pool.query('insert into designs (id, title, graph) values ($1, $2, $3)', [id, title, JSON.stringify(graph)]);
  return Response.json({ id }, { status: 201 });
}
