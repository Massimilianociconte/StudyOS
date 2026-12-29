import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState
} from "react";
import { useShallow } from "zustand/react/shallow";
import {
  addDays,
  addMonths,
  addWeeks,
  eachDayOfInterval,
  endOfMonth,
  endOfWeek,
  format,
  isBefore,
  parseISO,
  startOfDay,
  startOfMonth,
  startOfWeek
} from "date-fns";
import { it } from "date-fns/locale";
import { compareDayTasks } from "../lib/calendarTaskOrder";
import { selectPreferences, useStudyStore } from "../store/useStudyStore";
import { confirmDialog } from "../components/ConfirmDialog";
import { sharedOfTypes, useSharedStore } from "../store/useSharedStore";
import { originOf, ownerColor, safeCssColor, sharedKey, ShareUserError, type SharedEntity } from "../lib/sharing";
import { createId } from "../lib/id";
import { groupNamesOf, useGroupExamStore } from "../store/useGroupExamStore";
import { GROUP_EXAM_TEXT } from "../lib/labels/groupExams";
import { groupExamEvents, sessionIdOfEventId, type GroupExamCalendarMode } from "../lib/groupExamCalendar";
import { sessionDraftFromEvent, type SessionDraft } from "../lib/groupExamForm";
import type { CalendarEvent, EventOccasion, Exam, OccasionKind, Subject } from "../types";
import {
  Button,
  EmptyState,
  HelpTip,
  IconButton,
  PageActions,
  Panel,
  SectionTitle,
  Segmented,
  Tag,
  type PageAction
} from "../components/ui";
import { Icon } from "../components/Icon";
import { SEMESTER_LABEL, SEMESTER_TONE, subjectSemester } from "../lib/semesters";
import { CalendarTransfer, transferMenuItem, type CalendarTransferHandle } from "../components/CalendarTransfer";
import { takeCalendarTransfer } from "../lib/calendarJump";
import { TaskEditorModal } from "../components/TaskEditorModal";
import { EventEditor } from "../components/calendar/EventEditor";
import { ScopeChoice } from "../components/calendar/ScopeChoice";
import { OccasionForm } from "../components/calendar/OccasionForm";
import type { CreateType } from "../components/calendar/CreateTypeSwitch";
import { VacationForm } from "../components/calendar/VacationForm";
import { TypeColorsDrawer } from "../components/calendar/TypeColorsDrawer";
import { sanitizeTypeColorOverrides } from "../lib/eventColors";
import { draftFromEvent, editorFormFor, initialColorCustom, newEventDraft, recipientEventUpdate, rowHasOwnContent, scopeOptions, type EventDraft, type ScopeOption } from "../lib/eventEditor";
import { draggedTimes, occurrenceEditCalls, scopeImpact, seriesMovePatch, seriesSpan, userRuleChange, weekdayShift, type ScopeImpact } from "../lib/occurrenceEdit";
import {
  newOccasionDraft,
  newVacationDraft,
  occasionChanges,
  occasionDraftFromEvent,
  occasionFields,
  occasionStartYear,
  vacationChanges,
  vacationDraftFromEvent,
  vacationFields
} from "../lib/occasionForms";
import { findOccurrence, occurrenceTarget, shownDayOf } from "../lib/occurrenceLookup";
import { applyRepeatFields, familyLastDate, isOccurrenceRow, normalizeRepeat, type OccurrenceScope } from "../lib/repeat";
import { civilDateOf, deviceTimeZone, isCivilDate, isValidTimeZone, parseCivil } from "../lib/tz";
import { daysUntil, shortDate, subjectColor, subjectName } from "../lib/selectors";
import { expandEvents } from "../lib/recurrence";
import { EXAM_STATUS_LABEL, REPEAT_PICKER_TEXT, capitalizeFirst } from "../lib/labels";
import {
  CALENDAR_HELP,
  CALENDAR_TEXT,
  CALENDAR_VIEW_TEXT,
  EVENT_EDITOR_TEXT,
  SCOPE_TEXT,
  TYPE_COLORS_TEXT
} from "../lib/labels/calendar";
import { GCAL_TEXT } from "../lib/labels/googleCalendar";
import { SHARE_TEXT } from "../lib/labels/sharing";
import { isNullableString, oneOf, useUiState, writeUiState } from "../lib/uiState";
import { goToView, useLinkedUiState } from "../hooks/useLinkedUiState";
import { CourseIcon } from "../components/CourseIcon";
import { BarbExamImport } from "../components/BarbExamImport";
import { EXAMS_TEXT, OFFICIAL_EXAMS_ADD_LABEL } from "../lib/labels/exams";
import { EXAMS_NEW_KEY, calendarExamRefFor, examPrefillFromEvent, examTimeLabel, hasExamOn } from "../lib/calendarExams";
import { isDateToDecide } from "../lib/examOutcome";
import { BARB_DATASET } from "../data/university/barb.dataset";
import { resolveBarbCourse } from "../lib/university/examSessions";
import { cloudConfigured } from "../lib/cloudSyncState";
import {
  STORED_CALENDAR_MODES,
  dayForNewEvent,
  filterCalendarItems,
  hasItemsInRange,
  isCalendarSummary,
  resolveCalendarMode,
  resolveSubjectFilters,
  subjectFilterValue,
  subjectCalendarSummary,
  subjectJumpDay,
  type CalendarViewId,
  type SubjectCalendarSummary
} from "../lib/calendarFilter";
import { Agenda } from "../components/calendar/Agenda";
import { CalendarHoverPreview } from "../components/calendar/CalendarHoverPreview";
import { CalendarFilterRow } from "../components/calendar/CalendarFilters";
import { UndatedTasksDrawer } from "../components/calendar/UndatedTasks";
import { holidaysInRange } from "../lib/holidays";
import { undatedDueDate, undatedTasks } from "../lib/calendarRender";
import { todayYmd } from "../lib/datePicker";
import { DayList } from "../components/calendar/DayList";
import { MonthGrid } from "../components/calendar/MonthGrid";
import { TimeGrid } from "../components/calendar/TimeGrid";
import { NARROW_QUERY, PHONE_QUERY, defaultStartFor, eventOrigin, useMediaQuery, type CalendarSourceKind } from "../components/calendar/shared";
import type {
  CalendarOccurrence,
  CalendarPreviewState,
  Handlers,
  SharedCalendarEvent,
  ShownEvent,
  Subjects
} from "../components/calendar/types";

// Pannello Condividi (e CloudPanel con supabase-js) caricato solo quando si apre dal menu.
const loadShareDrawer = () => import("../components/ShareDrawer");
const ShareDrawer = lazy(() => loadShareDrawer().then((module) => ({ default: module.ShareDrawer })));
// Riquadro degli appelli del gruppo: caricato solo quando se ne apre uno.
const GroupExamDrawer = lazy(() => import("../components/groupExams/GroupExamDrawer"));
// Pannello opzionale Google Calendar: caricato solo quando l'utente lo apre dal menu.
const GoogleCalendarDrawer = lazy(() =>
  import("../components/GoogleCalendarDrawer").then((module) => ({ default: module.GoogleCalendarDrawer }))
);

type StoredCalendarMode = (typeof STORED_CALENDAR_MODES)[number];

/** Calendario di un'altra persona in cui posso aggiungere eventi, con le sue materie condivise. */
interface WritableCalendar {
  ownerId: string;
  name: string;
  subjects: { id: string; name: string; color: string }[];
  /** Ogni condivisione con "Può modificare" è limitata ad alcune materie: l'evento ne deve avere una. */
  subjectRequired: boolean;
}

/**
 * Evento di un'altra persona come lo usa il calendario. Sono dati di altri: senza titolo e orari
 * validi non si mostra, i testi e le liste mancanti diventano vuoti (niente errori nella vista).
 */
const sharedCalendarEvent = (entity: SharedEntity): CalendarEvent | null => {
  const { title, start, end } = entity;
  if (typeof title !== "string" || typeof start !== "string" || typeof end !== "string") return null;
  if (Number.isNaN(Date.parse(start)) || Number.isNaN(Date.parse(end))) return null;
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  const strings = (value: unknown) => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);
  const event = entity as unknown as CalendarEvent;
  return {
    ...event,
    description: text(entity.description),
    notes: text(entity.notes),
    // Colore scelto da un'altra persona: solo esadecimale (mai un url() da scaricare); se manca, quello di riserva.
    color: safeCssColor(entity.color),
    tags: strings(entity.tags),
    links: strings(entity.links),
    checklist: Array.isArray(entity.checklist) ? event.checklist : [],
    attachmentIds: strings(entity.attachmentIds)
  };
};

/** Errore di una scrittura sui dati altrui: il testo dello store (già in italiano) o quello di riserva. */
const sharedFailure = (cause: unknown, fallback: string) => (cause instanceof ShareUserError ? cause.message : fallback);

// Quattro viste nel selettore; gli id restano quelli salvati in "calendar.mode". I riepiloghi
// ("exam", "semester") si aprono dal menu "Altre azioni"; la vecchia "Giornata di studio" ("focus")
// è l'opzione "Solo 8–19, ore grandi" di Giorno (vedi resolveCalendarMode).
const modes: { id: CalendarViewId; label: string; title: string }[] = [
  { id: "day", label: "Giorno", title: "Un giorno, ora per ora" },
  { id: "week", label: "Settimana", title: "Sette giorni con gli orari (sul telefono, un elenco giorno per giorno)" },
  { id: "month", label: "Mese", title: "Tutto il mese, un riquadro per giorno" },
  { id: "agenda", label: "Agenda", title: "Elenco di eventi, scadenze ed esami delle prossime due settimane" }
];

/** Titolo accorciato per le conferme. */
const shortTitle = (title: string) => (title.length > 80 ? `${title.slice(0, 77)}…` : title);
const firstName = (name: string) => name.trim().split(/\s+/)[0] || name;
/** «Appelli dei gruppi» nel menu: ogni tocco passa al modo successivo. */
const NEXT_GROUP_EXAM_MODE: Record<GroupExamCalendarMode, GroupExamCalendarMode> = { all: "subjects", subjects: "off", off: "all" };

/** Campi per un evento nuovo dal modulo: niente campi vuoti in più; il fuso è quello del dispositivo. */
const newEventFields = (patch: Partial<CalendarEvent>) => {
  const { allDay, reminders, repeat, location, ...rest } = patch;
  return {
    ...rest,
    title: patch.title ?? "",
    start: patch.start ?? "",
    end: patch.end ?? "",
    ...(allDay ? { allDay: true } : {}),
    ...(reminders?.length ? { reminders } : {}),
    ...(repeat ? { repeat } : {}),
    ...(location ? { location } : {}),
    timeZone: deviceTimeZone()
  };
};

const supportsHoverPreview = () => typeof window !== "undefined" && window.matchMedia("(hover: hover) and (pointer: fine)").matches;

export function CalendarView() {
  // Valori salvati di prima ancora validi: "focus" diventa Giorno con "Solo 8–19", "exam" e
  // "semester" sono i riepiloghi del menu.
  const [storedMode, setMode] = useUiState<StoredCalendarMode>("calendar.mode", "week", { validate: oneOf(...STORED_CALENDAR_MODES) });
  const [storedDayFocus, setDayFocus] = useUiState<boolean>("calendar.dayFocus", false, { validate: (value) => typeof value === "boolean" });
  const { mode, dayFocus } = resolveCalendarMode(storedMode, storedDayFocus);
  // Sotto 768 px "Solo 8–19" va in «Altre azioni» («Festività» resta nella riga dei filtri); sotto
  // 640 px (dove c'è il + fisso in basso) si crea solo da lì. Stesse preferenze salvate; sul computer
  // non cambia nulla.
  const narrow = useMediaQuery(NARROW_QUERY);
  const phone = useMediaQuery(PHONE_QUERY);
  useEffect(() => {
    if (storedMode !== "focus") return;
    setDayFocus(true);
    setMode("day");
  }, [storedMode, setDayFocus, setMode]);
  // Vista da cui si è aperto un riepilogo: "Torna al calendario" riporta lì.
  const returnMode = useRef<CalendarViewId>("week");
  const openSummary = (summary: "exam" | "semester") => {
    if (!isCalendarSummary(mode)) returnMode.current = mode;
    setMode(summary);
  };
  // Data visualizzata e dettaglio aperto restano dopo un refresh della scheda. Altre schermate (la
  // ricerca) li scrivono e portano qui: con il Calendario già aperto si applicano senza rimontarlo.
  const [cursorIso, setCursorIso] = useLinkedUiState("calendar.cursor", () => new Date().toISOString(), {
    scope: "tab",
    validate: (value) => typeof value === "string" && !Number.isNaN(Date.parse(value))
  });
  const cursor = useMemo(() => new Date(cursorIso), [cursorIso]);
  const setCursor = useCallback(
    (next: Date | ((current: Date) => Date)) => setCursorIso((iso) => (typeof next === "function" ? next(new Date(iso)) : next).toISOString()),
    [setCursorIso]
  );
  const [editingEventId, setEditingEventId] = useLinkedUiState<string | null>("calendar.editingEvent", null, { scope: "tab", validate: isNullableString });
  // Giorno dell'occorrenza aperta di una serie (YYYY-MM-DD): con l'id la ritrova anche dopo un refresh.
  const [editingDate, setEditingDate] = useLinkedUiState<string | null>("calendar.editingDate", null, {
    scope: "tab",
    validate: (value): value is string | null => value === null || isCivilDate(value)
  });
  const closeEventEditor = () => {
    setEditingEventId(null);
    setEditingDate(null);
    setFullForm(null);
  };
  // Scelta "Solo questo · Questo e i successivi · Tutti" in attesa di risposta.
  const [scopeRequest, setScopeRequest] = useState<{ heading: string; options: ScopeOption[]; danger: boolean; resolve: (scope: OccurrenceScope | null) => void } | null>(null);
  const askScope = (heading: string, options: ScopeOption[], danger = false) =>
    new Promise<OccurrenceScope | null>((resolve) => setScopeRequest({ heading, options, danger, resolve }));
  const answerScope = (scope: OccurrenceScope | null) => {
    scopeRequest?.resolve(scope);
    setScopeRequest(null);
  };
  const [editingTaskId, setEditingTaskId] = useLinkedUiState<string | null>("calendar.editingTask", null, { scope: "tab", validate: isNullableString });
  const [barbImportOpen, setBarbImportOpen] = useState(false);
  // `draft` / `occasion`: dal modulo semplice ("Modulo completo"), con ciò che si era già scritto.
  // `swap`: il pannello prende il posto di un altro (cambio di tipo, «Modulo completo») e compare già al
  // suo posto, senza animazione: sembra lo stesso pannello che cambia contenuto.
  const [creator, setCreator] = useState<{ at: Date; kind: "event" | "task"; subjectId?: string; draft?: EventDraft; occasion?: EventOccasion; swap?: boolean } | null>(null);
  // Percorsi semplici nuovi: ricorrenza (compleanno, anniversario…) o vacanza.
  const [simpleNew, setSimpleNew] = useState<({ form: "occasion"; kind?: OccasionKind; name?: string } | { form: "vacation"; title?: string }) & { swap?: boolean } | null>(null);
  // Ricorrenza o vacanza aperta nel modulo completo, con le modifiche fatte nel modulo semplice.
  const [fullForm, setFullForm] = useState<{ id: string; draft: EventDraft } | null>(null);
  const [typeColorsOpen, setTypeColorsOpen] = useState(false);
  const [preview, setPreview] = useState<CalendarPreviewState | null>(null);
  const [sharePhase, setSharePhase] = useState<"idle" | "loading" | "open">("idle");
  const transfer = useRef<CalendarTransferHandle>(null);
  const [gcalOpen, setGcalOpen] = useState(false);
  // Richiesta dalla Home («Importa da Google o Apple»): letta una volta sola, solo quando la guida è
  // montata (prima la vista può mostrare il caricamento). Il ref regge il doppio effetto di StrictMode.
  const transferJumped = useRef(false);
  useEffect(() => {
    if (transferJumped.current || !transfer.current) return;
    transferJumped.current = true;
    const direction = takeCalendarTransfer();
    if (direction) transfer.current.open(direction);
  });
  const {
    events,
    subjects,
    exams,
    tasks,
    loading,
    locked,
    updateEvent,
    addEvent,
    deleteEvent,
    editOccurrence,
    deleteOccurrence,
    addTask,
    updateTask,
    toggleTask,
    deleteTask,
    setActiveView,
    preferences,
    updatePreferences
  } = useStudyStore(
    useShallow((state) => ({
      events: state.events,
      subjects: state.subjects,
      exams: state.exams,
      tasks: state.tasks,
      loading: state.loading,
      locked: state.locked,
      updateEvent: state.updateEvent,
      addEvent: state.addEvent,
      deleteEvent: state.deleteEvent,
      editOccurrence: state.editOccurrence,
      deleteOccurrence: state.deleteOccurrence,
      addTask: state.addTask,
      updateTask: state.updateTask,
      toggleTask: state.toggleTask,
      deleteTask: state.deleteTask,
      setActiveView: state.setActiveView,
      preferences: state.preferences,
      updatePreferences: state.updatePreferences
    }))
  );
  const examPlans = useStudyStore((state) => state.examPlans);
  const { groupSessions, examGroups } = useGroupExamStore(useShallow((state) => ({ groupSessions: state.sessions, examGroups: state.groups })));
  const [groupExamMode, setGroupExamMode] = useUiState<GroupExamCalendarMode>("calendar.groupExams", "all", {
    scope: "device",
    validate: oneOf("all", "subjects", "off")
  });
  // Appello del gruppo aperto nel riquadro: uno esistente, o uno nuovo da un mio evento d'esame.
  const [groupExamTarget, setGroupExamTarget] = useState<{ key: number; sessionId: string | null; fromEventId?: string; draft?: SessionDraft } | null>(null);
  // "Colori delle tipologie" (preferenza sincronizzata: ripulita prima dell'uso).
  const typeOverrides = useMemo(() => sanitizeTypeColorOverrides(selectPreferences({ preferences }).eventTypeColors), [preferences]);
  // Appelli ufficiali UNIMI di BARB: solo con «Corso di laurea» acceso in Impostazioni.
  const showBarb = selectPreferences({ preferences }).showBarb;
  // Filtro per materia: nessuna (tutte), una o più. Valgono solo le materie che esistono e non sono
  // archiviate; gli id non più validi si tolgono, ma solo a dati caricati (prima l'elenco è vuoto).
  // Si salva come testo con gli id separati da virgola: il valore di prima (un id) vale ancora.
  const [storedSubject, setStoredSubject] = useLinkedUiState<string | null>("calendar.subject", null, { scope: "tab", validate: isNullableString });
  const subjectFilters = useMemo(() => resolveSubjectFilters(storedSubject, subjects), [storedSubject, subjects]);
  const setSubjectFilters = (ids: readonly string[]) => setStoredSubject(subjectFilterValue(ids));
  const filterSubjects = subjectFilters.map((id) => subjects.find((subject) => subject.id === id)).filter((subject): subject is Subject => Boolean(subject));
  const filterValue = subjectFilterValue(subjectFilters);
  useEffect(() => {
    if (storedSubject !== filterValue && !loading && !locked) setStoredSubject(filterValue);
  }, [storedSubject, filterValue, loading, locked, setStoredSubject]);
  /** Con una sola materia scelta, un evento o un'attività nuovi nascono già legati a quella (altrimenti sparirebbero dalla vista). */
  const prefillSubject = subjectFilters.length === 1 ? subjectFilters[0] : undefined;
  const openCreator = (at: Date, kind: "event" | "task" = "event") => setCreator({ at, kind, subjectId: prefillSubject });
  // «Aggiungi → Evento» (in alto, il «+» del telefono, la Home) porta qui con il modulo da aprire: lo
  // stesso di «Nuovo evento». Una volta sola: la chiave si svuota subito, un refresh non lo riapre.
  const [createRequest, setCreateRequest] = useLinkedUiState<"event" | null>("calendar.create", null, {
    scope: "tab",
    validate: (value) => value === null || value === "event"
  });
  useEffect(() => {
    if (!createRequest || loading || locked) return;
    setCreateRequest(null);
    setSimpleNew(null);
    openCreator(defaultStartFor(startOfDay(new Date())));
    // openCreator legge solo la materia filtrata di questo disegno.
  }, [createRequest, loading, locked, setCreateRequest]);
  /**
   * «Cosa vuoi aggiungere» in cima ai moduli di creazione: si passa da un modulo all'altro con il titolo
   * già scritto. Evento e attività sono il modulo completo; ricorrenza e vacanza i loro percorsi semplici.
   */
  const switchCreateType = (type: CreateType, title: string, at?: Date) => {
    if (type === "occasion" || type === "vacation") {
      setCreator(null);
      setSimpleNew(type === "occasion" ? { form: "occasion", name: title, swap: true } : { form: "vacation", title, swap: true });
      return;
    }
    setSimpleNew(null);
    const start = at ?? defaultStartFor(dayForNewEvent(range.from, range.to));
    const draft = title ? { ...newEventDraft({ start: defaultStartFor(start), subjectId: prefillSubject ?? "", ...ownColorContext(prefillSubject) }), title } : undefined;
    setCreator({ at: start, kind: type, subjectId: prefillSubject, draft, swap: true });
  };
  const openExam = (id: string) => {
    writeUiState("exams.editing", id, "tab");
    setActiveView("exams");
  };
  /**
   * «Segui come esame» per un mio evento «Esame» (anche un appello importato): apre «Aggiungi esame»
   * in Esami già compilato (chiave `exams.new`, come dalla Home). Niente se quella materia ha già un
   * esame in quel giorno.
   */
  // «Condividi con il gruppo»: mio evento d'esame singolo, non ancora collegato a un appello.
  const shareToGroupFor = (item: CalendarEvent) => {
    if (!examGroups.length || item.category !== "exam" || normalizeRepeat(item) || examPlans.some((plan) => plan.linkedEventId === item.id)) return undefined;
    return () => {
      closeEventEditor();
      setGroupExamTarget({ key: Date.now(), sessionId: null, fromEventId: item.id, draft: sessionDraftFromEvent(item, subjects) });
    };
  };
  const trackExamFor = (item: CalendarEvent & { occurrenceDate?: string }) => {
    if (item.category !== "exam" || hasExamOn(exams, examPrefillFromEvent(item, subjects))) return undefined;
    return () => {
      const ref = calendarExamRefFor(useStudyStore.getState().events, item);
      if (!ref) return;
      closeEventEditor();
      goToView("exams", [[EXAMS_NEW_KEY, ref, "tab"]]);
    };
  };
  const openShare = () => {
    if (sharePhase !== "idle") return;
    setSharePhase("loading");
    loadShareDrawer().then(
      () => setSharePhase("open"),
      () => {
        setSharePhase("idle");
        setNotice(SHARE_TEXT.loadFailed);
      }
    );
  };
  const { sharedItems, received, labels, hiddenOwners } = useSharedStore(
    useShallow((state) => ({ sharedItems: state.items, received: state.received, labels: state.labels, hiddenOwners: state.hiddenOwners }))
  );
  const [editingSharedKey, setEditingSharedKey] = useUiState<string | null>("calendar.editingShared", null, { scope: "tab", validate: isNullableString });
  // Avviso sopra il calendario: spostamento non riuscito, evento altrui non più condiviso.
  const [notice, setNotice] = useState("");
  // Bozza non salvata nell'editor di un evento altrui: se la condivisione sparisce, lo si dice.
  const sharedDraftDirty = useRef(false);
  // Persone viste tra chi mi condivide il calendario, in questa sessione della vista.
  const seenOwners = useRef(new Set<string>());
  const closeSharedEditor = () => {
    sharedDraftDirty.current = false;
    setEditingSharedKey(null);
  };
  const sharedEvents = useMemo<SharedCalendarEvent[]>(
    () =>
      sharedOfTypes({ items: sharedItems, hiddenOwners }, ["calendarEvent"]).flatMap((entry) => {
        const event = sharedCalendarEvent(entry.entity);
        return event ? [{ ...event, sharedFrom: originOf(received, entry, labels) }] : [];
      }),
    [sharedItems, hiddenOwners, received, labels]
  );
  const editingShared = editingSharedKey
    ? sharedEvents.find((event) => sharedKey(event.sharedFrom.ownerId, "calendarEvent", event.id) === editingSharedKey) ?? null
    : null;
  /** Persone che condividono calendario o appelli con me (per il filtro). */
  const calendarOwners = useMemo(() => {
    const owners = new Map<string, string>();
    for (const grant of received) {
      if (grant.scope === "calendar" || grant.scope === "barb_exams") owners.set(grant.ownerId, grant.ownerName || "Un'altra persona");
    }
    return [...owners.entries()].map(([id, name]) => ({ id, name }));
  }, [received]);
  // L'evento altrui aperto si chiude quando quella persona non mi condivide più né calendario né appelli.
  // Non basta che manchi l'evento: col vault i dati altrui sono solo in memoria e, dopo un refresh,
  // arrivano dal server poco dopo. Per lo stesso motivo un elenco ancora vuoto non chiude nulla,
  // a meno che quella persona non ci fosse già prima.
  useEffect(() => {
    for (const owner of calendarOwners) seenOwners.current.add(owner.id);
    if (!editingSharedKey) return;
    const ownerId = editingSharedKey.slice(0, editingSharedKey.indexOf(":"));
    if (calendarOwners.some((owner) => owner.id === ownerId)) return;
    if (!received.length && !seenOwners.current.has(ownerId)) return;
    if (sharedDraftDirty.current) setNotice(EVENT_EDITOR_TEXT.sharedGoneDraft);
    closeSharedEditor();
  }, [calendarOwners, received, editingSharedKey]);
  // L'avviso riguarda la vista in cui è nato: cambiando vista sparisce.
  useEffect(() => setNotice(""), [mode]);
  /** Calendari altrui in cui posso aggiungere eventi ("Nel calendario di"), con le sole materie del proprietario. */
  const writableCalendars = useMemo(() => {
    const result = new Map<string, WritableCalendar>();
    for (const grant of received) {
      if (grant.scope !== "calendar" || grant.permission !== "edit") continue;
      const ownLabels = labels.filter((label) => label.ownerId === grant.ownerId && (!grant.subjectIds.length || grant.subjectIds.includes(label.id)));
      const current = result.get(grant.ownerId);
      const subjectsOf = [...(current?.subjects ?? []), ...ownLabels.map(({ id, name, color }) => ({ id, name, color: safeCssColor(color) }))];
      result.set(grant.ownerId, {
        ownerId: grant.ownerId,
        name: grant.ownerName || "Un'altra persona",
        subjects: subjectsOf.filter((subject, index) => subjectsOf.findIndex((other) => other.id === subject.id) === index),
        subjectRequired: (current?.subjectRequired ?? true) && grant.subjectIds.length > 0
      });
    }
    return [...result.values()];
  }, [received, labels]);
  const calendarTasks = useMemo(() => tasks.filter((task) => task.dueDate && !task.archived && task.status !== "archived").sort(compareDayTasks), [tasks]);
  // Festività italiane: calcolate per il periodo visibile, mai salvate né esportate; non contano negli
  // stati vuoti e il filtro per materia non le tocca. "Festività" le spegne (scelta del dispositivo).
  const [showHolidays, setShowHolidays] = useUiState<boolean>("calendar.holidays", true, {
    scope: "device",
    validate: (value) => typeof value === "boolean"
  });
  // Attività senza data ("Senza data · N", in ogni vista), con lo stesso filtro per materia.
  const [undatedOpen, setUndatedOpen] = useState(false);
  const undated = useMemo(() => filterCalendarItems({ tasks: undatedTasks(tasks) }, subjectFilters).tasks, [tasks, subjectFilters]);
  const placeUndated = (taskId: string, day: string) => {
    const dueDate = undatedDueDate(day);
    if (dueDate) void updateTask(taskId, { dueDate });
  };
  const editingEvent = editingEventId ? events.find((event) => event.id === editingEventId) ?? null : null;
  // Giorno aperto di una serie: la sua riga (se cambiato da solo) o la serie con gli orari di quel giorno.
  const editingOccurrence = useMemo(
    () => (editingEventId && editingDate ? findOccurrence(events, editingEventId, editingDate) : null),
    [events, editingEventId, editingDate]
  );
  const editingSeries = editingOccurrence
    ? events.find((event) => event.id === occurrenceTarget(editingOccurrence).seriesId && !isOccurrenceRow(event)) ?? null
    : null;
  /** Modulo dell'evento aperto: ricorrenza e vacanza hanno il loro, salvo "Modulo completo". */
  const editingForm = editingEvent && !editingDate && fullForm?.id !== editingEvent.id ? editorFormFor(editingEvent) : "event";
  const todayCivil = civilDateOf(new Date());
  const editingTask = editingTaskId ? tasks.find((task) => task.id === editingTaskId) ?? null : null;
  /** Colore della materia per il modulo (le tipologie con materia ne prendono il colore). */
  const ownColorContext = (subjectId?: string) => ({ subjectColor: subjects.find((subject) => subject.id === subjectId)?.color, overrides: typeOverrides });
  /** Bozza del modulo completo da campi già pronti (dal modulo semplice), sopra l'evento salvato se c'è. */
  const draftFromFields = (fields: Partial<CalendarEvent>, saved?: CalendarEvent) =>
    draftFromEvent({ links: [], priority: "medium", status: "planned", description: "", ...saved, ...fields } as CalendarEvent, ownColorContext(saved?.subjectId));
  const startYearOf = (event: CalendarEvent) => occasionStartYear(event);
  /** Colore scelto a mano per l'evento (per l'anteprima dei moduli semplici), se c'è. */
  const customColorOf = (event: CalendarEvent) =>
    initialColorCustom(event, ownColorContext(event.subjectId).subjectColor) ? safeCssColor(event.color) || undefined : undefined;

  const monthDays = useMemo(() => {
    const start = startOfWeek(startOfMonth(cursor), { weekStartsOn: 1 });
    const end = endOfWeek(endOfMonth(cursor), { weekStartsOn: 1 });
    return eachDayOfInterval({ start, end });
  }, [cursor]);

  const weekDays = useMemo(() => {
    const start = startOfWeek(cursor, { weekStartsOn: 1 });
    return eachDayOfInterval({ start, end: addDays(start, 6) });
  }, [cursor]);

  const range = useMemo(() => {
    if (mode === "month") return { from: monthDays[0], to: addDays(monthDays[monthDays.length - 1], 1) };
    if (mode === "week") return { from: weekDays[0], to: addDays(weekDays[6], 1) };
    if (mode === "agenda") return { from: startOfDay(cursor), to: addDays(startOfDay(cursor), 14) };
    return { from: startOfDay(cursor), to: addDays(startOfDay(cursor), 1) };
  }, [mode, cursor, monthDays, weekDays]);

  const occurrences = useMemo<CalendarOccurrence[]>(() => {
    const own = expandEvents(events, range.from, range.to);
    // Chiave con il proprietario: due persone possono avere lo stesso id (es. stesso appello importato).
    const shared = expandEvents(sharedEvents, range.from, range.to).map((item) => ({
      ...item,
      occurrenceKey: `${item.sharedFrom.ownerId}:${item.occurrenceKey}`
    }));
    // Appelli dei gruppi: eventi di sola lettura (si aprono nel loro riquadro, non si trascinano).
    const groupExams = expandEvents(
      groupExamEvents({ sessions: groupSessions, plans: examPlans, groupNames: groupNamesOf(examGroups), subjects, events, exams, mode: groupExamMode }),
      range.from,
      range.to
    ).map((item) => (item.groupExam.deleted ? { ...item, title: `${GROUP_EXAM_TEXT.deletedInGroup} · ${item.title}` } : item));
    return [...own, ...shared, ...groupExams].sort((a, b) => a.start.localeCompare(b.start));
  }, [events, sharedEvents, range, groupSessions, examPlans, examGroups, subjects, exams, groupExamMode]);

  // Filtro rapido per origine (visibile quando sono presenti eventi Google Calendar o Google Tasks).
  const [sourceFilter, setSourceFilter] = useUiState<CalendarSourceKind>("calendar.source", "all", {
    scope: "device",
    validate: oneOf("all", "native", "gcal", "gtask", "exam")
  });
  const hasGoogleSources = useMemo(() => {
    let gcal = false;
    let gtask = false;
    for (const item of events) {
      const origin = eventOrigin(item);
      if (origin === "gcal") gcal = true;
      else if (origin === "gtask") gtask = true;
      if (gcal && gtask) break;
    }
    return { gcal, gtask, any: gcal || gtask };
  }, [events]);
  const activeSource: CalendarSourceKind = hasGoogleSources.any ? sourceFilter : "all";

  // Ciò che le quattro viste mostrano, filtrato per materia e origine (senza filtro: gli stessi elenchi).
  const visible = useMemo(() => {
    const bySubject = filterCalendarItems({ occurrences, tasks: calendarTasks, exams }, subjectFilters);
    if (activeSource === "all") return bySubject;
    if (activeSource === "exam") {
      return {
        occurrences: bySubject.occurrences.filter((item) => item.category === "exam" || Boolean(item.groupExam)),
        tasks: [],
        exams: bySubject.exams
      };
    }
    if (activeSource === "gcal") {
      return { occurrences: bySubject.occurrences.filter((item) => eventOrigin(item) === "gcal"), tasks: [], exams: [] };
    }
    if (activeSource === "gtask") {
      return { occurrences: bySubject.occurrences.filter((item) => eventOrigin(item) === "gtask"), tasks: bySubject.tasks, exams: [] };
    }
    // "native": StudyOS nativi, condivisi e appelli dei gruppi (esclusi Google Calendar / Google Tasks).
    return {
      occurrences: bySubject.occurrences.filter((item) => {
        const origin = eventOrigin(item);
        return origin !== "gcal" && origin !== "gtask";
      }),
      tasks: bySubject.tasks,
      exams: bySubject.exams
    };
  }, [occurrences, calendarTasks, exams, subjectFilters, activeSource]);
  const holidays = useMemo(() => (showHolidays ? holidaysInRange(todayYmd(range.from), todayYmd(range.to)) : []), [showHolidays, range]);
  const rangeEmpty = !hasItemsInRange(visible, range.from, range.to);
  // Le righe dei giorni cambiati da soli non sono eventi in più.
  const subjectSummary = useMemo(
    () => subjectCalendarSummary({ subjects, events: events.filter((event) => !isOccurrenceRow(event)), exams, tasks }),
    [subjects, events, exams, tasks]
  );
  const addForSubject = () => openCreator(defaultStartFor(dayForNewEvent(range.from, range.to)));
  const subjectEmpty = filterSubjects.length ? (
    <SubjectEmptyNotice names={filterSubjects.map((subject) => subject.name)} onAdd={addForSubject} onClear={() => setSubjectFilters([])} />
  ) : null;

  const navigate = (direction: -1 | 1) => {
    setCursor((current) => {
      if (mode === "day") return addDays(current, direction);
      if (mode === "week") return addWeeks(current, direction);
      if (mode === "agenda") return addDays(current, direction * 14);
      return addMonths(current, direction);
    });
  };

  // Maiuscola solo all'inizio («Lunedì 9 novembre 2026», «16–22 nov 2026»): i mesi restano minuscoli.
  // Settimana nello stesso mese senza il mese ripetuto; sul telefono il giorno è abbreviato, così il
  // titolo sta su una riga e le frecce accanto non si spostano da un giorno all'altro.
  const sameMonthWeek = format(weekDays[0], "M yyyy") === format(weekDays[6], "M yyyy");
  const periodLabel = capitalizeFirst(
    mode === "month"
      ? format(cursor, "MMMM yyyy", { locale: it })
      : mode === "week"
        ? sameMonthWeek
          ? `${format(weekDays[0], "d", { locale: it })}–${format(weekDays[6], "d MMM yyyy", { locale: it })}`
          : `${format(weekDays[0], "d MMM", { locale: it })} – ${format(weekDays[6], "d MMM yyyy", { locale: it })}`
        : mode === "agenda"
          ? `${format(range.from, "d MMM", { locale: it })} – ${format(addDays(range.to, -1), "d MMM", { locale: it })}`
          : mode === "day"
            ? format(cursor, narrow ? "EEE d MMM yyyy" : "EEEE d MMMM yyyy", { locale: it })
            : ""
  );
  // «Oggi» si accende quando il periodo mostrato non contiene oggi: dice come tornare.
  const todayKey = format(new Date(), "yyyy-MM-dd");
  const showsToday =
    mode === "month"
      ? format(cursor, "yyyy-MM") === todayKey.slice(0, 7)
      : mode === "week"
        ? weekDays.some((day) => format(day, "yyyy-MM-dd") === todayKey)
        : mode === "day"
          ? format(cursor, "yyyy-MM-dd") === todayKey
          : format(range.from, "yyyy-MM-dd") <= todayKey && todayKey < format(range.to, "yyyy-MM-dd");
  const summary = isCalendarSummary(mode);

  /** La serie di un mio evento che si ripete (non la riga di un giorno) e il fuso che la modifica le fisserà. */
  const ownSeriesOf = (seriesId: string) => {
    const series = useStudyStore.getState().events.find((event) => event.id === seriesId && !isOccurrenceRow(event));
    return series ? { series, pinsZone: series.timeZone || series.allDay ? undefined : deviceTimeZone() } : null;
  };

  /** Il giorno aperto come si vede (un giorno spostato da solo: il suo, non quello nella serie). */
  const openedDay = (item: CalendarOccurrence) => {
    const target = occurrenceTarget(item);
    const zone = ownSeriesOf(target.seriesId)?.series.timeZone;
    return target.row ? shownDayOf(item, isValidTimeZone(zone) ? zone : undefined) : undefined;
  };

  /**
   * Modifica di un giorno di una mia serie con la portata scelta (vedi `occurrenceEditCalls`). "Tutti"
   * da un giorno cambiato da solo: la serie cambia e quel giorno, se c'è ancora, prende anche lui la
   * modifica (lo si sta guardando).
   */
  const applyOccurrenceEdit = async (
    item: CalendarOccurrence,
    scope: OccurrenceScope,
    changes: Partial<CalendarEvent>,
    shown: Partial<CalendarEvent> = {}
  ) => {
    const target = occurrenceTarget(item);
    const own = ownSeriesOf(target.seriesId);
    if (!own) throw new Error("series missing");
    const { calls } = occurrenceEditCalls({ item, series: own.series, scope, changes, shown });
    for (const call of calls) await editOccurrence(call.seriesId ?? target.seriesId, target.date, call.scope, call.patch);
  };

  /**
   * Scelta della portata per modificare o spostare un giorno di una mia serie: ciò che ogni portata fa
   * ai giorni cambiati o annullati da soli si calcola prima con il motore, così il testo dice il vero.
   */
  const occurrenceScopeOptions = (
    item: CalendarOccurrence,
    action: "edit" | "move",
    changes: Partial<CalendarEvent>,
    shown: Partial<CalendarEvent>,
    flags: { ruleChanged?: boolean; subjectChanged?: boolean } = {}
  ) => {
    const target = occurrenceTarget(item);
    const own = ownSeriesOf(target.seriesId);
    const current = useStudyStore.getState().events;
    const impacts: Partial<Record<"following" | "all", ScopeImpact>> = {};
    let newStart: string | undefined;
    let daysShift: ReturnType<typeof weekdayShift>;
    if (own) {
      for (const scope of ["following", "all"] as const) {
        const plan = occurrenceEditCalls({ item, series: own.series, scope, changes, shown });
        impacts[scope] = scopeImpact(current, item, scope, plan.calls, undefined, changes);
        if (scope === "all") {
          newStart = plan.newStart;
          daysShift = plan.weekdays;
        }
      }
    }
    return scopeOptions({
      action,
      date: target.date,
      opened: openedDay(item),
      ...flags,
      pinsZone: own?.pinsZone,
      impacts,
      span: seriesSpan(current, target.seriesId, target.date, civilDateOf(new Date())),
      newStart,
      rowContent: Boolean(own && target.row && rowHasOwnContent(item, own.series)),
      daysShift,
      endless: familyLastDate(current, target.seriesId) === undefined
    });
  };

  const moveEvent = async (item: CalendarOccurrence, nextStart: Date) => {
    const origin = item.sharedFrom;
    if (origin && !origin.canEdit) return;
    if (Number.isNaN(nextStart.getTime())) return;
    const delta = nextStart.getTime() - parseISO(item.start).getTime();
    if (!delta) return;
    if (!origin && item.recurring) {
      // Un giorno di una mia serie: solo questo, questo e i successivi, o tutti.
      const target = occurrenceTarget(item);
      const own = ownSeriesOf(target.seriesId);
      // Tutto il giorno: gli stessi giorni spostati, a mezzanotte nel fuso della serie (non del dispositivo).
      const moved = draggedTimes(item, delta);
      if (!own || !moved) return;
      // Il giorno porta con sé ciò che mostra (per "Questo e i successivi" da un giorno cambiato da solo).
      const scope = await askScope(SCOPE_TEXT.titleMove(shortTitle(item.title)), occurrenceScopeOptions(item, "move", moved, item));
      if (!scope) return;
      try {
        await applyOccurrenceEdit(item, scope, moved, item);
        setNotice("");
      } catch {
        setNotice(EVENT_EDITOR_TEXT.moveFailed(shortTitle(item.title)));
      }
      return;
    }
    const series: ShownEvent | undefined = origin
      ? sharedEvents.find((event) => event.id === item.id && event.sharedFrom.ownerId === origin.ownerId)
      : events.find((event) => event.id === item.id);
    if (!series) return;
    const times = draggedTimes(series, delta);
    if (!times) return;
    const start = new Date(times.start);
    const end = new Date(times.end);
    // Evento altrui che si ripete: si sposta tutta la serie dello stesso scarto (lo si dice prima, con i
    // giorni della settimana nuovi se la regola ne ha più d'uno).
    if (item.recurring) {
      const preview = seriesMovePatch(series, start.toISOString(), end.toISOString());
      const daysShift = preview.repeat ? weekdayShift(normalizeRepeat(series), preview.repeat) : undefined;
      const scope = await askScope(
        SCOPE_TEXT.titleMove(shortTitle(series.title)),
        scopeOptions({ action: "move", date: item.occurrenceDate, sharedOnly: true, daysShift })
      );
      if (scope !== "all") return;
    }
    if (origin) {
      // Solo dallo store dei dati altrui (controlla il permesso e mette in coda la scrittura), sull'ultima
      // versione salvata: cambiano gli orari (e i giorni della settimana scritti nella regola, che si
      // spostano dello stesso scarto), il resto resta com'è per il proprietario.
      const latest = useSharedStore.getState().items.find((entry) => entry.key === sharedKey(origin.ownerId, "calendarEvent", series.id))?.entity;
      const current = latest ? sharedCalendarEvent(latest) : null;
      if (!latest || !current) return;
      const moved = seriesMovePatch(current, start.toISOString(), end.toISOString());
      try {
        await useSharedStore.getState().saveSharedItem(origin.ownerId, "calendarEvent", { ...latest, ...moved } as SharedEntity);
        setNotice("");
      } catch (cause) {
        setNotice(sharedFailure(cause, EVENT_EDITOR_TEXT.moveFailed(shortTitle(series.title))));
      }
      return;
    }
    await updateEvent(series.id, { start: start.toISOString(), end: end.toISOString() });
    setNotice("");
  };

  const handlers: Handlers = {
    subjects,
    onReorderTasks: (day, ids) => {
      void useStudyStore.getState().reorderDayTasks(day, ids)
        .catch((cause) => setNotice(cause instanceof Error ? cause.message : "Impossibile salvare l’ordine delle attività."));
    },
    onEditEvent: (id, ownerId, occurrence) => {
      const groupSessionId = sessionIdOfEventId(id);
      if (groupSessionId) {
        setGroupExamTarget({ key: Date.now(), sessionId: groupSessionId });
        return;
      }
      if (ownerId) {
        setEditingSharedKey(sharedKey(ownerId, "calendarEvent", id));
        return;
      }
      // Ricorrenze e vacanze si aprono nel loro modulo semplice, per tutta la serie.
      const stored = events.find((event) => event.id === id);
      const seriesId = stored && isOccurrenceRow(stored) ? (stored.seriesId as string) : id;
      const series = events.find((event) => event.id === seriesId);
      const simple = series ? editorFormFor(series) !== "event" : false;
      // Un giorno di una serie (anche già cambiato da solo, il cui occurrenceDate è il giorno originale)
      // si apre come tale: al salvataggio si sceglie a quali date vale. Un evento singolo no.
      const date = occurrence?.occurrenceDate;
      const recurring = Boolean(series && isCivilDate(date) && (seriesId !== id || normalizeRepeat(series)));
      setFullForm(null);
      setEditingEventId(simple ? seriesId : id);
      setEditingDate(!simple && recurring ? (date as string) : null);
    },
    onEditTask: setEditingTaskId,
    onToggleTask: (id) => void toggleTask(id),
    onCreate: (at, kind = "event") => openCreator(at, kind),
    onOpenExam: openExam,
    onMoveEvent: (item, nextStart) => {
      if (!item.groupExam) void moveEvent(item, nextStart);
    },
    onPreviewEvent: (event, point) => {
      if (supportsHoverPreview()) setPreview({ kind: "event", event, x: point.x, y: point.y });
    },
    onPreviewTask: (task, point) => {
      if (supportsHoverPreview()) setPreview({ kind: "task", task, x: point.x, y: point.y });
    },
    onPreviewMove: (point) => setPreview((current) => (current ? { ...current, x: point.x, y: point.y } : current)),
    onPreviewHide: () => setPreview(null)
  };

  const calendarMoreActions: PageAction[] = [
    ...(narrow && mode === "day" && !summary
      ? [{ label: dayFocus ? CALENDAR_TEXT.dayFocusOff : CALENDAR_TEXT.dayFocus, icon: "Clock", onClick: () => setDayFocus((value) => !value) } satisfies PageAction]
      : []),
    transferMenuItem(() => transfer.current?.open()),
    { label: GCAL_TEXT.menuItem, icon: "RefreshCw", onClick: () => setGcalOpen(true) } satisfies PageAction,
    ...(cloudConfigured ? [{ label: CALENDAR_TEXT.share, icon: "Share2", onClick: openShare } satisfies PageAction] : []),
    ...(showBarb ? [{ label: OFFICIAL_EXAMS_ADD_LABEL, icon: "Landmark", onClick: () => setBarbImportOpen(true) } satisfies PageAction] : []),
    { label: CALENDAR_TEXT.subjectSummary, icon: "BookOpen", onClick: () => openSummary("semester") },
    { label: CALENDAR_TEXT.examSummary, icon: "GraduationCap", onClick: () => openSummary("exam") },
    ...(examGroups.length
      ? [
          {
            label: `${GROUP_EXAM_TEXT.calendarMenu}: ${GROUP_EXAM_TEXT.calendarModes[groupExamMode]}`,
            icon: "Users",
            onClick: () => setGroupExamMode(NEXT_GROUP_EXAM_MODE[groupExamMode])
          } satisfies PageAction
        ]
      : []),
    { label: TYPE_COLORS_TEXT.menu, icon: "Palette", onClick: () => setTypeColorsOpen(true) }
  ];

  return (
    <div>
      <SectionTitle
        title="Calendario"
        subtitle={CALENDAR_TEXT.subtitle}
        aside={phone ? <PageActions more={calendarMoreActions} /> : undefined}
        action={
          phone ? undefined : (
            <PageActions
              primary={
                <Button icon="Plus" variant="primary" onClick={() => openCreator(defaultStartFor(dayForNewEvent(range.from, range.to)))}>
                  {CALENDAR_TEXT.newEvent}
                </Button>
              }
              more={calendarMoreActions}
            />
          )
        }
      />
      <CalendarTransfer ref={transfer} />
      {gcalOpen ? (
        <Suspense fallback={null}>
          <GoogleCalendarDrawer open={gcalOpen} onClose={() => setGcalOpen(false)} />
        </Suspense>
      ) : null}
      {groupExamTarget ? (
        <Suspense fallback={null}>
          <GroupExamDrawer
            key={groupExamTarget.key}
            sessionId={groupExamTarget.sessionId}
            create={groupExamTarget.sessionId ? null : { draft: groupExamTarget.draft, fromEventId: groupExamTarget.fromEventId }}
            onClose={() => setGroupExamTarget(null)}
          />
        </Suspense>
      ) : null}
      {barbImportOpen && showBarb ? <BarbExamImport onClose={() => setBarbImportOpen(false)} /> : null}
      {typeColorsOpen ? (
        <TypeColorsDrawer overrides={typeOverrides} onSave={(next) => updatePreferences({ eventTypeColors: next })} onClose={() => setTypeColorsOpen(false)} />
      ) : null}
      {sharePhase === "open" ? (
        <Suspense fallback={null}>
          <ShareDrawer open onClose={() => setSharePhase("idle")} initialScopes={["calendar"]} />
        </Suspense>
      ) : null}

      {summary ? (
        <div className="mb-4 flex flex-wrap items-center gap-x-3 gap-y-2">
          <Button variant="soft" icon="ChevronLeft" onClick={() => setMode(returnMode.current)}>
            {CALENDAR_TEXT.backToCalendar}
          </Button>
          <h3 className="min-w-0 text-base font-black">{mode === "exam" ? CALENDAR_TEXT.examSummary : CALENDAR_TEXT.subjectSummary}</h3>
        </div>
      ) : (
        <>
          {/* Il periodo mostrato, grande; le frecce stanno a destra, sempre nello stesso punto (un mese
              dal nome lungo non le sposta mentre si scorre). Il titolo si annuncia a ogni cambio. */}
          <div className="mb-2.5 flex min-w-0 items-center gap-2 sm:mb-3 sm:gap-3">
            <h3 aria-live="polite" title={periodLabel} className="min-w-0 flex-1 truncate text-lg font-black leading-tight tracking-tight sm:text-2xl">
              {periodLabel}
            </h3>
            <div role="group" aria-label={CALENDAR_TEXT.periodNav} className="flex shrink-0 items-center gap-0.5 rounded-full border border-[var(--border)] bg-[var(--surface-soft)] p-0.5">
              <IconButton icon="ChevronLeft" label="Periodo precedente" className="!h-10 !w-10 bg-transparent hover:bg-[var(--surface)] sm:!h-11 sm:!w-11" onClick={() => navigate(-1)} />
              <button
                type="button"
                onClick={() => setCursor(new Date())}
                title={showsToday ? undefined : CALENDAR_TEXT.backToToday}
                className={`motion-safe min-h-10 rounded-full px-3 text-xs font-black sm:min-h-11 sm:px-3.5 ${
                  showsToday ? "text-[var(--muted)] hover:bg-[var(--surface)] hover:text-[var(--text)]" : "bg-[var(--accent)] text-[#10131d] hover:scale-[1.02]"
                }`}
              >
                Oggi
              </button>
              <IconButton icon="ChevronRight" label="Periodo successivo" className="!h-10 !w-10 bg-transparent hover:bg-[var(--surface)] sm:!h-11 sm:!w-11" onClick={() => navigate(1)} />
            </div>
          </div>
          <div className="mb-2.5 flex flex-wrap items-center gap-2 sm:mb-4">
            <div className="flex min-w-0 max-w-full items-center gap-1.5 sm:gap-2">
              <Segmented label={CALENDAR_TEXT.viewsLabel} value={mode as CalendarViewId} onChange={setMode} options={modes} className="min-w-0 max-sm:[&>button]:min-h-10 max-sm:[&>button]:px-2.5 max-sm:[&>button]:text-xs" />
              <HelpTip {...CALENDAR_HELP.views} />
            </div>
            {mode === "day" && !narrow ? (
              <button
                type="button"
                aria-pressed={dayFocus}
                onClick={() => setDayFocus((value) => !value)}
                title={CALENDAR_TEXT.dayFocusTitle}
                className={`motion-safe inline-flex min-h-11 items-center gap-1.5 rounded-full px-3.5 text-xs font-black ${
                  dayFocus ? "bg-[var(--accent)] text-[#10131d]" : "bg-[var(--surface-strong)] hover:bg-[var(--surface)]"
                }`}
              >
                <Icon name={dayFocus ? "Check" : "Clock"} className="h-3.5 w-3.5 shrink-0" />
                {CALENDAR_TEXT.dayFocus}
              </button>
            ) : null}
            <CalendarFilterRow
              className="w-full sm:ml-auto sm:w-auto"
              subjects={subjects}
              active={subjectFilters}
              onChange={setSubjectFilters}
              showHolidays={showHolidays}
              // Anche sul telefono: le festività si accendono e spengono solo da qui (e dal pannello «Materie»).
              onToggleHolidays={() => setShowHolidays((value) => !value)}
              undatedCount={undated.length}
              // In ogni vista (anche Settimana, quella di partenza, e Mese): le attività senza data non spariscono.
              onOpenUndated={() => setUndatedOpen(true)}
            />
          </div>
          {hasGoogleSources.any ? (
            <div role="group" aria-label="Origine voci del calendario" className="no-scrollbar mb-2.5 flex flex-nowrap items-center gap-1 overflow-x-auto sm:mb-3 sm:gap-1.5">
              {([
                { id: "all", label: "Tutte" },
                { id: "native", label: "StudyOS" },
                ...(hasGoogleSources.gcal ? [{ id: "gcal", label: "GCal" }] : []),
                ...(hasGoogleSources.gtask ? [{ id: "gtask", label: "Tasks" }] : []),
                { id: "exam", label: "Esami" }
              ] as { id: CalendarSourceKind; label: string }[]).map((chip) => {
                const pressed = activeSource === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    aria-pressed={pressed}
                    onClick={() => setSourceFilter(chip.id)}
                    className={`motion-safe inline-flex min-h-8 shrink-0 items-center whitespace-nowrap rounded-full border px-2.5 text-[11px] font-extrabold sm:min-h-9 sm:px-3 sm:text-xs ${
                      pressed
                        ? "border-transparent bg-[var(--surface-strong)] text-[var(--text)] ring-1 ring-[var(--accent)]"
                        : "border-[var(--border)] bg-transparent text-[var(--muted)] hover:bg-[var(--surface-soft)] hover:text-[var(--text)]"
                    }`}
                  >
                    {chip.label}
                  </button>
                );
              })}
            </div>
          ) : null}
        </>
      )}

      {calendarOwners.length && !summary ? (
        // Con «Solo» attivo gli eventi altrui non si vedono (usano le materie del proprietario): i
        // pulsanti restano, spenti, con una riga che lo spiega.
        <div className="mb-4 flex flex-wrap items-center gap-2" role="group" aria-label={CALENDAR_VIEW_TEXT.sharedGroup}>
          <span className="inline-flex items-center gap-1.5 text-xs font-black text-[var(--muted)]">
            {CALENDAR_TEXT.sharedCalendars}
            <HelpTip {...CALENDAR_HELP.shared} />
          </span>
          {calendarOwners.map((owner) => {
            const hidden = hiddenOwners.includes(owner.id);
            const name = owner.name || CALENDAR_VIEW_TEXT.unknownOwner;
            return (
              <button
                key={owner.id}
                type="button"
                aria-pressed={!hidden}
                disabled={subjectFilters.length > 0}
                aria-describedby={subjectFilters.length ? "calendar-shared-filtered" : undefined}
                onClick={() => useSharedStore.getState().toggleOwner(owner.id)}
                className={`inline-flex min-h-11 items-center gap-1.5 rounded-full border border-dashed px-3 text-xs font-black disabled:cursor-not-allowed disabled:opacity-40 ${hidden ? "opacity-50" : ""}`}
                style={{ borderColor: ownerColor(owner.id) }}
                title={hidden ? CALENDAR_VIEW_TEXT.showOwner(name) : CALENDAR_VIEW_TEXT.hideOwner(name)}
              >
                <span aria-hidden className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: ownerColor(owner.id) }} />
                {name}
              </button>
            );
          })}
          {subjectFilters.length ? (
            <p id="calendar-shared-filtered" className="basis-full text-xs font-bold text-[var(--muted)]">
              {CALENDAR_VIEW_TEXT.sharedFiltered}
            </p>
          ) : null}
        </div>
      ) : null}

      {notice ? (
        <div role="alert" className="mb-4 flex items-start gap-2 rounded-[18px] border border-[var(--danger-border)] bg-[var(--danger-bg)] p-3 text-sm font-bold text-[var(--danger-text)]">
          <p className="min-w-0 flex-1">{notice}</p>
          <IconButton icon="X" label="Chiudi l'avviso" onClick={() => setNotice("")} />
        </div>
      ) : null}

      <Panel>
        {/* Filtro per materia senza nulla nel periodo (l'Agenda lo mostra al posto del suo stato vuoto). */}
        {subjectEmpty && rangeEmpty && (mode === "day" || mode === "week" || mode === "month") ? <div className="mb-3">{subjectEmpty}</div> : null}

        {mode === "week" ? (
          <>
            <div className="hidden md:block">
              <TimeGrid days={weekDays} occurrences={visible.occurrences} tasks={visible.tasks} exams={visible.exams} holidays={holidays} handlers={handlers} onPickDay={(day) => {
                setCursor(day);
                setMode("day");
              }} />
            </div>
            <div className="md:hidden">
              <DayList
                days={weekDays}
                occurrences={visible.occurrences}
                tasks={visible.tasks}
                exams={visible.exams}
                holidays={holidays}
                handlers={handlers}
                // Settimana vuota sul telefono: un messaggio solo (con un filtro, quello sopra).
                empty={
                  subjectEmpty ? null : (
                    <WeekEmptyNotice onAdd={() => openCreator(defaultStartFor(dayForNewEvent(range.from, range.to)))} />
                  )
                }
              />
            </div>
          </>
        ) : null}

        {mode === "day" ? (
          <TimeGrid
            days={[startOfDay(cursor)]}
            occurrences={visible.occurrences}
            tasks={visible.tasks}
            exams={visible.exams}
            holidays={holidays}
            handlers={handlers}
            hourHeight={dayFocus ? 64 : 52}
            fixedHours={dayFocus ? [8, 19] : undefined}
            onExpandHours={dayFocus ? () => setDayFocus(false) : undefined}
          />
        ) : null}

        {mode === "month" ? (
          <MonthGrid
            days={monthDays}
            month={cursor}
            occurrences={visible.occurrences}
            tasks={visible.tasks}
            exams={visible.exams}
            holidays={holidays}
            handlers={handlers}
            selectedDay={cursor}
            onSelectDay={(day) => setCursor(day)}
            onPickDay={(day) => {
              setCursor(day);
              setMode("day");
            }}
          />
        ) : null}

        {mode === "agenda" ? (
          <Agenda
            from={range.from}
            to={range.to}
            occurrences={visible.occurrences}
            tasks={visible.tasks}
            exams={visible.exams}
            holidays={holidays}
            handlers={handlers}
            empty={subjectEmpty}
          />
        ) : null}
        {mode === "exam" ? <ExamSession exams={exams} subjects={subjects} onGoExams={() => setActiveView("exams")} onOpenExam={openExam} /> : null}
        {mode === "semester" ? (
          <SemesterMap
            summary={subjectSummary}
            onGoSubjects={() => setActiveView("subjects")}
            onFilter={(id) => {
              // Si apre dove la materia ha qualcosa (la prossima voce, o l'ultima passata), nella vista
              // da cui si era aperto il riepilogo: mai una settimana vuota con "1 impegno" nella scheda.
              const day = subjectJumpDay({ subjectId: id, events, exams, tasks });
              setSubjectFilters([id]);
              if (day) setCursor(day);
              setMode(returnMode.current);
            }}
            onOpenSubject={(id) => {
              writeUiState("subjects.open", id, "tab");
              setActiveView("subjects");
            }}
          />
        ) : null}
      </Panel>

      <UndatedTasksDrawer
        open={undatedOpen}
        onClose={() => setUndatedOpen(false)}
        tasks={undated}
        subjects={subjects}
        onPlace={placeUndated}
        onOpenTask={(id) => {
          setUndatedOpen(false);
          setEditingTaskId(id);
        }}
      />

      {editingDate && editingOccurrence ? (
        <EventEditor
          overrides={typeOverrides}
          key={`${editingEventId}@${editingDate}`}
          heading={EVENT_EDITOR_TEXT.editEvent}
          initial={draftFromEvent(editingOccurrence, {
            ...ownColorContext(editingOccurrence.subjectId),
            // Una riga non ha la regola: si mostra quella della sua serie.
            repeat: normalizeRepeat(editingSeries ?? editingOccurrence)
          })}
          event={editingOccurrence}
          occurrenceDate={occurrenceTarget(editingOccurrence).date}
          subjects={subjects}
          repeatNote={REPEAT_PICKER_TEXT.onlyForSeries}
          onTrackExam={trackExamFor(editingOccurrence)}
          onClose={closeEventEditor}
          onSubmit={async ({ changes, patch }) => {
            const item = editingOccurrence;
            const target = occurrenceTarget(item);
            const own = ownSeriesOf(target.seriesId);
            if (!own) return EVENT_EDITOR_TEXT.saveFailed;
            const scope = await askScope(
              SCOPE_TEXT.titleEdit(shortTitle(patch.title || item.title)),
              occurrenceScopeOptions(item, "edit", changes, patch, {
                ruleChanged: userRuleChange({ item, series: own.series, changes }),
                subjectChanged: "subjectId" in changes
              })
            );
            // Annullato: il modulo resta aperto con le modifiche.
            if (!scope) return;
            try {
              await applyOccurrenceEdit(item, scope, changes, patch);
              closeEventEditor();
            } catch {
              return EVENT_EDITOR_TEXT.saveFailed;
            }
          }}
          onDelete={async () => {
            const item = editingOccurrence;
            const target = occurrenceTarget(item);
            const span = seriesSpan(useStudyStore.getState().events, target.seriesId, target.date, civilDateOf(new Date()));
            const scope = await askScope(SCOPE_TEXT.titleDelete(shortTitle(item.title)), scopeOptions({ action: "delete", date: target.date, opened: openedDay(item), span }), true);
            if (!scope) return;
            try {
              // "Tutti": tutta la serie come la si vede, anche le parti nate da "Questo e i successivi".
              await deleteOccurrence(target.seriesId, target.date, scope, scope === "all" ? { includeSplits: true } : undefined);
              closeEventEditor();
            } catch {
              return EVENT_EDITOR_TEXT.deleteFailed;
            }
          }}
        />
      ) : null}

      {editingEvent && !editingDate && editingForm === "occasion" ? (
        <OccasionForm
          overrides={typeOverrides}
          customColor={customColorOf(editingEvent)}
          key={editingEvent.id}
          initial={occasionDraftFromEvent(editingEvent)}
          editing
          today={todayCivil}
          onClose={closeEventEditor}
          onSave={async (draft) => {
            // Solo ciò che il modulo ha cambiato: la regola, la categoria e il colore restano quelli salvati.
            const changes = occasionChanges(editingEvent, occasionDraftFromEvent(editingEvent), draft, { today: todayCivil, baseYear: startYearOf(editingEvent) });
            if (Object.keys(changes).length) await updateEvent(editingEvent.id, changes);
            closeEventEditor();
          }}
          onDelete={async () => {
            await deleteEvent(editingEvent.id);
            closeEventEditor();
          }}
          onFullForm={(draft) => {
            const changes = occasionChanges(editingEvent, occasionDraftFromEvent(editingEvent), draft, { today: todayCivil, baseYear: startYearOf(editingEvent) });
            setFullForm({ id: editingEvent.id, draft: draftFromFields(changes, editingEvent) });
          }}
        />
      ) : null}

      {editingEvent && !editingDate && editingForm === "vacation" ? (
        <VacationForm
          overrides={typeOverrides}
          customColor={customColorOf(editingEvent)}
          key={editingEvent.id}
          initial={vacationDraftFromEvent(editingEvent)}
          editing
          onClose={closeEventEditor}
          onSave={async (draft) => {
            const changes = vacationChanges(editingEvent, vacationDraftFromEvent(editingEvent), draft);
            if (Object.keys(changes).length) await updateEvent(editingEvent.id, changes);
            closeEventEditor();
          }}
          onDelete={async () => {
            await deleteEvent(editingEvent.id);
            closeEventEditor();
          }}
          onFullForm={(draft) => setFullForm({ id: editingEvent.id, draft: draftFromFields(vacationChanges(editingEvent, vacationDraftFromEvent(editingEvent), draft), editingEvent) })}
        />
      ) : null}

      {simpleNew?.form === "occasion" ? (
        <OccasionForm
          overrides={typeOverrides}
          initial={newOccasionDraft({ today: todayCivil, kind: simpleNew.kind, name: simpleNew.name })}
          appear={!simpleNew.swap}
          editing={false}
          today={todayCivil}
          onSwitchType={(type, title) => switchCreateType(type, title)}
          onClose={() => setSimpleNew(null)}
          onSave={async (draft) => {
            await addEvent(newEventFields(occasionFields(draft, { today: todayCivil, overrides: typeOverrides })));
            setSimpleNew(null);
          }}
          onFullForm={(draft) => {
            const { occasion, ...fields } = occasionFields(draft, { today: todayCivil, overrides: typeOverrides });
            setSimpleNew(null);
            setCreator({ at: new Date(), kind: "event", draft: draftFromFields({ ...fields, occasion }), occasion, swap: true });
          }}
        />
      ) : null}

      {simpleNew?.form === "vacation" ? (
        <VacationForm
          overrides={typeOverrides}
          initial={newVacationDraft(todayCivil, simpleNew.title)}
          appear={!simpleNew.swap}
          editing={false}
          onSwitchType={(type, title) => switchCreateType(type, title)}
          onClose={() => setSimpleNew(null)}
          onSave={async (draft) => {
            await addEvent(newEventFields(vacationFields(draft, { overrides: typeOverrides })));
            setSimpleNew(null);
          }}
          onFullForm={(draft) => {
            setSimpleNew(null);
            setCreator({ at: new Date(), kind: "event", draft: draftFromFields(vacationFields(draft, { overrides: typeOverrides })), swap: true });
          }}
        />
      ) : null}

      {editingEvent && !editingDate && editingForm === "event" ? (
        <EventEditor
          overrides={typeOverrides}
          key={editingEvent.id}
          heading={EVENT_EDITOR_TEXT.editEvent}
          initial={fullForm?.id === editingEvent.id ? fullForm.draft : draftFromEvent(editingEvent, ownColorContext(editingEvent.subjectId))}
          appear={fullForm?.id !== editingEvent.id}
          base={draftFromEvent(editingEvent, ownColorContext(editingEvent.subjectId))}
          event={editingEvent}
          subjects={subjects}
          deleteConfirmText={(normalizeRepeat(editingEvent) ? EVENT_EDITOR_TEXT.deleteSeriesConfirm : EVENT_EDITOR_TEXT.deleteConfirm)(shortTitle(editingEvent.title))}
          onTrackExam={trackExamFor(editingEvent)}
          onShareToGroup={shareToGroupFor(editingEvent)}
          onClose={closeEventEditor}
          onSubmit={async ({ changes }) => {
            await updateEvent(editingEvent.id, changes);
            closeEventEditor();
          }}
          onDelete={async () => {
            await deleteEvent(editingEvent.id);
            closeEventEditor();
          }}
        />
      ) : null}

      {editingShared ? (
        <EventEditor
          overrides={typeOverrides}
          key={editingSharedKey ?? editingShared.id}
          heading={(editingShared.sharedFrom.canEdit ? EVENT_EDITOR_TEXT.editShared : EVENT_EDITOR_TEXT.viewShared)(firstName(editingShared.sharedFrom.ownerName))}
          initial={draftFromEvent(editingShared, { subjectColor: editingShared.sharedFrom.subjectColor, overrides: typeOverrides })}
          event={editingShared}
          subjects={subjects}
          sharedFrom={editingShared.sharedFrom}
          deleteConfirmText={EVENT_EDITOR_TEXT.deleteShared(shortTitle(editingShared.title), editingShared.sharedFrom.ownerName)}
          onClose={closeSharedEditor}
          onDirtyChange={(dirty) => {
            sharedDraftDirty.current = dirty;
          }}
          onSubmit={async ({ changes }) => {
            const ownerId = editingShared.sharedFrom.ownerId;
            // Solo i campi cambiati qui, sopra l'ultima versione nello store: ciò che il proprietario ha
            // cambiato nel frattempo resta. Materia e promemoria sono suoi; vedi recipientEventUpdate.
            const latest = useSharedStore.getState().items.find((entry) => entry.key === sharedKey(ownerId, "calendarEvent", editingShared.id))?.entity;
            if (!latest) return EVENT_EDITOR_TEXT.sharedGone;
            const next = recipientEventUpdate(latest as unknown as CalendarEvent, changes);
            if (!next) {
              closeSharedEditor();
              return;
            }
            try {
              // Solo dallo store dei dati altrui: mai nel mio calendario.
              await useSharedStore.getState().saveSharedItem(ownerId, "calendarEvent", { ...next } as unknown as SharedEntity);
              closeSharedEditor();
            } catch (cause) {
              return sharedFailure(cause, EVENT_EDITOR_TEXT.saveFailed);
            }
          }}
          onDelete={async () => {
            try {
              await useSharedStore.getState().deleteSharedItem(editingShared.sharedFrom.ownerId, "calendarEvent", editingShared.id);
              closeSharedEditor();
            } catch (cause) {
              return sharedFailure(cause, EVENT_EDITOR_TEXT.deleteFailed);
            }
          }}
        />
      ) : null}

      {creator ? (
        <EventEditor
          overrides={typeOverrides}
          heading={EVENT_EDITOR_TEXT.newEvent}
          occasionKind={creator.occasion?.kind}
          initial={creator.draft ?? newEventDraft({ start: defaultStartFor(creator.at), subjectId: creator.subjectId ?? "", ...ownColorContext(creator.subjectId) })}
          onSwitchType={(type, title) => switchCreateType(type, title, creator.at)}
          appear={!creator.swap}
          subjects={subjects}
          calendars={writableCalendars}
          createKind={creator.kind}
          onClose={() => setCreator(null)}
          onSubmit={async ({ kind, ownerId, draft, patch }) => {
            if (kind === "task") {
              await addTask({
                title: patch.title ?? "",
                dueDate: new Date(draft.start).toISOString(),
                subjectId: patch.subjectId,
                priority: draft.priority,
                importance: draft.priority === "urgent" ? 5 : draft.priority === "high" ? 4 : 3
              });
              setCreator(null);
              return;
            }
            // I promemoria sono personali: un evento nuovo nel calendario di un'altra persona nasce senza.
            const fields = newEventFields(ownerId ? { ...patch, reminders: undefined } : patch);
            if (ownerId) {
              // Nel calendario di un'altra persona: solo dallo store dei dati altrui, mai nel mio calendario.
              const now = new Date().toISOString();
              const created = applyRepeatFields(
                {
                  ...fields,
                  id: createId("event"),
                  createdAt: now,
                  updatedAt: now,
                  archived: false,
                  tags: [],
                  description: fields.description ?? "",
                  category: fields.category ?? "study",
                  color: fields.color ?? "#7CF7C8",
                  priority: fields.priority ?? "medium",
                  recurrence: "none",
                  status: fields.status ?? "planned",
                  checklist: [],
                  attachmentIds: [],
                  notes: "",
                  // Il server non accetta collegamenti in un evento nuovo altrui (il modulo lo dice).
                  links: []
                },
                { repeatChanged: fields.repeat !== undefined }
              );
              try {
                await useSharedStore.getState().saveSharedItem(ownerId, "calendarEvent", { ...created } as unknown as SharedEntity);
                setCreator(null);
              } catch (cause) {
                return sharedFailure(cause, EVENT_EDITOR_TEXT.addFailed);
              }
              return;
            }
            await addEvent(creator.occasion ? { ...fields, occasion: creator.occasion } : fields);
            setCreator(null);
          }}
        />
      ) : null}

      {editingTask ? (
        <TaskEditorModal
          task={editingTask}
          subjects={subjects}
          onClose={() => setEditingTaskId(null)}
          onSave={updateTask}
          onDelete={async (task) => {
            const label = task.title.length > 80 ? `${task.title.slice(0, 77)}…` : task.title;
            const ok = await confirmDialog({
              title: "Eliminare l'attività?",
              message: `Eliminare l'attività "${label}"? Sparirà anche dalla sezione Attività e non si può annullare.`,
              confirmLabel: "Elimina attività",
              tone: "danger",
              icon: "Trash2"
            });
            if (!ok) return;
            await deleteTask(task.id);
            setEditingTaskId(null);
            setPreview(null);
          }}
        />
      ) : null}

      {scopeRequest ? (
        <ScopeChoice heading={scopeRequest.heading} options={scopeRequest.options} danger={scopeRequest.danger} onChoose={answerScope} onCancel={() => answerScope(null)} />
      ) : null}

      {preview ? <CalendarHoverPreview preview={preview} subjects={subjects} /> : null}
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Sessione esami e semestre                                            */
/* ------------------------------------------------------------------ */

function ExamSession({
  exams,
  subjects,
  onGoExams,
  onOpenExam
}: {
  exams: Exam[];
  subjects: Subjects;
  onGoExams: () => void;
  onOpenExam: (id: string) => void;
}) {
  const today = startOfDay(new Date());
  // In arrivo, poi i non superati con la nuova data da decidere (aperti, non «già sostenuti»), come in Esami.
  const upcoming = [
    ...exams.filter((exam) => exam.status !== "done" && !isBefore(parseISO(exam.date), today) && !isDateToDecide(exam)).sort((a, b) => a.date.localeCompare(b.date)),
    ...exams.filter((exam) => isDateToDecide(exam)).sort((a, b) => a.date.localeCompare(b.date))
  ];
  const past = exams.filter((exam) => !upcoming.includes(exam)).sort((a, b) => b.date.localeCompare(a.date));
  if (!exams.length)
    return (
      <EmptyState
        icon="GraduationCap"
        title="Ancora nessun esame"
        body="Aggiungi i tuoi esami nella sezione Esami: qui vedrai quanti giorni mancano e a che punto è la preparazione."
        action={
          <Button variant="primary" icon="GraduationCap" onClick={onGoExams}>
            Vai a Esami
          </Button>
        }
      />
    );
  return (
    <div className="grid grid-cols-1 gap-5">
      {!upcoming.length ? <p className="text-sm font-bold text-[var(--muted)]">Nessun esame in arrivo.</p> : null}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {upcoming.map((exam) => {
          const color = subjectColor(subjects, exam.subjectId);
          const dateToDecide = isDateToDecide(exam);
          // «Oggi», «Domani», «12 giorni»: mai «0 giorni all'esame».
          const days = Math.max(0, daysUntil(exam.date));
          const time = examTimeLabel(exam.date);
          const when = `${format(parseISO(exam.date), "EEEE d MMMM", { locale: it })}${time ? ` · ${time}` : ""}`;
          const name = subjectName(subjects, exam.subjectId);
          const preparation = Math.max(0, Math.min(100, exam.preparation));
          // Tutta la scheda è un pulsante che apre l'esame (solo testo e span dentro).
          return (
            <button
              key={exam.id}
              type="button"
              onClick={() => onOpenExam(exam.id)}
              // Nome accessibile = il testo della scheda (numero, giorni, materia); l'azione nel title.
              title={CALENDAR_TEXT.openExamAria(name)}
              className="quiet-panel motion-safe group block min-w-0 p-4 text-left hover:border-[var(--accent-ink)] hover:bg-[var(--surface)]"
              style={{ boxShadow: `inset 0 3px 0 ${color}` }}
            >
              <span className="flex items-baseline justify-between gap-2">
                {dateToDecide ? (
                  <Tag color="var(--warning-text)">{CALENDAR_TEXT.examDateToDecide}</Tag>
                ) : (
                  <span className={`font-black tabular-nums ${days > 1 ? "text-3xl" : "text-2xl"}`}>{CALENDAR_TEXT.examCountdown(days)}</span>
                )}
                <Tag>{EXAM_STATUS_LABEL[exam.status]}</Tag>
              </span>
              <span className="block text-xs font-bold text-[var(--muted)]">{dateToDecide ? (subjects.find(s => s.id === exam.subjectId)?.partialGrades?.[exam.id] ? EXAMS_TEXT.partialDate : EXAMS_TEXT.dateToDecide) : CALENDAR_TEXT.examWhen(days, when)}</span>
              <span className="mt-2 flex items-center gap-1 font-black">
                <span className="two-line-safe min-w-0">{name}</span>
                <Icon name="ChevronRight" className="motion-safe h-4 w-4 shrink-0 text-[var(--muted)] group-hover:translate-x-0.5 group-hover:text-[var(--accent-ink)]" />
              </span>
              <span aria-hidden="true" className="mt-3 block h-2 overflow-hidden rounded-full bg-[var(--surface-strong)]">
                <span className="block h-full rounded-full" style={{ width: `${preparation}%`, background: color }} />
              </span>
              <span className="mt-1.5 block text-xs font-bold text-[var(--muted)]">
                Preparazione al {exam.preparation}% · voto obiettivo {exam.targetGrade}
              </span>
            </button>
          );
        })}
      </div>
      {past.length ? (
        <div>
          <h4 className="mb-2 text-xs font-black uppercase text-[var(--faint)]">Già sostenuti o con data passata</h4>
          <ul className="grid grid-cols-1 gap-1">
            {past.map((exam) => (
              <li key={exam.id}>
                <button
                  type="button"
                  onClick={() => onOpenExam(exam.id)}
                  title={CALENDAR_TEXT.openExamAria(subjectName(subjects, exam.subjectId))}
                  className="flex min-h-11 w-full min-w-0 items-center gap-2 rounded-[14px] px-2 text-left text-sm text-[var(--muted)] hover:bg-[var(--surface-soft)] hover:text-[var(--text)]"
                >
                  <span className="h-2 w-2 shrink-0 rounded-full" style={{ background: subjectColor(subjects, exam.subjectId) }} />
                  <span className="one-line-safe min-w-0">
                    <span className="font-bold">{subjectName(subjects, exam.subjectId)}</span> · {shortDate(exam.date)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

/**
 * Riepilogo "Per materia": ogni scheda mostra solo quella materia nel calendario (nella vista di prima,
 * sul giorno della sua prossima voce); "Apri materia" porta alla sua scheda in Materie. Solo materie
 * non archiviate, le superate in fondo.
 */
function SemesterMap({
  summary,
  onGoSubjects,
  onFilter,
  onOpenSubject
}: {
  summary: SubjectCalendarSummary<Subjects[number]>;
  onGoSubjects: () => void;
  onFilter: (id: string) => void;
  onOpenSubject: (id: string) => void;
}) {
  if (!summary.rows.length)
    return (
      <EmptyState
        icon="BookOpen"
        title={CALENDAR_TEXT.summaryEmptyTitle}
        body={CALENDAR_TEXT.summaryEmptyBody}
        action={
          <Button variant="primary" icon="Plus" onClick={onGoSubjects}>
            {CALENDAR_TEXT.goSubjects}
          </Button>
        }
      />
    );
  return (
    <div className="grid grid-cols-1 gap-4">
      <div>
        <p className="text-sm font-black">{CALENDAR_TEXT.summaryCounts(summary.planned, summary.withItems)}</p>
        <p className="text-xs font-bold text-[var(--muted)]">{CALENDAR_TEXT.summaryHint}</p>
      </div>
      <ul className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
        {summary.rows.map((row) => {
          const { subject } = row;
          const course = resolveBarbCourse(subject, BARB_DATASET.courses);
          const breakdown = CALENDAR_TEXT.summaryBreakdown(row);
          return (
            <li key={subject.id} className={`quiet-panel flex min-w-0 flex-col p-1.5 ${row.completed ? "opacity-80" : ""}`}>
              <button
                type="button"
                onClick={() => onFilter(subject.id)}
                // Nome accessibile = il testo della scheda (materia, voci); l'azione nel title.
                title={CALENDAR_TEXT.summaryShow(subject.name)}
                className="motion-safe group flex min-w-0 items-center gap-3 rounded-[14px] p-2 text-left hover:bg-[var(--surface)]"
              >
                <span className="grid h-11 w-11 shrink-0 grid-cols-1 place-items-center rounded-super" style={{ background: safeCssColor(subject.color) || "var(--accent)" }}>
                  {course ? <CourseIcon course={course} className="h-5 w-5 text-[#10131d]" /> : <Icon name={subject.icon} className="h-5 w-5 text-[#10131d]" />}
                </span>
                <span className="block min-w-0 flex-1">
                  <span className="two-line-safe block font-black leading-tight">{subject.name}</span>
                  <span className="block text-xs font-bold text-[var(--muted)]">{CALENDAR_TEXT.summaryItems(row.items)}</span>
                  {breakdown ? <span className="safe-text block text-xs font-medium text-[var(--muted)]">{breakdown}</span> : null}
                  <span className="mt-1 flex flex-wrap gap-1">
                    <Tag color={SEMESTER_TONE[subjectSemester(subject)]}>{SEMESTER_LABEL[subjectSemester(subject)]}</Tag>
                    {row.completed ? <Tag>{CALENDAR_TEXT.summaryCompleted}</Tag> : null}
                  </span>
                </span>
                <Icon name="ChevronRight" className="motion-safe h-4 w-4 shrink-0 text-[var(--muted)] group-hover:translate-x-0.5 group-hover:text-[var(--accent-ink)]" />
              </button>
              <button
                type="button"
                onClick={() => onOpenSubject(subject.id)}
                aria-label={`${CALENDAR_TEXT.openSubject} · ${subject.name}`}
                title={CALENDAR_TEXT.openSubjectAria(subject.name)}
                className="inline-flex min-h-11 items-center gap-1 self-start rounded-full px-2.5 text-xs font-extrabold text-[var(--accent-ink)] hover:underline"
              >
                {CALENDAR_TEXT.openSubject}
                <Icon name="ExternalLink" className="h-3.5 w-3.5" />
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Filtro per materia e stati vuoti                                     */
/* ------------------------------------------------------------------ */

/** Filtro per materia senza impegni nel periodo: un evento già legato alla materia, o tutte le materie. */
function SubjectEmptyNotice({ names, onAdd, onClear }: { names: string[]; onAdd: () => void; onClear: () => void }) {
  return (
    <div role="status" className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[18px] border border-dashed border-[var(--border)] p-3">
      <Icon name="CalendarDays" className="h-5 w-5 shrink-0 text-[var(--accent-ink)]" />
      <p className="safe-text min-w-0 flex-1 basis-48 text-sm font-bold">{CALENDAR_TEXT.emptySubject(names)}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" icon="Plus" onClick={onAdd}>
          {CALENDAR_TEXT.addEvent}
        </Button>
        <Button variant="ghost" onClick={onClear}>
          {CALENDAR_TEXT.showAll}
        </Button>
      </div>
    </div>
  );
}

/** Settimana vuota sul telefono: un solo messaggio invece di sette "Nessun impegno". */
function WeekEmptyNotice({ onAdd }: { onAdd: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-[18px] border border-dashed border-[var(--border)] p-3">
      <Icon name="CalendarDays" className="h-5 w-5 shrink-0 text-[var(--accent-ink)]" />
      <p className="safe-text min-w-0 flex-1 basis-40 text-sm font-bold">{CALENDAR_TEXT.emptyWeek}</p>
      <Button variant="primary" icon="Plus" onClick={onAdd}>
        {CALENDAR_TEXT.addEvent}
      </Button>
    </div>
  );
}
