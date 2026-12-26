// Counts per key in memory, so a restart clears them.
export function createLimiter(max: number, windowMs: number) {
  const buckets = new Map<string, { count: number; until: number }>();
  const current = (key: string) => {
    const bucket = buckets.get(key);
    return bucket && bucket.until >= Date.now() ? bucket : undefined;
  };
  return {
    // Counts one try; false once the limit is passed.
    hit(key: string) {
      const now = Date.now();
      if (buckets.size > 2000)
        for (const [k, v] of buckets) if (v.until < now) buckets.delete(k);
      let bucket = current(key);
      if (!bucket) {
        bucket = { count: 0, until: now + windowMs };
        buckets.set(key, bucket);
      }
      return ++bucket.count <= max;
    },
    // Returns a way to take back the try just counted for this key. It does
    // nothing once that window has ended or been cleared.
    giveBack(key: string) {
      let bucket = current(key);
      return () => {
        if (bucket && buckets.get(key) === bucket && --bucket.count === 0)
          buckets.delete(key);
        bucket = undefined;
      };
    },
    // True when no tries are left.
    blocked(key: string) {
      return (current(key)?.count ?? 0) >= max;
    },
    clear(key: string) {
      buckets.delete(key);
    },
  };
}
