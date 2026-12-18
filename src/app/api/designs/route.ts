import { randomBytes } from 'node:crypto';
import { db } from '@/lib/db';
import { sanitizeDesign } from '@/sim/design';

const MAX_BYTES = 512 * 1024;
const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Client address as seen by the proxy in front of us. X-Real-IP and the LAST X-Forwarded-For hop
// are written by ingress-nginx / Traefik; the first hop is whatever the client claims, so never key on it.
function clientIp(req: Request): string {
  const real = req.headers.get('x-real-ip')?.trim();
  if (real) return real;
  const hops = req.headers.get('x-forwarded-for')?.split(',').map((s) => s.trim()).filter(Boolean);
  return hops?.at(-1) ?? 'direct';
}

// Best-effort per-IP limit for anonymous saves, per process. The real limit lives at the
// ingress (k8s/ingress.yaml); use Redis or the gateway when several replicas must share one.
const hits = new Map<string, number[]>();
function tooMany(ip: string) {
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.delete(ip); // re-insert so Map order = least recently seen first
  hits.set(ip, recent);
  if (hits.size > 10_000) hits.delete(hits.keys().next().value!);
  return recent.length > 20;
}

// Read at most `max` bytes; null if the body is bigger.
async function readCapped(req: Request, max: number): Promise<string | null> {
  if (Number(req.headers.get('content-length') ?? 0) > max) return null;
  if (!req.body) return '';
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// Saves an immutable snapshot of a design and returns its share id.
export async function POST(req: Request) {
  const pool = db();
  if (!pool) return Response.json({ error: 'Sharing is off: no DATABASE_URL configured.' }, { status: 503 });
  if (tooMany(clientIp(req))) return Response.json({ error: 'Too many saves, try again in a minute.' }, { status: 429 });

  const text = await readCapped(req, MAX_BYTES);
  if (text === null) return Response.json({ error: 'Design too large.' }, { status: 413 });
  let design;
  try {
    design = sanitizeDesign(JSON.parse(text));
  } catch (e) {
    return Response.json({ error: `Not a valid design (${e instanceof Error ? e.message : 'parse error'}).` }, { status: 400 });
  }
  const id = Array.from(randomBytes(10), (b) => ALPHABET[b % ALPHABET.length]).join('');
  await pool.query('insert into designs (id, title, graph) values ($1, $2, $3)', [id, design.title, JSON.stringify({ nodes: design.nodes, edges: design.edges })]);
  return Response.json({ id }, { status: 201 });
}
