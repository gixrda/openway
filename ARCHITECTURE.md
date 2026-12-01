# Architettura di OpenWay

OpenWay è un'app web con due parti nello stesso repository: un'interfaccia React che gira nel browser e un piccolo server Node che tiene le chiavi, parla con i servizi esterni e salva le segnalazioni. Nessun database: per l'hackathon bastano un file JSON e una cartella di foto. In sviluppo le API girano dentro Vite (`vite.config.ts`), in produzione dentro `server/index.ts`: stesso codice (`server/api.ts`), un solo processo.

## Vista d'insieme

```mermaid
flowchart LR
  subgraph Browser["Browser (React + Leaflet)"]
    UI[Pannello e mappa]
    AN[Analisi del percorso<br/>src/lib/analysis.ts]
    RR[Decisione di ricalcolo<br/>src/lib/reroute.ts]
    VO[Dettatura e guida vocale<br/>src/hooks/*]
  end

  subgraph Server["Server Node (server/)"]
    API[api.ts<br/>/api/*]
    RT[routing.ts<br/>percorsi e istruzioni]
    SF[safety.ts<br/>verifica dei tratti]
    RP[reports.ts<br/>segnalazioni]
    AI[ai.ts<br/>lettura con Gemma]
    VC[voice.ts<br/>ElevenLabs]
    DATA[(osm-tiles/ celle OSM<br/>reports.json + photos/)]
  end

  subgraph Esterni["Servizi esterni (tutti gratuiti)"]
    VAL[Valhalla · FOSSGIS<br/>route · locate · trace_attributes]
    ORS[OpenRouteService<br/>facoltativo, con chiave]
    OSRM[OSRM · FOSSGIS<br/>ripiego pedonale]
    NOM[Nominatim<br/>indirizzi]
    GEM[Google AI Studio<br/>Gemma 4]
    EL[ElevenLabs<br/>Scribe v2 · Flash v2.5]
    TILE[Mappa di base OpenFreeMap<br/>ripiego: tile OpenStreetMap]
    OVP[Estratto Geofabrik Italia + osmium<br/>solo per costruire i dati]
  end

  UI --> API
  UI --> TILE
  AN --- UI
  RR --- UI
  VO --> API
  API --> RT --> SF
  RT --> VAL
  RT --> ORS
  RT --> OSRM
  SF --> VAL
  API --> NOM
  API --> RP --> AI --> GEM
  RP --> VAL
  API --> VC --> EL
  RP --> DATA
  API --> DATA
  OVP -. npm run osm:build .-> DATA
```

Regole che valgono ovunque:

- **Le chiavi stanno solo nel server.** Il browser chiama `/api/*`; `.env` non ha variabili `VITE_`.
- **Niente dati inventati.** Le coordinate di una segnalazione vengono dalla mappa, mai dal testo. L'AI non decide che un ostacolo è verificato e non dichiara un tratto sicuro.
- **Ogni ripiego è dichiarato.** Se un servizio manca o non risponde, la risposta dice cosa è stato usato al suo posto (percorso pedonale, regole a parole chiave, voce disattivata).
- **Mai "accessibile".** L'interfaccia usa "nei dati disponibili", "da controllare", "non verificabile".

## Mappa dei moduli

```
shared/            tipi e regole condivisi tra browser e server
  types.ts         OsmFeature, Report, RouteResult, Interpretation
  area.ts          l'area in cui l'app funziona: inArea() sul confine semplificato dell'Italia, distanza in linea d'aria
  region.ts        confini delle 20 regioni italiane, semplificati (generato da scripts/build-region.ts)
  tiles.ts         griglia dei dati OSM: celle, indice, livelli "nessun dato / pochi / di più"
  rules.ts         soglie in metri (anche la distanza massima di un percorso) e regola "questa segnalazione va evitata?"
  geo.ts           proiezione locale, distanza punto-linea
  navigation.ts    istruzioni di svolta posizionate sulla geometria
  lang.ts          lingue dell'interfaccia (it, en) e lettura di Accept-Language
  osmClassify.ts   tag OSM → tipo, certezza ed etichetta nella lingua richiesta; regola dei sentieri (usato da server e interfaccia)
server/
  api.ts           handler HTTP /api/* (usato da Vite in dev e da index.ts in produzione)
  routing.ts       Valhalla (3 alternative, marciapiedi e vie pedonali a metà costo, istruzioni nella lingua della richiesta, esclusioni), ORS, OSRM, aggancio alla rete (/locate)
  safety.ts        classificazione dei tratti (pedonale, marciapiede, carreggiata, scale) e scelta dell'alternativa
  fossgis.ts       coda unica verso i server di routing FOSSGIS (Valhalla e OSRM): una richiesta al secondo
  reports.ts       bozze, creazione, foto, stati; persistenza su file con scritture atomiche
  ai.ts            prompt, chiamata a Gemma (Google o Ollama), validazione del JSON, fallback a regole
  voice.ts         trascrizione e sintesi ElevenLabs con limiti e controlli sul file audio
  osm.ts           normalizzazione degli elementi OSM, da Overpass o dall'estratto filtrato con osmium (la classificazione dei tag è in shared/osmClassify.ts)
  tiles.ts         costruzione e scrittura della griglia; ripiego sullo snapshot demo se i dati regionali mancano
  messages.ts      testi del server in italiano e inglese, nella lingua della richiesta in corso (AsyncLocalStorage)
  data/            snapshot demo di Pisa (committato); griglia regionale osm-tiles/, segnalazioni e foto (ignorati da git)
src/
  App.tsx          stato dell'app, calcolo e ricalcolo, orchestrazione dei pannelli
  components/      MapView, BaseMap (mappa di base vettoriale con ripiego raster), CoverageLayer, RoutePanel, ReportPanel, DetailPanel, MapControls, NavigationPanel, DictationButton
  lib/             osmTiles (celle da scaricare), analysis (ostacoli lungo il percorso), compare, reroute, alerts, speech, navigation, labels, icons
  hooks/           useDictation, useElevenLabsVoice, useVoiceNavigation
  i18n/            lingua dell'interfaccia: it.ts (riferimento), en.ts, stato e cambio lingua in index.ts
  styles.css       design system dell'app (variabili CSS, vetro, tema chiaro/scuro)
  markers.css      marker della mappa, condivisi tra app e landing
  landing/         landing page (/landing/, landing/index.html): hero con mappa, demo dei percorsi, testi in copy.it.ts e copy.en.ts
tests/             Vitest (280 test), senza rete: i servizi esterni sono simulati
scripts/           build-osm (dati di tutta l'Italia), download-osm (dati già pronti), build-region (confine), osm-extract (estratto Geofabrik e osmium), fetch-osm (snapshot demo), check-gemma (prova dal vivo dell'AI)
Dockerfile         immagine dell'app completa per la demo pubblica (dati OSM scaricati dalla release osm-data)
```

## Flusso 1 — Calcolo di un percorso

```mermaid
sequenceDiagram
  participant B as Browser
  participant S as Server (routing.ts + safety.ts)
  participant V as Valhalla
  B->>S: POST /api/route {from, to}
  S->>S: partenza e arrivo in Italia (shared/area.ts) e a non più di 10 km in linea d'aria, altrimenti 400
  S->>S: segnalazioni "da evitare" non risolte nella zona → aree escluse (5 m attorno al punto agganciato)
  S->>V: /route pedestrian/wheelchair, sidewalk_factor e walkway_factor 0,5, alternates=2, language it-IT, exclude_polygons
  V-->>S: fino a 3 percorsi con istruzioni
  Note over S,V: ogni richiesta a Valhalla aspetta il suo turno in coda: una al secondo (fossgis.ts)
  loop per ogni percorso che può ancora essere scelto
    S->>V: /trace_attributes (tipo di via, marciapiede, id della way), interpolation_distance 0
    V-->>S: tratti riconosciuti con la loro geometria
    S->>S: valgono solo i tratti che stanno sul percorso (scarto ≤ 1 m); il resto del percorso è "non verificato"
  end
  S->>S: scarta strade principali senza marciapiede e scale; preferisce meno carreggiata e meno tratti non verificati (max 2 m di deviazione per metro evitato)
  S->>S: verifica sulla geometria che le segnalazioni escluse siano a più di 3 m
  S-->>B: RouteResult {coords, distanza, durata, safety (con wayIds e tratti non verificati), maneuvers, avoidedBlocking, avoidFailed, notice}
  B->>S: GET /api/osm/14/x/y.json per le sole celle attraversate dal percorso
  B->>B: analysis.ts confronta il percorso con i dati OSM e le segnalazioni → punti di attenzione numerati + ostacoli accanto
  B->>S: POST /api/route {profile: foot} (in parallelo, solo per il confronto)
```

Catena dei servizi: OpenRouteService (se c'è la chiave) → Valhalla → OSRM pedonale, dichiarato come *non calcolato per sedia a rotelle*. Un "nessun percorso per sedia a rotelle" è un risultato, non un guasto: non viene sostituito con un percorso a piedi.

### Una richiesta al secondo ai server di routing

Valhalla (`valhalla1.openstreetmap.de`) e OSRM (`routing.openstreetmap.de`) sono istanze pubbliche di FOSSGIS. Le [condizioni d'uso](https://fossgis.de/arbeitsgruppen/osm-server/nutzungsbedingungen), lette l'1/12/2026, ammettono per i server di routing al massimo una richiesta al secondo. Prima il server non le contava: per un percorso partivano insieme le due richieste `/route` (sedia a rotelle e confronto a piedi) e, appena arrivata la prima risposta, fino a tre `/trace_attributes` nello stesso istante. Con più persone le raffiche si sommavano.

Ora ogni richiesta ai due server passa da `server/fossgis.ts`: una coda sola, in ordine di arrivo, in cui tra una partenza e la successiva passano almeno 1,1 s (`GAP_MS`; il decimo in più assorbe gli scarti di rete). Vale per tutte le persone che usano il server insieme e per i due server contati insieme, che è la lettura più prudente delle condizioni.

| Azione | Richieste ai server FOSSGIS |
|---|---|
| *Calcola percorso* nell'interfaccia | `/route` per la sedia a rotelle, `/route` a piedi per il confronto, da 1 a 3 `/trace_attributes`: da 3 a 5 |
| Lo stesso, se nessun percorso evita una segnalazione bloccante | un secondo giro senza esclusioni: fino a 4 in più |
| Cambio lingua con un percorso attivo, ricalcolo dopo una segnalazione | come *Calcola percorso* |
| Invio di una segnalazione | 1 `/locate` |
| Valhalla non risponde | in più 1 richiesta a OSRM e 1 `/trace_attributes` |
| Con `ORS_API_KEY` | 1 `/trace_attributes` e il `/route` a piedi; se OpenRouteService non dà un percorso accettabile, anche quelle di Valhalla |
| `npm run record:routes` | per ogni tragitto e lingua 1 `/route` e da 1 a 3 `/trace_attributes` |

- **Il tempo massimo di risposta parte alla partenza.** I 15 s di `/route` e `/trace_attributes` (8 s per `/locate`) si contano da quando la richiesta esce, non da quando entra in coda: l'attesa del proprio turno non diventa "il servizio non risponde".
- **Coda troppo lunga.** Un percorso nuovo o l'aggancio di una segnalazione entrano in coda solo se possono partire entro 10 s (`MAX_WAIT_MS`); altrimenti la risposta arriva subito ed è "il servizio è molto usato, riprova tra poco" (503), e la segnalazione viene salvata senza aggancio come quando Valhalla non risponde. Le verifiche dei tratti di un percorso già calcolato entrano sempre: non si rinuncia a una verifica perché c'è coda. Un 429 di Valhalla è trattato come prima (ripiego pedonale dichiarato).
- **Verifiche che non partono.** Le verifiche dei candidati entrano in coda insieme. Quando un candidato risulta accettato, `chooseSafest` toglie dalla coda quelle non ancora partite dei candidati che non possono più essere scelti: quelli che, anche senza un metro in carreggiata, non avrebbero un punteggio migliore (cioè più lunghi di almeno 2 m per ogni metro di carreggiata e di tratto non verificato del candidato accettato). La regola di scarto non cambia, il percorso restituito è sempre verificato ed è lo stesso che si sceglierebbe verificandoli tutti (un test lo confronta su 120 casi); cambia solo `safety.alternatives`, che conta i candidati verificati. Sui 15 tragitti misurati l'1/12/2026, a tavolino sui candidati salvati: 26 verifiche invece di 39.
- **Cosa vede chi aspetta.** Sotto il pulsante, durante il calcolo: "Servono alcuni secondi: usiamo un servizio pubblico gratuito che accetta una richiesta al secondo."

**Quanto costa.** Misure dal vivo dell'1/12/2026 (13:15–13:30 UTC), due per tragitto, da un computer di sviluppo. È il tempo che passa nell'interfaccia tra il clic e il risultato, cioè finché sono arrivati sia il percorso per la sedia a rotelle sia quello a piedi. *Prima*: ricavato dai tempi delle singole richieste, fatte una per volta per non superare il limite mentre lo si misurava (`/route` più la verifica più lenta, perché partivano insieme). *Dopo*: `POST /api/route` vero, con la coda.

| Tragitto | Richieste (prima → dopo) | Prima | Dopo |
|---|---|---|---|
| Pisa, Via Sant'Antonio → Cottolengo, 0,5 km | 4 → 4 | 0,09–0,20 s | 3,35–3,40 s |
| Pisa Centrale → Piazza dei Miracoli, 1,8 km | 5 → 3 | 0,24–0,39 s | 2,24–2,27 s |
| Milano, Brera → Garibaldi, 1,7 km | 5 → 3 | 0,37–0,48 s | 2,25–2,27 s |
| Roma, 6 km (tutti i candidati scartati, 422) | 5 → 5 | 0,72 s | 4,73–4,78 s |

Per una persona sola il tempo è circa 1,1 s per ogni richiesta dopo la prima. Con più persone insieme ci si mette in fila: sul primo tragitto (4 richieste a testa), due persone nello stesso istante hanno aspettato 5,6 e 7,8 s, tre persone 7,8, 10,0 e 12,2 s. In tutto il server porta a termine da 11 a 18 calcoli al minuto.

Cosa resta fuori: la coda vale per un solo processo (con più copie del server ognuna avrebbe la sua); OpenRouteService e Nominatim non sono server di routing FOSSGIS e hanno i loro limiti (Nominatim ha già il suo secondo di intervallo in `server/api.ts`). Se questi tempi non bastano le strade sono: un'istanza propria di Valhalla (open source, servono i dati dell'Italia), mostrare il percorso per la sedia a rotelle senza aspettare quello a piedi (1,1 s in meno a ogni calcolo), una memoria delle risposte per i tragitti ripetuti, meno alternative.

### La verifica segue il percorso

`server/safety.ts` chiede a Valhalla `/trace_attributes` con `shape_match: walk_or_snap`: prima il percorso viene seguito tratto per tratto sulla rete (*edge walk*); se non riesce, viene agganciato alla rete come una traccia GPS (*map matching*). I tipi di strada restituiti valgono solo se i tratti riconosciuti sono quelli del percorso, e non è scontato.

- **Perché l'edge walk fallisce.** Misurato a Firenze per bisezione: i prefissi del percorso si seguono fino a un attraversamento di Via dei Bentaccordi fatto di due tratti di 1,1 m e 0,7 m (tre nodi in meno di 2 m), quelli che lo superano no. Dal sorgente di Valhalla (`src/thor/route_matcher.cc`, letto, non provato sull'istanza): i nodi si riconoscono confrontando le coordinate con una tolleranza di 0,00002° (circa 2 m) e per ogni punto del percorso si ricorda quali tratti sono già stati provati; con nodi più vicini della tolleranza un nodo vicino può essere preso per quello giusto e lasciare "già provati" i tratti di quello giusto. Non dipende dal formato della geometria né dai tratti parziali all'inizio e alla fine (i prefissi riescono), né dalla precisione (6 decimali, 0,1 m).
- **Perché l'aggancio finiva sulla via parallela.** Di norma il map matching non usa i punti a meno di 10 m dal precedente (`interpolation_distance`). Un marciapiede ha molti punti ravvicinati: ignorandoli, la carreggiata accanto diventa la via più semplice. Con `trace_options: { interpolation_distance: 0 }` ogni punto del percorso viene usato e la geometria riconosciuta coincide con quella del percorso.
- **Rete di sicurezza.** `compareTrace` confronta comunque le due geometrie: un tratto riconosciuto che si scosta dal percorso di più di `TRACE_MATCH_M` = 1 m è un'altra via e viene ignorato; i pezzi di percorso che nessun tratto valido copre diventano segmenti `unverified` (lunghezza in `safety.unverifiedM`, geometria presa dal percorso, senza nome). Un tratto non verificato non riceve un tipo di strada: non è segnalato come carreggiata, non conta come marciapiede, non fa scartare il percorso, ma il percorso non è "verificabile" e nella scelta tra alternative pesa come la carreggiata. I pericoli sui tratti seguiti (strade principali, scale) restano e fanno scartare il percorso come prima. Se nessun tratto sta sul percorso la verifica vale come non disponibile (`checked: false`).

Misure dal vivo del 1/12/2026 sull'istanza pubblica FOSSGIS. Dei 16 percorsi misurati il 21/11/2026, 3 avevano una geometria riconosciuta diversa dal percorso (fino a 8,7 m): Firenze Santa Croce → Santa Maria Novella (4 falsi tratti "in strada", 183 m in tutto, tra cui Via della Spada 62 m e Via del Sole 111 m, mentre il percorso segue i marciapiedi), Bologna stazione → Piazza Maggiore (53 m dati per pedonali erano di un'altra via) e Firenze SMN → Ponte Vecchio (1,3 m). Con `interpolation_distance: 0` lo scarto è 0 m in tutti e tre e il percorso di Firenze risulta tutto su marciapiedi, attraversamenti e zone pedonali. Senza quell'opzione, la sola rete di sicurezza sulle stesse risposte dà 201 m non verificati a Firenze e 61 m a Bologna, e nessun tipo di strada sbagliato.

I cinque "tutti i percorsi scartati" (422) trovati nella stessa misura non dipendono da questo: in tutti i candidati la geometria riconosciuta coincide con il percorso (scarto ≤ 0,1 m) e il percorso corre davvero sulla linea della carreggiata di strade `secondary` o `tertiary` che Valhalla dà senza marciapiede (Milano Brera → Garibaldi e San Babila → Porta Venezia, Roma Termini → Colosseo, Napoli Dante → Plebiscito e Centrale → Bellini). La regola non è stata allentata. In molti di quei tratti però OpenStreetMap dice `sidewalk:both=separate`: il marciapiede è disegnato come via a parte e il router non lo usava. Il perché, e che cosa è cambiato nella richiesta, è nella sezione che segue.

### Marciapiedi e vie pedonali prima della carreggiata

Nei cinque 422 qui sopra il percorso stava sulla linea della carreggiata accanto a marciapiedi mappati. Misura del 1/12/2026 sull'istanza FOSSGIS (versione dichiarata da `/status`: `3.9.3-abbd278`, cioè 3.9.3 più 7 commit; dati del giorno), tratto per tratto: way e nodi con Overpass, `/locate` sui marciapiedi, percorsi fatti passare dal marciapiede con un punto intermedio. Ogni diagnosi è stata ricontrollata in modo indipendente.

- **I marciapiedi c'erano.** In quasi tutti i tratti il marciapiede è una via a parte (`footway=sidewalk`) su uno o due lati, collegata alla rete da attraversamenti, presente nel grafo con accesso per sedia a rotelle e senza tag che la escludano. Se il percorso è fatto passare di lì, Valhalla la percorre: costava solo di più, da +0,1 % a +8,3 % sul costo dell'intero percorso (Corso Venezia a Milano, lato ovest: +1,1 % per evitare 779 m di carreggiata). Fuori da questo intervallo due casi legati alla pendenza registrata nel grafo: il marciapiede est di Piazza Dante a Napoli (+25 %) e Viale Majno a Milano, dove il marciapiede costava meno ma per raggiungerlo bisognava cambiare lato 177 m prima. Anche il raccordo `sidewalk=no` di Viale Sturzo (Milano, 18 m) ha accanto attraversamenti mappati: +9 m.
- **Perché costavano di più** (sorgente di Valhalla a quel commit, `src/sif/pedestriancost.cc` e `src/mjolnir/pbfgraphparser.cc`; la versione che ha costruito i dati dell'istanza non si può controllare, ma i costi misurati tornano con queste tabelle). Un metro di carreggiata senza marciapiede e un metro di marciapiede hanno lo stesso costo: non c'è nessun termine per la classe della strada né per il marciapiede che manca. `sidewalk=separate` e tutti i tag `sidewalk:left|right|both=*` non lasciano traccia sul tratto di strada (conta solo `sidewalk=both|yes|left|right|shared|raised`), e niente collega una strada al suo marciapiede mappato a parte. Lasciare la strada costa invece secondi: 5 a ogni passaggio tra una via con nome e una senza (i marciapiedi non hanno nome), e per ogni carreggiata attraversata 1 (via minore), 2 (`tertiary`), 3 (`secondary`) o 5 (`primary`). In più il grafo registra la pendenza tratto per tratto, e tra marciapiede e carreggiata affiancati esce diversa anche dove il modello di quote dell'istanza dà la stessa salita (misurato in Via Gioberti a Roma: 13,3 % sul marciapiede contro 10 % sulla carreggiata; il meccanismo non è stato letto nel sorgente).
- **Che cosa chiede ora il server.** Per il profilo sedia a rotelle `sidewalk_factor: 0.5` e `walkway_factor: 0.5` (`SIDEWALK_AND_WALKWAY_FACTOR` in `server/routing.ts`; valori ammessi da 0,1 a 100000). Nel sorgente, e così risponde l'istanza, il primo vale per i marciapiedi mappati a parte (da Valhalla 3.9.0) e per le strade con il marciapiede indicato, il secondo per vie e percorsi pedonali (`footway`, `pedestrian`); la documentazione di Valhalla li descrive in un altro modo, e `walkway_factor` da solo non sconta i marciapiedi mappati a parte (misurato). Vale solo per i percorsi calcolati da Valhalla; il percorso a piedi di confronto resta quello standard.
- **Mai `sidewalk_factor` da solo.** Misurato: Torino Porta Nuova → Piazza Castello passava da percorso accettato a 422 (da 47 a 200 m su strade principali nei tre candidati) e a Bologna, stazione → Piazza Maggiore, il primo candidato da 1525 a 2040 m. La spiegazione più probabile, coerente con il sorgente: con i marciapiedi a metà costo e le vie pedonali a costo pieno il percorso lascia le seconde per i primi. Sono stati provati solo valori uguali per i due fattori.
- **Perché 0,5.** A 0,7 Roma Termini → Colosseo resta scartato; a 0,6, 0,5 e 0,33 no (valori intermedi non provati). Con 0,33 passa anche Napoli Centrale → Bellini, con 2702 m contro i 2005–2099 dei candidati scartati; Roma viene 2281 m senza carreggiata invece di 2367 m con 32 m, Torino 1248 m invece di 1175. Si è tenuto 0,5: risolve gli stessi tre casi di 0,6, con più distanza dalla soglia, e cambia meno il comportamento di prima. Aggiungere `maneuver_penalty: 0` peggiora: Roma e Milano Brera tornano a 422 per pochi metri di strada principale.
- **La regola di scarto non cambia**, e un tratto `sidewalk=separate` percorso in carreggiata resta "strada senza marciapiede": la verifica non può sapere che accanto c'è un marciapiede.
- **Il primo candidato non è più sempre il più breve.** Con queste opzioni Valhalla ordina i candidati per costo, e un'alternativa può essere più corta di qualche metro. La scelta tra i candidati non scartati (`chooseSafest`) è quella di prima: meno carreggiata e meno tratti non verificati, poi il più corto. Il percorso restituito può quindi essere un'alternativa di Valhalla e non il suo primo candidato (nei due tragitti di controllo di Firenze: 1555 m invece di 1565, 1376 m invece di 1380). "Il più breve" nelle spiegazioni della scelta è ora il candidato davvero più corto: prima era il primo della lista, e in quei due tragitti compariva "in una parte del più breve non siamo riusciti a controllare il tipo di strada" senza che ci fosse un tratto non verificato.

Stesse richieste con il codice del server (`getRoute`), prima e dopo, del 1/12/2026. I dettagli dei percorsi scartati vengono dalla stessa richiesta rifatta con gli strumenti di misura, perché un 422 non li riporta.

| Tragitto | Prima | Dopo |
|---|---|---|
| Milano San Babila → Porta Venezia | 422 (Corso Venezia 779 m in carreggiata, o Corso Monforte) | 1224 m; 12 m in carreggiata in Piazza San Babila (non strada principale). Parte nel mezzanino della metropolitana (63 m in galleria) e sale con un ascensore, come i candidati di prima; attraversa Via Boschetti dove sono mappati due cordoli `kerb=raised` |
| Roma Termini → Colosseo | 422 (503 m su strade principali, percorso di 2179 m) | 2368 m; 32 m in carreggiata in Via Mecenate |
| Milano Brera → Garibaldi | 422 (in tutti i candidati 18 m sul raccordo `sidewalk=no`) | 1728 m senza tratti in carreggiata: vie pedonali, marciapiedi e 131 m di attraversamenti; non passa più dal raccordo (way 179244689) |
| Napoli Dante → Plebiscito | 422 (100 m) | 422: restano i primi 28 m |
| Napoli Centrale → Bellini | 422 (303–382 m) | 422: 3 m all'inizio in due candidati, 70 m in un altro |
| I cinque tragitti demo di Pisa | accettati | identici (stessa lunghezza, stessi tratti in strada) |
| Firenze Santa Croce → SMN; SMN → Ponte Vecchio | 1576 m; 1369 m | 1555 m; 1376 m |
| Bologna stazione → Piazza Maggiore | 1525 m | 1574 m |
| Torino Porta Nuova → Piazza Castello | 1213 m | 1175 m |
| Pisa Centrale → Piazza dei Miracoli | 2500 m (i due percorsi più brevi scartati: 538 e 433 m su strade principali) | 1836 m |

Su altri dieci tragitti scelti per mettere in difficoltà le opzioni (parchi e lungofiume, città in collina, stazioni, un paese senza marciapiedi; misurati con gli strumenti, non con `getRoute`) nessun peggioramento: Roma Piazza Trilussa → Borgo passa da 422 a un percorso di 1440 m, a Marina di Pisa la carreggiata scende da 1070 a 28 m con 69 m in più, tre restano identici, cinque restano 422 con gli stessi o meno metri su strade principali (a Lucca da 141 a 7, quelli per raggiungere l'attraversamento di Viale Cavour).

Limiti. Dove non è detto altro sono misurati.

- **Il punto di partenza.** Valhalla aggancia partenza e arrivo al tratto più vicino, e queste opzioni non lo cambiano. Napoli Dante → Plebiscito resta scartato per questo: il punto scelto è dentro la piazza pedonale, il tratto collegato più vicino è la linea della carreggiata (13 m) e da lì il primo attraversamento è a 28 m; dopo quei 28 m non restano tratti di strada principale senza marciapiede. A Napoli Centrale contano aggancio e costo insieme: il punto è a 3 m dalla carreggiata di Piazza Garibaldi, e due candidati fanno 16 m di primo tratto (ignorato dalla regola) e 3 m su una seconda way senza marciapiede indicato (1081241990), che conta perché 3 m è esattamente la soglia sotto cui un tratto è ignorato; dallo stesso punto un percorso senza strada principale esiste (è quello che passa con 0,33). Far partire il percorso dal marciapiede più vicino sposterebbe la partenza senza che il pezzo saltato sia calcolato né verificato, anche quando attraversa la strada: non è stato fatto. Provato: `radius` da solo non sposta la partenza; `rank_candidates` non è stato provato.
- **Strade con il marciapiede indicato.** `sidewalk_factor` dimezza anche il costo dell'asse delle strade con `sidewalk=both|left|right`. Lì il percorso è disegnato in mezzo alla carreggiata, la verifica lo conta come strada con marciapiede, senza avvisi, e gli ostacoli mappati su un marciapiede disegnato a parte non compaiono. Era così anche prima; ora quelle strade attirano di più. Un candidato di San Babila → Porta Venezia fa 441 m sull'asse di Viale Majno (taggato `sidewalk=both` pur avendo il marciapiede a parte) e risulta "verificabile"; non è stato scelto.
- **Che cosa resta a costo pieno** (dal sorgente). Attraversamenti, sentieri (`path`), ciclabili aperte ai pedoni, scale mobili e ascensori non hanno un fattore, quindi rispetto a marciapiedi e vie pedonali ora pesano il doppio; così anche le strade residenziali senza marciapiede indicato, le strade di servizio e quelle a priorità pedonale (`living_street`, 0,96), che hanno opzioni proprie, non toccate. Nessuno dei tragitti misurati contiene `path` o `living_street`. Gallerie e passaggi interni contano invece come vie pedonali e costano la metà.
- **Meno alternative, percorsi più lunghi.** In tre dei dieci tragitti in più Valhalla ha restituito meno candidati (da 3 a 1 a Lucca). Un percorso che prima era accettato solo perché tutto in carreggiata su strade minori può non essere più tra i candidati: se quelli nuovi avessero tutti qualche metro di strada principale diventerebbe un 422. Non è successo in nessuno dei 25 tragitti. Su due tragitti lunghi di prova, non verificati tratto per tratto, il percorso passa da 7726 a 8202 m (Roma) e da 8153 a 8230 m (Milano).
- **Carico sull'istanza.** Il sorgente moltiplica la stima usata dalla ricerca per ogni fattore sotto 1 (0,5 × 0,5), mentre il costo minimo reale per metro è 0,5: la ricerca esplora più rete. Su quei due tragitti la risposta di `/route` di Valhalla è arrivata in 0,12–0,15 s senza le opzioni (alla seconda richiesta; 0,38–0,40 alla prima) e in 0,28–0,32 s con. Sono quattro misure per parte, non un benchmark; il tempo totale di `/api/route` non è stato misurato.
- **Dati.** Dove il marciapiede non è mappato o non è collegato il percorso resta in carreggiata, e la regola continua a scartarlo o a segnalarlo. I punti trovati (aree pedonali senza collegamenti in Piazza Garibaldi e Piazza De Nicola a Napoli, attraversamenti non collegati ai marciapiedi) sono elencati nella pull request "Percorsi: marciapiedi e vie pedonali prima della carreggiata", da correggere in OpenStreetMap.

### Sul percorso o accanto

`src/lib/analysis.ts` decide, per ogni elemento OSM vicino al percorso, se il percorso ci passa sopra. Il percorso è calcolato sulle vie di OpenStreetMap: la sua linea coincide con quella delle vie che usa e passa esattamente sui loro nodi.

| Elemento | È sul percorso se | È "accanto" se (solo ostacoli noti) |
|---|---|---|
| nodo (cordolo, barriera, attraversamento) | il percorso gli passa entro `ON_M` = 1 m | è entro `POINT_M` = 5 m |
| via (scale, fondo, larghezza…) con `safety.wayIds` | il suo id è tra le way percorse | resta entro `LINE_M` = 4 m dal percorso per almeno 15 m, o metà della sua lunghezza |
| via senza `safety.wayIds` | coincide col percorso (entro `ON_M`) per almeno 15 m, o metà della sua lunghezza | come sopra |

- `safety.wayIds` sono gli id delle way percorse secondo `/trace_attributes`. Il server li restituisce solo se la geometria riconosciuta coincide con quella del percorso per intero (scarto ≤ 1 m, `TRACE_MATCH_M` in `server/safety.ts`; vedi "La verifica segue il percorso"): basta un tratto non verificato perché gli id manchino. Senza id (anche per il percorso a piedi di confronto, per i percorsi registrati della landing e per il ripiego OSRM) decide la geometria.
- Gli ostacoli noti sul percorso sono i punti di attenzione numerati. Quelli accanto (`RouteAnalysis.nearby`) non sono numerati e non entrano nel conteggio, ma non spariscono: stanno in un elenco a parte, "Accanto al percorso, da controllare sul posto", restano disegnati sulla mappa e tolgono l'esito tranquillo ("Nessun ostacolo noto").
- Nel confronto con il percorso a piedi (`src/lib/compare.ts`) un ostacolo conta come "evitato" solo se il percorso per sedia a rotelle non lo ha né sopra né accanto: i due percorsi sono analizzati con informazioni diverse (solo il primo ha gli id delle way).
- Le altre informazioni (possibili difficoltà, scivoli, attraversamenti) vicine ma non sul percorso riguardano un'altra via e non si elencano. Anche la quota di percorso con dati sul fondo conta solo le vie percorse.

Perché due classi. Fino al 21/11/2026 bastava la vicinanza (4 m per le vie, 5 m per i nodi), tarata sulla zona demo di Pisa. Misura su 11 percorsi di 1–2 km nei centri di Milano, Roma, Torino, Napoli, Bologna e Firenze, confrontando ogni ostacolo noto con le way davvero percorse: 47 segnalati, 13 sul percorso, 34 accanto (26 erano scale a 1–4 m dal tracciato, come gli ingressi della metropolitana: una via corta bastava sfiorarla). Con la regola attuale, sugli stessi percorsi: 14 sul percorso (13 giusti, più un cordolo a 1 m su un attraversamento non percorso) e 33 accanto; nessun ostacolo davvero sul percorso è finito tra quelli accanto. Sui cinque tragitti demo di Pisa: da 10 a 8 sul percorso (7 giusti) e 2 accanto. La misura è sui percorsi di allora: con la preferenza per marciapiedi e vie pedonali i percorsi fuori da Pisa sono cambiati e il conteggio non è stato rifatto.

Limiti noti: i dati di Valhalla e le nostre celle OSM hanno date diverse, quindi una way divisa o ridisegnata nel frattempo può non risultare tra quelle percorse (un ostacolo noto finirebbe tra quelli accanto, non sparirebbe); senza id, una scala disegnata esattamente sulla linea del percorso (ingresso della metropolitana sotto una piazza) conta come sul percorso.

## Flusso 2 — Segnalazione e ricalcolo

```mermaid
sequenceDiagram
  participant U as Chi segnala
  participant B as Browser
  participant S as Server
  participant G as Gemma
  participant V as Valhalla
  U->>B: punto sulla mappa + testo (+ foto, anche dettati)
  B->>S: POST /api/reports/draft {description, photo}
  S->>G: prompt + foto → JSON (tipo, riassunto, gravità solo se esplicita, domanda, blocca il passaggio?)
  G-->>S: risposta
  S->>S: validazione dello schema; se non valida o assente → regole a parole chiave, dichiarate
  S-->>B: bozza (draftId + interpretazione)
  U->>B: conferma o corregge tipo, "si passa?", risposta alla domanda
  B->>S: POST /api/reports {draftId, lat, lng, blocking, answer, category}
  S->>V: /locate → punto sulla via più vicina e distanza
  S->>S: impact = avoid | caution | unlocated (shared/rules.ts); stato = "da controllare"
  S-->>B: Report salvato
  B->>B: reroute.ts: l'ostacolo va evitato ed è a ≤ 3 m dal percorso attivo?
  alt sì
    B->>S: POST /api/route (stesso from/to; le risposte superate vengono scartate)
    S-->>B: nuovo percorso
    B->>B: verifica geometrica → "percorso aggiornato" oppure "nessun percorso alternativo"
  else no
    B->>B: "il percorso non cambia" / "ostacolo non localizzato" / "non blocca il passaggio"
  end
```

Regole in `shared/rules.ts` (un solo punto da cambiare):

| Soglia | Valore | Significato |
|---|---|---|
| `SNAP_MAX_M` | 15 m | oltre questa distanza dalla via più vicina l'ostacolo è "non localizzato" |
| `ON_EDGE_M` | 3 m | un ostacolo agganciato alla rete è sul percorso se il percorso passa entro questa distanza (marciapiede e carreggiata paralleli distano 4–10 m) |
| `RAW_NEAR_M` | 15 m | tolleranza quando l'aggancio non è disponibile (si usa il punto toccato) |
| `AVOID_HALF_M` | 5 m | semilato dell'area esclusa dal routing |

`routingImpact(categoria, blocca, distanzaAggancio)`: bloccante (per chi segnala o per l'analisi) o scale → `avoid`; "si passa" detto da chi segnala → sempre `caution`; da evitare ma lontano da ogni via → `unlocated`.

## Flusso 3 — Voce

```mermaid
flowchart LR
  M[Microfono] -->|MediaRecorder, max 30 s / 2 MB| D[useDictation]
  D -->|multipart audio| T[/api/voice/transcribe]
  T -->|controllo formato e dimensione| EL1[ElevenLabs Scribe v2<br/>language ita]
  EL1 -->|testo| D
  D -->|spokenPlaceQuery: "Portami in X" → "X"| R[Ricerca indirizzo / campo descrizione]
  N[useVoiceNavigation<br/>GPS + istruzioni del routing] -->|testo| P[/api/voice/speak]
  P --> EL2[ElevenLabs Flash v2.5<br/>mp3]
  EL2 --> N
```

- Il testo trascritto non avvia mai da solo un'azione irreversibile: la destinazione va scelta dall'elenco, la segnalazione va confermata.
- Le istruzioni lette sono quelle di Valhalla (`language: it-IT`), agganciate agli indici della geometria. Se anche una sola non torna, `maneuvers` è vuoto e la guida resta disattivata.
- La guida avanza con il GPS solo con precisione ≤ 35 m, posizione recente e sul percorso; altrimenti tace e lo dice. Richiede HTTPS o `localhost`.
- Il server limita le chiamate (intervallo minimo e serbatoio per tipo), accetta solo audio reale (controllo dei primi byte), non conserva né audio né trascrizioni.

## Dati OpenStreetMap

I dati coprono tutta l'Italia. `npm run osm:build` (`scripts/build-osm.ts`) li costruisce così:

1. scarica l'estratto dell'Italia (2,3 GB; Overpass a questa scala risponde con errori e timeout già sulla sola Toscana). Le sorgenti sono due, in ordine (`EXTRACT_SOURCES` in `scripts/osm-extract.ts`): Geofabrik e, se non risponde dopo quattro tentativi in tre minuti e mezzo, OpenStreetMap France. La seconda serve perché dal 23/11/2026 Geofabrik rifiuta le connessioni dalle macchine di GitHub Actions. Quale sorgente è stata usata finisce nel campo `source` dell'indice;
2. `osmium tags-filter` tiene gli stessi oggetti della vecchia query Overpass (way pedonali, way con `sidewalk`, nodi `kerb`/`crossing`/`barrier`, tutto ciò che ha `wheelchair`);
3. `osmium export` scrive un elemento per riga; quelli fuori dall'area dell'app (`inArea`, l'estratto sborda di poco oltre confine) si scartano;
4. `normalizeOverpass` (stessa classificazione di prima) → griglia, scritta da `TileWriter` una zona alla volta: due milioni di elementi non stanno comodi in memoria.

**Griglia.** Gli elementi sono divisi in celle: le tile "slippy map" di livello 14, circa 1,8 km di lato (`shared/tiles.ts`). Ogni cella è un file `osm-tiles/14/<x>/<y>.json`. `index.json` elenca le celle e quanti elementi utili contiene ognuna, in forma compatta (per ogni colonna, tratti di valori consecutivi: 208 kB, 67 kB compressi, invece di oltre 1 MB). Le celle non contengono etichette (si ricalcolano dai tag nella lingua scelta), né fonte o nome (sono nei tag); le coordinate hanno 6 decimali. Una linea a cavallo di più celle è salvata intera in ognuna e il browser scarta i doppioni. Numeri del 16/11/2026: 2.078.357 elementi, 64.157 celle, 693 MB in tutto; cella mediana 3,5 kB, la più grande (centro di Milano) 1,6 MB, 178 kB compressa. Il build dura circa un minuto dopo il download.

**Chi serve le celle.** In sviluppo e con `npm start` il server (`/api/osm/index.json`, `/api/osm/14/x/y.json`, compresse con gzip). Il browser (`src/lib/osmTiles.ts`) scarica le celle della zona guardata da zoom 16 in su, e quelle attraversate dal percorso (non tutto il suo riquadro); ne tiene in memoria al massimo 80; una cella che non esiste è una cella senza elementi. Non esiste una richiesta che restituisca l'intero Paese. Nel build per GitHub Pages le celle sono file statici in `data/osm/`, ma ridotte (`writeLandingTiles`): la landing disegna solo gli ostacoli noti, quindi restano quelli, e solo le celle dei tragitti demo sono complete. Così il sito pesa ~60 MB invece di ~700 (il limite di Pages è 1 GB); l'indice è quello vero.

**Dove stanno i file.** Non nel repository: `server/data/osm-tiles/` è ignorata da git. Il workflow `.github/workflows/osm-data.yml` esegue `npm run osm:build` ogni lunedì e pubblica l'archivio (~125 MB) come allegato della release `osm-data`; `npm run osm:download` lo scarica (lo fa anche il workflow di Pages prima del build). Se la cartella manca, `ensureTiles` la crea dallo snapshot demo `server/data/osm-pisa.json` (Overpass, zona universitaria di Pisa, `npm run fetch:osm`): l'app parte comunque e la legenda dice che i dati sono solo quelli di Pisa.

**Sentieri.** La maggior parte degli `highway=path` sono sentieri di campagna o di montagna (in Toscana 48.700 su 50.500). La regola (`isTrail` in `shared/osmClassify.ts`): un `path` è un sentiero se non ha il tag `wheelchair` e ha un tag da escursionismo (`sac_scale`, `trail_visibility`, `mtb:scale`) oppure nessun indizio urbano (fondo pavimentato, `foot`/`bicycle=designated`, `segregated`, `lit=yes`). I 193.531 sentieri che hanno un'informazione classificabile restano nelle celle con `trail: true`: non vengono disegnati e non contano nella quantità di dati di una zona, ma se il percorso calcolato ne usa uno l'avviso compare ("Sterrato", "Pendenza sconosciuta").

**Quanti dati ci sono.** Fuori dai centri delle città i dati sull'accessibilità sono pochi: 16.632 celle su 64.157 non hanno nessun elemento utile, 42.884 ne hanno meno di 50, solo 4.641 di più. L'app lo mostra in tre modi, senza mai dire che una zona o un percorso è accessibile:
- sulla mappa (`CoverageLayer.tsx`) un tratteggio fitto dove non ci sono dati, rado dove sono pochi (fino a 49 elementi per cella), niente dove sono di più; fuori dall'Italia e in mare un velo uniforme. Da lontano le celle sarebbero più piccole di un pixel: si disegnano blocchi di celle con il livello della loro media;
- una riga di testo sotto la mappa dice quanti elementi ci sono nella zona guardata e che nessuno li ha controllati;
- l'esito di un percorso avvisa quando si conosce il fondo per meno del 25% del tragitto (`LOW_COVERAGE` in `src/lib/verdict.ts`): "nessun ostacolo noto" lì vuol dire soprattutto "nessun dato".

**Area.** `inArea()` (`shared/area.ts`) controlla che un punto sia dentro uno dei contorni semplificati (`shared/region.ts`: le 20 regioni e le isole, 71 contorni, 4.367 punti, tolleranza 800 m) o entro 2 km da essi. Si usano le regioni e non il confine di Stato perché in OpenStreetMap quest'ultimo comprende le acque territoriali. Vale per partenza e arrivo, segnalazioni, posizione GPS e risultati della ricerca; Nominatim e i limiti della mappa usano il riquadro che contiene l'Italia. San Marino resta fuori (sta tra due regioni), la Città del Vaticano dentro.

`server/osm.ts` traduce i tag in un modello unico:

| Certezza | Esempi di tag | Uso |
|---|---|---|
| ostacolo noto | `highway=steps`, `kerb=raised`, `wheelchair=no`, `width<0.9` | elenco "Lungo il percorso", evidenza sulla mappa |
| possibile difficoltà | `surface=sett`, `smoothness=bad`, `incline>6%`, `barrier=bollard` | "Più dettagli", mappa da vicino |
| elemento utile | `kerb=lowered`, `wheelchair=yes` | confronto, mappa da vicino |
| informazioni mancanti | attraversamento senza `kerb` | "attraversamenti senza informazioni" |

L'accessibilità dei luoghi (`wheelchair=*` su negozi ed edifici) è un livello a parte e non conta come ostacolo sul percorso.

## Design system

`src/styles.css` definisce tutto con variabili CSS: colori (tema chiaro e scuro automatici), superfici di vetro (`backdrop-filter` con superficie piena come ripiego), raggi, spazi, tipografia (Atkinson Hyperlegible Next). I colori dei marker vengono dalla palette Okabe-Ito, leggibile con deficit cromatici, e ogni stato ha anche una forma o un'icona: mai solo il colore. La mappa di base è vettoriale (`BaseMap.tsx`: stile "Liberty" di OpenFreeMap disegnato da MapLibre GL dentro Leaflet, così marker, percorsi e copertura restano quelli di prima). MapLibre e il suo worker si scaricano a parte, solo quando serve una mappa. Se lo stile non arriva entro 8 secondi, se il worker non parte o se manca WebGL, si torna alle tile raster di OpenStreetMap desaturate via CSS. Si aspetta lo stile e non il primo disegno, perché in una scheda in secondo piano il browser non disegna. Nel tema scuro il canvas viene invertito via CSS mantenendo le tinte.

## Test e verifica

- `npm test`: 280 test Vitest senza rete (servizi esterni simulati). Coprono classificazione OSM, griglia e sentieri, confine regionale, analisi del percorso, routing sicuro e i 7 scenari di ricalcolo, coda delle richieste ai server di routing, regole, AI e fallback, voce, API.
- Prove dal vivo (non automatizzate nel repository): `npm run check:ai` per Gemma; script Playwright con microfono simulato per dettatura e guida vocale; i cinque percorsi demo del README.
