import { mkdir, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReportStore } from '../server/reports.ts';

const input = { lat: 43.7175, lng: 10.4005, description: 'Un gradino alto blocca il passaggio' };

describe('recupero dopo un errore di scrittura', () => {
  let dir: string;
  let file: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'openway-report-'));
    file = join(dir, 'reports.json');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(null, { status: 503 })));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await rm(dir, { recursive: true, force: true });
  });

  it('conserva la bozza, rimuove la foto incompleta e permette di riprovare l’invio', async () => {
    const store = createReportStore(file);
    const jpeg = Buffer.from([255, 216, 255, 217]);
    const { draftId } = await store.createDraft({ ...input, photo: `data:image/jpeg;base64,${jpeg.toString('base64')}` }, {});
    await mkdir(`${file}.tmp`);

    await expect(store.create({ ...input, draftId }, {})).rejects.toThrow();
    const failed = await store.all();
    const failedPhotos = await readdir(join(dir, 'photos'));
    await rm(`${file}.tmp`, { recursive: true });
    const created = await store.create({ ...input, draftId }, {});

    expect(failed).toEqual([]);
    expect(failedPhotos).toEqual([]);
    expect(created.hasPhoto).toBe(true);
    expect(await store.photo(created.id)).toEqual(jpeg);
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([created]);
  });

  it('lascia visibile lo stato salvato e può aggiornarlo dopo il ripristino', async () => {
    const store = createReportStore(file);
    const report = await store.create(input, {});
    await mkdir(`${file}.tmp`);

    await expect(store.setStatus(report.id, 'resolved')).rejects.toThrow();
    const [before] = await store.all();
    await rm(`${file}.tmp`, { recursive: true });
    const updated = await store.setStatus(report.id, 'resolved');

    expect(before.status).toBe('unverified');
    expect(updated.status).toBe('resolved');
    expect(JSON.parse(await readFile(file, 'utf8'))).toEqual([updated]);
  });
});
