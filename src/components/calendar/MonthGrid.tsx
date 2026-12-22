// Mese: una riga per settimana. Gli eventi di tutto il giorno o su più giorni sono barre continue in
// alto (spezzate solo al cambio di riga); sotto, le voci del giorno. Si trascinano gli eventi da un
// giorno all'altro, anche le barre (il giorno preso resta sotto il puntatore).
import { useRef, useState, type DragEvent as ReactDragEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { addDays, format, isSameDay, isSameMonth, parseISO, startOfDay } from "date-fns";
import { it } from "date-fns/locale";
import type { Exam, Task } from "../../types";
import { Icon } from "../Icon";
import { SharedMark } from "../SharedMark";
import { timeLabel } from "../../lib/selectors";
import { WEEKDAY_SHORT, capitalizeFirst } from "../../lib/labels";
import { CALENDAR_VIEW_TEXT } from "../../lib/labels/calendar";
import { addDays as addYmdDays, daysInclusive, todayYmd } from "../../lib/datePicker";
import type { Holiday } from "../../lib/holidays";
import { dotColor, holidayBars, holidayId, holidayPaint, isBarEvent, laneRows, monthDots, monthItemBudget, occasionText, weekStartsOf } from "../../lib/calendarRender";
import { EVENT_TYPE_COLORS } from "../../lib/eventColors";
import { EventBar, HolidayChip, TypeIcon, eventBars, useEventPaint, useEventTheme } from "./bars";
import { ExamChip, TaskChip } from "./chips";
import { EventRow } from "./DayList";
import { canDrag, defaultStartFor, editOccurrence, eventOrigin, pointerPoint, sharedOutline, sharedOutlineClass } from "./shared";
import type { CalendarOccurrence, Handlers } from "./types";

/** Corsie di barre per riga: oltre, la barra si conta nel "+N" dei suoi giorni. */
const MONTH_LANES = 3;
/** Intestazioni da lunedì a domenica (in maiuscolo dallo stile). */
const WEEKDAYS = (["MO", "TU", "WE", "TH", "FR", "SA", "SU"] as const).map((code) => WEEKDAY_SHORT[code]);

/** Evento preso per trascinarlo: chiave dell'occorrenza e giorni tra il suo primo giorno e quello preso. */
type Grab = { key: string; offsetDays: number };

export function MonthGrid({
  days,
  month,
  occurrences,
  tasks,
  exams,
  holidays = [],
  handlers,
  onPickDay,
  selectedDay,
  onSelectDay
}: {
  days: Date[];
  month: Date;
  occurrences: CalendarOccurrence[];
  tasks: Task[];
  exams: Exam[];
  /** Festività del periodo (vuoto con "Festività" spento): voci grigie tra le barre. */
  holidays?: Holiday[];
  handlers: Handlers;
  onPickDay: (day: Date) => void;
  /** Giorno evidenziato nella griglia mobile (con riepilogo inline sotto il mese). */
  selectedDay?: Date;
  onSelectDay?: (day: Date) => void;
}) {
  const [dropDay, setDropDay] = useState<string | null>(null);
  const [showDone, setShowDone] = useState(false);
  const grab = useRef<Grab | null>(null);
  const theme = useEventTheme();
  const paintOf = useEventPaint();
  const now = new Date();
  const activeDay = selectedDay ?? (isSameMonth(now, month) ? now : startOfDay(month));
  const bars = eventBars(occurrences);
  const barById = new Map(bars.map((bar) => [bar.id, bar]));
  const holidayById = new Map(holidays.map((holiday) => [holidayId(holiday), holiday]));
  // Prima gli eventi dell'utente: a parità di giorni le festività cedono la corsia (e vanno nel "+N").
  const rows = laneRows([...bars, ...holidayBars(holidays)], weekStartsOf(days), MONTH_LANES);
  const timed = occurrences.filter((item) => !isBarEvent(item));
  // Pallini del telefono: esami e scadenze nel colore delle loro tipologie, come le voci sul computer.
  const examDot = dotColor(EVENT_TYPE_COLORS.exam, theme);
  const taskDot = dotColor(EVENT_TYPE_COLORS.deadline, theme);
  const dotOf = (item: CalendarOccurrence) => dotColor(paintOf(item, handlers.subjects).color, theme);
  const hasGcal = occurrences.some((item) => eventOrigin(item) === "gcal");
  const hasGtask = occurrences.some((item) => eventOrigin(item) === "gtask");
  const hasExams = exams.length > 0;
  const pickMobileDay = (day: Date) => (onSelectDay ? onSelectDay(day) : onPickDay(day));

  // Dati del giorno selezionato per il riepilogo mobile sotto la griglia.
  const selectedYmd = todayYmd(activeDay);
  const selectedHolidays = holidays.filter((holiday) => holiday.date === selectedYmd);
  const selectedExams = exams.filter((exam) => isSameDay(parseISO(exam.date), activeDay));
  const selectedBars = bars.filter((bar) => bar.startDay <= selectedYmd && bar.endDay >= selectedYmd);
  const selectedTimed = timed
    .filter((item) => isSameDay(parseISO(item.start), activeDay))
    .sort((a, b) => a.start.localeCompare(b.start));
  const selectedTasks = tasks.filter((task) => task.dueDate && isSameDay(parseISO(task.dueDate), activeDay));
  const activeBars = selectedBars.filter((bar) => bar.item.status !== "done");
  const doneBars = selectedBars.filter((bar) => bar.item.status === "done");
  const activeTasks = selectedTasks.filter((task) => task.status !== "done");
  const doneTasks = selectedTasks.filter((task) => task.status === "done");
  const selectedCount = selectedExams.length + selectedTimed.length + selectedBars.length + selectedTasks.length;
  const doneCount = doneBars.length + doneTasks.length;

  /** Click, trascinamento e rilascio su un giorno (fondo, numero e voci della cella). */
  const dayTarget = (day: Date, key: string) => ({
    onClick: () => handlers.onCreate(defaultStartFor(day)),
    onDragOver: (event: ReactDragEvent<HTMLElement>) => {
      event.preventDefault();
      setDropDay(key);
    },
    onDragLeave: () => setDropDay((value) => (value === key ? null : value)),
    onDrop: (event: ReactDragEvent<HTMLElement>) => {
      event.preventDefault();
      setDropDay(null);
      const dragged = grab.current;
      grab.current = null;
      const item = dragged ? occurrences.find((occurrence) => occurrence.occurrenceKey === dragged.key) : undefined;
      if (!dragged || !item) return;
      const start = parseISO(item.start);
      const next = startOfDay(addDays(day, -dragged.offsetDays));
      next.setHours(start.getHours(), start.getMinutes(), 0, 0);
      handlers.onMoveEvent(item, next);
    }
  });

  const startDrag = (event: ReactDragEvent<HTMLElement>, key: string, offsetDays = 0) => {
    grab.current = { key, offsetDays };
    event.dataTransfer.effectAllowed = "move";
    event.dataTransfer.setData("text/plain", key);
  };

  return (
    <div className="grid grid-cols-1 gap-1 sm:gap-1.5">
      <div className="grid grid-cols-7 gap-1 sm:gap-1.5">
        {WEEKDAYS.map((day) => (
          <div key={day} className="px-1 text-[11px] font-black uppercase text-[var(--faint)]">
            {day}
          </div>
        ))}
      </div>
      {rows.map((row, rowIndex) => {
        const week = days.slice(rowIndex * 7, rowIndex * 7 + 7);
        const budget = monthItemBudget(row.lanes);
        const itemsRow = row.lanes + 2;
        // Barre disegnate (come filo) in questa riga: le altre hanno un pallino nei loro giorni.
        const shownBars = new Set(row.segments.map((segment) => segment.id));
        return (
          <div
            key={row.weekStart}
            className="grid min-h-[52px] grid-cols-7 gap-x-1 gap-y-0.5 sm:min-h-[112px] sm:gap-x-1.5"
            style={{ gridTemplateRows: `auto ${row.lanes ? `repeat(${row.lanes}, auto) ` : ""}1fr` }}
          >
            {/* fondo di ogni giorno: tutta l'altezza della riga */}
            {week.map((day, column) => {
              const key = day.toISOString();
              const today = isSameDay(day, now);
              const selected = isSameDay(day, activeDay);
              return (
                <div
                  key={`bg-${key}`}
                  role="presentation"
                  title={CALENDAR_VIEW_TEXT.monthCellTitle}
                  {...dayTarget(day, key)}
                  className={`min-w-0 cursor-copy rounded-[12px] border sm:rounded-[14px] ${
                    dropDay === key
                      ? "border-[var(--accent)]"
                      : selected
                        ? "border-[var(--accent)] bg-[color-mix(in_srgb,var(--accent)_10%,var(--surface-soft))] sm:border-[var(--border)] sm:bg-[var(--surface-soft)]"
                        : "border-[var(--border)]"
                  } ${isSameMonth(day, month) ? "" : "opacity-45"} ${today ? "bg-[var(--surface)]" : "bg-[var(--surface-soft)]"}`}
                  style={{ gridColumn: column + 1, gridRow: "1 / -1" }}
                />
              );
            })}

            {/* numero del giorno (e, sul telefono, un pallino per voce nel colore della sua tipologia) */}
            {week.map((day, column) => {
              const key = day.toISOString();
              const today = isSameDay(day, now);
              const ymd = addYmdDays(row.weekStart, column);
              // Sul telefono anche le barre oltre le corsie mostrate hanno il loro pallino. Colori: quello
              // della voce, schiarito (o scurito) quanto basta per 3:1 sul fondo della cella.
              const dots = monthDots([
                ...exams.filter((exam) => isSameDay(parseISO(exam.date), day)).map(() => examDot),
                ...timed.filter((item) => isSameDay(parseISO(item.start), day)).map(dotOf),
                ...tasks.filter((task) => task.dueDate && isSameDay(parseISO(task.dueDate), day)).map(() => taskDot),
                ...bars.filter((bar) => bar.startDay <= ymd && bar.endDay >= ymd && (!shownBars.has(bar.id) || bar.startDay === bar.endDay)).map((bar) => dotOf(bar.item))
              ]);
              return (
                <div
                  key={`head-${key}`}
                  role="presentation"
                  {...dayTarget(day, key)}
                  // Giorni di un altro mese: numero nel colore attenuato del tema (≥ 4,5:1 sulla cella in
                  // entrambi i temi), non trasparente come il fondo.
                  // Sul telefono i pallini stanno sotto il numero (la cella è larga ~42 px).
                  className={`flex min-w-0 cursor-copy flex-col items-center gap-1 px-1 pt-1 sm:flex-row sm:justify-between sm:px-1.5 sm:pt-1.5 ${isSameMonth(day, month) ? "" : "text-[var(--faint)]"}`}
                  style={{ gridColumn: column + 1, gridRow: 1 }}
                >
                  <button
                    type="button"
                    onClick={(event) => {
                      event.stopPropagation();
                      if (window.matchMedia("(max-width: 639px)").matches && onSelectDay) pickMobileDay(day);
                      else onPickDay(day);
                    }}
                    aria-pressed={onSelectDay ? isSameDay(day, activeDay) : undefined}
                    className={`relative grid h-6 min-w-6 grid-cols-1 place-items-center rounded-full px-1 text-xs font-black before:absolute before:-inset-2.5 before:content-[""] hover:bg-[var(--surface-strong)] ${
                      today ? "bg-[var(--accent)] text-[#10131d] hover:bg-[var(--accent)]" : ""
                    }`}
                    aria-label={CALENDAR_VIEW_TEXT.openDay(format(day, "d"), format(day, "EEEE d MMMM", { locale: it }))}
                    title={CALENDAR_VIEW_TEXT.openDay(format(day, "d"), format(day, "EEEE d MMMM", { locale: it }))}
                  >
                    {format(day, "d")}
                  </button>
                  {dots.dots.length ? (
                    <span aria-hidden="true" className="flex min-w-0 items-center gap-0.5 sm:hidden">
                      {dots.dots.map((color, index) => (
                        <span key={index} className="h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: color }} />
                      ))}
                      {dots.more ? <span className="text-[10px] font-black leading-none text-[var(--muted)]">{CALENDAR_VIEW_TEXT.moreDots(dots.more)}</span> : null}
                    </span>
                  ) : null}
                </div>
              );
            })}

            {/* barre: continue da un giorno all'altro; sul telefono solo un filo colorato */}
            {row.segments.map((segment) => {
              const place = {
                gridColumn: `${segment.startCol + 1} / ${segment.endCol + 2}`,
                gridRow: segment.lane + 2
              };
              const inset = `${segment.continuesBefore ? "" : "ml-1.5 sm:ml-1"} ${segment.continuesAfter ? "" : "mr-1.5 sm:mr-1"}`;
              // Telefono: toccare il filo seleziona il giorno (area di tocco più alta del filo).
              const lineProps = {
                "aria-hidden": true,
                onClick: (event: ReactMouseEvent<HTMLSpanElement>) => {
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  const columns = segment.endCol - segment.startCol + 1;
                  const offset = Math.min(columns - 1, Math.max(0, Math.floor(((event.clientX - rect.left) / Math.max(1, rect.width)) * columns)));
                  const day = week[segment.startCol + offset];
                  if (day) pickMobileDay(day);
                }
              } as const;
              const lineHit = "relative block h-1 cursor-pointer after:absolute after:-inset-y-1.5 after:inset-x-0 after:content-[''] sm:hidden";
              const holiday = holidayById.get(segment.id);
              if (holiday) {
                const paint = holidayPaint(holiday.kind, theme);
                return (
                  <div key={segment.id} className={`relative min-w-0 ${inset}`} style={place}>
                    <span {...lineProps} className={`${lineHit} rounded-full`} style={{ background: paint.strong ? paint.border : "var(--border)" }} />
                    <div className="hidden sm:block">
                      <HolidayChip holiday={holiday} theme={theme} />
                    </div>
                  </div>
                );
              }
              const bar = barById.get(segment.id);
              if (!bar) return null;
              // Sul telefono solo gli eventi su più giorni disegnano una barra orizzontale (i singoli compaiono nei pallini).
              const multiDayBar = bar.startDay < bar.endDay;
              return (
                <div key={segment.id} className={`relative min-w-0 ${inset} ${multiDayBar ? "" : "hidden sm:block"}`} style={place}>
                  <span
                    {...lineProps}
                    className={`${lineHit} ${segment.continuesBefore ? "" : "rounded-l-full"} ${segment.continuesAfter ? "" : "rounded-r-full"}`}
                    style={{ background: paintOf(bar.item, handlers.subjects).color }}
                  />
                  <div className="hidden sm:block">
                    <EventBar
                      item={bar.item}
                      handlers={handlers}
                      roundStart={!segment.continuesBefore}
                      roundEnd={!segment.continuesAfter}
                      onDragStart={(event) => {
                        // Giorno preso: la colonna sotto il puntatore, contata dal primo giorno dell'evento.
                        const rect = event.currentTarget.getBoundingClientRect();
                        const columns = segment.endCol - segment.startCol + 1;
                        const offsetColumn = Math.min(columns - 1, Math.max(0, Math.floor(((event.clientX - rect.left) / rect.width) * columns)));
                        const grabbedDay = addYmdDays(row.weekStart, segment.startCol + offsetColumn);
                        startDrag(event, bar.item.occurrenceKey, Math.max(0, daysInclusive(bar.startDay, grabbedDay) - 1));
                      }}
                    />
                  </div>
                </div>
              );
            })}

            {/* voci del giorno sotto le barre (dal tablet in su) */}
            {week.map((day, column) => {
              const key = day.toISOString();
              const items: ReactNode[] = [
                ...exams
                  .filter((exam) => isSameDay(parseISO(exam.date), day))
                  .map((exam) => <ExamChip key={exam.id} exam={exam} subjects={handlers.subjects} onOpen={handlers.onOpenExam} />),
                ...timed
                  .filter((item) => isSameDay(parseISO(item.start), day))
                  .map((item) => (
                    <MonthEvent
                      key={item.occurrenceKey}
                      item={item}
                      handlers={handlers}
                      onDragStart={(event) => {
                        startDrag(event, item.occurrenceKey);
                        handlers.onPreviewHide();
                      }}
                    />
                  )),
                ...tasks
                  .filter((task) => task.dueDate && isSameDay(parseISO(task.dueDate), day))
                  .map((task) => <TaskChip key={task.id} task={task} handlers={handlers} />)
              ];
              const hidden = Math.max(0, items.length - budget) + row.hidden[column];
              return (
                <div
                  key={`items-${key}`}
                  role="presentation"
                  {...dayTarget(day, key)}
                  className="hidden min-w-0 cursor-copy content-start gap-0.5 px-1 pb-1 sm:grid sm:grid-cols-[minmax(0,1fr)] sm:px-1.5 sm:pb-1.5"
                  style={{ gridColumn: column + 1, gridRow: itemsRow }}
                >
                  {items.slice(0, budget)}
                  {hidden > 0 ? (
                    <button
                      type="button"
                      onClick={(event) => {
                        event.stopPropagation();
                        onPickDay(day);
                      }}
                      className="flex min-h-11 items-center px-1 text-left text-[11px] font-black text-[var(--muted)] hover:text-[var(--text)]"
                      title={CALENDAR_VIEW_TEXT.moreItemsAria(hidden, format(day, "EEEE d MMMM", { locale: it }))}
                    >
                      {CALENDAR_VIEW_TEXT.moreItems(hidden)}
                    </button>
                  ) : null}
                </div>
              );
            })}
          </div>
        );
      })}

      {/* Legenda compatta su mobile (solo quando ci sono tipologie/origini multiple). */}
      {hasExams || hasGcal || hasGtask ? (
        <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 px-1 text-[11px] font-bold text-[var(--muted)] sm:hidden">
          {hasExams ? (
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: examDot }} />
              Esami
            </span>
          ) : null}
          <span className="inline-flex items-center gap-1.5">
            <span aria-hidden="true" className="h-2 w-2 rounded-full" style={{ background: taskDot }} />
            Attività
          </span>
          {hasGcal ? (
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-1.5 w-3 rounded-full bg-[#4285F4]" />
              Google Cal
            </span>
          ) : null}
          {hasGtask ? (
            <span className="inline-flex items-center gap-1.5">
              <span aria-hidden="true" className="h-2 w-2 rounded-full border border-[#1A73E8]" />
              G Tasks
            </span>
          ) : null}
        </div>
      ) : null}

      {/* Riepilogo interattivo del giorno selezionato (solo mobile): elimina lo spazio vuoto sotto il mese. */}
      <section
        aria-label={capitalizeFirst(format(activeDay, "EEEE d MMMM yyyy", { locale: it }))}
        className="mt-3 rounded-[18px] border border-[var(--border)] bg-[var(--surface-soft)] p-3 sm:hidden"
      >
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div className="min-w-0">
            <h4 className={`truncate text-sm font-black ${isSameDay(activeDay, now) ? "text-[var(--accent-ink)]" : ""}`}>
              {capitalizeFirst(format(activeDay, "EEEE d MMMM", { locale: it }))}
            </h4>
            <p className="text-[11px] font-bold text-[var(--muted)]">
              {selectedCount === 0 ? "Nessun impegno" : selectedCount === 1 ? "1 impegno" : `${selectedCount} impegni`}
              {doneCount > 0 ? ` · ${doneCount} completat${doneCount === 1 ? "o" : "i"}` : ""}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => onPickDay(activeDay)}
              className="motion-safe inline-flex min-h-9 items-center gap-1 rounded-full bg-[var(--surface-strong)] px-3 text-xs font-black hover:bg-[var(--surface)]"
            >
              Apri
              <Icon name="ChevronRight" className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => handlers.onCreate(defaultStartFor(activeDay))}
              aria-label={CALENDAR_VIEW_TEXT.addOn(format(activeDay, "d MMMM", { locale: it }))}
              className="motion-safe grid h-9 w-9 place-items-center rounded-full bg-[var(--accent)] text-[#10131d]"
            >
              <Icon name="Plus" className="h-4 w-4" />
            </button>
          </div>
        </div>

        {selectedHolidays.length ? (
          <div className="mb-2 flex flex-wrap gap-1">
            {selectedHolidays.map((holiday) => (
              <HolidayChip key={holidayId(holiday)} holiday={holiday} theme={theme} />
            ))}
          </div>
        ) : null}

        {selectedCount === 0 ? (
          <p className="rounded-[12px] border border-dashed border-[var(--border)] px-3 py-2.5 text-center text-xs font-bold text-[var(--faint)]">
            Giorno libero. Tocca + per aggiungere un evento o un&apos;attività.
          </p>
        ) : (
          <div className="grid grid-cols-1 gap-1.5">
            {selectedExams.map((exam) => (
              <ExamChip key={exam.id} exam={exam} subjects={handlers.subjects} onOpen={handlers.onOpenExam} roomy />
            ))}
            {selectedTimed.map((item) => (
              <EventRow key={item.occurrenceKey} item={item} handlers={handlers} listDay={selectedYmd} />
            ))}
            {activeBars.map((bar) => (
              <EventBar key={bar.id} item={bar.item} handlers={handlers} showOrigin className="min-h-9 rounded-[10px] px-2.5 text-xs" />
            ))}
            {activeTasks.map((task) => (
              <TaskChip key={task.id} task={task} handlers={handlers} roomy />
            ))}
            {doneCount > 0 ? (
              <div className="pt-0.5">
                <button
                  type="button"
                  aria-expanded={showDone}
                  onClick={() => setShowDone((open) => !open)}
                  className="inline-flex min-h-9 items-center gap-1.5 rounded-full px-2 text-xs font-black text-[var(--muted)] hover:text-[var(--text)]"
                >
                  <Icon name={showDone ? "ChevronDown" : "ChevronRight"} className="h-3.5 w-3.5" />
                  {showDone ? "Nascondi completati" : `Mostra completati (${doneCount})`}
                </button>
                {showDone ? (
                  <div className="mt-1 grid grid-cols-1 gap-1.5">
                    {doneBars.map((bar) => (
                      <EventBar key={bar.id} item={bar.item} handlers={handlers} showOrigin className="min-h-9 rounded-[10px] px-2.5 text-xs" />
                    ))}
                    {doneTasks.map((task) => (
                      <TaskChip key={task.id} task={task} handlers={handlers} roomy />
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </section>
    </div>
  );
}

/** Evento con orario nella cella del giorno: pallino del colore, ora d'inizio, titolo. */
function MonthEvent({
  item,
  handlers,
  onDragStart
}: {
  item: CalendarOccurrence;
  handlers: Handlers;
  onDragStart: (event: ReactDragEvent<HTMLButtonElement>) => void;
}) {
  const paint = useEventPaint()(item, handlers.subjects);
  const occasion = occasionText(item);
  return (
    <button
      type="button"
      draggable={canDrag(item)}
      onDragStart={(event) => {
        if (!canDrag(item)) {
          event.preventDefault();
          return;
        }
        onDragStart(event);
      }}
      onClick={(event) => {
        event.stopPropagation();
        editOccurrence(handlers, item);
      }}
      onMouseEnter={(event) => handlers.onPreviewEvent(item, pointerPoint(event))}
      onMouseMove={(event) => handlers.onPreviewMove(pointerPoint(event))}
      onMouseLeave={handlers.onPreviewHide}
      className={`flex min-w-0 items-center gap-1 rounded-[8px] px-1 py-0.5 text-left text-[11px] font-bold hover:bg-[var(--surface-strong)] ${
        item.status === "done" ? "opacity-75" : ""
      } ${sharedOutlineClass(item)}`}
      style={sharedOutline(item)}
      title={`${timeLabel(item.start)} · ${item.title}${occasion ? ` · ${occasion}` : ""}`}
    >
      {/* Icona della tipologia nel suo colore (al posto del pallino). */}
      <span className="grid shrink-0 grid-cols-1 place-items-center" style={{ color: paint.style.border }}>
        <TypeIcon paint={paint} />
      </span>
      {item.sharedFrom ? <SharedMark origin={item.sharedFrom} compact /> : null}
      {/* Sotto lg l'orario lascerebbe al titolo una lettera: resta nel nome accessibile e nell'anteprima. */}
      <span className="sr-only shrink-0 tabular-nums text-[var(--muted)] lg:not-sr-only">
        {timeLabel(item.start)}
        <span className="sr-only">, </span>
      </span>
      <span className="min-w-0 truncate">{item.title}</span>
    </button>
  );
}
