import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MapView } from '../src/components/MapView.tsx';
import { setLang } from '../src/i18n/index.ts';
import { it as stringsIt } from '../src/i18n/it.ts';
import { en as stringsEn } from '../src/i18n/en.ts';

const container = vi.hoisted(() => ({ setAttribute: vi.fn(), classList: { toggle: vi.fn() } }));
const map = vi.hoisted(() => ({
  getContainer: () => container,
  getBounds: () => ({ getSouth: () => 43, getWest: () => 10, getNorth: () => 44, getEast: () => 11 }),
  getZoom: () => 16,
}));

vi.mock('react', async (importOriginal) => ({
  ...await importOriginal<typeof import('react')>(),
  useEffect: (setup: () => void) => setup(),
}));
vi.mock('leaflet', () => ({ default: { divIcon: vi.fn() } }));
vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CircleMarker: () => null, Marker: () => null, Polyline: () => null, ZoomControl: () => null,
  useMap: () => map, useMapEvents: () => map,
}));
vi.mock('../src/components/BaseMap.tsx', () => ({ BaseMap: () => null }));

function render(pickMode: ComponentProps<typeof MapView>['pickMode']) {
  vi.stubGlobal('window', {
    matchMedia: () => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() }),
  });
  const layers = { known: true, possible: true, positive: true, info: false, places: false, reports: true };
  renderToStaticMarkup(<MapView features={[]} index={null} onView={vi.fn()} reports={[]} layers={layers}
    route={null} compareRoute={null} alerts={[]} onAlert={vi.fn()} from={null} to={null}
    reportPoint={null} userPos={null} pickMode={pickMode} selection={null} focus={null}
    onPick={vi.fn()} onSelect={vi.fn()} />);
}

afterEach(() => {
  setLang('it');
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('contenitore Leaflet della mappa principale', () => {
  it('imposta e rimuove la classe del cursore quando cambia la selezione', () => {
    render('to');
    expect(container.classList.toggle).toHaveBeenLastCalledWith('map--picking', true);
    render(null);
    expect(container.classList.toggle).toHaveBeenLastCalledWith('map--picking', false);
  });

  it('dà alla mappa un’etichetta nella lingua corrente', () => {
    render(null);
    expect(container.setAttribute).toHaveBeenCalledWith('role', 'region');
    expect(container.setAttribute).toHaveBeenCalledWith('aria-label', stringsIt.map.label);
    setLang('en');
    render(null);
    expect(container.setAttribute).toHaveBeenLastCalledWith('aria-label', stringsEn.map.label);
  });
});
