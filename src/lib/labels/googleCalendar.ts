// Testi dell'interfaccia per la sincronizzazione opzionale con Google Calendar.
export const GCAL_TEXT = {
  menuItem: "Sincronizza Google Calendar",
  drawerTitle: "Google Calendar",
  drawerSubtitle: "Importazione diretta e gratuita di eventi Google Calendar e Google Tasks in StudyOS.",
  offBadge: "Disattivata",
  connectedBadge: "Collegato",
  syncingBadge: "Sincronizzazione…",
  reconnectBadge: "Da ricollegare",
  introTitle: "Sincronizzazione opzionale in sola lettura",
  introBody:
    "Quando la attivi, StudyOS importa direttamente i tuoi eventi da Google Calendar e i promemoria con data da Google Tasks (inclusi quelli creati con Assistente Google), tenendoli aggiornati in automatico. Non è attiva di default e non modifica né elimina nulla su Google.",
  connectBtn: "Collega Google Calendar",
  connectingBtn: "Collegamento in corso…",
  reconnectBtn: "Ricollega Google",
  authorizeTasksBtn: "Autorizza anche Google Tasks",
  tasksScopeMissingHint:
    "Il collegamento attuale ha solo il permesso per Google Calendar. Autorizza anche Google Tasks in sola lettura per importare i promemoria di Assistente Google.",
  syncNowBtn: "Sincronizza ora",
  syncingBtn: "Sincronizzazione…",
  notConfigured:
    "Questa build non ha ancora l'ID OAuth di Google configurato. Imposta VITE_GOOGLE_CLIENT_ID e VITE_AGENT_HUB_ORIGIN.",
  autoSyncLabel: "Sincronizzazione automatica",
  autoSyncHint: "Aggiorna all'apertura dell'app, al ritorno sulla scheda e ogni 3 minuti.",
  syncTasksLabel: "Includi Google Tasks (Assistente Google)",
  syncTasksHint: "Importa nel calendario anche i promemoria e le attività di Google Tasks con una data.",
  calendarsLabel: "Calendari Google da importare",
  calendarsHint: "Scegli quali calendari importare in StudyOS. Togliendo la spunta vengono rimossi gli eventi di quel calendario.",
  primaryTag: "Principale",
  categoryLabel: "Tipologia predefinita",
  categoryHint: "Applicata ai nuovi eventi importati da Google Calendar.",
  lastSync: (when: string) => `Ultimo aggiornamento: ${when}`,
  neverSynced: "Non ancora sincronizzato.",
  syncResult: (added: number, updated: number, deleted: number) => {
    const parts: string[] = [];
    if (added) parts.push(`${added} ${added === 1 ? "aggiunto" : "aggiunti"}`);
    if (updated) parts.push(`${updated} ${updated === 1 ? "aggiornato" : "aggiornati"}`);
    if (deleted) parts.push(`${deleted} ${deleted === 1 ? "rimosso" : "rimossi"}`);
    return parts.length ? `Sincronizzato: ${parts.join(", ")}.` : "Calendario già aggiornato.";
  },
  disconnectTitle: "Scollega Google Calendar",
  disconnectHint: "Revoca l'accesso su questo dispositivo e ferma la sincronizzazione.",
  removeImportedLabel: "Rimuovi da StudyOS anche gli eventi importati da Google",
  disconnectBtn: "Scollega",
  confirmDisconnectBtn: "Conferma scollegamento",
  cancelBtn: "Annulla",
  quickSyncTitle: "Sincronizza Google Calendar"
} as const;
