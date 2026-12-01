/** Preferenza del client fra gzip e il file originale. Un valore esplicito precede il carattere jolly. */
export function prefersGzip(header = ''): boolean {
  const qualities = new Map<string, number>();
  for (const token of header.toLowerCase().split(',')) {
    const [encoding, weight] = token.trim().split(/\s*;\s*/);
    const match = weight?.match(/^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/);
    qualities.set(encoding, weight === undefined ? 1 : match ? Number(match[1]) : 0);
  }
  const gzip = qualities.get('gzip') ?? qualities.get('*') ?? 0;
  return gzip > 0 && gzip >= (qualities.get('identity') ?? 0);
}
