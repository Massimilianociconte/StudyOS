// Impostazioni → Agenti AI: collegamento di ChatGPT o Claude, connettore remoto, revoche.
// Testi che si caricano con la schermata che li usa; le etichette condivise (valori enum, testi comuni) sono in ../labels.

const assistants = (count: number) => (count === 1 ? "1 assistente" : `${count} assistenti`);
const links = (count: number) => (count === 1 ? "1 collegamento" : `${count} collegamenti`);

export const AGENT_DESK_TEXT = {
  /** Un solo stato, calmo finché la persona non ha provato a collegarsi. */
  status: {
    notYet: "Non ancora collegato",
    connected: "Collegato",
    unreachable: "Collegamento non raggiungibile",
    checking: "Controllo in corso…"
  },

  connectTitle: "Collega ChatGPT o Claude",
  keyLabel: "Chiave di collegamento",
  codeLabel: "Codice di collegamento",
  keyPlaceholder: "Incolla qui la chiave",
  codePlaceholder: "Es. ABCD-EFGH",
  pairButton: "Collega questo browser",
  /** Da dove arriva la chiave, in parole semplici. */
  keyHelp:
    "La chiave te la dà chi gestisce StudyOS (chi ha messo online il collegamento per gli assistenti): è la stessa per tutte le persone che lo usano. Incollala una volta sola: resta salvata in questo browser, anche sul telefono.",
  addressIntro: "ChatGPT o Claude: aggiungi un connettore con questo indirizzo. La richiesta di accesso compare qui, da confermare.",
  pairedHint: "Tieni StudyOS aperto, anche dal telefono, mentre l'assistente lavora: i dati restano in questo browser.",
  disconnectBrowser: "Scollega questo browser",
  copy: "Copia",
  copied: "Indirizzo copiato.",
  copyFailed: "Copia non riuscita: tieni premuto sull'indirizzo e copialo a mano.",
  /** Detto a voce quando compare la richiesta (anche con un pannello aperto, dove il focus resta). */
  dockAskCall: (summary: string) => `Un agente chiede conferma: ${summary}`,
  dockAskConsent: (client: string) => `Un assistente chiede di collegarsi: ${client}`,

  remote: {
    title: "Connettore remoto (app chiusa)",
    badge: "Consigliato, anche da telefono",
    what: "Fa lavorare ChatGPT o Claude sui dati del tuo account salvati nel cloud, anche quando StudyOS è chiuso, dal computer o dal telefono.",
    noConfirm:
      "Sui tuoi dati non ti chiede conferma nell'app: modifiche ed eliminazioni partono subito, con i permessi che scegli la prima volta con «Consenti». Condividere qualcosa con altre persone, cambiare una condivisione o i dati che altri condividono con te chiede sempre la tua conferma qui: ti arriva una notifica.",
    howTo:
      "ChatGPT o Claude: aggiungi un connettore con questo indirizzo. La prima volta l'assistente apre una pagina: tocca «Conferma in StudyOS», fai l'accesso al tuo account se serve e premi «Consenti». Non serve collegare il browser né tenere l'app aperta.",
    noName: "Per avere il tuo indirizzo scrivi il tuo nome nel profilo: l'indirizzo finisce con /u/il-tuo-nome/mcp.",
    noHub: "L'indirizzo compare quando apri StudyOS dal sito pubblicato. In questa finestra di sviluppo il connettore remoto non si usa.",
    off: "Su questo collegamento il connettore remoto non è ancora attivo: chiedi a chi gestisce StudyOS di attivarlo.",
    revoke: "Scollega il connettore remoto",
    revoked:
      "Connettore remoto scollegato: gli assistenti non possono più usare questo account con l'app chiusa. Per ricollegarlo serve un nuovo «Consenti».",
    none: "Nessun connettore remoto risultava collegato a questo account.",
    /** La revoca non è arrivata: il connettore remoto può essere ancora collegato. */
    failed: "Non è stato possibile scollegare il connettore remoto: potrebbe essere ancora collegato. Controlla la connessione e riprova.",
    retry: "Riprova"
  },

  /** Toglie solo ciò che questo browser ha approvato (l'hub lo riconosce dal suo segreto, non dal nome). */
  revokeButton: "Revoca gli accessi di questo browser",
  revokeAllButton: "Scollega gli assistenti di tutti",
  revokeAllPublicHint:
    "Su questo collegamento condiviso ogni browser può revocare solo i propri accessi: usa «Revoca gli accessi di questo browser» qui sopra.",
  revokeAllLocalCliHint:
    "Con un browser collegato tramite codice, per revocare tutti gli assistenti locali usa dal terminale: npm run agent -- --revoke-all.",
  revokeAllConfirm:
    "Scollega gli assistenti di tutte le persone che usano questo connettore, non solo i tuoi. Ognuno dovrà togliere il connettore StudyOS in ChatGPT o Claude e aggiungerlo di nuovo.",
  revokeAllConfirmLabel: "Scollega tutti",
  /** Hub di prima della 1.6.0 (o non raggiungibile): la revoca di questo browser apre la conferma per tutti. */
  oldHubAllOnly: "Questo collegamento non è ancora aggiornato: finché non lo è, sa solo scollegare gli assistenti di tutti.",
  /** Il browser non ha ancora il suo segreto (hub irraggiungibile quando l'ha chiesto). */
  noSecret: "Questo browser non ha ancora il suo segreto per le revoche: ricarica la pagina e riprova.",

  /** Esito di «Revoca gli accessi di questo browser». */
  revokedMine: (count: number) =>
    count > 0
      ? `Hai tolto l'accesso a ${assistants(count)} ${count === 1 ? "approvato" : "approvati"} da questo browser. Gli altri assistenti restano collegati.`
      : "Nessun assistente risultava approvato da questo browser.",
  /** Accessi senza browser che li ha approvati (di prima dell'aggiornamento, o da un'app senza segreto). */
  revokedLegacy: (count: number, allButton: string) =>
    count === 1
      ? `${links(count)} di prima dell'aggiornamento non dice quale browser l'ha approvato e resta attivo. Se era tuo, usa «${allButton}» in Avanzate: scollega anche gli assistenti delle altre persone.`
      : `${links(count)} di prima dell'aggiornamento non dicono quale browser li ha approvati e restano attivi. Se erano tuoi, usa «${allButton}» in Avanzate: scollega anche gli assistenti delle altre persone.`,
  revokedAll:
    "Tutti gli assistenti sono scollegati, anche quelli delle altre persone che usano questo connettore. Per ricollegarne uno, toglilo e aggiungilo di nuovo in ChatGPT o Claude.",
  browserStays: "Questo browser resta collegato.",
  /** Revoca senza browser collegato e senza permessi remoti da togliere. */
  pairFirst: (local: boolean) =>
    local
      ? "Collega prima questo browser con il codice che compare nel terminale (npm run agent)."
      : "Collega prima questo browser con la chiave di collegamento.",

  advanced: "Avanzate",
  advancedHint: "Regole di conferma, modifiche senza conferma per 15 minuti, più persone e «Scollega gli assistenti di tutti», ultime azioni.",
  advancedHintPublic: "Regole di conferma, modifiche senza conferma per 15 minuti, più persone, ultime azioni.",
  rulesTitle: "Cosa può fare un assistente",
  rulesBody:
    "Con «Collega ChatGPT o Claude» l'assistente all'inizio può leggere liberamente e ti chiede conferma per tutto il resto. Solo tu puoi cambiare queste regole, non l'assistente. Con «Consenti» sulle eliminazioni, cancella senza chiederti nulla: sceglilo solo se lo vuoi davvero. Condividere i tuoi dati con altre persone, o cambiare una condivisione, chiede sempre la tua conferma. Il connettore remoto non segue queste regole: chiede conferma solo per le condivisioni.",
  trustWrites: "Consenti le modifiche per 15 minuti",
  trustBack: "Torna a chiedere conferma",
  trustedUntil: (time: string) =>
    `Modifiche senza conferma fino alle ${time}. Le eliminazioni e le condivisioni chiedono ancora conferma.`,
  activityTitle: "Ultime azioni",
  activityEmpty: "Ancora nessuna azione. Qui vedrai cosa fanno gli assistenti; l'elenco resta solo in questo browser."
} as const;

/** Conferma del connettore remoto dal sito (#collega=…), anche senza browser collegato all'hub. */
export const SITE_CONSENT_TEXT = {
  eyebrow: "Connettore remoto",
  title: (client: string) => `${client} chiede di collegarsi`,
  loading: "Sto leggendo la richiesta di collegamento…",
  code: "Codice",
  codeHint: "Deve essere lo stesso della pagina aperta dall'assistente. Se è diverso, rifiuta.",
  /** Contro i link mandati da altri: chi apre /authorize per il tuo indirizzo può girarti il link. */
  onlyYours: "Consenti solo se hai appena collegato tu StudyOS in ChatGPT o Claude. Se qualcuno ti ha mandato questo link, rifiuta: darebbe a lui i tuoi dati.",
  returnTo: (host: string) => `Dopo la conferma torni a ${host}.`,
  read: "Leggere materie, attività, esami e il resto dei tuoi dati",
  write: "Anche creare, modificare ed eliminare",
  approve: "Consenti",
  deny: "Rifiuta",
  later: "Non ora",
  working: "Sto collegando…",
  done: "Fatto: torno all'assistente…",
  denied: "Richiesta rifiutata: torno all'assistente…",
  offline: "Il collegamento per gli assistenti non risponde. Controlla la connessione e riprova.",
  retry: "Riprova",
  signIn: "Per confermare fai l'accesso al tuo account StudyOS: la richiesta resta qui per qualche minuto.",
  toSignIn: "Vai all'accesso",
  noName: "Per confermare serve il tuo nome nel profilo: è quello scritto nell'indirizzo del connettore.",
  toProfile: "Vai al profilo",
  loadingName: "Sto leggendo il tuo profilo…",
  otherAccount: (account: string, mine: string) =>
    `Questo collegamento è per l'account «${account}», ma qui hai fatto l'accesso come «${mine}». Rifiuta, oppure usa l'indirizzo che trovi in Impostazioni → Agenti di questo account.`,
  expired: "La richiesta è scaduta. Ripeti il collegamento dall'assistente.",
  decided: "Questa richiesta è già stata decisa. Se il collegamento non è riuscito, ripetilo dall'assistente."
} as const;
