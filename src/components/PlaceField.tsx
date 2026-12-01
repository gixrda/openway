import { useState, type FormEvent } from 'react';
import type { GeocodeResult } from '../../shared/types.ts';
import { api } from '../api.ts';
import { useT } from '../i18n/index.ts';
import { spokenPlaceQuery } from '../lib/speech.ts';
import { DictationButton } from './DictationButton.tsx';
import { Icon } from './Icon.tsx';

export type Place = { lat: number; lng: number; label: string };

export function PlaceField(props: {
  letter: 'A' | 'B'; label: string; value: Place | null; picking: boolean;
  onPick: () => void; onSet: (p: Place | null) => void; onLocate?: () => void; locating?: boolean;
}) {
  const s = useT();
  const [q, setQ] = useState('');
  const [results, setResults] = useState<GeocodeResult[] | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const id = `place-${props.letter}`;

  async function search(e: FormEvent) {
    e.preventDefault();
    await runSearch(q);
  }

  async function runSearch(text: string) {
    setBusy(true); setErr(null); setResults(null);
    try {
      const r = await api.geocode(text);
      setResults(r);
      if (!r.length) setErr(s.route.notFound);
    } catch (ex) {
      setErr((ex as Error).message);
    } finally { setBusy(false); }
  }

  return (
    <div className="field">
      <label htmlFor={id} className="field__label">
        <span className={`endpoint endpoint--${props.letter} endpoint--sm`} aria-hidden="true">{props.letter}</span>
        {props.label}
      </label>
      {props.value ? (
        <div className="place">
          <span className="place__text" id={id}>{props.value.label}</span>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => props.onSet(null)} aria-label={s.route.remove(props.label)}>{s.route.change}</button>
        </div>
      ) : (
        <>
          <form className="search" onSubmit={search} role="search">
            <input id={id} type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={s.route.placeholder} autoComplete="off" />
            <button type="submit" className="btn btn--secondary btn--sm" disabled={busy || q.trim().length < 3}>
              <Icon name="search" /> {busy ? s.route.searching : s.route.search}
            </button>
          </form>
          {/* Dettatura: il testo riconosciuto viene cercato subito, ma il risultato va comunque scelto dall'elenco */}
          <DictationButton label={s.route.dictate(props.label)} value={q} maxLength={200}
            onTranscript={(text) => { const query = spokenPlaceQuery(text); setQ(query); void runSearch(query); }} />
          <div className="row">
            <button type="button" className={`btn btn--ghost btn--sm${props.picking ? ' is-active' : ''}`} aria-pressed={props.picking} onClick={props.onPick}>
              <Icon name="pin" /> {props.picking ? s.route.tapMap : s.common.pickOnMap}
            </button>
            {props.onLocate && (
              <button type="button" className="btn btn--ghost btn--sm" onClick={props.onLocate} disabled={props.locating}>
                <Icon name="locate" /> {props.locating ? s.common.locating : s.common.myPosition}
              </button>
            )}
          </div>
          {err && <p className="msg msg--error" role="alert">{err}</p>}
          {results && results.length > 0 && (
            <ul className="results" aria-label={s.route.results}>
              {results.map((r) => (
                <li key={`${r.lat},${r.lng}`}>
                  <button type="button" onClick={() => { props.onSet({ lat: r.lat, lng: r.lng, label: r.label.split(',').slice(0, 2).join(',') }); setResults(null); setQ(''); }}>
                    {r.label}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}
