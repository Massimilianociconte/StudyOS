// Motore puro di mapping e sincronizzazione incrementale Google Calendar API v3 -> StudyOS.
// Nessuna dipendenza da React, DOM o store: completamente testabile in Node.
import type {
  CalendarEvent,
  EventCategory,
  EventReminder,
  RepeatRule,
  Weekday
} from "../types";
import {
  MAX_COUNT,
  MAX_INTERVAL,
  allDayTimes,
  applyRepeatFields,
  isOccurrenceRow,
  occurrenceId,
  sanitizeReminders,
  validateRepeat
} from "./repeat";
import {
  civilAddDays,
  civilDateOf,
  deviceTimeZone,
  isCivilDate,
  isValidTimeZone
} from "./tz";
import { safeCssColor } from "./sharing";
import { normalizeExternalUrl } from "./safeUrl";

export const GCAL_UID_PREFIX = "gcal:";
export const GCAL_DEFAULT_COLOR = "#4285F4";
export const GCAL_TAG = "Google Calendar";
export const GTASK_UID_PREFIX = "gtask:";
export const GTASK_DEFAULT_COLOR = "#1A73E8";
export const GTASK_TAG = "Google Tasks";

/** Palette standard Google Calendar event colorId (1..11). */
const GCAL_EVENT_COLORS: Record<string, string> = {
  "1": "#7986CB",
  "2": "#33B679",
  "3": "#8E24AA",
  "4": "#E67C73",
  "5": "#F6BF26",
  "6": "#F4511E",
  "7": "#039BE5",
  "8": "#616161",
  "9": "#3F51B5",
  "10": "#0B8043",
  "11": "#D50000"
};

const WEEKDAY_SET = new Set<string>(["MO", "TU", "WE", "TH", "FR", "SA", "SU"]);
const isWeekday = (value: string): value is Weekday => WEEKDAY_SET.has(value);

export interface GoogleCalendarInfo {
  id: string;
  summary: string;
  primary?: boolean;
  backgroundColor?: string;
  timeZone?: string;
  accessRole?: string;
}

export interface GoogleEventDateTime {
  date?: string;
  dateTime?: string;
  timeZone?: string;
}

export interface GoogleEventItem {
  id: string;
  status?: "confirmed" | "tentative" | "cancelled" | string;
  summary?: string;
  description?: string;
  location?: string;
  htmlLink?: string;
  hangoutLink?: string;
  colorId?: string;
  start?: GoogleEventDateTime;
  end?: GoogleEventDateTime;
  recurrence?: string[];
  recurringEventId?: string;
  originalStartTime?: GoogleEventDateTime;
  reminders?: {
    useDefault?: boolean;
    overrides?: { method?: string; minutes?: number }[];
  };
  updated?: string;
}

export interface GoogleSyncPlan {
  puts: CalendarEvent[];
  deletes: string[];
  added: number;
  updated: number;
  deleted: number;
}

export interface PlanGoogleSyncInput {
  existingEvents: readonly CalendarEvent[];
  calendarId: string;
  calendarColor?: string;
  calendarTimeZone?: string;
  defaultCategory?: EventCategory;
  items: readonly GoogleEventItem[];
  fullSync: boolean;
  /** Su fullSync con `timeMin`, elimina solo gli eventi mancanti con `start >= pruneAfter` (conserva lo storico precedente). */
  pruneAfter?: string;
  now: string;
  newId: () => string;
}

export const gcalCalendarPrefix = (calendarId: string) =>
  `${GCAL_UID_PREFIX}${encodeURIComponent(calendarId)}:`;

export const gcalSourceUid = (calendarId: string, eventId: string) =>
  `${gcalCalendarPrefix(calendarId)}${eventId}`;

export const isGcalEvent = (event: Pick<CalendarEvent, "sourceUid">) =>
  typeof event.sourceUid === "string" && event.sourceUid.startsWith(GCAL_UID_PREFIX);

export const gtaskListPrefix = (listId: string) =>
  `${GTASK_UID_PREFIX}${encodeURIComponent(listId)}:`;

export const gtaskSourceUid = (listId: string, taskId: string) =>
  `${gtaskListPrefix(listId)}${taskId}`;

export const isGtaskEvent = (event: Pick<CalendarEvent, "sourceUid">) =>
  typeof event.sourceUid === "string" && event.sourceUid.startsWith(GTASK_UID_PREFIX);

export const isGoogleImportedEvent = (event: Pick<CalendarEvent, "sourceUid">) =>
  isGcalEvent(event) || isGtaskEvent(event);

export const gcalCalendarIdOf = (event: Pick<CalendarEvent, "sourceUid">): string | null => {
  if (!isGcalEvent(event) || !event.sourceUid) return null;
  const rest = event.sourceUid.slice(GCAL_UID_PREFIX.length);
  const sep = rest.indexOf(":");
  if (sep <= 0) return null;
  try {
    return decodeURIComponent(rest.slice(0, sep));
  } catch {
    return null;
  }
};

const validZone = (zone: unknown): string | undefined =>
  isValidTimeZone(zone) ? zone : undefined;

const resolveZone = (preferred?: string, fallback?: string): string =>
  validZone(preferred) ?? validZone(fallback) ?? validZone(deviceTimeZone()) ?? "UTC";

const parseRRuleUntil = (raw: string, zone: string): string | null => {
  const clean = raw.trim().toUpperCase();
  if (/^\d{8}$/.test(clean)) {
    return `${clean.slice(0, 4)}-${clean.slice(4, 6)}-${clean.slice(6, 8)}`;
  }
  const match = clean.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/);
  if (!match) return null;
  const [, y, m, d, hh, mm, ss, z] = match;
  if (z === "Z") {
    const ms = Date.UTC(Number(y), Number(m) - 1, Number(d), Number(hh), Number(mm), Number(ss));
    return Number.isNaN(ms) ? null : civilDateOf(new Date(ms), zone);
  }
  return `${y}-${m}-${d}`;
};

/** Converte una stringa RRULE di Google Calendar (RFC 5545) in RepeatRule di StudyOS. */
export const parseGoogleRRule = (recurrence: readonly string[] | undefined, zone: string): RepeatRule | undefined => {
  if (!Array.isArray(recurrence) || !recurrence.length) return undefined;
  const line = recurrence.find((entry) => typeof entry === "string" && entry.toUpperCase().startsWith("RRULE:"));
  if (!line) return undefined;
  const raw = line.slice(6).trim();
  if (!raw) return undefined;

  const parts = new Map<string, string>();
  for (const segment of raw.split(";")) {
    const eq = segment.indexOf("=");
    if (eq <= 0) continue;
    parts.set(segment.slice(0, eq).trim().toUpperCase(), segment.slice(eq + 1).trim());
  }

  const freqRaw = parts.get("FREQ")?.toLowerCase();
  if (freqRaw !== "daily" && freqRaw !== "weekly" && freqRaw !== "monthly" && freqRaw !== "yearly") {
    return undefined;
  }

  const rule: RepeatRule = { freq: freqRaw };
  let hasUnsupported = false;

  const intervalRaw = parts.get("INTERVAL");
  if (intervalRaw !== undefined) {
    const n = Number(intervalRaw);
    if (Number.isInteger(n) && n >= 1 && n <= MAX_INTERVAL) {
      if (n > 1) rule.interval = n;
    } else {
      hasUnsupported = true;
    }
  }

  const byDayRaw = parts.get("BYDAY");
  if (byDayRaw) {
    const tokens = byDayRaw.split(",").map((s) => s.trim().toUpperCase()).filter(Boolean);
    if (freqRaw === "weekly" && tokens.every((t) => isWeekday(t))) {
      rule.byWeekday = tokens as Weekday[];
    } else if (freqRaw === "monthly" && tokens.length === 1) {
      const m = tokens[0].match(/^([+-]?[1-5])(MO|TU|WE|TH|FR|SA|SU)$/);
      if (m) {
        const nth = Number(m[1]);
        if (nth === -1 || (nth >= 1 && nth <= 4)) {
          rule.monthly = { by: "weekday", nth: nth as 1 | 2 | 3 | 4 | -1, weekday: m[2] as Weekday };
        } else {
          // RFC 5545 valido (es. 5MO, -2FR) ma non ancora rappresentabile in RepeatMonthly: conserva sourceRRule.
          hasUnsupported = true;
        }
      } else {
        hasUnsupported = true;
      }
    } else {
      hasUnsupported = true;
    }
  }

  const byMonthDayRaw = parts.get("BYMONTHDAY");
  if (byMonthDayRaw) {
    if (freqRaw === "monthly" && byMonthDayRaw === "-1") {
      rule.monthly = { by: "lastDay" };
    } else if (freqRaw === "monthly" && /^\d{1,2}$/.test(byMonthDayRaw)) {
      rule.monthly = { by: "day" };
    } else {
      hasUnsupported = true;
    }
  }

  const wkstRaw = parts.get("WKST")?.toUpperCase();
  if (wkstRaw && isWeekday(wkstRaw) && wkstRaw !== "MO") {
    rule.wkst = wkstRaw;
  }

  const untilRaw = parts.get("UNTIL");
  const countRaw = parts.get("COUNT");
  if (untilRaw) {
    const date = parseRRuleUntil(untilRaw, zone);
    if (date && isCivilDate(date)) rule.end = { type: "until", date };
    else hasUnsupported = true;
  } else if (countRaw) {
    const count = Number(countRaw);
    if (Number.isInteger(count) && count >= 1 && count <= MAX_COUNT) {
      rule.end = { type: "count", count };
    } else {
      hasUnsupported = true;
    }
  }

  for (const key of parts.keys()) {
    if (!["FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "WKST", "UNTIL", "COUNT"].includes(key)) {
      hasUnsupported = true;
    }
  }
  if (hasUnsupported) rule.sourceRRule = raw;

  return validateRepeat(rule).ok ? rule : undefined;
};

const parseEventTiming = (
  item: GoogleEventItem,
  calendarTimeZone?: string
): { start: string; end: string; allDay: boolean; timeZone: string } | null => {
  const s = item.start;
  const e = item.end;
  if (!s) return null;

  if (s.date && isCivilDate(s.date)) {
    const zone = resolveZone(s.timeZone, calendarTimeZone);
    const first = s.date;
    // In Google Calendar API, end.date è esclusiva (es. 2026-12-20 -> 2026-12-21 = 1 giorno).
    let last = first;
    if (e?.date && isCivilDate(e.date)) {
      const candidate = civilAddDays(e.date, -1);
      if (candidate >= first) last = candidate;
    }
    const range = allDayTimes(first, last, zone);
    return { start: range.start, end: range.end, allDay: true, timeZone: zone };
  }

  if (s.dateTime) {
    const startMs = Date.parse(s.dateTime);
    if (Number.isNaN(startMs)) return null;
    const rawEndMs = e?.dateTime ? Date.parse(e.dateTime) : Number.NaN;
    const endMs = !Number.isNaN(rawEndMs) && rawEndMs > startMs ? rawEndMs : startMs + 30 * 60_000;
    const zone = resolveZone(s.timeZone ?? e?.timeZone, calendarTimeZone);
    return {
      start: new Date(startMs).toISOString(),
      end: new Date(endMs).toISOString(),
      allDay: false,
      timeZone: zone
    };
  }

  return null;
};

const parseReminders = (item: GoogleEventItem): EventReminder[] | undefined => {
  const overrides = item.reminders?.overrides;
  if (!Array.isArray(overrides) || !overrides.length) return undefined;
  const mapped = overrides
    .filter((entry) => typeof entry?.minutes === "number" && Number.isFinite(entry.minutes) && entry.minutes >= 0)
    .map((entry) => ({
      minutesBefore: Math.round(entry.minutes!)
    }));
  const clean = sanitizeReminders(mapped);
  return clean.length ? clean : undefined;
};

const parseLinks = (item: GoogleEventItem): string[] => {
  const links: string[] = [];
  for (const raw of [item.hangoutLink, item.htmlLink]) {
    const safe = normalizeExternalUrl(raw);
    if (safe && !links.includes(safe)) links.push(safe);
  }
  return links;
};

const resolveColor = (item: GoogleEventItem, calendarColor?: string): string => {
  if (item.colorId && GCAL_EVENT_COLORS[item.colorId]) return GCAL_EVENT_COLORS[item.colorId];
  return safeCssColor(calendarColor) ?? GCAL_DEFAULT_COLOR;
};

const originalDateOf = (original: GoogleEventDateTime | undefined, zone: string): string | null => {
  if (!original) return null;
  if (original.date && isCivilDate(original.date)) return original.date;
  if (original.dateTime) {
    const ms = Date.parse(original.dateTime);
    if (!Number.isNaN(ms)) return civilDateOf(new Date(ms), zone);
  }
  return null;
};

const ensureGcalTag = (tags: readonly string[] | undefined): string[] => {
  const next = Array.isArray(tags) ? [...tags] : [];
  if (!next.includes(GCAL_TAG)) next.push(GCAL_TAG);
  return next;
};

/** Estrae le date civili escluse (EXDATE) da `item.recurrence` di Google Calendar. */
export const parseGoogleExdates = (recurrence: readonly string[] | undefined, zone: string): string[] => {
  if (!Array.isArray(recurrence) || !recurrence.length) return [];
  const dates = new Set<string>();
  for (const entry of recurrence) {
    if (typeof entry !== "string") continue;
    const upper = entry.trim().toUpperCase();
    if (!upper.startsWith("EXDATE:") && !upper.startsWith("EXDATE;")) continue;
    const colon = entry.indexOf(":");
    if (colon < 0) continue;
    const rawValues = entry.slice(colon + 1).trim();
    if (!rawValues) continue;
    for (const token of rawValues.split(",")) {
      const date = parseRRuleUntil(token, zone);
      if (date && isCivilDate(date)) dates.add(date);
    }
  }
  return [...dates].sort();
};

const canonicalJson = (value: unknown): string =>
  JSON.stringify(value, (_key, item) => {
    if (item && typeof item === "object" && !Array.isArray(item)) {
      return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    }
    return item;
  });

const eventsEqualContent = (a: CalendarEvent, b: CalendarEvent): boolean => {
  const strip = (event: CalendarEvent) => {
    const { updatedAt: _u, ...rest } = event;
    return rest;
  };
  return canonicalJson(strip(a)) === canonicalJson(strip(b));
};

/**
 * Costruisce il piano di aggiornamento incrementale o completo per un calendario Google.
 * Non tocca mai eventi di StudyOS creati manualmente o importati da altre fonti.
 */
export function planGoogleSync(input: PlanGoogleSyncInput): GoogleSyncPlan {
  const {
    existingEvents,
    calendarId,
    calendarColor,
    calendarTimeZone,
    defaultCategory = "personal",
    items,
    fullSync,
    pruneAfter,
    now,
    newId
  } = input;

  const prefix = gcalCalendarPrefix(calendarId);
  const existingByUid = new Map<string, CalendarEvent>();
  const seriesByUid = new Map<string, CalendarEvent>();
  const existingById = new Map<string, CalendarEvent>();
  const childRowsBySeries = new Map<string, CalendarEvent[]>();

  for (const event of existingEvents) {
    existingById.set(event.id, event);
    if (event.sourceUid?.startsWith(prefix)) {
      existingByUid.set(event.sourceUid, event);
      if (!isOccurrenceRow(event)) seriesByUid.set(event.sourceUid, event);
    }
    if (isOccurrenceRow(event) && event.seriesId) {
      const list = childRowsBySeries.get(event.seriesId) ?? [];
      list.push(event);
      childRowsBySeries.set(event.seriesId, list);
    }
  }

  // Ordiniamo i master prima delle istanze ricorrenti così una serie nuova + eccezione nella stessa
  // risposta Google vengono collegate subito.
  const ordered = [...items].sort((a, b) => {
    const aChild = a.recurringEventId ? 1 : 0;
    const bChild = b.recurringEventId ? 1 : 0;
    return aChild - bChild;
  });

  const putsById = new Map<string, CalendarEvent>();
  const deleteIds = new Set<string>();
  const seenUids = new Set<string>();
  const exdatesBySeries = new Map<string, { series: CalendarEvent; seriesUid: string; exdates: string[] }>();
  let added = 0;
  let updated = 0;

  const findSeries = (recurringEventId: string): CalendarEvent | undefined =>
    seriesByUid.get(gcalSourceUid(calendarId, recurringEventId));

  for (const item of ordered) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    const uid = gcalSourceUid(calendarId, item.id);
    seenUids.add(uid);

    // 1. Istanza eccezione o cancellazione di una serie ricorrente
    if (item.recurringEventId) {
      const series = findSeries(item.recurringEventId);
      if (!series) continue;
      const seriesZone = resolveZone(series.timeZone, calendarTimeZone);
      const origDate = originalDateOf(item.originalStartTime, seriesZone);
      if (!origDate) continue;

      const rowId = occurrenceId(series.id, origDate);
      const existingRow = existingById.get(rowId) ?? existingByUid.get(uid);

      if (item.status === "cancelled") {
        const cancelledRow: CalendarEvent = {
          ...(existingRow ?? series),
          id: rowId,
          seriesId: series.id,
          originalDate: origDate,
          cancelled: true,
          archived: true,
          sourceUid: uid,
          repeat: undefined,
          repeatLegacy: undefined,
          recurrence: "none",
          recurrenceUntil: undefined,
          createdAt: existingRow?.createdAt ?? now,
          updatedAt: now
        };
        if (!existingRow) {
          putsById.set(rowId, cancelledRow);
          added += 1;
        } else if (!eventsEqualContent(existingRow, cancelledRow)) {
          putsById.set(rowId, cancelledRow);
          updated += 1;
        }
        continue;
      }

      const timing = parseEventTiming(item, seriesZone);
      if (!timing) continue;

      const nextRow: CalendarEvent = {
        id: rowId,
        createdAt: existingRow?.createdAt ?? now,
        updatedAt: now,
        archived: false,
        tags: ensureGcalTag(existingRow?.tags ?? series.tags),
        title: (item.summary ?? "").trim() || series.title || "Senza titolo",
        description: (item.description ?? "").trim(),
        category: existingRow?.category ?? series.category ?? defaultCategory,
        subjectId: existingRow?.subjectId ?? series.subjectId,
        color: existingRow?.colorCustom === true ? existingRow.color : resolveColor(item, calendarColor),
        colorCustom: existingRow?.colorCustom,
        priority: existingRow?.priority ?? series.priority ?? "medium",
        start: timing.start,
        end: timing.end,
        allDay: timing.allDay,
        recurrence: "none",
        recurrenceUntil: undefined,
        repeat: undefined,
        repeatLegacy: undefined,
        timeZone: timing.timeZone,
        status: existingRow?.status ?? "planned",
        checklist: existingRow?.checklist ?? [],
        attachmentIds: existingRow?.attachmentIds ?? [],
        notes: existingRow?.notes ?? "",
        links: parseLinks(item),
        goalId: existingRow?.goalId ?? series.goalId,
        location: (item.location ?? "").trim() || undefined,
        reminders: parseReminders(item),
        sourceUid: uid,
        seriesId: series.id,
        originalDate: origDate,
        cancelled: undefined
      };

      if (!existingRow) {
        putsById.set(rowId, nextRow);
        added += 1;
      } else if (!eventsEqualContent(existingRow, nextRow)) {
        putsById.set(rowId, nextRow);
        updated += 1;
      }
      continue;
    }

    // 2. Evento normale o serie master eliminata
    if (item.status === "cancelled") {
      const existing = existingByUid.get(uid);
      if (existing) {
        deleteIds.add(existing.id);
        for (const child of childRowsBySeries.get(existing.id) ?? []) {
          deleteIds.add(child.id);
        }
      }
      continue;
    }

    // 3. Evento normale o serie master attiva
    const timing = parseEventTiming(item, calendarTimeZone);
    if (!timing) continue;

    const existing = existingByUid.get(uid);
    const parsedRule = parseGoogleRRule(item.recurrence, timing.timeZone);
    const id = existing?.id ?? newId();

    const baseEvent: CalendarEvent = {
      id,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      archived: false,
      tags: ensureGcalTag(existing?.tags),
      title: (item.summary ?? "").trim() || "Senza titolo",
      description: (item.description ?? "").trim(),
      category: existing?.category ?? defaultCategory,
      subjectId: existing?.subjectId,
      color: existing?.colorCustom === true ? existing.color : resolveColor(item, calendarColor),
      colorCustom: existing?.colorCustom,
      priority: existing?.priority ?? "medium",
      start: timing.start,
      end: timing.end,
      allDay: timing.allDay,
      recurrence: "none",
      recurrenceUntil: undefined,
      repeat: parsedRule,
      repeatLegacy: undefined,
      timeZone: timing.timeZone,
      status: existing?.status ?? "planned",
      checklist: existing?.checklist ?? [],
      attachmentIds: existing?.attachmentIds ?? [],
      cover: existing?.cover,
      notes: existing?.notes ?? "",
      links: parseLinks(item),
      goalId: existing?.goalId,
      location: (item.location ?? "").trim() || undefined,
      reminders: parseReminders(item),
      sourceUid: uid
    };

    const nextEvent = applyRepeatFields(baseEvent, { repeatChanged: true, timeZone: timing.timeZone });
    seriesByUid.set(uid, nextEvent);

    const exdates = parsedRule ? parseGoogleExdates(item.recurrence, timing.timeZone) : [];
    if (exdates.length) {
      exdatesBySeries.set(id, { series: nextEvent, seriesUid: uid, exdates });
    }

    if (!existing) {
      putsById.set(id, nextEvent);
      added += 1;
    } else if (!eventsEqualContent(existing, nextEvent)) {
      putsById.set(id, nextEvent);
      updated += 1;
    }
  }

  // Converte eventuali EXDATE della serie in righe occorrenza cancellate (senza sovrascrivere istanze esplicite).
  for (const { series, seriesUid, exdates } of exdatesBySeries.values()) {
    if (deleteIds.has(series.id)) continue;
    for (const origDate of exdates) {
      const rowId = occurrenceId(series.id, origDate);
      if (putsById.has(rowId)) continue;
      const byRowId = existingById.get(rowId);
      if (byRowId?.sourceUid && seenUids.has(byRowId.sourceUid)) continue;
      const exUid = `${seriesUid}:exdate:${origDate}`;
      seenUids.add(exUid);
      const existingRow = byRowId ?? existingByUid.get(exUid);
      const cancelledRow: CalendarEvent = {
        ...(existingRow ?? series),
        id: rowId,
        seriesId: series.id,
        originalDate: origDate,
        cancelled: true,
        archived: true,
        sourceUid: exUid,
        repeat: undefined,
        repeatLegacy: undefined,
        recurrence: "none",
        recurrenceUntil: undefined,
        createdAt: existingRow?.createdAt ?? now,
        updatedAt: now
      };
      if (!existingRow) {
        putsById.set(rowId, cancelledRow);
        added += 1;
      } else if (!eventsEqualContent(existingRow, cancelledRow)) {
        putsById.set(rowId, cancelledRow);
        updated += 1;
      }
    }
  }

  // Su fullSync (primo sync o reset 410 Gone) rimuoviamo gli eventi di questo calendario Google
  // che non esistono più su Google. Con `pruneAfter` (sync iniziale con timeMin) preserviamo lo storico precedente.
  const pruneAfterMs = pruneAfter ? Date.parse(pruneAfter) : Number.NaN;
  const hasPruneFloor = Number.isFinite(pruneAfterMs);
  if (fullSync) {
    for (const [uid, existing] of existingByUid.entries()) {
      if (seenUids.has(uid)) continue;
      if (hasPruneFloor) {
        const startMs = Date.parse(existing.start);
        if (Number.isFinite(startMs) && startMs < pruneAfterMs) continue;
      }
      deleteIds.add(existing.id);
      for (const child of childRowsBySeries.get(existing.id) ?? []) {
        deleteIds.add(child.id);
      }
    }
  }

  for (const id of deleteIds) {
    putsById.delete(id);
  }

  return {
    puts: [...putsById.values()],
    deletes: [...deleteIds],
    added,
    updated,
    deleted: deleteIds.size
  };
}

// ---------------------------------------------------------------------------------------
// Google Tasks API v1 -> eventi giornalieri nel Calendario StudyOS
// ---------------------------------------------------------------------------------------

export interface GoogleTaskListInfo {
  id: string;
  title: string;
}

export interface GoogleTaskItem {
  id: string;
  title?: string;
  notes?: string;
  status?: "needsAction" | "completed" | string;
  /** RFC 3339 (Google Tasks API v1 usa YYYY-MM-DDT00:00:00.000Z per la data di scadenza). */
  due?: string;
  deleted?: boolean;
  hidden?: boolean;
  webViewLink?: string;
  updated?: string;
}

export interface PlanGoogleTasksSyncInput {
  existingEvents: readonly CalendarEvent[];
  listId: string;
  listTitle?: string;
  defaultCategory?: EventCategory;
  timeZone?: string;
  items: readonly GoogleTaskItem[];
  /** true se la paginazione Google Tasks è stata interrotta: evita di eliminare task non ancora letti. */
  truncated?: boolean;
  now: string;
  newId: () => string;
}

const ensureTag = (tags: readonly string[] | undefined, tag: string): string[] => {
  const next = Array.isArray(tags) ? [...tags] : [];
  if (!next.includes(tag)) next.push(tag);
  return next;
};

/**
 * Converte i Google Tasks con data (`due`) di una lista in eventi giornalieri di StudyOS,
 * così i promemoria creati con Assistente Google appaiono nel calendario esattamente come su Google Calendar.
 */
export function planGoogleTasksSync(input: PlanGoogleTasksSyncInput): GoogleSyncPlan {
  const {
    existingEvents,
    listId,
    defaultCategory = "personal",
    timeZone,
    items,
    now,
    newId
  } = input;

  const prefix = gtaskListPrefix(listId);
  const zone = resolveZone(timeZone);
  const existingByUid = new Map<string, CalendarEvent>();

  for (const event of existingEvents) {
    if (event.sourceUid?.startsWith(prefix)) {
      existingByUid.set(event.sourceUid, event);
    }
  }

  const puts: CalendarEvent[] = [];
  const deleteIds = new Set<string>();
  const seenUids = new Set<string>();
  let added = 0;
  let updated = 0;

  for (const item of items) {
    if (!item || typeof item.id !== "string" || !item.id.trim()) continue;
    if (item.deleted || (item.hidden && item.status !== "completed")) continue;

    const dueDate = typeof item.due === "string" ? item.due.slice(0, 10) : "";
    if (!isCivilDate(dueDate)) continue;

    const uid = gtaskSourceUid(listId, item.id);
    seenUids.add(uid);

    const existing = existingByUid.get(uid);
    const range = allDayTimes(dueDate, dueDate, zone);
    const safeLink = normalizeExternalUrl(item.webViewLink);
    const nextStatus: CalendarEvent["status"] = item.status === "completed" ? "done" : "planned";

    const nextEvent: CalendarEvent = {
      id: existing?.id ?? newId(),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      archived: false,
      tags: ensureTag(existing?.tags, GTASK_TAG),
      title: (item.title ?? "").trim() || "Promemoria Google",
      description: (item.notes ?? "").trim(),
      category: existing?.category ?? defaultCategory,
      subjectId: existing?.subjectId,
      color: existing?.colorCustom === true ? existing.color : GTASK_DEFAULT_COLOR,
      colorCustom: existing?.colorCustom,
      priority: existing?.priority ?? "medium",
      start: range.start,
      end: range.end,
      allDay: true,
      recurrence: "none",
      recurrenceUntil: undefined,
      repeat: undefined,
      repeatLegacy: undefined,
      timeZone: zone,
      status: nextStatus,
      checklist: existing?.checklist ?? [],
      attachmentIds: existing?.attachmentIds ?? [],
      cover: existing?.cover,
      notes: existing?.notes ?? "",
      links: safeLink ? [safeLink] : [],
      goalId: existing?.goalId,
      location: existing?.location,
      reminders: existing?.reminders,
      sourceUid: uid
    };

    if (!existing) {
      puts.push(nextEvent);
      added += 1;
    } else if (!eventsEqualContent(existing, nextEvent)) {
      puts.push(nextEvent);
      updated += 1;
    }
  }

  if (!input.truncated) {
    for (const [uid, existing] of existingByUid.entries()) {
      if (!seenUids.has(uid)) {
        deleteIds.add(existing.id);
      }
    }
  }

  return {
    puts,
    deletes: [...deleteIds],
    added,
    updated,
    deleted: deleteIds.size
  };
}
