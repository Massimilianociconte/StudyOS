import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Button, useBackCloses, useDialogLayer } from "./ui";

export interface ConfirmDialogOptions {
  title: string;
  message: string;
  confirmLabel?: string;
  cancelLabel?: string;
  tone?: "danger" | "primary";
  icon?: string;
}

interface PendingConfirm extends ConfirmDialogOptions {
  resolve: (accepted: boolean) => void;
}

let active: PendingConfirm | null = null;
const listeners = new Set<() => void>();

const notify = () => {
  for (const listener of listeners) listener();
};

const settle = (accepted: boolean) => {
  const current = active;
  if (!current) return;
  active = null;
  notify();
  current.resolve(accepted);
};

/**
 * Richiede conferma con una finestra modale accessibile (mobile-first, Esc e tasto Indietro supportati)
 * invece di `window.confirm`. Se ne arriva una nuova mentre un'altra è aperta, la precedente si chiude
 * come annullata così nessuna Promise resta appesa.
 */
export const confirmDialog = (options: ConfirmDialogOptions): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    if (active) {
      const previous = active;
      active = null;
      previous.resolve(false);
    }
    active = { ...options, resolve };
    notify();
  });

/** Unico host da montare in `AppShell`: mostra la finestra di conferma sopra drawer e viste. */
export function ConfirmDialogHost() {
  const [current, setCurrent] = useState<PendingConfirm | null>(active);
  const titleId = useId();
  const messageId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const sync = () => setCurrent(active);
    listeners.add(sync);
    sync();
    return () => {
      listeners.delete(sync);
    };
  }, []);

  const open = current !== null;
  useDialogLayer(open, {
    panelRef,
    areaRef: backdropRef,
    onEscape: () => settle(false)
  });
  useBackCloses(open, () => {
    settle(false);
    return true;
  });

  if (!current || typeof document === "undefined") return null;

  const tone = current.tone ?? "danger";
  const paragraphs = current.message.split(/\n{2,}/).filter(Boolean);

  return createPortal(
    <div
      ref={backdropRef}
      role="alertdialog"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={messageId}
      data-modal="true"
      className="fixed inset-0 z-[90] flex items-end justify-center bg-[#060911]/70 p-4 backdrop-blur-sm sm:items-center"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) settle(false);
      }}
    >
      <div
        ref={panelRef}
        className="w-full max-w-[440px] rounded-[24px] border border-[var(--border)] bg-[var(--surface)] p-5 shadow-[0_24px_80px_rgba(0,0,0,0.45)]"
      >
        <h2 id={titleId} className="text-lg font-black text-[var(--text)]">
          {current.title}
        </h2>
        <div id={messageId} className="mt-2 grid grid-cols-1 gap-2">
          {paragraphs.map((text, index) => (
            <p key={index} className="safe-text text-sm font-bold text-[var(--muted)]">
              {text}
            </p>
          ))}
        </div>
        <div className="mt-5 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
          <Button variant="soft" onClick={() => settle(false)} autoFocus className="w-full sm:w-auto">
            {current.cancelLabel ?? "Annulla"}
          </Button>
          <Button
            variant={tone === "danger" ? "danger" : "primary"}
            icon={current.icon ?? (tone === "danger" ? "Trash2" : "Check")}
            onClick={() => settle(true)}
            className="w-full sm:w-auto"
          >
            {current.confirmLabel ?? "Conferma"}
          </Button>
        </div>
      </div>
    </div>,
    document.body
  );
}
