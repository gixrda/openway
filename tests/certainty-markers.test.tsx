import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Certainty, OsmFeature } from '../shared/types.ts';
import { DetailPanel } from '../src/components/DetailPanel.tsx';
import { MapView } from '../src/components/MapView.tsx';

const divIcon = vi.hoisted(() => vi.fn());
vi.mock('leaflet', () => ({ default: { divIcon } }));
vi.mock('react-leaflet', () => ({
  MapContainer: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CircleMarker: () => null, Marker: () => null, Polyline: () => null, ZoomControl: () => null,
  useMap: vi.fn(), useMapEvents: vi.fn(),
}));
vi.mock('../src/components/BaseMap.tsx', () => ({ BaseMap: () => null }));

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('classi dei livelli di certezza in mappa e nel dettaglio', () => {
  it.each([
    ['known_obstacle', 'known'],
    ['possible_issue', 'possible'],
    ['positive_info', 'positive'],
    ['info', 'info'],
  ] satisfies [Certainty, string][])('mantiene la classe di %s', (certainty, cssClass) => {
    vi.stubGlobal('window', { matchMedia: () => ({ matches: false }) });
    const feature: OsmFeature = {
      id: 'node/1', kind: 'kerb', source: 'osm', scope: 'path', certainty,
      geometry: { type: 'point', coords: [43.7175, 10.4005] }, tags: { kerb: 'raised' },
    };
    const selection = { type: 'feature', feature } as const;
    const layers = { known: true, possible: true, positive: true, info: true, places: true, reports: true };
    renderToStaticMarkup(<MapView features={[feature]} index={null} onView={vi.fn()} reports={[]} layers={layers}
      route={null} compareRoute={null} alerts={[]} onAlert={vi.fn()} from={null} to={null}
      reportPoint={null} userPos={null} pickMode={null} selection={selection} focus={null}
      onPick={vi.fn()} onSelect={vi.fn()} />);
    expect(divIcon).toHaveBeenCalledWith(expect.objectContaining({ html: expect.stringContaining(`class="mk mk--${cssClass} is-selected"`) }));

    const detail = renderToStaticMarkup(<DetailPanel selection={selection} status={null} onClose={vi.fn()} onUpdated={vi.fn()} />);
    expect(detail).toContain(`class="mk mk--${cssClass} mk--inline"`);
  });
});
