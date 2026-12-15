import { validateDraft } from "../src/lib/eventEditor.ts";
import { readSessionDraft } from "../src/lib/studySessions.ts";
import test from "node:test";
import assert from "node:assert/strict";
import { fromDatetimeLocal, localDayKey } from "../src/lib/dates.ts";
import { nextDueDay } from "../src/lib/learnSession.ts";
import { parseSharedField } from "../src/lib/sharing.ts";

// Il runner Node isola ogni file in un processo. Qui il cambio d'ora è quello italiano anche in CI.
process.env.TZ = "Europe/Rome";

test("ripasso: la prossima giornata dura 23 o 25 ore quando cambia l'ora", () => {
  const count = (...dates) => {
    const states = new Map(dates.map((due, id) => [id, { due }]));
    return nextDueDay(states.keys(), states, new Date("2027-01-01T10:00")).count;
  };
  assert.equal(count("2027-03-28T12:00", "2027-03-29T00:30"), 1);
  assert.equal(count("2027-10-31T12:00", "2027-10-31T23:30", "2027-11-01T00:00"), 2);
});

test("date condivise: nessuna correzione silenziosa dei giorni e degli orari inesistenti", () => {
  for (const input of ["2027-02-29T10:00", "2027-03-28T02:30", "2027-03-28T24:00"]) {
    assert.equal(parseSharedField({ kind: "datetime" }, input), null);
  }
  assert.equal(parseSharedField({ kind: "date" }, "2027-03-28", "2027-03-27T01:30:00Z"), null);
  assert.equal(fromDatetimeLocal("2027-03-28T03:30"), "2027-03-28T01:30:00.000Z");
  assert.equal(fromDatetimeLocal("2028-02-29T08:30:45.123"), "2028-02-29T07:30:45.123Z");
});

test("il giorno locale dei backup cambia a mezzanotte anche prima di quella UTC", () => {
  assert.equal(localDayKey(new Date("2027-06-30T22:30:00Z")), "2027-07-01");
});

test("calendario e sessioni manuali: l'ora inesistente non si salva", () => {
  const event = { title: "Test", start: "2027-03-28T02:30", end: "2027-03-28T04:30", allDay: false };
  assert.ok(validateDraft(event));
  assert.ok(validateDraft({ ...event, start: "2027-03-28T01:30", end: "2027-03-28T02:30" }));
  assert.equal(validateDraft({ ...event, allDay: true }), "");
  const session = { date: "2027-03-28", time: "02:30", minutes: "45", title: "Test", notes: "" };
  const ctx = { subjects: [], topics: [], now: Date.parse("2027-04-01") };
  assert.deepEqual(readSessionDraft(session, ctx), { ok: false, error: "start" });
});
