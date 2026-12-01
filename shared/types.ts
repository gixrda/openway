// Tipi condivisi tra frontend (src/) e backend (server/). Coordinate sempre [lat, lng].
import type { Lang } from './lang.ts';

export type LatLngTuple = [number, number];

/**
 * Livello di certezza di un'informazione OSM.
 * - known_obstacle: il tag indica un ostacolo (es. highway=steps, kerb=raised, wheelchair=no)
 * - possible_issue: il tag suggerisce una possibile criticità (es. surface=sett, smoothness=bad)
 * - positive_info: il tag indica un elemento favorevole (es. kerb=lowered, wheelchair=yes)
 * - info: dato descrittivo senza criticità note (es. surface=asphalt); serve a misurare la copertura
 */
export type Certainty = 'known_obstacle' | 'possible_issue' | 'positive_info' | 'info';

export type FeatureKind =
  | 'steps' | 'kerb' | 'crossing' | 'barrier' | 'surface'
  | 'smoothness' | 'incline' | 'width' | 'wheelchair';

export interface OsmFeature {
  id: string; // es. "node/123"
  source: 'osm';
  kind: FeatureKind;
  certainty: Certainty;
  /** path = elemento del percorso pedonale; place = accessibilità di un luogo (negozio, edificio…) */
  scope: 'path' | 'place';
  /** Etichetta in italiano salvata nello snapshot demo; le celle della griglia non la contengono (si ricalcola dai tag) */
  label?: string;
  name?: string;
  /** Sentiero (regola in shared/osmClassify.ts): usato nell'analisi del percorso, non disegnato sulla mappa */
  trail?: boolean;
  geometry: { type: 'point'; coords: LatLngTuple } | { type: 'line'; coords: LatLngTuple[] };
  tags: Record<string, string>;
}

export interface OsmDataset {
  source: string;
  fetchedAt: string;
  bbox: [number, number, number, number]; // south, west, north, east
  features: OsmFeature[];
}

export const REPORT_CATEGORIES = [
  'steps', 'kerb', 'obstructed_sidewalk', 'uneven_surface', 'slope', 'crossing', 'other',
] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];
export const isReportCategory = (value: unknown): value is ReportCategory => REPORT_CATEGORIES.some((category) => category === value);

export const VERIFICATION_STATUSES = ['unverified', 'verified', 'resolved'] as const;
export type VerificationStatus = (typeof VERIFICATION_STATUSES)[number];
export const isVerificationStatus = (value: unknown): value is VerificationStatus => VERIFICATION_STATUSES.some((status) => status === value);

export type Severity = 'low' | 'medium' | 'high' | 'unknown';

export interface FollowUpQuestion { text: string; options: string[] }

export interface Interpretation {
  category: ReportCategory;
  obstacle: string | null;
  summary: string;
  severity: Severity;
  missing_info: string[];
  /** Domanda proposta a chi segnala sull'informazione mancante più utile */
  question: FollowUpQuestion | null;
  /** Cosa mostra la foto allegata, secondo il modello (null se nessuna foto analizzata) */
  photo_note: string | null;
  /** true se il testo dice chiaramente che non si passa, false se è una difficoltà superabile, null se non è chiaro */
  blocking: boolean | null;
  /** gemma = modello AI reale; fallback = regole a parole chiave (non AI) */
  engine: 'gemma' | 'fallback';
  model?: string;
  /** Perché è stato usato il fallback (es. servizio AI non configurato o non disponibile) */
  note?: string;
}

export interface Report {
  id: string;
  lat: number;
  lng: number;
  description: string;
  category: ReportCategory;
  categorySource: 'user' | 'interpretation';
  createdAt: string;
  status: VerificationStatus;
  statusUpdatedAt?: string;
  source: 'user_report';
  interpretation: Interpretation;
  hasPhoto: boolean;
  /** Blocca il passaggio? Deciso da chi segnala o proposto dall'analisi. I percorsi evitano le segnalazioni bloccanti. */
  blocking: boolean | null;
  blockingSource: 'user' | 'interpretation';
  /** Punto sulla rete pedonale più vicino al punto scelto (null se il servizio non ha risposto) */
  snap: { lat: number; lng: number; distanceM: number } | null;
  /** Effetto sul calcolo del percorso, secondo le regole in shared/rules.ts */
  impact: 'avoid' | 'caution' | 'unlocated';
  /** Risposta di chi segnala alla domanda dell'assistente: dato fornito dall'utente, non dall'AI */
  followUp?: { question: string; answer: string };
  /**
   * Lingua dell'interfaccia di chi ha segnalato: riassunto, domanda e risposta sono scritti in questa lingua
   * e non vengono tradotti. Assente nelle segnalazioni precedenti alla versione multilingue (italiano).
   */
  lang?: Lang;
}

export interface ReportDraft { draftId: string; interpretation: Interpretation }

/** Risposta "non so" aggiunta dall'app alle opzioni di ogni domanda, nella lingua della domanda. */
export const NOT_SURE_BY_LANG: Record<Lang, string> = { it: 'Non so', en: "I don't know" };
export const notSure = (lang: Lang): string => NOT_SURE_BY_LANG[lang];

export interface RouteResult {
  /**
   * wheelchair = profilo per sedia a rotelle (ORS o Valhalla);
   * foot_fallback = percorso pedonale mostrato perché i servizi per sedia a rotelle non rispondono (NON valutato);
   * foot = percorso pedonale standard richiesto solo per il confronto
   */
  mode: 'wheelchair' | 'foot_fallback' | 'foot';
  provider: 'openrouteservice' | 'valhalla' | 'osrm-fossgis';
  coords: LatLngTuple[];
  distanceM: number;
  durationS: number | null;
  /** Motivo del ripiego, se il servizio preferito non ha risposto */
  notice?: string;
  /** Verifica dei tratti (pedonali, con marciapiede, in carreggiata); assente per il percorso di confronto */
  safety?: RouteSafety;
  /** Istruzioni di svolta del servizio di routing (Valhalla, nella lingua della richiesta), posizionate sulla geometria; vuoto se non affidabili */
  maneuvers?: import('./navigation.ts').RouteManeuver[];
  /** Segnalazioni bloccanti escluse dal calcolo (aree di ~10 m attorno al punto) */
  avoidedBlocking?: number;
  /** true se il percorso non evita tutte le segnalazioni da evitare (verificato sulla geometria) */
  avoidFailed?: boolean;
}

export interface SafetySegment {
  /**
   * carriageway = carreggiata senza marciapiede mappato; main_road = strada principale senza marciapiede; steps = scale;
   * unverified = la verifica non è riuscita a seguire il percorso in questo tratto: il tipo di via non è noto
   */
  kind: 'carriageway' | 'main_road' | 'steps' | 'unverified';
  lengthM: number;
  /** Nome della via; i tratti `unverified` non ne hanno */
  name?: string;
  coords: LatLngTuple[];
}

export interface RouteSafety {
  /** false se la verifica dei tratti non era disponibile: il percorso non è verificato */
  checked: boolean;
  pedestrianM: number;
  sidewalkM: number;
  carriagewayM: number;
  /** Metri di percorso che la verifica non è riuscita a seguire (segmenti `unverified`). Assente se sono zero. */
  unverifiedM?: number;
  segments: SafetySegment[];
  /** true solo se tutti i tratti sono verificati e sono pedonali o su strade con marciapiede mappato */
  verifiable: boolean;
  alternatives: number;
  /** Perché è stato scelto questo percorso tra le alternative */
  choice?: string;
  /**
   * Id delle way OpenStreetMap percorse, secondo la verifica dei tratti. Presente solo se la geometria riconosciuta
   * coincide con quella del percorso: l'analisi (src/lib/analysis.ts) li usa per sapere su quali vie si passa davvero.
   */
  wayIds?: number[];
}

export interface ServerStatus {
  routing: 'openrouteservice' | 'valhalla';
  ai: 'gemma-google' | 'gemma-ollama' | 'fallback';
  aiModel?: string;
  admin: boolean;
}

export interface GeocodeResult { label: string; lat: number; lng: number }

// Area dello snapshot demo incluso nel repository (zona universitaria di Pisa): la usa solo scripts/fetch-osm.ts.
// I limiti geografici dell'app (la Toscana) sono in shared/area.ts.
export const DEMO_BBOX: [number, number, number, number] = [43.7120, 10.3930, 43.7240, 10.4100];
