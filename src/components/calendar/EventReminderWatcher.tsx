// Promemoria degli eventi mentre l'app è aperta. Caricato a parte dalla campanella (NotificationsBell),
// fuori dal bundle d'ingresso: non disegna niente, mette un timer per ogni promemoria delle prossime
// 48 ore e, quando scatta, aggiunge una notifica in app (che apre il calendario) e, se il permesso è
// stato dato, una notifica di sistema. Le chiavi già avvisate restano sul dispositivo. I promemoria
// persi ad app chiusa (ultime 24 ore, evento non ancora cominciato) arrivano solo nella campanella.
import { useEffect, useMemo, useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { useStudyStore } from "../../store/useStudyStore";
import { useGroupExamStore } from "../../store/useGroupExamStore";
import { dropUnconfirmedGroupReminders, groupExamsConfirmed, reminderSourceEvents } from "../../lib/reminderSources";
import { EVENT_REMINDER_TEXT } from "../../lib/labels/eventReminders";
import {
  FIRED_STORAGE_KEY,
  REMINDER_GRACE_MS,
  missedReminders,
  notificationIdOf,
  parseFired,
  planReminders,
  pruneFired,
  plannedReminderWhenText,
  splitMissed,
  type PlannedReminder
} from "../../lib/eventReminders";
import { systemNotificationState } from "../../lib/timerAlerts";
import { PUSH_REMINDER_URL, reminderTagOf } from "../../lib/pushReminders";
import { cloudConfigured, getCloudSyncState } from "../../lib/cloudSyncState";
import { useCloudSession } from "../../hooks/useCloudSession";
import { PRIVATE_REMINDER_TITLE, alreadyShown, pushPrivateOf, readReminderShown, recordReminderShown } from "../../lib/pushLocal";

/** Si ripianifica anche da solo ogni tanto (timer rallentati in background, giorno che cambia). */
const REPLAN_MS = 10 * 60_000;

// Ripiego se il localStorage non c'è (navigazione privata): separato per account (`userId:key`).
const firedHere = new Set<string>();
const firedStorageKey = (userId?: string | null) => (userId ? `${FIRED_STORAGE_KEY}:${userId}` : FIRED_STORAGE_KEY);
const firedMemKey = (userId: string | null | undefined, key: string) => `${userId ?? "local"}:${key}`;

const readFired = (userId?: string | null): Record<string, number> => {
  try {
    return parseFired(window.localStorage.getItem(firedStorageKey(userId)));
  } catch {
    return {};
  }
};

const writeFired = (fired: Record<string, number>, userId?: string | null) => {
  try {
    window.localStorage.setItem(firedStorageKey(userId), JSON.stringify(fired));
  } catch {
    // spazio pieno o storage bloccato: resta il ripiego in memoria
  }
};

/**
 * Notifica di sistema del promemoria; true se il sistema l'ha accettata. Stesso tag e stesso
 * indirizzo della push del server (reminderTagOf): se arrivano tutte e due se ne vede una sola.
 */
async function showSystemReminder(key: string, title: string, body: string): Promise<boolean> {
  if (systemNotificationState() !== "granted") return false;
  const options = { body, tag: reminderTagOf(key), icon: "./icons/studyos-192.png", data: { url: PUSH_REMINDER_URL } };
  try {
    // Su Android la notifica passa dal service worker; altrove basta il costruttore.
    const registration = await navigator.serviceWorker?.getRegistration();
    if (registration) {
      await registration.showNotification(title, options);
      return true;
    }
    new Notification(title, options);
    return true;
  } catch {
    // rifiutata dal sistema: resta la notifica in app
    return false;
  }
}

/** Mostrata qui: il server non la manda di nuovo con l'app chiusa (solo con un account). */
const markShownOnServer = (key: string) => {
  if (!cloudConfigured || !getCloudSyncState().session) return;
  void import("../../lib/pushReminderSync").then((module) => module.markReminderShown(key)).catch(() => undefined);
};

/** La persona sta usando questa scheda: solo allora la notifica di qui vale per tutti i dispositivi. */
const inUse = () => {
  try {
    return document.visibilityState === "visible" && document.hasFocus();
  } catch {
    return false;
  }
};

/**
 * Notifica di sistema di un promemoria, una sola per dispositivo in ogni ordine di arrivo:
 * - la push del server l'ha già mostrata (service worker → pushLocal): niente, resta la campanella;
 * - mostrata qui: si ricorda (la push che arriva dopo la sostituisce in silenzio) e, solo se la
 *   scheda è in uso, il server non la manda più agli altri dispositivi. Una scheda dimenticata
 *   aperta su un computer non toglie il promemoria al telefono.
 * Con la password dell'app (e «Mostra il titolo nelle notifiche» spento) il titolo non compare.
 */
async function showReminderOnce(item: PlannedReminder, title: string, body: string) {
  const tag = reminderTagOf(item.key);
  if (alreadyShown(await readReminderShown(tag), item.at)) return;
  const hidden = pushPrivateOf(useStudyStore.getState().settings);
  const shown = await showSystemReminder(item.key, hidden ? PRIVATE_REMINDER_TITLE : title, body);
  if (!shown) return;
  await recordReminderShown(tag, "page");
  if (inUse()) markShownOnServer(item.key);
}

export function EventReminderWatcher() {
  const { events, examPlans, reminders, ready, addNotification } = useStudyStore(
    useShallow((state) => ({
      events: state.events,
      examPlans: state.examPlans,
      reminders: state.reminders,
      ready: !state.loading && !state.locked,
      addNotification: state.addNotification
    }))
  );
  // Eventi personali + appelli scelti (e chiusura delle iscrizioni) + promemoria autonomi.
  const groupSessions = useGroupExamStore((state) => state.sessions);
  const sources = useMemo(() => {
    // Calcolato durante il disegno, fuori dal riquadro d'errore dell'effetto: un dato strano non deve far cadere l'app.
    try {
      return reminderSourceEvents({ events, examPlans, reminders, groupSessions });
    } catch {
      return events;
    }
  }, [events, examPlans, reminders, groupSessions]);
  // Prima della lettura dei gruppi non si sa se un appello scelto c'è ancora o è stato spostato: niente «persi» o scatti dalla copia.
  const session = useCloudSession();
  const userId = session?.user.id ?? null;
  const groupState = useGroupExamStore(useShallow((state) => ({ ready: state.ready, available: state.available, viewerId: state.viewerId })));
  const confirmed = groupExamsConfirmed(groupState, userId ?? undefined);
  // Promemoria con l'app chiusa: le righe sul server seguono eventi e preferenze (solo con un account).
  useEffect(() => {
    if (!cloudConfigured) return undefined;
    let stop: (() => void) | undefined;
    let cancelled = false;
    void import("../../lib/pushReminderSync")
      .then((module) => {
        if (!cancelled) stop = module.startPushReminderSync();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
      stop?.();
    };
  }, []);

  // Tornando sulla scheda (o dal sonno del computer) i timer possono essere in ritardo: si ripianifica.
  const [wake, setWake] = useState(0);
  useEffect(() => {
    const bump = () => setWake((count) => count + 1);
    const onVisible = () => {
      if (document.visibilityState === "visible") bump();
    };
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("focus", bump);
    window.addEventListener("pageshow", bump);
    const interval = window.setInterval(bump, REPLAN_MS);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("focus", bump);
      window.removeEventListener("pageshow", bump);
      window.clearInterval(interval);
    };
  }, []);

  useEffect(() => {
    if (!ready) return undefined;
    /** Notifica in app (e, se `system`, di sistema) di un promemoria non ancora avvisato. */
    const notify = (item: PlannedReminder, nowMs: number, system: boolean) => {
      const memKey = firedMemKey(userId, item.key);
      if (firedHere.has(memKey)) return;
      const fired = readFired(userId);
      if (fired[item.key]) return;
      const title = (item.title ?? "").trim() || EVENT_REMINDER_TEXT.untitled;
      const body = plannedReminderWhenText(item, new Date(nowMs));
      firedHere.add(memKey);
      writeFired(pruneFired({ ...fired, [item.key]: nowMs }, nowMs), userId);
      // Datata all'ora del promemoria, non di adesso: con la sync, una lettura o un'eliminazione fatta
      // dopo su un altro dispositivo è più recente e vince (e nell'elenco sta al suo posto).
      const createdAt = new Date(Math.min(item.at, nowMs)).toISOString();
      void addNotification({ id: notificationIdOf(item.key), kind: "system", title, body, linkView: "calendar", createdAt }).catch(() => undefined);
      // Solo una notifica di sistema vera, in una scheda in uso, toglie la push agli altri dispositivi.
      if (system) void showReminderOnce(item, title, body).catch(() => undefined);
    };
    // Sta fuori dai riquadri d'errore delle viste: un dato strano non deve far cadere l'app.
    let plan: PlannedReminder[] = [];
    try {
      const now = new Date();
      const nowMs = now.getTime();
      plan = dropUnconfirmedGroupReminders(planReminders(sources, now), confirmed);
      // Persi ad app chiusa: solo nella campanella (niente notifica di sistema), i più recenti non ancora
      // avvisati, una volta. Gli altri si ricordano come avvisati, anche dopo un riavvio.
      const fired = readFired(userId);
      const { show, skip } = splitMissed(dropUnconfirmedGroupReminders(missedReminders(sources, now), confirmed), (key) => firedHere.has(firedMemKey(userId, key)) || Boolean(fired[key]));
      if (skip.length) {
        for (const item of skip) firedHere.add(firedMemKey(userId, item.key));
        writeFired(pruneFired({ ...fired, ...Object.fromEntries(skip.map((item) => [item.key, nowMs])) }, nowMs), userId);
      }
      for (const item of show) notify(item, nowMs, false);
    } catch {
      return undefined;
    }
    if (!plan.length) return undefined;
    const fire = (item: PlannedReminder) => {
      try {
        const nowMs = Date.now();
        // Un timer scattato molto in ritardo (computer in pausa) non avvisa: al risveglio il nuovo
        // piano lo ritrova tra i persi e lo mette nella campanella.
        if (nowMs - item.at > REMINDER_GRACE_MS) return;
        notify(item, nowMs, true);
      } catch {
        // promemoria non avvisato: niente di più
      }
    };
    const timers = plan.map((item) => window.setTimeout(() => fire(item), Math.max(0, item.at - Date.now())));
    return () => timers.forEach((id) => window.clearTimeout(id));
  }, [sources, confirmed, ready, wake, addNotification]);

  return null;
}
