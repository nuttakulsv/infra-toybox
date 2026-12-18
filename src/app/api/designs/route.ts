import { randomBytes } from 'node:crypto';
import { db } from '@/lib/db';
import { ipKey, limiter } from '@/lib/ratelimit';
import { sharedLimit } from '@/lib/shared-limit';
import { sanitizeDesign } from '@/sim/design';

const MAX_BYTES = 512 * 1024;
const ALPHABET = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// Proxy headers are only trustworthy when a proxy we control overwrites them (ingress-nginx sets
// X-Real-IP and appends the peer as the LAST X-Forwarded-For hop; Cloudflare sets CF-Connecting-IP).
// Exposed directly, a client can send any value, so without TRUST_PROXY everyone shares one bucket.
// The first XFF hop is never trusted.
function clientIp(req: Request): string {
  return ipKey(rawClientIp(req));
}
function rawClientIp(req: Request): string {
  const trust = process.env.TRUST_PROXY;
  if (trust === 'cloudflare') return req.headers.get('cf-connecting-ip') ?? 'everyone';
  if (trust !== '1') return 'everyone';
  const real = req.headers.get('x-real-ip')?.trim();
  if (real) return real;
  const hops = req.headers.get('x-forwarded-for')?.split(',').map((s) => s.trim()).filter(Boolean);
  return hops?.at(-1) ?? 'direct';
}

// Best-effort limits, per process. The real per-IP limit lives at the ingress (k8s/ingress.yaml);
// use Redis or the gateway when several replicas must share one budget.
const allow = limiter();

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
  // per client first, so a refused client never spends the shared budget
  const ip = clientIp(req);
  if (!(await sharedLimit(ip)) || !allow([[ip, 20], ['*global*', 300]])) return Response.json({ error: 'Too many saves, try again in a minute.' }, { status: 429 });

  const text = await readCapped(req, MAX_BYTES);
  if (text === null) return Response.json({ error: 'Design too large.' }, { status: 413 });
  let design;
  try {
    design = sanitizeDesign(JSON.parse(text));
  } catch (e) {
    return Response.json({ error: `Not a valid design (${e instanceof Error ? e.message : 'parse error'}).` }, { status: 400 });
  }
  const id = Array.from(randomBytes(10), (b) => ALPHABET[b % ALPHABET.length]).join('');
  // hard cap on what anonymous saves can take, whatever gets past the rate limits: the database
  // server may be shared with other apps, and a full disk would take them down too
  const capBytes = Number(process.env.SHARE_STORAGE_MB ?? 100) * 1024 * 1024;
  const saved = await pool.query(
    "insert into designs (id, title, graph) select $1, $2, $3 where pg_total_relation_size('designs') < $4",
    [id, design.title, JSON.stringify({ nodes: design.nodes, edges: design.edges }), capBytes],
  );
  if (saved.rowCount === 0) return Response.json({ error: 'Share storage is full. Export the design as a file instead.' }, { status: 507 });
  return Response.json({ id }, { status: 201 });
}
