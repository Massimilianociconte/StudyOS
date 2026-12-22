import test from "node:test";
import assert from "node:assert/strict";
import { completionRate, studyStreak, todayEvents, upcomingExams, urgentTasks } from "../src/lib/selectors.ts";
import { dueTopics, scheduleReview } from "../src/lib/review.ts";
import { librettoEntries } from "../src/lib/grades.ts";
import { projectGraduation } from "../src/lib/graduation.ts";
import { openExamOf } from "../src/lib/subjectProgress.ts";
import { mergeBlocker } from "../src/lib/subjectMerge.ts";
import { checkConsistency } from "../src/lib/examConsistency.ts";
import { buildQueue, waitLabel } from "../src/lib/learnSession.ts";
import { resolveDoubts } from "../src/lib/learnMarks.ts";
import { shiftPatchDays } from "../src/lib/occurrenceLookup.ts";
import { useStudyStore } from "../src/store/useStudyStore.ts";
import * as learning from "../src/store/learning.ts";
import { sessionFromRow } from "../src/lib/groupExams.ts";
import { applyPlanPatch, newExamPlan } from "../src/lib/examPlans.ts";

const STAMP = { createdAt: "2026-11-01T08:00:00.000Z", updatedAt: "2026-11-01T08:00:00.000Z", archived: false, tags: [] };

test("selectors: multi-day todayEvents, archived exclusions, invalid date guards", () => {
  const now = new Date(2026, 11, 10, 12, 0, 0);
  const overnight = {
    ...STAMP, id: "ov1", title: "Notte", description: "", category: "personal", color: "#22C55E", priority: "medium",
    start: new Date(2026, 11, 9, 22, 0).toISOString(),
    end: new Date(2026, 11, 10, 6, 0).toISOString(),
    recurrence: "none", status: "planned", checklist: [], attachmentIds: [], notes: "", links: []
  };
  assert.equal(todayEvents([overnight], now).length, 1);

  assert.equal(studyStreak([{ ...STAMP, id: "s1", status: "completed", actualMinutes: 30, start: "not-a-date" }], now), 0);

  const exams = [
    { ...STAMP, id: "e-arch", archived: true, subjectId: "sub", date: "2026-12-20T09:00:00.000Z", status: "planned", preparation: 10, program: [] },
    { ...STAMP, id: "e-live", archived: false, subjectId: "sub", date: "2026-12-21T09:00:00.000Z", status: "planned", preparation: 10, program: [] }
  ];
  assert.deepEqual(upcomingExams(exams, 4, now).map((e) => e.id), ["e-live"]);

  const tasks = [
    { ...STAMP, id: "t-bad", title: "Bad", description: "", priority: "low", dueDate: "invalid", status: "todo", subtasks: [], attachmentIds: [], notes: "", estimatedMinutes: 10, energy: "low", difficulty: 1, importance: 1 },
    { ...STAMP, id: "t-hi", title: "Hi", description: "", priority: "urgent", status: "todo", subtasks: [], attachmentIds: [], notes: "", estimatedMinutes: 10, energy: "low", difficulty: 1, importance: 5 },
    { ...STAMP, id: "t-done", title: "Done", description: "", priority: "low", status: "done", subtasks: [], attachmentIds: [], notes: "", estimatedMinutes: 10, energy: "low", difficulty: 1, importance: 1 },
    { ...STAMP, id: "t-arch", title: "Arch", description: "", priority: "low", status: "archived", subtasks: [], attachmentIds: [], notes: "", estimatedMinutes: 10, energy: "low", difficulty: 1, importance: 1 }
  ];
  assert.deepEqual(urgentTasks(tasks, 2, now).map((t) => t.id), ["t-hi", "t-bad"]);
  assert.equal(completionRate(tasks), 33);
});

test("review: MAX_EASE cap, NaN ease guard, timestamp sorting", () => {
  const high = scheduleReview({ completedReviews: 5, intervalDays: 10, ease: 2.95 }, "easy");
  assert.equal(high.ease, 3.0);
  const bad = scheduleReview({ completedReviews: 1, intervalDays: 2, ease: Number.NaN }, "good");
  assert.equal(bad.ease, 2.5);
  assert.ok(Number.isFinite(bad.intervalDays));

  const now = new Date("2026-12-10T23:00:00.000Z");
  const sorted = dueTopics([
    { id: "later", archived: false, nextReviewDate: "2026-12-10T10:00:00+02:00" }, // 08:00Z
    { id: "earlier", archived: false, nextReviewDate: "2026-12-10T07:30:00Z" }
  ], now);
  assert.deepEqual(sorted.map((t) => t.id), ["earlier", "later"]);
});

test("grades: timestamp sort handles mixed offsets", () => {
  const subjects = [
    { ...STAMP, id: "s1", name: "A", cfu: 6 },
    { ...STAMP, id: "s2", name: "B", cfu: 6 }
  ];
  const entries = librettoEntries([
    { ...STAMP, id: "e1", subjectId: "s1", date: "2026-06-10T10:00:00+02:00", status: "done", grade: 28 }, // 08:00Z
    { ...STAMP, id: "e2", subjectId: "s2", date: "2026-06-10T09:00:00Z", status: "done", grade: 30 } // 09:00Z (more recent!)
  ], subjects);
  assert.deepEqual(entries.map((e) => e.examId), ["e2", "e1"]);
});

test("graduation: NaN thesis does not poison totals", () => {
  const barb = projectGraduation({ program: "barb", weightedAverage: 28, honors: 0, thesis: Number.NaN, abroad: false });
  assert.ok(barb && Number.isFinite(barb.total));
  const sb = projectGraduation({ program: "scienze-biologiche", weightedAverage: 28, honors: 0, thesis: Number.NaN, abroad: false });
  assert.ok(sb && Number.isFinite(sb.total));
});

test("subjectProgress & subjectMerge: archived exams ignored; conflicting libretto exams blocked", () => {
  const now = new Date(2026, 11, 10, 10);
  const exams = [
    { ...STAMP, id: "x-arch", archived: true, subjectId: "s1", status: "planned", date: "2026-12-11", preparation: 50 },
    { ...STAMP, id: "x-live", archived: false, subjectId: "s1", status: "planned", date: "2026-12-15", preparation: 80 }
  ];
  assert.equal(openExamOf("s1", exams, now)?.id, "x-live");

  const keep = { ...STAMP, id: "k", name: "Bio", teacher: "", color: "#fff", icon: "BookOpen", cfu: 6, semester: "", status: "completed", notes: "" };
  const drop = { ...keep, id: "d", name: "Biologia" };
  const recorded = [
    { ...STAMP, id: "ek", subjectId: "k", status: "done", grade: 28, date: "2026-06-01" },
    { ...STAMP, id: "ed", subjectId: "d", status: "done", grade: 25, date: "2026-07-01" }
  ];
  assert.match(mergeBlocker(keep, drop, new Set(), recorded) ?? "", /libretto/);
  assert.equal(mergeBlocker(keep, drop, new Set(), [recorded[0]]), null);
});

test("examConsistency: excludes archived/undone exams from passed_but_selected_future", () => {
  const s = sessionFromRow({
    id: "gexam_a1", group_id: "gx", course_key: "barb:bio", course_id: "bio", course_name: "Bio",
    exam_date: "2027-01-20", kind: "appello", label: "", exam_time: null, room: "", notes: "",
    registration_opens: null, registration_closes: null, barb_session_id: null, source: "member", version: 1,
    created_by: "u", created_by_name: "B", updated_by: "u", updated_by_name: "B", deleted_at: null, deleted_by_name: null,
    created_at: "", updated_at: ""
  });
  const plan = applyPlanPatch(newExamPlan(s, "G", "2026-12-01T00:00:00Z"), { selected: true }, s, "G", "2026-12-01T00:00:00Z");
  const report = checkConsistency({
    now: new Date("2027-01-03T10:00:00Z"),
    subjects: [{ id: "sub", name: "Bio", archived: false }],
    exams: [
      { id: "x1", subjectId: "sub", date: "2026-06-01", status: "done", grade: 28, archived: true },
      { id: "x2", subjectId: "sub", date: "2026-06-02", status: "planned", grade: 28, archived: false }
    ],
    events: [],
    plans: [plan],
    links: { reminder: [], note: [], attachment: [] },
    linkTargets: {},
    groupExams: { ready: true, groupIds: ["gx"], groupNames: new Map([["gx", "G"]]), sessions: [s], overrides: [] },
    catalog: null
  });
  assert.ok(!report.issues.some((i) => i.code === "passed_but_selected_future"));
});

test("learnSession: waitLabel handles 22-26h DST day and hard queue tie-breaks by ease ascending", () => {
  assert.equal(waitLabel(23 * 3_600_000), "1 giorno");
  assert.equal(waitLabel(25 * 3_600_000), "1 giorno");
  assert.equal(waitLabel(21 * 3_600_000), "21 ore");

  const decks = [{ ...STAMP, id: "d1", title: "D", description: "", kind: "topic", position: 1 }];
  const cards = [
    { ...STAMP, id: "c1", deckId: "d1", front: [], back: [], position: 1, revision: 1 },
    { ...STAMP, id: "c2", deckId: "d1", front: [], back: [], position: 2, revision: 1 }
  ];
  const states = new Map([
    ["c1", { ...STAMP, id: "c1", ownerId: "", reps: 3, lapses: 3, ease: 1.9, intervalDays: 1, due: "2026-12-20T00:00:00Z", lastResult: "wrong", correct: 1, wrong: 2, doubt: 0, revision: 1 }],
    ["c2", { ...STAMP, id: "c2", ownerId: "", reps: 3, lapses: 3, ease: 1.4, intervalDays: 1, due: "2026-12-20T00:00:00Z", lastResult: "wrong", correct: 1, wrong: 2, doubt: 0, revision: 1 }]
  ]);
  const q = buildQueue(cards, states, decks, new Date("2026-12-10T10:00:00Z"), { filter: "hard", limit: 10, order: "priority", seed: 1 });
  assert.deepEqual(q.map((c) => c.id), ["c2", "c1"]);
});

test("learnMarks: resolveDoubts matches ownerId across own and shared sources", () => {
  const ownCard = { ...STAMP, id: "same-id", deckId: "d-own", front: [{ type: "text", text: "Own" }], back: [], position: 1, revision: 1 };
  const sharedCard = { ...STAMP, id: "same-id", deckId: "d-sh", front: [{ type: "text", text: "Shared" }], back: [], position: 1, revision: 1 };
  const resolved = resolveDoubts(
    [{ ...STAMP, id: "same-id", kind: "card", ownerId: "peer-1" }],
    [
      { bundle: { decks: [], flashcards: [ownCard], quizzes: [], quizQuestions: [] } },
      { owner: { id: "peer-1", name: "Anna" }, bundle: { decks: [], flashcards: [sharedCard], quizzes: [], quizQuestions: [] } }
    ]
  );
  assert.equal(resolved.length, 1);
  assert.equal(resolved[0].owner?.id, "peer-1");
  assert.equal(resolved[0].card?.deckId, "d-sh");
});

test("store/learning: moveCards clears stale subjectId on cardStates", async () => {
  useStudyStore.setState({
    loading: false,
    locked: false,
    subjects: [{ ...STAMP, id: "sub-1", name: "Bio" }],
    decks: [],
    flashcards: [],
    quizzes: [],
    quizQuestions: [],
    cardStates: [],
    studyRuns: [],
    aiAnalyses: [],
    aiRequests: [],
    studyMarks: []
  });
  const d1 = await learning.createDeck({ title: "Con materia", subjectId: "sub-1" });
  const d2 = await learning.createDeck({ title: "Senza materia" });
  const card = await learning.createCard(d1.id, { front: "Q", back: "A" });
  useStudyStore.setState({
    cardStates: [{ ...STAMP, id: card.id, ownerId: "", deckId: d1.id, subjectId: "sub-1", reps: 1, lapses: 0, ease: 2.5, intervalDays: 1, due: "2026-12-20T00:00:00Z", correct: 1, wrong: 0, doubt: 0, revision: 1 }]
  });
  await learning.moveCards([card.id], d2.id);
  const movedState = useStudyStore.getState().cardStates.find((s) => s.id === card.id);
  assert.equal(movedState?.deckId, d2.id);
  assert.equal("subjectId" in movedState, false);
});

test("occurrenceLookup: shiftPatchDays preserves wall-clock hour in series.timeZone across DST", () => {
  // 2026-10-25 Europe/Rome fall-back: 09:00 CEST (+02:00) -> 2026-10-26 09:00 CET (+01:00)
  const shifted = shiftPatchDays(
    { start: "2026-10-24T07:00:00.000Z", end: "2026-10-24T08:00:00.000Z" },
    2,
    { allDay: false, zone: "Europe/Rome" }
  );
  assert.equal(shifted.start, "2026-10-26T08:00:00.000Z");
  assert.equal(shifted.end, "2026-10-26T09:00:00.000Z");
});
