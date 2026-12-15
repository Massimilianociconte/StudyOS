import test from "node:test";
import assert from "node:assert/strict";
import { learningStats } from "../src/lib/learningStats.ts";
import { draftFromSession, plannedSessions, readSessionDraft, sessionEditPatch } from "../src/lib/studySessions.ts";

const now = new Date(2026, 11, 15, 11);
const at = (daysAgo) => new Date(2026, 11, 15 - daysAgo, 10).toISOString();
const stats = (runs) => learningStats({
  now, filter: { days: 1 }, runs, decks: [], states: [],
  cards: [{ id: "c", deckId: "d" }],
  quizzes: [{ id: "quiz", title: "Test" }],
  questions: [{ id: "q", quizId: "quiz" }]
});
const quiz = (daysAgo) => ({
  id: "quiz" + daysAgo, kind: "quiz", quizId: "quiz", startedAt: at(daysAgo), endedAt: at(daysAgo),
  score: 0, events: [{ i: "q", r: "wrong", at: at(daysAgo) }]
});

test("quiz ripreso e concluso oggi: tentativo ed errori nel periodo di conclusione", () => {
  const result = stats([{ ...quiz(0), startedAt: at(1) }]);
  assert.equal(result.quiz.attempts, 1);
  assert.equal(result.quiz.missed[0].wrong, 1);
});

test("la serie di giorni con risposte ai quiz continua oltre il filtro dei tentativi", () => {
  const result = stats([quiz(2), quiz(1), quiz(0)]);
  assert.equal(result.quiz.attempts, 1);
  assert.equal(result.quiz.missed[0].total, 1);
  assert.equal(result.streakDays, 3);
});

test("una sessione di 801 risposte su tre righe conta una volta anche fuori ordine", () => {
  const row = (id, continuesId, count, day = 0) => ({
    id, continuesId, kind: "flashcards", events: Array.from({ length: count }, () => ({ i: "c", r: "correct", at: at(day) }))
  });
  const result = stats([row("c", "b", 1), row("b", "a", 400), row("a", undefined, 400)]);
  assert.equal(result.answers.total, 801);
  assert.equal(result.sessions, 1);
  assert.equal(stats([row("b", "a", 1), row("a", undefined, 400, 1)]).sessions, 1);
});

test("le sessioni pianificate con offset diversi seguono l'ordine cronologico", () => {
  const rows = ["2026-10-25T02:05:00+01:00", "2026-10-25T02:55:00+02:00"].map((start) => ({ status: "planned", start }));
  assert.deepEqual(plannedSessions(rows), [rows[1], rows[0]]);
});

test("modificare le note durante l'ora solare ripetuta conserva gli istanti originali", () => {
  const previous = process.env.TZ;
  try {
    process.env.TZ = "Europe/Rome";
    const session = { start: "2026-10-25T01:15:12.000Z", end: "2026-10-25T01:45:12.000Z", actualMinutes: 30, template: "review" };
    const draft = { ...draftFromSession(session, [], []), notes: "appunti" };
    const result = readSessionDraft(draft, { session, subjects: [], topics: [], now: now.getTime() });
    assert.equal(result.ok, true);
    const patch = sessionEditPatch(session, result.value);
    assert.equal(patch.start, session.start);
    assert.equal(patch.end, session.end);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test("l'ultimo voto del quiz segue l'istante di consegna anche con offset diversi", () => {
  const end = new Date(at(0));
  const earlier = new Date(end.getTime() + 55 * 60000).toISOString().replace("Z", "+01:00");
  const result = stats([{ ...quiz(0), id: "prima", endedAt: earlier, score: 20 }, { ...quiz(0), score: 80 }]);
  assert.equal(result.quiz.lastScore, 80);
  assert.equal(result.quiz.perQuiz[0].lastScore, 80);
});
