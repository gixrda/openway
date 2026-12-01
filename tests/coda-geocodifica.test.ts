import { expect, it, vi } from 'vitest';
import { geocodeDirect } from '../src/landing/staticData.ts';

it('riunisce ricerche uguali e distanzia quelle diverse anche dopo un errore', async () => {
  vi.useFakeTimers();
  try {
    const starts: number[] = [];
    const mock = vi.fn(async () => {
      starts.push(performance.now());
      return starts.length === 2 ? new Response('', { status: 503 }) : Response.json([]);
    });
    vi.stubGlobal('fetch', mock);
    const results = Promise.allSettled([geocodeDirect('Pisa'), geocodeDirect(' PISA '), geocodeDirect('Lucca')]);
    await vi.advanceTimersByTimeAsync(1001);
    expect((await results).map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'rejected']);
    const retry = geocodeDirect('Lucca');
    await vi.advanceTimersByTimeAsync(1001);
    await expect(retry).resolves.toEqual([]);
    await expect(geocodeDirect('Pisa')).resolves.toEqual([]);
    expect(mock).toHaveBeenCalledTimes(3);
    expect(starts[1] - starts[0]).toBeGreaterThanOrEqual(1000);
    expect(starts[2] - starts[1]).toBeGreaterThanOrEqual(1000);
  } finally {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  }
});
