import {
  addDays,
  differenceInCalendarDays,
  differenceInMinutes,
  endOfWeek,
  format,
  isAfter,
  isBefore,
  isSameDay,
  isValid,
  parseISO,
  startOfDay,
  startOfWeek
} from "date-fns";
import { it } from "date-fns/locale";
import type { CalendarEvent, Exam, StudySession, Subject, Task } from "../types";
import { expandEvents } from "./recurrence";
import { NO_SUBJECT_LABEL } from "./labels";
import { ageOn, type EventOccurrence } from "./repeat";

export const subjectName = (subjects: Subject[], id?: string) =>
  subjects.find((subject) => subject.id === id)?.name ?? "Senza materia";

export const subjectColor = (subjects: Subject[], id?: string, fallback = "var(--accent)") =>
  subjects.find((subject) => subject.id === id)?.color ?? fallback;

/**
 * Materie da proporre nei menu di scelta: escluse quelle archiviate o già superate (libretto),
 * tranne quella eventualmente già selezionata, che deve restare visibile.
 */
export const selectableSubjects = (subjects: Subject[], currentId?: string) =>
  subjects.filter((subject) => (!subject.archived && subject.status !== "archived" && subject.status !== "completed") || subject.id === currentId);

const asDate = (date: string | Date) => (typeof date === "string" ? parseISO(date) : date);

const localDay = (date: string | Date) => startOfDay(asDate(date));

export const shortDate = (date: string | Date) => format(asDate(date), "d MMM", { locale: it });

export const timeLabel = (date: string | Date) => format(asDate(date), "HH:mm", { locale: it });

export const daysUntil = (date: string | Date, from: string | Date = new Date()) =>
  differenceInCalendarDays(localDay(date), localDay(from));

export const studyDaysUntil = (date: string | Date, from: string | Date = new Date()) =>
  Math.max(0, daysUntil(date, from));

export const studyDaysLabel = (date: string | Date, from: string | Date = new Date()) => {
  const days = studyDaysUntil(date, from);
  return `${days} ${days === 1 ? "giorno utile" : "giorni utili"}`;
};

export const eventMinutes = (event: CalendarEvent) => Math.max(15, differenceInMinutes(parseISO(event.end), parseISO(event.start)));

/** Evento "Tutto il giorno" (solo flag esplicito: `undefined` = evento con orario). */
export const isAllDayEvent = (event: Pick<CalendarEvent, "allDay">) => event.allDay === true;

/**
 * Intervallo ISO di un evento "Tutto il giorno" nel giorno locale `day`: dalla mezzanotte
 * alla mezzanotte successiva. La fine è esclusiva (come in iCalendar): l'evento appartiene
 * a un solo giorno e l'ordinamento per `start` lo mette prima degli eventi con orario.
 */
export const allDayRange = (day: Date) => {
  const start = startOfDay(day);
  return { start: start.toISOString(), end: addDays(start, 1).toISOString() };
};

/** Eventi di oggi, incluse le occorrenze delle serie ripetute e quelli su più giorni o a cavallo di mezzanotte. */
export const todayEvents = (events: CalendarEvent[], now: Date = new Date()) =>
  expandEvents(events, startOfDay(now), addDays(startOfDay(now), 1));

/** Prossimi eventi da oggi (occorrenze ripetute comprese, orizzonte 120 giorni). */
export const upcomingEvents = (events: CalendarEvent[], count = 6, now: Date = new Date()) => {
  const from = startOfDay(now);
  return expandEvents(events, from, addDays(from, 120))
    .filter((event) => {
      const start = parseISO(event.start);
      return isValid(start) && (isAfter(start, now) || isSameDay(start, now));
    })
    .slice(0, count);
};

/**
 * Prossime ricorrenze (compleanni, anniversari…: eventi con `occasion`) da oggi a `days` giorni,
 * una per serie, in ordine di data, con gli anni compiuti se c'è l'anno. Un anno di orizzonte:
 * un compleanno tra 5 mesi deve comparire (upcomingEvents guarda solo 120 giorni).
 */
export const nextOccurrences = (events: CalendarEvent[], now: Date = new Date(), days = 366): (EventOccurrence & { age?: number })[] => {
  const from = startOfDay(now);
  const occasions = events.filter((event) => typeof event.occasion === "object" && event.occasion !== null);
  const seen = new Set<string>();
  const result: (EventOccurrence & { age?: number })[] = [];
  for (const item of expandEvents(occasions, from, addDays(from, days))) {
    const series = item.seriesId ?? item.id;
    if (seen.has(series)) continue;
    seen.add(series);
    const age = ageOn(item.occasion?.birthYear, item.occurrenceDate);
    result.push(age === null ? item : { ...item, age });
  }
  return result;
};

/**
 * Attività aperte dalla più urgente. Il punteggio si calcola una volta per attività: dentro il
 * confronto del sort costava due date per ogni passo (pesante sul connettore remoto, che ha un
 * tetto di CPU per richiesta). Il sort è stabile: a parità di punteggio resta l'ordine di partenza.
 * Scadenza: oggi 10, poi uno in meno per ogni giorno che manca; una scadenza passata vale di più
 * (11 dopo un giorno, fino a 20): prima, con il valore assoluto, 15 giorni di ritardo valevano 0.
 * «Bloccata» e «Rimandata» vanno dopo tutte le altre (−100, più del punteggio massimo): restano in
 * elenco solo quando non c'è altro da fare, invece di finire in cima a «Cosa fare adesso».
 */
export const urgentTasks = (tasks: Task[], count = 5, now: Date = new Date()) => {
  const deadline = (dueDate: string) => {
    const days = daysUntil(dueDate, now);
    if (!Number.isFinite(days)) return 0;
    return days < 0 ? 10 + Math.min(-days, 10) : Math.max(0, 10 - days);
  };
  const score = (task: Task) => {
    const due = task.dueDate ? deadline(task.dueDate) : 0;
    const priority = { urgent: 24, high: 16, medium: 8, low: 2 }[task.priority];
    const onHold = task.status === "blocked" || task.status === "postponed" ? 100 : 0;
    return due + priority + task.importance * 2 - onHold;
  };
  return tasks
    .filter((task) => task.status !== "done" && task.status !== "archived")
    .map((task) => ({ task, score: score(task) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, count)
    .map((entry) => entry.task);
};

export const upcomingExams = (exams: Exam[], count = 4, now: Date = new Date()) =>
  exams
    .filter((exam) => !exam.archived && exam.status !== "done" && !isBefore(parseISO(exam.date), startOfDay(now)))
    .sort((a, b) => parseISO(a.date).getTime() - parseISO(b.date).getTime())
    .slice(0, count);

export const studyMinutesThisWeek = (sessions: StudySession[]) => {
  const start = startOfWeek(new Date(), { weekStartsOn: 1 });
  const end = endOfWeek(new Date(), { weekStartsOn: 1 });
  return sessions
    .filter((session) => {
      const date = parseISO(session.start);
      return !isBefore(date, start) && !isAfter(date, end) && session.status === "completed";
    })
    .reduce((sum, session) => sum + session.actualMinutes, 0);
};

/**
 * Giorni consecutivi di studio. La serie resta viva finché l'ultimo giorno studiato è oggi o
 * ieri: la mattina, prima della prima sessione, lo streak non deve azzerarsi.
 */
export const studyStreak = (sessions: StudySession[], now: Date = new Date()) => {
  const days = new Set<string>();
  for (const session of sessions) {
    if (session.status !== "completed" || session.actualMinutes <= 0) continue;
    const parsed = parseISO(session.start);
    if (isValid(parsed)) days.add(format(parsed, "yyyy-MM-dd"));
  }

  let streak = 0;
  let cursor = startOfDay(now);
  if (!days.has(format(cursor, "yyyy-MM-dd"))) cursor = addDays(cursor, -1);
  while (days.has(format(cursor, "yyyy-MM-dd"))) {
    streak += 1;
    cursor = addDays(cursor, -1);
  }
  return streak;
};

export const completionRate = (tasks: Task[]) => {
  const active = tasks.filter((task) => task.status !== "archived");
  if (active.length === 0) return 0;
  return Math.round((active.filter((task) => task.status === "done").length / active.length) * 100);
};

/** Colore della riga "Senza materia" nei grafici (grigio neutro, uguale nei due temi). */
export const NO_SUBJECT_COLOR = "#8b93a7";

/**
 * Minuti di studio completati per materia. Le sessioni senza materia (o con una materia eliminata)
 * finiscono in una riga "Senza materia", così la somma è sempre il totale studiato.
 */
export const workloadBySubject = (subjects: Subject[], sessions: StudySession[]) => {
  const done = sessions.filter((session) => session.status === "completed");
  const known = new Set(subjects.map((subject) => subject.id));
  const rows = subjects.map((subject) => ({
    name: subject.name,
    minutes: done.filter((session) => session.subjectId === subject.id).reduce((sum, session) => sum + session.actualMinutes, 0),
    color: subject.color
  }));
  const orphan = done.filter((session) => !session.subjectId || !known.has(session.subjectId)).reduce((sum, session) => sum + session.actualMinutes, 0);
  return orphan > 0 ? [...rows, { name: NO_SUBJECT_LABEL, minutes: orphan, color: NO_SUBJECT_COLOR }] : rows;
};
