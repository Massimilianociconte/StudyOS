// Testi dell'interfaccia per la sincronizzazione opzionale con Google Calendar.
export const GCAL_TEXT = {
  menuItem: "Sincronizza Google Calendar",
  drawerTitle: "Google Calendar",
  drawerSubtitle: "Importazione diretta e gratuita dei tuoi impegni Google in StudyOS.",
  offBadge: "Disattivata",
  connectedBadge: "Collegato",
  syncingBadge: "Sincronizzazione…",
  reconnectBadge: "Da ricollegare",
  introTitle: "Sincronizzazione opzionale in sola lettura",
  introBody:
    "Quando la attivi, StudyOS importa direttamente i tuoi eventi da Google Calendar (anche quelli aggiunti con Assistente Google) e li tiene aggiornati automaticamente. Non è attiva di default e non modifica né elimina nulla su Google Calendar.",
  connectBtn: "Collega Google Calendar",
  connectingBtn: "Collegamento in corso…",
  reconnectBtn: "Ricollega Google",
  syncNowBtn: "Sincronizza ora",
  syncingBtn: "Sincronizzazione…",
  notConfigured:
    "Questa build non ha ancora l'ID OAuth di Google configurato. Imposta VITE_GOOGLE_CLIENT_ID e VITE_AGENT_HUB_ORIGIN.",
  autoSyncLabel: "Sincronizzazione automatica",
  autoSyncHint: "Aggiorna all'apertura dell'app, al ritorno sulla scheda e ogni 3 minuti.",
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
