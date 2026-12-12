import test from "node:test";
import assert from "node:assert/strict";
import { focusClockSession } from "../src/lib/focusClockSession.ts";

const subjects = [{ id: "phys", name: "Fisiologia" }];
const start = 1_000_000;
const stopwatch = {
  kind: "stopwatch", mode: "classic", phase: "focus", running: true,
  accumulatedSeconds: 30, durationSeconds: 0, cycle: 0, remainingSeconds: 0,
  subjectId: "phys", startedAt: start - 60_000, runningSince: start
};
const still = { ...stopwatch, running: false, accumulatedSeconds: 73, runningSince: undefined, pausedAt: start };

test("reads running and paused elapsed time from the real timer without mutating it", () => {
  const snapshot = structuredClone(stopwatch);
  assert.deepEqual(focusClockSession(stopwatch, subjects, start + 43_800), {
    subject: "Fisiologia", elapsedSeconds: 73, paused: false
  });
  assert.deepEqual(focusClockSession(still, subjects, start + 120_000), {
    subject: "Fisiologia", elapsedSeconds: 73, paused: true
  });
  assert.deepEqual(stopwatch, snapshot);
});

test("shows elapsed, not remaining, for timed study and ignores the Pomodoro break", () => {
  const focus = { ...stopwatch, kind: "pomodoro", durationSeconds: 1500, endsAt: start + 1500_000 };
  assert.equal(focusClockSession(focus, subjects, start + 71_200).elapsedSeconds, 71);
  assert.equal(focusClockSession({ ...focus, phase: "short" }, subjects, start), null);
  assert.equal(focusClockSession({ ...focus, ended: true, running: false }, subjects, start), null);
});

test("keeps the overlay minimal until the first session; names untitled sessions", () => {
  const idle = { ...stopwatch, running: false, startedAt: undefined, runningSince: undefined, accumulatedSeconds: 0 };
  assert.equal(focusClockSession(idle, subjects, start), null);
  assert.equal(focusClockSession({ ...stopwatch, subjectId: undefined }, subjects, start).subject, "Sessione di studio");
});
