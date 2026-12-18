// Limit that every server instance shares. A single Node process already shares its in-memory
// limiter, and in Kubernetes the Ingress limit (k8s/ingress.yaml) covers all replicas, so here
// there is nothing extra to do. The Cloudflare build swaps in shared-limit.workers.ts instead.
export async function sharedLimit(_key: string): Promise<boolean> {
  return true;
}
