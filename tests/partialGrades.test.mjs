import test from "node:test";
import assert from "node:assert/strict";
import { partialAverage, partialResult, syncPartialGrades } from "../src/lib/partialGrades.ts";
import { gradeStats, librettoEntries } from "../src/lib/grades.ts";
import { isDateToDecide } from "../src/lib/examOutcome.ts";

const first = { first: 30, firstWeight: 50, firstDate: "2026-01-02" };
const both = { ...first, second: 27 };
const date = "2026-01-02T12:00:00Z";
const old = { id: "x", subjectId: "s", targetGrade: 30, grade: 30, status: "done", preparation: 100, honors: true, tags: ["a"], date };
const stats = exam => gradeStats(librettoEntries([exam], [{ id: "s", name: "Fisiologia", cfu: 8 }]));

test("conversione senza credito, poi media e voto modificabile sullo stesso esame", () => {
  const open = { ...old, ...partialResult(first, date, old) };
  assert.equal(open.grade, undefined);
  assert.equal(open.honors, false);
  assert.equal(isDateToDecide(open), true);
  assert.equal(stats(open).cfuEarned, 0);
  assert.equal(partialAverage(both), 28.5);
  const done = { ...open, ...partialResult(both, date, open) };
  assert.equal(stats(done).weighted, 29);
  assert.equal(stats(done).cfuEarned, 8);
  assert.deepEqual(done.tags, ["a"]);
  assert.equal(partialResult(both, date, done, 28).grade, 28);
});

test("pesi complementari, estremi e voti non validi", () => {
  assert.equal(partialAverage({ ...both, firstWeight: 20 }), 27.6);
  for (const firstWeight of [0, 100, NaN, -10]) assert.throws(() => partialResult({ ...both, firstWeight }, date));
  for (const second of [17, 31, 24.5]) assert.throws(() => partialResult({ ...first, second }, date));
  assert.throws(() => partialResult(both, date, old, 31));
});



test("correggere il primo parziale non inventa un appello e conserva quello pianificato", () => {
  const open = { ...old, ...partialResult(first, date, old) };
  assert.equal(open.targetGrade, 28);
  assert.equal(isDateToDecide(partialResult(first, "2026-01-01T12:00:00Z", open)), true);
  const planned = { ...open, tags: [], date: "2026-03-01T12:00:00Z" };
  assert.equal(partialResult(first, date, planned).date, planned.date);
});

test("dati privati, riapertura, spostamento, voto unico ed eliminazione", () => {
  const open = { ...old, ...partialResult(first, date, old) };
  const initial = [{ id: "s", status: "completed" }, { id: "t", status: "active" }];
  const subjects = syncPartialGrades(initial, [old], old, open, date, first);
  assert.equal(subjects[0].status, "active");
  assert.deepEqual(subjects[0].partialGrades.x, first);
  const done = { ...open, ...partialResult(both, date, open) };
  const completed = syncPartialGrades(subjects, [open], open, done, date, both);
  assert.equal(completed[0].status, "completed");
  const single = syncPartialGrades(completed, [done], done, { ...done, grade: 22 }, date);
  assert.equal(single[0].partialGrades.x.inactive, true);
  const moved = { ...open, subjectId: "t" };
  const next = syncPartialGrades(subjects, [open], open, moved, date);
  assert.equal(next[0].partialGrades.x, undefined);
  assert.deepEqual(next[1].partialGrades.x, first);
  assert.equal(syncPartialGrades(next, [moved], moved, undefined, date)[1].partialGrades.x, undefined);
});
