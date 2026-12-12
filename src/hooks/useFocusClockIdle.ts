import { useEffect, useEffectEvent } from "react";
import { watchFocusClockIdle } from "../lib/focusClockIdle";

interface FocusClockIdleOptions {
  enabled: boolean;
  onIdle: () => void;
  delayMs?: number;
}

export function useFocusClockIdle({ enabled, onIdle, delayMs }: FocusClockIdleOptions) {
  // Un nuovo render della shell non deve azzerare l'inattività.
  const open = useEffectEvent(() => {
    if (enabled) onIdle();
  });
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    return watchFocusClockIdle(open, delayMs);
  }, [enabled, delayMs]);
}
