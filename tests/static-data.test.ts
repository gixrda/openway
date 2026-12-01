import { afterEach, describe, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe('percorsi registrati della landing', () => {
  it('condivide il caricamento e riprova dopo un errore temporaneo', async () => {
    const data = { recordedAt: '2026-11-16', routes: { it: {}, en: {} } };
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(data));
    vi.stubGlobal('fetch', fetch);
    const { staticRoutes } = await import('../src/landing/staticData.ts');

    const failed = staticRoutes();
    expect(staticRoutes()).toBe(failed);
    await expect(failed).rejects.toThrow();

    const retried = staticRoutes();
    expect(staticRoutes()).toBe(retried);
    await expect(retried).resolves.toEqual(data);
    expect(staticRoutes()).toBe(retried);
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
