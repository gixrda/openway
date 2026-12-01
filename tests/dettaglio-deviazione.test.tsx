import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { DetailPanel } from '../src/components/DetailPanel.tsx';
import { fallbackInterpret } from '../server/ai.ts';
import type { Report } from '../shared/types.ts';

it('mantiene visibile il blocco e descrive la deviazione solo per i punti considerati', () => {
  function show(status: Report['status'], impact: Report['impact']) {
    const description = 'Gradino alto davanti al portone';
    const report: Report = {
      id: 'r', lat: 43.71, lng: 10.4, createdAt: '2026-01-01', description, category: 'steps',
      categorySource: 'user', source: 'user_report', interpretation: fallbackInterpret(description, ''),
      blocking: true, blockingSource: 'user', hasPhoto: false, snap: null, status, impact,
    };
    return renderToStaticMarkup(<DetailPanel selection={{ type: 'report', report }} status={null}
      onClose={() => {}} onUpdated={() => {}} />);
  }
  expect(show('verified', 'avoid')).toContain('cerca di evitare');
  for (const html of [show('resolved', 'avoid'), show('unverified', 'unlocated'), show('verified', 'caution')]) {
    expect(html).toContain('Non si passa');
    expect(html).not.toContain('evitare il punto');
  }
});
