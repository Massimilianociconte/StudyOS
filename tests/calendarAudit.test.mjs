import test from "node:test";
import assert from "node:assert/strict";
import { parseIcs } from "../src/lib/ics.ts";
import { reminderInstants } from "../src/lib/repeat.ts";

const timeZone = "Europe/Rome";
const calendar = (...events) => parseIcs(
  ["BEGIN:VCALENDAR", ...events.flatMap(lines => ["BEGIN:VEVENT", ...lines, "END:VEVENT"]), "END:VCALENDAR"].join("\r\n"),
  { timeZone }
);

test("ICS: un orario impossibile non sposta l'evento su un altro giorno o un'altra ora", () => {
  const { events, warnings } = calendar(
    ["DTSTART:20270328T240000Z"],
    ["DTSTART;TZID=Europe/Rome:20270328T106000"],
    ["DTSTART:20270328T090000", "DTEND:20270328T109900"],
    ["DTSTART:20270328T0930Z", "SUMMARY:Valido"]
  );
  assert.deepEqual(events.map(event => event.title), ["Valido"]);
  assert.ok(warnings.length);
});

const alarmTime = (event, trigger) => {
  const { events } = calendar([...event, "BEGIN:VALARM", trigger, "END:VALARM"]);
  assert.equal(events.length, 1);
  return reminderInstants({ ...events[0], timeZone }).map(date => date.toISOString());
};

test("ICS: promemoria assoluto alle 9 locali nei giorni di 23 e 25 ore", () => {
  for (const [day, utc] of [["20270328", "07"], ["20271031", "08"]]) {
    const expected = day === "20270328" ? "2027-03-28" : "2027-10-31";
    assert.deepEqual(alarmTime([`DTSTART;VALUE=DATE:${day}`], `TRIGGER;VALUE=DATE-TIME:${day}T${utc}0000Z`), [`${expected}T${utc}:00:00.000Z`]);
  }
});

test("ICS: un giorno prima della fine è lo stesso orario civile anche al cambio d'ora", () => {
  const trigger = "TRIGGER;RELATED=END:-P1D";
  assert.deepEqual(alarmTime(["DTSTART;VALUE=DATE:20271031"], trigger), ["2027-10-30T22:00:00.000Z"]);
  assert.deepEqual(alarmTime(["DTSTART;TZID=Europe/Rome:20270327T120000", "DTEND;TZID=Europe/Rome:20270328T090000"], trigger), ["2027-03-27T08:00:00.000Z"]);
});
