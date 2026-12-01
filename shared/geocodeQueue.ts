import type { GeocodeResult } from './types.ts';

/** Una coda per istanza del server o della landing. La chiave comprende lingua e testo. */
export function createGeocodeQueue() {
  const cache = new Map<string, Promise<GeocodeResult[]>>();
  let tail = Promise.resolve();
  let lastStart = -Infinity;

  return (key: string, search: () => Promise<GeocodeResult[]>): Promise<GeocodeResult[]> => {
    const hit = cache.get(key);
    if (hit) return hit;

    const pending = tail.then(async () => {
      let remaining = lastStart + 1000 - performance.now();
      while (remaining > 0) {
        await new Promise((resolve) => setTimeout(resolve, Math.ceil(remaining)));
        remaining = lastStart + 1000 - performance.now();
      }
      lastStart = performance.now();
      return search();
    });
    cache.set(key, pending);
    tail = pending.then(() => {}, () => { cache.delete(key); });
    return pending;
  };
}
