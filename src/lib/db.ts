import Dexie, { type Table } from "dexie";
import type {
  AiAnalysis,
  AiRequest,
  AppNotification,
  Attachment,
  CalendarEvent,
  DashboardWidget,
  Exam,
  Flashcard,
  FlashcardState,
  StudyMark,
  Goal,
  ExamPlan,
  GroupActivity,
  GroupInvite,
  GroupResource,
  Note,
  Preferences,
  Quiz,
  QuizQuestion,
  Reminder,
  StudyDeck,
  StudyGroup,
  StudyRun,
  StudySession,
  StudySnapshot,
  StudyTopic,
  Subject,
  Tag,
  Task,
  UserSettings,
  VaultRecord
} from "../types";
import type { BarbCourse, BarbTeacher, UniversitySyncLog } from "./university/types";
import { COLLECTIONS, type CollectionKey, type SyncableEntity } from "./collections";
import type { SharedItem, SharedOutboxEntry } from "./sharing";

export interface BarbCourseRow extends BarbCourse {
  _key: string;
}

export interface BarbTeacherRow extends BarbTeacher {
  _key: string;
}

/** Coda locale delle modifiche da inviare al cloud (solo chiavi: il payload si legge dallo stato). */
export interface SyncOutboxRow {
  key: string; // `${entityType}:${entityId}`
  collection: CollectionKey;
  entityType: string;
  entityId: string;
  deleted: boolean;
  deletedAt?: string;
  queuedAt: number;
  /**
   * La pagina che ha accodato la voce (outboxWriter() in persistence.ts). Senza Web Locks più schede
   * scrivono insieme: per una voce di un'altra pagina l'invio confronta memoria e disco (P15).
   * Assente nelle voci di versioni precedenti e in quelle accodate dalla sync: vale come «altra pagina».
   */
  writer?: string;
  /**
   * Voce che non partirà mai così com'è (stuckOutbox.ts): oltre il limite del cloud ("too-large")
   * o rifiutata dalla validazione del server ("rejected"). Non conta tra le modifiche da inviare;
   * una modifica locale riaccoda la voce senza segno e la rimette in gioco.
   */
  parked?: "too-large" | "rejected";
  /** Dimensione dell'invio fermo, in byte (per l'elenco nel pannello Account). */
  parkedSize?: number;
}

export interface MetaRow {
  key: string;
  value: unknown;
}

/** Copia locale del file di un materiale (id del materiale). Solo metadati: i byte sono in `attachmentBytes`. */
export interface AttachmentFileRow {
  id: string;
  /** 1 = unica copia, da caricare (mai tolta per spazio); 0 = cache di un file già nel cloud. */
  pending: 0 | 1;
  /** Account in cui il caricamento è confermato. */
  uploadedFor?: string;
  /** Tipo con cui si carica e si scarica. */
  type: string;
  size: number;
  usedAt: number;
  /** Byte cifrati con la chiave del vault (IV di questo file, salt della chiave). */
  sealed?: { iv: string; salt: string };
}

export interface AttachmentBytesRow {
  id: string;
  bytes: ArrayBuffer;
}

/** Oggetto del bucket da eliminare (materiale eliminato qui). `owner`: account dei dati quando è stato eliminato. */
export interface AttachmentDeleteRow {
  id: string;
  owner?: string;
  queuedAt: number;
}

const V1_STORES = {
  settings: "id",
  vault: "id, updatedAt",
  subjects: "id, updatedAt, archived, status, semester",
  exams: "id, date, subjectId, status",
  events: "id, start, end, category, subjectId, status, priority",
  tasks: "id, dueDate, subjectId, status, priority, importance",
  sessions: "id, start, subjectId, status, template",
  topics: "id, subjectId, nextReviewDate, difficulty",
  attachments: "id, addedAt, linkedEntityType, linkedEntityId, mimeType",
  goals: "id, deadline, category, status",
  notes: "id, linkedEntityType, linkedEntityId",
  tags: "id, label",
  reminders: "id, remindAt, done, linkedEntityType",
  widgets: "id, type, order, visible"
};

class StudyOSDatabase extends Dexie {
  settings!: Table<UserSettings, string>;
  vault!: Table<VaultRecord, string>;
  subjects!: Table<Subject, string>;
  exams!: Table<Exam, string>;
  events!: Table<CalendarEvent, string>;
  tasks!: Table<Task, string>;
  sessions!: Table<StudySession, string>;
  topics!: Table<StudyTopic, string>;
  attachments!: Table<Attachment, string>;
  goals!: Table<Goal, string>;
  notes!: Table<Note, string>;
  tags!: Table<Tag, string>;
  reminders!: Table<Reminder, string>;
  widgets!: Table<DashboardWidget, string>;
  preferences!: Table<Preferences, string>;
  notifications!: Table<AppNotification, string>;
  studyGroups!: Table<StudyGroup, string>;
  groupInvites!: Table<GroupInvite, string>;
  groupResources!: Table<GroupResource, string>;
  groupActivities!: Table<GroupActivity, string>;
  barbCourses!: Table<BarbCourseRow, string>;
  barbTeachers!: Table<BarbTeacherRow, string>;
  barbSyncLogs!: Table<UniversitySyncLog, string>;
  syncOutbox!: Table<SyncOutboxRow, string>;
  meta!: Table<MetaRow, string>;
  sharedItems!: Table<SharedItem, string>;
  sharedOutbox!: Table<SharedOutboxEntry, string>;
  attachmentFiles!: Table<AttachmentFileRow, string>;
  attachmentBytes!: Table<AttachmentBytesRow, string>;
  attachmentDeletes!: Table<AttachmentDeleteRow, string>;
  examPlans!: Table<ExamPlan, string>;
  decks!: Table<StudyDeck, string>;
  flashcards!: Table<Flashcard, string>;
  quizzes!: Table<Quiz, string>;
  quizQuestions!: Table<QuizQuestion, string>;
  cardStates!: Table<FlashcardState, string>;
  studyMarks!: Table<StudyMark, string>;
  studyRuns!: Table<StudyRun, string>;
  aiAnalyses!: Table<AiAnalysis, string>;
  aiRequests!: Table<AiRequest, string>;

  constructor() {
    super("studyos-local-db");

    this.version(1).stores(V1_STORES);

    // v2: University Data Layer (BARB prima implementazione). Non tocca le tabelle v1.
    this.version(2).stores({
      ...V1_STORES,
      barbCourses: "_key, semester, character, year",
      barbTeachers: "_key",
      barbSyncLogs: "id, startedAt, scope"
    });

    // v3: cloud sync per-entità (outbox + meta cursori/flag). Tabelle precedenti invariate.
    this.version(3).stores({
      syncOutbox: "key, queuedAt, collection",
      meta: "key"
    });

    // v4: preferenze personali sincronizzate (nome, obiettivo settimanale, CFU del corso).
    this.version(4).stores({
      preferences: "id"
    });

    // v5: notifiche account + gruppi collaborativi. Tabelle precedenti invariate.
    this.version(5).stores({
      notifications: "id, updatedAt, kind, readAt",
      studyGroups: "id, updatedAt, inviteCode",
      groupInvites: "id, updatedAt, groupId, status, code",
      groupResources: "id, updatedAt, groupId, pinned",
      groupActivities: "id, updatedAt, groupId"
    });

    // v6: dati di altre persone (condivisione). Fuori da COLLECTIONS, dalla sync personale e dai
    // backup: chiave `${ownerId}:${entityType}:${entityId}`.
    this.version(6).stores({
      sharedItems: "key, ownerId, entityType",
      sharedOutbox: "key, queuedAt"
    });

    // v7: file dei materiali fuori dal JSON sincronizzato (src/lib/attachmentFiles.ts). Metadati e byte
    // in tabelle separate (leggere lo stato non carica i file), più le eliminazioni da fare nel bucket.
    // Tabelle nuove e vuote: niente da convertire, i file incorporati di prima si migrano col tempo.
    this.version(7).stores({
      attachmentFiles: "id, pending, usedAt",
      attachmentBytes: "id",
      attachmentDeletes: "id"
    });
    // v8: piano d'esame personale sopra gli appelli dei gruppi (collezione examPlans, sync personale).
    // Tabella nuova e vuota: niente da convertire.
    this.version(8).stores({
      examPlans: "id, updatedAt, sessionId"
    });
    // v9: flashcard, quiz, ripasso personale, analisi e richieste agli agenti (sync per entità).
    // Tabelle nuove e vuote: niente da convertire.
    this.version(9).stores({
      decks: "id, updatedAt, parentId, subjectId",
      flashcards: "id, updatedAt, deckId",
      quizzes: "id, updatedAt, deckId",
      quizQuestions: "id, updatedAt, quizId",
      cardStates: "id, updatedAt, due",
      studyRuns: "id, updatedAt, startedAt",
      aiAnalyses: "id, updatedAt",
      aiRequests: "id, updatedAt, status"
    });
    // v10: segni «dubbio» su flashcard e domande (collezione studyMarks, sync personale).
    // Tabella nuova e vuota: niente da convertire.
    this.version(10).stores({
      studyMarks: "id, updatedAt, kind"
    });
  }
}

export const db = new StudyOSDatabase();

export const collectionTable = (key: CollectionKey) =>
  db[key] as unknown as Table<SyncableEntity, string>;

export const dataTables = COLLECTIONS.map((key) => collectionTable(key));

export const clearDataTables = async () => {
  await db.transaction("rw", dataTables, async () => {
    await Promise.all(dataTables.map((table) => table.clear()));
  });
};

export const readSnapshotFromDb = async (): Promise<StudySnapshot> => {
  const entries = await db.transaction("r", dataTables, () =>
    Promise.all(COLLECTIONS.map(async (key) => [key, await collectionTable(key).toArray()] as const))
  );
  const snapshot = Object.fromEntries(entries) as unknown as StudySnapshot;
  snapshot.widgets = [...snapshot.widgets].sort((a, b) => a.order - b.order);
  return { ...snapshot, version: 1, exportedAt: new Date().toISOString() };
};

export const writeSnapshotToDb = async (snapshot: StudySnapshot) => {
  await db.transaction("rw", dataTables, async () => {
    await Promise.all(dataTables.map((table) => table.clear()));
    await Promise.all(
      COLLECTIONS.map((key) => collectionTable(key).bulkPut((snapshot[key] ?? []) as unknown as SyncableEntity[]))
    );
  });
};

export const getMeta = async <T,>(key: string): Promise<T | undefined> =>
  (await db.meta.get(key))?.value as T | undefined;

export const setMeta = async (key: string, value: unknown) => {
  await db.meta.put({ key, value });
};

export const deleteMeta = async (key: string) => {
  await db.meta.delete(key);
};
