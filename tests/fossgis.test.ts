import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createQueue, fossgisFetch, fossgisQueue, GAP_MS, QueueBusy, QueueSkipped } from '../server/fossgis.ts';

describe('coda delle richieste ai server di routing: una al secondo', () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  /** Un compito che annota quando parte e finisce subito, oppure dopo `ms` millisecondi. */
  const task = (starts: [string, number][], name: string, ms = 0) => () => {
    starts.push([name, Date.now()]);
    return ms ? new Promise<string>((r) => setTimeout(() => r(name), ms)) : Promise.resolve(name);
  };
  const gaps = (starts: [string, number][]) => starts.slice(1).map(([, t], i) => t - starts[i][1]);

  it('il limite delle condizioni d\'uso è rispettato con un margine', () => {
    expect(GAP_MS).toBeGreaterThanOrEqual(1000);
    expect(fossgisQueue.gapMs).toBe(0); // solo nei test (tests/setup.ts)
  });

  it('tra due partenze passa almeno l\'intervallo, nell\'ordine di arrivo', async () => {
    const q = createQueue(1000);
    const starts: [string, number][] = [];
    const done = Promise.all(['a', 'b', 'c', 'd'].map((n) => q.run(task(starts, n))));
    expect(starts.map(([n]) => n)).toEqual(['a']); // la prima parte subito
    await vi.advanceTimersByTimeAsync(999);
    expect(starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await done).toEqual(['a', 'b', 'c', 'd']);
    expect(starts.map(([n]) => n)).toEqual(['a', 'b', 'c', 'd']);
    expect(gaps(starts)).toEqual([1000, 1000, 1000]);
  });

  it('l\'intervallo vale anche per chi arriva dopo, a coda vuota', async () => {
    const q = createQueue(1000);
    const starts: [string, number][] = [];
    await q.run(task(starts, 'a'));
    await vi.advanceTimersByTimeAsync(300);
    const b = q.run(task(starts, 'b'));
    await vi.advanceTimersByTimeAsync(699);
    expect(starts).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await b;
    expect(gaps(starts)).toEqual([1000]);
    // Passato l'intervallo, chi arriva parte subito.
    await vi.advanceTimersByTimeAsync(2500);
    await q.run(task(starts, 'c'));
    expect(gaps(starts)).toEqual([1000, 2500]);
  });

  it('conta la partenza, non la risposta: una richiesta lenta non sposta le altre', async () => {
    const q = createQueue(1000);
    const starts: [string, number][] = [];
    const done = Promise.all([q.run(task(starts, 'lenta', 2600)), q.run(task(starts, 'b')), q.run(task(starts, 'c'))]);
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(gaps(starts)).toEqual([1000, 1000]);
  });

  it('un errore arriva a chi ha chiesto e non ferma la coda', async () => {
    const q = createQueue(1000);
    const starts: [string, number][] = [];
    const t0 = Date.now();
    const failed = q.run(() => Promise.reject(new TypeError('fetch failed'))).catch((e) => e);
    const thrown = q.run(() => { throw new RangeError('subito'); }).catch((e) => e);
    const ok = q.run(task(starts, 'dopo'));
    await vi.advanceTimersByTimeAsync(2000);
    expect(await failed).toBeInstanceOf(TypeError);
    expect(await thrown).toBeInstanceOf(RangeError);
    expect(await ok).toBe('dopo');
    expect(starts[0][1] - t0).toBe(2000); // al terzo posto: due intervalli dopo la prima
  });

  it('coda troppo lunga: chi ha un\'attesa massima viene rifiutato subito, senza partire e senza occupare un posto', async () => {
    const q = createQueue(1000);
    const starts: [string, number][] = [];
    const first = [q.run(task(starts, 'a')), q.run(task(starts, 'b')), q.run(task(starts, 'c'))];
    expect(q.waitMs()).toBe(3000);
    const refused = await q.run(task(starts, 'rifiutata'), { maxWaitMs: 2999 }).catch((e) => e);
    expect(refused).toBeInstanceOf(QueueBusy);
    expect(q.waitMs()).toBe(3000);
    const accepted = q.run(task(starts, 'al limite'), { maxWaitMs: 3000 });
    // Senza attesa massima (le verifiche dei tratti) si entra comunque.
    const always = q.run(task(starts, 'verifica'));
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.all([...first, accepted, always]);
    expect(starts.map(([n]) => n)).toEqual(['a', 'b', 'c', 'al limite', 'verifica']);
    expect(gaps(starts)).toEqual([1000, 1000, 1000, 1000]);
  });

  it('una richiesta tolta dalla coda non parte e lascia il posto alla successiva', async () => {
    const q = createQueue(1000);
    const starts: [string, number][] = [];
    const skip = new AbortController();
    const a = q.run(task(starts, 'a'));
    const b = q.run(task(starts, 'b'), { skip: skip.signal }).catch((e) => e);
    const c = q.run(task(starts, 'c'));
    expect(q.waitMs()).toBe(3000);
    skip.abort();
    expect(await b).toBeInstanceOf(QueueSkipped);
    expect(q.waitMs()).toBe(2000); // chi arriva ora ha davanti solo «c»
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all([a, c]);
    expect(starts.map(([n]) => n)).toEqual(['a', 'c']);
    expect(gaps(starts)).toEqual([1000]);
    // Già tolta prima di entrare: non entra.
    expect(await q.run(task(starts, 'mai'), { skip: skip.signal }).catch((e) => e)).toBeInstanceOf(QueueSkipped);
    expect(starts).toHaveLength(2);
  });

  it('dopo la partenza la richiesta non si toglie più: la risposta arriva', async () => {
    const q = createQueue(1000);
    const starts: [string, number][] = [];
    const skip = new AbortController();
    const a = q.run(task(starts, 'a', 200), { skip: skip.signal });
    skip.abort();
    await vi.advanceTimersByTimeAsync(200);
    expect(await a).toBe('a');
  });
});

describe('fossgisFetch', () => {
  afterEach(() => { vi.unstubAllGlobals(); });

  it('il tempo massimo di risposta parte quando parte la richiesta, non quando entra in coda', async () => {
    fossgisQueue.gapMs = 120;
    // Risponde dopo `ms`, oppure fallisce quando scatta il tempo massimo: come il fetch vero.
    const answer = (ms: number) => (_url: string, init: RequestInit) => new Promise<Response>((resolve, reject) => {
      const t = setTimeout(() => resolve(new Response('ok')), ms);
      init.signal!.addEventListener('abort', () => { clearTimeout(t); reject(init.signal!.reason); });
    });
    const aborted: boolean[] = [];
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => { aborted.push(init.signal!.aborted); return answer(5)(url, init); }));
    // Tre richieste con 50 ms di tempo massimo: la terza resta in coda 240 ms, molto più del suo tempo massimo.
    const res = await Promise.all([1, 2, 3].map(() => fossgisFetch('https://valhalla1.openstreetmap.de/route', {}, { timeoutMs: 50 })));
    expect(res.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(aborted).toEqual([false, false, false]);

    // Un servizio che non risponde resta un errore: il tempo massimo scatta, contato dalla partenza.
    vi.stubGlobal('fetch', vi.fn(answer(10_000)));
    const t0 = Date.now();
    const err = await fossgisFetch('https://valhalla1.openstreetmap.de/route', {}, { timeoutMs: 50 }).catch((e) => e);
    expect(err.name).toBe('TimeoutError');
    expect(Date.now() - t0).toBeLessThan(1000);
  });
});
