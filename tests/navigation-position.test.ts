import { describe, expect, it } from 'vitest';
import type { LatLngTuple } from '../shared/types.ts';
import { navigationGeometry, projectNavigationPosition, type NavigationProgress, type PositionFix } from '../src/lib/navigation.ts';

const START: LatLngTuple = [43.7175, 10.4005];
const NOW = 100_000;
const METERS_LAT = Math.PI * 6_371_000 / 180;
const METERS_LNG = METERS_LAT * Math.cos(START[0] * Math.PI / 180);

function point(eastM: number, northM = 0): LatLngTuple {
  return [START[0] + northM / METERS_LAT, START[1] + eastM / METERS_LNG];
}

function geometry(...meters: number[]) {
  const result = navigationGeometry(meters.map((m) => point(m)));
  if (!result) throw new Error('Il tracciato di prova non è valido.');
  return result;
}

function fix(eastM: number, opts: Partial<PositionFix> = {}): PositionFix {
  return { coordinate: point(eastM), accuracyM: 5, timestamp: NOW, ...opts };
}

function progress(distanceM: number): NavigationProgress {
  return { distanceM, segmentIndex: 0, timestamp: NOW - 1_000 };
}

describe('proiezione della posizione GPS sul percorso', () => {
  const route = geometry(0, 100, 200);

  it.each([
    ['troppo vecchia', NOW - 15_001],
    ['troppo avanti nel tempo', NOW + 5_001],
    ['non più recente dell’ultima posizione', NOW - 1_000],
  ] as const)('scarta una posizione %s', (_description, timestamp) => {
    expect(projectNavigationPosition(route, fix(20, { timestamp }), progress(15), NOW).status).toBe('stale');
  });

  it('accetta una precisione di 35 m e scarta una precisione peggiore', () => {
    expect(projectNavigationPosition(route, fix(20, { accuracyM: 35 }), null, NOW).status).toBe('ready');
    expect(projectNavigationPosition(route, fix(20, { accuracyM: 35.01 }), null, NOW).status).toBe('imprecise');
  });

  it('prima di iniziare richiede la vicinanza alla partenza', () => {
    expect(projectNavigationPosition(route, fix(30), null, NOW).status).toBe('ready');
    expect(projectNavigationPosition(route, fix(50), null, NOW).status).toBe('start');
  });

  it('scarta una posizione lontana dal percorso dopo la partenza', () => {
    const farAway = fix(30, { coordinate: point(30, 60) });
    expect(projectNavigationPosition(route, farAway, progress(20), NOW).status).toBe('off-route');
  });

  it('al passaggio sullo stesso tratto non salta alla tappa successiva', () => {
    const loop = geometry(0, 60, 120, 0, 80);
    const result = projectNavigationPosition(loop, fix(40), progress(20), NOW);
    expect(result).toMatchObject({ status: 'ready', progress: { segmentIndex: 0 } });
    if (result.status === 'ready') expect(result.progress.distanceM).toBeCloseTo(40, 1);
  });

  it('aggiorna la distanza in avanti e la mantiene se la posizione arretra di poco', () => {
    const forward = projectNavigationPosition(route, fix(50), progress(40), NOW);
    expect(forward.status).toBe('ready');
    if (forward.status === 'ready') expect(forward.progress.distanceM).toBeCloseTo(50, 1);
    const backward = projectNavigationPosition(route, fix(30), progress(40), NOW);
    expect(backward).toMatchObject({ status: 'ready', progress: { distanceM: 40 } });
  });

  it('scarta un salto all’indietro', () => {
    expect(projectNavigationPosition(route, fix(17), progress(40), NOW).status).toBe('jump');
  });
});
