import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { writeLandingTiles } from '../server/tiles.ts';

it('pubblica integralmente celle demo e indice, altrove soltanto gli ostacoli noti sul percorso', async () => {
  const root = await mkdtemp(join(tmpdir(), 'openway-pages-'));
  const src = join(root, 'src');
  const dest = join(root, 'dest');
  try {
    const folder = join(src, '14/1');
    await mkdir(folder, { recursive: true });
    const index = JSON.stringify({ zoom: 14, scope: 'demo', cols: { 1: [[1, 4, 4, 2]] } }, null, 2);
    await writeFile(join(src, 'index.json'), index);
    const step = { id: 'way/1', scope: 'path', certainty: 'known_obstacle' };
    const place = { id: 'node/2', scope: 'place', certainty: 'known_obstacle' };
    const possible = { id: 'way/3', scope: 'path', certainty: 'possible_issue' };
    const full = JSON.stringify({ features: [step, place, possible] }, null, 2);
    await writeFile(join(folder, '1.json'), full);
    await writeFile(join(folder, '2.json'), full);
    await writeFile(join(folder, '3.json'), JSON.stringify({ features: [possible] }));

    const result = await writeLandingTiles(src, dest, new Set(['1/1']));
    expect(result.cells).toBe(2);
    expect(await readFile(join(dest, 'index.json'), 'utf8')).toBe(index);
    expect(await readFile(join(dest, '14/1/1.json'), 'utf8')).toBe(full);
    expect(JSON.parse(await readFile(join(dest, '14/1/2.json'), 'utf8'))).toEqual({ features: [step] });
    expect((await readdir(join(dest, '14/1'))).sort()).toEqual(['1.json', '2.json']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
