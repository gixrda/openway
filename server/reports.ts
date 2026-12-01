import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  NOT_SURE_BY_LANG, isReportCategory, isVerificationStatus,
  type Interpretation, type Report, type ReportDraft,
} from '../shared/types.ts';
import { inArea } from '../shared/area.ts';
import { routingImpact } from '../shared/rules.ts';
import { interpret, type Photo } from './ai.ts';
import { HttpError, type Env } from './errors.ts';
import { currentLang, m } from './messages.ts';
import { snapToNetwork } from './routing.ts';

const MAX_PHOTO_BYTES = 1_500_000;
const DRAFT_TTL_MS = 30 * 60_000;
const MAX_DRAFTS = 200;

type Submission = Pick<Report, 'description' | 'lat' | 'lng'>;

function sameSubmission(a: Submission, b: Submission): boolean {
  return a.description === b.description && Math.abs(a.lat - b.lat) < 5e-5 && Math.abs(a.lng - b.lng) < 5e-5;
}

function parseDescription(description: unknown): string {
  if (typeof description !== 'string' || description.trim().length < 10) {
    throw new HttpError(400, m().descShort);
  }
  if (description.length > 1000) throw new HttpError(400, m().descLong);
  return description.trim();
}

/** Accetta solo una data URL JPEG (il client ridimensiona e converte ogni foto in JPEG). */
function parsePhoto(photo: unknown): Photo | undefined {
  if (photo === undefined || photo === null || photo === '') return undefined;
  const match = typeof photo === 'string' ? /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo) : null;
  if (!match) throw new HttpError(400, m().photoUnusable);
  if (match[1].length * 0.75 > MAX_PHOTO_BYTES) throw new HttpError(413, m().photoTooLarge);
  return { mime: 'image/jpeg', base64: match[1] };
}

// shortcut: persistenza su un file JSON locale e foto su disco (un solo processo, nessuna concorrenza tra istanze);
// passare a Supabase/Postgres + storage se l'app va pubblicata con più utenti reali.
export function createReportStore(file: string) {
  let cache: Report[] | null = null;
  let loading: Promise<Report[]> | null = null;
  let queue = Promise.resolve();
  const pending = new Map<Submission, Promise<void>>();
  const photoDir = join(dirname(file), 'photos');
  // Bozze in memoria: l'interpretazione mostrata a chi segnala è la stessa che viene salvata, senza fidarsi del client.
  const drafts = new Map<string, { description: string; interpretation: Interpretation; photo?: Photo; expires: number }>();

  async function all(): Promise<Report[]> {
    if (cache) return cache;
    loading ??= load().finally(() => { loading = null; });
    return loading;
  }

  async function load(): Promise<Report[]> {
    try {
      cache = JSON.parse(await readFile(file, 'utf8')) as Report[];
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; // file corrotto: non lo sovrascriviamo
      cache = [];
    }
    return cache;
  }

  // La cache delle segnalazioni viene aggiornata solo dopo la scrittura atomica.
  function persist(change: (current: Report[]) => { records: Report[]; result: Report }): Promise<Report> {
    const saving = queue.then(async () => {
      const { records, result } = change(await all());
      await mkdir(dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(records, null, 2));
      await rename(`${file}.tmp`, file);
      cache = records;
      return result;
    });
    // Chi ha avviato la scrittura riceve l'errore; le scritture successive possono ripartire.
    queue = saving.then(() => undefined, () => undefined);
    return saving;
  }

  async function createDraft(input: unknown, env: Env): Promise<ReportDraft> {
    const { description, photo } = (input ?? {}) as Record<string, unknown>;
    const text = parseDescription(description);
    const img = parsePhoto(photo);
    const now = Date.now();
    for (const [id, d] of drafts) if (d.expires < now) drafts.delete(id);
    if (drafts.size >= MAX_DRAFTS) drafts.delete(drafts.keys().next().value!);
    const interpretation = await interpret(text, env, img);
    const draftId = randomUUID();
    drafts.set(draftId, { description: text, interpretation, photo: img, expires: now + DRAFT_TTL_MS });
    return { draftId, interpretation };
  }

  function create(input: unknown, env: Env): Promise<Report> {
    let release: (() => void) | undefined;
    return createReport(input, env, (unlock) => { release = unlock; }).finally(() => release?.());
  }

  async function createReport(input: unknown, env: Env, onDone: (unlock: () => void) => void): Promise<Report> {
    const { lat, lng, description, category, draftId, answer, blocking } = (input ?? {}) as Record<string, unknown>;
    if (!inArea(lat, lng)) throw new HttpError(400, m().reportOutside);
    const text = parseDescription(description);
    const userCategory = isReportCategory(category) ? category : null;
    if (category !== undefined && category !== null && category !== '' && !userCategory) {
      throw new HttpError(400, m().badCategory);
    }
    const submission = { description: text, lat: lat as number, lng: lng as number };
    // Solo gli invii che potrebbero essere doppioni aspettano l'esito del primo.
    const matching = () => [...pending].find(([other]) => sameSubmission(other, submission));
    for (let active = matching(); active; active = matching()) await active[1];
    pending.set(submission, new Promise<void>((resolve) => {
      onDone(() => {
        pending.delete(submission);
        resolve();
      });
    }));
    const reports = await all();
    // Protezione da doppio invio: stesso testo, stesso punto, meno di 2 minuti fa.
    const dup = reports.some((r) => sameSubmission(r, submission) && Date.now() - Date.parse(r.createdAt) < 120_000);
    if (dup) throw new HttpError(409, m().duplicate);

    const draft = typeof draftId === 'string' ? drafts.get(draftId) : undefined;
    const fromDraft = draft && draft.expires >= Date.now() && draft.description === text ? draft : undefined;
    const interpretation = fromDraft?.interpretation ?? await interpret(text, env);

    let followUp: Report['followUp'];
    if (answer !== undefined && answer !== null && answer !== '') {
      const q = interpretation.question;
      // "Non so" è accettato in ogni lingua dell'interfaccia: chi segnala può averla cambiata dopo la bozza.
      if (!q || typeof answer !== 'string' || ![...q.options, ...Object.values(NOT_SURE_BY_LANG)].includes(answer)) throw new HttpError(400, m().badAnswer);
      followUp = { question: q.text, answer };
    }

    const userBlocking = blocking === true || blocking === false || blocking === null;
    const finalBlocking = userBlocking ? blocking : interpretation.blocking;
    const finalCategory = userCategory ?? interpretation.category;
    // Le coordinate vengono solo dalla mappa; il punto agganciato alla rete serve per escludere il tratto giusto.
    const snap = await snapToNetwork(submission);
    const report: Report = {
      id: randomUUID(),
      lat: submission.lat,
      lng: submission.lng,
      description: text,
      category: finalCategory,
      categorySource: userCategory ? 'user' : 'interpretation',
      createdAt: new Date().toISOString(),
      status: 'unverified', // sempre: né l'invio né l'AI verificano una segnalazione
      source: 'user_report',
      interpretation,
      hasPhoto: Boolean(fromDraft?.photo),
      // La risposta di chi segnala ("si riesce a passare?") prevale sulla proposta dell'analisi.
      blocking: finalBlocking,
      blockingSource: userBlocking ? 'user' : 'interpretation',
      snap: snap && Number.isFinite(snap.distanceM) ? snap : null,
      impact: routingImpact(finalCategory, finalBlocking, snap ? snap.distanceM : null),
      ...(followUp ? { followUp } : {}),
      lang: currentLang(),
    };
    const photoPath = join(photoDir, `${report.id}.jpg`);
    try {
      if (fromDraft?.photo) {
        await mkdir(photoDir, { recursive: true });
        await writeFile(photoPath, Buffer.from(fromDraft.photo.base64, 'base64'));
      }
      await persist((current) => ({ records: [...current, report], result: report }));
    } catch (error) {
      if (fromDraft?.photo) await rm(photoPath, { force: true }).catch(() => {});
      throw error;
    }
    if (typeof draftId === 'string') drafts.delete(draftId);
    return report;
  }

  async function photo(id: string): Promise<Buffer> {
    const report = (await all()).find((r) => r.id === id);
    if (!report?.hasPhoto) throw new HttpError(404, m().photoNotFound);
    return readFile(join(photoDir, `${report.id}.jpg`));
  }

  async function setStatus(id: string, status: unknown): Promise<Report> {
    if (!isVerificationStatus(status)) throw new HttpError(400, m().badStatus);
    const saved = (await all()).find((r) => r.id === id);
    const report = saved && { ...saved };
    if (!report) throw new HttpError(404, m().reportNotFound);
    report.status = status;
    report.statusUpdatedAt = new Date().toISOString();
    return persist((current) => {
      const index = current.findIndex((r) => r.id === id);
      return { records: current.with(index, report), result: report };
    });
  }

  return { all, createDraft, create, photo, setStatus };
}
