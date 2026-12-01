import type { ComponentProps } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { RoutePanel } from '../src/components/RoutePanel.tsx';
import { it as strings } from '../src/i18n/it.ts';

const props: ComponentProps<typeof RoutePanel> = {
  from: null, to: null, setFrom: vi.fn(), setTo: vi.fn(),
  pickMode: null, setPickMode: vi.fn(), onLocate: vi.fn(), locating: false,
  onCalculate: vi.fn(), loading: false, error: null, route: null,
  analysis: null, footRoute: null, footAnalysis: null, showFoot: true, setShowFoot: vi.fn(),
  onSelect: vi.fn(), onFocus: vi.fn(), recalc: null, onDismissRecalc: vi.fn(), onPosition: vi.fn(),
};

function render(overrides: Partial<typeof props> = {}) {
  return renderToStaticMarkup(<RoutePanel {...props} {...overrides} />);
}

describe('campi di partenza e arrivo nel pannello del percorso', () => {
  it('associa le etichette ai due campi di ricerca e mostra la posizione solo per la partenza', () => {
    const form = render();
    expect(form).toContain('for="place-A"');
    expect(form).toContain('for="place-B"');
    expect(form).toContain('<input id="place-A" type="search"');
    expect(form).toContain('<input id="place-B" type="search"');
    expect(form).toContain(strings.route.dictate(strings.route.from));
    expect(form).toContain(strings.route.dictate(strings.route.to));
    expect(form.split(strings.common.myPosition)).toHaveLength(2);
  });

  it('mostra il nome e il comando per cambiare il punto già scelto', () => {
    const form = render({ from: { lat: 43.718, lng: 10.402, label: 'Piazza dei Cavalieri' } });
    expect(form).toContain('id="place-A">Piazza dei Cavalieri</span>');
    expect(form).toContain(`aria-label="${strings.route.remove(strings.route.from)}"`);
    expect(form).not.toContain('<input id="place-A"');
    expect(form).toContain('<input id="place-B"');
  });

  it('segnala quale punto si sta scegliendo dalla mappa', () => {
    const form = render({ pickMode: 'to' });
    expect(form.split('aria-pressed="true"')).toHaveLength(2);
    expect(form).toContain(strings.route.tapMap);
    expect(form).toContain(strings.common.pickOnMap);
  });
});
