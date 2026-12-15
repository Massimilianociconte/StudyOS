import test from "node:test";
import assert from "node:assert/strict";
import { createBackupEnvelope, inferBackupScope, snapshotFromBackup } from "../src/lib/backup.ts";
import { normalizeCollections } from "../src/lib/collections.ts";

import { decryptString, encryptString } from "../src/lib/crypto.ts";

const snap = (data) => ({ version: 1, exportedAt: "x", ...normalizeCollections(data) });

test("backup parziali vecchi (senza scope) riconosciuti -> merge invece di cancellare tutto", () => {
  assert.equal(inferBackupScope({ format: "studyos.backup", version: 1 }, snap({ tasks: [{ id: "t" }] })), "tasks");
  assert.equal(inferBackupScope({ format: "studyos.backup", version: 1 }, snap({ events: [{ id: "e" }] })), "calendar");
  assert.equal(inferBackupScope({ format: "studyos.backup", version: 1 }, snap({ tasks: [{ id: "t" }], events: [{ id: "e" }] })), "full");
  assert.equal(inferBackupScope({ format: "studyos.backup", version: 1, scope: "subjects" }, snap({})), "subjects");
});

test("normalizeCollections scarta elementi senza id e collezioni mancanti", () => {
  const result = normalizeCollections({ tasks: [{ id: "a" }, null, { title: "no id" }], subjects: "bad" });
  assert.equal(result.tasks.length, 1);
  assert.deepEqual(result.subjects, []);
  assert.deepEqual(result.widgets, []);
});

test("la copia protetta conserva il profilo solo nel contenuto cifrato", async () => {
  const profile = { name: "Profilo di prova" };
  const data = snap({ tasks: [{ id: "a" }] });
  const backup = await createBackupEnvelope(data, { profile }, "password");
  assert.ok(!JSON.stringify(backup).includes(profile.name));
  const decoded = JSON.parse(await decryptString(backup.crypto, "password"));
  assert.deepEqual(decoded.settings.profile, profile);
  assert.deepEqual((await snapshotFromBackup(backup, "password")).tasks, data.tasks);
  await assert.rejects(snapshotFromBackup(backup, "altra password"), /Passphrase/);
});

test("copie danneggiate non diventano ripristini vuoti o incompleti", async () => {
  for (const data of [{}, "bad", { tasks: "bad" }, { tasks: [null] }, { tasks: [{ id: " " }] },
    { tasks: [{ id: "a" }, { id: "a" }] }, { version: 2, tasks: [] }]) {
    await assert.rejects(snapshotFromBackup({ encrypted: false, data }), /Backup/);
  }
  const crypto = await encryptString(JSON.stringify({ tasks: "bad" }), "password");
  await assert.rejects(snapshotFromBackup({ encrypted: true, crypto }, "password"), /Backup/);
});

test("ambito della copia coerente e compatibilità con copie precedenti", async () => {
  const data = { tasks: [{ id: "a" }] };
  for (const scope of ["unknown", "calendar", "full"]) {
    await assert.rejects(snapshotFromBackup({ encrypted: false, scope, data }), /Backup/);
  }
  const old = await snapshotFromBackup({ encrypted: false, data });
  assert.equal(inferBackupScope({}, old), "tasks");
  const empty = await createBackupEnvelope(snap({}), {});
  assert.deepEqual((await snapshotFromBackup(empty)).tasks, []);
});

test("una copia storica incompleta non può essere interpretata come sostituzione totale", async () => {
  for (const data of [{ tasks: [] }, { notes: [{ id: "n" }] }, { tasks: [{ id: "a" }], events: [{ id: "b" }] }]) {
    await assert.rejects(snapshotFromBackup({ encrypted: false, data }), /Backup incompleto/);
  }
  const data = { subjects: [], tasks: [], events: [], exams: [], sessions: [] };
  assert.deepEqual((await snapshotFromBackup({ encrypted: false, data })).notes, []);
});
