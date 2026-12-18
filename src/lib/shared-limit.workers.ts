// Cloudflare build of ./shared-limit.ts. Each Worker isolate has its own memory, so the in-memory
// limiter alone can be dodged by landing on fresh isolates. The Rate Limiting binding is shared by
// every isolate in a Cloudflare location (configured in cloudflare.config.ts).
import { env } from 'cloudflare:workers';

type RateLimit = { limit(options: { key: string }): Promise<{ success: boolean }> };

export async function sharedLimit(key: string): Promise<boolean> {
  const limit = (env as { SHARE_LIMIT?: RateLimit }).SHARE_LIMIT;
  return limit ? (await limit.limit({ key })).success : true;
}
