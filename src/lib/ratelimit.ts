// Sliding one-minute window per key, in memory, per process. Only allowed requests are recorded,
// so a client that keeps hammering after being refused can't use up anyone else's budget,
// and each key holds at most `max` timestamps.
export function limiter(windowMs = 60_000, maxKeys = 10_000) {
  const hits = new Map<string, number[]>();
  const recent = (key: string, now: number) => {
    const list = (hits.get(key) ?? []).filter((t) => now - t < windowMs);
    hits.delete(key); // re-insert: Map order = least recently seen first
    hits.set(key, list);
    if (hits.size > maxKeys) hits.delete(hits.keys().next().value!);
    return list;
  };
  /** True if every bucket has room; then the request counts against all of them. Check order = argument order. */
  return function allow(buckets: [key: string, max: number][], now = Date.now()): boolean {
    const lists: number[][] = [];
    for (const [key, max] of buckets) {
      const list = recent(key, now);
      if (list.length >= max) return false; // refused: nothing recorded anywhere
      lists.push(list);
    }
    for (const list of lists) list.push(now);
    return true;
  };
}
