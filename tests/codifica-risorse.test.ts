import { expect, it } from 'vitest';
import { prefersGzip } from '../server/encoding.ts';

it('sceglie gzip solo quando il client accetta la variante compressa', () => {
  for (const header of [undefined, '', 'br', 'gzip;q=0', '*;q=1, gzip;q=0', 'gzip;q=0.1, identity;q=1']) {
    expect(prefersGzip(header)).toBe(false);
  }
  for (const header of ['gzip', 'br, GZIP', '*', 'gzip;q=0.5, identity;q=0.1']) {
    expect(prefersGzip(header)).toBe(true);
  }
});
