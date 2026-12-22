/**
 * Logger di sola diagnostica locale (attivo solo in dev): evita che errori imprevisti di rete,
 * storage o chunk loading restino completamente invisibili durante il debug, senza mai stampare
 * segreti o payload utente in produzione.
 */
const isDev = () => {
  try {
    return Boolean((import.meta as { env?: { DEV?: boolean } }).env?.DEV);
  } catch {
    return false;
  }
};

const safeErrorText = (error: unknown): string => {
  const raw = error instanceof Error ? `${error.name}: ${error.message}` : String(error ?? "errore sconosciuto");
  return raw
    .replace(/Bearer\s+\S+/gi, "Bearer [redacted]")
    .replace(/sb_(?:publishable|secret)_[A-Za-z0-9_-]+/g, "[supabase-key]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[email]")
    .slice(0, 240);
};

export const warnDev = (scope: string, error: unknown): void => {
  if (!isDev()) return;
  console.warn(`[StudyOS:${scope}]`, safeErrorText(error));
};
