import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReportStore } from '../server/reports.ts';

const first = { lat: 43.7175, lng: 10.4005, description: 'Un gradino alto blocca il passaggio' };
const second = { ...first, description: 'Una macchina parcheggiata blocca il passaggio' };

function barrier() {
  let release = () => {};
  const ready = new Promise<void>((resolve) => { release = resolve; });
  return { ready, release };
}

describe('segnalazioni concorrenti', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openway-report-'));
    file = join(dir, 'reports.json');
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  it('conserva entrambi i primi invii distinti, anche con la cache vuota', async () => {
    const store = createReportStore(file);
    const bothArrived = barrier();
    let arrivals = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      if (++arrivals === 2) bothArrived.release();
      await bothArrived.ready;
      return new Response(null, { status: 503 });
    }));

    const created = await Promise.all([store.create(first, {}), store.create(second, {})]);
    const ids = created.map((report) => report.id).sort();
    expect((await store.all()).map((report) => report.id).sort()).toEqual(ids);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual(expect.arrayContaining(created));
  });

  it('rifiuta un invio duplicato anche se il primo è ancora in corso', async () => {
    const store = createReportStore(file);
    await store.all();
    const located = barrier();
    const fetchMock = vi.fn(async () => {
      await located.ready;
      return new Response(null, { status: 503 });
    });
    vi.stubGlobal('fetch', fetchMock);

    const pending = Promise.allSettled([store.create(first, {}), store.create({ ...first, lat: first.lat + 0.00001 }, {})]);
    await new Promise<void>((resolve) => setImmediate(resolve));
    located.release();

    const results = await pending;
    expect(results).toEqual([
      { status: 'fulfilled', value: expect.objectContaining({ description: first.description }) },
      { status: 'rejected', reason: expect.objectContaining({ status: 409 }) },
    ]);
    expect(await store.all()).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
