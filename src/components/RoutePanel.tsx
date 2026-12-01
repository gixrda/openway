import { useState } from 'react';
import type { LatLngTuple, OsmFeature, RouteResult } from '../../shared/types.ts';
import { osmLabel, useT, type Strings } from '../i18n/index.ts';
import { routeAlerts, type RouteAlert } from '../lib/alerts.ts';
import { formatDistance, formatDuration, type RouteAnalysis } from '../lib/analysis.ts';
import { compareRoutes } from '../lib/compare.ts';
import { verdictOf } from '../lib/verdict.ts';
import type { Recalc } from '../lib/reroute.ts';
import { Icon } from './Icon.tsx';
import { NavigationPanel } from './NavigationPanel.tsx';
import type { PickMode, Selection } from './MapView.tsx';
import { PlaceField, type Place } from './PlaceField.tsx';

interface Props {
  from: Place | null;
  to: Place | null;
  setFrom: (p: Place | null) => void;
  setTo: (p: Place | null) => void;
  pickMode: PickMode;
  setPickMode: (m: PickMode) => void;
  onLocate: (target: 'from') => void;
  locating: boolean;
  onCalculate: () => void;
  loading: boolean;
  error: string | null;
  route: RouteResult | null;
  analysis: RouteAnalysis | null;
  footRoute: RouteResult | null;
  footAnalysis: RouteAnalysis | null;
  showFoot: boolean;
  setShowFoot: (v: boolean) => void;
  onSelect: (s: Selection) => void;
  onFocus: (coords: LatLngTuple[]) => void;
  recalc: Recalc | null;
  onDismissRecalc: () => void;
  /** Posizione GPS durante la guida vocale, mostrata sulla mappa */
  onPosition: (coordinate: LatLngTuple) => void;
}

const RECALC_TONE: Record<Recalc['kind'], 'warn' | 'calm'> = {
  running: 'calm', updated: 'calm', 'no-alternative': 'warn', error: 'warn', 'not-on-route': 'calm', unlocated: 'warn', caution: 'calm',
};

/** Cosa è successo al percorso dopo l'ultima segnalazione (testi in src/i18n, chiave route.recalc). */
export function recalcText(s: Strings, kind: Recalc['kind']): { tone: 'warn' | 'calm'; title: string; text: string } {
  return { tone: RECALC_TONE[kind], ...s.route.recalc[kind] };
}

function RecalcBanner({ recalc, onDismiss, onRetry }: { recalc: Recalc; onDismiss: () => void; onRetry: () => void }) {
  const s = useT();
  const t = recalcText(s, recalc.kind);
  return (
    <div className={`banner banner--${t.tone}`} role="status" aria-live="polite" aria-busy={recalc.kind === 'running'}>
      <Icon name={recalc.kind === 'running' ? 'route' : t.tone === 'warn' ? 'warning' : 'check'} />
      <div className="banner__text">
        <strong>{t.title}</strong>
        <span>{recalc.kind === 'error' ? `${recalc.message} ${t.text}` : t.text}</span>
        {recalc.kind === 'error' && <button type="button" className="btn btn--sm btn--secondary" onClick={onRetry}>{s.common.retry}</button>}
      </div>
      {recalc.kind !== 'running' && (
        <button type="button" className="btn btn--icon banner__close" onClick={onDismiss} aria-label={s.route.closeMessage}><Icon name="close" /></button>
      )}
    </div>
  );
}

type Compare = Pick<Props, 'footRoute' | 'footAnalysis' | 'showFoot' | 'setShowFoot'>;

function FeatureList({ title, items, onSelect }: { title: string; items: OsmFeature[]; onSelect: Props['onSelect'] }) {
  if (!items.length) return null;
  return (
    <div className="more__group">
      <h4 className="more__title">{title} <span className="count">{items.length}</span></h4>
      <ul className="plain-list">
        {items.map((f) => (
          <li key={f.id}><button type="button" onClick={() => onSelect({ type: 'feature', feature: f })}>{osmLabel(f)}{f.name ? ` · ${f.name}` : ''}</button></li>
        ))}
      </ul>
    </div>
  );
}

function RouteSummary({ route, analysis, onSelect, onFocus, onPosition, compare }: {
  route: RouteResult; analysis: RouteAnalysis; onSelect: Props['onSelect']; onFocus: Props['onFocus']; onPosition: Props['onPosition']; compare: Compare;
}) {
  const t = useT();
  const r = t.route;
  const alerts = routeAlerts(route, analysis);
  const v = verdictOf(route, alerts, analysis.coverage, analysis.nearby.length);
  const foot = route.mode === 'wheelchair' && compare.footRoute && compare.footAnalysis ? compare.footRoute : null;
  const c = foot ? compareRoutes({ distanceM: route.distanceM, analysis }, { distanceM: foot.distanceM, analysis: compare.footAnalysis! }) : null;
  const s = route.safety;
  const unverifiedM = s?.unverifiedM ?? 0;
  const total = s ? s.pedestrianM + s.sidewalkM + s.carriagewayM + unverifiedM || 1 : 1;
  const pct = (m: number) => `${(m / total) * 100}%`;

  return (
    <div className="summary" aria-live="polite">
      <div className={`verdict verdict--${v.tone}`}>
        <Icon name={v.tone === 'warn' ? 'warning' : 'info'} size={22} />
        <div>
          <h3 className="verdict__title">{v.title}</h3>
          <p className="verdict__text">{v.text}</p>
          <p className="verdict__meta">
            {formatDistance(route.distanceM)}
            {route.durationS !== null && <> · {r.about(formatDuration(route.durationS))}</>}
          </p>
        </div>
      </div>

      {(s?.choice || route.avoidedBlocking || route.avoidFailed || (c && c.avoidedKnown.length > 0)) && (
        <ul className="good-news">
          {route.avoidedBlocking ? (
            <li><Icon name="check" />{r.avoidsBlocking(route.avoidedBlocking)}</li>
          ) : null}
          {route.avoidFailed && (
            <li className="is-warn"><Icon name="warning" />{r.avoidFailed}</li>
          )}
          {s?.choice && <li><Icon name="check" />{s.choice}</li>}
          {c && c.avoidedKnown.length > 0 && (
            <li><Icon name="check" />{r.avoidsFoot(c.avoidedKnown.length, [...new Set(c.avoidedKnown.map((f) => osmLabel(f).split(' (')[0].toLowerCase()))].join(', '))}</li>
          )}
        </ul>
      )}

      {alerts.length > 0 && (
        <section aria-labelledby="alerts-title">
          <h3 id="alerts-title" className="section-title">{r.alongTitle}</h3>
          <ol className="alerts">
            {alerts.map((a, i) => (
              <li key={a.key}>
                <button type="button" onClick={() => (a.selection ? onSelect(a.selection) : onFocus(a.focus))}>
                  <span className="route-num" aria-hidden="true">{i + 1}</span>
                  <span className={`alert-icon alert-icon--${a.icon === 'block' ? 'blocking' : a.kind}`} aria-hidden="true"><Icon name={a.icon} /></span>
                  <span className="alerts__text">
                    <strong>{a.title}</strong>
                    {a.detail && <span>{a.detail}</span>}
                  </span>
                  <span className="alerts__where">{r.at(formatDistance(a.alongM))}</span>
                </button>
              </li>
            ))}
          </ol>
        </section>
      )}

      {analysis.nearby.length > 0 && (
        <details className="more nearby">
          <summary>{r.nearbyTitle} <span className="count">{analysis.nearby.length}</span></summary>
          <p className="field__help">{r.nearbyHelp}</p>
          <ul className="plain-list">
            {analysis.nearby.map((f) => (
              <li key={f.id}>
                <button type="button" onClick={() => onSelect({ type: 'feature', feature: f })}>
                  <span>{osmLabel(f)}{f.name ? ` · ${f.name}` : ''}</span>
                  <span className="alerts__where">{r.at(formatDistance(analysis.alongM[f.id] ?? 0))}</span>
                </button>
              </li>
            ))}
          </ul>
        </details>
      )}

      {route.mode === 'wheelchair' && <NavigationPanel route={route} onPosition={onPosition} />}

      <p className="footnote">{r.footnote}</p>

      <details className="more">
        <summary>{r.moreDetails}</summary>
        {s?.checked && (
          <div className="more__group">
            <h4 className="more__title">{r.roadType}</h4>
            <div className="road-bar" aria-hidden="true">
              <span className="is-pedestrian" style={{ width: pct(s.pedestrianM) }} />
              <span className="is-sidewalk" style={{ width: pct(s.sidewalkM) }} />
              <span className="is-carriageway" style={{ width: pct(s.carriagewayM) }} />
              <span className="is-unverified" style={{ width: pct(unverifiedM) }} />
            </div>
            <ul className="road-legend">
              <li><span className="key is-pedestrian" aria-hidden="true" />{r.roadPedestrian}<strong>{formatDistance(s.pedestrianM)}</strong></li>
              <li><span className="key is-sidewalk" aria-hidden="true" />{r.roadSidewalk}<strong>{formatDistance(s.sidewalkM)}</strong></li>
              <li><span className="key is-carriageway" aria-hidden="true" />{r.roadCarriageway}<strong>{formatDistance(s.carriagewayM)}</strong></li>
              {unverifiedM > 0 && <li><span className="key is-unverified" aria-hidden="true" />{r.roadUnverified}<strong>{formatDistance(unverifiedM)}</strong></li>}
            </ul>
          </div>
        )}
        {foot && c && (
          <div className="more__group">
            <h4 className="more__title">{r.compareTitle}</h4>
            <table className="compare__table">
              <thead><tr><th scope="col"><span className="sr-only">{r.colRoute}</span></th><th scope="col">{r.colDistance}</th><th scope="col">{r.colObstacles}</th></tr></thead>
              <tbody>
                <tr><th scope="row"><span className="swatch swatch--wheel" aria-hidden="true" />{r.rowWheelchair}</th><td>{formatDistance(route.distanceM)}</td><td>{analysis.known.length}</td></tr>
                <tr><th scope="row"><span className="swatch swatch--foot" aria-hidden="true" />{r.rowFoot}</th><td>{formatDistance(foot.distanceM)}</td><td>{compare.footAnalysis!.known.length}</td></tr>
              </tbody>
            </table>
            <label className="layer">
              <input type="checkbox" checked={compare.showFoot} onChange={(e) => compare.setShowFoot(e.target.checked)} />
              {r.showFoot}
            </label>
          </div>
        )}
        <FeatureList title={r.listPossible} items={analysis.possible} onSelect={onSelect} />
        <FeatureList title={r.listUnknown} items={analysis.unknown} onSelect={onSelect} />
        <FeatureList title={r.listPositive} items={analysis.positive} onSelect={onSelect} />
        <p className="field__help">
          {r.source(
            route.provider === 'openrouteservice' ? 'OpenRouteService' : route.provider === 'valhalla' ? 'Valhalla (FOSSGIS)' : 'OSRM (FOSSGIS)',
            route.provider === 'valhalla', Math.round(analysis.coverage * 100),
          )}
          {route.mode === 'wheelchair' && route.notice && ` ${route.notice}`}
        </p>
      </details>
    </div>
  );
}

export function RoutePanel(p: Props) {
  const s = useT();
  const [editing, setEditing] = useState(false);
  // Con un percorso calcolato partenza e arrivo si riducono a una riga: l'esito resta in vista anche su smartphone.
  if (p.route && p.analysis && p.from && p.to && !editing) {
    return (
      <section aria-labelledby="route-title" className="panel">
        <h2 id="route-title" className="sr-only">{s.route.yourRoute}</h2>
        <div className="trip">
          <div className="trip__places">
            <span><span className="endpoint endpoint--A endpoint--sm" aria-hidden="true">A</span>{p.from.label}</span>
            <span><span className="endpoint endpoint--B endpoint--sm" aria-hidden="true">B</span>{p.to.label}</span>
          </div>
          <button type="button" className="btn btn--ghost btn--sm" onClick={() => setEditing(true)}>{s.route.edit}</button>
        </div>
        {p.recalc && <RecalcBanner recalc={p.recalc} onDismiss={p.onDismissRecalc} onRetry={p.onCalculate} />}
        <RouteSummary route={p.route} analysis={p.analysis} onSelect={p.onSelect} onFocus={p.onFocus} onPosition={p.onPosition} compare={p} />
      </section>
    );
  }
  return (
    <section aria-labelledby="route-title" className="panel">
      <h2 id="route-title" className="panel__title">{s.route.whereTo}</h2>
      <PlaceField letter="A" label={s.route.from} value={p.from} picking={p.pickMode === 'from'}
        onPick={() => p.setPickMode(p.pickMode === 'from' ? null : 'from')} onSet={p.setFrom}
        onLocate={() => p.onLocate('from')} locating={p.locating} />
      <PlaceField letter="B" label={s.route.to} value={p.to} picking={p.pickMode === 'to'}
        onPick={() => p.setPickMode(p.pickMode === 'to' ? null : 'to')} onSet={p.setTo} />
      <div className="row">
        <button type="button" className="btn btn--primary btn--block" onClick={() => { setEditing(false); p.onCalculate(); }} disabled={!p.from || !p.to || p.loading}>
          {p.loading ? s.route.calculating : s.route.calculate}
        </button>
        <button type="button" className="btn btn--ghost" onClick={() => { p.setFrom(p.to); p.setTo(p.from); }}
          disabled={!p.from && !p.to} aria-label={s.route.swap} title={s.route.swap}>
          <Icon name="swap" />
        </button>
      </div>
      {p.error && <p className="msg msg--error" role="alert">{p.error}</p>}
      {p.route && p.analysis && <RouteSummary route={p.route} analysis={p.analysis} onSelect={p.onSelect} onFocus={p.onFocus} onPosition={p.onPosition} compare={p} />}
      {!p.route && !p.error && !p.loading && (
        <p className="hint">{s.route.hint}</p>
      )}
    </section>
  );
}
