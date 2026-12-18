import { randomBytes } from 'node:crypto';
import { db } from '@/lib/db';
import { sanitizeDesign } from '@/sim/design';

const MAX_BYTES = 512 * 1024;
const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Proxy headers are only trustworthy when a proxy we control overwrites them (ingress-nginx sets
// X-Real-IP and appends the peer as the LAST X-Forwarded-For hop). Exposed directly, a client can send
// any value, so without TRUST_PROXY=1 everyone shares one bucket. The first XFF hop is never trusted.
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
function clientIp(req: Request): string {
  if (!TRUST_PROXY) return 'everyone';
  const real = req.headers.get('x-real-ip')?.trim();
  if (real) return real;
  const hops = req.headers.get('x-forwarded-for')?.split(',').map((s) => s.trim()).filter(Boolean);
  return hops?.at(-1) ?? 'direct';
}

// Best-effort per-IP limit for anonymous saves, per process. The real limit lives at the
// ingress (k8s/ingress.yaml); use Redis or the gateway when several replicas must share one.
const hits = new Map<string, number[]>();
function tooMany(key: string, max: number) {
  const now = Date.now();
  const recent = (hits.get(key) ?? []).filter((t) => now - t < 60_000);
  recent.push(now);
  hits.delete(key); // re-insert so Map order = least recently seen first
  hits.set(key, recent);
  if (hits.size > 10_000) hits.delete(hits.keys().next().value!);
  return recent.length > max;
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
  // global cap first (whatever the key), then per client
  if (tooMany('*global*', 300) || tooMany(clientIp(req), 20)) return Response.json({ error: 'Too many saves, try again in a minute.' }, { status: 429 });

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
