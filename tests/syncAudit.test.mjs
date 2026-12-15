import test from "node:test";
import assert from "node:assert/strict";
import { normalizeCollections } from "../src/lib/collections.ts";
import * as sync from "../src/lib/syncMerge.ts";

const old = "2026-12-15T10:00:00.000Z";
const mid = "2026-12-15T10:01:00.000Z";
const recent = "2026-12-15T10:02:00.000Z";
const task = (updatedAt) => ({ id: "a", updatedAt, title: updatedAt });
const remote = (updatedAt, deleted = false) => ({
  entity_type: "task", entity_id: "a", deleted, updated_at: updatedAt,
  payload: deleted ? { id: "a", deletedAt: updatedAt } : task(updatedAt)
});
const merge = (row, queued, tasks = [task(old)], options = {}) =>
  sync.planMerge([row], normalizeCollections({ tasks }), new Map([["task:a", queued]]), options);

test("pull: una modifica di un'altra scheda più recente su disco sopravvive al remoto intermedio", () => {
  const queued = { deleted: false, stored: task(recent) };
  for (const tasks of [[], [task(old)]]) {
    for (const deleted of [false, true]) {
      const plan = merge(remote(mid, deleted), queued, tasks);
      assert.deepEqual(plan.changes, []);
      assert.deepEqual(plan.dropOutbox, []);
    }
  }
  assert.deepEqual(merge(remote(recent), { deleted: false, stored: task(mid) }).dropOutbox, ["task:a"]);
  assert.deepEqual(merge(remote(mid), queued, [], { force: true }).dropOutbox, ["task:a"]);
});

test("pull: l'eliminazione accodata da un'altra scheda prevale sulla copia in memoria rimasta indietro", () => {
  const queued = { deleted: true, deletedAt: recent };
  for (const deleted of [false, true]) {
    const plan = merge(remote(mid, deleted), queued);
    assert.deepEqual(plan.dropOutbox, []);
    assert.ok(plan.changes.every((change) => !change.entity));
  }
  assert.deepEqual(merge(remote(recent), { deleted: true, deletedAt: mid }).dropOutbox, ["task:a"]);
});

test("conflitto in invio: anche il tombstone locale a pari timbro può ripartire", () => {
  const queued = { deleted: true, deletedAt: mid, queuedAt: 123 };
  assert.deepEqual(merge(remote(mid), queued, []).dropOutbox, []);
  assert.equal(sync.deletionTieStamp(queued, remote(mid)), "2026-12-15T10:01:00.001Z");
  assert.equal(sync.deletionTieStamp(queued, remote(mid, true)), null);
  assert.equal(sync.deletionTieStamp(queued, remote(recent)), null);
  assert.equal(sync.deletionTieStamp(queued, remote(old)), null);
});

test("prima sync senza Web Locks: la riscrittura non sovrascrive le voci accodate da altre schede", async () => {
  const { db } = await import("../src/lib/db.ts");
  const { configurePersistence, resetBaseline, rewriteLocalCopy } = await import("../src/lib/persistence.ts");
  const settings = { id: "settings", security: { mode: "none" } };
  const collections = normalizeCollections({ tasks: [task(old), { ...task(old), id: "b" }] });
  configurePersistence({ getState: () => ({ collections, settings, locked: false }), onError: () => {} });
  resetBaseline(collections, settings);
  const written = [];
  try {
    db.transaction = async (_mode, _tables, scope) => scope();
    db.settings.put = async () => {};
    db.syncOutbox.toArray = async () => [{ key: "task:a", writer: "altra-scheda" }];
    db.tasks.bulkPut = async (rows) => written.push(...rows.map((row) => row.id));
    await rewriteLocalCopy({ preserveForeignWrites: true });
    assert.deepEqual(written, ["b"]);
  } finally {
    delete db.transaction;
    delete db.settings.put;
    delete db.syncOutbox.toArray;
    delete db.tasks.bulkPut;
  }
});

test("pareggio dalla copia su disco: riparte la modifica dell'altra scheda solo se ancora accodata", async () => {
  const { db } = await import("../src/lib/db.ts");
  const { retryStoredTie } = await import("../src/lib/persistence.ts");
  const queued = { key: "task:a", collection: "tasks", entityId: "a", writer: "altra", queuedAt: 123, deleted: false };
  const stored = { ...task(mid), title: "modifica offline" };
  let current = queued;
  const written = [];
  try {
    db.transaction = async (_mode, _tables, scope) => scope();
    db.syncOutbox.get = async () => current;
    db.tasks.get = async () => stored;
    db.tasks.put = async (item) => written.push(item);
    for (const tasks of [[], [task(old)]]) {
      const plan = merge(remote(mid), { ...queued, stored }, tasks);
      assert.deepEqual(plan.dropOutbox, []);
      assert.deepEqual(plan.changes, []);
    }
    assert.equal(await retryStoredTie(queued, remote(mid), () => {}), true);
    assert.deepEqual(written, [{ ...stored, updatedAt: "2026-12-15T10:01:00.001Z" }]);
    current = { ...queued, queuedAt: 124 };
    assert.equal(await retryStoredTie(queued, remote(mid), () => {}), false);
    assert.equal(written.length, 1);
  } finally {
    delete db.transaction;
    delete db.syncOutbox.get;
    delete db.tasks.get;
    delete db.tasks.put;
  }
});
