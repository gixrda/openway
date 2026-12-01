import type { LatLngTuple, RouteResult } from '../shared/types.ts';
import { HttpError, USER_AGENT, type Env } from './errors.ts';
import { fossgisFetch, MAX_WAIT_MS, QueueBusy } from './fossgis.ts';
import { distanceToRoute } from '../shared/geo.ts';
import { routeDistances, type RouteManeuver } from '../shared/navigation.ts';
import { RULES } from '../shared/rules.ts';
import { currentLang, m } from './messages.ts';
import { chooseSafest } from './safety.ts';

type Point = { lat: number; lng: number };

// Lingua delle istruzioni di svolta chieste a Valhalla, per lingua dell'interfaccia.
const VALHALLA_LANGUAGE = { it: 'it-IT', en: 'en-US' } as const;

/**
 * Quanto costa per Valhalla un metro su marciapiede o via pedonale rispetto a un metro di carreggiata senza marciapiede
 * (profilo sedia a rotelle). Di suo li fa costare uguale, e lasciare la strada costa qualche secondo in più: il percorso
 * restava sulla linea della carreggiata anche accanto a un marciapiede mappato a parte e collegato, e la verifica lo scartava.
 * Il valore va in `sidewalk_factor` (marciapiedi mappati a parte e, attenzione, anche l'asse delle strade con il marciapiede
 * indicato) e in `walkway_factor` (vie e percorsi pedonali). Mai `sidewalk_factor` da solo: misurato l'1/12/2026, Torino
 * Porta Nuova → Piazza Castello passava da accettato a "tutti scartati". Provati solo valori uguali per i due:
 * a 0,7 Roma Termini → Colosseo resta scartato; a 0,6, 0,5 e 0,33 no. Misure e limiti in ARCHITECTURE.md.
 */
const SIDEWALK_AND_WALKWAY_FACTOR = 0.5;

/**
 * Routing per sedia a rotelle, tutto gratuito:
 * 1. OpenRouteService "wheelchair" se c'è ORS_API_KEY (chiave gratuita; considera anche i cordoli);
 * 2. Valhalla "pedestrian/wheelchair" sull'istanza pubblica FOSSGIS (senza chiave);
 * 3. solo se nessuno dei due risponde: percorso pedonale OSRM, marcato mode="foot_fallback" e dichiarato nell'interfaccia.
 * Ogni percorso candidato viene verificato tratto per tratto (server/safety.ts): si scartano strade principali
 * senza marciapiede e scale, e tra le alternative si preferisce quella con meno carreggiata senza marciapiede.
 * `avoid`: segnalazioni bloccanti da evitare. Se nessun percorso le evita, si calcola senza escluderle e lo si dichiara.
 */
export async function getRoute(from: Point, to: Point, env: Env, avoid: Point[] = []): Promise<RouteResult> {
  if (!avoid.length) return wheelchairRoute(from, to, env, []);
  try {
    const r = await wheelchairRoute(from, to, env, avoid);
    // Il ripiego pedonale (OSRM) non sa escludere aree: in quel caso non dichiariamo nulla di evitato.
    if (r.mode === 'foot_fallback') return r;
    // Non ci si fida del servizio: si controlla sulla geometria che il percorso non passi più dagli ostacoli.
    const still = avoid.filter((p) => distanceToRoute(r.coords, [p.lat, p.lng]) <= RULES.ON_EDGE_M).length;
    return { ...r, avoidedBlocking: avoid.length - still, ...(still ? { avoidFailed: true } : {}) };
  } catch (e) {
    if (e instanceof HttpError && (e.status === 404 || e.status === 422)) {
      return { ...(await wheelchairRoute(from, to, env, [])), avoidFailed: true };
    }
    throw e;
  }
}

// Area esclusa attorno al punto dell'ostacolo agganciato alla rete: quadrato di semilato RULES.AVOID_HALF_M, in [lng, lat].
export function avoidSquare({ lat, lng }: Point): [number, number][] {
  const dLat = RULES.AVOID_HALF_M / 110_540;
  const dLng = RULES.AVOID_HALF_M / (111_320 * Math.cos((lat * Math.PI) / 180));
  return [[lng - dLng, lat - dLat], [lng + dLng, lat - dLat], [lng + dLng, lat + dLat], [lng - dLng, lat + dLat], [lng - dLng, lat - dLat]];
}

async function wheelchairRoute(from: Point, to: Point, env: Env, avoid: Point[]): Promise<RouteResult> {
  const sources = env.ORS_API_KEY
    ? [() => orsWheelchair(from, to, env.ORS_API_KEY!, avoid).then((r) => [r]), () => valhalla(from, to, 'wheelchair', 2, avoid)]
    : [() => valhalla(from, to, 'wheelchair', 2, avoid)];
  let reason = '';
  let unsafe: HttpError | null = null;
  for (const [i, source] of sources.entries()) {
    try {
      const r = await chooseSafest(await source(), true);
      return reason ? { ...r, notice: reason } : r;
    } catch (e) {
      // "Nessun percorso per sedia a rotelle" è un risultato, non un guasto: non lo sostituiamo con un altro percorso.
      if (e instanceof HttpError && e.status === 404) throw e;
      // Percorsi trovati ma tutti pericolosi: si prova il servizio successivo, altrimenti si comunica il limite.
      if (e instanceof HttpError && e.status === 422) {
        unsafe = e;
        if (i === sources.length - 1) throw e;
        continue;
      }
      reason = e instanceof HttpError ? e.message : m().wheelchairDown;
    }
  }
  if (unsafe) throw unsafe;
  const foot = await chooseSafest([await osrmFoot(from, to)], true);
  return { ...foot, notice: m().footShown(reason) };
}

/**
 * Aggancia un punto alla rete percorribile in sedia a rotelle (Valhalla /locate): punto sulla via più vicina e distanza.
 * null se il servizio non risponde o la coda delle richieste è troppo lunga: in quel caso si usa il punto scelto da chi segnala.
 */
export async function snapToNetwork(p: Point): Promise<{ lat: number; lng: number; distanceM: number } | null> {
  try {
    const res = await fossgisFetch('https://valhalla1.openstreetmap.de/locate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
      body: JSON.stringify({ locations: [{ lat: p.lat, lon: p.lng }], costing: 'pedestrian', costing_options: { pedestrian: { type: 'wheelchair' } }, verbose: true }),
    }, { timeoutMs: 8_000, maxWaitMs: MAX_WAIT_MS });
    if (!res.ok) return null;
    const json = await res.json() as { edges?: { correlated_lat: number; correlated_lon: number; distance: number }[] }[];
    const e = json[0]?.edges?.reduce((a, b) => (b.distance < a.distance ? b : a));
    return e ? { lat: e.correlated_lat, lng: e.correlated_lon, distanceM: Math.round(e.distance * 10) / 10 } : { lat: p.lat, lng: p.lng, distanceM: Infinity };
  } catch {
    return null;
  }
}

/** Percorso pedonale standard per il confronto: stesso motore (Valhalla) del profilo sedia a rotelle, OSRM come riserva. */
export async function getFootRoute(from: Point, to: Point): Promise<RouteResult> {
  try {
    return (await valhalla(from, to, 'foot'))[0];
  } catch (e) {
    if (e instanceof HttpError && e.status === 404) throw e;
    return { ...(await osrmFoot(from, to)), mode: 'foot' };
  }
}

async function orsWheelchair(from: Point, to: Point, key: string, avoid: Point[]): Promise<RouteResult> {
  const res = await fetch('https://api.openrouteservice.org/v2/directions/wheelchair/geojson', {
    method: 'POST',
    headers: { Authorization: key, 'Content-Type': 'application/json', Accept: 'application/geo+json' },
    body: JSON.stringify({
      coordinates: [[from.lng, from.lat], [to.lng, to.lat]],
      ...(avoid.length ? { options: { avoid_polygons: { type: 'MultiPolygon', coordinates: avoid.map((p) => [avoidSquare(p)]) } } } : {}),
    }),
    signal: AbortSignal.timeout(15_000),
  });
  if (res.status === 401 || res.status === 403) throw new HttpError(502, m().orsMisconfigured);
  if (res.status === 429) throw new HttpError(503, m().orsBusy);
  // 2009 = percorso non trovato, 2010 = punto non collegato alla rete percorribile
  if (res.status === 404 || res.status === 400) throw new HttpError(404, m().noWheelchairRoute);
  if (!res.ok) throw new HttpError(502, m().orsProblem);
  const json = await res.json() as {
    features?: { geometry: { coordinates: [number, number][] }; properties: { summary: { distance?: number; duration?: number } } }[];
  };
  const f = json.features?.[0];
  if (!f) throw new HttpError(404, m().noWheelchairRoute);
  return {
    mode: 'wheelchair', provider: 'openrouteservice',
    coords: f.geometry.coordinates.map(([lng, lat]): LatLngTuple => [lat, lng]),
    distanceM: f.properties.summary.distance ?? 0,
    durationS: f.properties.summary.duration ?? null,
  };
}

type OsrmStep = { distance?: number; maneuver?: { instruction?: string; type?: string; location?: unknown }; intersections?: { geometry_index?: number }[] };
type OsrmRoute = { distance: number; duration: number; geometry: { coordinates: [number, number][] }; legs?: { steps?: OsrmStep[] }[] };
type OsrmResponse = { code: string; routes?: OsrmRoute[] };

const isLngLat = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number' && Number.isFinite(n));

/**
 * Istruzioni di svolta (formato OSRM di Valhalla) agganciate agli indici della geometria. Se una sola istruzione
 * non torna con la geometria si restituisce [] e la guida vocale resta disattivata: meglio nessuna indicazione che una sbagliata.
 */
export function osrmManeuvers(route: OsrmRoute, coords: LatLngTuple[]): RouteManeuver[] {
  const cumulative = routeDistances(coords);
  const maneuvers: RouteManeuver[] = [];
  let cursor = 0;
  for (const [legIndex, leg] of (route.legs ?? []).entries()) {
    if (!leg.steps?.length) return [];
    const legOffset = cursor;
    for (const [stepIndex, step] of leg.steps.entries()) {
      const location = step.maneuver?.location;
      const instruction = step.maneuver?.instruction?.trim();
      if (!instruction || !isLngLat(location) || typeof step.distance !== 'number' || !Number.isFinite(step.distance)) return [];
      const matches = (i: number) => i >= 0 && i < coords.length
        && Math.abs(coords[i][0] - location[1]) < 0.0000011 && Math.abs(coords[i][1] - location[0]) < 0.0000011;
      // Gli indici delle intersezioni ripartono da zero a ogni tratto: sono più affidabili del confronto di coordinate.
      const localIndex = step.intersections?.[0]?.geometry_index;
      let shapeIndex: number;
      if (localIndex !== undefined) {
        if (!Number.isInteger(localIndex) || localIndex < 0) return [];
        shapeIndex = legOffset + localIndex;
      } else {
        shapeIndex = coords.findIndex((_, i) => i >= cursor && matches(i));
        if (shapeIndex === cursor && stepIndex > 0 && (leg.steps[stepIndex - 1].distance ?? 0) > 1) return [];
      }
      if (shapeIndex < cursor || !matches(shapeIndex)) return [];
      if (stepIndex === 0 && shapeIndex !== legOffset) return [];
      cursor = shapeIndex;
      maneuvers.push({ instruction, coordinate: coords[shapeIndex], shapeIndex,
        routeDistanceM: cumulative[shapeIndex], distanceM: step.distance, legIndex, type: step.maneuver?.type });
    }
  }
  return cursor === coords.length - 1 ? maneuvers : [];
}

async function valhalla(from: Point, to: Point, type: 'wheelchair' | 'foot', alternates = 0, avoid: Point[] = []): Promise<RouteResult[]> {
  const msg = m();
  const res = await fossgisFetch('https://valhalla1.openstreetmap.de/route', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT },
    body: JSON.stringify({
      locations: [{ lat: from.lat, lon: from.lng }, { lat: to.lat, lon: to.lng }],
      costing: 'pedestrian',
      // type=wheelchair: 4 km/h e solo fondi compatti o migliori. Scale: la penalità è al massimo ammesso (12 h); dal sorgente
      // di Valhalla 3.9.3 con questo profilo le scale non sono proprio percorribili, mentre le scale mobili non sono né
      // escluse né penalizzate: le scarta la verifica dei tratti (server/safety.ts).
      // Il percorso a piedi di confronto resta quello standard di Valhalla, senza preferenze aggiunte.
      costing_options: {
        pedestrian: type === 'wheelchair'
          ? { type, step_penalty: 43_200, sidewalk_factor: SIDEWALK_AND_WALKWAY_FACTOR, walkway_factor: SIDEWALK_AND_WALKWAY_FACTOR }
          : { type },
      },
      ...(alternates ? { alternates } : {}),
      // Istruzioni di svolta per la guida vocale, nella lingua dell'interfaccia
      language: VALHALLA_LANGUAGE[currentLang()], directions_type: 'instructions',
      // Verificato dal vivo: exclude_polygons sposta il percorso, exclude_locations no.
      ...(avoid.length ? { exclude_polygons: avoid.map(avoidSquare) } : {}),
      format: 'osrm',
      shape_format: 'geojson',
    }),
  }, { timeoutMs: 15_000, maxWaitMs: MAX_WAIT_MS })
    // Coda troppo lunga: è il nostro limite di una richiesta al secondo, non un servizio che non risponde.
    .catch((e) => { throw new HttpError(503, e instanceof QueueBusy ? msg.wheelchairBusy : msg.wheelchairDown); });
  if (res.status === 429) throw new HttpError(503, msg.wheelchairBusy);
  const json = await res.json().catch(() => null) as OsrmResponse | null;
  // 400: la richiesta è nostra, quindi è un caso senza percorso (es. punto dentro un'area esclusa), non un guasto.
  if (json?.code === 'NoRoute' || res.status === 400) throw new HttpError(404, type === 'wheelchair' ? msg.noWheelchairRoute : msg.noRoute);
  const routes = json?.code === 'Ok' ? json.routes ?? [] : [];
  if (!res.ok || !routes.length) throw new HttpError(502, msg.wheelchairProblem);
  return routes.map((r) => {
    const coords = r.geometry.coordinates.map(([lng, lat]): LatLngTuple => [lat, lng]);
    return { mode: type, provider: 'valhalla', coords, distanceM: r.distance, durationS: r.duration, maneuvers: osrmManeuvers(r, coords) };
  });
}

async function osrmFoot(from: Point, to: Point): Promise<RouteResult> {
  const msg = m();
  const url = `https://routing.openstreetmap.de/routed-foot/route/v1/foot/${from.lng},${from.lat};${to.lng},${to.lat}?overview=full&geometries=geojson`;
  const res = await fossgisFetch(url, { headers: { 'User-Agent': USER_AGENT } }, { timeoutMs: 15_000, maxWaitMs: MAX_WAIT_MS })
    .catch((e) => { throw new HttpError(503, e instanceof QueueBusy ? msg.routeBusy : msg.routeOffline); });
  if (res.status === 429) throw new HttpError(503, msg.routeBusy);
  const json = await res.json().catch(() => null) as OsrmResponse | null;
  if (!json) throw new HttpError(502, msg.routeProblem);
  if (json.code !== 'Ok' || !json.routes?.[0]) throw new HttpError(404, msg.noRoute);
  const r = json.routes[0];
  return {
    mode: 'foot_fallback', provider: 'osrm-fossgis',
    coords: r.geometry.coordinates.map(([lng, lat]): LatLngTuple => [lat, lng]),
    distanceM: r.distance,
    // La durata OSRM è calcolata a passo pedonale: non la mostriamo come stima per una sedia a rotelle.
    durationS: null,
  };
}
