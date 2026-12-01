import { afterEach, describe, expect, it, vi } from 'vitest';
import { CoverageLayer } from '../src/components/CoverageLayer.tsx';
import { cellKey, TILE_ZOOM, type OsmIndex } from '../shared/tiles.ts';

const map = vi.hoisted(() => ({}));
const paintTile = vi.hoisted(() => ({
  current: undefined as ((coords: { x: number; y: number; z: number }) => unknown) | undefined,
}));

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: (setup: () => void) => setup(),
}));
vi.mock('react-leaflet', () => ({ useMap: () => map }));
vi.mock('leaflet', () => ({
  default: {
    GridLayer: {
      extend: (implementation: { createTile: NonNullable<typeof paintTile.current> }) => class {
        addTo() { paintTile.current = implementation.createTile.bind(this); }
        getTileSize() { return { x: 256, y: 256 }; }
      },
    },
  },
}));

const Z = 7;
const SHIFT = TILE_ZOOM - Z;
const BLOCK = 2 ** (SHIFT - 6);

function tileAt(lat: number, lng: number) {
  const [x, y] = cellKey(lat, lng).split('/').map(Number);
  return { x: x >> SHIFT, y: y >> SHIFT, z: Z };
}

function paint(tile: ReturnType<typeof tileAt>, cells: OsmIndex['cells']) {
  const fills: { x: number; y: number; alpha: number }[] = [];
  const ctx = {
    scale() {},
    createPattern() { return 'tratteggio'; },
    globalAlpha: 1,
    fillRect(x: number, y: number) { fills.push({ x, y, alpha: this.globalAlpha }); },
    beginPath() {}, moveTo() {}, lineTo() {}, stroke() {},
  };
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => ctx }) });
  vi.stubGlobal('window', { devicePixelRatio: 1 });
  CoverageLayer({ index: { source: 'Prova', fetchedAt: '', scope: 'full', zoom: TILE_ZOOM, cells }, dark: false });
  expect(paintTile.current).toBeTypeOf('function');
  paintTile.current?.(tile);
  return (i: number, j: number) => fills.filter((fill) => fill.x === i * 4 && fill.y === j * 4).map((fill) => fill.alpha);
}

function key(tile: ReturnType<typeof tileAt>, i: number, j: number, dx = 0, dy = 0) {
  return `${(tile.x << SHIFT) + i * BLOCK + dx}/${(tile.y << SHIFT) + j * BLOCK + dy}`;
}

afterEach(() => {
  paintTile.current = undefined;
  vi.unstubAllGlobals();
});

describe('tratteggio della copertura a bassa risoluzione', () => {
  it('distingue una cella presente con zero dati da un blocco senza file fuori area', () => {
    const tile = tileAt(38, 6);
    const alpha = paint(tile, { [key(tile, 0, 0)]: 0 });
    expect(alpha(0, 0)).toEqual([0.07, 1]);
    expect(alpha(0, 1)).toEqual([0.22]);
  });

  it('fa la media su tutte le celle del blocco, arrotonda in alto e non disegna quando i dati sono di più', () => {
    const tile = tileAt(43.7, 10.4);
    const alpha = paint(tile, {
      [key(tile, 0, 0, 1, 1)]: 196,
      [key(tile, 0, 1)]: 196,
      [key(tile, 0, 1, 1, 0)]: 1,
    });
    expect(alpha(0, 0)).toEqual([0.03, 1]); // Media di 49: dati pochi.
    expect(alpha(0, 1)).toEqual([]); // Media di 49,25, arrotondata a 50: più dati.
  });
});
