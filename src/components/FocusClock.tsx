import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { FOCUS_CLOCK_TEXT } from "../lib/labels";
import { formatTimerClock } from "../lib/studyTimer";
import { Icon } from "./Icon";
import { useBackCloses, useDialogLayer } from "./ui";
import "./focusClock.css";

/** Un solo istante per orologio e cronometro. Si riallinea al secondo reale anche al risveglio. */
export function useFocusClockTime(open: boolean) {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    if (!open) return;
    let handle: number | undefined;
    const tick = () => {
      window.clearTimeout(handle);
      if (document.hidden) return;
      const current = new Date();
      setNow(current);
      handle = window.setTimeout(tick, 1000 - current.getMilliseconds());
    };
    tick();
    document.addEventListener("visibilitychange", tick);
    window.addEventListener("pageshow", tick);
    return () => {
      window.clearTimeout(handle);
      document.removeEventListener("visibilitychange", tick);
      window.removeEventListener("pageshow", tick);
    };
  }, [open]);
  return now;
}

const pair = (value: number) => String(value).padStart(2, "0");

// Il viewBox mantiene insieme cifra, taglio e secondi anche su schermi molto piccoli.
function ClockTile({ value, seconds }: { value: string; seconds?: string }) {
  return (
    <span className="focus-clock__tile" aria-hidden="true">
      <svg viewBox="0 0 100 100" fill="currentColor" focusable="false">
        <text transform="translate(50 82) scale(.71 1)" textAnchor="middle" fontSize="92" fontWeight="700">
          {value}
        </text>
        <rect x="0" y="49.4" width="100" height="1.2" fill="black" />
        {seconds !== undefined && (
          <text transform="translate(94 94) scale(.76 1)" textAnchor="end" fontSize="9.5" fontWeight="700">
            {seconds}
          </text>
        )}
      </svg>
    </span>
  );
}

interface FocusClockProps {
  open: boolean;
  onClose: () => void;
  now: Date;
  session?: { subject: string; elapsedSeconds: number; paused?: boolean } | null;
  autoEnabled: boolean;
  onAutoChange: (enabled: boolean) => void;
}

export function FocusClock({ open, onClose, now, session, autoEnabled, onAutoChange }: FocusClockProps) {
  const panelRef = useRef<HTMLDivElement>(null);
  useDialogLayer(open, { panelRef, onEscape: onClose });
  useBackCloses(open, () => {
    onClose();
    return true;
  });
  if (!open) return null;

  const hours = pair(now.getHours());
  const minutes = pair(now.getMinutes());
  const seconds = pair(now.getSeconds());
  const time = [hours, minutes, seconds].join(":");

  return createPortal(
    <div
      id="focus-clock"
      ref={panelRef}
      role="dialog"
      aria-modal="true"
      aria-label={FOCUS_CLOCK_TEXT.title}
      tabIndex={-1}
      className="focus-clock"
    >
      <div className="focus-clock__bar">
        <button type="button" data-autofocus className="focus-clock__close" aria-label={FOCUS_CLOCK_TEXT.close} title={FOCUS_CLOCK_TEXT.close} onClick={onClose}>
          <Icon name="X" className="h-6 w-6" />
        </button>
        {session && (
          <div className="focus-clock__session" role="timer" aria-live="off">
            <span className="truncate" title={session.subject}>{session.subject}</span>
            <strong>
              {session.paused && <span>{FOCUS_CLOCK_TEXT.paused} · </span>}
              {formatTimerClock(session.elapsedSeconds)}
            </strong>
          </div>
        )}
      </div>
      <time className="focus-clock__face" dateTime={time} aria-live="off">
        <span className="sr-only">{time}</span>
        <ClockTile key={"h" + hours} value={hours} />
        <ClockTile key={"m" + minutes} value={minutes} seconds={seconds} />
      </time>
      <label className="focus-clock__auto">
        <input type="checkbox" checked={autoEnabled} onChange={(event) => onAutoChange(event.currentTarget.checked)} />
        {FOCUS_CLOCK_TEXT.auto}
      </label>
    </div>,
    document.body
  );
}
