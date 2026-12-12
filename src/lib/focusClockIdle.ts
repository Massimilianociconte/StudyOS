const IDLE_MS = 5 * 60_000;
const ACTIVITY = ["pointerdown", "pointermove", "pointerup", "touchstart", "keydown", "input", "wheel", "scroll", "focusin", "focusout"];
const EDITING = 'input, textarea, select, [role="textbox"], [contenteditable]:not([contenteditable="false"])';
const MODAL = 'dialog[open], [aria-modal="true"], [role="alertdialog"]';

/**
 * Un solo timeout in primo piano. Ogni gesto aggiorna la scadenza, non il timer:
 * anche scorrendo o muovendo il mouse non si creano callback per ogni evento.
 * Si riattiva dopo una chiusura montando un nuovo osservatore.
 */
export function watchFocusClockIdle(onIdle: () => void, delayMs = IDLE_MS, win: Window = window) {
  const doc = win.document;
  let timeout: number | undefined;
  let deadline = 0;
  let done = false;
  const foreground = () => doc.visibilityState === "visible" && doc.hasFocus();

  const suspend = () => {
    if (timeout !== undefined) win.clearTimeout(timeout);
    timeout = undefined;
  };
  const check = () => {
    timeout = undefined;
    if (done || !foreground()) return;
    const remaining = deadline - win.performance.now();
    if (remaining > 0) {
      timeout = win.setTimeout(check, Math.ceil(remaining));
      return;
    }
    // Ripartiamo al prossimo gesto o cambio di focus, senza interrogare il DOM a intervalli.
    if (doc.activeElement?.closest(EDITING) || doc.querySelector(MODAL)) return;
    done = true;
    onIdle();
  };
  const activity = () => {
    if (done) return;
    deadline = win.performance.now() + delayMs;
    if (timeout === undefined && foreground()) timeout = win.setTimeout(check, delayMs);
  };
  const resume = () => {
    suspend();
    activity();
  };

  const options = { passive: true, capture: true };
  for (const event of ACTIVITY) doc.addEventListener(event, activity, options);
  doc.addEventListener("visibilitychange", resume);
  win.addEventListener("blur", suspend);
  win.addEventListener("pagehide", suspend);
  win.addEventListener("focus", resume);
  win.addEventListener("pageshow", resume);
  activity();

  return () => {
    done = true;
    suspend();
    for (const event of ACTIVITY) doc.removeEventListener(event, activity, options);
    doc.removeEventListener("visibilitychange", resume);
    win.removeEventListener("blur", suspend);
    win.removeEventListener("pagehide", suspend);
    win.removeEventListener("focus", resume);
    win.removeEventListener("pageshow", resume);
  };
}
