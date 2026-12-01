import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LatLngTuple } from '../shared/types.ts';
import { fossgisQueue } from '../server/fossgis.ts';
import { getFootRoute, getRoute } from '../server/routing.ts';
import { classifyEdges, compareTrace, decodePolyline6, NOT_VERIFIABLE, tracedWayIds } from '../server/safety.ts';
import { RULES } from '../shared/rules.ts';
import { routeAlerts } from '../src/lib/alerts.ts';
import { analyzeRoute } from '../src/lib/analysis.ts';

afterEach(() => vi.unstubAllGlobals());

function encodePolyline6(coords: LatLngTuple[]): string {
  let out = '', pLat = 0, pLng = 0;
  const enc = (v: number) => {
    let n = v < 0 ? ~(v << 1) : v << 1, s = '';
    while (n >= 0x20) { s += String.fromCharCode((0x20 | (n & 0x1f)) + 63); n >>= 5; }
    return s + String.fromCharCode(n + 63);
  };
  for (const [lat, lng] of coords) {
    const [a, b] = [Math.round(lat * 1e6), Math.round(lng * 1e6)];
    out += enc(a - pLat) + enc(b - pLng);
    [pLat, pLng] = [a, b];
  }
  return out;
}

/** side: il tratto è stato riconosciuto sulla via parallela, a `side` metri dal percorso, tra gli stessi due incroci. */
type E = { use: string; road_class?: string; sidewalk?: string; m: number; name?: string; way?: number; side?: number };

/** Un candidato: percorso con geometria propria e i tratti che trace_attributes vi riconoscerebbe. */
function candidate(id: number, distanceM: number, edges: E[]) {
  const coords: LatLngTuple[] = edges.map((_, i) => [43.71 + id / 1000, 10.40 + i / 10_000]);
  coords.push([43.71 + id / 1000, 10.40 + edges.length / 10_000]);
  return { id, distanceM, coords, edges };
}

/**
 * Simula Valhalla: /route restituisce i candidati, /trace_attributes i tratti del candidato ricevuto.
 * traceEdges: il riconoscimento si ferma dopo i primi n tratti.
 */
function mockValhalla(cands: ReturnType<typeof candidate>[], opts: { traceDown?: boolean; traceShiftLat?: number; traceEdges?: number } = {}) {
  const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
    const body = JSON.parse(init!.body as string);
    if (url.endsWith('/route')) {
      return Response.json({ code: 'Ok', routes: cands.map((c) => ({ distance: c.distanceM, duration: c.distanceM, geometry: { coordinates: c.coords.map(([a, b]) => [b, a]) } })) });
    }
    if (opts.traceDown) return new Response('down', { status: 503 });
    const c = cands.find((x) => Math.abs(x.coords[0][0] - body.shape[0].lat) < 1e-9)!;
    // traceShiftLat: Valhalla ha agganciato tutto il percorso alla via parallela invece di seguirlo.
    const at = ([lat, lng]: LatLngTuple, side = 0): LatLngTuple => [lat + (opts.traceShiftLat ?? 0) + side / 110_540, lng];
    const shape = [at(c.coords[0])];
    const edges = c.edges.slice(0, opts.traceEdges ?? c.edges.length).map((e, i) => {
      const begin = shape.length - 1;
      if (e.side) shape.push(at(c.coords[i], e.side), at(c.coords[i + 1], e.side));
      shape.push(at(c.coords[i + 1]));
      return {
        use: e.use, road_class: e.road_class ?? 'service_other', sidewalk: e.sidewalk ?? 'none', length: e.m / 1000,
        ...(e.name ? { names: [e.name] } : {}), ...(e.way ? { way_id: e.way } : {}), begin_shape_index: begin, end_shape_index: shape.length - 1,
      };
    });
    return Response.json({ shape: encodePolyline6(shape), edges });
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

const A = { lat: 43.71, lng: 10.4 }, B = { lat: 43.72, lng: 10.41 };
const footway = (m: number): E => ({ use: 'footway', m });

describe('routing sicuro: casi richiesti', () => {
  it('destinazione raggiungibile su marciapiedi mappati: percorso verificabile', async () => {
    mockValhalla([candidate(0, 300, [footway(150), { use: 'road', road_class: 'residential', sidewalk: 'both', m: 100 }, { use: 'pedestrian_crossing', m: 10 }, footway(40)])]);
    const r = await getRoute(A, B, {});
    expect(r.safety).toMatchObject({ checked: true, verifiable: true, carriagewayM: 0, pedestrianM: 200, sidewalkM: 100, segments: [] });
    expect(r.safety!.choice).toBeUndefined();
  });

  it('una strada non percorribile a piedi in sicurezza fa scegliere un\'alternativa, con spiegazione', async () => {
    mockValhalla([
      candidate(0, 300, [footway(50), { use: 'road', road_class: 'tertiary', m: 150, name: 'Via Crispi' }, footway(100)]),
      candidate(1, 420, [footway(420)]),
    ]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(420);
    expect(r.safety).toMatchObject({ verifiable: true, alternatives: 2 });
    expect(r.safety!.choice).toBe('Abbiamo scelto un percorso più lungo di 120 m perché il più breve passa in una strada trafficata senza marciapiede.');
  });

  it('strada senza percorso pedonale noto: non è presentata come verificabile e i tratti sono indicati', async () => {
    mockValhalla([candidate(0, 250, [footway(40), { use: 'road', road_class: 'residential', m: 120, name: 'Via Santa Maria' }, { use: 'road', road_class: 'residential', m: 90, name: 'Via Santa Maria' }])]);
    const r = await getRoute(A, B, {});
    expect(r.safety).toMatchObject({ checked: true, verifiable: false, carriagewayM: 210 });
    // tratti consecutivi della stessa via uniti in un unico segmento da evidenziare
    expect(r.safety!.segments).toEqual([expect.objectContaining({ kind: 'carriageway', name: 'Via Santa Maria', lengthM: 210 })]);
    expect(r.safety!.segments[0].coords).toHaveLength(3);
  });

  it('percorso con scale: scartato per chi usa la sedia a rotelle', async () => {
    mockValhalla([candidate(0, 150, [footway(60), { use: 'steps', m: 8 }, footway(80)]), candidate(1, 290, [footway(290)])]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(290);
    expect(r.safety!.choice).toMatch(/perché il più breve passa da scale/);
  });

  it('nessuna alternativa accettabile: comunica il limite invece di proporre un itinerario', async () => {
    mockValhalla([
      candidate(0, 300, [{ use: 'road', road_class: 'primary', m: 300 }]),
      candidate(1, 350, [footway(100), { use: 'road', road_class: 'secondary', m: 250 }]),
    ]);
    const err = await getRoute(A, B, {}).catch((e) => e);
    expect(err.status).toBe(422);
    expect(err.message).toContain(NOT_VERIFIABLE);
  });
});

describe('routing sicuro: casi limite', () => {
  it('preferisce meno carreggiata, ma non a costo di deviazioni sproporzionate', async () => {
    // Caso reale Via Sant'Antonio → Cottolengo: 150 m di carreggiata vs 29 m con 190 m in più
    mockValhalla([
      candidate(0, 295, [footway(73), { use: 'road', road_class: 'residential', m: 150 }, { use: 'road', road_class: 'residential', sidewalk: 'both', m: 72 }]),
      candidate(1, 485, [footway(233), { use: 'road', road_class: 'residential', m: 29 }, { use: 'road', road_class: 'residential', sidewalk: 'both', m: 223 }]),
      candidate(2, 1500, [footway(1500)]),
    ]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(485);
    expect(r.safety!.choice).toBe('Abbiamo scelto un percorso più lungo di 190 m per evitare 120 m di strada senza marciapiede.');
  });

  it('i brevi tratti di collegamento ai punti scelti non contano come carreggiata', async () => {
    mockValhalla([candidate(0, 230, [{ use: 'road', road_class: 'residential', m: 9 }, footway(201), { use: 'road', road_class: 'residential', m: 15 }])]);
    expect((await getRoute(A, B, {})).safety).toMatchObject({ verifiable: true, carriagewayM: 0 });
  });

  it('ignora frammenti di carreggiata di pochi centimetri dovuti all\'aggancio alla rete', async () => {
    mockValhalla([candidate(0, 230, [footway(100), { use: 'road', road_class: 'residential', m: 0.4 }, footway(100)])]);
    expect((await getRoute(A, B, {})).safety).toMatchObject({ verifiable: true, segments: [] });
  });

  it('un breve tratto di carreggiata a metà percorso resta non verificato', async () => {
    mockValhalla([candidate(0, 230, [footway(100), { use: 'road', road_class: 'residential', m: 9 }, footway(100)])]);
    expect((await getRoute(A, B, {})).safety).toMatchObject({ verifiable: false, carriagewayM: 9 });
  });

  it('se la verifica dei tratti non è disponibile il percorso è marcato come non verificato', async () => {
    mockValhalla([candidate(0, 300, [footway(300)])], { traceDown: true });
    expect((await getRoute(A, B, {})).safety).toMatchObject({ checked: false, verifiable: false });
  });

  it('chiede le alternative a Valhalla', async () => {
    const f = mockValhalla([candidate(0, 300, [footway(300)])]);
    await getRoute(A, B, {});
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).alternates).toBe(2);
  });
});

describe('marciapiedi e vie pedonali prima della carreggiata', () => {
  const pedestrianOptions = (f: ReturnType<typeof mockValhalla>) =>
    JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).costing_options.pedestrian;

  it('per la sedia a rotelle chiede a Valhalla di far costare la metà marciapiedi e vie pedonali', async () => {
    const f = mockValhalla([candidate(0, 300, [footway(300)])]);
    await getRoute(A, B, {});
    expect((f.mock.calls[0] as unknown as [string])[0]).toMatch(/\/route$/);
    // A 0,7 Roma Termini → Colosseo resta "tutti i percorsi scartati"; a 0,6 e a 0,5 no (misura dal vivo dell'1/12/2026).
    expect(pedestrianOptions(f)).toMatchObject({ type: 'wheelchair', sidewalk_factor: 0.5, walkway_factor: 0.5 });
  });

  it('i due fattori hanno lo stesso valore: con il solo sidewalk_factor un percorso accettato diventava "tutti scartati"', async () => {
    const f = mockValhalla([candidate(0, 300, [footway(300)])]);
    await getRoute(A, B, {});
    const { sidewalk_factor, walkway_factor } = pedestrianOptions(f);
    expect(sidewalk_factor).toBe(walkway_factor);
    // Valhalla accetta fattori tra 0,1 e 100000; fuori intervallo torna al valore di base (1) con un avviso.
    expect(sidewalk_factor).toBeGreaterThanOrEqual(0.1);
    expect(sidewalk_factor).toBeLessThan(1);
  });

  it('le preferenze restano anche quando si escludono le aree degli ostacoli segnalati', async () => {
    const f = mockValhalla([candidate(0, 400, [footway(400)])]);
    await getRoute(A, B, {}, [{ lat: 43.715, lng: 10.401 }]);
    expect(JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string).exclude_polygons).toHaveLength(1);
    expect(pedestrianOptions(f)).toMatchObject({ sidewalk_factor: 0.5, walkway_factor: 0.5, step_penalty: 43_200 });
  });

  it('il percorso a piedi di confronto resta quello standard, senza preferenze aggiunte', async () => {
    const f = mockValhalla([candidate(0, 300, [footway(300)])]);
    await getFootRoute(A, B);
    expect(pedestrianOptions(f)).toEqual({ type: 'foot' });
  });
});

// Con le preferenze il primo candidato di Valhalla è il meno costoso, non per forza il più corto (misurato a Firenze).
describe('il primo candidato non è più sempre il più breve', () => {
  it('se un\'alternativa altrettanto pulita è più corta la sceglie, senza inventare un motivo', async () => {
    mockValhalla([candidate(0, 1565, [footway(1565)]), candidate(1, 1555, [footway(1555)])]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(1555);
    expect(r.safety).toMatchObject({ verifiable: true, alternatives: 2 });
    expect(r.safety!.choice).toBeUndefined();
  });

  it('"il più breve" della spiegazione è il candidato più corto, non il primo della lista', async () => {
    mockValhalla([
      candidate(0, 485, [footway(456), { use: 'road', road_class: 'residential', m: 29 }]),
      candidate(1, 295, [footway(145), { use: 'road', road_class: 'residential', m: 150 }]),
    ]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(485);
    expect(r.safety!.choice).toBe('Abbiamo scelto un percorso più lungo di 190 m per evitare 120 m di strada senza marciapiede.');
  });

  it('se il più corto è scartato lo dice, anche quando non è il primo della lista', async () => {
    mockValhalla([
      candidate(0, 420, [footway(420)]),
      candidate(1, 300, [footway(50), { use: 'road', road_class: 'tertiary', m: 150, name: 'Via Crispi' }, footway(100)]),
    ]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(420);
    expect(r.safety!.choice).toBe('Abbiamo scelto un percorso più lungo di 120 m perché il più breve passa in una strada trafficata senza marciapiede.');
  });

  it('se il primo è il migliore e un altro è solo più corto ma con più carreggiata, resta il primo e lo spiega', async () => {
    mockValhalla([
      candidate(0, 1000, [footway(1000)]),
      candidate(1, 960, [footway(900), { use: 'road', road_class: 'residential', m: 60 }]),
    ]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(1000);
    expect(r.safety!.choice).toBe('Abbiamo scelto un percorso più lungo di 40 m per evitare 60 m di strada senza marciapiede.');
  });
});

describe('ostacoli bloccanti segnalati', () => {
  const OBST = { lat: 43.715, lng: 10.401 };

  it('esclude una piccola area attorno all\'ostacolo e lo dichiara solo se il nuovo percorso non ci passa', async () => {
    const f = mockValhalla([candidate(0, 400, [footway(400)])]);
    const r = await getRoute(A, B, {}, [OBST]);
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.exclude_polygons).toHaveLength(1);
    const ring = body.exclude_polygons[0] as [number, number][];
    expect(ring[0]).toEqual(ring[4]); // anello chiuso, in [lng, lat]
    expect((ring[2][1] - ring[0][1]) * 110_540).toBeCloseTo(2 * RULES.AVOID_HALF_M, 0);
    expect(r).toMatchObject({ avoidedBlocking: 1 });
    expect(r.avoidFailed).toBeUndefined();
  });

  it('se nessun percorso evita l\'ostacolo, ricalcola senza escluderlo e lo dichiara', async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const body = JSON.parse(init!.body as string);
      if (url.endsWith('/route')) {
        bodies.push(body);
        if (body.exclude_polygons) return Response.json({ code: 'NoRoute', message: 'Impossible route' }, { status: 400 });
        return Response.json({ code: 'Ok', routes: [{ distance: 300, duration: 300, geometry: { coordinates: [[10.4, 43.71], [10.41, 43.72]] } }] });
      }
      return new Response('', { status: 503 });
    }));
    const r = await getRoute(A, B, {}, [OBST]);
    expect(bodies.map((b) => Boolean(b.exclude_polygons))).toEqual([true, false]);
    expect(r).toMatchObject({ avoidFailed: true, distanceM: 300 });
    expect(r.avoidedBlocking).toBeUndefined();
  });
});

describe('verifica dopo il ricalcolo', () => {
  it('5. se il nuovo percorso passa ancora dall\'ostacolo non lo dichiara evitato', async () => {
    // il servizio restituisce un percorso che attraversa comunque il punto dell'ostacolo
    const through = candidate(0, 300, [footway(300)]);
    mockValhalla([through]);
    const onRoute = { lat: through.coords[1][0], lng: through.coords[1][1] };
    const r = await getRoute(A, B, {}, [onRoute]);
    expect(r).toMatchObject({ avoidFailed: true, avoidedBlocking: 0 });
  });

  it('7. più ostacoli: tutti esclusi e verificati uno per uno', async () => {
    const c = candidate(0, 300, [footway(300)]);
    const f = mockValhalla([c]);
    const away = { lat: 43.75, lng: 10.45 };
    const r = await getRoute(A, B, {}, [away, { ...away, lat: 43.751 }, { lat: c.coords[1][0], lng: c.coords[1][1] }]);
    const body = JSON.parse((f.mock.calls[0] as unknown as [string, RequestInit])[1].body as string);
    expect(body.exclude_polygons).toHaveLength(3);
    expect(r).toMatchObject({ avoidedBlocking: 2, avoidFailed: true });
  });
});

describe('decodePolyline6 / classifyEdges', () => {
  it('decodifica la geometria di Valhalla', () => {
    const pts: LatLngTuple[] = [[43.714812, 10.395901], [43.7201, 10.405]];
    expect(decodePolyline6(encodePolyline6(pts))).toEqual(pts);
  });

  it('distingue strade principali e carreggiata', () => {
    const s = classifyEdges([
      { use: 'footway', length: 0.05, begin_shape_index: 0, end_shape_index: 1 },
      { use: 'road', road_class: 'residential', sidewalk: 'none', length: 0.04, begin_shape_index: 1, end_shape_index: 2 },
      { use: 'road', road_class: 'secondary', sidewalk: 'none', length: 0.03, begin_shape_index: 2, end_shape_index: 3 },
      { use: 'footway', length: 0.05, begin_shape_index: 3, end_shape_index: 4 },
    ], [[0, 0], [0, 1], [0, 2], [0, 3], [0, 4]]);
    expect(s.segments.map((x) => x.kind)).toEqual(['carriageway', 'main_road']);
    expect(s.carriagewayM).toBe(70);
  });
});

describe('id delle way percorse', () => {
  const edges: E[] = [{ ...footway(100), way: 11 }, { use: 'pedestrian_crossing', m: 8, way: 12 }, { ...footway(60), way: 11 }];

  it('accompagnano il percorso quando la geometria riconosciuta coincide con la sua', async () => {
    const fetchMock = mockValhalla([candidate(0, 168, edges)]);
    const r = await getRoute(A, B, {});
    expect(r.safety!.wayIds).toEqual([11, 12]);
    const trace = fetchMock.mock.calls.find(([url]) => url.endsWith('/trace_attributes'))!;
    expect(JSON.parse(trace[1]!.body as string).filters.attributes).toContain('edge.way_id');
  });

  it('mancano se la geometria riconosciuta si scosta dal percorso: la via potrebbe essere quella accanto', async () => {
    mockValhalla([candidate(0, 168, [edges[0], { ...edges[1], side: 5 }, edges[2]])]);
    const r = await getRoute(A, B, {});
    expect(r.safety).toMatchObject({ checked: true, pedestrianM: 160 });
    expect(r.safety!.wayIds).toBeUndefined();
  });

  it('se nessun tratto riconosciuto sta sul percorso è come non aver verificato', async () => {
    mockValhalla([candidate(0, 168, edges)], { traceShiftLat: 0.00005 }); // tutto ~5,5 m di fianco
    const r = await getRoute(A, B, {});
    expect(r.safety).toMatchObject({ checked: false, verifiable: false, pedestrianM: 0, segments: [] });
    expect(r.safety!.wayIds).toBeUndefined();
  });

  it('mancano se anche un solo tratto è senza id, e se la verifica non risponde', async () => {
    mockValhalla([candidate(0, 168, [...edges, footway(20)])]);
    expect((await getRoute(A, B, {})).safety!.wayIds).toBeUndefined();
    mockValhalla([candidate(0, 168, edges)], { traceDown: true });
    expect((await getRoute(A, B, {})).safety).toMatchObject({ checked: false });
  });

  it('tracedWayIds tollera lo scarto di arrotondamento ma non un tratto in più o in meno', () => {
    const coords: LatLngTuple[] = [[43.71, 10.4], [43.71, 10.401], [43.711, 10.401]];
    const e = [{ way_id: 5 }, { way_id: 5 }, { way_id: 7 }];
    expect(tracedWayIds(e, coords.map(([lat, lng]): LatLngTuple => [lat + 0.000001, lng]), coords)).toEqual([5, 7]);
    expect(tracedWayIds(e, coords.slice(0, 2), coords)).toBeUndefined();
    expect(tracedWayIds(e, [...coords, [43.711, 10.402]], coords)).toBeUndefined();
    expect(tracedWayIds(e, [], coords)).toBeUndefined();
  });
});

describe('la verifica segue il percorso restituito', () => {
  const body = (f: ReturnType<typeof mockValhalla>) => JSON.parse(f.mock.calls.find(([url]) => url.endsWith('/trace_attributes'))![1]!.body as string);
  // Caso reale Firenze Santa Croce → Santa Maria Novella (1/12/2026): il percorso segue i marciapiedi, ma Valhalla
  // aveva riconosciuto la carreggiata parallela (Via della Spada, Via del Sole) e la verifica segnalava "strada senza marciapiede".
  const spada: E = { use: 'road', road_class: 'residential', m: 62, name: 'Via della Spada', side: 5 };

  it('chiede a Valhalla di usare ogni punto del percorso quando non riesce a seguirlo tratto per tratto', async () => {
    const f = mockValhalla([candidate(0, 300, [footway(300)])]);
    await getRoute(A, B, {});
    // Senza questa opzione l'aggancio salta i punti a meno di 10 m dal precedente e finisce sulla via parallela.
    expect(body(f)).toMatchObject({ shape_match: 'walk_or_snap', trace_options: { interpolation_distance: 0 } });
  });

  it('una via riconosciuta accanto al percorso non diventa un tipo di strada: quel tratto è non verificato', async () => {
    const c = candidate(0, 222, [footway(100), spada, footway(60)]);
    mockValhalla([c]);
    const s = (await getRoute(A, B, {})).safety!;
    expect(s).toMatchObject({ checked: true, verifiable: false, pedestrianM: 160, carriagewayM: 0, unverifiedM: 8 });
    // Un solo segmento, senza il nome della via sbagliata e disegnato sul percorso, non sulla via accanto.
    expect(s.segments).toEqual([{ kind: 'unverified', lengthM: 8, coords: [c.coords[1], c.coords[2]] }]);
  });

  it('un marciapiede riconosciuto accanto al percorso non conta come verificato', async () => {
    // Caso reale Bologna stazione → Piazza Maggiore: 53 m dati per pedonali erano di un'altra via.
    mockValhalla([candidate(0, 210, [footway(100), { use: 'footway', m: 50, side: 5 }, footway(60)])]);
    const s = (await getRoute(A, B, {})).safety!;
    expect(s).toMatchObject({ verifiable: false, pedestrianM: 160, unverifiedM: 8 });
    expect(s.segments.map((x) => x.kind)).toEqual(['unverified']);
  });

  it('una strada trafficata riconosciuta accanto al percorso non lo fa scartare, ma non è presentato come verificabile', async () => {
    mockValhalla([candidate(0, 260, [footway(100), { use: 'road', road_class: 'primary', m: 100, side: 6 }, footway(60)])]);
    const s = (await getRoute(A, B, {})).safety!;
    expect(s.verifiable).toBe(false);
    expect(s.segments.map((x) => x.kind)).toEqual(['unverified']);
  });

  it('i pericoli sui tratti seguiti restano: scale vere e un tratto non verificato, percorso scartato', async () => {
    const withSteps = candidate(0, 150, [footway(60), { use: 'steps', m: 8 }, spada]);
    mockValhalla([withSteps]);
    expect((await getRoute(A, B, {}).catch((e) => e)).status).toBe(422);
    mockValhalla([withSteps, candidate(1, 290, [footway(290)])]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(290);
    expect(r.safety!.choice).toMatch(/perché il più breve passa da scale/);
  });

  it('se il riconoscimento si ferma prima dell\'arrivo, il resto del percorso è non verificato', async () => {
    const c = candidate(0, 250, [footway(100), { use: 'road', road_class: 'residential', m: 90, name: 'Via Santa Maria' }, footway(60)]);
    mockValhalla([c], { traceEdges: 2 });
    const s = (await getRoute(A, B, {})).safety!;
    // Il tratto in carreggiata, seguito fino in fondo, resta segnalato; l'ultimo pezzo non ha un tipo.
    expect(s).toMatchObject({ pedestrianM: 100, carriagewayM: 90, unverifiedM: 8 });
    expect(s.segments).toEqual([
      expect.objectContaining({ kind: 'carriageway', name: 'Via Santa Maria', lengthM: 90 }),
      { kind: 'unverified', lengthM: 8, coords: [c.coords[2], c.coords[3]] },
    ]);
  });

  it('tra due alternative preferisce quella verificata per intero, senza dichiarare una carreggiata evitata', async () => {
    mockValhalla([candidate(0, 300, [footway(238), spada]), candidate(1, 312, [footway(312)])]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(312);
    expect(r.safety).toMatchObject({ verifiable: true, alternatives: 2 });
    expect(r.safety!.choice).toBe('Abbiamo scelto un percorso più lungo di 10 m perché in una parte del più breve non siamo riusciti a controllare il tipo di strada.');
  });

  it('ma non a costo di una deviazione sproporzionata: resta il percorso con il tratto non verificato', async () => {
    mockValhalla([candidate(0, 300, [footway(238), spada]), candidate(1, 900, [footway(900)])]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(300);
    expect(r.safety).toMatchObject({ verifiable: false, unverifiedM: 8 });
  });
});

describe('tratto non verificato nell\'interfaccia', () => {
  it('è un punto di attenzione a sé: non dice "strada senza marciapiede" e non nomina una via', async () => {
    mockValhalla([candidate(0, 222, [footway(100), { use: 'road', road_class: 'residential', m: 62, name: 'Via della Spada', side: 5 }, footway(60)])]);
    const route = await getRoute(A, B, {});
    const alerts = routeAlerts(route, analyzeRoute(route.coords, [], []));
    expect(alerts).toHaveLength(1);
    expect(alerts[0]).toMatchObject({ kind: 'road', title: 'Tratto non controllato', detail: 'Per 10 m non siamo riusciti a controllare il tipo di strada: guarda la mappa' }); // 8 m, arrotondati come nel pannello
    expect(alerts[0].focus).toEqual(route.safety!.segments[0].coords);
  });
});

describe('compareTrace', () => {
  const route: LatLngTuple[] = [[43.71, 10.4], [43.71, 10.4005], [43.71, 10.401]]; // due segmenti di ~40 m
  const edge = (begin: number, end: number) => ({ begin_shape_index: begin, end_shape_index: end });

  it('stessa geometria: tutti i tratti valgono e non resta nulla di scoperto', () => {
    expect(compareTrace([edge(0, 1), edge(1, 2)], route, route)).toEqual({ off: new Set(), gaps: [] });
    // anche con lo scarto di arrotondamento delle coordinate e con un vertice in più sulla stessa linea
    const shape: LatLngTuple[] = [[43.710001, 10.4], [43.710001, 10.40025], [43.71, 10.4005], [43.71, 10.401]];
    expect(compareTrace([edge(0, 2), edge(2, 3)], shape, route)).toEqual({ off: new Set(), gaps: [] });
  });

  it('un tratto dritto tra due punti del percorso non vale se il percorso tra quei punti passa altrove', () => {
    // Il percorso fa una deviazione di ~11 m; Valhalla ha riconosciuto la via dritta che unisce gli stessi incroci.
    const detour: LatLngTuple[] = [route[0], [43.7101, 10.4001], [43.7101, 10.4004], route[1], route[2]];
    const { off, gaps } = compareTrace([edge(0, 1), edge(1, 2)], route, detour);
    expect([...off]).toEqual([0]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].coords).toEqual(detour.slice(0, 4));
    expect(gaps[0].lengthM).toBeGreaterThan(40);
  });

  it('il tratto scoperto arriva fino ai punti coperti più vicini, lungo la geometria del percorso', () => {
    // Riconosciuti solo i primi 40 m: il secondo segmento resta scoperto per intero, il primo tratto resta valido.
    const { off, gaps } = compareTrace([edge(0, 1)], route.slice(0, 2), route);
    expect(off.size).toBe(0);
    expect(gaps).toHaveLength(1);
    expect(gaps[0].coords).toEqual([route[1], route[2]]);
    expect(gaps[0].lengthM).toBeCloseTo(40.2, 0);
  });
});

// Le verifiche partono una al secondo (server/fossgis.ts): quelle che non possono cambiare la scelta non partono.
describe('verifiche in coda: si tolgono solo quelle di candidati che non possono più essere scelti', () => {
  const traces = (f: ReturnType<typeof mockValhalla>) => f.mock.calls.filter(([url]) => url.endsWith('/trace_attributes')).length;
  const road = (m: number): E => ({ use: 'road', road_class: 'residential', m });
  // Un intervallo vero, anche se breve: l'esito di una verifica deve arrivare prima che parta la successiva, come succede
  // con un secondo di intervallo e risposte da decimi di secondo.
  beforeEach(() => { fossgisQueue.gapMs = 80; });

  it('il primo è tutto pedonale e gli altri sono più lunghi: basta una verifica', async () => {
    const f = mockValhalla([candidate(0, 300, [footway(300)]), candidate(1, 420, [footway(420)]), candidate(2, 500, [footway(500)])]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(300);
    expect(r.safety).toMatchObject({ checked: true, verifiable: true, alternatives: 1 });
    expect(traces(f)).toBe(1);
  });

  it('un\'alternativa che potrebbe ancora essere scelta viene verificata, quella troppo lunga no', async () => {
    // Come nel caso reale Via Sant'Antonio → Cottolengo: per battere il primo (150 m di carreggiata) la terza dovrebbe
    // essere più corta di 595 m.
    const f = mockValhalla([
      candidate(0, 295, [footway(73), road(150), footway(72)]),
      candidate(1, 485, [footway(233), road(29), footway(223)]),
      candidate(2, 1500, [footway(1500)]),
    ]);
    const r = await getRoute(A, B, {});
    expect(r.distanceM).toBe(485);
    expect(r.safety!.choice).toBe('Abbiamo scelto un percorso più lungo di 190 m per evitare 120 m di strada senza marciapiede.');
    expect(traces(f)).toBe(2);
  });

  it('un candidato scartato non fa togliere nessuna verifica', async () => {
    const main: E = { use: 'road', road_class: 'tertiary', m: 150 };
    const f = mockValhalla([candidate(0, 300, [footway(50), main, footway(100)]), candidate(1, 420, [footway(420)]), candidate(2, 430, [footway(430)])]);
    expect((await getRoute(A, B, {})).distanceM).toBe(420);
    expect(traces(f)).toBe(2); // la terza cade solo dopo che la seconda è stata accettata

    const g = mockValhalla([0, 1, 2].map((id) => candidate(id, 300 + id * 500, [footway(50), main, footway(100)])));
    expect((await getRoute(A, B, {}).catch((e) => e)).status).toBe(422);
    expect(traces(g)).toBe(3);
  });

  it('se la verifica non risponde si provano tutti i candidati', async () => {
    const f = mockValhalla([candidate(0, 300, [footway(300)]), candidate(1, 900, [footway(900)]), candidate(2, 950, [footway(950)])], { traceDown: true });
    expect((await getRoute(A, B, {})).safety).toMatchObject({ checked: false, alternatives: 3 });
    expect(traces(f)).toBe(3);
  });

  it('la scelta è la stessa che si farebbe verificandoli tutti (120 casi, risposte in ordine qualsiasi)', async () => {
    fossgisQueue.gapMs = 4;
    let seed = 20261201;
    const rnd = (n: number) => { // mulberry32: stessi casi a ogni esecuzione
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    let asked = 0, possible = 0;
    for (let n = 0; n < 120; n++) {
      // Lunghezze e carreggiata su pochi valori, così capitano anche i pareggi.
      const specs = Array.from({ length: 1 + rnd(3) }, () => ({ d: 200 + 20 * rnd(12), carr: [0, 0, 10, 40, 110][rnd(5)], bad: rnd(5) === 0 }));
      const cands = specs.map((s, id) => candidate(id, s.d, [
        footway(60),
        ...(s.bad ? [{ use: rnd(2) ? 'steps' : 'road', road_class: 'secondary', m: 30 }] : s.carr ? [road(s.carr)] : []),
        footway(60),
      ]));
      const f = mockValhalla(cands);
      // Una risposta su quattro arriva in ritardo, dopo la partenza della verifica successiva: l'ordine di arrivo non è quello della lista.
      const delays = cands.map(() => (rnd(4) ? 0 : 10));
      vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
        const res = await f(url, init);
        const i = cands.findIndex((c) => Math.abs(c.coords[0][0] - (JSON.parse(init.body as string).shape?.[0].lat ?? NaN)) < 1e-9);
        if (i >= 0 && delays[i]) await new Promise((r) => setTimeout(r, delays[i]));
        return res;
      });
      // Riferimento: tutti verificati, punteggio = carreggiata + metà della lunghezza, a parità il primo della lista.
      const all = specs.map((s, id) => ({ ...s, id }));
      const ok = all.filter((s) => !s.bad);
      const expected = ok.length ? ok.reduce((x, y) => (y.carr + y.d / 2 < x.carr + x.d / 2 ? y : x)) : null;
      const r = await getRoute(A, B, {}).catch((e) => e);
      if (!expected) expect(r.status, JSON.stringify(specs)).toBe(422);
      else {
        expect(r.coords, JSON.stringify(specs)).toEqual(cands[expected.id].coords);
        expect(r.safety.carriagewayM, JSON.stringify(specs)).toBe(expected.carr);
        // Anche la spiegazione è la stessa: "il più breve" è il più corto di tutti i candidati, verificato o no.
        const shortest = all.reduce((x, y) => (y.d < x.d ? y : x));
        const why = expected.id === shortest.id ? null : shortest.bad ? 'perché il più breve passa' : shortest.carr > expected.carr ? 'per evitare' : null;
        if (why) expect(r.safety.choice, JSON.stringify(specs)).toContain(why);
        else expect(r.safety.choice, JSON.stringify(specs)).toBeUndefined();
      }
      asked += traces(f); possible += cands.length;
    }
    // Il confronto vale qualcosa solo se una parte delle verifiche è stata davvero tolta dalla coda (con questi casi
    // circa una su sette; il numero esatto dipende dai tempi della macchina).
    expect(asked).toBeLessThan(possible);
  });
});
