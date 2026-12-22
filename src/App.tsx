import { Suspense, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { m } from "framer-motion";
import { useShallow } from "zustand/react/shallow";
import { selectPreferences, useStudyStore } from "./store/useStudyStore";
import { defaultSettings } from "./data/defaults";
import { lookToMigrate } from "./lib/accountLook";
import { AppShell } from "./components/AppShell";
import { LockScreen } from "./components/LockScreen";
import { ViewErrorBoundary } from "./components/ViewErrorBoundary";
import { lazyView } from "./lib/lazyView";
import { cloudConfigured, subscribeCloudSync } from "./lib/cloudSyncState";
import { startPushSessionGuard, syncPushPrivacy } from "./lib/pushDevice";
import { pushPrivateOf } from "./lib/pushLocal";
import { useViewMemory } from "./lib/uiState";
import { useGroupInviteLinks } from "./hooks/useGroupInviteLinks";
import { useShareInviteLinks } from "./hooks/useShareInviteLinks";
import { useSiteConsentLinks } from "./hooks/useSiteConsentLinks";
import { useOpenLink } from "./hooks/useOpenLink";
import type { AppView } from "./types";

const DashboardView = lazyView(() => import("./views/DashboardView"), "DashboardView");
const CalendarView = lazyView(() => import("./views/CalendarView"), "CalendarView");
const TasksView = lazyView(() => import("./views/TasksView"), "TasksView");
const StudyView = lazyView(() => import("./views/StudyView"), "StudyView");
const SubjectsView = lazyView(() => import("./views/SubjectsView"), "SubjectsView");
const ExamsView = lazyView(() => import("./views/ExamsView"), "ExamsView");
const CareerView = lazyView(() => import("./views/CareerView"), "CareerView");
const MaterialsView = lazyView(() => import("./views/MaterialsView"), "MaterialsView");
const GoalsView = lazyView(() => import("./views/GoalsView"), "GoalsView");
const StatsView = lazyView(() => import("./views/StatsView"), "StatsView");
const SettingsView = lazyView(() => import("./views/SettingsView"), "SettingsView");
const BarbView = lazyView(() => import("./views/BarbView"), "BarbView");
const GroupsView = lazyView(() => import("./views/GroupsView"), "GroupsView");
const SharingView = lazyView(() => import("./views/SharingView"), "SharingView");
const LearnView = lazyView(() => import("./views/LearnView"), "LearnView");

const views: Record<AppView, ReactNode> = {
  dashboard: <DashboardView />,
  calendar: <CalendarView />,
  tasks: <TasksView />,
  study: <StudyView />,
  subjects: <SubjectsView />,
  exams: <ExamsView />,
  career: <CareerView />,
  materials: <MaterialsView />,
  goals: <GoalsView />,
  stats: <StatsView />,
  barb: <BarbView />,
  groups: <GroupsView />,
  sharing: <SharingView />,
  learn: <LearnView />,
  settings: <SettingsView />
};

export default function App() {
  // Selettori mirati: l'App non si ri-renderizza a ogni modifica di task/eventi.
  const { init, loading, locked, activeView, themeMode, palette, density, error } = useStudyStore(
    useShallow((state) => ({
      init: state.init,
      loading: state.loading,
      locked: state.locked,
      activeView: state.activeView,
      themeMode: state.settings.themeMode,
      palette: state.settings.palette,
      density: state.settings.density,
      error: state.error
    }))
  );

  // Sezione e scroll sopravvivono al refresh (niente ritorno forzato alla dashboard).
  useViewMemory(activeView, !loading && !locked && !error);
  // Link/QR di invito: apre Gruppi e completa l'ingresso dopo login o registrazione.
  useGroupInviteLinks(!loading && !locked && !error);
  // Link/QR di condivisione: apre Condivisione sulla scheda dell'invito.
  useShareInviteLinks(!loading && !locked && !error);
  useSiteConsentLinks();
  // Notifica push toccata: ?apri=notifiche|condivisione|gruppi|calendario|agenti apre la pagina giusta.
  useOpenLink(!loading && !locked && !error);

  useEffect(() => {
    init().then(() => {
      // Motore di sync + supabase-js caricati in differita: fuori dal bundle iniziale.
      if (cloudConfigured) void import("./lib/cloudSync").then((module) => module.initCloudSync());
      if (cloudConfigured) void import("./lib/shareSync").then((module) => module.initShareSync());
      // Nome del profilo online (ricerca persone): stesso caricamento in differita.
      if (cloudConfigured) void import("./lib/peopleSync").then((module) => module.initPeopleSync());
      // Caricamenti e download dei file dei materiali (spazio file dell'account), anche questi in differita.
      if (cloudConfigured) void import("./lib/attachmentSync").then((module) => module.initAttachmentSync());
    });
  }, [init]);

  // Notifiche push: se questo dispositivo le aveva già attivate, si riallinea l'iscrizione all'avvio
  // e dopo ogni accesso; se la sessione finisce da sola (scaduta, revocata, uscita altrove) le
  // notifiche dell'account uscito smettono di arrivare qui. Il codice push si carica solo con il
  // permesso concesso (anche più tardi) o le notifiche già accese qui.
  useEffect(() => {
    if (loading || !cloudConfigured) return;
    return startPushSessionGuard(subscribeCloudSync, undefined, { isPrivate: () => pushPrivateOf(useStudyStore.getState().settings) });
  }, [loading]);

  // Sincronizzazione opzionale Google Calendar: si carica solo se attivata su questo dispositivo
  // (o se c'è un redirect OAuth mobile in attesa di completamento), e si riattiva anche subito dopo la connessione.
  const [gcalTick, setGcalTick] = useState(0);
  useEffect(() => {
    const onGcalChanged = () => setGcalTick((value) => value + 1);
    window.addEventListener("studyos:gcal-changed", onGcalChanged);
    return () => window.removeEventListener("studyos:gcal-changed", onGcalChanged);
  }, []);
  useEffect(() => {
    if (loading || locked || error) return;
    let hasGcal = false;
    try {
      hasGcal = Boolean(
        window.localStorage.getItem("studyos-gcal-v1") ||
        window.localStorage.getItem("studyos-gcal-pending")
      );
    } catch {
      return;
    }
    if (!hasGcal) return;
    let stop: (() => void) | undefined;
    let cancelled = false;
    void import("./lib/googleCalendarClient").then((mod) => {
      if (!cancelled) stop = mod.startGoogleCalendarAutoSync();
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [loading, locked, error, gcalTick]);

  // Tema scelto qui prima che seguisse l'account: passa all'account una volta, appena finisce una
  // sincronizzazione di questa sessione (preferenze aggiornate, niente copia vecchia sopra quella del cloud).
  useEffect(() => {
    if (loading || !cloudConfigured) return;
    let previous: string | undefined;
    let done = false;
    return subscribeCloudSync((sync) => {
      const finished = previous === "syncing" && sync.status === "idle";
      previous = sync.status;
      const state = useStudyStore.getState();
      if (done || !finished || state.locked || sync.accountChoice) return;
      done = true;
      const look = lookToMigrate(state.settings, selectPreferences(state), defaultSettings());
      if (look) void state.updateAppearance(look);
    });
  }, [loading]);

  // Password dell'app: i promemoria push di questo dispositivo arrivano senza titolo, salvo «Mostra il
  // titolo nelle notifiche» (pushPrivateOf). Cambiata la scelta, si riscrive la riga del dispositivo.
  const pushPrivate = useStudyStore((state) => pushPrivateOf(state.settings));
  useEffect(() => {
    if (loading || !cloudConfigured) return;
    syncPushPrivacy(pushPrivate);
  }, [loading, pushPrivate]);

  useEffect(() => {
    document.documentElement.dataset.theme = themeMode;
    document.documentElement.dataset.palette = palette;
    document.documentElement.dataset.density = density;
  }, [themeMode, palette, density]);

  useEffect(() => {
    if (loading) return;
    // Il collegamento agli agenti arriva in differita: non serve al primo disegno.
    let stop: (() => void) | undefined;
    let cancelled = false;
    void import("./lib/agentLink").then((module) => {
      if (cancelled) return;
      stop = module.startAgentLink();
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [loading]);

  // Connettore remoto (1.12.0): conferme chieste da un assistente con l'app chiusa e timer di studio
  // dell'account nel cloud. Con l'accesso fatto; in differita come il resto degli agenti.
  useEffect(() => {
    if (loading || !cloudConfigured) return;
    const stops: Array<() => void> = [];
    let cancelled = false;
    void import("./lib/agentCloudRequests").then((module) => {
      if (!cancelled) stops.push(module.startCloudRequests());
    }).catch(() => undefined);
    void import("./lib/timerCloud").then((module) => {
      if (!cancelled) stops.push(module.startTimerCloud());
    }).catch(() => undefined);
    return () => {
      cancelled = true;
      for (const stop of stops) stop();
    };
  }, [loading]);

  if (loading) {
    return (
      <main className="app-bg grid min-h-screen place-items-center px-6">
        <div className="soft-panel w-full max-w-sm p-8 text-center">
          <div className="mx-auto mb-5 h-20 w-20 animate-pulse rounded-super bg-[var(--accent)]" />
          <h1 className="text-3xl font-black">StudyOS</h1>
          <p className="mt-2 text-sm text-[var(--muted)]">Sto aprendo i tuoi dati…</p>
        </div>
      </main>
    );
  }

  if (locked) return <LockScreen />;

  return (
    <AppShell focusClockAvailable={!error}>
      {error ? (
        <div className="soft-panel border border-[var(--danger-border)] p-6 text-[var(--danger-text)]">{error}</div>
      ) : (
        <m.div
          key={activeView}
          initial={{ opacity: 0, y: 14, scale: 0.99 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          transition={{ duration: 0.24, ease: "easeOut" }}
        >
          <ViewErrorBoundary key={activeView}>
            <Suspense fallback={<div className="soft-panel min-h-[240px] p-8 text-lg font-black">Caricamento…</div>}>
              {views[activeView]}
            </Suspense>
          </ViewErrorBoundary>
        </m.div>
      )}
    </AppShell>
  );
}
