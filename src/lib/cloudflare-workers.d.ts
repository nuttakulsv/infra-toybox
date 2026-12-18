// Just enough of the Workers runtime module for db.workers.ts; the Next build never loads it.
declare module 'cloudflare:workers' {
  export const env: Record<string, unknown>;
}
