import { beforeEach } from 'vitest';
import { fossgisQueue } from '../server/fossgis.ts';

// La coda verso i server di routing fa partire una richiesta al secondo: nei test i servizi sono simulati e non si aspetta.
// I test che controllano l'intervallo lo impostano da sé (tests/fossgis.test.ts).
beforeEach(() => { fossgisQueue.gapMs = 0; });
