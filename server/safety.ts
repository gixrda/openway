import type { LatLngTuple, RouteResult, RouteSafety, SafetySegment } from '../shared/types.ts';
import { distToLine, distToSegment, projector, type XY } from '../shared/geo.ts';
import { HttpError, USER_AGENT } from './errors.ts';
import { fossgisFetch } from './fossgis.ts';
import { m, MESSAGES } from './messages.ts';

/**
 * Verifica dei tratti di un percorso, indipendente dal servizio che l'ha calcolato.
 * Valhalla /trace_attributes associa la geometria alla rete OSM e restituisce, per ogni tratto, tipo d'uso,
 * classe stradale e presenza di marciapiede. I divieti di accesso (foot=no, access=no, autostrade) sono già
 * esclusi dal router: qui si riconoscono i tratti in carreggiata e quelli pericolosi per scegliere tra le alternative.
 * Un tratto riconosciuto vale solo se sta sul percorso: dove Valhalla ha riconosciuto un'altra via, quel pezzo di
 * percorso è "non verificato" e non riceve un tipo di strada che non è il suo.
 */

type Edge = {
  use?: string; road_class?: string; sidewalk?: string; length?: number; names?: string[];
  begin_shape_index?: number; end_shape_index?: number; way_id?: number;
};

// Infrastruttura separata dal traffico (o zone residenziali a priorità pedonale: living_street).
const PEDESTRIAN_USES = new Set([
  'footway', 'sidewalk', 'pedestrian', 'path', 'pedestrian_crossing', 'living_street', 'elevator', 'cycleway', 'track', 'bridleway',
]);
const STEP_USES = new Set(['steps', 'escalator']);
// Senza marciapiede mappato, camminare su queste strade è un pericolo identificabile: il percorso viene scartato.
const MAIN_ROADS = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']);
// Il primo e l'ultimo tratto collegano il punto scelto sulla mappa alla rete: se brevi non indicano un cammino in carreggiata.
const ACCESS_M = 20;
// Frammenti più corti sono rumore dell'aggancio della geometria alla rete, non tratti percorsi.
const NOISE_M = 3;
// Si accettano fino a 2 m di percorso in più per ogni metro di carreggiata senza marciapiede evitato.
const DETOUR_PER_CARRIAGEWAY_M = 2;
// Scarto massimo tra la geometria riconosciuta da trace_attributes e quella del percorso: oltre, il tratto riconosciuto
// è un'altra via (di solito quella parallela) e gli id delle way non valgono.
const TRACE_MATCH_M = 1;
// Passo con cui si controlla, lungo il percorso, che i tratti riconosciuti lo coprano.
const SAMPLE_M = 2;

/** Testo italiano (lingua di riferimento); a chi usa l'app arriva quello della lingua della richiesta. */
export const NOT_VERIFIABLE = MESSAGES.it.notVerifiable;

export function decodePolyline6(str: string): LatLngTuple[] {
  const out: LatLngTuple[] = [];
  let i = 0, lat = 0, lng = 0;
  while (i < str.length) {
    for (const k of [0, 1]) {
      let shift = 0, result = 0, b: number;
      do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      const d = result & 1 ? ~(result >> 1) : result >> 1;
      if (k === 0) lat += d; else lng += d;
    }
    out.push([lat / 1e6, lng / 1e6]);
  }
  return out;
}

type Gap = { lengthM: number; coords: LatLngTuple[] };

/**
 * Confronta i tratti riconosciuti con il percorso. `off`: indici dei tratti che non lo seguono, cioè descrivono un'altra
 * via; `gaps`: parti del percorso che nessun tratto valido copre, con la geometria del percorso (non quella riconosciuta).
 */
export function compareTrace(edges: Edge[], shape: LatLngTuple[], route: LatLngTuple[]): { off: Set<number>; gaps: Gap[] } {
  const xy = projector(route[0][0]);
  const [S, R] = [shape.map(xy), route.map(xy)];
  const off = new Set<number>();
  const dist = (a: XY, b: XY) => Math.hypot(a[0] - b[0], a[1] - b[1]);
  // Caso normale: la geometria riconosciuta è quella del percorso, punto per punto.
  if (S.length === R.length && S.every((p, i) => dist(p, R[i]) <= TRACE_MATCH_M)) return { off, gaps: [] };

  // 1. Un tratto riconosciuto con un punto lontano dal percorso non è quello percorso.
  const owner: (number | undefined)[] = Array.from({ length: Math.max(0, S.length - 1) });
  edges.forEach((e, i) => {
    const [begin, end] = [Math.max(0, e.begin_shape_index ?? 0), Math.min(e.end_shape_index ?? 0, S.length - 1)];
    for (let k = begin; k < end; k++) owner[k] = i;
    for (let k = begin; k <= end; k++) if (distToLine(S[k], R) > TRACE_MATCH_M) { off.add(i); break; }
  });

  // Punti di controllo lungo il percorso: i vertici e, nei segmenti lunghi, un punto ogni SAMPLE_M.
  // `vertex` è l'ultimo vertice del percorso non oltre il punto; `at` i metri dall'inizio.
  const samples: { p: XY; ll: LatLngTuple; at: number; vertex: number; isVertex: boolean }[] = [];
  let at = 0;
  R.forEach((p, i) => {
    if (i > 0) {
      const [a, len] = [R[i - 1], dist(p, R[i - 1])];
      const n = Math.ceil(len / SAMPLE_M);
      for (let k = 1; k < n; k++) {
        const t = k / n;
        samples.push({
          p: [a[0] + (p[0] - a[0]) * t, a[1] + (p[1] - a[1]) * t], at: at + len * t, vertex: i - 1, isVertex: false,
          ll: [route[i - 1][0] + (route[i][0] - route[i - 1][0]) * t, route[i - 1][1] + (route[i][1] - route[i - 1][1]) * t],
        });
      }
      at += len;
    }
    samples.push({ p, ll: route[i], at, vertex: i, isVertex: true });
  });

  // 2. Dove il percorso si stacca dalla geometria riconosciuta a metà di un suo segmento, quel tratto non è stato percorso
  // (se si stacca a un'estremità, per esempio perché il riconoscimento finisce prima, il tratto resta valido).
  for (const s of samples) {
    let best = Infinity, seg = -1;
    for (let j = 0; j + 1 < S.length; j++) {
      const d = distToSegment(s.p, S[j], S[j + 1]);
      if (d < best) [best, seg] = [d, j];
    }
    // Il punto più vicino è interno al segmento se entrambe le estremità sono più lontane.
    const inside = seg >= 0 && Math.min(dist(s.p, S[seg]), dist(s.p, S[seg + 1])) > best + 1e-6;
    const edge = owner[seg];
    if (best > TRACE_MATCH_M && inside && edge !== undefined) off.add(edge);
  }

  // 3. Parti del percorso non coperte dai tratti rimasti validi, estese ai punti coperti più vicini.
  const valid = owner.map((o) => o !== undefined && !off.has(o));
  const covered = samples.map((s) => valid.some((ok, j) => ok && distToSegment(s.p, S[j], S[j + 1]) <= TRACE_MATCH_M));
  const gaps: Gap[] = [];
  for (let i = 0; i < samples.length; i++) {
    if (covered[i]) continue;
    let j = i;
    while (j + 1 < samples.length && !covered[j + 1]) j++;
    const [from, to] = [samples[Math.max(0, i - 1)], samples[Math.min(samples.length - 1, j + 1)]];
    gaps.push({ lengthM: to.at - from.at, coords: [from.ll, ...route.slice(from.vertex + 1, to.isVertex ? to.vertex : to.vertex + 1), to.ll] });
    i = j;
  }
  return { off, gaps };
}

/**
 * Classifica i tratti riconosciuti. Con `route` (la geometria del percorso) i tratti che non la seguono sono ignorati
 * e i pezzi di percorso rimasti scoperti diventano segmenti `unverified`.
 */
export function classifyEdges(edges: Edge[], shape: LatLngTuple[], route?: LatLngTuple[]): RouteSafety {
  const { off, gaps } = route?.length && shape.length ? compareTrace(edges, shape, route) : { off: new Set<number>(), gaps: [] };
  let pedestrianM = 0, sidewalkM = 0, carriagewayM = 0;
  const segments: (SafetySegment & { endIndex?: number })[] = [];
  edges.forEach((e, i) => {
    if (off.has(i)) return;
    const m = (e.length ?? 0) * 1000;
    const use = e.use ?? 'other';
    let kind: SafetySegment['kind'] | null = null;
    if (STEP_USES.has(use)) kind = 'steps';
    else if (PEDESTRIAN_USES.has(use)) pedestrianM += m;
    else if (e.sidewalk && e.sidewalk !== 'none') sidewalkM += m;
    else if (((i === 0 || i === edges.length - 1) && m < ACCESS_M) || m < NOISE_M) pedestrianM += m;
    else kind = MAIN_ROADS.has(e.road_class ?? '') ? 'main_road' : 'carriageway';
    if (!kind) return;
    if (kind !== 'steps') carriagewayM += m;
    const coords = shape.slice(e.begin_shape_index ?? 0, (e.end_shape_index ?? 0) + 1);
    const name = e.names?.[0];
    const last = segments.at(-1);
    // Tratti consecutivi dello stesso tipo e della stessa via diventano un unico segmento.
    if (last && last.kind === kind && last.name === name && last.endIndex === e.begin_shape_index) {
      last.lengthM += m;
      last.coords.push(...coords.slice(1));
      last.endIndex = e.end_shape_index;
    } else {
      segments.push({ kind, lengthM: m, ...(name ? { name } : {}), coords, endIndex: e.end_shape_index });
    }
  });
  const hasHazard = segments.some((s) => s.kind !== 'carriageway');
  const unverifiedM = Math.round(gaps.reduce((sum, g) => sum + g.lengthM, 0));
  return {
    checked: true,
    pedestrianM: Math.round(pedestrianM), sidewalkM: Math.round(sidewalkM), carriagewayM: Math.round(carriagewayM),
    ...(gaps.length ? { unverifiedM: Math.max(1, unverifiedM) } : {}),
    segments: [
      ...segments.map(({ endIndex: _, ...s }) => ({ ...s, lengthM: Math.round(s.lengthM) })),
      // In coda: senza nome, perché quello riconosciuto sarebbe della via sbagliata.
      ...gaps.map((g): SafetySegment => ({ kind: 'unverified', lengthM: Math.max(1, Math.round(g.lengthM)), coords: g.coords })),
    ],
    verifiable: carriagewayM === 0 && !hasHazard && !gaps.length,
    alternatives: 1,
  };
}

/**
 * Id delle way percorse, senza doppioni. undefined se la geometria riconosciuta si scosta dal percorso anche in un solo
 * punto: quando Valhalla non riesce a seguire il percorso tratto per tratto lo aggancia alla rete e può finire sulla via
 * parallela (misurato il 21/11/2026, prima di `interpolation_distance: 0`: fino a 9 m di scarto in 3 percorsi su 16).
 * In quel caso gli id non dicono dove si passa.
 */
export function tracedWayIds(edges: Edge[], shape: LatLngTuple[], coords: LatLngTuple[]): number[] | undefined {
  const ids = edges.map((e) => e.way_id);
  if (!ids.every((id): id is number => typeof id === 'number' && Number.isInteger(id))) return undefined;
  if (!shape.length || !coords.length) return undefined;
  const xy = projector(coords[0][0]);
  const [a, b] = [shape.map(xy), coords.map(xy)];
  // Nei due versi: un tratto in più o uno in meno contano entrambi come scarto.
  if (a.some((p) => distToLine(p, b) > TRACE_MATCH_M) || b.some((p) => distToLine(p, a) > TRACE_MATCH_M)) return undefined;
  return [...new Set(ids)];
}

/**
 * Classifica i tratti di un percorso. Restituisce null se la verifica non è disponibile, o se `skip` l'ha tolta dalla
 * coda delle richieste prima che partisse (server/fossgis.ts).
 */
export async function assessRoute(coords: LatLngTuple[], wheelchair: boolean, skip?: AbortSignal): Promise<RouteSafety | null> {
  try {
    const res = await fossgisFetch('https://valhalla1.openstreetmap.de/trace_attributes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({
        shape: coords.map(([lat, lon]) => ({ lat, lon })),
        shape_match: 'walk_or_snap',
        // Quando non riesce a seguire il percorso tratto per tratto (succede dove la rete ha nodi a meno di ~2 m,
        // come marciapiedi e attraversamenti disegnati in dettaglio) Valhalla ripiega sull'aggancio alla rete, che
        // di norma salta i punti a meno di 10 m dal precedente e così finisce sulla via parallela: deve usarli tutti.
        trace_options: { interpolation_distance: 0 },
        costing: 'pedestrian',
        costing_options: { pedestrian: { type: wheelchair ? 'wheelchair' : 'foot' } },
        filters: {
          attributes: ['shape', 'edge.use', 'edge.road_class', 'edge.sidewalk', 'edge.length', 'edge.names', 'edge.begin_shape_index', 'edge.end_shape_index', 'edge.way_id'],
          action: 'include',
        },
      }),
    }, { timeoutMs: 15_000, skip });
    if (!res.ok) return null;
    const json = await res.json() as { edges?: Edge[]; shape?: string };
    if (!json.edges?.length || typeof json.shape !== 'string') return null;
    const shape = decodePolyline6(json.shape);
    const safety = classifyEdges(json.edges, shape, coords);
    // Nessun tratto riconosciuto sta sul percorso: è come non aver verificato.
    if (safety.segments.length && safety.segments.every((s) => s.kind === 'unverified') && !(safety.pedestrianM + safety.sidewalkM)) return null;
    const wayIds = tracedWayIds(json.edges, shape, coords);
    return { ...safety, ...(wayIds ? { wayIds } : {}) };
  } catch {
    return null;
  }
}

/**
 * Sceglie tra percorsi alternativi quello più verificabile.
 * Scarta i percorsi su strade principali senza marciapiede e, per la sedia a rotelle, quelli con scale.
 * Un tratto non verificato non fa scartare il percorso (non si sa che via sia) ma nella scelta pesa come la carreggiata.
 * Se la verifica non è disponibile restituisce il primo percorso marcato come non verificato.
 */
export async function chooseSafest(candidates: RouteResult[], wheelchair: boolean): Promise<RouteResult> {
  const rejected = (s: RouteSafety) => s.segments.some((x) => x.kind === 'main_road' || (wheelchair && x.kind === 'steps'));
  // Le verifiche entrano in coda tutte insieme, nell'ordine della lista, e partono una al secondo (server/fossgis.ts).
  // Quando un candidato risulta accettato, si tolgono dalla coda le verifiche non ancora partite dei candidati che non
  // possono più essere scelti: quelli che, anche senza un solo metro in carreggiata, non avrebbero un punteggio migliore
  // (stesso confronto di `score` più sotto; a pari punteggio vince chi viene prima nella lista). Il percorso scelto è
  // sempre verificato, ed è lo stesso che si sceglierebbe verificandoli tutti; un candidato tolto non è mai più corto di
  // quello che lo ha fatto togliere, quindi "il più breve" delle spiegazioni resta tra i verificati.
  const skip = candidates.map(() => new AbortController());
  const assessed = await Promise.all(candidates.map(async (route, i) => {
    const safety = await assessRoute(route.coords, wheelchair, skip[i].signal);
    if (safety && !rejected(safety)) {
      const cost = safety.carriagewayM + (safety.unverifiedM ?? 0) + route.distanceM / DETOUR_PER_CARRIAGEWAY_M;
      // Solo chi segue nella lista può essere ancora in coda.
      candidates.forEach((other, j) => { if (j > i && other.distanceM / DETOUR_PER_CARRIAGEWAY_M >= cost) skip[j].abort(); });
    }
    return { route, safety };
  }));
  const checked = assessed.filter((a): a is { route: RouteResult; safety: RouteSafety } => a.safety !== null);
  if (!checked.length) {
    return {
      ...candidates[0],
      safety: { checked: false, pedestrianM: 0, sidewalkM: 0, carriagewayM: 0, segments: [], verifiable: false, alternatives: candidates.length },
    };
  }
  const ok = checked.filter((a) => !rejected(a.safety));
  if (!ok.length) {
    throw new HttpError(422, `${m().notVerifiable} ${m().allRejected(wheelchair)}`);
  }
  const minDist = Math.min(...ok.map((a) => a.route.distanceM));
  const score = (a: (typeof ok)[number]) => a.safety.carriagewayM + (a.safety.unverifiedM ?? 0) + (a.route.distanceM - minDist) / DETOUR_PER_CARRIAGEWAY_M;
  const best = ok.reduce((x, y) => (score(y) < score(x) ? y : x));
  // "Il più breve" delle spiegazioni è il candidato davvero più corto, non il primo della lista: con le preferenze chieste
  // a Valhalla (server/routing.ts) il primo è il meno costoso, e un'alternativa può essere più corta di qualche metro.
  const shortest = checked.reduce((x, y) => (y.route.distanceM < x.route.distanceM ? y : x));
  // Spiegazione in parole semplici, solo quando la scelta cambia qualcosa per chi si sposta.
  let choice: string | undefined;
  if (best !== shortest) {
    const extra = best.route.distanceM - shortest.route.distanceM;
    const avoided = shortest.safety.carriagewayM - best.safety.carriagewayM;
    if (rejected(shortest.safety)) choice = m().choiceRejected(extra, shortest.safety.segments.some((s) => s.kind === 'main_road'));
    else if (avoided > 0) choice = m().choiceAvoids(extra, avoided);
    // Se la differenza la fanno i tratti non verificati, non si dichiara una carreggiata evitata che non risulta;
    // e un tratto non verificato si nomina solo se il più breve ne ha davvero più del percorso scelto.
    else if ((shortest.safety.unverifiedM ?? 0) > (best.safety.unverifiedM ?? 0)) choice = m().choiceUnverified(extra);
  }
  return { ...best.route, safety: { ...best.safety, alternatives: checked.length, ...(choice ? { choice } : {}) } };
}
