import type { Exam, PartialGrades, Subject } from "../types";
import { failedExamPatch, isDateToDecide, withoutDateToDecide } from "./examOutcome";
import { isValidGrade } from "./grades";

export function partialAverage({ first, second, firstWeight }: PartialGrades) {
  if (!isValidGrade(first) || (second !== undefined && !isValidGrade(second)) ||
      !Number.isInteger(firstWeight) || firstWeight <= 0 || firstWeight >= 100) {
    throw new Error("Controlla i voti e i pesi dei parziali.");
  }
  return second === undefined ? undefined : (first * firstWeight + second * (100 - firstWeight)) / 100;
}

export function partialResult(parts: PartialGrades, date: string, exam?: Exam, override?: number, honors = false) {
  const average = partialAverage(parts);
  if (average === undefined) {
    const pending = exam && exam.status !== "done" && !isDateToDecide(exam) && Date.parse(exam.date) > Date.parse(date) ? exam.date : undefined;
    return {
      ...failedExamPatch({ status: exam?.status ?? "studying", date, tags: exam?.tags ?? [] }, pending),
      // Il vecchio modulo copiava il voto nel campo obiettivo condivisibile.
      ...(exam?.status === "done" && exam.grade === exam.targetGrade && { targetGrade: 28 }),
      preparation: exam && exam.status !== "done" ? exam.preparation : 50
    };
  }
  const grade = override ?? Math.round(average);
  if (!isValidGrade(grade)) throw new Error("Voto finale non valido.");
  return { status: "done" as const, preparation: 100, date, grade, honors: honors && grade === 30,
    passFail: false, tags: withoutDateToDecide(exam?.tags) };
}

// I progressi dell'esame si possono condividere. I voti restano sulla materia privata.
export function syncPartialGrades(subjects: Subject[], exams: Exam[], before: Exam | undefined, after: Exam | undefined, now: string, parts?: PartialGrades) {
  const previous = before && subjects.find(s => s.id === before.subjectId)?.partialGrades?.[before.id];
  if (!parts && !previous) return subjects;
  if (!parts && before?.subjectId === after?.subjectId) {
    if (!previous || !after || after.status !== "done" || previous.inactive) return subjects;
    if (before?.status === "done" && before.grade === after.grade && before.passFail === after.passFail) return subjects;
    return subjects.map(subject => subject.id !== after.subjectId ? subject : {
      ...subject, updatedAt: now, partialGrades: { ...subject.partialGrades, [after.id]: { ...previous, inactive: true } }
    });
  }
  return subjects.map(subject => {
    if (subject.id === after?.subjectId && (parts || previous)) {
      const completed = after.status === "done";
      const reopen = subject.status === "completed" && !exams.some(e => e.id !== after.id && e.subjectId === subject.id && !e.archived && e.status === "done");
      const status = !parts || subject.archived || subject.status === "archived" ? subject.status :
        completed ? "completed" : reopen || subject.status === "not-started" ? "active" : subject.status;
      return { ...subject, status, updatedAt: now, partialGrades: { ...subject.partialGrades, [after.id]: (parts ?? previous)! } };
    }
    if (previous && before && subject.id === before.subjectId) {
      const partialGrades = { ...subject.partialGrades };
      delete partialGrades[before.id];
      return { ...subject, partialGrades, updatedAt: now };
    }
    return subject;
  });
}
