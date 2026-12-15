import type { RepeatRule, Weekday } from "../types";
import { isCivilDate } from "./tz";

export const MAX_INTERVAL = 99;
export const MAX_COUNT = 999;
export const WEEKDAYS: readonly Weekday[] = ["MO", "TU", "WE", "TH", "FR", "SA", "SU"];
/** Numerazione di Date.getDay(): 0 = domenica. */
export const WEEKDAY_NUMBER: Record<Weekday, number> = { SU: 0, MO: 1, TU: 2, WE: 3, TH: 4, FR: 5, SA: 6 };

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const isWeekday = (value: unknown): value is Weekday => typeof value === "string" && Object.hasOwn(WEEKDAY_NUMBER, value);
export const isIntIn = (value: unknown, min: number, max: number): value is number =>
  typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

// ---------------------------------------------------------------------------------------
// Validazione e normalizzazione
// ---------------------------------------------------------------------------------------

export type RepeatValidation = { ok: true; rule: RepeatRule } | { ok: false; errors: string[] };

/**
 * Controlla una regola (anche di un'altra persona) e ne restituisce una copia pulita con solo i
 * campi noti. Rifiuta intervalli fuori da 1–99, conteggi fuori da 1–999, giorni inventati,
 * combinazioni senza senso (giorni della settimana su una regola non settimanale).
 */
export const validateRepeat = (input: unknown): RepeatValidation => {
  const errors: string[] = [];
  if (!isRecord(input)) return { ok: false, errors: ["repeat"] };
  const freq = input.freq;
  if (freq !== "daily" && freq !== "weekly" && freq !== "monthly" && freq !== "yearly") return { ok: false, errors: ["freq"] };
  const rule: RepeatRule = { freq };
  if (input.interval !== undefined) {
    if (isIntIn(input.interval, 1, MAX_INTERVAL)) {
      if (input.interval !== 1) rule.interval = input.interval;
    } else errors.push("interval");
  }
  if (input.byWeekday !== undefined) {
    const list = input.byWeekday;
    if (freq !== "weekly" || !Array.isArray(list) || !list.length || list.length > 7 || !list.every(isWeekday)) errors.push("byWeekday");
    else rule.byWeekday = WEEKDAYS.filter((day) => list.includes(day));
  }
  if (input.monthly !== undefined) {
    const monthly = input.monthly;
    if (freq !== "monthly" || !isRecord(monthly)) errors.push("monthly");
    else if (monthly.by === "day" || monthly.by === "lastDay" || monthly.by === "clampDay") rule.monthly = { by: monthly.by };
    else if (monthly.by === "weekday" && (monthly.nth === -1 || isIntIn(monthly.nth, 1, 4)) && isWeekday(monthly.weekday)) {
      rule.monthly = { by: "weekday", nth: monthly.nth as 1 | 2 | 3 | 4 | -1, weekday: monthly.weekday };
    } else errors.push("monthly");
  }
  if (input.yearlyLeap !== undefined) {
    if (freq === "yearly" && (input.yearlyLeap === "feb28" || input.yearlyLeap === "mar1" || input.yearlyLeap === "skip")) rule.yearlyLeap = input.yearlyLeap;
    else errors.push("yearlyLeap");
  }
  if (input.end !== undefined) {
    const end = input.end;
    if (!isRecord(end)) errors.push("end");
    else if (end.type === "never") rule.end = { type: "never" };
    else if (end.type === "until" && isCivilDate(end.date)) rule.end = { type: "until", date: end.date };
    else if (end.type === "count" && isIntIn(end.count, 1, MAX_COUNT)) rule.end = { type: "count", count: end.count };
    else errors.push("end");
  }
  if (input.wkst !== undefined) {
    if (isWeekday(input.wkst)) {
      if (input.wkst !== "MO") rule.wkst = input.wkst;
    } else errors.push("wkst");
  }
  if (input.sourceRRule !== undefined) {
    if (typeof input.sourceRRule === "string" && input.sourceRRule.length <= 1000) rule.sourceRRule = input.sourceRRule;
    else errors.push("sourceRRule");
  }
  return errors.length ? { ok: false, errors } : { ok: true, rule };
};
