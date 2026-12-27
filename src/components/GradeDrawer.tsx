import { partialAverage, partialResult } from "../lib/partialGrades";
import { parseLocalDateTime } from "../lib/dates";
import { useState } from "react";
import { useShallow } from "zustand/react/shallow";
import { format, parseISO, startOfDay } from "date-fns";
import { it } from "date-fns/locale";
import type { Exam, Subject } from "../types";
import { useStudyStore } from "../store/useStudyStore";
import { MAX_GRADE, MIN_GRADE, examToRecord, isValidGrade } from "../lib/grades";
import { examDraftChanged, failedExamPatch, markSubjectPassed, outcomeOf, recordDateFor, recordInstantFor, withoutDateToDecide, type ExamOutcome } from "../lib/examOutcome";
import { DateField, DateTimeField } from "./DatePicker";
import { Button, Drawer, Field, HelpTip, inputClass } from "./ui";
import { confirmDialog } from "./ConfirmDialog";
import { CAREER_HELP, GRADE_TEXT } from "../lib/labels/career";
import { useOnce } from "../hooks/useOnce";
import { SubjectDuplicateError, exactDuplicate } from "../lib/subjectIdentity";
import { IconMark, IconSelect } from "./IconSelect";
import { SubjectOptionMark } from "./SubjectSelect";

const GRADES = Array.from({ length: MAX_GRADE - MIN_GRADE + 1 }, (_, index) => MIN_GRADE + index);

const toDateInput = (iso?: string) => {
  if (!iso) return format(new Date(), "yyyy-MM-dd");
  const date = parseISO(iso);
  return Number.isNaN(date.getTime()) ? format(new Date(), "yyyy-MM-dd") : format(date, "yyyy-MM-dd");
};

/** Esame già nel libretto (con voto o idoneità): il modulo ne modifica il voto. */
const isGraded = (exam: Exam) => exam.status === "done" && (Boolean(exam.passFail) || isValidGrade(exam.grade));

/**
 * Registra (o modifica) l'esito di un esame. Senza `exam`: se la materia ha già un esame sostenuto
 * senza voto o non chiuso lo aggiorna (niente doppioni), altrimenti lo crea; si può creare al volo
 * la materia (esami degli anni precedenti) o partire da una materia data (`subjectId`). Con un
 * `exam` ancora senza voto: «Com'è andata?» con voto, idoneità o non superato (l'esame resta
 * aperto). Con un `exam` già nel libretto: modifica voto, lode, idoneità e data.
 */
export function GradeDrawer({
  open,
  exam,
  subjectId: fixedSubjectId,
  subjects,
  exams,
  onClose,
  onSaved
}: {
  open: boolean;
  exam?: Exam | null;
  /** Materia già scelta (es. «Segna come superata» in Materie): niente scelta della materia. */
  subjectId?: string | null;
  subjects: Subject[];
  exams: Exam[];
  onClose: () => void;
  onSaved: (message: string, outcome: ExamOutcome | "partial") => void;
}) {
  const { addExam, updateExam, deleteExam, addSubject } = useStudyStore(
    useShallow((state) => ({
      addExam: state.addExam,
      updateExam: state.updateExam,
      deleteExam: state.deleteExam,
      addSubject: state.addSubject
    }))
  );
  const passedSubjects = new Set(
    exams.filter((item) => item.status === "done" && (item.passFail || isValidGrade(item.grade)) && item.id !== exam?.id).map((item) => item.subjectId)
  );
  const available = subjects.filter((subject) => !subject.archived && subject.status !== "archived" && !passedSubjects.has(subject.id));
  // Giorno proposto per la materia scelta: quello dell'esame che verrà riusato, se è già passato.
  const suggestedDate = (subjectId: string) => recordDateFor(subjectId && subjectId !== "__new" ? examToRecord(exams, subjectId) : undefined);
  // Senza materie selezionabili si parte direttamente dal nuovo insegnamento.
  const partialDraft = (id: string) => {
    const target = exam ?? examToRecord(exams, id);
    const parts = target && subjects.find(s => s.id === id)?.partialGrades?.[target.id];
    return {
      split: Boolean(parts && !parts.inactive && !target?.passFail && (target?.status !== "done" || parts.second)),
      first: String(parts?.first ?? target?.grade ?? ""),
      second: String(parts?.second ?? ""),
      weight: String(parts?.firstWeight ?? 50),
      firstDate: parts?.firstDate ?? (target && isGraded(target) ? toDateInput(target.date) : recordDateFor(target)),
      override: parts?.second && target?.grade ? String(target.grade) : ""
    };
  };
  const initial = () => ({
    subjectId: exam?.subjectId ?? fixedSubjectId ?? (available.length ? "" : "__new"),
    newName: "",
    newCfu: "6",
    // Voto già registrato: la sua data. Esame da registrare: la sua, se è passata. Materia: quella dell'esame che si riusa.
    date: exam && isGraded(exam) ? toDateInput(exam.date) : exam ? recordDateFor(exam) : suggestedDate(fixedSubjectId ?? ""),
    grade: exam?.grade ? String(exam.grade) : "",
    honors: Boolean(exam?.honors),
    outcome: outcomeOf(exam),
    ...partialDraft(exam?.subjectId ?? fixedSubjectId ?? ""),
    newDate: ""
  });
  const [draft, setDraft] = useState(initial);
  // Il modulo com'era all'apertura: il confronto dice se chiudere perderebbe qualcosa.
  const [pristine, setPristine] = useState(() => draft);
  // ✕, Esc, tocco fuori o Indietro con dati cambiati: «Scartare le modifiche?» al posto dei pulsanti.
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  const [openedFor, setOpenedFor] = useState<string | null>(null);
  // Un solo Registra / Elimina per volta: un doppio tocco creerebbe due esami (e due materie).
  const once = useOnce();
  // Ripristina il modulo a ogni apertura (anche passando da un esame all'altro).
  const key = open ? exam?.id ?? `new:${fixedSubjectId ?? ""}` : null;
  if (key !== openedFor) {
    setOpenedFor(key);
    if (key) {
      const next = initial();
      setDraft(next);
      setPristine(next);
      setAsking(false);
      setError("");
      once.release();
    }
  }
  const requestClose = () => {
    if (examDraftChanged(draft, pristine)) setAsking(true);
    else onClose();
  };

  const editing = Boolean(exam && isGraded(exam));
  // Esame ancora senza voto (data passata, o «Sostenuto» senza voto): si può anche non averlo superato.
  const recording = Boolean(exam && !editing);
  const subjectFixed = Boolean(exam || fixedSubjectId);
  const creating = draft.subjectId === "__new";
  const subjectName = subjects.find((subject) => subject.id === draft.subjectId)?.name ?? "";
  const outcomes: { id: ExamOutcome; label: string }[] = [
    { id: "grade", label: GRADE_TEXT.outcomeGrade },
    { id: "passFail", label: GRADE_TEXT.outcomePassFail },
    ...(recording ? [{ id: "failed" as const, label: GRADE_TEXT.outcomeFailed }] : [])
  ];
  const split = draft.split && draft.outcome === "grade";
  const parts = { first: Number(draft.first), second: draft.second ? Number(draft.second) : undefined,
    firstWeight: Number(draft.weight), firstDate: draft.firstDate };
  const validWeight = Number.isInteger(parts.firstWeight) && parts.firstWeight > 0 && parts.firstWeight < 100;
  const average = split && validWeight && isValidGrade(parts.first) && isValidGrade(parts.second) ? partialAverage(parts) : undefined;
  const finalGrade = split ? draft.override || (average === undefined ? "" : String(Math.round(average))) : draft.grade;
  const incomplete = split && !draft.second;
  const todayStart = `${format(new Date(), "yyyy-MM-dd")}T00:00`;

  // Stessa regola del modulo dell'esame («Sostenuto» con voto): vedi markSubjectPassed.
  const markPassed = (subjectId: string) => markSubjectPassed(useStudyStore, subjectId);

  const save = async () => {
    if (!once.take()) return;
    setError("");
    // Errore del modulo: Registra torna usabile.
    const fail = (message: string) => {
      setError(message);
      once.release();
    };

    if (draft.outcome === "failed") {
      if (!exam) return fail(GRADE_TEXT.outcomeAsk);
      let newDate: Date | null = null;
      if (draft.newDate) {
        newDate = parseLocalDateTime(draft.newDate);
        if (!newDate) return fail(GRADE_TEXT.newDateInvalid);
        if (newDate.getTime() < startOfDay(new Date()).getTime()) return fail(GRADE_TEXT.newDatePast);
      }
      await updateExam(exam.id, failedExamPatch(exam, newDate?.toISOString()));
      onSaved(GRADE_TEXT.failedSaved(subjectName || "Esame", newDate ? format(newDate, "d MMMM", { locale: it }) : null), "failed");
      return;
    }

    const passFail = draft.outcome === "passFail";
    if (split) {
      if (!isValidGrade(parts.first)) return fail("Scegli il voto del primo parziale.");
      if (!validWeight) return fail("Inserisci un peso intero tra 1 e 99%.");
      if (!recordInstantFor(parts.firstDate)) return fail("Controlla la data del primo parziale.");
      if (!incomplete && parts.firstDate > draft.date) return fail("Il secondo parziale deve essere successivo o nello stesso giorno del primo.");
    }
    const grade = Number(finalGrade);
    if (!passFail && !incomplete && !isValidGrade(grade)) return fail(`Scegli un voto da ${MIN_GRADE} a ${MAX_GRADE}.`);
    const noon = recordInstantFor(incomplete ? parts.firstDate : draft.date);
    if (!noon) return fail("Data non valida: scegli il giorno dell'esame.");
    const honors = !passFail && grade === MAX_GRADE && draft.honors;
    // Lo stesso giorno dell'esame che si registra (o si riusa) tiene la sua ora; un altro giorno va alle 12.
    const resultFor = (reused?: Exam) => ({
      status: "done" as const,
      date: recordInstantFor(draft.date, reused) ?? noon,
      preparation: 100,
      grade: passFail ? undefined : grade,
      honors,
      passFail
    });
    const outcome = passFail ? "idoneità" : honors ? "30 e lode" : String(grade);

    let subjectId = draft.subjectId;
    let name = subjectName;
    if (creating) {
      const cfu = Number(draft.newCfu.replace(",", "."));
      if (!draft.newName.trim()) return fail("Scrivi il nome della materia.");
      if (!Number.isFinite(cfu) || cfu < 0 || cfu > 60) return fail("CFU non validi: scrivi un numero da 0 a 60.");
      name = draft.newName.trim();
      // Materia che c'è già (stesso nome): si usa quella, così il voto non finisce su una copia.
      const twin = exactDuplicate({ name }, subjects);
      if (twin) {
        if (available.some((subject) => subject.id === twin.subject.id)) {
          setDraft((current) => ({ ...current, subjectId: twin.subject.id, ...partialDraft(twin.subject.id), date: suggestedDate(twin.subject.id), newName: "" }));
          return fail(GRADE_TEXT.existingPicked(twin.subject.name));
        }
        return fail(GRADE_TEXT.existingUnavailable(twin.subject.name));
      }
      try {
        subjectId = await addSubject({ name, cfu, status: incomplete ? "active" : "completed", semester: "" });
      } catch (problem) {
        if (problem instanceof SubjectDuplicateError) return fail(problem.message);
        throw problem;
      }
    }
    if (!subjectId) return fail("Scegli la materia dell'esame.");
    // Riusa l'esame «Sostenuto» senza voto (o il primo da dare): la materia resta una riga del libretto.
    const pendingExam = exam ?? examToRecord(exams, subjectId);
    if (split) {
      const date = recordInstantFor(incomplete ? parts.firstDate : draft.date, pendingExam)!;
      const result = partialResult(parts, date, pendingExam, grade, honors);
      if (pendingExam) await updateExam(pendingExam.id, result, parts);
      else await addExam({ subjectId, ...result, date }, parts);
      if (incomplete) onSaved(`${name} · Primo parziale salvato (${parts.first}/30). L’esame resta aperto.`, "partial");
      else onSaved(GRADE_TEXT.saved(name, outcome, false, editing), "grade");
      return;
    }
    if (pendingExam) {
      const previous = subjects.find(s => s.id === subjectId)?.partialGrades?.[pendingExam.id];
      const retained = previous && !previous.inactive ? { ...previous, inactive: true } : undefined;
      await updateExam(pendingExam.id, { ...resultFor(pendingExam), tags: withoutDateToDecide(pendingExam.tags) }, retained);
    }
    else await addExam({ subjectId, targetGrade: Math.min(MAX_GRADE, grade || 28), ...resultFor() });
    if (!editing) await markPassed(subjectId);
    onSaved(GRADE_TEXT.saved(name, outcome, passFail, editing), draft.outcome);
  };

  const remove = async () => {
    if (!exam || !once.take()) return;
    const ok = await confirmDialog({
      title: "Eliminare il voto?",
      message: `Eliminare il voto di "${subjectName}"? L'esame viene tolto dal libretto e le medie si aggiornano. Non si può annullare.`,
      confirmLabel: "Elimina voto",
      tone: "danger",
      icon: "Trash2"
    });
    if (!ok) {
      once.release();
      return;
    }
    await deleteExam(exam.id);
    onSaved(`${subjectName}: voto eliminato dal libretto.`, outcomeOf(exam));
  };

  return (
    <Drawer
      open={open}
      onClose={requestClose}
      eyebrow={recording ? GRADE_TEXT.outcomeAsk : "Libretto"}
      title={editing || recording ? subjectName || "Modifica voto" : fixedSubjectId ? subjectName || GRADE_TEXT.recordTitle : "Registra un voto"}
      width="max-w-[480px]"
      footer={
        asking ? (
          // Stesso schema di Attività, Materie, Obiettivi e sessioni: chiudere con dati cambiati chiede prima, sul posto.
          <div role="group" aria-label={GRADE_TEXT.unsavedTitle} className="rounded-[18px] bg-[var(--surface-soft)] p-3">
            <p className="text-sm font-black">{GRADE_TEXT.unsavedTitle}</p>
            <p className="text-sm font-bold text-[var(--muted)]">{GRADE_TEXT.unsavedText}</p>
            <div className="mt-2 flex flex-wrap justify-end gap-2">
              <Button variant="soft" onClick={() => setAsking(false)} autoFocus>
                {GRADE_TEXT.unsavedKeep}
              </Button>
              <Button
                variant="danger"
                icon="X"
                onClick={() => {
                  setAsking(false);
                  onClose();
                }}
              >
                {GRADE_TEXT.unsavedDiscard}
              </Button>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-2">
            {editing && !split ? (
              <Button variant="danger" icon="Trash2" onClick={() => void remove()} disabled={once.busy}>
                Elimina voto
              </Button>
            ) : null}
            <span className="flex-1" />
            {/* «Annulla» chiude senza chiedere: è già una scelta esplicita. */}
            <Button variant="ghost" onClick={onClose}>
              Annulla
            </Button>
            <Button variant="primary" icon="Check" onClick={() => void save()} disabled={once.busy}>
              {incomplete ? "Salva parziale" : split ? "Salva voto finale" : editing ? "Salva voto" : recording ? GRADE_TEXT.saveOutcome : GRADE_TEXT.recordButton(draft.outcome)}
            </Button>
          </div>
        )
      }
    >
      <div className="grid grid-cols-1 gap-3">
        {subjectFixed ? null : (
          <Field label="Materia">
            <IconSelect
              value={draft.subjectId}
              onChange={(subjectId) => setDraft((value) => ({ ...value, subjectId, ...partialDraft(subjectId), grade: "", honors: false, date: suggestedDate(subjectId) }))}
              placeholder="Scegli la materia"
              options={[
                ...available.map((subject) => ({ value: subject.id, label: `${subject.name} · ${subject.cfu} CFU`, mark: <SubjectOptionMark subject={subject} /> })),
                { value: "__new", label: "Materia non in elenco (Es. di un anno precedente)", mark: <IconMark name="Plus" /> }
              ]}
            />
          </Field>
        )}
        {creating ? (
          <div className="grid grid-cols-[minmax(0,1fr)_96px] gap-2">
            <Field label="Nome della materia">
              <input className={inputClass} value={draft.newName} onChange={(event) => setDraft((value) => ({ ...value, newName: event.target.value }))} placeholder="Es. Chimica generale" autoFocus />
            </Field>
            <Field label="CFU">
              <input className={inputClass} inputMode="numeric" value={draft.newCfu} onChange={(event) => setDraft((value) => ({ ...value, newCfu: event.target.value }))} />
            </Field>
          </div>
        ) : null}

        {/* Il "?" sta accanto all'etichetta, non dentro: un tocco sul "?" non sceglie l'esito. */}
        <fieldset className="min-w-0">
          <legend className="mb-1 block text-xs font-black uppercase text-[var(--faint)]">{GRADE_TEXT.outcome}</legend>
          <div className="grid grid-cols-1">
            {outcomes.map((option) => (
              <span key={option.id} className="flex min-w-0 items-center gap-1.5">
                <label className="flex min-h-11 min-w-0 cursor-pointer items-center gap-2 text-sm font-bold">
                  <input
                    type="radio"
                    name="grade-outcome"
                    className="h-4 w-4 shrink-0 accent-[var(--accent)]"
                    checked={draft.outcome === option.id}
                    onChange={() => setDraft((value) => ({ ...value, outcome: option.id, honors: option.id === "grade" && value.honors }))}
                  />
                  <span className="safe-text min-w-0">{option.label}</span>
                </label>
                {option.id === "passFail" ? <HelpTip title={CAREER_HELP.passFail.title} text={CAREER_HELP.passFail.text} example={CAREER_HELP.passFail.example} /> : null}
              </span>
            ))}
          </div>
        </fieldset>

        {draft.outcome === "failed" ? (
          <div className="grid grid-cols-1 gap-2 rounded-[18px] bg-[var(--surface-soft)] p-3">
            <p className="text-sm font-bold">{GRADE_TEXT.failedHint}</p>
            <DateTimeField label={GRADE_TEXT.newDate} value={draft.newDate} min={todayStart} optional onChange={(newDate) => setDraft((value) => ({ ...value, newDate }))} />
            <p className="text-xs font-bold text-[var(--muted)]">{GRADE_TEXT.newDateHint}</p>
          </div>
        ) : (
          <>
            {draft.outcome === "grade" && (
              <label className="flex min-h-11 items-center gap-2 text-sm font-bold">
                <input type="checkbox" className="h-4 w-4 accent-[var(--accent)]" checked={split}
                  onChange={event => setDraft({ ...draft, split: event.target.checked, honors: false })} />
                Esame in due parziali
              </label>
            )}
            {split && (
              <>
                {(["first", "second"] as const).map((key, index) => (
                  <div key={key} className="grid grid-cols-[minmax(0,1fr)_6rem] gap-2">
                    <Field label={index ? "Secondo parziale" : "Primo parziale"}>
                      <select className={inputClass} value={draft[key]}
                        onChange={e => setDraft({ ...draft, [key]: e.target.value, override: "", honors: false })}>
                        <option value="">{index ? "Da sostenere" : "Scegli il voto"}</option>
                        {GRADES.map(g => <option key={g}>{g}</option>)}
                      </select>
                    </Field>
                    <Field label="Peso %">
                      <input className={inputClass} type="number" min={1} max={99} inputMode="numeric"
                        aria-label={index ? "Peso secondo parziale" : "Peso primo parziale"}
                        value={index && draft.weight ? 100 - parts.firstWeight : draft.weight}
                        onChange={e => setDraft({ ...draft, weight: index && e.target.value ? String(100 - Number(e.target.value)) : e.target.value, override: "", honors: false })} />
                    </Field>
                  </div>
                ))}
                <DateField label="Data primo parziale" value={draft.firstDate} onChange={firstDate => setDraft({ ...draft, firstDate })} />
                <p aria-live="polite" className="text-sm font-bold text-[var(--muted)]">
                  {incomplete ? "Con il solo primo parziale l’esame resta aperto e non conta per media e CFU." :
                    average !== undefined ? `Media ${average.toLocaleString("it-IT")}/30. Voto proposto ${Math.round(average)}. Puoi modificarlo qui sotto.` : "Controlla i voti e i pesi."}
                </p>
              </>
            )}
            {!incomplete && (
              <div className={`grid gap-2 ${draft.outcome === "grade" ? "grid-cols-2" : "grid-cols-1"}`}>
                {draft.outcome === "grade" && (
                  <Field label={split ? "Voto finale" : "Voto"}>
                    <select className={inputClass} value={finalGrade}
                      onChange={e => setDraft({ ...draft, [split ? "override" : "grade"]: e.target.value, honors: e.target.value === String(MAX_GRADE) && draft.honors })}>
                      <option value="">{split ? "Usa la media" : "Scegli il voto"}</option>
                      {GRADES.map(g => <option key={g}>{g}</option>)}
                    </select>
                  </Field>
                )}
                <DateField label={split ? "Data secondo parziale" : "Data dell'esame"} value={draft.date} onChange={date => setDraft({ ...draft, date })} />
              </div>
            )}
            {draft.outcome === "grade" && !incomplete ? (
              <span className="flex items-center gap-1.5">
                <label className="flex min-h-11 items-center gap-2 text-sm font-bold">
                  <input
                    type="checkbox"
                    className="h-4 w-4 accent-[var(--accent)]"
                    checked={draft.honors}
                    disabled={finalGrade !== String(MAX_GRADE)}
                    onChange={(event) => setDraft((value) => ({ ...value, honors: event.target.checked }))}
                  />
                  Lode (solo con 30)
                </label>
                <HelpTip title={CAREER_HELP.honors.title} text={CAREER_HELP.honors.text} />
              </span>
            ) : null}
          </>
        )}
        {(editing || recording || fixedSubjectId) && draft.outcome !== "failed" ? (
          <p className="text-xs font-bold text-[var(--muted)]">
            Vale {subjects.find((subject) => subject.id === draft.subjectId)?.cfu ?? 0} CFU. Per cambiarli apri la materia in Materie.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-sm font-bold text-[var(--danger-text)]">
            {error}
          </p>
        ) : null}
      </div>
    </Drawer>
  );
}
