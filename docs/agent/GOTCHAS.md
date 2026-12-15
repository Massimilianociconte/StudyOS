# Invarianti e limiti

- Lo scraping universitario parte solo dalla CLI, usa Firecrawl in loopback e
  controlla anche la destinazione finale dei redirect.
- `barb:sync` scrive report e candidato nella cache; `barb:apply` aggiorna
  atomicamente l'overlay versionato solo se l'acquisizione è completa e il
  dataset è valido; `--force` richiede una revisione manuale del report.
- Il vault cifra IndexedDB, mentre la sync Supabase invia ancora JSON non
  cifrato. Non descriverla come cifratura cloud end-to-end.
- SQL nuovo (tabelle e funzioni): i privilegi predefiniti di Supabase danno tutto ad `anon` e
  `authenticated` su ogni oggetto nuovo di `public`, e `revoke … from public` non li toglie.
  Ogni tabella: RLS attiva, `revoke all … from anon`, niente `TRUNCATE` ad `authenticated`.
  Ogni funzione definer: `set search_path` e `revoke … from public, anon`. Niente FORCE RLS (le
  definer sono il passaggio controllato). Le colonne generiche di `verify.sql`
  (`tables_rls_ready`, `anon_closed_ready`, `definer_functions_ready`, `security_issues`)
  scoprono le dimenticanze in ogni tabella di `public`; una definer eseguibile da `authenticated`
  va letta a mano (deve limitarsi a `auth.uid()`, alle condivisioni o a un segreto). Mai salvare
  email dove altri le leggono: membri, inviti di gruppo e condivisioni hanno
  `email`/`recipient_email`/`grantee_email` null. Le pulizie una tantum (es. `names_from_email`)
  girano solo senza il loro segno in `studyos_migrations`. Vedi
  [../security-data.md](../security-data.md).
- Il lock del vault e l'applicazione di dati remoti richiedono una scrittura
  IndexedDB confermata. Gli errori di push non eliminano voci dall'outbox.
- La baseline di persistence.ts dice cosa c'è su disco, ma il browser può svuotare IndexedDB con la
  scheda aperta (Dexie riapre un database vuoto senza errori). Il diff non lo vede: una scrittura che
  deve garantire «su disco c'è tutto» (oggi la prima sync, prima dei segni `migrated`/cursore) usa
  `rewriteLocalCopy()`, non `requestPersist()`. Nelle prove: CDP `Storage.clearDataForOrigin`
  (`storageTypes: "indexeddb"`), e righe più vecchie di 60 s rispetto al cursore (`CURSOR_OVERLAP_MS`),
  altrimenti il pull successivo le rilegge e nasconde il problema.
- La sync cloud aggiornata richiede la funzione `push_studyos_rows` definita in
  `supabase/schema.sql` prima dell'uso; senza migrazione il client conserva la
  coda e mostra un errore.
- File dei materiali: i byte non entrano mai nelle righe sincronizzate. Un file nuovo va prima
  nella copia locale (Dexie `attachmentFiles`/`attachmentBytes`, cifrata dal vault), poi nel bucket
  privato `studyos-files` (`supabase/storage.sql`, 25 MB, tipi ammessi) in `<uid>/<id>`; la riga ha
  solo `storedFile` (`local` → `cloud` a caricamento confermato), chiave protetta della
  condivisione e mai data agli agenti. I file incorporati di prima (`dataUrl`) si migrano da soli e
  perdono i byte solo dopo il caricamento. I file si scaricano sempre, mai aperti nella pagina.
  `attachmentSync.ts` (supabase-js) solo con `import()`. Mai togliere un oggetto o una copia
  perché il materiale manca in memoria (dispositivo svuotato a metà caricamento): gli oggetti si
  tolgono solo con la riga eliminata nel cloud da 90 giorni o con «Cancella anche dall'account».
  Le riscritture in sottofondo usano `backgroundStamp` (+1 ms) e aspettano il primo pull della
  sessione; il server non riporta `storedFile` da `cloud` a `local`. Uscendo con la password
  dell'app attiva, i file non ancora caricati restano in chiaro: `CloudPanel` chiede se eliminarli.
  Design:
  [../superpowers/specs/2026-11-12-attachments-storage-design.md](../superpowers/specs/2026-11-12-attachments-storage-design.md).
- La UI BARB legge il dataset incluso nella build: dopo `barb:apply` occorre
  ricompilare e distribuire l'app per vedere l'aggiornamento in browser.
- La sync cloud non deve mai leggere lo stato con vault bloccato o app in
  caricamento: `cloudSync.ts` interrompe la passata (`SyncSuspendedError`)
  senza toccare outbox e cursori. Una voce put senza entità non è un tombstone.
- Una sola scheda attiva per profilo del browser (`src/lib/activeTab.ts`, decisa in
  `src/main.tsx` prima di montare `<App />`): blocco Web Locks `studyos-active-tab`
  tenuto per tutta la vita della pagina. Le altre schede mostrano solo `TabGuard`
  (niente `init()`, niente scritture, niente sync). Due schede attive si cancellavano i
  dati: col vault ogni salvataggio ricifra l'intera copia in memoria (vince l'ultima).
  «Usa questa scheda» → messaggio su BroadcastChannel → l'attiva chiama
  `handOffPersistence()` (flush completo, outbox compresa, poi stop) e si ricarica nella
  guardia; se il salvataggio fallisce resta attiva. «Usa comunque qui» (dopo ~3 s senza
  risposta) prende il blocco con `steal`: la scheda derubata chiama `haltPersistence()`
  senza salvare e si ricarica. Dopo lo stop `requestPersist` rifiuta con
  `PersistenceHaltedError` (la sync non avanza il cursore) e `storeReady()` della sync è
  falso. `shareSync`/`useSharedStore` non controllano lo stop: si fermano col
  ricaricamento. Nuove scritture fuori dallo store: controllare `isPersistenceHalted()`
  DENTRO la transazione, dopo ogni attesa (come `flush` dopo la cifratura e prima di ogni
  scrittura, e `outboxTransaction` in `cloudSync.ts`): una scheda congelata può perdere il
  blocco a metà. Il messaggio di passaggio è solo un indizio (qualsiasi pagina della stessa
  origine può mandarlo): l'attiva cede solo se `navigator.locks.query()` mostra una
  richiesta in coda per il blocco.
- Senza `navigator.locks` (browser vecchi; contesto non sicuro, es. dev su
  `http://<IP di rete>`) non c'è guardia: come prima, due schede possono sovrascriversi.
  Riparo minimo per il cloud: ogni voce dell'outbox porta `writer` (`OUTBOX_WRITER`, uno per
  caricamento di pagina) e, senza vault, `push` invia per le voci di un'altra pagina la copia
  più recente tra memoria e disco (`newerCopy`), così una scheda rimasta indietro non toglie
  la voce dell'altra inviando la sua copia vecchia. Col vault resta la copia in memoria.
  La lettura dal disco (`readStoredRows`, un `bulkGet` per collezione) avviene solo senza
  Web Locks (`singleActiveTab()` in `cloudSync.ts`): con la guardia è una lettura inutile.
  La guardia valuta comunque i moduli dell'app (import statico di `App`): niente effetti
  con scritture a livello di modulo; `init()` rilegge il timer dal disco perché quello
  letto all'apertura della guardia può essere vecchio.
- Outbox cloud: senza vault una voce put la cui entità non è in memoria non si scarta
  se la riga è ancora in IndexedDB: si invia quella (`planOrphanPuts`). Col vault si
  scarta come prima.
- unimi.it offusca a volte le email via Cloudflare (`/cdn-cgi/l/email-protection`):
  `parsers.ts` le decodifica prima di hash e parsing, altrimenti ogni check
  segnala pagine "cambiate" inesistenti.
- In build la CSP (vite.config.ts) consente script solo same-origin e connessioni
  solo verso il progetto Supabase configurato: nuove origini esterne vanno aggiunte lì.
- `normalizeExternalUrl`/`safeHref` (src/lib/safeUrl.ts) sono obbligatori per ogni
  link proveniente da dati utente, backup o sync (blocca `javascript:`).
- Le etichette vivono in `src/lib/labels.ts` (condivise: valori enum come priorità,
  stati, categorie, tipi di allegato, e testi della struttura o di più schermate) o in
  `src/lib/labels/<schermata>.ts` (testi di una sola schermata, caricati con lei; mai
  riesportati da `labels.ts`). La UI non mostra mai i codici interni (`high`, `todo`).
- Griglie Tailwind: ogni `grid` senza colonne esplicite ha `grid-cols-1`
  (`minmax(0,1fr)`), altrimenti il testo `nowrap`/troncato allarga la traccia
  implicita e la pagina sfora in orizzontale su mobile.
- Una riga flex con più `Tag` più un'icona fissa non si restringe (`min-width: auto`):
  nelle schede a due colonne su mobile (~170 px) i tag vanno in un gruppo `flex-wrap`,
  altrimenti l'icona esce dalla scheda e la colonna destra sfora la pagina.
- Gli eventi ripetuti (`recurrence`, `recurrenceUntil`) restano un solo record: le
  occorrenze si calcolano con `expandEvents` (src/lib/recurrence.ts) e non si
  salvano. Spostare o modificare un'occorrenza agisce sull'intera serie.
- Testo in colore accento: usare `var(--accent-ink)` (scurito nel tema chiaro),
  non `var(--accent)`, che su fondo chiaro non è leggibile.
- Dettagli e modifiche aprono `Drawer` (src/components/ui.tsx): pannello a destra su
  desktop, foglio dal basso su mobile, Esc/click fuori per chiudere, focus trap.
- Su mobile la barra in basso mostra 4 sezioni + "Altro" (foglio con tutte le altre):
  una nuova vista va aggiunta a `navItems` in AppShell.
- Layout per larghezza (AppShell): <640 px barra in basso + pulsante "+", 640–1279 px
   barra laterale compatta a icone (92 px), ≥1280 px barra laterale completa (288 px). Lo spazio
   utile è la larghezza meno la barra: a 768 px restano ~640 px, a 1024 ~880, a 1280 ~950.
  Scegliere i breakpoint delle viste su questi valori (due colonne affiancate da `lg`).
- Tailwind usa `hoverOnlyWhenSupported`: un'azione nascosta fino al passaggio del mouse va
  scritta con `can-hover:opacity-0 can-hover:group-hover:opacity-100`, mai `opacity-0` +
  `hover:`, altrimenti su tablet touch resta invisibile. Altezze: `dvh`, non `vh`.
- Preferenze personali (nome, foto, ore settimanali, CFU del corso, BARB visibile): entità
  sincronizzata `preferences` con id `main`, letta con `selectPreferences` (oggetto stabile).
  Non rimettere dati personali in `settings`, che restano del dispositivo. Tema e palette stanno nelle
  preferenze (seguono l'account) con una copia in `settings`: cambiarli solo con `updateAppearance`,
  mai con `updateSettings` (resterebbero su un solo browser). Densità e sezione all'apertura restano del
  dispositivo. `preferences` è un'entità sola in LWW: una modifica fatta prima del pull su un dispositivo
  rimasto indietro riscrive anche gli altri campi (colori delle tipologie compresi). L'id `main` è lo stesso
  in ogni account. Cambiando account (bindUser) con dati sul dispositivo la sync si ferma
  (`accountChoice` nello stato, badge «Scegli quali dati tenere») finché nel pannello Account non si
  preme «Mostra solo i dati di questo account» (fuoco iniziale) o «Aggiungi i dati di prima»
  (`chooseAccountSwitch`, vale solo per quell'accesso). Mai `confirm()`: senza risposta (finestre
  bloccate, Esc, app dentro un'altra app) valeva «unisci» (`accountSwitchStep`, P6). Anche con «unisci» le preferenze di prima si tolgono
  (`accountSwitch.ts` → `personalRemovals`), altrimenti l'ultima scrittura vince e nome e foto
  passano al nuovo account. Una nuova collezione «della persona» va in `PERSONAL_COLLECTIONS`.
  Alla prima sync di un account su un dispositivo (`firstSync`, anche dopo «Togli i dati da qui»
  o al primo accesso in assoluto, senza domanda) la copia dell'account di queste collezioni vince
  sempre su quella locale (`planMerge` `accountWins`): quella locale resta solo se l'account non
  ne ha. Solo alla prima unione (`cloud:merged:<utente>` in `meta`): se poi l'invio fallisce e
  `firstSync` riparte, una correzione fatta qui nel frattempo non torna indietro. Si azzera con il
  cambio di account e con il reset della cache locale. `updatePreferences` timbra con `laterStamp`:
  una copia con l'orario avanti non deve far rifiutare la correzione di nome e foto.
- Il cloud personale (`push_studyos_rows`) accetta lo stesso timbro solo con lo stesso contenuto.
  Ogni cambio a un'entità sincronizzata deve spostare `updatedAt` in avanti. Lo garantisce il
  flush della persistenza per tutti (`advanceStamps` in `persistence.ts`): un'entità cambiata
  il cui timbro non supera quello salvato (orologio indietro, codice che cambia il contenuto
  senza timbro, merge) prende `laterStamp` = max(adesso, precedente + 1 ms), e così il tombstone
  di un'eliminazione. Prima un orologio indietro rendeva perse le modifiche (il server teneva la
  copia «più recente») e alcune scritture (`ics.ts`, `groupSync`) non timbravano. Rete di
  sicurezza: un rifiuto a parità di timbro fa ripartire la copia di qui 1 ms dopo (`tieBreakStamp`).
- Gruppi pubblicati fuori dal cloud personale (`syncScope.ts`, `isServerBacked`): `studyGroups` e
  `groupResources` con `sharedAt`, `groupActivities` di un gruppo pubblicato, `groupInvites` di un
  gruppo pubblicato o non sul dispositivo non si inviano, non si applicano dal pull e non si
  riaccodano. La loro verità sono le tabelle dei gruppi (`groupSync`). Non rimetterli nel cloud
  personale: due fonti di verità facevano sparire e ricomparire un gruppo dopo un rientro e
  rinotificavano gli inviti a ogni pull. Vedi `docs/groups-sync.md`.
- Pull personale per chiave (`updated_at`, `id`), mai per posizione: con `range` una riga
  aggiornata tra due pagine scivolava in fondo e la successiva veniva saltata per sempre (il
  cursore la superava). Stessa regola per le righe condivise e per la bacheca dei gruppi.
- Prima di unire le righe del cloud si completa il flush locale (`requestPersist`): un'eliminazione
  non ancora scritta non deve essere resuscitata. Una riga del cloud per un'entità che qui non c'è
  ma è nella baseline salvata (eliminata ora, tombstone in arrivo) non si riapplica (`isPersisted`).
- jsonb rifiuta `\u0000` e i surrogati spaiati (mezza emoji da uno `slice`): `wellFormedForJsonb`
  pulisce il payload prima dell'invio. Un solo valore così faceva fallire per sempre il lotto di
  200 righe. Niente regex con lookbehind: Safari prima della 16.4 non la compila e l'app non parte.
- «Esci dall'account» esce solo da questo dispositivo (`signOut("local")`): con `global` si
  chiudevano anche gli altri dispositivi dell'account. «Togli i dati da qui» riusa il flusso di
  «Ho dimenticato la password» (`signOutThisDevice` poi `resetAllData({ propagate: false })`).
  Prima dello svuotamento si attende la sync in volo (`whenSyncIdle`); una passata che scopre la
  sessione cambiata si ferma (`SessionChangedError`) senza applicare righe né scrivere cursori.
- Impostazioni mostra una categoria per volta (elenco + dettaglio; su telefono il dettaglio è una
  pagina con Indietro). Le altre categorie non sono nel DOM: per portarci l'utente usare
  `requestSettingsSection(id)` + `setActiveView("settings")`, mai ancore `#settings-<id>` o
  `getElementById`. Con Impostazioni già aperte la richiesta arriva con `SETTINGS_JUMP_EVENT`.
  Nuove voci vanno nella categoria giusta di `SettingsView` e i testi in `labels/settings.ts`.
- Aggiungendo una collezione sincronizzata: registrarla in `collections.ts`, nuova versione
  Dexie in `db.ts`, backup parziali in SettingsView e incrementare `SYNC_SCHEMA`.
- I menu di scelta della materia usano `selectableSubjects` (niente materie archiviate o già
  superate, tranne quella selezionata). Le materie create dal libretto hanno stato "completed".
- Materia al 100% → "completed" da sola (`src/lib/subjectProgress.ts`): la regola è nello store
  (`updateTask`, `toggleTask`, `updateExam`), così vale per l'app, per gli agenti nel browser e
  per il connettore remoto, che eseguono le stesse azioni. Scatta solo sul **passaggio** da sotto
  100 a 100 e solo per un'attività appena segnata fatta o per la preparazione cambiata di un esame
  ancora da sostenere. Lo stato dell'esame da solo non conta: registrare il voto mette l'esame su
  «Sostenuto», la barra passa alle attività e senza questa esclusione la materia «arrivava al 100%»
  con l'avviso «voto da registrare». Mai al caricamento o alla sincronizzazione, né creando o
  eliminando attività ed esami. La notifica parte solo se il voto manca davvero.
  Una materia rimessa «In corso» a mano resta tale. Il progresso è lo stesso della barra in
  Materie (`subjectProgress`: preparazione del primo esame non sostenuto, altrimenti attività
  fatte; 100 solo con tutto fatto, mai per arrotondamento). Ogni completamento crea una notifica.
- «Voto da registrare» non è uno stato salvato: è "completed" senza riga nel libretto
  (`isGradePending` con `recordedSubjectIds`). Queste materie restano idonee per gli appelli
  (`isClosedForExams`); i ripassi invece vanno in pausa come per ogni "completed". Il connettore
  le segnala con `gradePending: true` in `studyos_list_subjects` e `studyos_get_subject`.
- Libretto: voto 18–30 con lode (vale 30 nella media) o idoneità (solo CFU). La media
  ponderata usa i CFU della materia; base di laurea = media × 110 / 30.
- Import .ics: `sourceUid` sull'evento evita i duplicati a ogni nuovo import; una regola
  settimanale su più giorni (BYDAY=MO,WE) diventa una serie per giorno.
- `sourceStamp` (evento importato, solo la serie, mai le righe dei giorni): sempre una stringa
  `"<file>.<evento>"`, due impronte cyrb53 in base 36. `<file>` = l'evento com'era nel file
  (testi, colore, inizio/fine/RRULE come sono scritti, il fuso a cui porta ogni TZID — nome IANA,
  o un'impronta del VTIMEZONE se il nome è inventato —, promemoria, «saltato»: uguale su ogni
  dispositivo, anche per le ore senza fuso); `<evento>` = come l'import l'ha scritto qui.
  Stesso `<file>` al prossimo import → le modifiche fatte qui restano; `<file>` diverso ma
  l'import scriverebbe lo stesso `<evento>` (stesso evento scritto in altro modo), o il file è
  uguale all'evento com'è adesso (il proprio export con le modifiche) → le modifiche restano e
  si aggiorna solo `<file>`, senza contarlo né avvisare; entrambi diversi → vince il
  file e l'anteprima lo dice (`editsReplaced`); senza impronta (import di prima) e uguale al
  file → si scrive solo l'impronta (non conta come aggiornato); diverso → vince il file, con
  avviso. Lo scrive solo `mergeIcsImport`: tolto da righe, figlie di una divisione e modifiche
  a mano (`repeat.ts`), mai agli agenti (`HIDDEN_FIELDS`, `NEVER_KEYS`). Con le condivisioni
  viaggia come un campo normale: non è in `PROTECTED_KEY` né in `v_protected` di
  `supabase/sharing.sql`, e se il client la togliesse una modifica di chi riceve la farebbe
  perdere al proprietario (il server non la conserva).
- «Saltato» nel .ics: `X-STUDYOS-STATUS:skipped` su un evento normale (niente STATUS:CANCELLED né
  EXDATE, così le altre app lo mostrano ancora). In import `STATUS:CANCELLED` vale «saltato»
  solo dentro un VCALENDAR con PRODID di StudyOS (i file vecchi); per ogni altra app è un
  annullamento vero.
- Proiezione del voto di laurea (`src/lib/graduation.ts`): solo Scienze biologiche (L-13) e
  BARB (LM-6) di UNIMI, con le regole delle fonti ufficiali elencate in `DEGREE_PROGRAMS`.
  Base = media ponderata × 110 / 30 per entrambi. Scienze biologiche: prova finale 18-19 → 2
  … 30/30L → 8 punti, lodi 2/3/4 → 0,2/0,4/1, Erasmus ≥70% "fino a" 1 punto. BARB: tesi 1–9
  punti, lodi senza punti. Lode di laurea e arrotondamenti non si calcolano. Se il corso
  cambia le regole, aggiornare la tabella, la data della fonte e `tests/graduation.test.mjs`.

- Stato UI (`src/lib/uiState.ts`, chiave `studyos-ui`): solo navigazione, mai contenuti.
  Ambito "tab" in sessionStorage (refresh della stessa scheda: date, ricerche, elemento
  aperto, scroll); ambito "device" anche in localStorage (modalità, ordinamenti, filtri,
  ultima sezione). Ogni valore salvato passa da un validatore (`oneOf`, `isNullableString`)
  e gli id di entità sparite vanno ignorati nella vista. Una nuova vista va aggiunta anche
  ad `APP_VIEWS` nello store. Il reset dei dati locali svuota lo stato UI.
  `useUiState` legge una volta sola: una vista già aperta che deve seguire un salto (notifica,
  ricerca, «Apri») usa `useLinkedUiState` con la stessa chiave e un validatore equivalente
  (oggi `groups.open`, `sharing.tab`, `calendar.cursor`, `study.topicsOpen`, `study.topicsFilter`,
  `materials.kind`, `materials.subject`). I salti delle notifiche stanno in `lib/notificationJump.ts`:
  un promemoria porta al giorno dell'evento letto dal suo id, non al giorno in cui è scattato.
- Date degli esami: un esame può avere la sola data ("2026-12-15", da un agente o da dati vecchi).
  Leggerla con `parseISO` (mezzanotte locale), mai con `new Date`, che la prende in UTC (01:00 a
  Roma, il giorno prima in America). Mezzanotte = «ora non indicata»: `examTimeLabel` dà "".
- Argomenti da ripassare: ripassi, «da ripassare oggi» e agenti partono da `reviewableTopics`
  (fuori le materie superate o archiviate, che restano «in pausa» nell'elenco).
- «Segui come esame» / esame dal calendario: la casella «Togli dal calendario» parte spuntata solo
  se l'evento non ha niente da perdere (`replaceEventByDefault`): un appello importato (`sourceUid`)
  o con dettagli, note o link resta, perché l'esame non li copia e un nuovo import lo ricreerebbe.
  Gli appelli già passati non si importano mai; il link per le persone è `BARB_EXAMS_PAGE_URL`, il
  feed tecnico (`isTechnicalFeedUrl`) non si mostra.
- Agenti MCP: `npm run agent` ascolta solo `127.0.0.1:47321` ed è per lo sviluppo
  e per lo stdio. Il sito pubblicato parla con l'hub Cloudflare
  (`VITE_AGENT_HUB_ORIGIN`), mai col loopback. La CSP deve elencare l'origine
  esatta dell'hub: un wildcard `*.workers.dev` non copre `nome.account.workers.dev`.
  La chiave di collegamento è un secret di Wrangler, non sta nel repository né
  nel bundle. Il token nel browser non autorizza `/mcp`. ChatGPT web e l'app Mac
  usano l'hub pubblico e OAuth; non lanciano un processo sul Mac. I dati restano
  nell'IndexedDB del browser aperto. Agli agenti non vanno mai codici di invito,
  email, byte dei file, foto, passphrase o la chiave di collegamento.
- Agenti MCP, tempi e formato: l'hub risponde a `tools/call` entro 45 s
  (`approvalWaitMs`) perché i client MCP chiudono a 60 s; oltre, `pending_approval` e
  `studyos_approval_status`. Le conferme nel browser sono in coda e non fermano il poll:
  le esecuzioni restano in serie (`serial` in `agentLink`), perché `createdId` legge
  l'id nuovo per differenza. Lo stdio MCP è un JSON per riga, non `Content-Length`.
  Ogni entità verso gli agenti passa da `publicEntity` (via `cover`, `dataUrl` e
  stringhe `data:`). Negli schemi niente `const` né `required: []`: Gemini e i
  function schema OpenAI li rifiutano. Una lista troppo lunga si accorcia togliendo
  elementi (`has_more`/`next_offset`), mai tagliando il JSON.
- Connettore remoto, registro (1.8.0): `studyos_agent_push` ha un solo overload, con
  `p_tool text default ''` e `p_call uuid default null`. Non ricreare versioni con meno argomenti:
  PostgREST non saprebbe quale chiamare (agent.sql le toglie con `drop function if exists`). Il
  registro (`studyos_agent_audit`) lo scrive solo il database; nessun client ha insert, update o
  delete. Una chiamata di uno strumento = un `call_id` su tutte le sue voci, anche su più push
  (`newCallId` per `execute` in cloudRunner): elenco, `canRestore` e ripristino lavorano per
  chiamata; `coalesce(call_id, id)` è la chiave (voci senza chiamata = chiamata da sola). Il
  ripristino di una chiamata controlla, per ogni elemento, l'ultima voce non annullata e rimette
  l'immagine prima della prima: una voce più vecchia dello stesso elemento da sola è sempre in
  conflitto. Il ripristino confronta `after_stamp` con il timbro attuale della riga: una scrittura
  che cambia il timbro senza voce nel registro (un tombstone riscritto con un altro `deletedAt`)
  rende la voce non più ripristinabile, e va bene così. Le immagini non tengono mai file
  (`studyos_agent_audit_image` anche sui tombstone): solo `before_files`. Pagine: intervalli
  sempre inclusivi, divisioni solo con `studyos_split_pages` (`src/agent/pageSplit.ts`), che sul
  remoto non passa da pull ed `exclusive`.
- Supabase RLS e upsert: `INSERT … ON CONFLICT DO UPDATE` controlla la policy di INSERT sulla
  riga proposta e quella di SELECT sulla riga nuova. Per modificare righe di altri utenti usare
  `update` mirati; `onConflict` deve nominare la chiave vera (membri: `group_id,user_id`).
  Verificare le policy con le chiamate reali del client, non solo SQL diretto.
- `useStudyStore.setState` da solo non salva: IndexedDB e coda di sync si aggiornano solo con
  `commit()` (fuori dallo store: `retryPersist`). Vale per ogni modulo che scrive nello store.
- supabase-js riusa un canale realtime con lo stesso topic finché non è rimosso: attendere
  `removeChannel` prima di ricrearlo e non avviare due sottoscrizioni in parallelo.
- Realtime `postgres_changes`: il filtro `in.(…)` accetta al massimo 100 valori e un id con
  virgole o parentesi lo rompe (passare da `realtimeGroupIds`); i DELETE non si filtrano e
  portano solo la chiave primaria. Usare gli eventi come segnale per un pull, mai come dati.
- Con Vite in sviluppo, importare un modulo con `?t=` (HMR) crea un secondo store: per
  provare a mano dalla console ricaricare la pagina invece di importare a parte.
- Bundle iniziale: niente import statici di `lib/supabase`, `lib/groupSync` o dei dati BARB
  (`university/examSessions`, JSON) da store, shell o componenti sempre montati; usare
  `import()` (vedi App, NotificationsBell, `importBarbExamSessions`). Animazioni con `m.` sotto
  `LazyMotion` (strict): `motion.` lancia errore. Le funzioni di animazione si caricano dopo
  il primo disegno (`lib/motionFeatures.ts`); modale di aggiunta rapida, pannello notifiche,
  `AgentDock`, `NoteDrawer`, `CourseIcon` e `agentLink` sono dietro `lazyView` (`lib/lazyView.ts`,
  ricarica una volta se il chunk è vecchio) e `DeferredPart`. Il test `tests/entryBundle.test.mjs`
  segue gli import statici da `main.tsx` e fallisce se ci rientra un pezzo pesante o recharts.
  Ultima misura: ingresso 236 -> 196 kB gzip.
- `Drawer` usa un portal su `body` e una pila: Esc e Tab li gestisce solo il drawer in cima.
  Un drawer dentro un altro (es. Invita sopra il dettaglio del gruppo) è quindi sicuro.
- `isSharedAvailable` (groupSync): senza sessione non memorizza nulla e salva in IndexedDB solo
  l'esito positivo; "migrazione assente" vale 10 minuti in memoria. Un `false` persistente
  impediva di usare i gruppi condivisi dopo il login o dopo aver applicato `groups.sql`.
- Link di invito: codice nel frammento (`#invito=`), letto a livello di app
  (`useGroupInviteLinks`, anche su `hashchange`), mai in GroupsView. L'invito in sospeso vive
  in `lib/groupInvite.ts` (localStorage, 14 giorni); l'ingresso automatico dopo il login avviene
  solo se l'utente l'aveva confermato.
- Lessico dell'interfaccia: sezioni "Home", "Calendario", "Attività" (mai "task"; i
  sotto-elementi sono "passaggi"), "Studio", "Corso di laurea" (vista `barb`), cronologia
  dei gruppi (mai "attività"), "appelli ufficiali" per le date UNIMI, "password" e non
  passphrase/vault. Etichette dei campi facoltativi accordate al nome ("Materia
  (facoltativa)"). I messaggi del server MCP (`src/agent/`) citano "Impostazioni → Agenti":
  la categoria si chiama "Agenti AI" per restare riconoscibile.
- Keep-alive Supabase: la pausa del piano Free guarda l'attività del database, quindi i cron
  devono eseguire una query (meglio una scrittura: RPC `studyos_keepalive`), non solo una
  richiesta HTTP. Il cron principale è il Worker Cloudflare (`worker/keepalive.jsonc`, deploy
  con `-c`, mai insieme all'hub `studyos-agent`). Workers Free ammette 5 cron per
  account e l'account ne usa già 4: più orari vanno in una sola espressione; GitHub Actions è solo la riserva perché
  spegne i cron dei repository pubblici dopo 60 giorni senza commit. Le chiavi
  `sb_publishable_` vanno solo nell'header `apikey`, non in `Authorization: Bearer`.
- Dati di altre persone: solo in `useSharedStore` e nelle tabelle Dexie `sharedItems` e
  `sharedOutbox`, mai in `COLLECTIONS`, nella coda di sync personale, nei backup o nei
  selettori di Home, Statistiche, streak e promemoria. Con la password dell'app attiva
  restano solo in memoria; il logout vero (non l'avvio senza sessione) li cancella, insieme
  alle modifiche non ancora inviate.
- `studyos_scope_covers` (`supabase/sharing.sql`) e `scopeCovers` (`src/lib/sharing.ts`)
  sono specchi: una sezione nuova o cambiata va aggiornata in entrambi, nei casi di
  `tests/sharing.test.mjs` e in `scripts/supabase/sharing-check.mjs`.
- Il client scrive su righe altrui solo con `push_shared_rows`; il server accetta anche le
  scritture dirette sulla tabella che la RLS consente, ripulite dallo stesso trigger. Un
  esito `denied` scarta la voce in coda e mostra un avviso in AppShell, in ogni sezione
  ("Non hai più il permesso…", che copre anche un rifiuto per valore o per tipo). Il
  ripristino dalla cronologia è una nuova versione del proprietario, non una scrittura sulla
  tabella delle revisioni.
- I valori scritti da chi riceve li ripulisce il server: `studyos_recipient_payload` e il
  trigger `studyos_items_recipient_values` (anche per le scritture dirette consentite dalla
  RLS). Un campo nuovo mostrato come immagine, colore o link nelle viste del proprietario va
  aggiunto lì e passato dai filtri client (`safeCssColor`, `safeImageDataUrl`, `safeHref`).
- Lo stesso trigger fissa le colonne della riga di chi riceve (`id`, `created_at`,
  `updated_at`, `version`, `encrypted`; `client_id` con prefisso `r:<id utente>:`): il
  cursore di pull del proprietario è `max(updated_at)` e il suo pull salta il proprio
  `client_id`, quindi lasciarli al client farebbe sparire modifiche. Il controllo dell'eco
  Realtime di chi riceve confronta anche `r:<proprio id>:<clientId>`.
- `studyos_recipient_payload` conosce i campi di ogni tipo (testi obbligatori, testi
  facoltativi, liste) copiati da `src/types.ts`: un campo obbligatorio nuovo in un tipo
  condivisibile va aggiunto anche lì e in `scripts/supabase/sharing-check.mjs` (`full*`),
  altrimenti le creazioni di chi riceve vengono rifiutate o restano senza controllo.
  Un campo esistente non può cambiare tipo JSON in modifica.
- `withoutProtectedKeys` (`src/lib/sharing.ts`) toglie `cover`, `dataUrl`, `*DataUrl` e
  `sourceUid` dalle righe di chi riceve prima dell'invio: il server, senza la chiave, tiene
  il valore salvato. Non rimandarle "per completezza".
- Chi riceve una sezione vede id e ora di eliminazione degli elementi eliminati di quel tipo
  anche fuori dal filtro per materie (il tombstone non ha più la materia).
- Dexie è alla versione 6 (tabelle `sharedItems` e `sharedOutbox`): mai tornare a una build
  con la versione 5, non aprirebbe il database locale.
- `updateShare` e `revokeShare` chiedono le righe toccate (`.select("id")`): zero righe
  diventa "Questa condivisione non c'è più." e un aggiornamento dell'elenco, anche per gli
  strumenti MCP, che rispondono con un errore.
- Ordine degli script SQL sul progetto: `schema.sql`, `groups.sql`, `sharing.sql`,
  `sharing-verify.sql`. `groups.sql` si può rieseguire; dopo averlo rieseguito riesegui anche
  `sharing.sql`.
- Un elemento che esce da un filtro (materia cambiata, voto registrato) non genera un evento
  Realtime per chi lo vedeva: sparisce al controllo successivo (al più 5 minuti). Il confronto
  con gli id visibili (`visibleKeys`) parte solo dal timer dei 5 minuti, dal ritorno sulla
  scheda se l'ultimo controllo completo è più vecchio, o quando cambia la firma dei permessi di
  un proprietario (`src/lib/shareRecheck.ts`, con test): non rimetterlo in ogni passata. Un
  `DELETE` vero non arriva mai sul canale filtrato `user_id=in.(…)` (la riga vecchia ha solo
  l'id); arriva, con il solo id, a chi si iscrive senza filtro, anche senza accesso.
- Chi guarda e la generazione vivono in `src/lib/shareViewer.ts` (senza supabase-js, provato in
  `tests/sharedStore.test.mjs`): ogni attesa in `shareSync.ts` è seguita da `still(gen)`.
- Cronologia: le revisioni di creazione e modifica non hanno chiavi protette
  (`studyos_without_protected` in `sharing.sql`), quelle di eliminazione sì. Il ripristino
  (`restoreEntities` → `restoredPayload`) tiene sempre copertine, file e UID della copia locale
  del proprietario; senza copia li prende dall'eliminazione successiva (`protectedFrom`), e
  rifiuta la versione di una modifica di un tipo in `PROTECTED_ENTITY_TYPES` che non ha né
  l'una né l'altra: lo decide al momento di scrivere, perché la sync può eliminare l'elemento
  mentre si scaricano le versioni. Un campo protetto nuovo in `src/types.ts` va aggiunto a
  `PROTECTED_ENTITY_TYPES` (un test lo controlla). L'elenco legge `REVISION_LIST_COLUMNS`
  (niente payload): la versione intera si scarica per id. Pianificazione dell'annullamento in
  `src/lib/shareHistory.ts` (caricato con `import()`); i testi (`REVISION_CHANGE_LABEL`,
  `revisionListIntro`, `REVERT_TEXT`) sono in `src/lib/labels/sharing.ts`, caricati con la
  schermata.
- Il cursore di pull per proprietario include la firma dei permessi (`grantSignature`):
  un filtro allargato riparte da zero, altrimenti gli elementi già esistenti non
  arriverebbero mai.
- Nel calendario le occorrenze condivise hanno la chiave con il prefisso del proprietario:
  due persone possono avere eventi con lo stesso id.
- «Questo e i successivi» (`planSplit`, e `planAll` dal primo giorno): il motore classifica la
  modifica da solo (`followingChange`), così modulo, trascinamento e agente fanno lo stesso
  (R1-S1 bis).
  - A. Regola nuova = frequenza, intervallo, giorni scelti, schema del mese o fine scelta. Non lo
    è la regola che segue solo il giorno spostato (`movedRule`, stessa fine, volte rimaste o
    "fino al" spostato), né BYDAY esplicito contro implicito con gli stessi giorni. Assorbe TUTTE
    le parti dopo della famiglia (`laterPartsOf`, comprese le divisioni degli antenati) e la parte
    modificata arriva alla fine della famiglia (`familyEnd`: l'ultima data vera dell'ultima parte,
    non il "fino al" scritto; o mai), mai all'inizio della divisione dopo; una fine scelta nel
    modulo vince. La scelta elenca le date che spariscono e dice che quelle parti perdono titolo,
    orario e dettagli propri (`scopeImpact.gone`; l'agente le dà in `removedDates`). L'agente
    passa una `repeat` senza `end` con la fine che la parte mostra, come il modulo (quindi fine
    della famiglia); "mai" solo con `end.type=never` (R1-S1 ter).
  - B. Spostamento (trascinamento o nuova data di inizio) = cambio di programma come l'ora: le
    parti dopo con lo stesso programma della serie prima della modifica (regola senza fine, ora,
    giorni di un tutto il giorno; `scheduleKey` + `sameTime`) si spostano: partono dove va la loro
    prima volta (`movedDate`: di `shift` giorni; "il 2° lunedì" va al 2° martedì dello stesso
    mese) con i giorni della regola e "fino al" che seguono; le altre tengono il loro.
    Spostamento + regola nuova = A.
  - Nulla sparisce spostando (R1-S1 ter): ogni parte ferma quella prima (`originalDate`) solo
    dopo l'ultimo giorno che quella mostrava, spostato con lei se si sposta. Una parte con un
    programma suo può quindi avere `originalDate` dopo il suo inizio, e sul suo primo giorno
    c'è anche la lezione spostata (voluto). La scelta dice quei giorni (`scopeImpact.both`).
    Nel file .ics la figlia porta quel giorno in `X-STUDYOS-FROM;VALUE=DATE` (solo se diverso
    dal giorno di DTSTART); l'import lo usa in `linkChild` se è un giorno dopo il primo della
    madre ed entro un anno dal primo della figlia, altrimenti (e nei file vecchi) il primo
    giorno della figlia.
  - C. I giorni di un tutto il giorno (`spanDays`) contano come ora (`sameTime`).
  - In B e C tutte le parti dopo prendono i campi cambiati (`laterPartsPlan`).
- Eliminare «Questo e i successivi» (`planDelete`) toglie tutte le parti dopo della famiglia
  (`laterPartsOf`, comprese le divisioni degli antenati), come la regola nuova di A; modulo e
  agente passano dallo stesso piano.
- Agente e «Tutti»: `studyos_delete_event` senza `occurrenceDate` su una serie è «Tutti»
  (`planDelete` con `includeSplits` dal primo giorno: tutta la famiglia, anche dall'id di una
  parte; `parts` nel risultato). `studyos_update_event` senza `occurrenceDate` o con `scope=all`
  è «Tutti» della modifica: cambia solo quella serie e le parti dopo (divise prima con
  «Questo e i successivi») restano, elencate in `keptParts` come le dice la scelta del calendario.
- Tutto il giorno = DATE CIVILI nel fuso dell'evento (`timeZone` della serie, altrimenti quello
  fissato alla creazione), mai in quello del dispositivo: chi legge o scrive istanti passa da
  `allDayDays` / `allDayTimes` / `allDaySpan` (repeat.ts). Si salva la mezzanotte in quel fuso
  (moduli `draftTimes` con `EventDraft.timeZone`, ricorrenza, vacanza, trascinamento
  `draggedTimes`, `shiftPatchDays` con `allDay`); il motore rilegge in quel fuso e un istante che lì
  non è mezzanotte (agente, app vecchie) vale la mezzanotte più vicina con i giorni dalla durata
  arrotondata, come `timingOf` in ics.ts. Le occorrenze espanse invece stanno alla mezzanotte del
  DISPOSITIVO dei loro giorni (la griglia legge così): `allDayDays` le riconosce da `occurrenceKey`,
  `startDayOf(…, true, zona)` è per inizi salvati e modifiche, `shownDayOf` per l'occorrenza mostrata.
  L'agente uguale: `nextEventRange(evento, args, zona)` (toolkit.ts) legge start/end come giorni
  ("YYYY-MM-DD" o un'ora senza offset = quel giorno; con offset = il suo giorno nel fuso dell'evento)
  e scrive con `allDayTimes` nel fuso della serie o dell'evento (update_event, update_shared_item).
  Mai `allDayRange` (mezzanotte del dispositivo) su un evento che esiste: da ≥ 12 h di distanza
  (Roma aperta da Auckland) la mezzanotte più vicina è a pari merito e vince il giorno prima. Un
  evento altrui spostato da un'occorrenza resta nel riferimento del dispositivo (lo scarto si somma
  alla serie); un tutto il giorno condiviso creato dall'agente porta il fuso di chi lo crea.
- «Tutti» con una regola nuova che non comprende il giorno aperto (da lunedì 16 «mar e gio»): la
  serie parte dal primo giorno della regola nuova dal suo primo giorno di prima in poi (martedì 3,
  `alignedSeriesStart`), mai un giorno in più che la regola non ha; la scelta dice quel giorno
  (`newStart`). Vale anche aprendo dal primo giorno. «Questo e i successivi» uguale, dal giorno
  aperto: la parte nuova parte dal primo giorno della regola da lì in poi (martedì 17, stessa ora,
  `occurrenceEditCalls` → `timesMoved`), il giorno aperto sparisce e la parte prima finisce lunedì 9;
  la scelta dice da dove riprende (`ScopeImpact.startsOn`) e il giorno aperto è tra quelli che
  spariscono (`gone`, anche per l'agente in `removedDates`). Uno spostamento senza regola nuova no.
- «Questo e i successivi» da un giorno spostato da solo si misura da ciò che si è aperto (mercoledì 18),
  non dalla sua data (lunedì 16): senza cambiarne giorno né orario la serie tiene il suo programma e il
  giorno resta spostato nella parte nuova (`staysPut`, `movedAway` in planSplit); cambiando la data, la
  parte nuova parte dal giorno scelto; le date che spariscono sono quelle che si vedono (`shownDayOf`).
  «Tutti» uguale: solo titolo o dettagli da un giorno spostato non sposta la serie (resta di lunedì).
  Solo l'ora sullo stesso giorno aperto (`timeOnMovedDay`): la serie resta di lunedì all'ora nuova e il
  giorno resta mercoledì 18; per «Questo e i successivi» una seconda chiamata «Solo questo» va alla
  parte nuova (`OccurrenceCall.seriesId`: chi esegue le chiamate usa `call.seriesId ?? serie`). La
  scelta nomina il giorno aperto (`scopeOptions({ opened })`), mai lunedì 16.
- «fino a» (`seriesSpan.until`) e «La serie ora finisce» (`ScopeImpact.endsOn`) dicono l'ultima data
  che c'è davvero (`lastShownDate`): non un giorno annullato, un giorno spostato dove sta ora.
- Agenti MCP e condivisione: persone come `personId` (`person_` + 16 cifre esadecimali),
  elementi come `person_…:tipo:id`; mai email, token, codici o id di account. Gli strumenti
  distruttivi hanno solo `id` e `confirm`; `studyos_share_with` e `studyos_update_share`
  chiedono sempre conferma, anche in una sessione fidata. Le proiezioni dei dati condivisi
  sono a elenco consentito (niente file, copertine, cronometri, `sourceUid`, link non sicuri a
  qualunque profondità) e gli elementi di persone nascoste sono invisibili anche agli agenti.
- Realtime su `studyos_share_invites` funziona anche con il SELECT concesso per colonna
  (`token_hash` escluso): verificato sullo stack locale il 10/11/2026 (0,63 s). Non
  concedere il SELECT su tutta la tabella: esporrebbe l'hash del token.
- Connettore remoto (`src/agent/cloudRunner.ts`): durante un'esecuzione `globalThis.Date` è
  `ZonedDate` (`src/agent/zonedDate.ts`) nel fuso di chi ha dato il consenso, perché il Worker gira
  in UTC. Anche `deviceTimeZone()` (`src/lib/tz.ts`) restituisce quel fuso (lo imposta
  `withZonedDate`): store e motore lo fissano sulle serie nuove e sulle divisioni. Il codice che
  ha bisogno del fuso «del dispositivo» passa da `deviceTimeZone()`, mai da
  `Intl.DateTimeFormat().resolvedOptions()`, che sul Worker dice "UTC" (le serie create dal
  connettore finivano in UTC e d'estate un'ora dopo). Il `Date` globale è uno solo: le esecuzioni sono serializzate da un lock del modulo, e
  un modulo caricato con `import()` durante l'esecuzione non deve salvare `Date` in una costante
  (resterebbe `ZonedDate` anche dopo). Lo store condiviso
  (`useStudyStore`) si riempie con i dati dell'account solo per la durata della chiamata, con la
  persistenza sospesa, e si svuota alla fine.
- Connettore remoto, CPU: il piano Free dà 10 ms per richiesta. Non mettere calcoli costosi dentro
  un comparatore di `sort` sui dati dell'account (`urgentTasks` costava 8 ms per date ricalcolate a
  ogni confronto). Misura con un account di prova grande prima di aggiungere lavoro alle risposte
  di `studyos_overview`. `withZonedDate` riusa una classe `ZonedDate` per fuso: crearne una a ogni
  chiamata faceva ricompilare al motore ogni `new Date` (in Node, account con 1500 attività, 800
  eventi e 1000 sessioni: seconda `studyos_overview` da 45–52 a 28–31 ms; account piccolo invariato,
  6–15 ms). Il resto è `parseISO`/`format` di date-fns per ogni sessione e attività nei selettori
  (`studyStreak`, `studyMinutesThisWeek`, `urgentTasks`), più caro con `ZonedDate`. I numeri di Node
  non sono quelli del Worker: misura `cpuTime` con `wrangler tail` sull'account vero prima di
  concludere che serve il piano a pagamento.
- Connettore remoto, permessi: il segreto del permesso vive solo nell'hub (stato del Durable Object,
  legato al token OAuth); il database ne tiene l'hash. «Revoca gli accessi di questo browser» e
  «Scollega il connettore remoto» revocano tutti i permessi dell'account
  (`studyos_revoke_agent_grants`), anche a browser scollegato. Un errore del cloud non è mai «niente
  da togliere»: `revokeCloudGrants` lo riporta (`failed`) e `remoteRevokeResult` mostra il fallimento
  con «Riprova», perché il permesso può essere ancora attivo.
- Revoca per browser (hub 1.6.0): mai attribuire una revoca al nome del profilo o all'accountKey,
  che chiunque con la chiave può copiare o cambiare. L'hub dà a ogni browser un segreto casuale di
  256 bit (`/pair`, o `/bridge/secret` per chi era collegato prima, chiesto da solo all'avvio) e
  salva solo il suo SHA-256 (`approver`) su consenso, codice e token approvati con quel segreto
  (`secret` in `/oauth/decide`). `/oauth/revoke` senza `scope` o con `scope: "cloud"` vuole il
  segreto e toglie solo ciò che ha approvato (`revokeApprover`); `scope: "all"` toglie tutto
  (`revokeAll`, solo dopo la conferma nell'app). Senza segreto valido: 400, niente tolto. Le
  concessioni senza `approver` (di prima) restano e si contano in `legacy`. Il segreto non va mai
  agli agenti MCP, in un URL o nello stato salvato dell'hub; il browser lo tiene anche dopo
  «Scollega questo browser». Non è un'identità cloud: un altro dispositivo ha un altro segreto.
  Un client si toglie solo se aveva qualcosa di quel segreto e resta senza niente. Un hub
  sotto la 1.6.0, o di versione ignota, scollega tutti a ogni `/oauth/revoke`: `revokePlan` non gli
  manda mai una revoca limitata (`confirmAll` per quella del browser, apre la conferma per tutti;
  `skip` per il remoto, basta il permesso nel cloud) e l'app rilegge `/health` prima di decidere
  (`checkScopedRevoke`).
- OAuth dell'hub: `/register` e `/authorize` sono aperti a chiunque. `oauth.ts` tiene al massimo
  50 client (al limite toglie quelli senza token, consensi o codici, dal più vecchio, ma non nei
  2 minuti dopo la registrazione; una registrazione mai usata scade dopo 24 ore) e 5 consensi
  aperti per client, 20 in tutto, per 5 minuti. Oltre i 20 il nuovo prende il posto del più
  vecchio, prima quelli dei client senza `usedAt`: mai un 429, che chiunque potrebbe rinnovare
  per tenere fuori l'utente vero. `httpHub` toglie dalla coda i consensi sostituiti. `revokeAll`
  toglie anche i client. Non togliere questi limiti: senza, 50 registrazioni bloccavano per
  sempre i connettori nuovi.
  `/pair` si blocca con 8 tentativi sbagliati negli ultimi 10 minuti (finestra scorrevole,
  `pairFailureTimes` nello stato salvato; i tentativi rifiutati col blocco non contano): un
  contatore che non scende mai teneva il blocco per sempre con un tentativo ogni 10 minuti.
- Locale: la porta 8787 può essere occupata da un'altra app. Per `wrangler dev` usa
  `--port 8797` e controlla con `lsof -iTCP:8787` prima di mandare richieste a 8787.
- Inviti di gruppo ricevuti: un solo percorso, per account. `pullSharedUpdates` legge
  `recipient_user_id = me`, il canale Realtime filtra `recipient_user_id=eq.<id>`, e notifiche,
  chiusura delle notifiche (`settleInviteNotifications`) e ritiro (`mergeSharedSnapshot` con
  `receivedComplete`) usano `isReceivedInvite` di `src/lib/groups.ts`. Mai filtrare per
  `recipient_email`: dopo la migrazione `people.sql` toglie i vecchi inviti per email non legati e
  svuota l'indirizzo degli altri (ogni membro lo leggeva); le copie locali di quelli mai legati a
  un account si tolgono (`isLegacyEmailInvite`). Il client pubblica solo inviti con codice
  (`isCodeOnlyInvite`); quelli a una persona li crea `invite_person_to_group`.
- Conferma email spenta sul progetto reale dall'11/11/2026 (Authentication → Sign In /
  Providers → Email): un account nuovo ha `email_confirmed_at` già impostato, quindi l'email non
  prova l'identità e chiunque può registrarsi con l'indirizzo di un altro. Mai basare un accesso
  o l'accettazione di un invito sull'email: gli inviti in app hanno `recipient_user_id` e solo
  `auth.uid()` li accetta (`groups.sql`, `sharing.sql` e `people.sql` contengono le stesse
  funzioni: una modifica va fatta in tutti e tre). La ricerca per email può quindi trovare chi
  ha registrato l'indirizzo di un altro: la scheda mostra nome e `@nome` da controllare.
- `find_person`: solo corrispondenza esatta, mai l'email nel risultato, stessa risposta per
  inesistente e non trovabile, 30 ricerche al minuto per account e 60 per IP. Gli account si
  creano senza conferma, per questo il limite per IP serve. L'IP è solo `cf-connecting-ip`
  (`studyos_request_ip`): mai `x-forwarded-for`, il cui primo valore lo sceglie chi chiama.
- Mai un nome visibile ricavato dall'email, né nel client né nel server: niente parte locale
  dell'email come riserva (`visibleMemberName`, `studyos_member_name`, `myName` di `shareSync`).
  Riserva: nome del profilo online, poi «Studente». I nomi arrivano agli altri membri, alle
  notifiche e ai loro agenti MCP; `tests/groups.test.mjs` cerca `split("@")` in tutto `src/`.
- Un invito a una persona ha `code = ''`: il codice del gruppo non va mai a chi è invitato per
  account (potrebbe entrare dopo aver rifiutato o dopo il ritiro). Mai leggere `invite.code` per un
  invito con destinatario.
- Vecchi inviti per email: si legano solo a un account con `email_confirmed_at` prima
  dell'11/11/2026 00:00 (ora italiana), quando la conferma era obbligatoria; `people.sql` scioglie a
  ogni esecuzione gli altri legami ancora in attesa. Non togliere la data: dopo quel giorno
  `email_confirmed_at` non prova niente.
- Push: DB → `pg_net` → Worker `POST /push` → servizio push. Nessuna `service_role`: il database
  passa nel corpo le iscrizioni dei destinatari, il Worker si fida solo di
  `x-studyos-push-secret` (stesso valore di `studyos_push_secret` in Vault) e chiama
  `push_gone` con la chiave publishable. Senza `pg_net`, segreti o Worker non c'è push ma ogni
  altra cosa funziona: `studyos_push_notify` non deve mai far fallire la scrittura che l'ha
  chiamata. Il contenuto è cifrato fino al dispositivo; mai registrare endpoint o testi.
- Push, tetti: `studyos_push_notify` manda al massimo 30 notifiche all'ora per chi agisce
  (`studyos_push_sends`; oltre salta la push in silenzio e le notifiche in app arrivano lo
  stesso). `studyos_push_notify` manda lotti di al massimo 15 iscrizioni: ognuna costa circa
  0,3 ms di CPU nel Worker e il piano Free ne dà 10 per richiesta (40 arrivavano a circa 13 ms).
  Il Worker ne accetta al massimo 49 per richiesta (49 push più una `push_gone` = 50
  sottorichieste sul piano Free). I dispositivi con `private` ricevono dagli inviti e dai permessi
  solo «StudyOS» / «Hai una nuova notifica.» (stesso link e tag): un lotto non mescola mai i due
  testi.
- Supabase: `net.http_request_queue` e `net._http_response` sono leggibili da `anon` e `authenticated`; restano irraggiungibili solo finché `net` NON è tra gli schemi esposti dell'API (Dashboard → Settings → API). Controllalo dopo aver abilitato `pg_net`.
- `src/lib/push.ts` e `supabase` solo con `import()`. Il permesso del browser si chiede solo
  dentro un tocco (`enablePush` aspetta come prima cosa `Notification.requestPermission`: non
  mettere un `await` prima). Il service worker c'è solo nella build: per provare le push in
  locale serve `vite build` + `vite preview`, non `npm run dev`.
- iPhone e iPad: le push esistono solo con StudyOS nella schermata Home
  (`pushSupport()` = `ios-install` altrimenti). Un cambio della chiave VAPID
  (`src/lib/pushKeys.ts`) invalida le iscrizioni: `syncPushSubscription` rifà quelle di chi le
  aveva attivate, e l'uscita dall'account le toglie, altrimenti il dispositivo continuerebbe a
  ricevere le notifiche del vecchio account.
- Notifiche e fine della sessione: ogni uscita o cancellazione chiama `turnOffPushHere()`
  (`src/lib/pushDevice.ts`, attesa massima 5 s, non lancia) **prima** di `signOut`,
  `signOutThisDevice` o `resetAllData`: «Esci», «Esci e togli i dati» (`CloudPanel`), «Ho
  dimenticato la password» (`LockScreen`) e i tre modi di «Cancella tutti i dati»
  (`SettingsView`). È l'unico percorso: `disablePush` lo chiamano solo `pushDevice` e
  l'interruttore (`PushToggle`); `tests/pushDevice.test.mjs` controlla ogni chiamante. La
  sessione che finisce da sola (scaduta, revocata, uscita da un'altra scheda o dispositivo,
  altro account) la segue `startPushSessionGuard` in `App`: con un account `syncPushSubscription`,
  senza `dropPushOfEndedSession`, che annulla l'iscrizione del browser solo se la chiave
  `studyos-auth` non c'è più o è di un altro account (offline la sessione resta salvata e non si
  tocca niente). La riga sul server la toglie `push_gone` alla prima notifica respinta.
- Promemoria con l'app chiusa (`supabase/push-reminders.sql`, `src/lib/pushReminderSync.ts`):
  scheda aperta e push usano lo **stesso tag** `studyos-reminder-<chiave>` (`reminderTagOf`).
  Pagina e service worker condividono la cache `studyos-push-local-v1` (`src/lib/pushLocal.ts`,
  stesse chiavi in `public/sw.js`; l'`activate` non deve cancellarla): il promemoria mostrato
  dalla push non si ripete nella pagina, quello della pagina rende silenziosa la push. La scheda
  segna `sent_at` solo dopo una notifica di sistema vera e solo se è in uso (visibile e con il
  focus). Il client confronta le righe solo quando lo store è dell'account della sessione e
  aggiornato (`reminderSyncReady`: un giro di sync dopo che l'account è diventato quello della
  sessione, nessuna scelta «ask» aperta). Il trigger non lascia a un client spostare `fire_at` né
  togliere `sent_at`: non cambiare l'id (contiene l'istante) senza cambiare la riga. Righe di
  altri fusi (`zone`) ancora giuste per il loro fuso restano (`diffPushReminders` con
  `rowsInZone`). Il Worker accetta corpi fino a ≈ 620 kB (`MAX_PUSH_BODY_BYTES`: lotto pieno nel
  caso peggiore, con `account`) e scarta uno per uno gli endpoint non ASCII.
- Push e password dell'app: con il vault attivo i promemoria non portano il titolo (riga
  dell'iscrizione `private`, `pushPrivateOf`); il job manda una richiesta per tipo di testo. Un
  testo nuovo che contiene titoli di eventi va nascosto allo stesso modo. Il service worker non
  mostra le push con un `account` diverso da quello scritto dalla pagina (`writePushAccount`).
- `public/sw.js`: l'indirizzo della notifica (`data.url`, es. `?apri=notifiche`) si risolve
  sempre contro `self.registration.scope` e fuori dall'app ripiega sulla pagina iniziale. Il
  cassetto Notifiche non è una sezione: lo apre l'evento `studyos:open-notifications`.
  I test di `sw.js` (`tests/swPush.test.mjs`) lo eseguono in un contesto `node:vm`.
- Appelli dei gruppi: `useGroupExamStore` vive solo in memoria e prima del primo pull (`ready = false`)
  niente dice «non c'è»: gli agenti rispondono `not_connected`. `lib/groupExamSync` si carica solo con
  `import()`. Un pull non abbassa la versione di una riga già in memoria. Il piano (`examPlans`) è
  personale e passa da `normalizeExamPlan` a ogni lettura. I promemoria degli appelli scelti aspettano il
  primo pull dei gruppi, quelli personali e autonomi mai.
- Email degli appelli: una sola regola per SQL e TS (NFKC, invisibili tolti, minuscolo solo ASCII, vettori
  in `tests/fixtures/emailVectors.json`; `scripts/supabase/email-vectors-tests.sql` si rigenera con
  `gen-email-vectors.mjs` e un test fallisce se è vecchio). Agli agenti solo `agentMemberText` per i testi
  dei membri (tutte le email nascoste, anche `@unimi.it`); `@unimi.it` solo in `email`, `website`, `url` e
  `value` delle correzioni, con `AGENT_INSTITUTIONAL_EMAILS` acceso.
- Il reset dei test end-to-end (`tests/e2e/support/stack.ts`) cancella le tabelle degli appelli
  (cronologia, correzioni, appelli) a mano: gira in modalità replica e le cascate delle chiavi esterne non
  scattano. Una tabella nuova dei gruppi va aggiunta lì.
- Gruppi con id di forma insolita (prima di `studyos_groups_id_shape`): lo snapshot del connettore li salta.
  Una riga di membro non cambia `user_id` né `group_id` (trigger in `groups.sql`).
- Flashcard e quiz (`src/lib/learningModel.ts`, `srs.ts`, `cardBlocks.ts`, `learningStats.ts`,
  `src/agent/learningTools.ts`): sono righe di `studyos_items` come le altre (tipi `studyDeck`,
  `flashcard`, `flashcardState`, `quiz`, `quizQuestion`, `studyRun`, `aiAnalysis`, `aiRequest`).
  `CONTENT_KEYS` di `learningModel.ts` e la lista di `studyos_agent_revision_conflict` in
  `agent.sql` devono restare uguali (un test lo controlla). Blocchi e opzioni si ripuliscono anche
  in lettura (`safeBlocks`, `safeOptions`): una riga può arrivare da un altro account o da una
  versione vecchia.
- Controllo di revisione solo nella push degli agenti (`studyos_agent_push`, nella WHERE
  dell'upsert, non prima: un controllo prima dell'insert non vede una creazione simultanea). La
  sync dell'app (`push_studyos_rows`) e le modifiche di chi riceve (`push_shared_rows`) restano
  «l'ultima scrittura vince». Stessa revisione e stesso contenuto passano: è il retry. La guardia è
  in plpgsql (i controlli di tipo vengono prima della conversione) e vale solo per interi sicuri
  (0 … 2^53 − 1): una revisione fuori scala, scritta da chi può modificare una raccolta condivisa,
  torna a ultima scrittura vince invece di bloccare la scheda. Le eliminazioni restano a ultima
  scrittura vince in entrambi i sensi (una modifica vecchia può riportare in vita una scheda
  eliminata): si ripristinano dal registro del connettore. Le richieste agli assistenti hanno una
  `revision` che sale a ogni presa o chiusura (`updateRequest`): due prese dalla stessa versione nel
  cloud, passa la prima. `expectedRevision` protegge solo il contenuto (`CONTENT_KEYS`): etichette,
  fonti, difficoltà e spostamenti restano a ultima scrittura vince.
- Il runner del connettore remoto manda le righe in ordine (tipo, id): due hub che scrivono le
  stesse schede in ordine diverso andrebbero in deadlock. Le righe rifiutate diventano
  `status=conflict` sui loro elementi (`perItemConflicts`); se una riga rifiutata non è un elemento
  della risposta, l'errore vale per tutta la chiamata.
- Risposte oltre `AGENT_RESPONSE_CHAR_LIMIT` (24 000 caratteri): prima si tolgono elementi in coda,
  poi il disegno dei blocchi SVG (`omitted: "svg"`; senza `svg` una modifica che lo rimanda è
  respinta), infine un errore leggibile. Mai JSON tagliato a metà.
- `stableId` (`src/lib/id.ts`) per gli elementi nuovi con `externalRef`: due assistenti creano la
  stessa riga invece di due. Ambito: raccolta madre o materia per le raccolte (le materie hanno id
  casuali, quindi due account non danno lo stesso id), raccolta per le schede, raccolta o materia
  per i quiz, quiz per le domande. Se l'id è già di un altro elemento, tuo o di una raccolta che ti
  condividono, id casuale: lo stato di ripasso è una riga per id di scheda e due schede con lo
  stesso id si mescolerebbero. Resta possibile solo per raccolte radice senza materia create con la
  stessa chiave in due account prima di condividerle. Cambiare la funzione di hash o l'ambito cambia
  gli id dei prossimi lotti, non di quelli salvati.
- Sessione di ripasso: una risposta cambiata tornando indietro sostituisce l'evento nella sua riga
  (`changeCardAnswer`, cercato per id della scheda e istante `at`); le statistiche contano così una
  risposta per scheda e sessione. Lo stato si rifà da `before` solo se `updatedAt` è ancora quello
  scritto dalla risposta (`after`): se un altro dispositivo l'ha cambiato, la nuova risposta vale
  sullo stato attuale. La sessione tiene le risposte salvate in memoria (`SavedAnswer`); ripresa
  dopo una pausa le ricostruisce dagli eventi della riga senza `before`/`after`, quindi cambiarne una
  vale sullo stato attuale.
- Pausa e ripresa (`src/lib/learnResume.ts`, `learnStarts.ts`): una riga di `studyRuns` si riprende
  solo se non ha `endedAt` e ha `progress` (`isResumable`); le righe vecchie senza `progress` restano
  chiuse. Flashcard: ogni `answerCard(…, resumeAt)` scrive anche `progress`; si riprende alla prima
  scheda senza risposta della catena (`continuesId`), non da `progress.index`; `finishRun` toglie
  `progress`. Quiz: le risposte stanno solo in `progress.answers` (gli eventi si scrivono alla fine,
  così statistiche e connettore, che leggono i quiz con `endedAt`, non vedono tentativi a metà); la
  riga nasce con il primo salvataggio (`saveRunProgress`, ~0,7 s dopo ogni cambiamento e alla pausa);
  seme e mescolamento in `progress` rifanno lo stesso ordine delle risposte (`preparedFromIds`).
  `discardRun` cancella un tentativo di quiz senza eventi e chiude le sessioni di flashcard.
  Iniziare un quiz da capo scarta il tentativo in pausa di quel quiz.
- Etichette di ripresa (`src/lib/learnDevice.ts`, `learnResumeTag.ts`, `ResumeTags.tsx`): ogni
  salvataggio del punto di ripresa scrive `progress.device` (`thisDevice()`: id casuale per browser in
  localStorage `studyos-device-id`, nome solo da user agent e piattaforma, iPad riconosciuto dal touch
  perché si presenta come Mac). `markResumed` va chiamato prima di aprire il lettore e il lettore va
  aperto con la riga che restituisce: scrive `resumed` (`count`, `at`, `elsewhere`, `from` = nome del
  dispositivo dell'interruzione se diverso) e lascia `progress` com'era, così l'intestazione dice dove
  ci si era fermati. `resumed` resta dopo `finishRun` e `saveQuizAttempt` (che lo recupera dalla riga
  salvata se il lettore ha la copia di prima) e non passa alle righe di continuazione. Le pause salvate
  prima non hanno `device`: niente etichetta del dispositivo. `pausedByDeck` vale solo per sessioni di
  flashcard su una raccolta (`deckIds.length === 1`).
- Dubbi (`studyMarks`, Dexie 10, `SYNC_SCHEMA` 6): l'id del segno è l'id della flashcard o della
  domanda, quindi un segno per elemento; copia materia, raccolta e quiz per raggruppare anche gli
  elementi altrui. Si tolgono con gli elementi propri eliminati, non con quelli condivisi.
  Raggruppamento: materia, poi la raccolta di livello `topic` più vicina sopra l'elemento
  (`topicDeck`), altrimenti la raccolta stessa. La valutazione SRS `doubt` si chiama «Incerta» nella
  UI per non confondersi con i dubbi segnati.
- Quiz in parti (`quizTree` in `src/lib/learnGroups.ts`, `QuizTab`): la forma segue i mazzi; un
  mazzo con due o più quiz nel suo ramo è una riga sola che si apre sulle parti. «Tutte le parti» è un
  quiz non salvato con id `set:deck:<id del mazzo>` (`setQuiz`, `SET_QUIZ_PREFIX` in `learnStarts.ts`):
  ultimo e miglior punteggio e la pausa della riga leggono i tentativi con quell'id; `learningStats`
  lo salta nei punteggi per quiz (come il quiz dei dubbi) ma conta le risposte per domanda. Le
  posizioni delle domande ripartono da 0 in ogni quiz: unendo le parti vanno rinumerate
  (`setQuestions`; alla ripresa `resumeQuizPlay` le rinumera nell'ordine del tentativo), altrimenti
  l'allenamento alterna la prima domanda di ogni parte. «Ripasso degli errori» delle parti insieme
  usa l'ultima risposta a ogni domanda in qualunque tentativo (`latestMistakes`).
- Un tentativo oltre 400 risposte continua in righe con lo stesso `quizId` e la stessa `endedAt` ma
  `itemIds` vuoto: l'ultimo tentativo è la riga senza `continuesId` e le risposte si leggono su tutta
  la catena (`lastMistakes`), altrimenti «solo errori» risulta vuoto.
- Varianti Tailwind `short:` (orizzontale, altezza ≤ 520 px) e `wide:` (orizzontale, larghezza ≥
  1024 px e altezza ≥ 521 px) in `tailwind.config.js`: le usano ripasso e quiz. La scheda con `fill`
  vuole un contenitore con `container-type: size` (unità `cqh`).
- Condivisione `flashcards`: sempre per tutte le materie (raccolte senza materia). Stati di
  ripasso e sessioni non entrano mai (`studyos_scope_types`): progressi personali anche sulle
  schede degli altri. Una raccolta condivisa si elimina solo se vuota.
- Connettore remoto: `CloudRunner` serializza le chiamate nello stesso processo (`exclusive`), quindi
  due «assistenti» nello stesso processo non sono concorrenti. La concorrenza vera (due Durable
  Object) si prova con due processi (`learning-stress-agent.mjs`). La cache del runner rilegge le
  righe degli ultimi 60 s (`CURSOR_OVERLAP_MS`): le misure «a caldo» subito dopo molte scritture
  contano anche quelle righe.
- CPU: la CPU del processo Node di `learning-stress.mjs` è una stima, non il `cpuTime` del
  Worker; la prima chiamata di un processo paga la compilazione (40–56 ms). Il numero vero si legge
  con `wrangler tail` dopo un deploy. `zonedDate.parse` salta la regex per le date che finiscono
  con «Z»: non rimuovere, le statistiche ne leggono migliaia.
- `session_replication_role = replica` (salta il trigger di `updated_at`) solo sullo stack locale
  nelle prove; mai su un progetto vero.
- Vite in sviluppo serve i moduli con `?t=`: per ispezionare uno store dalla console prendi l'URL
  del modulo da `performance.getEntriesByType('resource')`, un `import()` senza `?t=` crea
  un'altra istanza vuota.
- Ripasso: le schede (`LearnTabs`) hanno nome accessibile «Oggi 16» anche sul telefono (il numero
  è `sr-only` nel testo, `aria-hidden` sull'icona): i test le cercano per nome esatto senza numero
  solo dove il numero non c'è (Flashcard, Quiz, Andamento). Le azioni con testo corto e
  `aria-label` lungo (Elimina/«Elimina il mazzo», Chiarito/«Chiarito: togli…», Ripassa/«Ripassa
  Biochimica») devono iniziare con la parola visibile (WCAG 2.5.3).
- Ripasso, parole: nell'interfaccia «mazzo» (maschile: «Condiviso da», «Condivisi da» con
  `sharedDeckBy`/`sharedDecksBy`) e «flashcard» (femminile: `sharedBy` «Condivisa da»); «scheda»
  resta solo per le schede in alto. Il tipo dei dati e gli strumenti degli agenti dicono ancora
  `deck`/«raccolta».
- Editor flashcard: Esc dentro un campo di testo non chiude il drawer (protegge quanto scritto);
  nei percorsi automatici chiudilo con «Annulla».
- `npm run e2e` subito dopo l'avvio a freddo di Docker e dello stack locale può far fallire alcuni
  file (dialog che sparisce per un ricaricamento di Vite che ottimizza le dipendenze, badge fermo su
  «1 modifica da inviare»): rilancia solo i file falliti e poi la suite intera prima di parlare di
  regressione.
- Avvia `vite` dalla cartella del checkout che vuoi provare (anche un worktree): Tailwind 3 legge
  `content: ["./src/**"]` dalla cartella corrente, quindi un server avviato altrove serve il codice
  giusto con il CSS generato dall'altro checkout (classi nuove mancanti, sfondi trasparenti).
- Dopo `wrangler deploy` del Worker `studyos-agent`, `/health` (servito dal Durable Object «owner»)
  può dare la versione vecchia per 3–10 minuti, finché Cloudflare non riavvia il Durable Object;
  `wrangler tail` mostra già la versione nuova. Aspetta con un ciclo su `/health`, non ridistribuire.
- Connettore remoto, consenso dal sito: pubblica prima Pages e poi il Worker. Un Worker 1.11.0 con
  il sito vecchio mette nella pagina di autorizzazione «Conferma in StudyOS», ma il sito vecchio
  ignora `#collega=` (resta solo la conferma da un browser collegato). Controlla che il bundle
  pubblicato contenga `studyos.agent.siteConsent` prima di `wrangler deploy`.
- Le app di ChatGPT e Claude sul telefono aprono l'autorizzazione in un browser interno con la
  sua memoria: lì StudyOS di solito non ha l'accesso fatto e la persona deve accedere dentro quel
  browser (parte anche una sincronizzazione completa). Non è un errore del connettore.
- Un «Consenti» dal sito che fallisce dopo aver creato il permesso cloud (hub giù tra le due
  chiamate) lascia un permesso orfano che conta nel tetto di 20: si toglie con «Scollega il
  connettore remoto».
- `revokeApprover` non conta tra gli accessi «di prima» (`legacy`) le concessioni remote senza
  approvatore: si revocano togliendo il permesso cloud dell'account, che l'app toglie insieme.
- Un dialogo in un `Drawer` che naviga verso un'altra pagina (`location.assign`) non deve chiudersi
  prima: chiudere un drawer fa Indietro nella cronologia (`drawerHistory`) e annulla la navigazione.
  Il consenso dal sito toglie la richiesta con `clearSiteConsent(false)` e resta aperto fino all'hub.

- Test con `node --import register-ts`: il caricatore non accetta le parameter properties di
  TypeScript (`constructor(message: string, readonly code: string)`): dichiara il campo e assegnalo
  nel costruttore. Un modulo che legge `import.meta.env` al primo livello (es. `cloudSyncState.ts`)
  non si importa nei test: metti la logica pura in un file a parte (`timerCloudPlan.ts`).
- Connettore remoto alla pari (`agent-parity.sql`): una funzione definer che scrive con una funzione
  dell'app e poi rilegge la riga deve rileggerla in un'istruzione separata (funzione `volatile`):
  una funzione `stable` o la stessa istruzione vede lo snapshot di prima della scrittura.
- Controlli `jsonb_typeof(x) = 'object'` in SQL: con `x` null danno null, non false; avvolgili in
  `coalesce(…, false)` prima di usarli in un `if not`.
- Ogni nuova funzione chiamabile da `anon` va aggiunta alla lista degli ingressi permessi di
  `supabase/verify.sql`, altrimenti `security_issues` la segnala; ogni nuova tabella con dati
  dell'account va aggiunta alla cancellazione in `schema.sql` (con `to_regclass`, perché lo script
  può essere eseguito prima di quello che la crea).
- Il Worker dell'hub non ha IndexedDB: niente Dexie nei moduli che `cloudRunner.ts` importa; durante
  una chiamata l'hub sostituisce `groupExamWriterLoader.load` e `groupSyncLoader.load` e li rimette
  nel `finally`, insieme allo store condiviso e al timer: un nuovo store toccato dagli strumenti va
  azzerato lì, o resta tra due account.
- Gli strumenti di condivisione che il connettore remoto fa confermare nell'app sono elencati in due
  posti: `studyos_agent_deferred_tool` (`agent-parity.sql`) e `CLOUD_DEFERRED`
  (`src/agent/cloudDeferred.ts`). `tests/agentParity.test.mjs` li confronta: cambiali insieme.
- Timer nel cloud (`studyos_timer_states`): non timbrare con `Date.now()` da solo. Tra dispositivi
  l'orologio può essere indietro di un minuto e una pausa fatta subito dopo aver adottato lo stato di
  un altro perderebbe il confronto: `setTimerState` usa `max(ora, attuale + 1)`. L'hub non si fida del
  LWW (il suo orologio è un altro): scrive con `p_expected`, il `changedAt` letto.
- Richieste del connettore remoto: «Scollega il connettore remoto» segna `revoked_at` e non cancella
  la riga del permesso, quindi `on delete cascade` non scatta. Ogni lettura o decisione sulle
  richieste deve controllare che il permesso sia ancora attivo (policy e `studyos_agent_request_decide`).
- Richieste «Spiegami meglio» e analisi: ChatGPT e Claude non controllano StudyOS da soli, neanche con
  la chat aperta (con MCP è l'assistente che chiama gli strumenti, il server non può avviare un turno).
  Una richiesta con `attempts` 0 da giorni di solito vuol dire che nessuno ha scritto all'assistente, non
  che il collegamento è rotto: prova `studyos_list_ai_requests` prima di cercare un bug. Testi dell'app
  che promettono «la vedrà il prossimo assistente» confondono: `tests/assistantHandoff.test.mjs` controlla
  quelli delle richieste.
- Istruzioni del server MCP: Claude Code ne mostra solo i primi 2048 caratteri e `AGENT_INSTRUCTIONS` è
  più lungo (circa 2850). Una regola che l'assistente deve seguire va anche nella descrizione dello
  strumento (che arriva intera), come l'invito a elaborare le richieste in `studyos_status`,
  `studyos_overview` e `studyos_list_ai_requests`.
- Il pannello browser di Claude Code nega la scrittura negli appunti (`NotAllowedError`) su ogni pagina:
  lì «Copia» mostra sempre l'errore. La copia va provata sul sito pubblicato in un browser normale.
- Versioni degli annunci della bacheca (`studyos_group_resources.revisions`): le scrive solo il
  trigger guard, il valore mandato dal client si ignora (e all'inserimento diventa `[]`). Non
  aggiungere `revisions` a un `upsert`/`update` del client pensando di salvarle. I trigger `BEFORE`
  sulla stessa tabella partono in ordine alfabetico: `studyos_group_resources_guard` prima di
  `studyos_group_resources_stamp`, quindi `at` della versione e `updated_at` hanno lo stesso `now()`.
  Se rinomini uno dei due, controlla che l'ordine resti questo.
- Modificare la riga di un altro membro (amministratore che corregge un annuncio): usa
  `update(...).eq("id").select()`, non `upsert`. Con `upsert` PostgREST prova l'`INSERT` e la policy
  (`added_by_user_id = auth.uid()`) lo rifiuta anche se la riga esiste già. Zero righe restituite
  dall'`update` = annuncio tolto o non più membro, non un errore.
- Prove con Realtime (`postgres_changes`): `SUBSCRIBED` arriva prima che il canale riceva davvero le
  modifiche. Aspetta anche il messaggio di sistema «Subscribed to PostgreSQL» (`extension`
  `postgres_changes`, stato `ok`) prima di scrivere, altrimenti l'evento si perde e il test sembra
  rotto (`scripts/supabase/board-edit-check.mjs`).
- Materie doppie: il blocco sta nello store (`addSubject`/`updateSubject` lanciano
  `SubjectDuplicateError`, regole in `src/lib/subjectIdentity.ts`), non nel database: le righe hanno un
  `payload` generico e un vincolo `unique` su nome o insegnamento non è possibile. Ogni nuovo percorso
  che crea materie deve passare dallo store (o da `executeAgentTool`), mai scrivere `subjects` a mano.
  Agli agenti il conflitto arriva come `code: "conflict"` con `data.reason` `duplicate` o `similar`;
  solo `similar` si supera con `confirmDistinct`.
- `src/lib/subjectFields.ts` è usato anche dal catalogo degli strumenti (Worker): non deve importare
  `src/lib/semesters` né altro che porti dietro il dataset BARB (`tests/entryBundle.test.mjs`).
- Filtro materie del calendario (`calendar.subject`): più id separati da virgola, stringa vuota =
  tutte. Chi legge la chiave usa `parseSubjectFilter` di `src/lib/calendarFilter.ts`, non il valore
  grezzo come un solo id.
- `PageActions` con una sola azione mostra il pulsante diretto, non il menu «Altre azioni»: i test che
  aprono ⋯ per arrivare a un'azione unica (es. «Condividi» in Attività) devono cliccare il pulsante.
- «Aggiungi» apre evento e materiale con chiavi collegate una tantum (`calendar.create`,
  `materials.add`, ambito `tab`): la vista le azzera appena le legge, così un ricaricamento non riapre
  il modulo. Per aggiungere un'altra voce usa lo stesso schema con `goToView`.
- `IconSelect`/`SubjectSelect` dentro `Field` o `HelpField` prendono il nome dall'etichetta del campo
  (`FieldLabelProvider`); fuori da un campo serve `label`. I test e2e non possono usare `selectOption`
  su queste tendine: si clicca il campo e poi l'`option` con il nome.
- Prove nel browser con Vite: importare `/src/store/useStudyStore.ts` senza il `?t=` dell'HMR crea un
  secondo store separato (sembra che i controlli non valgano). Prendi l'URL da
  `performance.getEntriesByType("resource")`. L'azione `type` del pannello browser scrive nel campo
  di testo e non nell'elenco a fuoco: per la tastiera delle tendine usa `key`.
- `npm run e2e` da un worktree: lo stack Supabase locale sta nella cartella del repo principale, quindi
  serve `E2E_SUPABASE_DIR=<repo>/.cache/ai/supabase-sharing`. Dopo l'avvio di Docker il container del
  database resta «starting» per un po': aspetta che `supabase status` risponda.
- Un pannello che ne sostituisce un altro (cambio di tipo nello stesso modulo) si monta con
  `Drawer appear={false}`: montare un `Drawer` nuovo lo fa entrare con l'animazione e sembra un
  ricaricamento. Le righe di spiegazione che cambiano testo con la scelta hanno un'altezza minima
  fissa, sennò il contenuto sotto scala.
- Pannello del browser nascosto: animazioni e `requestAnimationFrame` sono rallentati o fermi. Le
  misure prese subito dopo l'apertura di un `Drawer` sono a metà animazione (posizioni sbagliate per i
  clic) e un focus rimesso con `requestAnimationFrame` non arriva: nel codice rimettilo in un effetto
  dopo il render (come `SubjectOrderDrawer`).
- Trascinare voci di un elenco React: ascolta `pointermove`/`pointerup` su `window`, non
  `setPointerCapture` sulla maniglia. Spostando la voce React può spostare il nodo nel DOM e il browser
  perde la cattura a metà gesto. La maniglia vuole `touch-action: none`.
- Preferenze nuove (es. `subjectSort`, `subjectOrder`): libere nel tipo `Preferences`, validate in
  lettura (`validSubjectSort`, `validSubjectOrder`); vanno aggiunte a `PreferencesPatch` nello store.
- Pannelli con scelte che valgono subito (es. «Materie» del calendario): nessun testo variabile che
  possa andare a capo sopra l'elenco (un nome lungo spingeva giù le righe). Lo stato delle caselle sta
  nel pannello, preso all'apertura, e il resto della pagina si aggiorna con `startTransition`; non
  risincronizzarlo dalle props con un effetto, sennò tocchi veloci fanno tremolare le caselle.
- `cloudConfigured` è falso nel Vite locale senza `.env`: i pulsanti «Condividi» non compaiono. Per
  provarne la posizione forzalo per poco nel codice e rimettilo prima di finire.
- Intestazione di pagina con due pulsanti con testo e un'icona: sul telefono non stanno in 343 px. Usa
  `SectionTitle aside` per l'icona invece di lasciarla andare a capo da sola.

- Orologio a schermo intero: è una vista della PWA, non un salvaschermo di sistema.
  L'avvio automatico dopo cinque minuti è disattivato di default e salvato solo
  sul dispositivo. Quando la pagina è nascosta non parte né recupera il tempo
  trascorso fuori dall'app. L'orologio legge il timer già esistente e non salva
  sessioni, non comanda il timer e non forza lo schermo a restare acceso. Per
  collaudarlo offline con un server Vite locale: `node tests/browser/focus-clock.mjs`
  (Chromium di Playwright; `STUDYOS_ENGINE=webkit` per WebKit).

### Aggiornamenti offline

Ogni build associa HTML, manifest e service worker alla stessa versione. Il worker installa
tutta la shell prima di sostituire quella attiva. Per attivare un aggiornamento già scaricato
chiudere tutte le schede e le finestre di StudyOS, poi riaprire l’app. Non forzare
`skipWaiting` durante una sessione. Le viste caricate su richiesta usano ancora la vecchia build.
`npm run build` controlla la corrispondenza tra manifest e file in dist.
Per le prove sul calendario usare una data controllata per gli anni accademici fissi
e la mezzanotte locale successiva per delimitare un giorno, anche al cambio d’ora.
