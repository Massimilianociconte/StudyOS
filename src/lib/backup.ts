import type { BackupEnvelope, StudySnapshot, UserSettings, VaultRecord } from "../types";
import { decryptString, encryptString } from "./crypto";
import { COLLECTIONS, countEntities, normalizeCollections } from "./collections";

export type BackupScope = NonNullable<BackupEnvelope["scope"]>;

const MIN_KDF_ITERATIONS = 100_000;
const MAX_KDF_ITERATIONS = 5_000_000;

const isValidCryptoRecord = (value: unknown): value is VaultRecord => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  return (
    record.algorithm === "AES-GCM" &&
    record.kdf === "PBKDF2-SHA256" &&
    typeof record.salt === "string" &&
    record.salt.length > 0 &&
    typeof record.iv === "string" &&
    record.iv.length > 0 &&
    typeof record.payload === "string" &&
    record.payload.length > 0 &&
    typeof record.iterations === "number" &&
    Number.isSafeInteger(record.iterations) &&
    record.iterations >= MIN_KDF_ITERATIONS &&
    record.iterations <= MAX_KDF_ITERATIONS
  );
};

export const createBackupEnvelope = async (
  snapshot: StudySnapshot,
  settings: UserSettings,
  passphrase?: string,
  scope: BackupScope = "full"
): Promise<BackupEnvelope> => {
  const exportedAt = new Date().toISOString();
  const backupSettings = {
    themeMode: settings.themeMode,
    palette: settings.palette,
    density: settings.density,
    cardShape: settings.cardShape,
    dateFormat: settings.dateFormat,
    profile: settings.profile
  };

  if (!passphrase) {
    return {
      format: "studyos.backup",
      version: 1,
      scope,
      exportedAt,
      encrypted: false,
      data: { ...snapshot, exportedAt },
      settings: backupSettings
    };
  }

  const cryptoRecord = await encryptString(JSON.stringify({ ...snapshot, exportedAt, scope, settings: backupSettings }), passphrase);
  return {
    format: "studyos.backup",
    version: 1,
    scope,
    exportedAt,
    encrypted: true,
    crypto: cryptoRecord
  };
};

export const readBackupEnvelope = async (file: File) => {
  let parsed: BackupEnvelope;
  try {
    parsed = JSON.parse(await file.text()) as BackupEnvelope;
  } catch {
    throw new Error("Il file non è un JSON valido.");
  }
  if (parsed?.format !== "studyos.backup" || parsed.version !== 1 || typeof parsed.encrypted !== "boolean") {
    throw new Error("Backup StudyOS non valido.");
  }
  if (parsed.encrypted && !parsed.crypto) throw new Error("Backup cifrato incompleto.");
  if (parsed.encrypted && !isValidCryptoRecord(parsed.crypto)) throw new Error("Backup cifrato non valido.");
  if (!parsed.encrypted && !parsed.data) throw new Error("Backup senza dati.");
  return parsed;
};

export const snapshotFromBackup = async (backup: BackupEnvelope, passphrase?: string): Promise<StudySnapshot> => {
  let raw: unknown;
  if (!backup.encrypted && backup.data) {
    raw = backup.data;
  } else {
    if (!backup.crypto || !passphrase) throw new Error("Passphrase richiesta per questo backup.");
    if (!isValidCryptoRecord(backup.crypto)) throw new Error("Backup cifrato non valido.");
    try {
      raw = JSON.parse(await decryptString(backup.crypto, passphrase));
    } catch {
      throw new Error("Passphrase del backup non valida.");
    }
  }
  // La normalizzazione tollerante eliminerebbe in silenzio righe danneggiate
  // prima di una possibile sostituzione di tutti i dati.
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("Backup non valido.");
  const source = raw as Record<string, unknown>;
  const { scope } = backup;
  if ((source.version !== undefined && source.version !== 1) ||
      (source.scope !== undefined && source.scope !== scope) ||
      (scope !== undefined && !["full", "tasks", "calendar", "subjects", "items"].includes(scope))) {
    throw new Error("Backup con versione o ambito non valido.");
  }
  const target = scope === "calendar" ? "events" : scope === "tasks" || scope === "subjects" ? scope : undefined;
  const present = COLLECTIONS.filter((key) => Object.hasOwn(source, key));
  // Le copie storiche possono precedere le nuove collezioni.
  if (!present.length || (target && !present.includes(target))) {
    throw new Error("Backup incompleto.");
  }
  for (const key of present) {
    const rows = source[key];
    if (!Array.isArray(rows) || (target && key !== target && rows.length)) {
      throw new Error(`Backup non valido: ${key}.`);
    }
    const ids = new Set<string>();
    for (const row of rows) {
      if (typeof row?.id !== "string" || !row.id.trim() || ids.has(row.id)) {
        throw new Error(`Backup con identificativo mancante o duplicato: ${key}.`);
      }
      ids.add(row.id);
    }
  }
  const collections = normalizeCollections(source);
  const snapshot = { version: 1 as const, exportedAt: backup.exportedAt, ...collections };
  if (inferBackupScope(backup, snapshot) === "full" &&
      !["subjects", "tasks", "events", "exams", "sessions"].every((key) => Object.hasOwn(source, key))) {
    throw new Error("Backup incompleto.");
  }
  return snapshot;
};

/**
 * Backup completi sostituiscono i dati; backup parziali (task, calendario, materie) vengono uniti.
 * I backup creati prima dell'introduzione di `scope` sono completi se contengono più collezioni.
 */
export const inferBackupScope = (backup: BackupEnvelope, snapshot: StudySnapshot): BackupScope => {
  if (backup.scope) return backup.scope;
  const nonEmpty = COLLECTIONS.filter((key) => snapshot[key].length > 0);
  if (nonEmpty.length === 1 && nonEmpty[0] === "tasks") return "tasks";
  if (nonEmpty.length === 1 && nonEmpty[0] === "events") return "calendar";
  if (nonEmpty.length === 1 && nonEmpty[0] === "subjects") return "subjects";
  return "full";
};

const COLLECTION_LABEL: Record<(typeof COLLECTIONS)[number], string> = {
  subjects: "materie",
  exams: "esami",
  events: "eventi",
  tasks: "attività",
  sessions: "sessioni",
  topics: "argomenti",
  attachments: "materiali",
  goals: "obiettivi",
  notes: "note",
  tags: "tag",
  reminders: "promemoria",
  widgets: "widget",
  preferences: "preferenze",
  notifications: "notifiche",
  studyGroups: "gruppi",
  groupInvites: "inviti",
  groupResources: "risorse condivise",
  groupActivities: "voci di cronologia dei gruppi",
  examPlans: "piani d'esame",
  decks: "raccolte di flashcard",
  flashcards: "flashcard",
  quizzes: "quiz",
  quizQuestions: "domande dei quiz",
  cardStates: "stati di ripasso",
  studyRuns: "sessioni di ripasso",
  aiAnalyses: "analisi degli agenti",
  aiRequests: "richieste agli agenti",
  studyMarks: "dubbi segnati"
};

export const backupSummary = (snapshot: StudySnapshot) => {
  const parts = COLLECTIONS.filter((key) => snapshot[key].length > 0).map((key) => `${snapshot[key].length} ${COLLECTION_LABEL[key]}`);
  return { total: countEntities(snapshot), text: parts.join(", ") || "nessun elemento" };
};

export const downloadJson = (fileName: string, payload: unknown) =>
  downloadBlob(fileName, new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" }));

export const downloadBlob = (fileName: string, blob: Blob) => {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = fileName;
  anchor.rel = "noopener";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Revoca differita: Safari/iOS annullano il download se l'URL viene revocato subito.
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
};
