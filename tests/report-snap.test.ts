import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { createReportStore } from '../server/reports.ts';

it('non usa per il calcolo una segnalazione bloccante quando la rete non ha agganci', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'openway-report-'));
  try {
    const fetchMock = vi.fn(async () => Response.json([{ edges: [] }]));
    vi.stubGlobal('fetch', fetchMock);
    const store = createReportStore(join(dir, 'reports.json'));
    const point = { lat: 43.7175, lng: 10.4005 };
    const report = await store.create({ ...point, description: 'Un gradino alto blocca il passaggio', blocking: true }, {});

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(report).toMatchObject({ ...point, snap: null, impact: 'unlocated' });
  } finally {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  }
});
