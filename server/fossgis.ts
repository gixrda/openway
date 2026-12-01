/**
 * Coda unica delle richieste ai server di routing pubblici di FOSSGIS: Valhalla (valhalla1.openstreetmap.de) e OSRM
 * (routing.openstreetmap.de). Le condizioni d'uso (https://fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen,
 * lette l'1/12/2026) ammettono al massimo una richiesta al secondo: qui tra la partenza di una richiesta e la successiva
 * passano almeno GAP_MS, per tutte le persone che usano questo server insieme e per i due server presi insieme
 * (la lettura più prudente). Il limite vale per un solo processo: con più copie del server ognuna avrebbe la sua coda.
 */

/** Intervallo minimo tra due partenze. Un decimo di secondo oltre il limite assorbe gli scarti di rete e dei timer. */
export const GAP_MS = 1100;

/**
 * Una richiesta nuova (un percorso, l'aggancio di una segnalazione) entra in coda solo se può partire entro questo tempo:
 * oltre, si risponde subito che il servizio è molto usato invece di far aspettare senza fine. Le verifiche dei tratti
 * di un percorso già calcolato entrano sempre: non si rinuncia a una verifica perché c'è coda.
 */
export const MAX_WAIT_MS = 10_000;

/** La coda è troppo lunga: la richiesta non è partita. Dipende dal nostro limite, non da un guasto del servizio. */
export class QueueBusy extends Error {}
/** La richiesta è stata tolta dalla coda prima di partire, perché a chi l'aveva chiesta non serviva più. */
export class QueueSkipped extends Error {}

type Options = {
  /** Attesa massima in coda prima di partire; senza, la richiesta entra sempre. */
  maxWaitMs?: number;
  /** Se scatta mentre la richiesta è ancora in coda, la richiesta viene tolta e non parte. Dopo la partenza non ha effetto. */
  skip?: AbortSignal;
};

/** Coda in ordine di arrivo: tra due partenze passano almeno `gapMs` millisecondi. */
export function createQueue(gapMs: number) {
  const waiting: (() => void)[] = [];
  let last = -Infinity; // partenza dell'ultima richiesta
  let timer: ReturnType<typeof setTimeout> | undefined;

  function next() {
    timer = undefined;
    if (!waiting.length) return;
    // Il controllo si rifà sull'orologio a ogni giro: un timer può scattare un millisecondo prima del dovuto.
    const wait = last + queue.gapMs - Date.now();
    if (wait > 0) { timer = setTimeout(next, wait); return; }
    waiting.shift()!();
    // Letto dopo la partenza: l'intervallo si conta da quando la richiesta precedente è davvero uscita.
    last = Date.now();
    if (waiting.length) timer = setTimeout(next, queue.gapMs);
  }

  const queue = {
    /** Modificabile: i test lo azzerano (tests/setup.ts) per non aspettare davvero. */
    gapMs,
    /** Millisecondi che una richiesta messa in coda adesso aspetterebbe prima di partire. */
    waitMs: () => Math.max(0, last + queue.gapMs - Date.now()) + waiting.length * queue.gapMs,
    run<T>(task: () => Promise<T>, { maxWaitMs = Infinity, skip }: Options = {}): Promise<T> {
      return new Promise<T>((resolve, reject) => {
        if (skip?.aborted) return reject(new QueueSkipped());
        if (queue.waitMs() > maxWaitMs) return reject(new QueueBusy());
        const start = () => {
          skip?.removeEventListener('abort', drop);
          try { resolve(task()); } catch (e) { reject(e); }
        };
        const drop = () => {
          waiting.splice(waiting.indexOf(start), 1);
          reject(new QueueSkipped());
        };
        skip?.addEventListener('abort', drop, { once: true });
        waiting.push(start);
        if (timer === undefined) next();
      });
    },
  };
  return queue;
}

export const fossgisQueue = createQueue(GAP_MS);

/**
 * `fetch` verso un server di routing FOSSGIS, attraverso la coda. `timeoutMs` è il tempo massimo di risposta e parte
 * quando parte la richiesta: il tempo passato in coda non viene scambiato per un servizio che non risponde.
 * Rifiuta con QueueBusy o QueueSkipped se la richiesta non è partita.
 */
export function fossgisFetch(url: string, init: RequestInit, { timeoutMs, ...options }: Options & { timeoutMs: number }): Promise<Response> {
  return fossgisQueue.run(() => fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) }), options);
}
