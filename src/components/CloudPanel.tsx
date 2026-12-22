import { useEffect, useRef, useState } from "react";
import { localDayKey } from "../lib/dates";
import { Button, Field, Panel, PasswordInput, Pill, inputClass } from "./ui";
import { confirmDialog } from "./ConfirmDialog";
import { whenPersisted } from "../lib/persistence";
import { signOutThisDevice } from "../lib/deviceSignOut";
import { turnOffPushHere } from "../lib/pushDevice";
import { setCloudSyncState } from "../lib/cloudSyncState";
import { ACCOUNT_TEXT } from "../lib/labels/account";
import { ACCOUNT_CHOICE_TEXT, CLOUD_STUCK_TEXT, FILE_TEXT } from "../lib/labels";
import { deleteLocalFiles, pendingFilesLeftPlain } from "../lib/attachmentFiles";
import { pickCollections } from "../lib/collections";
import { createBackupEnvelope, downloadJson } from "../lib/backup";
import { stuckSnapshot, type StuckItem } from "../lib/stuckOutbox";
import { SHARED_PENDING_TEXT } from "../lib/labels/sharing";
import { clearPendingShare } from "../lib/shareInvite";
import { useStudyStore } from "../store/useStudyStore";
import { useSharedStore } from "../store/useSharedStore";
import {
  isCloudConfigured,
  resendConfirmation,
  signIn,
  signOut,
  signUp
} from "../lib/supabase";
import {
  CLOUD_ITEM_MAX_KB,
  chooseAccountSwitch,
  discardStuck,
  forcePullNow,
  forcePushNow,
  getCloudSyncState,
  listStuck,
  requestSync,
  subscribeCloudSync,
  whenSyncIdle,
  type CloudSyncState
} from "../lib/cloudSync";

const PENDING_EMAIL_KEY = "studyos-pending-confirmation-email";

const formatRelative = (iso: string | null) => {
  if (!iso) return "mai";
  const diffMs = Date.now() - new Date(iso).getTime();
  const sec = Math.round(diffMs / 1000);
  if (sec < 5) return "adesso";
  if (sec < 60) return "pochi secondi fa";
  const min = Math.round(sec / 60);
  if (min < 60) return min === 1 ? "1 minuto fa" : `${min} minuti fa`;
  const hr = Math.round(min / 60);
  if (hr < 24) return hr === 1 ? "1 ora fa" : `${hr} ore fa`;
  return new Date(iso).toLocaleString("it-IT", { day: "numeric", month: "long", hour: "2-digit", minute: "2-digit" });
};

const statusLabel = (sync: CloudSyncState) => {
  if (!sync.session) return sync.status === "off" ? "Non disponibile" : "Non connesso";
  if (sync.accountChoice) return ACCOUNT_CHOICE_TEXT.label;
  if (sync.status === "offline") return "Senza connessione";
  if (sync.status === "syncing") return "Sincronizzazione…";
  if (sync.status === "error") return "Da controllare";
  if (sync.pendingChanges) return sync.pendingCount === 1 ? "1 modifica da inviare" : `${sync.pendingCount} modifiche da inviare`;
  if (sync.stuckCount) return CLOUD_STUCK_TEXT.label(sync.stuckCount);
  return "Sincronizzato";
};

const formatSize = (bytes: number) =>
  bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1).replace(".", ",")} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;

/**
 * Elementi troppo grandi per l'account (P12): restano solo qui e fermano cambio account e «togli i dati
 * da qui». La persona li vede, ne scarica una copia (backup parziale, da unire) o li toglie dalla coda
 * dopo una conferma sul posto.
 */
function StuckItems({ count, onInfo }: { count: number; onInfo: (info: { kind: "ok" | "err"; text: string }) => void }) {
  const [items, setItems] = useState<StuckItem[]>([]);
  const [asking, setAsking] = useState(false);
  const [working, setWorking] = useState(false);
  const vaultOn = useStudyStore((state) => state.settings.security.mode === "vault");
  // Come la copia di sicurezza: stessa cifratura, proposta già attiva con la password dell'app.
  const [protect, setProtect] = useState(
    () => vaultOn || useStudyStore.getState().settings.security.backupEncryptionDefault
  );
  const [passphrase, setPassphrase] = useState("");

  useEffect(() => {
    let alive = true;
    void listStuck()
      .then((list) => {
        if (alive) setItems(list);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [count]);

  const download = async () => {
    if (protect && passphrase.length < 8) {
      onInfo({ kind: "err", text: ACCOUNT_TEXT.stuckPasswordShort });
      return;
    }
    setWorking(true);
    try {
      await whenPersisted();
      const list = await listStuck();
      const state = useStudyStore.getState();
      const snapshot = stuckSnapshot(list, pickCollections(state));
      const envelope = await createBackupEnvelope(snapshot, state.settings, protect ? passphrase : undefined, "items");
      const day = localDayKey(new Date());
      downloadJson(`studyos-non-sincronizzati-${day}${protect ? "-encrypted" : ""}.json`, envelope);
      setPassphrase("");
      onInfo({ kind: "ok", text: ACCOUNT_TEXT.stuckDownloaded });
    } catch {
      onInfo({ kind: "err", text: ACCOUNT_TEXT.stuckFailed });
    } finally {
      setWorking(false);
    }
  };

  const discard = async () => {
    setWorking(true);
    try {
      await discardStuck(items);
      setAsking(false);
      onInfo({ kind: "ok", text: ACCOUNT_TEXT.stuckDiscarded });
    } catch {
      onInfo({ kind: "err", text: ACCOUNT_TEXT.stuckFailed });
    } finally {
      setWorking(false);
    }
  };

  const hasRejected = items.some((item) => item.reason === "rejected");
  const hasTooLarge = items.some((item) => item.reason === "too-large");
  const onlyRejected = hasRejected && !hasTooLarge;
  const headline = onlyRejected
    ? ACCOUNT_TEXT.stuckRejectedText(count)
    : hasRejected && hasTooLarge
      ? ACCOUNT_TEXT.stuckMixedText(count, CLOUD_ITEM_MAX_KB)
      : ACCOUNT_TEXT.stuckText(count, CLOUD_ITEM_MAX_KB);

  return (
    <div
      role="group"
      aria-labelledby="account-stuck-title"
      className="grid grid-cols-1 gap-2 rounded-[18px] border border-[var(--warning-border)] bg-[var(--warning-bg)] p-4"
    >
      <p id="account-stuck-title" className="text-sm font-black text-[var(--warning-text)]">
        {ACCOUNT_TEXT.stuckTitle}
      </p>
      <p className="text-sm font-bold text-[var(--warning-text)]">{headline}</p>
      <p className="text-sm text-[var(--warning-text)]">
        {onlyRejected ? ACCOUNT_TEXT.stuckRejectedWhich : ACCOUNT_TEXT.stuckWhich(CLOUD_ITEM_MAX_KB)}
      </p>
      {items.length ? (
        <ul className="grid grid-cols-1 gap-1 text-sm text-[var(--warning-text)]">
          {items.map((item) => (
            <li key={item.key} className="min-w-0 break-words">
              «{item.title || ACCOUNT_TEXT.stuckUntitled}» · {formatSize(item.size)} ·{" "}
              {item.reason === "rejected" ? ACCOUNT_TEXT.stuckReasonRejected : ACCOUNT_TEXT.stuckReasonTooLarge}
              {item.here ? "" : ` · ${ACCOUNT_TEXT.stuckNotHere}`}
            </li>
          ))}
        </ul>
      ) : null}
      <p className="text-sm text-[var(--warning-text)]">{onlyRejected ? ACCOUNT_TEXT.stuckRejectedFix : ACCOUNT_TEXT.stuckFix}</p>
      <p className="text-sm text-[var(--warning-text)]">{ACCOUNT_TEXT.stuckBlocks}</p>
      {asking ? (
        <div className="grid grid-cols-1 gap-2">
          <p className="text-sm font-bold text-[var(--warning-text)]">{ACCOUNT_TEXT.stuckDiscardWarning}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="soft" onClick={() => setAsking(false)} disabled={working} autoFocus>
              {ACCOUNT_TEXT.stuckDiscardCancel}
            </Button>
            <Button icon="Trash2" variant="danger" onClick={() => void discard()} disabled={working || !items.length}>
              {ACCOUNT_TEXT.stuckDiscardConfirm}
            </Button>
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-2">
          <label className="flex min-h-11 items-center gap-3 text-sm font-black text-[var(--warning-text)]">
            <input
              type="checkbox"
              checked={protect}
              onChange={(event) => setProtect(event.target.checked)}
              className="h-5 w-5 accent-[var(--accent)]"
            />
            {ACCOUNT_TEXT.stuckProtect}
          </label>
          {protect ? (
            <Field label={ACCOUNT_TEXT.stuckPassword}>
              <PasswordInput autoComplete="new-password" value={passphrase} onChange={(event) => setPassphrase(event.target.value)} />
            </Field>
          ) : (
            <p className="text-xs font-bold text-[var(--warning-text)]">
              {vaultOn ? ACCOUNT_TEXT.stuckCopyPlainVault : ACCOUNT_TEXT.stuckCopyPlain}
            </p>
          )}
          <div className="flex flex-wrap gap-2">
            <Button icon="Download" variant="soft" onClick={() => void download()} disabled={working}>
              {ACCOUNT_TEXT.stuckDownload}
            </Button>
            <Button icon="Trash2" variant="danger" onClick={() => setAsking(true)} disabled={working || !items.length}>
              {ACCOUNT_TEXT.stuckDiscard}
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

type Mode = "signin" | "signup";

export function CloudPanel() {
  const [sync, setSync] = useState<CloudSyncState>(() => getCloudSyncState());
  const [mode, setMode] = useState<Mode>("signin");
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState<{ kind: "ok" | "err" | "pending"; text: string } | null>(null);
  const [showAdvanced, setShowAdvanced] = useState(false);
  // «Esci dall'account» chiede sul posto: tenere i dati qui o toglierli (dispositivo non tuo).
  const [leaving, setLeaving] = useState(false);
  const actionsRef = useRef<HTMLDivElement>(null);
  const passwordRef = useRef<HTMLInputElement>(null);
  // Modifiche ai dati di altre persone non ancora inviate: l'uscita dall'account le perde.
  const sharedPending = useSharedStore((state) => state.outbox.length);
  const [pendingEmail, setPendingEmail] = useState<string | null>(() => {
    try {
      return typeof window !== "undefined" ? localStorage.getItem(PENDING_EMAIL_KEY) : null;
    } catch {
      return null;
    }
  });
  const configured = isCloudConfigured();

  useEffect(() => {
    if (!configured) return;
    return subscribeCloudSync(setSync);
  }, [configured]);

  // Uscito altrove (altra scheda, sessione scaduta): la domanda non resta pronta per il prossimo accesso.
  useEffect(() => {
    if (!sync.session) setLeaving(false);
  }, [sync.session]);

  useEffect(() => {
    if (sync.session && pendingEmail) {
      try {
        localStorage.removeItem(PENDING_EMAIL_KEY);
      } catch {
        // storage non disponibile
      }
      setPendingEmail(null);
    }
  }, [sync.session, pendingEmail]);

  if (!configured) {
    return (
      <Panel>
        <h3 className="mb-2 text-2xl font-black">Account non disponibile</h3>
        <p className="text-sm text-[var(--muted)]">
          In questa versione di StudyOS l'accesso con account non è attivo: i tuoi dati restano solo in questo browser.
        </p>
        <p className="mt-2 text-xs text-[var(--muted)]">
          Per chi gestisce l'app: servono VITE_SUPABASE_URL e VITE_SUPABASE_PUBLISHABLE_KEY nel file .env.
        </p>
      </Panel>
    );
  }

  const handleSignIn = async () => {
    if (!email.trim() || !password) {
      setInfo({ kind: "err", text: "Scrivi email e password per accedere." });
      return;
    }
    setBusy(true);
    setInfo(null);
    try {
      await signIn(email.trim(), password);
      setPassword("");
      setInfo({ kind: "ok", text: "Accesso fatto. Da ora i tuoi dati si sincronizzano da soli su tutti i dispositivi." });
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Accesso non riuscito. Riprova.";
      if (/email not confirmed/i.test(msg)) {
        try {
          localStorage.setItem(PENDING_EMAIL_KEY, email.trim());
        } catch {
          // storage non disponibile
        }
        setPendingEmail(email.trim());
        setInfo({
          kind: "pending",
          text: "Email non ancora confermata. Apri il link che ti abbiamo inviato, poi torna qui e accedi di nuovo."
        });
      } else if (/invalid login credentials/i.test(msg)) {
        setInfo({
          kind: "err",
          text: "Email o password sbagliate. Se non hai ancora un account, scegli «Sono nuovo»."
        });
      } else {
        setInfo({ kind: "err", text: msg });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleSignUp = async () => {
    if (!email.trim() || password.length < 8) {
      setInfo({ kind: "err", text: "Scrivi un'email valida e una password di almeno 8 caratteri." });
      return;
    }
    setBusy(true);
    setInfo(null);
    try {
      const data = await signUp(email.trim(), password);
      setPassword("");
      if (data.session) {
        setInfo({ kind: "ok", text: "Account creato. Da ora i tuoi dati si sincronizzano da soli su tutti i dispositivi." });
      } else {
        try {
          localStorage.setItem(PENDING_EMAIL_KEY, email.trim());
        } catch {
          // storage non disponibile
        }
        setPendingEmail(email.trim());
        setInfo({
          kind: "pending",
          text: `Quasi fatto: ti abbiamo mandato un'email a ${email.trim()}. Apri il link per confermare l'account, poi torna qui e accedi. Fino ad allora i dati restano solo in questo browser.`
        });
        setMode("signin");
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : "Registrazione non riuscita. Riprova.";
      if (/already registered|already exists|user exists/i.test(msg)) {
        setInfo({ kind: "err", text: "Esiste già un account con questa email: accedi con la tua password." });
        setMode("signin");
      } else {
        setInfo({ kind: "err", text: msg });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleResend = async () => {
    if (!pendingEmail) return;
    setBusy(true);
    setInfo(null);
    try {
      await resendConfirmation(pendingEmail);
      setInfo({
        kind: "pending",
        text: `Nuova email di conferma inviata a ${pendingEmail}. Controlla anche lo spam.`
      });
    } catch (error) {
      setInfo({
        kind: "err",
        text: error instanceof Error ? error.message : "Invio non riuscito. Riprova tra qualche minuto."
      });
    } finally {
      setBusy(false);
    }
  };

  const handleClearPending = () => {
    try {
      localStorage.removeItem(PENDING_EMAIL_KEY);
    } catch {
      // storage non disponibile
    }
    setPendingEmail(null);
    setInfo(null);
  };

  const cancelLeave = () => {
    setLeaving(false);
    // Il focus torna su «Esci dall'account», non sul body.
    window.setTimeout(() => actionsRef.current?.querySelector<HTMLElement>("[data-leave]")?.focus(), 0);
  };

  // Solo da questo dispositivo («local»): prima l'uscita era da tutti i dispositivi, anche dal tablet
  // di chi aveva fatto l'accesso qui solo per un momento.
  const leaveKeepingData = async () => {
    setBusy(true);
    setInfo(null);
    try {
      await turnOffPushHere();
      const result = await signOut("local");
      setLeaving(false);
      // Un invito aperto da link resta di chi l'ha aperto: il prossimo account su questo dispositivo non lo vede.
      // Qui e non solo al cambio di sessione: senza server la pagina si ricarica prima che la sessione cambi.
      clearPendingShare();
      if (result.localOnly) {
        setInfo({ kind: "pending", text: ACCOUNT_TEXT.leftOffline });
        await whenPersisted().catch(() => undefined);
        window.location.reload();
        return;
      }
      setInfo({ kind: "ok", text: ACCOUNT_TEXT.leftKeep });
    } catch (error) {
      setInfo({ kind: "err", text: error instanceof Error ? error.message : ACCOUNT_TEXT.leaveFailed });
    } finally {
      setBusy(false);
    }
  };

  // Come «Ho dimenticato la password» (LockScreen): prima l'uscita solo da qui, poi i dati del
  // dispositivo si cancellano (nome, foto, materie…). Nell'account resta tutto.
  const leaveRemovingData = async () => {
    if (sync.pendingCount > 0 || sync.stuckCount) return;
    // Password dell'app attiva e file non ancora caricati: sono l'unica copia, e lo svuotamento li
    // lascerebbe qui in chiaro (il vault sparisce). Si chiede: eliminarli, o restare e aspettare.
    const plainLeft = await pendingFilesLeftPlain().catch(() => [] as string[]);
    if (plainLeft.length) {
      const ok = await confirmDialog({
        title: "File locali non ancora caricati",
        message: FILE_TEXT.leavePendingAsk(plainLeft.length),
        confirmLabel: "Elimina file ed esci",
        tone: "danger",
        icon: "Trash2"
      });
      if (!ok) return;
      try {
        await deleteLocalFiles(plainLeft);
      } catch (error) {
        setInfo({ kind: "err", text: error instanceof Error ? error.message : ACCOUNT_TEXT.leaveFailed });
        return;
      }
    }
    setBusy(true);
    setInfo(null);
    try {
      await turnOffPushHere();
      const signedOut = await signOutThisDevice({
        configured: true,
        signOut: () => signOut("local"),
        removeItem: (key) => window.localStorage.removeItem(key),
        dropSession: () => setCloudSyncState({ session: null, lastSync: null, status: "idle", error: undefined }),
        schedule: (fn, ms) => void window.setTimeout(fn, ms)
      });
      clearPendingShare();
      // Una sincronizzazione già partita finisce prima dello svuotamento (le sue righe tardive
      // vengono comunque scartate: la sessione non c'è più).
      await whenSyncIdle();
      await useStudyStore.getState().resetAllData({ propagate: false });
      // Profilo vuoto: si riparte da Home («Per iniziare»), non da Impostazioni. Solo a svuotamento
      // riuscito: se fallisce l'errore resta qui, visibile.
      useStudyStore.getState().setActiveView("dashboard");
      // Sessione tolta solo dallo storage: supabase-js può averne una copia in memoria, si riparte puliti.
      if (signedOut === "removed-here") window.location.reload();
      // Pannello ancora aperto (es. in un invito di gruppo): torna al modulo di accesso.
      setLeaving(false);
      setBusy(false);
    } catch (error) {
      setInfo({ kind: "err", text: error instanceof Error ? error.message : ACCOUNT_TEXT.leaveFailed });
      setBusy(false);
    }
  };

  const handleForcePull = async () => {
    const ok = await confirmDialog({
      title: "Riscaricare tutto dall'account?",
      message:
        "Per ogni elemento salvato nell'account, la versione dell'account sostituisce quella di questo dispositivo. Gli elementi che esistono solo qui restano.",
      confirmLabel: "Riscarica tutto",
      tone: "primary",
      icon: "Download"
    });
    if (!ok) return;
    setBusy(true);
    setInfo(null);
    try {
      await forcePullNow();
    } catch (error) {
      setInfo({ kind: "err", text: error instanceof Error ? error.message : "Errore durante la sincronizzazione." });
    } finally {
      setBusy(false);
    }
  };

  // Risposta alla domanda «dati di un altro account»: solo da un pulsante, mai per mancata risposta.
  const chooseSwitch = async (choice: "separate" | "merge") => {
    setBusy(true);
    setInfo(null);
    try {
      await chooseAccountSwitch(choice);
    } catch (error) {
      setInfo({ kind: "err", text: error instanceof Error ? error.message : "Operazione non riuscita. Riprova." });
    } finally {
      setBusy(false);
    }
  };

  const handleForcePush = async () => {
    setBusy(true);
    setInfo(null);
    try {
      await forcePushNow();
    } catch (error) {
      setInfo({ kind: "err", text: error instanceof Error ? error.message : "Invio non riuscito. Riprova." });
    } finally {
      setBusy(false);
    }
  };

  const handleSyncNow = async () => {
    setBusy(true);
    try {
      await Promise.all([
        requestSync(),
        // Anche le modifiche ai dati di altre persone (caricato solo se ce ne sono: resta fuori dal bundle iniziale).
        sharedPending > 0 ? import("../lib/shareSync").then((module) => module.syncSharedNow()).catch(() => undefined) : undefined
      ]);
    } catch (error) {
      setInfo({ kind: "err", text: error instanceof Error ? error.message : "Sincronizzazione non riuscita." });
    } finally {
      setBusy(false);
    }
  };

  const session = sync.session;
  const tone =
    info?.kind === "ok"
      ? "border-[var(--success-border)] bg-[var(--success-bg)] text-[var(--success-text)]"
      : info?.kind === "err"
      ? "border-[var(--danger-border)] bg-[var(--danger-bg)] text-[var(--danger-text)]"
      : "border-[var(--warning-border)] bg-[var(--warning-bg)] text-[var(--warning-text)]";

  return (
    <Panel>
      <div className="mb-4 flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-2xl font-black">{session ? "Sei connesso" : "Accedi o crea un account"}</h3>
          <p className="text-sm text-[var(--muted)]">
            {session
              ? "Ogni modifica si salva subito su questo dispositivo e arriva all'account appena sei online, anche dopo un periodo senza rete."
              : "Con un account ritrovi gli stessi dati su ogni dispositivo. Ti servono solo un'email e una password."}
          </p>
          <p className="mt-2 text-xs font-bold text-[var(--warning-text)]">
            Nell'account i dati sono salvati senza cifratura: la protezione con password di StudyOS vale solo su questo dispositivo.
          </p>
        </div>
        <Pill active={sync.status === "idle" && !!session} className="shrink-0">
          {statusLabel(sync)}
        </Pill>
      </div>

      {session ? (
        <div className="grid grid-cols-1 gap-3">
          <div className="quiet-panel p-4">
            <p className="text-xs font-black uppercase text-[var(--faint)]">Il tuo account</p>
            <p className="break-all font-black">{session.user.email}</p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              {session.user.email_confirmed_at ? "Email confermata" : "Email non ancora confermata"} · Ultima sincronizzazione: {formatRelative(sync.lastSync)}
            </p>
            <p className="mt-1 text-xs text-[var(--muted)]">
              Modifiche da inviare: {sync.pendingCount} · Aggiornamento in tempo reale: {sync.realtime ? "attivo" : "no, controllo ogni tanto"}
            </p>
          </div>

          {sync.accountChoice ? (
            // Dati di un altro account su questo dispositivo: la sincronizzazione aspetta questa scelta.
            // Il fuoco va sulla scelta sicura; unire richiede il suo pulsante (mai «nessuna risposta»).
            <div
              role="group"
              aria-labelledby="account-switch-title"
              className="grid grid-cols-1 gap-2 rounded-[18px] border border-[var(--warning-border)] bg-[var(--warning-bg)] p-4"
            >
              <p id="account-switch-title" className="text-sm font-black text-[var(--warning-text)]">
                {ACCOUNT_TEXT.switchTitle}
              </p>
              <p className="text-sm font-bold text-[var(--warning-text)]">{ACCOUNT_TEXT.switchText}</p>
              <p className="text-sm text-[var(--warning-text)]">{ACCOUNT_TEXT.switchSeparateHint}</p>
              <p className="text-sm text-[var(--warning-text)]">{ACCOUNT_TEXT.switchMergeHint}</p>
              <div className="mt-1 flex flex-wrap gap-2">
                <Button icon="Check" variant="primary" onClick={() => void chooseSwitch("separate")} disabled={busy} autoFocus>
                  {ACCOUNT_TEXT.switchSeparate}
                </Button>
                <Button icon="Upload" variant="soft" onClick={() => void chooseSwitch("merge")} disabled={busy}>
                  {ACCOUNT_TEXT.switchMerge}
                </Button>
              </div>
            </div>
          ) : null}

          {sync.warning ? (
            <p className="rounded-[18px] border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-sm font-bold text-[var(--warning-text)]">
              {sync.warning}
            </p>
          ) : null}

          {sync.stuckCount ? <StuckItems count={sync.stuckCount} onInfo={setInfo} /> : null}

          {sync.error ? (
            <p className="rounded-[18px] border border-[var(--danger-border)] bg-[var(--danger-bg)] p-3 text-sm font-bold text-[var(--danger-text)]">
              {sync.error}
            </p>
          ) : null}

          {leaving ? (
            // Stesso schema delle domande sul posto (Scartare le modifiche?): niente finestra del browser.
            <div role="group" aria-labelledby="account-leave-title" className="quiet-panel grid grid-cols-1 gap-2 p-4">
              <p id="account-leave-title" className="text-sm font-black">
                {ACCOUNT_TEXT.leaveTitle}
              </p>
              <p className="text-sm font-bold text-[var(--muted)]">{ACCOUNT_TEXT.leaveText}</p>
              <p className="text-sm text-[var(--muted)]">{ACCOUNT_TEXT.leaveKeepHint}</p>
              <p className="text-sm text-[var(--muted)]">{ACCOUNT_TEXT.leaveRemoveHint}</p>
              {sync.pendingCount > 0 || sharedPending > 0 || sync.stuckCount ? (
                <div className="grid grid-cols-1 gap-2 rounded-[18px] border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3">
                  {sync.pendingCount > 0 ? (
                    <p className="text-sm font-bold text-[var(--warning-text)]">{ACCOUNT_TEXT.leavePending(sync.pendingCount)}</p>
                  ) : null}
                  {sharedPending > 0 ? <p className="text-sm font-bold text-[var(--warning-text)]">{SHARED_PENDING_TEXT.leave(sharedPending)}</p> : null}
                  {sync.warning && sync.pendingCount > 0 ? <p className="text-sm font-bold text-[var(--warning-text)]">{sync.warning}</p> : null}
                  {/* Elementi troppo grandi: l'elenco con copia e «togli dalla coda» è nel riquadro qui sopra. */}
                  {sync.stuckCount ? <p className="text-sm font-bold text-[var(--warning-text)]">{ACCOUNT_TEXT.stuckBlocks}</p> : null}
                  {sync.pendingCount > 0 || sharedPending > 0 ? (
                    <div className="flex flex-wrap gap-2">
                      <Button icon="Sparkles" variant="soft" onClick={handleSyncNow} disabled={busy || sync.status === "syncing"}>
                        {ACCOUNT_TEXT.leaveSyncNow}
                      </Button>
                    </div>
                  ) : null}
                </div>
              ) : null}
              <div className="mt-1 flex flex-wrap justify-end gap-2">
                <Button variant="soft" onClick={cancelLeave} disabled={busy} autoFocus>
                  {ACCOUNT_TEXT.leaveCancel}
                </Button>
                <Button icon="LogOut" variant="soft" onClick={() => void leaveKeepingData()} disabled={busy}>
                  {ACCOUNT_TEXT.leaveKeep}
                </Button>
                <Button icon="Trash2" variant="danger" onClick={() => void leaveRemovingData()} disabled={busy || sync.pendingCount > 0 || Boolean(sync.stuckCount)}>
                  {ACCOUNT_TEXT.leaveRemove}
                </Button>
              </div>
            </div>
          ) : (
            <div ref={actionsRef} className="flex flex-wrap gap-2">
              <Button icon="Sparkles" variant="soft" onClick={handleSyncNow} disabled={busy || sync.status === "syncing"}>
                Sincronizza ora
              </Button>
              <Button
                icon="LogOut"
                variant="danger"
                data-leave=""
                onClick={() => {
                  setInfo(null);
                  setLeaving(true);
                }}
                disabled={busy}
              >
                Esci dall'account
              </Button>
              <Button icon="Settings" variant="ghost" aria-expanded={showAdvanced} onClick={() => setShowAdvanced((value) => !value)}>
                {showAdvanced ? "Nascondi altre opzioni" : "Altre opzioni"}
              </Button>
            </div>
          )}

          {showAdvanced ? (
            <div className="quiet-panel grid grid-cols-1 gap-2 p-4">
              <p className="text-xs font-bold text-[var(--muted)]">
                Servono solo se qualcosa non torna tra i dispositivi: di solito la sincronizzazione automatica basta.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button icon="Upload" variant="soft" onClick={handleForcePush} disabled={busy}>
                  Invia di nuovo tutto all'account
                </Button>
                <Button icon="Download" variant="soft" onClick={handleForcePull} disabled={busy}>
                  Riscarica tutto dall'account
                </Button>
              </div>
            </div>
          ) : null}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3">
          <div className="rounded-[18px] border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-xs font-bold text-[var(--warning-text)]">
            Per ora i tuoi dati sono solo in questo browser. Accedi (dopo aver confermato l'email) per ritrovarli anche sugli altri dispositivi.
          </div>

          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              aria-pressed={mode === "signin"}
              onClick={() => {
                setMode("signin");
                setInfo(null);
              }}
              className={`min-h-11 rounded-[18px] border px-3 text-sm font-black ${
                mode === "signin"
                  ? "border-transparent bg-[var(--accent)] text-[#10131d]"
                  : "border-[var(--border)] bg-[var(--surface-soft)] text-[var(--muted)]"
              }`}
            >
              Ho già un account
            </button>
            <button
              type="button"
              aria-pressed={mode === "signup"}
              onClick={() => {
                setMode("signup");
                setInfo(null);
              }}
              className={`min-h-11 rounded-[18px] border px-3 text-sm font-black ${
                mode === "signup"
                  ? "border-transparent bg-[var(--accent)] text-[#10131d]"
                  : "border-[var(--border)] bg-[var(--surface-soft)] text-[var(--muted)]"
              }`}
            >
              Sono nuovo
            </button>
          </div>

          {pendingEmail && mode === "signin" ? (
            <div className="rounded-[18px] border border-[var(--warning-border)] bg-[var(--warning-bg)] p-3 text-sm font-bold text-[var(--warning-text)]">
              <p>
                Manca la conferma di <span className="font-black">{pendingEmail}</span>: apri il link che ti abbiamo inviato, poi torna qui e accedi.
              </p>
              <div className="mt-2 flex flex-wrap gap-2">
                <Button icon="Mail" variant="soft" onClick={handleResend} disabled={busy}>
                  Invia di nuovo l'email
                </Button>
                <Button icon="X" variant="ghost" onClick={handleClearPending} disabled={busy}>
                  Usa un'altra email
                </Button>
              </div>
            </div>
          ) : null}

          {/* Un vero modulo: Invio (o «Vai» sulla tastiera del telefono) invia come il pulsante. */}
          <form
            className="grid grid-cols-1 gap-3"
            noValidate
            onSubmit={(event) => {
              event.preventDefault();
              if (busy) return;
              void (mode === "signin" ? handleSignIn() : handleSignUp());
            }}
          >
            <Field label="Email">
              <input
                className={inputClass}
                type="email"
                inputMode="email"
                autoComplete={mode === "signup" ? "email" : "username"}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="next"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onKeyDown={(event) => {
                  // Invio sull'email con la password ancora vuota: si passa alla password invece di inviare.
                  if (event.key !== "Enter" || password) return;
                  event.preventDefault();
                  passwordRef.current?.focus();
                }}
                placeholder="Es. nome@esempio.it"
              />
            </Field>
            <Field label={mode === "signup" ? "Scegli una password (almeno 8 caratteri)" : "Password"}>
              <PasswordInput
                ref={passwordRef}
                autoComplete={mode === "signup" ? "new-password" : "current-password"}
                enterKeyHint={mode === "signup" ? "done" : "go"}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
              />
            </Field>

            {mode === "signin" ? (
              <Button type="submit" icon="LogIn" variant="primary" disabled={busy}>
                Accedi
              </Button>
            ) : (
              <Button type="submit" icon="UserPlus" variant="primary" disabled={busy}>
                Crea account
              </Button>
            )}
          </form>
        </div>
      )}

      {info ? (
        <p role="status" className={`mt-4 rounded-[18px] border p-3 text-sm font-bold ${tone}`}>
          {info.text}
        </p>
      ) : null}
    </Panel>
  );
}
