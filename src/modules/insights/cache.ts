/**
 * Shares one computation between all callers for `ttlMs`, so a public endpoint costs
 * the database at most one run per interval however often it is called.
 */
export function cached<T>(ttlMs: number, load: () => Promise<T>): () => Promise<T> {
  let entry: { value: Promise<T>; expiresAt: number } | null = null;
  return () => {
    if (entry && Date.now() < entry.expiresAt) return entry.value;
    // Fresh until it settles, so a run slower than the TTL is never started twice.
    const mine = { value: load(), expiresAt: Infinity };
    entry = mine;
    mine.value.then(
      () => {
        mine.expiresAt = Date.now() + ttlMs;
      },
      () => {
        mine.expiresAt = 0;
      },
    );
    return mine.value;
  };
}
