import { parseISO } from "date-fns";
import type { Task } from "../types";
import { laterStamp } from "./collections";
import { todayYmd, parseYmd } from "./datePicker";

/** A time-bearing deadline belongs to the same local day used by the calendar grid. */
export function calendarTaskDay(task: Pick<Task, "dueDate">) {
  if (!task.dueDate) return "";
  const d = parseISO(task.dueDate);
  return Number.isNaN(d.getTime()) ? "" : todayYmd(d);
}
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
const ordinal = (title: string) => {
  // 01 ·, 1., 1), 1 -; not a time of day, year in an ISO date or a decimal value.
  const digits = /^\s*(\d{1,9})(?=$|\s|[.)·:\-–—](?!\d))/.exec(title)?.[1];
  return digits === undefined ? Infinity : Number(digits);
};
export const compareNumberedTasks = (a: Task, b: Task) =>
  (ordinal(a.title) - ordinal(b.title)) || compare(a.dueDate || "", b.dueDate || "") ||
  compare(a.createdAt, b.createdAt) || compare(a.id, b.id);
const rank = (t: Task) => {
  const r = t.calendarOrder;
  return r && r.dueDate === t.dueDate && Number.isSafeInteger(r.position) && r.position >= 0 ? r.position : Infinity;
};
export const compareDayTasks = (a: Task, b: Task) => rank(a) - rank(b) || compareNumberedTasks(a,b);

/** Reorder a (possibly filtered) subset within its existing slots. One state transition; no date/status changes. */
export function applyDayTaskOrder(tasks: Task[], day: string, ids: readonly string[], now = Date.now()): Task[] {
  if (!parseYmd(day)) throw new Error("Giorno non valido.");
  const dayTasks = tasks.filter(t => !t.archived && t.status !== "archived" && calendarTaskDay(t) === day).sort(compareDayTasks);
  const selected = new Set(ids);
  if (selected.size !== ids.length || dayTasks.filter(t => selected.has(t.id)).length !== ids.length)
    throw new Error("L’elenco è cambiato: riapri il giorno e riprova.");
  let i = 0;
  const order = dayTasks.map(t => selected.has(t.id) ? ids[i++] : t.id);
  if (order.every((id, idx) => dayTasks[idx].id === id)) return tasks;
  const positions = new Map(order.map((id, idx) => [id, idx]));
  return tasks.map(t => {
    const position = positions.get(t.id);
    return position === undefined || rank(t) === position ? t : {...t,
      calendarOrder: {dueDate: t.dueDate!, position}, updatedAt: laterStamp(t.updatedAt, now)};
  });
}
