import { syncPartialGrades } from "../lib/partialGrades";
import { create } from "zustand";
import type { BarbExamSession } from "../lib/university/examTypes";
import { barbReminderEventId, preserveBarbReminderDates } from "../lib/barbReminders";
import {
  applyEditPlan,
  applyRepeatFields,
  changesRepeat,
  isOccurrenceRow,
  planDelete,
  planEdit,
  sanitizeOccasion,
  sanitizeReminders,
  unlinkEvents,
  type OccurrenceScope
} from "../lib/repeat";
import { deviceTimeZone, isValidTimeZone } from "../lib/tz";
import type {
  AppNotification,
  AppView,
  Attachment,
  CalendarEvent,
  DashboardWidget,
  Exam,
  PartialGrades,
  ExamPlan,
  AiAnalysis,
  AiRequest,
  Flashcard,
  FlashcardState,
  Quiz,
  QuizQuestion,
  StudyDeck,
  StudyRun,
  StudyMark,
  Goal,
  GroupActivity,
  GroupInvite,
  GroupMember,
  GroupResource,
  Note,
  Preferences,
  Reminder,
  StudyGroup,
  StudySession,
  StudySnapshot,
  StudyTopic,
  Subject,
  Tag,
  Task,
  UserSettings
} from "../types";
import { DEFAULT_PREFERENCES, PREFERENCES_ID, createEmptySnapshot, defaultSettings } from "../data/defaults";
import { startView, upgradeSettings } from "./startupSettings";
import { clearUiState } from "../lib/uiState";
import { clearProfileStorage } from "../lib/deviceStorage";
import { AUTH_STORAGE_KEYS } from "../lib/deviceSignOut";
import { resetPushLocal } from "../lib/pushLocal";
import { scheduleReview, type ReviewRating } from "../lib/review";
import { createId, nowIso } from "../lib/id";
import { isReminderNotificationId } from "../lib/reminderIds";
import { cleanResourceContent, makeGroupInviteCode, resourceChanges, withResourceRevision, type ResourceContent } from "../lib/groups";
import { ShareUserError, isRestorableEntity, restoredPayload, restoredUpdatedAt, type RestoreVersion } from "../lib/sharing";
import { FILE_TEXT, RESTORE_TEXT, SUBJECT_FULL_TEXT, VAULT_BUSY_TEXT } from "../lib/labels";
import { examProgressSubject, isGradePending, stepsStatus, subjectsReachingFull, taskDoneSubject, topicKey } from "../lib/subjectProgress";
import { recordedSubjectIds } from "../lib/grades";
import { collectionTable, dataTables, db, readSnapshotFromDb } from "../lib/db";
import { decryptWithKey, deriveVaultKey, encryptWithKey, makePassphraseVerifier, verifyPassphrase } from "../lib/crypto";
import { checkNewFile, withStoredFile } from "../lib/attachments";
import { forgetKeysOnLock, clearLocalFiles, deleteLocalFiles, forgetMaterialFile, ingestEmbeddedFiles, saveLocalFile, sealLocalFiles, unsealLocalFiles } from "../lib/attachmentFiles";
import { applyDayTaskOrder } from "../lib/calendarTaskOrder";
import { normalizeTaskPatch, taskStatusTransitionPatch } from "../lib/taskTimer";
import {
  COLLECTIONS,
  COLLECTION_BY_ENTITY_TYPE,
  countEntities,
  laterStamp,
  normalizeCollections,
  pickCollections,
  timestampOf,
  type CollectionKey,
  type CollectionsState,
  type SyncableEntity
} from "../lib/collections";
import {
  clearAllLocalData,
  configurePersistence,
  hasVaultKey,
  isPersisted,
  isPersistenceHalted,
  markRemoteApplied,
  persistedCollections,
  requestPersist,
  resetBaseline,
  runExclusive,
  setPersistenceSuspended,
  setVaultSession,
  vaultSession
} from "../lib/persistence";
import {
  advanceTimerState,
  defaultTimer,
  endTimerState,
  finishedSession,
  isTimerIdle,
  loadTimer,
  nextPhase,
  saveTimer,
  sessionFromBlock,
  skipBreakState,
  startCountdownState,
  startStopwatchState,
  startTimerState,
  syncTimerDurations,
  timerElapsedSeconds,
  timerUnsavedSeconds,
  toggleTimerState,
  type FinishedBlock,
  type TimerEvent,
  type TimerFinish,
  type TimerKind,
  type TimerMode,
  type TimerState
} from "../lib/studyTimer";
import { matchTopic, relinkSession, reviewedSessionTimes, sessionEndsInFuture, sessionLinksOf, type SessionEdit, type SessionLinks } from "../lib/studySessions";
import { resolveTimerDurations } from "../lib/timerPrefs";
import type { TimerSettings } from "../types";
import { applyPlanPatch, newExamPlan, normalizeExamPlan, unlinkPlans, type ExamPlanPatch } from "../lib/examPlans";
import { retag, type TaggableType } from "../lib/itemTags";
import type { GroupExamSession } from "../lib/groupExams";
import { useSharedStore } from "./useSharedStore";
import { SubjectDuplicateError, exactDuplicate } from "../lib/subjectIdentity";
// L'unione si carica solo quando serve (fuori dal bundle iniziale): qui basta il tipo.
import type { MovedCounts } from "../lib/subjectMerge";
import { lookFromAccount, validLook, type AppearancePatch } from "../lib/accountLook";

let sessionPassphrase: string | undefined;

export type { TimerState } from "../lib/studyTimer";

export interface RemoteChange {
  collection: CollectionKey;
  id: string;
  /** Entità remota da applicare; null = eliminazione (tombstone). */
  entity: SyncableEntity | null;
  /** Timestamp LWW remoto: se nel frattempo l'entità locale è più recente, la modifica è scartata. */
  stamp?: number;
  force?: boolean;
}

const isRestorableVersion = ({ entityType, payload, entityId }: RestoreVersion) =>
  Boolean(COLLECTION_BY_ENTITY_TYPE[entityType]) && typeof entityId === "string" && isRestorableEntity(entityType, payload, entityId);

/** Inviti a un gruppo accettati o rifiutati: le loro notifiche «accetta o rifiuta» diventano lette. */
export const answeredInviteNotificationsRead = (notifications: AppNotification[], groupId: string, now: string) =>
  notifications.map((item) =>
    item.kind === "invite" && item.linkGroupId === groupId && !item.readAt ? { ...item, readAt: now, updatedAt: now } : item
  );

interface StudyState {
  loading: boolean;
  locked: boolean;
  activeView: AppView;
  settings: UserSettings;
  subjects: Subject[];
  exams: Exam[];
  events: CalendarEvent[];
  tasks: Task[];
  sessions: StudySession[];
  topics: StudyTopic[];
  attachments: Attachment[];
  goals: Goal[];
  notes: Note[];
  tags: Tag[];
  reminders: Reminder[];
  widgets: DashboardWidget[];
  preferences: Preferences[];
  notifications: AppNotification[];
  studyGroups: StudyGroup[];
  groupInvites: GroupInvite[];
  groupResources: GroupResource[];
  groupActivities: GroupActivity[];
  examPlans: ExamPlan[];
  decks: StudyDeck[];
  flashcards: Flashcard[];
  quizzes: Quiz[];
  quizQuestions: QuizQuestion[];
  cardStates: FlashcardState[];
  studyRuns: StudyRun[];
  aiAnalyses: AiAnalysis[];
  aiRequests: AiRequest[];
  studyMarks: StudyMark[];
  timer: TimerState;
  /** Riepilogo aperto di un Timer o Cronometro finito (Salva / Scarta); si riapre dal timer. */
  timerReview: boolean;
  error?: string;
  /** Ultimo errore di salvataggio su IndexedDB (undefined = tutto salvato). */
  persistError?: string;
  /** Password dell'app messa, tolta o blocco in corso: «Blocca» e un secondo cambio sono fermi. */
  vaultBusy: boolean;
  init: () => Promise<void>;
  unlockVault: (passphrase: string) => Promise<void>;
  lockVault: () => Promise<void>;
  enableVault: (passphrase: string, hint?: string) => Promise<void>;
  disableVault: (passphrase?: string) => Promise<void>;
  setActiveView: (view: AppView) => void;
  updateSettings: (settings: Partial<UserSettings>) => Promise<void>;
  addTask: (task: Partial<Task> & Pick<Task, "title">) => Promise<void>;
  reorderDayTasks: (day: string, ids: string[]) => Promise<void>;
  updateTask: (id: string, patch: Partial<Task>) => Promise<void>;
  toggleTask: (id: string) => Promise<void>;
  deleteTask: (id: string) => Promise<void>;
  addEvent: (event: Partial<CalendarEvent> & Pick<CalendarEvent, "title" | "start" | "end">) => Promise<void>;
  updateEvent: (id: string, patch: Partial<CalendarEvent>) => Promise<void>;
  /**
   * Import in blocco da .ics (`icsImportItems`): stesso UID = stesso evento, aggiornato solo se il file
   * dice cose nuove; date escluse e occorrenze modificate diventano righe della serie. Un salvataggio.
   */
  importEvents: (items: import("../lib/ics").IcsImportItem[]) => Promise<{ added: number; updated: number }>;
  /** Applica un piano di sincronizzazione Google Calendar (nuovi/aggiornati/eliminati) in un solo salvataggio. */
  applyGoogleCalendarSync: (plan: { puts: CalendarEvent[]; deletes: string[] }) => Promise<void>;
  /** Importazione selettiva degli appelli pubblici: stesso UID = nessun nuovo evento. */
  importBarbExamSessions: (sessions: BarbExamSession[]) => Promise<{ added: number; skipped: number }>;
  deleteEvent: (id: string) => Promise<void>;
  /**
   * Modifica dall'occorrenza `originalDate` (YYYY-MM-DD nel fuso della serie) della serie `seriesId`:
   * "this" solo quella, "following" quella e le successive (la serie si divide), "all" tutta la serie.
   * `repeat` nella modifica = regola scelta (vuota = non si ripete più). Un solo salvataggio.
   */
  editOccurrence: (seriesId: string, originalDate: string, scope: OccurrenceScope, patch: Partial<CalendarEvent>) => Promise<void>;
  /**
   * Eliminazione con le stesse portate. "following" toglie sempre anche le serie nate da divisioni
   * che continuano dopo; `includeSplits` serve solo con "all" (tutta la famiglia, madre compresa).
   */
  deleteOccurrence: (seriesId: string, originalDate: string, scope: OccurrenceScope, options?: { includeSplits?: boolean }) => Promise<void>;
  /**
   * Crea una materia e ne restituisce l'id. Un doppione certo (stesso nome a meno di maiuscole, accenti
   * e spazi, o lo stesso insegnamento del catalogo) non si crea: lancia `SubjectDuplicateError` con la
   * materia già presente (src/lib/subjectIdentity.ts). Vale per l'app, gli agenti e il connettore remoto.
   */
  addSubject: (subject: Partial<Subject> & Pick<Subject, "name">) => Promise<string>;
  /** Come `addSubject`: rinominare una materia come un'altra (o collegarla a un insegnamento già usato) lancia `SubjectDuplicateError`. */
  updateSubject: (id: string, patch: Partial<Subject>) => Promise<void>;
  /**
   * Unisce `dropId` in `keepId` (doppioni): ogni riferimento passa alla materia che resta, nessun dato
   * si perde, poi `dropId` sparisce (src/lib/subjectMerge.ts). `name`: uno dei due nomi. Lancia un
   * errore con il motivo se l'unione non si può fare (insegnamenti diversi, materia condivisa).
   */
  mergeSubjects: (keepId: string, dropId: string, options?: { name?: string }) => Promise<{ subjectId: string; moved: MovedCounts }>;
  /**
   * Elimina per sempre una materia con i suoi esami (voti compresi) e argomenti; attività, eventi,
   * sessioni e widget restano senza materia, materiali/note/promemoria collegati si staccano.
   */
  deleteSubject: (id: string) => Promise<void>;
  addExam: (exam: Partial<Exam> & Pick<Exam, "subjectId" | "date">, parts?: PartialGrades) => Promise<void>;
  updateExam: (id: string, patch: Partial<Exam>, parts?: PartialGrades) => Promise<void>;
  deleteExam: (id: string) => Promise<void>;
  /** Piano personale di un appello del gruppo: lo crea alla prima scelta (serve l'appello), poi lo aggiorna. */
  planExam: (sessionId: string, patch: ExamPlanPatch, session?: GroupExamSession, groupName?: string) => Promise<ExamPlan | null>;
  removeExamPlan: (id: string) => Promise<void>;
  addReminder: (input: Pick<Reminder, "title" | "remindAt"> & Partial<Pick<Reminder, "linkedEntityType" | "linkedEntityId">>) => Promise<Reminder>;
  updateReminder: (id: string, patch: Partial<Pick<Reminder, "title" | "remindAt" | "done">>) => Promise<void>;
  deleteReminder: (id: string) => Promise<void>;
  /** Aggiunge e toglie etichette su più elementi di un tipo; restituisce quanti sono cambiati. */
  retagItems: (type: TaggableType, ids: string[], add: string[], remove: string[]) => Promise<number>;
  /** Con `id` (modulo "Aggiungi studio fatto") una sessione già presente non si aggiunge di nuovo. */
  addSession: (session: Partial<StudySession> & Pick<StudySession, "title">) => Promise<void>;
  updateSession: (id: string, patch: Partial<StudySession>) => Promise<void>;
  /** Restituisce i collegamenti tolti (obiettivi, file, note, promemoria) per "Annulla". */
  deleteSession: (id: string) => Promise<SessionLinks>;
  /** Annulla dopo Elimina: la sessione torna (updatedAt nuovo, vince sulla sync) con i suoi collegamenti, senza doppioni. */
  restoreSession: (session: StudySession, links?: SessionLinks) => Promise<void>;
  /** Crea argomenti da ripassare; restituisce quanti sono stati aggiunti (i duplicati per materia vengono saltati). */
  addTopics: (topics: Array<Partial<StudyTopic> & Pick<StudyTopic, "title" | "subjectId">>) => Promise<number>;
  updateTopic: (id: string, patch: Partial<StudyTopic>) => Promise<void>;
  deleteTopic: (id: string) => Promise<void>;
  /** Registra un ripasso con la valutazione dello studente e pianifica il successivo. */
  reviewTopic: (id: string, rating: ReviewRating) => Promise<void>;
  /** Aggiorna le preferenze personali sincronizzate (entità unica "main"). */
  updatePreferences: (patch: PreferencesPatch) => Promise<void>;
  /** Tema e colori: sul dispositivo e nelle preferenze dell'account (seguono l'account). Valori non validi ignorati. */
  updateAppearance: (patch: AppearancePatch) => Promise<void>;
  /** Crea una notifica dell'account (max 200 conservate, le più vecchie vengono potate). */
  addNotification: (notification: Partial<AppNotification> & Pick<AppNotification, "kind" | "title">) => Promise<string>;
  /**
   * Ripristina una versione salvata nella cronologia come nuova versione locale (poi sync normale).
   * Solo elementi dei tipi che la condivisione copre; il contenuto lo hanno scritto altri, quindi
   * un tipo diverso, un `id` mancante o una versione che non è di `entityId` (l'elemento di cui la
   * cronologia parla) lanciano un errore senza scrivere nulla.
   */
  restoreEntity: (version: RestoreVersion) => Promise<void>;
  /**
   * Più versioni insieme (un solo salvataggio e una sola sync), per annullare le modifiche di una
   * persona. Le versioni non valide si saltano; restituisce quante sono state ripristinate.
   */
  restoreEntities: (versions: readonly RestoreVersion[]) => Promise<number>;
  markNotificationRead: (id: string) => Promise<void>;
  /** Segna lette, con un solo salvataggio, le notifiche non lette che rispettano la condizione. */
  markNotificationsReadWhere: (match: (item: AppNotification) => boolean) => Promise<void>;
  markAllNotificationsRead: () => Promise<void>;
  deleteNotification: (id: string) => Promise<void>;
  /** Crea un gruppo di studio con l'utente corrente come proprietario. */
  createStudyGroup: (group: Partial<StudyGroup> & Pick<StudyGroup, "name">, owner: Pick<GroupMember, "userId" | "displayName" | "email">) => Promise<string>;
  updateStudyGroup: (id: string, patch: Partial<StudyGroup>) => Promise<void>;
  deleteStudyGroup: (id: string) => Promise<void>;
  /** Crea un invito pendente (per email e/o codice condivisibile). */
  createGroupInvite: (invite: Partial<GroupInvite> & Pick<GroupInvite, "groupId" | "groupName" | "fromUserId" | "fromDisplayName" | "code">) => Promise<string>;
  /**
   * Risposta a un invito ricevuta dal server: «accepted»/«declined» lo segnano, «withdrawn» (invito o
   * gruppo non più esistenti) lo toglie. I membri arrivano dal server, non si toccano qui. In ogni caso
   * la notifica «accetta o rifiuta» diventa letta.
   */
  settleGroupInvite: (inviteId: string, outcome: "accepted" | "declined" | "withdrawn") => Promise<void>;
  /** Entra in un gruppo tramite codice di invito; errore se il codice non esiste. */
  joinGroupByCode: (code: string, member: Pick<GroupMember, "userId" | "displayName" | "email">) => Promise<string>;
  addGroupResource: (resource: Partial<GroupResource> & Pick<GroupResource, "groupId" | "kind" | "title" | "addedByUserId" | "addedByDisplayName">) => Promise<string>;
  /**
   * Nuovo contenuto di un annuncio, con la versione sostituita tra le precedenti (gruppi solo locali o
   * server senza la colonna delle versioni). false se non cambia nulla.
   */
  updateGroupResource: (id: string, content: ResourceContent, editor: { userId: string; displayName: string }) => Promise<boolean>;
  toggleResourcePin: (id: string) => Promise<void>;
  deleteGroupResource: (id: string) => Promise<void>;
  logGroupActivity: (groupId: string, actorDisplayName: string, text: string) => Promise<GroupActivity>;
  addAttachment: (file: File, link?: { type?: Attachment["linkedEntityType"]; id?: string }) => Promise<void>;
  addExternalAttachment: (
    url: string,
    name: string,
    description?: string,
    link?: { type?: Attachment["linkedEntityType"]; id?: string }
  ) => Promise<void>;
  updateAttachment: (id: string, patch: Partial<Attachment>) => Promise<void>;
  deleteAttachment: (id: string) => Promise<void>;
  /**
   * File caricati nello spazio file dell'account (src/lib/attachmentSync.ts): la riga perde il `dataUrl` e
   * diventa `storedFile: "cloud"`. Con `dataUrl` solo se è ancora quello caricato. `missing`: materiali
   * non più presenti (eliminati durante il caricamento: l'oggetto va tolto).
   */
  markAttachmentsStored: (items: readonly { id: string; dataUrl?: string }[]) => Promise<{ stored: string[]; missing: string[] }>;
  addGoal: (goal: Partial<Goal> & Pick<Goal, "title">) => Promise<void>;
  updateGoal: (id: string, patch: Partial<Goal>) => Promise<void>;
  /** Elimina un obiettivo («Annulla»: restoreEntities con la copia di prima). */
  deleteGoal: (id: string) => Promise<void>;
  updateNote: (id: string, patch: Partial<Pick<Note, "title" | "body">>) => Promise<void>;
  /** Elimina una nota («Annulla»: restoreEntities con la copia di prima). */
  deleteNote: (id: string) => Promise<void>;
  /** Sostituisce tutti i dati (import backup completo). Le differenze vengono propagate al cloud. */
  replaceAllData: (snapshot: Partial<StudySnapshot>) => Promise<void>;
  /** Unisce i dati per id: vince la versione con updatedAt più recente (import backup parziale). */
  mergeData: (snapshot: Partial<StudySnapshot>) => Promise<{ added: number; updated: number }>;
  /** Applica modifiche arrivate dal cloud senza riaccodarle nell'outbox. */
  applyRemoteChanges: (changes: RemoteChange[]) => Promise<void>;
  /**
   * Reset del workspace. `propagate=false` svuota solo questo dispositivo (outbox inclusa);
   * `propagate=true` elimina le entità anche dal cloud tramite tombstone.
   * File dei materiali: con `propagate` o `wipeFiles` via tutte le copie locali; altrimenti restano
   * quelle ancora da caricare (unica copia, tornano col loro materiale).
   */
  resetAllData: (options?: { propagate?: boolean; wipeFiles?: boolean }) => Promise<void>;
  retryPersist: () => Promise<void>;
  /** Avvia un blocco Pomodoro (`mode`: durata di partenza; `subjectId` null = nessuna materia). */
  startStudyTimer: (mode: TimerMode, options?: { subjectId?: string | null }) => void;
  /** Avvia (da fermo, con le durate attuali della materia), mette in pausa o riprende. */
  toggleStudyTimer: () => void;
  /**
   * Scarta il blocco o la sessione in corso: timer fermo, stessa materia. false = non ha azzerato
   * (un'altra scheda aveva uno stato più recente, preso al suo posto): niente "Annulla".
   */
  resetStudyTimer: (mode?: TimerMode) => boolean;
  /** Chiude la fase scaduta; a fine blocco Pomodoro salva la sessione (una volta sola). */
  settleStudyTimer: () => TimerEvent | null;
  startStopwatch: (subjectId?: string | null) => void;
  /** Avvia il Timer (conto alla rovescia): `minutes` esplicito (agenti) o la durata ricordata. */
  startCountdown: (minutes?: number, subjectId?: string | null) => void;
  /** "Termina e salva": salva il tempo studiato e azzera il timer in un colpo solo (agenti, Pomodoro). */
  finishStudyTimer: () => TimerFinish;
  /** "Termina" di Timer e Cronometro: il tempo si ferma e si apre il riepilogo prima di salvare. */
  endStudyTimer: () => { status: "review" | "too-short" | "idle" };
  setTimerReviewOpen: (open: boolean) => void;
  /**
   * "Salva" del riepilogo di Timer e Cronometro: i campi corretti vincono su quelli del timer.
   * "future": con i minuti corretti la sessione finirebbe dopo adesso (non si salva).
   */
  saveTimerReview: (edit: SessionEdit) => { status: "saved"; session: StudySession } | { status: "too-short" } | { status: "idle" } | { status: "future" };
  skipBreak: () => void;
  setTimerKind: (kind: TimerKind) => void;
  setTimerSubject: (subjectId: string | null) => void;
  /** "Cosa studi?" e tipo di sessione; `topicId` null toglie l'argomento (che deve essere della materia scelta). */
  setTimerDetails: (details: { title?: string; template?: StudySession["template"]; topicId?: string | null }) => void;
  markTimerTargetNotified: () => void;
  /** "Annulla" dopo Scarta: rimette lo stato precedente se nel frattempo non è partito altro. */
  restoreStudyTimer: (previous: TimerState) => boolean;
  /** Stato del timer cambiato in un'altra scheda. */
  reloadStudyTimer: () => void;
  /** Durate della materia e/o generali (null = togli); il timer fermo prende subito le nuove. */
  saveTimerSettings: (change: { subjectId?: string | null; subject?: TimerSettings | null; defaults?: TimerSettings | null }) => Promise<void>;
}

type StoreState = StudyState;

export type PreferencesPatch = Partial<
  Pick<
    Preferences,
    "displayName" | "avatarDataUrl" | "weeklyTargetMinutes" | "degreeCfu" | "showBarb" | "degreeProgram" | "sbThesisGrade" | "barbThesisPoints" | "abroad" | "timer" | "eventTypeColors" | "pushReminders" | "distinctSubjectPairs" | "subjectSort" | "subjectOrder"
  >
>;

// Un'entità salvata da una versione precedente può non avere i campi nuovi: si completano con i
// predefiniti. La cache per riferimento mantiene l'oggetto stabile (selettori Zustand).
const completedPreferences = new WeakMap<Preferences, Preferences>();

/** Preferenze dell'account o valori predefiniti (oggetto stabile: sicuro nei selettori). */
export const selectPreferences = (state: Pick<CollectionsState, "preferences">): Preferences => {
  const stored = state.preferences.find((item) => item.id === PREFERENCES_ID);
  if (!stored) return DEFAULT_PREFERENCES;
  let complete = completedPreferences.get(stored);
  if (!complete) {
    complete = { ...DEFAULT_PREFERENCES, ...stored };
    completedPreferences.set(stored, complete);
  }
  return complete;
};

/**
 * Il vecchio profilo (nome e foto) viveva nelle impostazioni del dispositivo: restava lo stesso
 * anche cambiando account e non si sincronizzava. Alla prima apertura diventa un'entità
 * `preferences` sincronizzata; il campo locale viene svuotato.
 */
const migrateLegacyProfile = (collections: CollectionsState, settings: UserSettings) => {
  const legacy = settings.profile;
  if (collections.preferences.length || (!legacy?.displayName?.trim() && !legacy?.avatarDataUrl)) return null;
  const now = nowIso();
  const preferences: Preferences = {
    ...DEFAULT_PREFERENCES,
    tags: [],
    createdAt: now,
    updatedAt: now,
    displayName: legacy.displayName?.trim() ?? "",
    avatarDataUrl: legacy.avatarDataUrl ?? ""
  };
  return { preferences: [preferences], settings: { ...settings, profile: { displayName: "", avatarDataUrl: "" }, updatedAt: now } };
};

export const snapshotFromState = (state: CollectionsState): StudySnapshot => ({
  version: 1,
  exportedAt: nowIso(),
  ...pickCollections(state)
});

// Record (non array) per avere un errore di compilazione se si aggiunge una vista senza elencarla.
const applySnapshot = (snapshot: Partial<StudySnapshot>): CollectionsState => {
  const collections = normalizeCollections(snapshot);
  return { ...collections, examPlans: collections.examPlans.map(normalizeExamPlan).filter((plan): plan is ExamPlan => plan !== null) };
};

const taskDefaults = (task: Partial<Task> & Pick<Task, "title">): Task => {
  const createdAt = nowIso();
  return {
    id: createId("task"),
    createdAt,
    updatedAt: createdAt,
    archived: false,
    tags: task.tags ?? [],
    title: task.title,
    description: task.description ?? "",
    priority: task.priority ?? "medium",
    dueDate: task.dueDate,
    subjectId: task.subjectId,
    status: task.status ?? "todo",
    subtasks: task.subtasks ?? [],
    attachmentIds: task.attachmentIds ?? [],
    notes: task.notes ?? "",
    estimatedMinutes: task.estimatedMinutes ?? 45,
    actualMinutes: task.actualMinutes,
    completedAt: task.completedAt ?? (task.status === "done" ? createdAt : undefined),
    timerStartedAt: task.timerStartedAt,
    timerAccumulatedSeconds: task.timerAccumulatedSeconds,
    timerLastReminderAt: task.timerLastReminderAt,
    energy: task.energy ?? "medium",
    difficulty: task.difficulty ?? 2,
    importance: task.importance ?? 3,
    cover: task.cover,
    // Peso 1 è il predefinito: non si scrive, così le attività di prima e quelle nuove restano uguali.
    ...(task.progressWeight !== undefined && task.progressWeight !== 1 ? { progressWeight: task.progressWeight } : {})
  };
};

/**
 * Ripristino completo: le entità uguali a quelle attuali restano invariate (nessuna scrittura),
 * le altre ricevono updatedAt = adesso. Senza questo, con la sync attiva il server (LWW)
 * rifiuterebbe le versioni del backup, più vecchie, e il pull le riporterebbe allo stato cloud.
 */
const restoredCollections = (incoming: CollectionsState, current: CollectionsState): CollectionsState => {
  const now = nowIso();
  const result = {} as Record<CollectionKey, SyncableEntity[]>;
  for (const key of COLLECTIONS) {
    const existing = new Map((current[key] as unknown as SyncableEntity[]).map((item) => [item.id, item]));
    result[key] = (incoming[key] as unknown as SyncableEntity[]).map((item) => {
      const local = existing.get(item.id);
      if (local && JSON.stringify(local) === JSON.stringify(item)) return local;
      return { ...item, updatedAt: now };
    });
  }
  return result as unknown as CollectionsState;
};

const errorText = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

/** Sessione dell'account salvata da supabase-js su questo dispositivo (null = nessuna, "?" = illeggibile). */
const readStoredAuth = (): string | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage.getItem(AUTH_STORAGE_KEYS[0]);
  } catch {
    return "?";
  }
};

/** Persiste senza propagare l'errore ai chiamanti UI: l'errore resta visibile in `persistError`. */
const commit = async () => {
  try {
    await requestPersist();
  } catch {
    // già esposto tramite persistError; il prossimo flush ritenta con il diff completo
  }
};

const DENSITIES: Record<UserSettings["density"], true> = { comfortable: true, compact: true };
const INITIAL_VIEWS: Record<UserSettings["initialView"], true> = {
  last: true,
  dashboard: true,
  calendar: true,
  tasks: true,
  study: true,
  subjects: true,
  exams: true,
  career: true,
  materials: true,
  goals: true,
  stats: true,
  barb: true,
  groups: true,
  sharing: true,
  learn: true,
  settings: true
};

const sanitizeSettingsPatch = (patch: Partial<UserSettings>): Partial<UserSettings> => {
  const next: Partial<UserSettings> = { ...patch };
  if ("themeMode" in next) {
    const { themeMode } = validLook({ themeMode: next.themeMode });
    if (themeMode) next.themeMode = themeMode;
    else delete next.themeMode;
  }
  if ("palette" in next) {
    const { palette } = validLook({ palette: next.palette });
    if (palette) next.palette = palette;
    else delete next.palette;
  }
  if ("density" in next && !(typeof next.density === "string" && Object.hasOwn(DENSITIES, next.density))) {
    delete next.density;
  }
  if ("initialView" in next && !(typeof next.initialView === "string" && Object.hasOwn(INITIAL_VIEWS, next.initialView))) {
    delete next.initialView;
  }
  return next;
};

// Ogni modifica porta l'ora: tra due schede vince lo stato più recente (vedi settleStudyTimer). Mai
// prima dello stato attuale: l'ha potuto scrivere un altro dispositivo, o l'assistente remoto, con
// l'orologio avanti, e una modifica fatta qui subito dopo deve comunque vincere (src/lib/timerCloud.ts).
const setTimerState = (set: (partial: Partial<StoreState>) => void, timer: TimerState, options?: { changedAt?: number }) => {
  if (isPersistenceHalted()) return;
  const current = useStudyStore.getState().timer.changedAt ?? 0;
  const stamped = { ...timer, changedAt: options?.changedAt ?? Math.max(Date.now(), Math.floor(current) + 1) };
  saveTimer(stamped);
  set({ timer: stamped });
};

/** Durate del timer per una materia: materia → preferenze → predefiniti. */
const timerDurationsFor = (state: Pick<StoreState, "subjects" | "preferences">, subjectId?: string) =>
  resolveTimerDurations(subjectId ? state.subjects.find((subject) => subject.id === subjectId)?.timer : undefined, selectPreferences(state).timer);

const knownSubjectId = (state: Pick<StoreState, "subjects">, subjectId?: string | null) =>
  subjectId && state.subjects.some((subject) => subject.id === subjectId) ? subjectId : undefined;

/** Argomento valido per il timer: esiste ed è della materia scelta (senza materia nessun argomento). */
const topicFor = (state: Pick<StoreState, "topics">, subjectId?: string, topicId?: string) =>
  subjectId && topicId && state.topics.some((topic) => topic.id === topicId && topic.subjectId === subjectId) ? topicId : undefined;

/**
 * Timer su un'altra materia. L'argomento è della materia: il testo scritto a mano resta (si può
 * scrivere prima e scegliere la materia dopo) e diventa l'argomento della nuova materia se ne ha uno
 * con quel nome; il nome di un argomento scelto se ne va con il suo argomento.
 */
const timerForSubject = (state: Pick<StoreState, "topics">, timer: TimerState, subjectId: string | undefined): TimerState => {
  const next: TimerState = { ...timer, subjectId };
  delete next.topicId;
  const title = timer.title ?? "";
  const match = title.trim() ? matchTopic(title, state.topics, subjectId) : undefined;
  const picked = timer.topicId ? state.topics.find((topic) => topic.id === timer.topicId) : undefined;
  if (match) next.topicId = match.id;
  else if (picked && matchTopic(title, [picked], picked.subjectId)) next.title = "";
  return next;
};

/**
 * La persona sceglie materia o durate: un blocco non ancora avviato torna sulle sue durate anche
 * se un agente l'aveva preparato da 45 o 90 minuti (`mode` classic / deep-focus).
 */
const chosenByUser = (timer: TimerState): TimerState =>
  timer.mode !== "pomodoro" && timer.kind === "pomodoro" && isTimerIdle(timer) ? { ...timer, mode: "pomodoro" } : timer;

export const useStudyStore = create<StudyState>((set, get) => {
  configurePersistence({
    getState: () => {
      const state = get();
      return { collections: pickCollections(state), settings: state.settings, locked: state.locked || state.loading };
    },
    onError: (message) => {
      if (get().persistError !== message) set({ persistError: message });
    },
    replace: (patch) => set(patch as Partial<StoreState>)
  });

  const detachLinked = (type: string, id: string) =>
    <T extends { linkedEntityType?: string; linkedEntityId?: string; updatedAt: string }>(item: T) =>
      item.linkedEntityType === type && item.linkedEntityId === id
        ? { ...item, linkedEntityType: undefined, linkedEntityId: undefined, updatedAt: nowIso() }
        : item;

  /**
   * Materie che la modifica appena fatta porta al 100% (vedi `subjectsReachingFull`): diventano
   * «Completata», con il voto da registrare, nello stesso salvataggio della modifica. Vale per l'app e
   * per gli agenti (anche il connettore remoto esegue queste azioni). Restituisce le materie cambiate.
   */
  const completeFullSubjects = (before: Pick<StoreState, "tasks" | "exams">, candidates: Array<string | undefined>) => {
    const after = get();
    const ids = subjectsReachingFull(after.subjects, candidates, before, after);
    if (!ids.length) return [];
    const now = nowIso();
    set((state) => ({ subjects: state.subjects.map((subject) => (ids.includes(subject.id) ? { ...subject, status: "completed" as const, updatedAt: now } : subject)) }));
    return ids;
  };

  /**
   * Avviso nelle notifiche per ogni materia completata da sola: si vede anche se l'ha fatto un agente.
   * Solo se il voto manca davvero: una materia con il voto già nel libretto non è «da registrare».
   */
  const notifyFullSubjects = async (ids: readonly string[]) => {
    if (!ids.length) return;
    const recorded = recordedSubjectIds(get().exams);
    for (const id of ids) {
      const subject = get().subjects.find((item) => item.id === id);
      if (!subject || !isGradePending(subject, recorded)) continue;
      await get()
        .addNotification({ kind: "system", title: SUBJECT_FULL_TEXT.title(subject.name), body: SUBJECT_FULL_TEXT.body, linkView: "subjects" })
        .catch(() => undefined);
    }
  };

  const rollbackCollections = (before: CollectionsState, applied: Partial<CollectionsState>) => {
    const rollback: Partial<CollectionsState> = {};
    const current = get();
    for (const key of COLLECTIONS) {
      if (applied[key] && current[key] === applied[key]) {
        (rollback as Record<string, unknown>)[key] = before[key];
      }
    }
    set(rollback as Partial<StoreState>);
  };

  /**
   * Un'altra scheda ha cambiato il timer dopo questa (evento "storage" perso, scheda tornata dalla
   * cache): si prende il suo stato e l'azione chiesta qui non si fa (true). Come reloadStudyTimer.
   */
  const adoptNewerTimer = () => {
    const stored = loadTimer();
    if ((stored.changedAt ?? 0) <= (get().timer.changedAt ?? 0)) return false;
    set(stored.ended ? { timer: stored } : { timer: stored, timerReview: false });
    return true;
  };

  /** Blocco di studio finito → sessione completata. Id già presente (altra scheda, ricarica) → nulla. */
  const saveTimerBlock = (block: FinishedBlock): StudySession | null => {
    const state = get();
    const id = block.sessionId ?? createId("session");
    if (state.sessions.some((session) => session.id === id)) return null;
    const session = sessionFromBlock({ ...block, sessionId: id }, { subjects: state.subjects, now: nowIso() });
    set((current) => ({ sessions: [session, ...current.sessions] }));
    void commit();
    return session;
  };

  /**
   * Password dell'app messa o tolta, o blocco: uno alla volta. Un blocco arrivato mentre «Togli la
   * password» decifrava i file svuotava memoria e stato salvato, e la riscrittura copiava tabelle vuote
   * togliendo il vault: dati persi (revisione A6). Ora il secondo passo è rifiutato con un messaggio.
   */
  let vaultOp = false;
  let initGeneration = 0;
  const vaultStep = async <T,>(busyMessage: string, run: () => Promise<T>): Promise<T> => {
    if (vaultOp) throw new Error(busyMessage);
    vaultOp = true;
    set({ vaultBusy: true });
    try {
      return await run();
    } finally {
      vaultOp = false;
      set({ vaultBusy: false });
    }
  };

  /** «Togli la password»: i dati tornano in chiaro su questo dispositivo (dentro vaultStep). */
  const removeVault = async (passphrase?: string) => {
    const currentPassphrase = sessionPassphrase ?? passphrase;
    if (!currentPassphrase) throw new Error("Serve la passphrase per disattivare il vault.");

    await commit();
    // Bloccato: la memoria è vuota e la copia vera è quella cifrata. Sbloccato: si copia ciò che è su
    // disco al momento della riscrittura (persistedCollections, dentro runExclusive), mai uno stato
    // preso prima dell'attesa e poi rimesso in memoria (P8).
    let unlocked: CollectionsState | null = null;
    // La chiave serve anche per i file dei materiali: se la sessione non ce l'ha, si ricava.
    let fileKey = vaultSession().key;
    if (get().locked || !fileKey) {
      const vault = await db.vault.get("main");
      if (!vault) throw new Error("Vault locale non trovato.");
      const key = await deriveVaultKey(currentPassphrase, vault.salt, vault.iterations);
      try {
        const snapshot = applySnapshot(JSON.parse(await decryptWithKey(vault, key)) as StudySnapshot);
        if (get().locked) unlocked = snapshot;
      } catch {
        throw new Error("Passphrase non valida.");
      }
      fileKey = key;
    }
    if (!unlocked && (get().locked || !hasVaultKey())) throw new Error(VAULT_BUSY_TEXT.interrupted);
    // Prima di togliere il vault: i file dei materiali tornano in chiaro con la sua chiave. Dopo,
    // senza il record del vault (il suo salt), non si potrebbero più decifrare.
    await unsealLocalFiles(fileKey);

    const settings: UserSettings = {
      ...get().settings,
      security: {
        mode: "standard",
        backupEncryptionDefault: true
      },
      updatedAt: nowIso()
    };
    await runExclusive(async () => {
      // Bloccato durante l'attesa (file, salvataggio): memoria e stato salvato sono vuoti e la sola
      // copia è quella cifrata. Si rifiuta prima di scrivere: il vault resta, i file si ricifrano.
      if (!unlocked && (get().locked || !hasVaultKey())) {
        await sealLocalFiles(fileKey).catch(() => undefined);
        throw new Error(VAULT_BUSY_TEXT.interrupted);
      }
      const collections = unlocked ?? persistedCollections();
      try {
        await db.transaction("rw", [db.settings, db.vault, ...dataTables], async () => {
          await db.settings.put(settings);
          for (const key of COLLECTIONS) {
            const table = collectionTable(key);
            await table.clear();
            const items = collections[key] as unknown as SyncableEntity[];
            if (items.length) await table.bulkPut(items);
          }
          await db.vault.clear();
        });
      } catch (error) {
        await sealLocalFiles(fileKey).catch(() => undefined);
        throw error;
      }
      // Nello stesso passo, prima di qualunque salvataggio in coda: da qui si scrive in chiaro.
      sessionPassphrase = undefined;
      setVaultSession(false, null);
      if (unlocked) {
        resetBaseline(unlocked, settings);
        setPersistenceSuspended(false);
        set({ settings, locked: false, ...unlocked });
      } else {
        // Le modifiche arrivate durante la riscrittura restano in memoria e nello stato da salvare:
        // il salvataggio qui sotto le scrive in chiaro, in coda per il cloud se sono di qui.
        set({ settings, locked: false });
      }
    });
    await commit();
  };

  return {
    loading: true,
    locked: false,
    vaultBusy: false,
    activeView: "dashboard",
    settings: defaultSettings(),
    ...applySnapshot(createEmptySnapshot()),
    timer: typeof window === "undefined" ? defaultTimer() : loadTimer(),
    // Un Timer o Cronometro finito prima di chiudere l'app riapre il riepilogo (lo fa il watcher all'avvio).
    timerReview: false,

    init: async () => {
      const gen = ++initGeneration;
      set({ loading: true, error: undefined });
      // Scheda rimasta sulla guardia (activeTab.ts) e poi diventata attiva: il timer letto all'apertura
      // della pagina può essere vecchio; quello su disco (anche avviato nell'altra scheda) vince.
      get().reloadStudyTimer();
      try {
        const savedSettings = await db.settings.get("settings");
        if (gen !== initGeneration) return;
        const settings = savedSettings ? upgradeSettings(savedSettings) : defaultSettings();
        if (!savedSettings || savedSettings.schemaVersion !== settings.schemaVersion) {
          // Impostazioni mancanti NON implicano workspace vuoto: i dati esistenti restano.
          await db.settings.put(settings);
          if (gen !== initGeneration) return;
        }
        const vault = await db.vault.get("main");
        if (gen !== initGeneration) return;

        if (settings.security.mode === "vault" && vault) {
          setPersistenceSuspended(true);
          setVaultSession(true, null);
          resetBaseline(applySnapshot(createEmptySnapshot()), settings);
          set({
            settings,
            activeView: startView(settings),
            locked: true,
            loading: false,
            ...applySnapshot(createEmptySnapshot())
          });
          return;
        }

        // Nota: la vecchia "pulizia mock legacy" cancellava a ogni avvio materie/task/tag
        // dell'utente con nomi comuni (es. "Economia", tag "urgente") e tutti i widget. Rimossa.
        const snapshot = applySnapshot(await readSnapshotFromDb());
        if (gen !== initGeneration) return;

        setVaultSession(false, null);
        setPersistenceSuspended(false);
        resetBaseline(snapshot, settings);
        set({
          settings,
          activeView: startView(settings),
          locked: false,
          loading: false,
          ...snapshot
        });
        const migrated = migrateLegacyProfile(snapshot, settings);
        if (migrated) {
          set(migrated);
          await commit();
        }
      } catch (error) {
        if (gen !== initGeneration) return;
        set({ loading: false, error: errorText(error, "Errore di avvio.") });
      }
    },

    unlockVault: async (passphrase) => {
      const settings = get().settings;
      const vault = await db.vault.get("main");
      if (!vault) throw new Error("Vault locale non trovato.");
      // Una sola derivazione PBKDF2: la chiave serve sia a decifrare sia ai salvataggi successivi.
      const key = await deriveVaultKey(passphrase, vault.salt, vault.iterations);
      let raw: string;
      try {
        raw = await decryptWithKey(vault, key);
      } catch {
        if (settings.security.verifierSalt && settings.security.verifierHash) {
          const ok = await verifyPassphrase(passphrase, settings.security.verifierSalt, settings.security.verifierHash);
          if (ok) throw new Error("Vault corrotto: la passphrase è corretta ma i dati non sono decifrabili.");
        }
        throw new Error("Passphrase non valida.");
      }
      const snapshot = applySnapshot(JSON.parse(raw) as StudySnapshot);
      sessionPassphrase = passphrase;
      setVaultSession(true, key);
      resetBaseline(snapshot, settings);
      setPersistenceSuspended(false);
      set({ locked: false, ...snapshot, activeView: startView(settings), error: undefined });
      // File dei materiali rimasti in chiaro (attivazione interrotta): si cifrano ora.
      void sealLocalFiles(key).catch((error) => {
        const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
        set({ persistError: `Alcuni file locali non sono stati cifrati${detail}.` });
      });
      const migrated = migrateLegacyProfile(snapshot, settings);
      if (migrated) {
        set(migrated);
        await commit();
      }
    },

    lockVault: () =>
      vaultStep(VAULT_BUSY_TEXT.lock, async () => {
        if (get().loading) return;
        initGeneration += 1;
        // Salva prima eventuali modifiche in coda: dopo il lock lo stato in memoria viene svuotato.
        await requestPersist();
        setPersistenceSuspended(true);
        setVaultSession(true, null);
        sessionPassphrase = undefined;
        const empty = applySnapshot(createEmptySnapshot());
        resetBaseline(empty, get().settings);
        set({ locked: true, ...empty, activeView: "dashboard" });
      }),

    enableVault: (passphrase, hint) =>
      vaultStep(VAULT_BUSY_TEXT.switching, async () => {
        // Già attiva: una seconda chiave lascerebbe i file dei materiali cifrati con la prima, persa.
        if (get().settings.security.mode === "vault") throw new Error(VAULT_BUSY_TEXT.alreadyOn);
        if (get().locked) throw new Error(VAULT_BUSY_TEXT.interrupted);
        await commit();
        const verifier = await makePassphraseVerifier(passphrase);
        const settings: UserSettings = {
          ...get().settings,
          security: {
            ...get().settings.security,
            mode: "vault",
            backupEncryptionDefault: true,
            passphraseHint: hint,
            verifierSalt: verifier.salt,
            verifierHash: verifier.hash
          },
          updatedAt: nowIso()
        };
        const key = await deriveVaultKey(passphrase);
        await runExclusive(async () => {
          // Bloccato nel frattempo: memoria e stato salvato sono vuoti, cifrarli cancellerebbe tutto.
          if (get().locked) throw new Error(VAULT_BUSY_TEXT.interrupted);
          // Ciò che è su disco ora (nessun salvataggio a metà): le modifiche arrivate durante la
          // derivazione della chiave o la scrittura restano differenze e le cifra il salvataggio dopo.
          const collections = persistedCollections();
          const record = await encryptWithKey(JSON.stringify(snapshotFromState(collections)), key);
          await db.transaction("rw", [db.settings, db.vault, ...COLLECTIONS.map((c) => db[c])], async () => {
            await db.settings.put(settings);
            await db.vault.put(record);
            await Promise.all(COLLECTIONS.map((c) => db[c].clear()));
          });
          // Nello stesso passo, prima di qualunque salvataggio in coda: da qui si scrive cifrato.
          sessionPassphrase = passphrase;
          setVaultSession(true, key);
          set({ settings, locked: false });
        });
        await commit();
        // Anche i file dei materiali su questo dispositivo: se si interrompe, lo sblocco finisce il lavoro.
        try {
          await sealLocalFiles(key);
        } catch (error) {
          const detail = error instanceof Error && error.message ? `: ${error.message}` : "";
          const message = `Protezione attivata, ma non è stato possibile cifrare alcuni file locali${detail}. Verranno cifrati al prossimo sblocco.`;
          set({ persistError: message });
          throw new Error(message);
        }
      }),

    disableVault: (passphrase) =>
      vaultStep(VAULT_BUSY_TEXT.switching, () => removeVault(passphrase)),

    setActiveView: (view) => set({ activeView: view }),

    updateSettings: async (patch) => {
      const clean = sanitizeSettingsPatch(patch);
      const settings = {
        ...get().settings,
        ...clean,
        profile: clean.profile ? { ...get().settings.profile, ...clean.profile } : get().settings.profile,
        security: clean.security ? { ...get().settings.security, ...clean.security } : get().settings.security,
        updatedAt: nowIso()
      };
      set({ settings });
      await commit();
    },

    addTask: async (task) => {
      set((state) => ({ tasks: [taskDefaults(task), ...state.tasks] }));
      await commit();
    },

    reorderDayTasks: async (day, ids) => {
      const current = get().tasks;
      const tasks = applyDayTaskOrder(current, day, ids);
      if (tasks === current && !get().persistError) return;
      if (tasks !== current) set({ tasks });
      await commit();
      if (get().persistError) throw new Error("Non è stato possibile salvare l’ordine sul dispositivo.");
    },

    updateTask: async (id, patch) => {
      const before = get();
      set((state) => ({
        tasks: state.tasks.map((task) => {
          if (task.id !== id) return task;
          // Passaggi tutti spuntati = attività fatta; uno tolto a un'attività fatta la riapre. Lo stato
          // passa dalla transizione normale (completedAt, timer), come se lo avesse scelto la persona.
          const status = stepsStatus(task, patch);
          return { ...task, ...normalizeTaskPatch(task, status ? { ...patch, status } : patch), updatedAt: nowIso() };
        })
      }));
      const full = completeFullSubjects(before, [taskDoneSubject(before.tasks.find((task) => task.id === id), get().tasks.find((task) => task.id === id))]);
      await commit();
      await notifyFullSubjects(full);
    },

    toggleTask: async (id) => {
      const before = get();
      set((state) => ({
        tasks: state.tasks.map((task) =>
          task.id === id
            ? { ...task, ...taskStatusTransitionPatch(task, task.status === "done" ? "todo" : "done"), updatedAt: nowIso() }
            : task
        )
      }));
      const full = completeFullSubjects(before, [taskDoneSubject(before.tasks.find((task) => task.id === id), get().tasks.find((task) => task.id === id))]);
      await commit();
      await notifyFullSubjects(full);
    },

    deleteTask: async (id) => {
      const detach = detachLinked("task", id);
      set((state) => ({
        tasks: state.tasks.filter((task) => task.id !== id),
        goals: state.goals.map((goal) =>
          goal.linkedTaskIds.includes(id)
            ? { ...goal, linkedTaskIds: goal.linkedTaskIds.filter((taskId) => taskId !== id), updatedAt: nowIso() }
            : goal
        ),
        attachments: state.attachments.map(detach),
        notes: state.notes.map(detach),
        reminders: state.reminders.map(detach)
      }));
      await commit();
    },

    addNotification: async (notification) => {
      // Id stabile (es. notif-share-<id>): più dispositivi dello stesso account non la duplicano.
      if (notification.id && get().notifications.some((entry) => entry.id === notification.id)) return notification.id;
      const now = nowIso();
      // Un istante passato dato da chi chiama (es. l'ora del promemoria): una lettura o eliminazione fatta
      // dopo su un altro dispositivo resta più recente e vince la sync. Mai nel futuro.
      const asked = Date.parse(notification.createdAt ?? "");
      const stamp = Number.isFinite(asked) && asked < Date.parse(now) ? new Date(asked).toISOString() : now;
      const created: AppNotification = {
        id: notification.id ?? createId("notification"),
        createdAt: stamp,
        updatedAt: stamp,
        archived: false,
        tags: notification.tags ?? [],
        kind: notification.kind,
        title: notification.title,
        body: notification.body ?? "",
        linkView: notification.linkView,
        linkGroupId: notification.linkGroupId
      };
      set((state) => {
        // Tetto anti-rumore: si conservano le 200 più recenti (le lette vecchie escono per prime).
        const next = [created, ...state.notifications].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
        const kept = next.slice(0, 200);
        return { notifications: kept };
      });
      await commit();
      return created.id;
    },

    restoreEntity: async (version) => {
      if (!isRestorableVersion(version)) throw new ShareUserError(RESTORE_TEXT.notRestorable);
      if (!(await get().restoreEntities([version]))) throw new ShareUserError(RESTORE_TEXT.notHere);
    },

    restoreEntities: async (versions) => {
      // Il negozio è il confine di fiducia: ogni versione deve essere di quell'elemento (`entityId`), non di un altro.
      const valid = versions.filter(isRestorableVersion);
      if (!valid.length) return 0;
      const now = nowIso();
      // Stessa strada di ogni modifica locale: updatedAt nuovo, diff di persistenza, outbox e sync. Con
      // un updatedAt più recente della copia locale vince per LWW e arriva anche a chi ha la condivisione.
      // Si decide qui, al momento di scrivere: tra il controllo e la scrittura l'elemento può essere
      // stato eliminato (dalla sync), e la versione di una modifica senza copia lo riscriverebbe senza file.
      const state = get();
      const patch: Partial<Record<CollectionKey, SyncableEntity[]>> = {};
      let written = 0;
      for (const version of valid) {
        const collection = COLLECTION_BY_ENTITY_TYPE[version.entityType];
        const current = patch[collection] ?? (state[collection] as unknown as SyncableEntity[]);
        const existing = current.find((entry) => entry.id === version.entityId);
        const base = restoredPayload(version, existing as unknown as Record<string, unknown> | undefined);
        if (!base) continue;
        const restored = { ...base, updatedAt: restoredUpdatedAt(now, existing?.updatedAt) } as unknown as SyncableEntity;
        // Al suo posto se c'è già (come gli altri aggiornamenti), in fondo se era stato eliminato.
        patch[collection] = existing ? current.map((entry) => (entry.id === version.entityId ? restored : entry)) : [...current, restored];
        written += 1;
      }
      if (!written) return 0;
      set(patch as unknown as Partial<StudyState>);
      await commit();
      return written;
    },

    markNotificationRead: async (id) => {
      const now = nowIso();
      set((state) => ({
        notifications: state.notifications.map((item) =>
          item.id === id && !item.readAt ? { ...item, readAt: now, updatedAt: now } : item
        )
      }));
      await commit();
    },

    markNotificationsReadWhere: async (match) => {
      const now = nowIso();
      let changed = false;
      set((state) => ({
        notifications: state.notifications.map((item) => {
          if (item.readAt || !match(item)) return item;
          changed = true;
          return { ...item, readAt: now, updatedAt: now };
        })
      }));
      if (changed) await commit();
    },

    markAllNotificationsRead: async () => {
      const now = nowIso();
      set((state) => ({
        notifications: state.notifications.map((item) => (item.readAt ? item : { ...item, readAt: now, updatedAt: now }))
      }));
      await commit();
    },

    deleteNotification: async (id) => {
      // I promemoria si archiviano: l'id resta, così un altro dispositivo che li recupera dopo non li rimette.
      const now = nowIso();
      set((state) => ({
        notifications: isReminderNotificationId(id)
          ? state.notifications.map((item) => (item.id === id && !item.archived ? { ...item, archived: true, updatedAt: now } : item))
          : state.notifications.filter((item) => item.id !== id)
      }));
      await commit();
    },

    createStudyGroup: async (group, owner) => {
      const now = nowIso();
      const created: StudyGroup = {
        id: createId("studyGroup"),
        createdAt: now,
        updatedAt: now,
        archived: false,
        tags: group.tags ?? [],
        name: group.name.trim(),
        description: group.description?.trim() ?? "",
        ownerId: owner.userId,
        ownerDisplayName: owner.displayName,
        members: [{ userId: owner.userId, email: owner.email, displayName: owner.displayName, role: "owner", joinedAt: now }],
        inviteCode: group.inviteCode ?? makeGroupInviteCode()
      };
      if (!created.name) throw new Error("Il gruppo deve avere un nome.");
      set((state) => ({ studyGroups: [created, ...state.studyGroups] }));
      await commit();
      return created.id;
    },

    updateStudyGroup: async (id, patch) => {
      set((state) => ({
        studyGroups: state.studyGroups.map((group) =>
          group.id === id ? { ...group, ...patch, name: patch.name?.trim() || group.name, updatedAt: nowIso() } : group
        )
      }));
      await commit();
    },

    deleteStudyGroup: async (id) => {
      set((state) => ({
        studyGroups: state.studyGroups.filter((group) => group.id !== id),
        groupInvites: state.groupInvites.filter((invite) => invite.groupId !== id),
        groupResources: state.groupResources.filter((resource) => resource.groupId !== id),
        groupActivities: state.groupActivities.filter((activity) => activity.groupId !== id)
      }));
      await commit();
    },

    createGroupInvite: async (invite) => {
      const now = nowIso();
      const created: GroupInvite = {
        id: createId("groupInvite"),
        createdAt: now,
        updatedAt: now,
        archived: false,
        tags: [],
        groupId: invite.groupId,
        groupName: invite.groupName,
        groupDescription: invite.groupDescription,
        fromUserId: invite.fromUserId,
        fromDisplayName: invite.fromDisplayName,
        recipientEmail: invite.recipientEmail?.trim().toLowerCase() || undefined,
        code: invite.code.trim().toUpperCase(),
        status: "pending"
      };
      if (!created.code) throw new Error("Serve un codice di invito.");
      set((state) => ({ groupInvites: [created, ...state.groupInvites] }));
      await commit();
      return created.id;
    },

    settleGroupInvite: async (inviteId, outcome) => {
      const now = nowIso();
      const invite = get().groupInvites.find((item) => item.id === inviteId);
      if (!invite) return;
      set((state) => ({
        groupInvites:
          outcome === "withdrawn"
            ? state.groupInvites.filter((item) => item.id !== inviteId)
            : state.groupInvites.map((item) => (item.id === inviteId && item.status === "pending" ? { ...item, status: outcome, updatedAt: now } : item)),
        // L'invito ha avuto risposta: la notifica che chiedeva «accetta o rifiuta» non resta da leggere.
        notifications: answeredInviteNotificationsRead(state.notifications, invite.groupId, now)
      }));
      await commit();
    },

    joinGroupByCode: async (code, member) => {
      const normalized = code.trim().toUpperCase();
      const now = nowIso();
      const group = get().studyGroups.find((item) => item.inviteCode.toUpperCase() === normalized);
      if (!group) throw new Error("Nessun gruppo con questo codice su questo dispositivo.");
      if (group.members.some((m) => m.userId === member.userId)) return group.id;
      set((state) => ({
        studyGroups: state.studyGroups.map((item) =>
          item.id === group.id
            ? {
                ...item,
                members: [...item.members, { userId: member.userId, email: member.email, displayName: member.displayName, role: "member" as const, joinedAt: now }],
                updatedAt: now
              }
            : item
        )
      }));
      await commit();
      return group.id;
    },

    addGroupResource: async (resource) => {
      const now = nowIso();
      const created: GroupResource = {
        id: createId("groupResource"),
        createdAt: now,
        updatedAt: now,
        archived: false,
        tags: resource.tags ?? [],
        groupId: resource.groupId,
        kind: resource.kind,
        title: resource.title.trim(),
        url: resource.url?.trim() || undefined,
        body: resource.body?.trim() || undefined,
        pinned: resource.pinned ?? false,
        addedByUserId: resource.addedByUserId,
        addedByDisplayName: resource.addedByDisplayName
      };
      if (!created.title) throw new Error("La risorsa deve avere un titolo.");
      set((state) => ({ groupResources: [created, ...state.groupResources] }));
      await commit();
      return created.id;
    },

    updateGroupResource: async (id, content, editor) => {
      const resource = get().groupResources.find((item) => item.id === id);
      if (!resource) throw new Error("Questo annuncio non è più in bacheca.");
      const next = cleanResourceContent(content);
      if (!next.title) throw new Error("L'annuncio deve avere un titolo.");
      if (!resourceChanges(resource, next).length) return false;
      const now = nowIso();
      const revisions = withResourceRevision(resource, editor, now, createId("groupResourceRevision"));
      set((state) => ({
        groupResources: state.groupResources.map((item) => (item.id === id ? { ...item, ...next, revisions, updatedAt: now } : item))
      }));
      await commit();
      return true;
    },

    toggleResourcePin: async (id) => {
      set((state) => ({
        groupResources: state.groupResources.map((resource) =>
          resource.id === id ? { ...resource, pinned: !resource.pinned, updatedAt: nowIso() } : resource
        )
      }));
      await commit();
    },

    deleteGroupResource: async (id) => {
      set((state) => ({ groupResources: state.groupResources.filter((resource) => resource.id !== id) }));
      await commit();
    },

    logGroupActivity: async (groupId, actorDisplayName, text) => {
      const now = nowIso();
      const entry: GroupActivity = {
        id: createId("groupActivity"),
        createdAt: now,
        updatedAt: now,
        archived: false,
        tags: [],
        groupId,
        actorDisplayName,
        text
      };
      set((state) => ({
        // Cronologia leggera: ultime 100 voci per gruppo, gli altri gruppi restano intatti.
        groupActivities: [
          entry,
          ...state.groupActivities.filter((item) => item.groupId !== groupId),
          ...state.groupActivities.filter((item) => item.groupId === groupId).slice(0, 99)
        ]
      }));
      await commit();
      return entry;
    },

    addEvent: async (event) => {
      // Campi della ripetizione nuova: scritti solo se ci sono; il fuso si prende alla creazione.
      const zone = isValidTimeZone(event.timeZone) ? event.timeZone : deviceTimeZone();
      const occasion = sanitizeOccasion(event.occasion);
      const extra = Object.fromEntries(
        (["repeat", "repeatLegacy", "seriesId", "originalDate", "cancelled", "splitFrom", "sourceRecurrenceId", "colorCustom", "location"] as const)
          .filter((key) => event[key] !== undefined)
          .map((key) => [key, event[key]])
      ) as Partial<CalendarEvent>;
      const draft: CalendarEvent = {
        id: createId("event"),
        createdAt: nowIso(),
        updatedAt: nowIso(),
        archived: false,
        tags: event.tags ?? [],
        title: event.title,
        description: event.description ?? "",
        category: event.category ?? "study",
        subjectId: event.subjectId,
        color: event.color ?? "#7CF7C8",
        priority: event.priority ?? "medium",
        start: event.start,
        end: event.end,
        allDay: event.allDay,
        recurrence: event.recurrence ?? "none",
        recurrenceUntil: event.recurrenceUntil,
        status: event.status ?? "planned",
        checklist: event.checklist ?? [],
        attachmentIds: event.attachmentIds ?? [],
        cover: event.cover,
        notes: event.notes ?? "",
        links: event.links ?? [],
        sourceUid: event.sourceUid,
        goalId: event.goalId,
        ...extra,
        ...(zone ? { timeZone: zone } : {}),
        ...(occasion ? { occasion } : {}),
        ...(event.reminders !== undefined ? { reminders: sanitizeReminders(event.reminders) } : {})
      };
      // Regola valida: si scrivono anche impronta e proiezione per le app vecchie; non valida: si scarta.
      const created = applyRepeatFields(draft, { repeatChanged: event.repeat !== undefined && event.repeatLegacy === undefined, timeZone: zone });
      set((state) => ({ events: [created, ...state.events] }));
      await commit();
    },

    importBarbExamSessions: async (incoming) => {
      if (get().locked || get().loading) throw new Error("Attendi il caricamento o sblocca il calendario personale.");
      // Dataset BARB caricato solo qui (import dinamico): fuori dal bundle iniziale.
      const [{ BARB_EXAM_COURSES, BARB_EXAM_SESSIONS }, { prepareBarbExamImport }] = await Promise.all([
        import("../lib/university/examSessions"),
        import("../lib/barbExamImport")
      ]);
      // Solo record del dataset verificato: il chiamante sceglie gli id, non i contenuti ufficiali.
      const officialById = new Map(BARB_EXAM_SESSIONS.map((session) => [session.id, session]));
      const selected = incoming.flatMap((item) => {
        const official = officialById.get(item.id);
        return official ? [official] : [];
      });
      const current = get();
      // Tutti gli appelli: un appello già nel calendario con un'altra iscrizione non si aggiunge di nuovo.
      const batch = prepareBarbExamImport(selected, BARB_EXAM_COURSES, current.subjects, current.events, BARB_EXAM_SESSIONS, undefined, recordedSubjectIds(current.exams));
      if (!batch.events.length) return { added: 0, skipped: incoming.length };
      const now = nowIso();
      const created: CalendarEvent[] = batch.events.map((event) => ({
        ...event, id: barbReminderEventId(event.sourceUid!), createdAt: now, updatedAt: now,
        archived: false, tags: ["BARB", "appello-importato"], status: "planned",
        checklist: [], attachmentIds: []
      }));
      // set è sincrono prima del primo await: anche doppi click/import concorrenti vedono gli UID.
      set((state) => ({ events: [...created, ...state.events] }));
      await commit();
      if (get().persistError) throw new Error(`Gli appelli sono nel calendario ma il salvataggio va ritentato: ${get().persistError}`);
      return { added: created.length, skipped: incoming.length - created.length };
    },

    importEvents: async (incoming) => {
      // Unione caricata solo qui (import dinamico): fuori dal bundle iniziale.
      const { mergeIcsImport, relinkEvents } = await import("../lib/ics");
      const now = nowIso();
      // Appelli BARB: giorno fisso (date-only), id ed etichette di sempre.
      const items = incoming.map((item) =>
        item.sourceUid?.startsWith("barb-exam-") ? { ...preserveBarbReminderDates(item), tags: item.tags ?? ["BARB", "appello-importato"] } : item
      );
      // Piano e scrittura senza await in mezzo: doppi tocchi e import concorrenti vedono gli UID.
      const current = get();
      const plan = mergeIcsImport({
        events: current.events,
        exams: current.exams,
        tasks: current.tasks,
        items,
        now,
        newId: (item) => (item?.sourceUid?.startsWith("barb-exam-") ? barbReminderEventId(item.sourceUid) : createId("event"))
      });
      if (!plan.puts.length && !plan.deletes.length) return { added: 0, updated: 0 };
      set((state) => {
        const result = applyEditPlan(state.events, { puts: plan.puts.map((event) => preserveBarbReminderDates(event)), deletes: plan.deletes });
        // Eventi uniti a un altro (vecchi import): allegati, note e promemoria passano a quello; dagli altri tolti si staccano.
        return {
          events: result.events,
          attachments: unlinkEvents(relinkEvents(state.attachments, plan.relinked, now), result.removed, now),
          notes: unlinkEvents(relinkEvents(state.notes, plan.relinked, now), result.removed, now),
          reminders: unlinkEvents(relinkEvents(state.reminders, plan.relinked, now), result.removed, now)
        };
      });
      await commit();
      return { added: plan.added, updated: plan.updated };
    },

    applyGoogleCalendarSync: async (plan) => {
      if (!plan.puts.length && !plan.deletes.length) return;
      const now = nowIso();
      set((state) => {
        const result = applyEditPlan(state.events, { puts: plan.puts, deletes: plan.deletes });
        return {
          events: result.events,
          attachments: unlinkEvents(state.attachments, result.removed, now),
          notes: unlinkEvents(state.notes, result.removed, now),
          reminders: unlinkEvents(state.reminders, result.removed, now),
          examPlans: unlinkPlans(state.examPlans, { eventIds: result.removed }, now)
        };
      });
      await commit();
    },

    updateEvent: async (id, patch) => {
      const now = nowIso();
      set((state) => {
        const current = state.events.find((event) => event.id === id);
        if (!current) return {};
        const merged = preserveBarbReminderDates({ ...current, ...patch, updatedAt: now });
        // Regola: nuova se la modifica ne sceglie una, altrimenti vince un cambio fatto da un'app vecchia.
        const next = isOccurrenceRow(current) ? merged : applyRepeatFields(merged, { repeatChanged: changesRepeat(current, patch) });
        // Materia della serie: la seguono le sue righe, nello stesso salvataggio.
        const follow = !isOccurrenceRow(current) && next.subjectId !== current.subjectId;
        return {
          events: state.events.map((event) =>
            event.id === id
              ? next
              : follow && event.seriesId === id && event.subjectId !== next.subjectId
                ? { ...event, subjectId: next.subjectId, updatedAt: now }
                : event
          )
        };
      });
      await commit();
    },

    deleteEvent: async (id) => {
      const now = nowIso();
      set((state) => {
        const target = state.events.find((event) => event.id === id);
        // Una serie si porta via le sue righe (occorrenze modificate o cancellate).
        const rows = target && !isOccurrenceRow(target) ? state.events.filter((event) => event.seriesId === id).map((event) => event.id) : [];
        const ids = new Set([id, ...rows]);
        return {
          events: applyEditPlan(state.events, { puts: [], deletes: [...ids] }).events,
          attachments: unlinkEvents(state.attachments, ids, now),
          notes: unlinkEvents(state.notes, ids, now),
          reminders: unlinkEvents(state.reminders, ids, now),
          examPlans: unlinkPlans(state.examPlans, { eventIds: ids }, now)
        };
      });
      await commit();
    },

    editOccurrence: async (seriesId, originalDate, scope, patch) => {
      const now = nowIso();
      const events = get().events;
      const series = events.find((event) => event.id === seriesId && !isOccurrenceRow(event));
      const plan = series ? planEdit(series, events, originalDate, scope, patch, { now }) : null;
      if (!plan || (!plan.puts.length && !plan.deletes.length)) return;
      set((state) => {
        const result = applyEditPlan(state.events, { ...plan, puts: plan.puts.map((item) => preserveBarbReminderDates(item)) });
        return {
          events: result.events,
          attachments: unlinkEvents(state.attachments, result.removed, now),
          notes: unlinkEvents(state.notes, result.removed, now),
          reminders: unlinkEvents(state.reminders, result.removed, now)
        };
      });
      await commit();
    },

    deleteOccurrence: async (seriesId, originalDate, scope, options) => {
      const now = nowIso();
      const plan = planDelete(get().events, seriesId, originalDate, scope, { now, includeSplits: options?.includeSplits });
      if (!plan.puts.length && !plan.deletes.length) return;
      set((state) => {
        const result = applyEditPlan(state.events, plan);
        return {
          events: result.events,
          attachments: unlinkEvents(state.attachments, result.removed, now),
          notes: unlinkEvents(state.notes, result.removed, now),
          reminders: unlinkEvents(state.reminders, result.removed, now)
        };
      });
      await commit();
    },

    addSubject: async (subject) => {
      const twin = exactDuplicate({ name: subject.name, teacher: subject.teacher, universityCourseId: subject.universityCourseId }, get().subjects);
      if (twin) throw new SubjectDuplicateError(twin.subject, twin.reason);
      const created: Subject = {
        id: createId("subject"),
        createdAt: nowIso(),
        updatedAt: nowIso(),
        archived: false,
        tags: subject.tags ?? [],
        name: subject.name,
        universityCourseId: subject.universityCourseId,
        semesterOverride: subject.semesterOverride,
        teacher: subject.teacher ?? "",
        color: subject.color ?? "#7CF7C8",
        icon: subject.icon ?? "BookOpen",
        cover: subject.cover,
        cfu: subject.cfu ?? 6,
        semester: subject.semester ?? "Semestre",
        status: subject.status ?? "active",
        targetGrade: subject.targetGrade,
        examDate: subject.examDate,
        notes: subject.notes ?? ""
      };
      // In fondo: è l'ordine che dà la ricarica (id crescenti, nati dall'ora di creazione).
      set((state) => ({ subjects: [...state.subjects, created] }));
      await commit();
      return created.id;
    },

    updateSubject: async (id, patch) => {
      const current = get().subjects.find((subject) => subject.id === id);
      // Solo se cambiano nome o insegnamento: i doppioni già salvati si possono ancora modificare (e unire).
      if (current && ((patch.name !== undefined && patch.name !== current.name) || (patch.universityCourseId && patch.universityCourseId !== current.universityCourseId))) {
        const candidate = { name: patch.name ?? current.name, universityCourseId: patch.universityCourseId ?? current.universityCourseId };
        const twin = exactDuplicate(candidate, get().subjects, id);
        if (twin) throw new SubjectDuplicateError(twin.subject, twin.reason);
      }
      set((state) => ({
        subjects: state.subjects.map((subject) =>
          subject.id === id ? { ...subject, ...patch, updatedAt: nowIso() } : subject
        )
      }));
      await commit();
    },

    mergeSubjects: async (keepId, dropId, options = {}) => {
      const { planSubjectMerge, repointSubject } = await import("../lib/subjectMerge");
      const state = get();
      // Una materia data in condivisione decide cosa vedono gli altri: toglierla cambierebbe la condivisione.
      const sharedSubjectIds = new Set(useSharedStore.getState().given.flatMap((grant) => grant.subjectIds));
      const plan = planSubjectMerge(state, keepId, dropId, { now: nowIso(), name: options.name, sharedSubjectIds });
      set(plan.next);
      // Il timer in corso sulla materia tolta continua su quella che resta.
      const timer = get().timer;
      const movedTimer = repointSubject(timer, dropId, keepId);
      if (movedTimer !== timer) setTimerState(set, movedTimer);
      await commit();
      return { subjectId: keepId, moved: plan.moved };
    },

    deleteSubject: async (id) => {
      const before = get();
      // Esami e argomenti non esistono senza materia: se ne vanno con lei, e con loro i collegamenti.
      const gone = new Set([
        `subject:${id}`,
        ...before.exams.filter((exam) => exam.subjectId === id).map((exam) => `exam:${exam.id}`),
        ...before.topics.filter((topic) => topic.subjectId === id).map((topic) => `studyTopic:${topic.id}`)
      ]);
      const now = nowIso();
      const goneExams = new Set(before.exams.filter((exam) => exam.subjectId === id).map((exam) => exam.id));
      const unlink = <T extends { linkedEntityType?: string; linkedEntityId?: string; updatedAt: string }>(item: T) =>
        item.linkedEntityType && gone.has(`${item.linkedEntityType}:${item.linkedEntityId}`)
          ? { ...item, linkedEntityType: undefined, linkedEntityId: undefined, updatedAt: now }
          : item;
      // Il resto resta senza materia; gli oggetti non toccati restano gli stessi (il diff non li riscrive).
      const free = <T extends { subjectId?: string; updatedAt: string }>(item: T) =>
        item.subjectId === id ? { ...item, subjectId: undefined, updatedAt: now } : item;
      set((state) => ({
        subjects: state.subjects.filter((subject) => subject.id !== id),
        exams: state.exams.filter((exam) => exam.subjectId !== id),
        topics: state.topics.filter((topic) => topic.subjectId !== id),
        tasks: state.tasks.map(free),
        events: state.events.map(free),
        sessions: state.sessions.map(free),
        widgets: state.widgets.map(free),
        attachments: state.attachments.map(unlink),
        notes: state.notes.map(unlink),
        reminders: state.reminders.map(unlink),
        examPlans: unlinkPlans(state.examPlans, { subjectIds: new Set([id]), examIds: goneExams }, now),
        // Raccolte, schede e quiz restano (contenuti di valore), solo senza materia.
        decks: state.decks.map(free),
        flashcards: state.flashcards.map(free),
        quizzes: state.quizzes.map(free),
        quizQuestions: state.quizQuestions.map(free)
      }));
      await commit();
    },

    addExam: async (exam, parts) => {
      const created: Exam = {
        id: createId("exam"),
        createdAt: nowIso(),
        updatedAt: nowIso(),
        archived: false,
        tags: exam.tags ?? [],
        subjectId: exam.subjectId,
        date: exam.date,
        program: exam.program ?? [],
        preparation: exam.preparation ?? 0,
        targetGrade: exam.targetGrade ?? 28,
        status: exam.status ?? "planning",
        simulations: exam.simulations ?? 0,
        frequentQuestions: exam.frequentQuestions ?? [],
        cover: exam.cover,
        grade: exam.grade,
        honors: exam.honors,
        passFail: exam.passFail
      };
      set((state) => ({
        exams: [created, ...state.exams],
        subjects: syncPartialGrades(state.subjects, state.exams, undefined, created, created.updatedAt, parts)
      }));
      await commit();
    },

    updateExam: async (id, patch, parts) => {
      const before = get();
      const current = before.exams.find(exam => exam.id === id);
      if (!current) return;
      const updated = { ...current, ...patch, updatedAt: nowIso() };
      set({
        exams: before.exams.map(exam => exam.id === id ? updated : exam),
        subjects: syncPartialGrades(before.subjects, before.exams, current, updated, updated.updatedAt, parts)
      });
      const full = completeFullSubjects(before, [examProgressSubject(before.exams.find((exam) => exam.id === id), get().exams.find((exam) => exam.id === id))]);
      await commit();
      await notifyFullSubjects(full);
    },

    deleteExam: async (id) => {
      const detach = detachLinked("exam", id);
      const now = nowIso();
      set((state) => ({
        exams: state.exams.filter((exam) => exam.id !== id),
        subjects: syncPartialGrades(state.subjects, state.exams, state.exams.find(e => e.id === id), undefined, now),
        attachments: state.attachments.map(detach),
        notes: state.notes.map(detach),
        reminders: state.reminders.map(detach),
        examPlans: unlinkPlans(state.examPlans, { examIds: new Set([id]) }, now)
      }));
      await commit();
    },

    planExam: async (sessionId, patch, session, groupName) => {
      const existing = get().examPlans.find((plan) => plan.sessionId === sessionId);
      if (!existing && !session) return null;
      const now = laterStamp(existing?.updatedAt);
      const name = groupName ?? existing?.snapshot.groupName ?? "";
      const base = existing ?? newExamPlan(session as GroupExamSession, name, now);
      const next = applyPlanPatch(base, patch, session, name, now);
      set((state) => ({ examPlans: [next, ...state.examPlans.filter((plan) => plan.id !== next.id)] }));
      await commit();
      return next;
    },

    removeExamPlan: async (id) => {
      set((state) => ({ examPlans: state.examPlans.filter((plan) => plan.id !== id) }));
      await commit();
    },

    addReminder: async (input) => {
      const now = nowIso();
      const created: Reminder = {
        id: createId("reminder"),
        createdAt: now,
        updatedAt: now,
        archived: false,
        tags: [],
        title: input.title.trim().slice(0, 200),
        remindAt: input.remindAt,
        linkedEntityType: input.linkedEntityType,
        linkedEntityId: input.linkedEntityId,
        done: false
      };
      set((state) => ({ reminders: [created, ...state.reminders] }));
      await commit();
      return created;
    },

    updateReminder: async (id, patch) => {
      set((state) => ({
        reminders: state.reminders.map((item) => (item.id === id ? { ...item, ...patch, updatedAt: laterStamp(item.updatedAt) } : item))
      }));
      await commit();
    },

    deleteReminder: async (id) => {
      set((state) => ({ reminders: state.reminders.filter((item) => item.id !== id) }));
      await commit();
    },

    retagItems: async (type, ids, add, remove) => {
      const wanted = new Set(ids);
      let changed = 0;
      const update = <T extends { id: string; tags: string[]; updatedAt: string }>(items: T[]) =>
        items.map((item) => {
          if (!wanted.has(item.id)) return item;
          const before = item.tags ?? [];
          const tags = retag(before, add, remove);
          if (tags.length === before.length && tags.every((tag, index) => tag === before[index])) return item;
          changed += 1;
          return { ...item, tags, updatedAt: laterStamp(item.updatedAt) };
        });
      set((state) =>
        type === "task"
          ? { tasks: update(state.tasks) }
          : type === "material"
            ? { attachments: update(state.attachments) }
            : type === "note"
              ? { notes: update(state.notes) }
              : { events: update(state.events) }
      );
      if (changed) await commit();
      return changed;
    },

    addSession: async (session) => {
      // Stesso id (doppio tocco su Salva, salvataggio ripetuto): una sola sessione.
      if (session.id && get().sessions.some((item) => item.id === session.id)) return;
      const created: StudySession = {
        id: session.id || createId("session"),
        createdAt: nowIso(),
        updatedAt: nowIso(),
        archived: false,
        tags: session.tags ?? [],
        title: session.title,
        subjectId: session.subjectId,
        template: session.template ?? "new-topic",
        plannedMinutes: session.plannedMinutes ?? 50,
        actualMinutes: session.actualMinutes ?? 0,
        start: session.start ?? nowIso(),
        end: session.end,
        topics: session.topics ?? [],
        perceivedDifficulty: session.perceivedDifficulty ?? 3,
        focusLevel: session.focusLevel ?? 3,
        notes: session.notes ?? "",
        attachmentIds: session.attachmentIds ?? [],
        status: session.status ?? "planned"
      };
      // Origine e argomento solo se ci sono (niente chiavi vuote nel JSON sincronizzato).
      if (session.source) created.source = session.source;
      if (session.topicId) created.topicId = session.topicId;
      set((state) => ({ sessions: [created, ...state.sessions] }));
      await commit();
    },

    updateSession: async (id, patch) => {
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === id ? { ...session, ...patch, updatedAt: nowIso() } : session
        )
      }));
      await commit();
    },

    deleteSession: async (id) => {
      const detach = detachLinked("studySession", id);
      const links = sessionLinksOf(get(), id);
      set((state) => ({
        sessions: state.sessions.filter((session) => session.id !== id),
        goals: state.goals.map((goal) =>
          goal.linkedSessionIds.includes(id)
            ? { ...goal, linkedSessionIds: goal.linkedSessionIds.filter((sessionId) => sessionId !== id), updatedAt: nowIso() }
            : goal
        ),
        attachments: state.attachments.map(detach),
        notes: state.notes.map(detach),
        reminders: state.reminders.map(detach)
      }));
      await commit();
      return links;
    },

    restoreSession: async (session, links) => {
      const state = get();
      if (state.sessions.some((item) => item.id === session.id)) return;
      // Come restoreEntities: updatedAt nuovo, così la sessione vince per LWW sulla cancellazione già
      // inviata al cloud (con quello vecchio la sync la eliminerebbe di nuovo poco dopo).
      const now = nowIso();
      const restored: StudySession = { ...session, updatedAt: restoredUpdatedAt(now, session.updatedAt) };
      const relinked = links ? relinkSession(state, session.id, links, now) : null;
      set((current) => ({ sessions: [restored, ...current.sessions], ...(relinked ?? {}) }));
      await commit();
    },

    addTopics: async (items) => {
      const existing = new Set(get().topics.map((topic) => topicKey(topic.subjectId, topic.title)));
      const now = nowIso();
      const created: StudyTopic[] = [];
      for (const item of items) {
        const title = item.title.trim();
        const key = topicKey(item.subjectId, title);
        if (!title || existing.has(key)) continue;
        existing.add(key);
        created.push({
          id: createId("topic"),
          createdAt: now,
          updatedAt: now,
          archived: false,
          tags: item.tags ?? [],
          subjectId: item.subjectId,
          title,
          firstStudiedAt: item.firstStudiedAt ?? now,
          comprehension: item.comprehension ?? 3,
          memorization: item.memorization ?? 3,
          difficulty: item.difficulty ?? 3,
          // Un argomento nuovo è da ripassare subito: entra nella coda di oggi.
          nextReviewDate: item.nextReviewDate ?? now,
          completedReviews: item.completedReviews ?? 0,
          notes: item.notes ?? "",
          attachmentIds: item.attachmentIds ?? [],
          questions: item.questions ?? [],
          intervalDays: item.intervalDays,
          ease: item.ease
        });
      }
      if (!created.length) return 0;
      set((state) => ({ topics: [...created, ...state.topics] }));
      await commit();
      return created.length;
    },

    updateTopic: async (id, patch) => {
      set((state) => ({
        topics: state.topics.map((topic) => (topic.id === id ? { ...topic, ...patch, updatedAt: nowIso() } : topic))
      }));
      await commit();
    },

    deleteTopic: async (id) => {
      const detach = detachLinked("studyTopic", id);
      set((state) => ({
        topics: state.topics.filter((topic) => topic.id !== id),
        attachments: state.attachments.map(detach),
        notes: state.notes.map(detach),
        reminders: state.reminders.map(detach)
      }));
      await commit();
    },

    reviewTopic: async (id, rating) => {
      set((state) => ({
        topics: state.topics.map((topic) =>
          topic.id === id ? { ...topic, ...scheduleReview(topic, rating), updatedAt: nowIso() } : topic
        )
      }));
      await commit();
    },

    updatePreferences: async (patch) => {
      const now = nowIso();
      set((state) => {
        const current = state.preferences.find((item) => item.id === PREFERENCES_ID);
        // Sempre dopo la copia che sostituisce: una copia con l'orario avanti (orologio di un altro
        // dispositivo) farebbe rifiutare la modifica dal cloud, e al pull tornerebbe il valore di prima.
        const next: Preferences = current
          ? { ...current, ...patch, updatedAt: laterStamp(current.updatedAt) }
          : { ...DEFAULT_PREFERENCES, tags: [], createdAt: now, updatedAt: now, ...patch };
        return { preferences: [next, ...state.preferences.filter((item) => item.id !== PREFERENCES_ID)] };
      });
      await commit();
    },

    updateAppearance: async (patch) => {
      const look = validLook(patch);
      if (!Object.keys(look).length) return;
      const now = nowIso();
      // Un solo passo: la copia del dispositivo e le preferenze cambiano insieme e si salvano insieme.
      set((state) => {
        const current = state.preferences.find((item) => item.id === PREFERENCES_ID);
        const next: Preferences = current
          ? { ...current, ...look, updatedAt: laterStamp(current.updatedAt) }
          : { ...DEFAULT_PREFERENCES, tags: [], createdAt: now, updatedAt: now, ...look };
        return {
          settings: { ...state.settings, ...look, updatedAt: now },
          preferences: [next, ...state.preferences.filter((item) => item.id !== PREFERENCES_ID)]
        };
      });
      await commit();
    },

    addAttachment: async (file, link) => {
      // I byte non entrano mai nella riga sincronizzata: prima la copia locale (scrittura confermata),
      // poi il materiale con `storedFile: "local"`; attachmentSync.ts lo carica con l'account.
      const checked = checkNewFile(file);
      if (!checked.ok) throw new Error(checked.error);
      const id = createId("attachment");
      let bytes: ArrayBuffer;
      try {
        bytes = await file.arrayBuffer();
      } catch {
        throw new Error(FILE_TEXT.saveFailed);
      }
      try {
        await saveLocalFile(id, bytes, { type: checked.mime, pending: true });
      } catch (error) {
        throw new Error(error instanceof Error && error.message === FILE_TEXT.locked ? FILE_TEXT.locked : FILE_TEXT.saveFailed);
      }
      const attachment: Attachment = {
        id,
        createdAt: nowIso(),
        updatedAt: nowIso(),
        archived: false,
        tags: [],
        name: checked.name,
        mimeType: checked.mime,
        size: bytes.byteLength,
        addedAt: nowIso(),
        linkedEntityType: link?.type,
        linkedEntityId: link?.id,
        description: "",
        storedFile: "local"
      };
      set((state) => ({ attachments: [attachment, ...state.attachments] }));
      try {
        await requestPersist();
      } catch (error) {
        set((state) => ({ attachments: state.attachments.filter((item) => item.id !== id) }));
        void deleteLocalFiles([id]).catch(() => undefined);
        throw error;
      }
    },

    addExternalAttachment: async (url, name, description, link) => {
      const attachment: Attachment = {
        id: createId("attachment"),
        createdAt: nowIso(),
        updatedAt: nowIso(),
        archived: false,
        // Nessuna etichetta automatica: che sia un link lo dice già il tipo.
        tags: [],
        name,
        mimeType: "text/uri-list",
        size: 0,
        addedAt: nowIso(),
        // Come per i file: un link salvato con il filtro di una materia resta collegato a quella materia.
        linkedEntityType: link?.type,
        linkedEntityId: link?.id,
        description: description ?? "",
        externalUrl: url
      };
      set((state) => ({ attachments: [attachment, ...state.attachments] }));
      await commit();
    },

    updateAttachment: async (id, patch) => {
      set((state) => ({
        attachments: state.attachments.map((attachment) =>
          attachment.id === id
            ? {
                ...attachment,
                ...patch,
                tags: patch.tags ?? attachment.tags,
                updatedAt: nowIso()
              }
            : attachment
        )
      }));
      await commit();
    },

    deleteAttachment: async (id) => {
      const removeId = (ids: string[]) => ids.filter((attachmentId) => attachmentId !== id);
      const removed = get().attachments.find((attachment) => attachment.id === id);
      // Copia locale via e oggetto del bucket in coda (no-op fuori dal browser, mai un errore).
      if (removed) void forgetMaterialFile(removed);
      set((state) => ({
        attachments: state.attachments.filter((attachment) => attachment.id !== id),
        tasks: state.tasks.map((task) =>
          task.attachmentIds.includes(id) ? { ...task, attachmentIds: removeId(task.attachmentIds), updatedAt: nowIso() } : task
        ),
        events: state.events.map((event) =>
          event.attachmentIds.includes(id) ? { ...event, attachmentIds: removeId(event.attachmentIds), updatedAt: nowIso() } : event
        ),
        sessions: state.sessions.map((session) =>
          session.attachmentIds.includes(id)
            ? { ...session, attachmentIds: removeId(session.attachmentIds), updatedAt: nowIso() }
            : session
        ),
        topics: state.topics.map((topic) =>
          topic.attachmentIds.includes(id) ? { ...topic, attachmentIds: removeId(topic.attachmentIds), updatedAt: nowIso() } : topic
        )
      }));
      await commit();
    },

    markAttachmentsStored: async (items) => {
      const stored: string[] = [];
      const missing: string[] = [];
      const wanted = new Map(items.map((item) => [item.id, item]));
      const present = new Set(get().attachments.map((attachment) => attachment.id));
      for (const item of items) if (!present.has(item.id)) missing.push(item.id);
      if (missing.length === items.length) return { stored, missing };
      set((state) => ({
        attachments: state.attachments.map((attachment) => {
          const item = wanted.get(attachment.id);
          if (!item) return attachment;
          const next = withStoredFile(attachment, item.dataUrl);
          if (!next) return attachment;
          stored.push(attachment.id);
          return next;
        })
      }));
      if (stored.length) await commit();
      return { stored, missing };
    },

    addGoal: async (goal) => {
      const created: Goal = {
        id: createId("goal"),
        createdAt: nowIso(),
        updatedAt: nowIso(),
        archived: false,
        tags: goal.tags ?? [],
        title: goal.title,
        description: goal.description ?? "",
        category: goal.category ?? "study",
        startDate: goal.startDate ?? nowIso(),
        deadline: goal.deadline,
        progress: goal.progress ?? 0,
        metric: goal.metric ?? "%",
        linkedTaskIds: goal.linkedTaskIds ?? [],
        linkedSessionIds: goal.linkedSessionIds ?? [],
        status: goal.status ?? "active",
        notes: goal.notes ?? ""
      };
      set((state) => ({ goals: [created, ...state.goals] }));
      await commit();
    },

    updateGoal: async (id, patch) => {
      set((state) => ({
        goals: state.goals.map((goal) => (goal.id === id ? { ...goal, ...patch, updatedAt: nowIso() } : goal))
      }));
      await commit();
    },

    deleteGoal: async (id) => {
      set((state) => ({ goals: state.goals.filter((goal) => goal.id !== id) }));
      await commit();
    },

    updateNote: async (id, patch) => {
      set((state) => ({
        notes: state.notes.map((note) => (note.id === id ? { ...note, ...patch, updatedAt: nowIso() } : note))
      }));
      await commit();
    },

    deleteNote: async (id) => {
      set((state) => ({ notes: state.notes.filter((note) => note.id !== id) }));
      await commit();
    },

    replaceAllData: async (snapshot) => {
      const previous = pickCollections(get());
      const restored = applySnapshot(snapshot);
      const existingAtt = new Map(previous.attachments.map((item) => [item.id, item]));
      const toIngest: Attachment[] = [];
      const keptCloud = new Map<string, Attachment>();
      for (const item of restored.attachments) {
        if (!item.dataUrl) continue;
        const local = existingAtt.get(item.id);
        if (local?.storedFile === "cloud" && timestampOf(item.updatedAt) <= timestampOf(local.updatedAt)) {
          const { dataUrl: _data, ...rest } = item;
          keptCloud.set(item.id, { ...rest, storedFile: "cloud" });
        } else {
          toIngest.push(item);
        }
      }
      // File incorporati nel backup: in copia locale da caricare, mai nella riga sincronizzata.
      const ingested = toIngest.length ? await ingestEmbeddedFiles(toIngest) : [];
      const ingestedById = new Map(ingested.map((item) => [item.id, item]));
      const newFileIds = ingested
        .filter((item, index) => !existingAtt.has(item.id) && item !== toIngest[index] && item.storedFile === "local")
        .map((item) => item.id);
      const attachments = restored.attachments.map((item) => keptCloud.get(item.id) ?? ingestedById.get(item.id) ?? item);
      const incoming = restoredCollections({ ...restored, attachments }, previous);
      set(incoming);
      try {
        await requestPersist();
      } catch (error) {
        rollbackCollections(previous, incoming);
        if (newFileIds.length) void deleteLocalFiles(newFileIds).catch(() => undefined);
        throw error;
      }
    },

    mergeData: async (snapshot) => {
      const parsed = applySnapshot(snapshot);
      const initialAtt = new Map(get().attachments.map((item) => [item.id, item]));
      const winningAtt: Attachment[] = [];
      for (const item of parsed.attachments) {
        if (!item.dataUrl) continue;
        const existing = initialAtt.get(item.id);
        if (!existing) {
          winningAtt.push(item);
        } else if (timestampOf(item.updatedAt) > timestampOf(existing.updatedAt)) {
          winningAtt.push(item);
        }
      }
      const ingested = winningAtt.length ? await ingestEmbeddedFiles(winningAtt) : [];
      const ingestedById = new Map(ingested.map((item) => [item.id, item]));
      const newFileIds = ingested
        .filter((item, index) => !initialAtt.has(item.id) && item !== winningAtt[index] && item.storedFile === "local")
        .map((item) => item.id);
      const incoming = {
        ...parsed,
        attachments: parsed.attachments.map((item) => ingestedById.get(item.id) ?? item)
      };
      let added = 0;
      let updated = 0;
      const next: Partial<CollectionsState> = {};
      const state = get();
      for (const key of COLLECTIONS) {
        const items = incoming[key] as unknown as SyncableEntity[];
        if (!items.length) continue;
        const current = state[key] as unknown as SyncableEntity[];
        const byId = new Map(current.map((item) => [item.id, item]));
        for (const item of items) {
          const existing = byId.get(item.id);
          if (!existing) {
            // Un elemento ripristinato è una nuova modifica: altrimenti un tombstone cloud più
            // recente lo eliminerebbe di nuovo alla prossima sync.
            byId.set(item.id, { ...item, updatedAt: nowIso() });
            added += 1;
          } else if (timestampOf(item.updatedAt) > timestampOf(existing.updatedAt)) {
            byId.set(item.id, item);
            updated += 1;
          }
        }
        (next as Record<string, unknown>)[key] = [...byId.values()];
      }
      set(next as Partial<StoreState>);
      try {
        await requestPersist();
      } catch (error) {
        rollbackCollections(pickCollections(state), next);
        if (newFileIds.length) void deleteLocalFiles(newFileIds).catch(() => undefined);
        throw error;
      }
      return { added, updated };
    },

    applyRemoteChanges: async (changes) => {
      if (!changes.length) return;
      // Mai ignorare in silenzio: il chiamante avanzerebbe il cursore cloud perdendo le modifiche.
      if (get().locked || get().loading) throw new Error("Workspace bloccato: modifiche cloud non applicate.");
      const grouped = new Map<CollectionKey, RemoteChange[]>();
      for (const change of changes) {
        const list = grouped.get(change.collection) ?? [];
        list.push(change);
        grouped.set(change.collection, list);
      }
      const patch: Partial<CollectionsState> = {};
      const state = get();
      for (const [key, list] of grouped) {
        const byId = new Map((state[key] as unknown as SyncableEntity[]).map((item) => [item.id, item]));
        for (const change of list) {
          const current = byId.get(change.id);
          if (!change.force && current && change.stamp !== undefined && timestampOf(current.updatedAt) > change.stamp) {
            continue; // modificata localmente dopo il calcolo del merge: vince la versione locale
          }
          // Eliminata qui mentre la richiesta era in volo e non ancora salvata (niente tombstone in
          // coda quando il merge l'ha letta): rimetterla annullerebbe l'eliminazione in silenzio.
          if (!change.force && !current && change.entity && isPersisted(key, change.id)) continue;
          // Un piano d'esame arrivato storto (altra versione dell'app, agente) si ripulisce o si salta:
          // mai uno stato che fa cadere i promemoria, e mai un'eliminazione al posto suo.
          let entity = change.entity;
          if (key === "examPlans" && entity) {
            const clean = normalizeExamPlan(entity);
            if (!clean) continue;
            entity = clean;
          }
          if (entity) byId.set(change.id, entity);
          else byId.delete(change.id);
          markRemoteApplied(key, change.id, entity);
        }
        (patch as Record<string, unknown>)[key] = [...byId.values()];
      }
      set(patch as Partial<StoreState>);
      // Il cursore cloud può avanzare solo dopo una scrittura locale confermata.
      await requestPersist();
    },

    resetAllData: async (options) => {
      const current = get().settings;
      const settings: UserSettings = {
        ...defaultSettings(),
        themeMode: current.themeMode,
        palette: current.palette,
        density: current.density,
        cardShape: current.cardShape,
        initialView: current.initialView,
        dateFormat: current.dateFormat
      };
      const empty = applySnapshot(createEmptySnapshot());

      // File dei materiali: i file da caricare sono l'unica copia e restano (svuotando solo il dispositivo
      // tornano col loro materiale), in chiaro perché il vault sparisce. Vault bloccato (password
      // dimenticata): illeggibili comunque, via tutto. Cancellando tutto, via tutto.
      const vaultNow = vaultSession();
      const wipeFiles = Boolean(options?.propagate || options?.wipeFiles || (vaultNow.mode && !vaultNow.key));

      if (options?.propagate) {
        // Le eliminazioni passano dal diff -> tombstone nell'outbox -> cloud.
        await commit();
        set({ ...empty });
        await requestPersist();
        await runExclusive(async () => {
          await useSharedStore.getState().clear();
          await db.vault.clear();
          await db.settings.put(settings);
        });
      } else {
        await commit();
        await runExclusive(async () => {
          await clearAllLocalData();
          await useSharedStore.getState().clear();
          await db.settings.put(settings);
        });
        resetBaseline(empty, settings);
      }
      // File dei materiali: solo dopo il successo del reset sul DB, così un errore non distrugge copie pendenti.
      if (!wipeFiles && vaultNow.key) await unsealLocalFiles(vaultNow.key).catch(() => undefined);
      await clearLocalFiles({ keepPending: !wipeFiles }).catch(() => undefined);
      sessionPassphrase = undefined;
      setVaultSession(false, null);
      setPersistenceSuspended(false);
      resetBaseline(empty, settings);
      // Filtri ed elementi aperti puntavano ai dati appena cancellati.
      clearUiState();
      // Anche il resto del profilo sul dispositivo; il timer si ferma (anche nelle altre schede) e non
      // salva più nel profilo nuovo una sessione della materia cancellata.
      clearProfileStorage();
      // Notifiche: via i promemoria già comparsi e l'account di prima dalla cache condivisa con il
      // service worker; resta solo l'account entrato adesso (revisione finale, L-5).
      await resetPushLocal(readStoredAuth());
      setTimerState(set, defaultTimer(), { changedAt: 0 });
      set({ settings, locked: false, timerReview: false, ...empty });
    },

    retryPersist: async () => {
      await commit();
    },

    startStudyTimer: (mode, options) => {
      const state = get();
      const current = state.timer;
      const subjectId = knownSubjectId(state, options?.subjectId === undefined ? current.subjectId : options.subjectId);
      setTimerState(
        set,
        startTimerState(mode, Date.now(), {
          durations: timerDurationsFor(state, subjectId),
          subjectId,
          topicId: topicFor(state, subjectId, current.topicId),
          title: current.title,
          template: current.template,
          sessionId: createId("session")
        })
      );
      set({ timerReview: false });
    },
    startStopwatch: (subjectId) => {
      const state = get();
      const current = state.timer;
      const id = knownSubjectId(state, subjectId === undefined ? current.subjectId : subjectId);
      setTimerState(
        set,
        startStopwatchState(Date.now(), {
          mode: current.mode,
          subjectId: id,
          topicId: topicFor(state, id, current.topicId),
          title: current.title,
          template: current.template,
          targetMinutes: timerDurationsFor(state, id).stopwatchTargetMinutes,
          sessionId: createId("session")
        })
      );
      set({ timerReview: false });
    },
    startCountdown: (minutes, subjectId) => {
      const state = get();
      const current = state.timer;
      const id = knownSubjectId(state, subjectId === undefined ? current.subjectId : subjectId);
      setTimerState(
        set,
        startCountdownState(Date.now(), {
          mode: current.mode,
          subjectId: id,
          topicId: topicFor(state, id, current.topicId),
          title: current.title,
          template: current.template,
          minutes: minutes ?? timerDurationsFor(state, id).timerMinutes,
          sessionId: createId("session")
        })
      );
      set({ timerReview: false });
    },
    toggleStudyTimer: () => {
      if (adoptNewerTimer()) return;
      const state = get();
      const now = Date.now();
      // Pomodoro o Timer scaduto: chiudi e salva prima di mettere in pausa o riprendere.
      if (state.timer.kind !== "stopwatch" && state.timer.running && state.timer.endsAt !== undefined && now >= state.timer.endsAt) {
        get().settleStudyTimer();
        return;
      }
      // Da fermo parte con le durate attuali della materia (il giro del Pomodoro continua).
      const timer = syncTimerDurations(state.timer, timerDurationsFor(state, state.timer.subjectId), now);
      const next = toggleTimerState(timer, now, { sessionId: createId("session") });
      // Timer arrivato a zero: non riparte da capo (resta il riepilogo).
      if (next === state.timer) return;
      setTimerState(set, next);
      if (!next.ended && state.timerReview) set({ timerReview: false });
    },
    resetStudyTimer: (mode) => {
      if (adoptNewerTimer()) return false;
      const state = get();
      const current = state.timer;
      const subjectId = knownSubjectId(state, current.subjectId);
      const durations = timerDurationsFor(state, subjectId);
      setTimerState(
        set,
        // «Cosa studi?» riparte vuoto (Annulla riporta il timer com'era, testo compreso).
        defaultTimer(mode ?? current.mode, {
          kind: mode ? "pomodoro" : current.kind,
          durations,
          subjectId,
          title: "",
          template: current.template,
          targetMinutes: durations.stopwatchTargetMinutes
        })
      );
      set({ timerReview: false });
      return true;
    },
    settleStudyTimer: () => {
      const state = get();
      // I blocchi si salvano solo con i dati caricati: init() sostituirebbe le sessioni appena aggiunte.
      if (state.loading || state.locked) return null;
      // Un'altra scheda può aver già chiuso questo blocco: si parte dallo stato più recente.
      const stored = loadTimer();
      const timer = (stored.changedAt ?? 0) > (state.timer.changedAt ?? 0) ? stored : state.timer;
      const durations = timerDurationsFor(state, timer.subjectId);
      const result = advanceTimerState(timer, Date.now(), durations);
      if (result.timer === timer) {
        if (timer !== state.timer) set({ timer });
        return null;
      }
      // Timer a zero: nessuna sessione automatica, si apre il riepilogo con la fine reale.
      if (result.timerEnded) {
        setTimerState(set, result.timer);
        set({ timerReview: true });
        return {
          type: "timer-done",
          minutes: Math.max(1, Math.round(timer.durationSeconds / 60)),
          subjectId: knownSubjectId(state, timer.subjectId),
          endedAt: result.timer.pausedAt ?? Date.now()
        };
      }
      const block = result.finishedBlock;
      const session = block ? saveTimerBlock(block) : null;
      setTimerState(set, result.timer);
      if (!block) return { type: "break-done" };
      const breakPhase = nextPhase("focus", timer.cycle, durations.longBreakEvery).phase;
      return {
        type: "focus-done",
        session,
        minutes: block.actualMinutes,
        subjectId: session?.subjectId ?? knownSubjectId(state, block.subjectId),
        breakPhase,
        breakMinutes: breakPhase === "long" ? durations.longBreakMinutes : durations.shortBreakMinutes,
        breakEnded: Boolean(result.breakEnded)
      };
    },
    finishStudyTimer: () => {
      const initial = get();
      if (initial.loading || initial.locked) return { status: "idle" };
      if (adoptNewerTimer()) return { status: "idle" };
      const state = get();
      const now = Date.now();
      const timer = state.timer;
      if (isTimerIdle(timer, now)) return { status: "idle" };
      const subjectId = knownSubjectId(state, timer.subjectId);
      const durations = timerDurationsFor(state, subjectId);
      // Sessione chiusa: «Cosa studi?» riparte vuoto per la prossima (la materia resta).
      const ready = () =>
        defaultTimer(timer.mode, {
          kind: timer.kind,
          durations,
          subjectId,
          title: "",
          template: timer.template,
          targetMinutes: durations.stopwatchTargetMinutes
        });
      // Pausa del Pomodoro: i blocchi finiti sono già salvati, la pausa non è studio.
      if (timer.phase !== "focus") {
        setTimerState(set, ready());
        set({ timerReview: false });
        return { status: "ended" };
      }
      const block = finishedSession(timer, now);
      if (!block) return { status: "too-short" };
      const session = saveTimerBlock(block) ?? get().sessions.find((item) => item.id === block.sessionId);
      setTimerState(set, ready());
      set({ timerReview: false });
      return session ? { status: "saved", session } : { status: "ended" };
    },
    endStudyTimer: () => {
      if (adoptNewerTimer()) return { status: "idle" };
      const state = get();
      const now = Date.now();
      const timer = state.timer;
      if (timer.kind === "pomodoro" || isTimerIdle(timer, now)) return { status: "idle" };
      if (!timer.ended && timerUnsavedSeconds(timer, now) < 60) return { status: "too-short" };
      const ended = endTimerState(timer, now);
      if (ended !== timer) setTimerState(set, ended);
      set({ timerReview: true });
      return { status: "review" };
    },
    setTimerReviewOpen: (open) => {
      if (get().timerReview !== open) set({ timerReview: open });
    },
    saveTimerReview: (edit) => {
      const state = get();
      const now = Date.now();
      const timer = state.timer;
      if (state.loading || state.locked || timer.kind === "pomodoro" || !timer.ended) return { status: "idle" };
      // Scheda rimasta indietro (in background, evento "storage" perso): vince lo stato più recente.
      if (adoptNewerTimer()) return { status: "idle" };
      const block = finishedSession(timer, now);
      if (!block) return { status: "too-short" };
      // Minuti corretti (cronometro rimasto acceso): la fine si sposta, l'inizio resta quello vero.
      const times = reviewedSessionTimes(block, timerElapsedSeconds(timer, now), edit.minutes);
      if (sessionEndsInFuture(times.end, now)) return { status: "future" };
      const subjectId = knownSubjectId(state, edit.subjectId);
      const session =
        saveTimerBlock({
          ...block,
          start: times.start,
          end: times.end,
          actualMinutes: edit.minutes,
          // Cronometro senza obiettivo: il previsto è il tempo studiato, quindi quello corretto.
          plannedMinutes: timer.kind === "stopwatch" && timer.durationSeconds <= 0 ? edit.minutes : block.plannedMinutes,
          subjectId,
          topicId: topicFor(state, subjectId, edit.topicId),
          title: edit.title,
          notes: edit.notes,
          template: edit.template
        }) ?? get().sessions.find((item) => item.id === block.sessionId);
      // Il timer resta nella sua modalità, pronto per la prossima sessione.
      const nextSubjectId = knownSubjectId(state, timer.subjectId);
      const durations = timerDurationsFor(state, nextSubjectId);
      setTimerState(
        set,
        // Riepilogo salvato: «Cosa studi?» riparte vuoto per la prossima sessione.
        defaultTimer(timer.mode, {
          kind: timer.kind,
          durations,
          subjectId: nextSubjectId,
          title: "",
          template: timer.template,
          targetMinutes: durations.stopwatchTargetMinutes
        })
      );
      set({ timerReview: false });
      return session ? { status: "saved", session } : { status: "idle" };
    },
    skipBreak: () => {
      if (adoptNewerTimer()) return;
      const state = get();
      const timer = state.timer;
      const next = skipBreakState(timer, Date.now(), timerDurationsFor(state, timer.subjectId), createId("session"));
      if (next !== timer) setTimerState(set, next);
    },
    setTimerKind: (kind) => {
      const state = get();
      const current = state.timer;
      if (current.kind === kind) return;
      const subjectId = knownSubjectId(state, current.subjectId);
      const durations = timerDurationsFor(state, subjectId);
      setTimerState(
        set,
        defaultTimer("pomodoro", {
          kind,
          durations,
          subjectId,
          topicId: topicFor(state, subjectId, current.topicId),
          title: current.title,
          template: current.template,
          targetMinutes: durations.stopwatchTargetMinutes
        })
      );
      set({ timerReview: false });
    },
    setTimerSubject: (subjectId) => {
      const state = get();
      const id = knownSubjectId(state, subjectId);
      if (state.timer.subjectId === id) return;
      setTimerState(set, syncTimerDurations(chosenByUser(timerForSubject(state, state.timer, id)), timerDurationsFor(state, id)));
    },
    setTimerDetails: (details) => {
      const state = get();
      const current = state.timer;
      const next: TimerState = { ...current };
      if (details.title !== undefined) next.title = details.title;
      if (details.template !== undefined) next.template = details.template;
      if (details.topicId !== undefined) {
        const topicId = details.topicId ? topicFor(state, current.subjectId, details.topicId) : undefined;
        if (topicId) next.topicId = topicId;
        else delete next.topicId;
      }
      if (next.title === current.title && next.template === current.template && next.topicId === current.topicId) return;
      setTimerState(set, next);
    },
    markTimerTargetNotified: () => {
      const current = get().timer;
      if (current.kind !== "stopwatch" || current.targetNotifiedSeconds === current.durationSeconds) return;
      setTimerState(set, { ...current, targetNotifiedSeconds: current.durationSeconds });
    },
    restoreStudyTimer: (previous) => {
      if (!isTimerIdle(get().timer)) return false;
      setTimerState(set, previous);
      // Annulla dopo Scarta dal riepilogo: il riepilogo torna aperto.
      set({ timerReview: previous.ended === true });
      return true;
    },
    reloadStudyTimer: () => {
      const stored = loadTimer();
      // Solo `set`: riscriverlo in localStorage farebbe rimbalzare l'evento tra le schede.
      // Se un'altra scheda ha salvato o scartato la sessione, il riepilogo qui si chiude.
      if ((stored.changedAt ?? 0) > (get().timer.changedAt ?? 0)) set(stored.ended ? { timer: stored } : { timer: stored, timerReview: false });
    },
    saveTimerSettings: async ({ subjectId, subject, defaults }) => {
      const writes: Array<Promise<void>> = [];
      const id = knownSubjectId(get(), subjectId);
      if (id && subject !== undefined) writes.push(get().updateSubject(id, { timer: subject ?? undefined }));
      if (defaults !== undefined) writes.push(get().updatePreferences({ timer: defaults ?? undefined }));
      const state = get();
      const synced = syncTimerDurations(chosenByUser(state.timer), timerDurationsFor(state, state.timer.subjectId));
      if (synced !== state.timer) setTimerState(set, synced);
      await Promise.all(writes);
    }
  };
});

useStudyStore.subscribe(forgetKeysOnLock);

// Preferenze arrivate da fuori (avvio, sblocco, altro dispositivo via cloud, cambio account): il tema
// dell'account diventa anche quello del dispositivo, così l'avvio e la schermata di blocco lo mostrano
// subito. Preferenze vuote (bloccato, uscita) o senza tema: resta l'ultimo del dispositivo.
useStudyStore.subscribe((state, previous) => {
  if (state.preferences === previous.preferences || state.locked || state.loading) return;
  const settings = lookFromAccount(state.settings, selectPreferences(state));
  if (settings === state.settings) return;
  useStudyStore.setState({ settings });
  // Errori già mostrati da persistError; il prossimo salvataggio riprova (le impostazioni restano diverse).
  requestPersist().catch(() => undefined);
});

export const hasAnyLocalData = (state: CollectionsState) => countEntities(state) > 0;
