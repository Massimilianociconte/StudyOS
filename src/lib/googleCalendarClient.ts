// Client browser per OAuth 2.0 (PKCE) + sincronizzazione incrementale Google Calendar API v3.
// Caricato in differita (lazy): non entra mai nel bundle iniziale.
import type { EventCategory } from "../types";
import { useStudyStore } from "../store/useStudyStore";
import { createId } from "./id";
import { warnDev } from "./log";
import {
  gtaskListPrefix,
  isGoogleImportedEvent,
  isGtaskEvent,
  planGoogleSync,
  planGoogleTasksSync,
  type GoogleCalendarInfo,
  type GoogleEventItem,
  type GoogleTaskItem,
  type GoogleTaskListInfo
} from "./googleCalendar";

export const GCAL_STORAGE_KEY = "studyos-gcal-v1";
export const GCAL_PENDING_OAUTH_KEY = "studyos-gcal-pending";
export const GCAL_CHANGED_EVENT = "studyos:gcal-changed";
const GCAL_PKCE_KEY = "studyos-gcal-pkce";
const GCAL_SCOPE =
  "https://www.googleapis.com/auth/calendar.readonly https://www.googleapis.com/auth/tasks.readonly";
const GCAL_API_BASE = "https://www.googleapis.com/calendar/v3";
const GTASKS_API_BASE = "https://tasks.googleapis.com/tasks/v1";
const TOKEN_REFRESH_MARGIN_MS = 2 * 60_000;
const AUTO_SYNC_MIN_GAP_MS = 15_000;
const AUTO_SYNC_INTERVAL_MS = 3 * 60_000;
const INITIAL_HISTORY_DAYS = 90;

export interface GoogleCalendarState {
  enabled: boolean;
  autoSync: boolean;
  syncTasks: boolean;
  accountId?: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  calendars: GoogleCalendarInfo[];
  selectedCalendarIds: string[];
  taskLists: GoogleTaskListInfo[];
  syncTokens: Record<string, string>;
  defaultCategory: EventCategory;
  lastSyncAt?: string;
  lastError?: string;
  needsReconnect?: boolean;
  tasksScopeMissing?: boolean;
}

export interface GoogleSyncResult {
  added: number;
  updated: number;
  deleted: number;
  syncedAt: string;
}

type Listener = () => void;
const listeners = new Set<Listener>();
let syncing = false;
let syncPromise: Promise<GoogleSyncResult> | null = null;
let lastAutoSyncAttempt = 0;
let sessionGen = 0;
let activeAbort: AbortController | null = null;

const emitChanged = () => {
  if (typeof window === "undefined") return;
  try {
    window.dispatchEvent(new Event(GCAL_CHANGED_EVENT));
  } catch {
    // ignore
  }
};

const notify = () => {
  for (const listener of listeners) listener();
};

export const subscribeGoogleCalendar = (listener: Listener) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const isGoogleCalendarSyncing = () => syncing;

export const googleClientId = (): string =>
  (import.meta.env.VITE_GOOGLE_CLIENT_ID ?? "").trim();

export const googleProxyOrigin = (): string => {
  const configured = (import.meta.env.VITE_AGENT_HUB_ORIGIN ?? "").trim().replace(/\/+$/, "");
  return configured;
};

export const isGoogleCalendarConfigured = (): boolean =>
  Boolean(googleClientId() && googleProxyOrigin());

export const readGoogleCalendarState = (): GoogleCalendarState | null => {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(GCAL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<GoogleCalendarState>;
    if (!parsed || typeof parsed !== "object" || !parsed.enabled) return null;
    return {
      enabled: true,
      autoSync: parsed.autoSync !== false,
      syncTasks: parsed.syncTasks !== false,
      accountId: typeof parsed.accountId === "string" && parsed.accountId ? parsed.accountId : undefined,
      accessToken: typeof parsed.accessToken === "string" ? parsed.accessToken : "",
      refreshToken: typeof parsed.refreshToken === "string" ? parsed.refreshToken : "",
      expiresAt: typeof parsed.expiresAt === "number" ? parsed.expiresAt : 0,
      calendars: Array.isArray(parsed.calendars) ? parsed.calendars : [],
      selectedCalendarIds: Array.isArray(parsed.selectedCalendarIds) ? parsed.selectedCalendarIds : [],
      taskLists: Array.isArray(parsed.taskLists) ? parsed.taskLists : [],
      syncTokens: parsed.syncTokens && typeof parsed.syncTokens === "object" ? parsed.syncTokens : {},
      defaultCategory: parsed.defaultCategory ?? "personal",
      lastSyncAt: typeof parsed.lastSyncAt === "string" ? parsed.lastSyncAt : undefined,
      lastError: typeof parsed.lastError === "string" ? parsed.lastError : undefined,
      needsReconnect: Boolean(parsed.needsReconnect),
      tasksScopeMissing: Boolean(parsed.tasksScopeMissing)
    };
  } catch {
    return null;
  }
};

const writeGoogleCalendarState = (next: GoogleCalendarState | null) => {
  if (typeof window === "undefined") return;
  try {
    if (!next) {
      window.localStorage.removeItem(GCAL_STORAGE_KEY);
    } else {
      window.localStorage.setItem(GCAL_STORAGE_KEY, JSON.stringify(next));
    }
  } catch {
    // ignore quota errors
  }
  notify();
};

export const clearGoogleCalendarLocalStorage = () => {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.removeItem(GCAL_STORAGE_KEY);
    window.localStorage.removeItem(GCAL_PENDING_OAUTH_KEY);
    window.localStorage.removeItem(GCAL_PKCE_KEY);
  } catch {
    // ignore
  }
  notify();
};

const randomBase64Url = (byteLength: number): string => {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const sha256Base64Url = async (input: string): Promise<string> => {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  const bytes = new Uint8Array(digest);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};

const callbackUri = (): string => {
  const base = new URL("./", window.location.href);
  return new URL("gcal-callback.html", base).toString();
};

interface PendingPkce {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  at: number;
}

const savePkce = (pkce: PendingPkce) => {
  window.localStorage.setItem(GCAL_PKCE_KEY, JSON.stringify(pkce));
};

const readPkce = (): PendingPkce | null => {
  try {
    const raw = window.localStorage.getItem(GCAL_PKCE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PendingPkce>;
    if (!parsed.state || !parsed.codeVerifier || !parsed.redirectUri) return null;
    if (typeof parsed.at === "number" && Date.now() - parsed.at > 15 * 60_000) return null;
    return parsed as PendingPkce;
  } catch {
    return null;
  }
};

const clearPkce = () => {
  try {
    window.localStorage.removeItem(GCAL_PKCE_KEY);
  } catch {
    // ignore
  }
};

async function exchangeCode(code: string, pkce: PendingPkce): Promise<GoogleCalendarState> {
  const proxy = googleProxyOrigin();
  if (!proxy) throw new Error("Proxy OAuth StudyOS non configurato.");
  const response = await fetch(`${proxy}/gcal/exchange`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code,
      code_verifier: pkce.codeVerifier,
      redirect_uri: pkce.redirectUri
    })
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof payload.access_token !== "string") {
    throw new Error(
      typeof payload.error_description === "string"
        ? payload.error_description
        : typeof payload.error === "string"
          ? `Collegamento Google non riuscito (${payload.error}).`
          : "Collegamento Google non riuscito."
    );
  }

  const prev = readGoogleCalendarState();
  const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 3600;
  const accessToken = payload.access_token;
  const calendars = await fetchCalendarList(accessToken);
  const accountId = calendars.find((c) => c.primary)?.id ?? calendars[0]?.id;
  const sameAccount = Boolean(prev?.accountId && accountId && prev.accountId === accountId);

  const refreshToken = typeof payload.refresh_token === "string" && payload.refresh_token
    ? payload.refresh_token
    : sameAccount
      ? prev?.refreshToken ?? ""
      : "";

  const defaultSelected = sameAccount && prev?.selectedCalendarIds.length
    ? prev.selectedCalendarIds.filter((id) => calendars.some((c) => c.id === id))
    : calendars.filter((c) => c.primary).map((c) => c.id);
  const selectedCalendarIds = defaultSelected.length
    ? defaultSelected
    : calendars[0] ? [calendars[0].id] : [];

  const nextState: GoogleCalendarState = {
    enabled: true,
    autoSync: prev?.autoSync ?? true,
    syncTasks: prev?.syncTasks ?? true,
    accountId,
    accessToken,
    refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    calendars,
    selectedCalendarIds,
    taskLists: sameAccount ? prev?.taskLists ?? [] : [],
    syncTokens: sameAccount ? prev?.syncTokens ?? {} : {},
    defaultCategory: prev?.defaultCategory ?? "personal",
    lastSyncAt: sameAccount ? prev?.lastSyncAt : undefined,
    lastError: undefined,
    needsReconnect: false,
    tasksScopeMissing: false
  };
  writeGoogleCalendarState(nextState);
  emitChanged();
  return nextState;
}

/**
 * Avvia il collegamento OAuth 2.0 (PKCE) con Google Calendar.
 * Usa un popup su desktop; se bloccato o su mobile PWA ricade su redirect completo.
 */
export async function connectGoogleCalendar(): Promise<GoogleSyncResult | null> {
  const clientId = googleClientId();
  const proxy = googleProxyOrigin();
  if (!clientId || !proxy) {
    throw new Error("Sincronizzazione Google Calendar non configurata in questa build.");
  }

  const state = randomBase64Url(24);
  const codeVerifier = randomBase64Url(48);
  const codeChallenge = await sha256Base64Url(codeVerifier);
  const redirectUri = callbackUri();
  const pkce: PendingPkce = { state, codeVerifier, redirectUri, at: Date.now() };
  savePkce(pkce);

  const authUrl = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  authUrl.searchParams.set("client_id", clientId);
  authUrl.searchParams.set("redirect_uri", redirectUri);
  authUrl.searchParams.set("response_type", "code");
  authUrl.searchParams.set("scope", GCAL_SCOPE);
  authUrl.searchParams.set("access_type", "offline");
  authUrl.searchParams.set("prompt", "consent select_account");
  authUrl.searchParams.set("include_granted_scopes", "true");
  authUrl.searchParams.set("code_challenge", codeChallenge);
  authUrl.searchParams.set("code_challenge_method", "S256");
  authUrl.searchParams.set("state", state);

  const width = 520;
  const height = 660;
  const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
  const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
  const popup = window.open(
    authUrl.toString(),
    "gcal-oauth-popup",
    `width=${width},height=${height},left=${left},top=${top},popup=yes`
  );

  if (!popup) {
    // Popup bloccato (es. Safari mobile / PWA): redirect nella stessa scheda.
    window.location.assign(authUrl.toString());
    return null;
  }

  const code = await new Promise<string>((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      window.removeEventListener("message", onMessage);
      window.clearInterval(pollClosed);
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; code?: string; state?: string; error?: string } | null;
      if (!data || data.type !== "gcal-oauth-callback") return;
      settled = true;
      cleanup();
      if (data.error) {
        reject(new Error(data.error === "access_denied" ? "Autorizzazione Google annullata." : `Errore Google: ${data.error}`));
        return;
      }
      if (!data.code || data.state !== state) {
        reject(new Error("Risposta OAuth non valida. Riprova."));
        return;
      }
      resolve(data.code);
    };
    const pollClosed = window.setInterval(() => {
      if (!settled && popup.closed) {
        settled = true;
        cleanup();
        reject(new Error("Finestra di accesso Google chiusa prima del completamento."));
      }
    }, 400);
    window.addEventListener("message", onMessage);
  });

  clearPkce();
  await exchangeCode(code, pkce);
  return syncGoogleCalendarNow();
}

/** Completa un eventuale redirect OAuth mobile salvato da gcal-callback.js. */
export async function completePendingGoogleOAuth(): Promise<GoogleSyncResult | null> {
  if (typeof window === "undefined") return null;
  const raw = window.localStorage.getItem(GCAL_PENDING_OAUTH_KEY);
  if (!raw) return null;
  window.localStorage.removeItem(GCAL_PENDING_OAUTH_KEY);
  const pkce = readPkce();
  clearPkce();

  const fail = (message: string): never => {
    const existing = readGoogleCalendarState();
    if (existing) {
      writeGoogleCalendarState({ ...existing, lastError: message });
    }
    throw new Error(message);
  };

  if (!pkce) fail("Richiesta OAuth Google scaduta o non valida. Riprova.");

  let payload: { code?: string; state?: string; error?: string } | null = null;
  try {
    payload = JSON.parse(raw);
  } catch {
    fail("Risposta OAuth Google non leggibile. Riprova.");
  }
  if (payload?.error) {
    fail(payload.error === "access_denied" ? "Autorizzazione Google annullata." : `Errore Google: ${payload.error}`);
  }
  if (!payload || !payload.code || payload.state !== pkce!.state) {
    fail("Risposta OAuth Google non valida. Riprova.");
  }
  await exchangeCode(payload!.code!, pkce!);
  return syncGoogleCalendarNow();
}

async function ensureFreshAccessToken(current: GoogleCalendarState, signal?: AbortSignal): Promise<GoogleCalendarState> {
  if (current.accessToken && Date.now() < current.expiresAt - TOKEN_REFRESH_MARGIN_MS) {
    return current;
  }
  if (!current.refreshToken) {
    const expired: GoogleCalendarState = {
      ...current,
      needsReconnect: true,
      lastError: "Sessione Google scaduta: ricollega l'account."
    };
    writeGoogleCalendarState(expired);
    throw new Error(expired.lastError);
  }

  const proxy = googleProxyOrigin();
  if (!proxy) throw new Error("Proxy OAuth StudyOS non configurato.");
  const response = await fetch(`${proxy}/gcal/refresh`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ refresh_token: current.refreshToken }),
    signal
  });
  const payload = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok || typeof payload.access_token !== "string") {
    const invalidGrant = response.status === 401 || payload.error === "invalid_grant";
    const next: GoogleCalendarState = {
      ...current,
      needsReconnect: invalidGrant ? true : current.needsReconnect,
      lastError: invalidGrant
        ? "Collegamento Google revocato o scaduto: premi Ricollega."
        : "Impossibile rinnovare l'accesso Google. Riprova tra poco."
    };
    writeGoogleCalendarState(next);
    throw new Error(next.lastError);
  }

  const expiresIn = typeof payload.expires_in === "number" ? payload.expires_in : 3600;
  const refreshed: GoogleCalendarState = {
    ...current,
    accessToken: payload.access_token,
    refreshToken: typeof payload.refresh_token === "string" && payload.refresh_token
      ? payload.refresh_token
      : current.refreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    needsReconnect: false,
    lastError: undefined
  };
  writeGoogleCalendarState(refreshed);
  return refreshed;
}

async function fetchCalendarList(accessToken: string, signal?: AbortSignal): Promise<GoogleCalendarInfo[]> {
  const response = await fetch(`${GCAL_API_BASE}/users/me/calendarList?minAccessRole=reader&maxResults=100`, {
    headers: { authorization: `Bearer ${accessToken}` },
    signal
  });
  if (!response.ok) {
    throw new Error(`Impossibile leggere i calendari Google (${response.status}).`);
  }
  const data = (await response.json()) as { items?: Record<string, unknown>[] };
  const items = Array.isArray(data.items) ? data.items : [];
  return items
    .filter((entry) => typeof entry.id === "string")
    .map((entry) => ({
      id: String(entry.id),
      summary: typeof entry.summaryOverride === "string" && entry.summaryOverride.trim()
        ? entry.summaryOverride.trim()
        : typeof entry.summary === "string" && entry.summary.trim()
          ? entry.summary.trim()
          : String(entry.id),
      primary: Boolean(entry.primary),
      backgroundColor: typeof entry.backgroundColor === "string" ? entry.backgroundColor : undefined,
      timeZone: typeof entry.timeZone === "string" ? entry.timeZone : undefined,
      accessRole: typeof entry.accessRole === "string" ? entry.accessRole : undefined
    }));
}

async function fetchCalendarEvents(
  accessToken: string,
  calendarId: string,
  syncToken?: string,
  options: { signal?: AbortSignal; is410Fallback?: boolean } = {}
): Promise<{ items: GoogleEventItem[]; nextSyncToken?: string; fullSync: boolean; truncated: boolean; pruneAfter?: string }> {
  const allItems: GoogleEventItem[] = [];
  let pageToken: string | undefined;
  let nextSyncToken: string | undefined;
  const fullSync = !syncToken;

  const useTimeMin = fullSync && !options.is410Fallback;
  const timeMin = useTimeMin ? new Date(Date.now() - INITIAL_HISTORY_DAYS * 86_400_000).toISOString() : undefined;

  for (let page = 0; page < 20; page += 1) {
    const url = new URL(`${GCAL_API_BASE}/calendars/${encodeURIComponent(calendarId)}/events`);
    url.searchParams.set("maxResults", "250");
    url.searchParams.set("singleEvents", "false");
    if (syncToken) {
      url.searchParams.set("syncToken", syncToken);
      url.searchParams.set("showDeleted", "true");
    } else {
      if (timeMin) url.searchParams.set("timeMin", timeMin);
      url.searchParams.set("showDeleted", "false");
    }
    if (pageToken) url.searchParams.set("pageToken", pageToken);

    const response = await fetch(url.toString(), {
      headers: { authorization: `Bearer ${accessToken}` },
      signal: options.signal
    });

    if (response.status === 410 && syncToken) {
      // Token incrementale scaduto: riparte con una sincronizzazione completa senza timeMin (preserva lo storico importato).
      return fetchCalendarEvents(accessToken, calendarId, undefined, { signal: options.signal, is410Fallback: true });
    }
    if (!response.ok) {
      throw new Error(`Errore lettura eventi Google (${response.status}).`);
    }

    const data = (await response.json()) as {
      items?: GoogleEventItem[];
      nextPageToken?: string;
      nextSyncToken?: string;
    };
    if (Array.isArray(data.items)) {
      allItems.push(...data.items);
    }
    pageToken = data.nextPageToken;
    if (data.nextSyncToken) nextSyncToken = data.nextSyncToken;
    if (!pageToken) break;
  }

  return { items: allItems, nextSyncToken, fullSync, truncated: Boolean(pageToken), pruneAfter: timeMin };
}

async function fetchTaskLists(
  accessToken: string,
  signal?: AbortSignal
): Promise<{ lists: GoogleTaskListInfo[]; scopeMissing: boolean }> {
  const lists: GoogleTaskListInfo[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 10; page += 1) {
    const url = new URL(`${GTASKS_API_BASE}/users/@me/lists`);
    url.searchParams.set("maxResults", "100");
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url.toString(), {
      headers: { authorization: `Bearer ${accessToken}` },
      signal
    });
    if (response.status === 403) {
      return { lists: [], scopeMissing: true };
    }
    if (!response.ok) {
      throw new Error(`Impossibile leggere le liste Google Tasks (${response.status}).`);
    }
    const data = (await response.json()) as {
      items?: { id?: string; title?: string }[];
      nextPageToken?: string;
    };
    for (const item of Array.isArray(data.items) ? data.items : []) {
      if (typeof item.id === "string" && item.id) {
        lists.push({ id: item.id, title: typeof item.title === "string" && item.title.trim() ? item.title.trim() : "Google Tasks" });
      }
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return { lists, scopeMissing: false };
}

async function fetchTasksInList(
  accessToken: string,
  listId: string,
  signal?: AbortSignal
): Promise<{ items: GoogleTaskItem[]; truncated: boolean }> {
  const allItems: GoogleTaskItem[] = [];
  let pageToken: string | undefined;
  const completedMin = new Date(Date.now() - INITIAL_HISTORY_DAYS * 86_400_000).toISOString();
  for (let page = 0; page < 10; page += 1) {
    const url = new URL(`${GTASKS_API_BASE}/lists/${encodeURIComponent(listId)}/tasks`);
    url.searchParams.set("maxResults", "100");
    url.searchParams.set("showCompleted", "true");
    url.searchParams.set("showHidden", "true");
    url.searchParams.set("showDeleted", "false");
    url.searchParams.set("completedMin", completedMin);
    if (pageToken) url.searchParams.set("pageToken", pageToken);
    const response = await fetch(url.toString(), {
      headers: { authorization: `Bearer ${accessToken}` },
      signal
    });
    if (!response.ok) {
      throw new Error(`Errore lettura Google Tasks (${response.status}).`);
    }
    const data = (await response.json()) as {
      items?: GoogleTaskItem[];
      nextPageToken?: string;
    };
    if (Array.isArray(data.items)) {
      allItems.push(...data.items);
    }
    pageToken = data.nextPageToken;
    if (!pageToken) break;
  }
  return { items: allItems, truncated: Boolean(pageToken) };
}

/** Esegue subito la sincronizzazione incrementale (o completa) dei calendari Google selezionati. */
export async function syncGoogleCalendarNow(): Promise<GoogleSyncResult> {
  if (syncPromise) return syncPromise;

  const run = async (): Promise<GoogleSyncResult> => {
    const initial = readGoogleCalendarState();
    if (!initial || !initial.enabled) {
      throw new Error("Google Calendar non è collegato.");
    }
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      throw new Error("Sei offline: la sincronizzazione riprenderà appena torna la rete.");
    }

    const myGen = sessionGen;
    const controller = new AbortController();
    activeAbort = controller;
    const isStale = () => myGen !== sessionGen || controller.signal.aborted;

    syncing = true;
    notify();

    try {
      let state = await ensureFreshAccessToken(initial, controller.signal);
      if (isStale()) return { added: 0, updated: 0, deleted: 0, syncedAt: new Date().toISOString() };

      // Aggiorna l'elenco calendari (nomi, colori, nuovi calendari).
      try {
        const calendars = await fetchCalendarList(state.accessToken, controller.signal);
        if (calendars.length) {
          state = { ...state, calendars };
        }
      } catch (error) {
        // Non bloccare la sync degli eventi se calendarList fallisce temporaneamente.
        warnDev("gcal.calendarList", error);
      }
      if (isStale()) return { added: 0, updated: 0, deleted: 0, syncedAt: new Date().toISOString() };

      const updatedSyncTokens: Record<string, string> = {};
      let totalAdded = 0;
      let totalUpdated = 0;
      let totalDeleted = 0;
      const now = new Date().toISOString();

      for (const calendarId of state.selectedCalendarIds) {
        if (isStale()) break;
        const info = state.calendars.find((c) => c.id === calendarId);
        const fetched = await fetchCalendarEvents(state.accessToken, calendarId, state.syncTokens[calendarId], { signal: controller.signal });
        if (isStale()) break;
        const currentEvents = useStudyStore.getState().events;
        const plan = planGoogleSync({
          existingEvents: currentEvents,
          calendarId,
          calendarColor: info?.backgroundColor,
          calendarTimeZone: info?.timeZone,
          defaultCategory: state.defaultCategory,
          items: fetched.items,
          fullSync: fetched.fullSync && !fetched.truncated,
          pruneAfter: fetched.pruneAfter,
          now,
          newId: () => createId("event")
        });

        if (plan.puts.length || plan.deletes.length) {
          if (isStale()) break;
          await useStudyStore.getState().applyGoogleCalendarSync(plan);
        }
        totalAdded += plan.added;
        totalUpdated += plan.updated;
        totalDeleted += plan.deleted;

        if (fetched.nextSyncToken && !fetched.truncated) {
          updatedSyncTokens[calendarId] = fetched.nextSyncToken;
        }
      }

      let nextTaskLists = state.taskLists;
      let tasksScopeMissing = false;

      if (state.syncTasks && !isStale()) {
        const fetchedLists = await fetchTaskLists(state.accessToken, controller.signal);
        if (isStale()) return { added: totalAdded, updated: totalUpdated, deleted: totalDeleted, syncedAt: new Date().toISOString() };
        if (fetchedLists.scopeMissing) {
          tasksScopeMissing = true;
        } else {
          nextTaskLists = fetchedLists.lists;
          const activePrefixes = new Set(nextTaskLists.map((list) => gtaskListPrefix(list.id)));
          const primaryZone = state.calendars.find((c) => c.primary)?.timeZone;

          for (const list of nextTaskLists) {
            if (isStale()) break;
            const fetchedTasks = await fetchTasksInList(state.accessToken, list.id, controller.signal);
            if (isStale()) break;
            const currentEvents = useStudyStore.getState().events;
            const plan = planGoogleTasksSync({
              existingEvents: currentEvents,
              listId: list.id,
              listTitle: list.title,
              defaultCategory: state.defaultCategory,
              timeZone: primaryZone,
              items: fetchedTasks.items,
              truncated: fetchedTasks.truncated,
              now,
              newId: () => createId("event")
            });
            if (plan.puts.length || plan.deletes.length) {
              if (isStale()) break;
              await useStudyStore.getState().applyGoogleCalendarSync(plan);
            }
            totalAdded += plan.added;
            totalUpdated += plan.updated;
            totalDeleted += plan.deleted;
          }

          if (!isStale()) {
            // Rimuove eventuali eventi di liste Google Tasks eliminate su Google.
            const orphaned = useStudyStore
              .getState()
              .events.filter((event) => {
                if (!isGtaskEvent(event) || !event.sourceUid) return false;
                for (const prefix of activePrefixes) {
                  if (event.sourceUid.startsWith(prefix)) return false;
                }
                return true;
              })
              .map((event) => event.id);
            if (orphaned.length) {
              await useStudyStore.getState().applyGoogleCalendarSync({ puts: [], deletes: orphaned });
              totalDeleted += orphaned.length;
            }
          }
        }
      }

      const syncedAt = new Date().toISOString();
      if (!isStale()) {
        const latest = readGoogleCalendarState();
        if (latest && latest.enabled) {
          const mergedTokens = { ...latest.syncTokens };
          for (const [calId, token] of Object.entries(updatedSyncTokens)) {
            if (latest.selectedCalendarIds.includes(calId)) mergedTokens[calId] = token;
          }
          const keepNewToken = state.expiresAt >= latest.expiresAt;
          writeGoogleCalendarState({
            ...latest,
            accountId: latest.accountId ?? state.calendars.find((c) => c.primary)?.id ?? state.calendars[0]?.id,
            accessToken: keepNewToken ? state.accessToken : latest.accessToken,
            refreshToken: keepNewToken ? state.refreshToken : latest.refreshToken,
            expiresAt: keepNewToken ? state.expiresAt : latest.expiresAt,
            calendars: state.calendars,
            taskLists: latest.syncTasks ? nextTaskLists : latest.taskLists,
            syncTokens: mergedTokens,
            lastSyncAt: syncedAt,
            lastError: undefined,
            needsReconnect: false,
            tasksScopeMissing
          });
        }
      }

      return { added: totalAdded, updated: totalUpdated, deleted: totalDeleted, syncedAt };
    } catch (error) {
      if (isStale()) {
        return { added: 0, updated: 0, deleted: 0, syncedAt: new Date().toISOString() };
      }
      const latest = readGoogleCalendarState();
      if (latest) {
        writeGoogleCalendarState({
          ...latest,
          lastError: error instanceof Error ? error.message : "Errore durante la sincronizzazione."
        });
      }
      throw error;
    } finally {
      if (activeAbort === controller) activeAbort = null;
      syncing = false;
      syncPromise = null;
      notify();
    }
  };

  syncPromise = run();
  return syncPromise;
}

export async function updateGoogleCalendarPreferences(patch: {
  autoSync?: boolean;
  syncTasks?: boolean;
  selectedCalendarIds?: string[];
  defaultCategory?: EventCategory;
}): Promise<void> {
  const current = readGoogleCalendarState();
  if (!current) return;

  const nextSelected = patch.selectedCalendarIds ?? current.selectedCalendarIds;
  const removedCalendars = current.selectedCalendarIds.filter((id) => !nextSelected.includes(id));
  const turningTasksOff = patch.syncTasks === false && current.syncTasks !== false;
  const turningTasksOn = patch.syncTasks === true && !current.syncTasks;

  // Se l'utente deseleziona un calendario Google o spegne Google Tasks, rimuoviamo i relativi eventi.
  const toDelete: string[] = [];
  if (removedCalendars.length) {
    for (const event of useStudyStore.getState().events) {
      if (event.sourceUid && removedCalendars.some((calId) => event.sourceUid!.startsWith(`gcal:${encodeURIComponent(calId)}:`))) {
        toDelete.push(event.id);
      }
    }
  }
  if (turningTasksOff) {
    for (const event of useStudyStore.getState().events) {
      if (isGtaskEvent(event)) toDelete.push(event.id);
    }
  }

  if (toDelete.length) {
    await useStudyStore.getState().applyGoogleCalendarSync({ puts: [], deletes: [...new Set(toDelete)] });
  }

  const latest = readGoogleCalendarState();
  if (!latest) return;
  const mergedTokens = { ...latest.syncTokens };
  for (const calId of removedCalendars) delete mergedTokens[calId];

  writeGoogleCalendarState({
    ...latest,
    ...patch,
    selectedCalendarIds: nextSelected,
    syncTokens: mergedTokens,
    tasksScopeMissing: turningTasksOff ? false : latest.tasksScopeMissing
  });
  emitChanged();

  // Se sono stati aggiunti nuovi calendari o riattivati i Google Tasks, sincronizziamo subito.
  const addedCalendars = nextSelected.filter((id) => !current.selectedCalendarIds.includes(id));
  if (addedCalendars.length || turningTasksOn) {
    await syncGoogleCalendarNow();
  }
}

export async function disconnectGoogleCalendar(options: { removeImported?: boolean } = {}): Promise<void> {
  sessionGen += 1;
  activeAbort?.abort();
  activeAbort = null;

  const current = readGoogleCalendarState();
  const proxy = googleProxyOrigin();
  const token = current?.refreshToken || current?.accessToken;

  if (token && proxy) {
    await fetch(`${proxy}/gcal/revoke`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token })
    }).catch(() => undefined);
  }

  if (options.removeImported) {
    const ids = useStudyStore
      .getState()
      .events.filter((event) => isGoogleImportedEvent(event))
      .map((event) => event.id);
    if (ids.length) {
      await useStudyStore.getState().applyGoogleCalendarSync({ puts: [], deletes: ids });
    }
  }

  clearGoogleCalendarLocalStorage();
  emitChanged();
}

/**
 * Avvia il ciclo di sincronizzazione automatica (all'apertura, al ritorno sulla scheda e ogni 3 min).
 * Restituisce una funzione di pulizia.
 */
export function startGoogleCalendarAutoSync(): () => void {
  const maybeSync = () => {
    const state = readGoogleCalendarState();
    if (!state || !state.enabled || !state.autoSync || state.needsReconnect) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (typeof navigator !== "undefined" && navigator.onLine === false) return;
    if (Date.now() - lastAutoSyncAttempt < AUTO_SYNC_MIN_GAP_MS) return;
    lastAutoSyncAttempt = Date.now();
    void syncGoogleCalendarNow().catch(() => undefined);
  };

  void completePendingGoogleOAuth()
    .then((done) => {
      if (!done) maybeSync();
    })
    .catch(() => undefined);

  const onVisible = () => {
    if (document.visibilityState === "visible") maybeSync();
  };
  const onOnline = () => maybeSync();

  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("online", onOnline);
  const timer = window.setInterval(maybeSync, AUTO_SYNC_INTERVAL_MS);

  return () => {
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("online", onOnline);
    window.clearInterval(timer);
  };
}
