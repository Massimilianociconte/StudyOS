import type { Subject } from "../types";
import { FOCUS_CLOCK_TEXT } from "./labels";
import { isTimerIdle, timerElapsedSeconds, type TimerState } from "./studyTimer";

export function focusClockSession(timer: TimerState, subjects: ReadonlyArray<Pick<Subject, "id" | "name">>, now: number) {
  if (timer.ended || timer.phase !== "focus" || isTimerIdle(timer, now)) return null;
  return {
    subject: subjects.find((subject) => subject.id === timer.subjectId)?.name ?? FOCUS_CLOCK_TEXT.noSubject,
    elapsedSeconds: timerElapsedSeconds(timer, now),
    paused: !timer.running
  };
}
