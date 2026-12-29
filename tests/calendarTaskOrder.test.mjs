import test from "node:test";
import assert from "node:assert/strict";
import { compareDayTasks, compareNumberedTasks, applyDayTaskOrder } from "../src/lib/calendarTaskOrder.ts";
const day = "2026-12-30";
const row = (id, title, extra={}) => ({id, title, dueDate:day, createdAt:"2026-12-01", updatedAt:"2026-12-01", status:"todo", ...extra});
const rows = [row("b","02 · 14:00–16:00 · FISIOLOGIA"), row("d","04 · quiz"), row("a","01 · ripasso"), row("c","03 · pagine")];
const ids = (a) => a.map(t=>t.id).join("");
test("Imported sequence and 2 versus 10 sort numerically; nonnumber titles stay deterministic", () => {
  assert.equal(ids([...rows].sort(compareDayTasks)), "abcd");
  assert.equal(ids([row("x","09:00 Riunione"),row("t","10. Dieci"),row("b","2) Due")].sort(compareDayTasks)), "btx");
});
test("Explicit move wins on reload, preserves invisible slots, other days and original fields", () => {
  const hidden = row("z","00 · fuori giorno",{dueDate:"2026-12-31"});
  const result = applyDayTaskOrder([...rows,hidden], day, ["d","a"]);
  assert.equal(ids(result.filter(t=>t.dueDate===day).sort(compareDayTasks)), "dbca");
  assert.equal(result.at(-1),hidden);
  assert.deepEqual(result.map(t=>[t.title,t.dueDate]), [...rows,hidden].map(t=>[t.title,t.dueDate]));
  assert.equal(ids(JSON.parse(JSON.stringify(result)).filter(t=>t.dueDate===day).sort(compareDayTasks)), "dbca");
  assert.equal(ids(result.filter(t=>t.dueDate===day).sort(compareNumberedTasks)), "abcd");
  assert.equal(applyDayTaskOrder(result, day, ["d","b","c","a"]),result);
});
test("Reject foreign day, missing, duplicate and archived; do not mutate old rows", () => {
  for(const a of [["a","a"],["a","gone"],["a","x"]]) assert.throws(()=>applyDayTaskOrder([...rows,row("x","old",{archived:true})],day,a));
  assert.throws(()=>applyDayTaskOrder(rows,"2026-12-31",["a"]));
  assert.equal(rows[0].calendarOrder,undefined);
});
test("Rescheduling invalidates rank, missing or malformed ranks don't hide tasks", () => {
  const stale=row("a","01 · Primo",{calendarOrder:{dueDate:"2026-12-29",position:99}});
  const malformed=row("c","03 · Terzo",{calendarOrder:{dueDate:day,position:-5}});
  assert.equal(ids([malformed,stale,rows[0]].sort(compareDayTasks)),"abc");
});
