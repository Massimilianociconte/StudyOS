import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  GCAL_TAG,
  GTASK_TAG,
  gcalSourceUid,
  gtaskSourceUid,
  isGcalEvent,
  isGoogleImportedEvent,
  isGtaskEvent,
  parseGoogleRRule,
  planGoogleSync,
  planGoogleTasksSync
} from "../src/lib/googleCalendar.ts";
import { handleGcal } from "../worker/gcal.ts";

const NOW = "2026-12-15T10:00:00.000Z";
const seqId = () => {
  let n = 0;
  return () => `ev-${++n}`;
};

describe("googleCalendar mapping and incremental sync", () => {
  it("imports timed events with links, location, reminders and safe URL filtering", () => {
    const plan = planGoogleSync({
      existingEvents: [],
      calendarId: "primary",
      calendarColor: "#039BE5",
      calendarTimeZone: "Europe/Rome",
      defaultCategory: "personal",
      fullSync: true,
      now: NOW,
      newId: seqId(),
      items: [
        {
          id: "g1",
          status: "confirmed",
          summary: "Visita dentista",
          description: "Portare tessera",
          location: "Via Roma 12",
          htmlLink: "https://calendar.google.com/event?eid=abc",
          hangoutLink: "javascript:alert(1)",
          start: { dateTime: "2026-12-16T14:00:00+01:00", timeZone: "Europe/Rome" },
          end: { dateTime: "2026-12-16T15:00:00+01:00", timeZone: "Europe/Rome" },
          reminders: { useDefault: false, overrides: [{ method: "popup", minutes: 30 }] }
        }
      ]
    });

    assert.equal(plan.added, 1);
    assert.equal(plan.updated, 0);
    assert.equal(plan.deleted, 0);
    assert.equal(plan.puts.length, 1);
    const ev = plan.puts[0];
    assert.equal(ev.title, "Visita dentista");
    assert.equal(ev.location, "Via Roma 12");
    assert.equal(ev.category, "personal");
    assert.equal(ev.allDay, false);
    assert.equal(ev.sourceUid, gcalSourceUid("primary", "g1"));
    assert.equal(isGcalEvent(ev), true);
    assert.deepEqual(ev.links, ["https://calendar.google.com/event?eid=abc"]);
    assert.equal(ev.reminders?.length, 1);
    assert.equal(ev.reminders?.[0].minutesBefore, 30);
    assert.ok(ev.tags.includes(GCAL_TAG));
  });

  it("maps Google all-day exclusive end date to inclusive StudyOS civil dates", () => {
    const plan = planGoogleSync({
      existingEvents: [],
      calendarId: "primary",
      calendarTimeZone: "Europe/Rome",
      fullSync: true,
      now: NOW,
      newId: seqId(),
      items: [
        {
          id: "allday1",
          status: "confirmed",
          summary: "Conferenza",
          start: { date: "2026-12-20" },
          end: { date: "2026-12-22" }
        }
      ]
    });

    assert.equal(plan.puts.length, 1);
    const ev = plan.puts[0];
    assert.equal(ev.allDay, true);
    assert.equal(ev.timeZone, "Europe/Rome");
    // 2026-12-20 .. 2026-12-21 inclusi (end = mezzanotte del 22)
    assert.ok(Date.parse(ev.end) - Date.parse(ev.start) >= 47 * 3600_000);
  });

  it("parses RRULEs and links modified & cancelled recurring instances", () => {
    const rule = parseGoogleRRule(["RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6"], "Europe/Rome");
    assert.equal(rule?.freq, "weekly");
    assert.deepEqual(rule?.byWeekday, ["MO", "WE"]);
    assert.deepEqual(rule?.end, { type: "count", count: 6 });

    const plan = planGoogleSync({
      existingEvents: [],
      calendarId: "primary",
      calendarTimeZone: "Europe/Rome",
      fullSync: true,
      now: NOW,
      newId: seqId(),
      items: [
        {
          id: "rec1_20261221",
          status: "cancelled",
          recurringEventId: "rec1",
          originalStartTime: { dateTime: "2026-12-21T09:00:00+01:00" }
        },
        {
          id: "rec1",
          status: "confirmed",
          summary: "Palestra",
          start: { dateTime: "2026-12-16T09:00:00+01:00", timeZone: "Europe/Rome" },
          end: { dateTime: "2026-12-16T10:00:00+01:00", timeZone: "Europe/Rome" },
          recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=MO,WE"]
        }
      ]
    });

    assert.equal(plan.puts.length, 2);
    const series = plan.puts.find((e) => !e.seriesId);
    const cancelledRow = plan.puts.find((e) => e.seriesId);
    assert.ok(series);
    assert.ok(cancelledRow);
    assert.equal(series.repeat?.freq, "weekly");
    assert.equal(cancelledRow.seriesId, series.id);
    assert.equal(cancelledRow.originalDate, "2026-12-21");
    assert.equal(cancelledRow.cancelled, true);
    assert.equal(cancelledRow.archived, true);
  });

  it("preserves StudyOS enrichments on update, is idempotent, and never touches manual events", () => {
    const first = planGoogleSync({
      existingEvents: [],
      calendarId: "primary",
      calendarTimeZone: "Europe/Rome",
      fullSync: true,
      now: NOW,
      newId: seqId(),
      items: [
        {
          id: "g2",
          status: "confirmed",
          summary: "Riunione",
          start: { dateTime: "2026-12-18T10:00:00+01:00" },
          end: { dateTime: "2026-12-18T11:00:00+01:00" }
        }
      ]
    });

    const manualEvent = {
      ...first.puts[0],
      id: "manual-1",
      title: "Studio anatomia",
      sourceUid: undefined,
      tags: []
    };
    const enrichedGoogle = {
      ...first.puts[0],
      subjectId: "subj-1",
      notes: "Appunti personali",
      status: "done"
    };

    // Re-sync identico: nessun put, nessun delete
    const noop = planGoogleSync({
      existingEvents: [manualEvent, enrichedGoogle],
      calendarId: "primary",
      calendarTimeZone: "Europe/Rome",
      fullSync: false,
      now: "2026-12-15T10:05:00.000Z",
      newId: seqId(),
      items: [
        {
          id: "g2",
          status: "confirmed",
          summary: "Riunione",
          start: { dateTime: "2026-12-18T10:00:00+01:00" },
          end: { dateTime: "2026-12-18T11:00:00+01:00" }
        }
      ]
    });
    assert.equal(noop.puts.length, 0);
    assert.equal(noop.deletes.length, 0);

    // Update da Google: aggiorna titolo ma preserva subjectId, notes e status
    const updated = planGoogleSync({
      existingEvents: [manualEvent, enrichedGoogle],
      calendarId: "primary",
      calendarTimeZone: "Europe/Rome",
      fullSync: false,
      now: "2026-12-15T10:10:00.000Z",
      newId: seqId(),
      items: [
        {
          id: "g2",
          status: "confirmed",
          summary: "Riunione spostata",
          start: { dateTime: "2026-12-18T11:00:00+01:00" },
          end: { dateTime: "2026-12-18T12:00:00+01:00" }
        }
      ]
    });
    assert.equal(updated.updated, 1);
    assert.equal(updated.puts[0].title, "Riunione spostata");
    assert.equal(updated.puts[0].subjectId, "subj-1");
    assert.equal(updated.puts[0].notes, "Appunti personali");
    assert.equal(updated.puts[0].status, "done");

    // Full sync vuoto: elimina l'evento Google scomparso ma mai l'evento manuale
    const deleted = planGoogleSync({
      existingEvents: [manualEvent, enrichedGoogle],
      calendarId: "primary",
      calendarTimeZone: "Europe/Rome",
      fullSync: true,
      now: "2026-12-15T10:15:00.000Z",
      newId: seqId(),
      items: []
    });
    assert.deepEqual(deleted.deletes, [enrichedGoogle.id]);
    assert.equal(deleted.deleted, 1);
  });

  it("imports Google Tasks with due date as all-day calendar events, syncs completion/deletions, skips undated tasks, and never touches calendar events", () => {
    const calendarEvent = {
      id: "cal-1",
      createdAt: NOW,
      updatedAt: NOW,
      archived: false,
      tags: [GCAL_TAG],
      title: "Lezione",
      description: "",
      category: "personal",
      color: "#4285F4",
      priority: "medium",
      start: "2026-12-16T09:00:00.000Z",
      end: "2026-12-16T10:00:00.000Z",
      status: "planned",
      checklist: [],
      attachmentIds: [],
      notes: "",
      links: [],
      sourceUid: gcalSourceUid("primary", "ev-1")
    };

    const plan = planGoogleTasksSync({
      existingEvents: [calendarEvent],
      listId: "@default",
      listTitle: "Le mie attività",
      defaultCategory: "personal",
      timeZone: "Europe/Rome",
      now: NOW,
      newId: seqId(),
      items: [
        {
          id: "t1",
          title: "Chiamare segreteria",
          notes: "Chiedere ricevuta",
          status: "needsAction",
          due: "2026-12-17T00:00:00.000Z",
          webViewLink: "https://tasks.google.com/task/t1"
        },
        {
          id: "t2",
          title: "Comprare quaderno",
          status: "completed",
          due: "2026-12-18T00:00:00.000Z"
        },
        {
          id: "t3",
          title: "Senza data",
          status: "needsAction"
        },
        {
          id: "t4",
          title: "Eliminato",
          status: "needsAction",
          due: "2026-12-19T00:00:00.000Z",
          deleted: true
        }
      ]
    });

    assert.equal(plan.added, 2);
    assert.equal(plan.deletes.length, 0);
    const t1 = plan.puts.find((e) => e.sourceUid === gtaskSourceUid("@default", "t1"));
    const t2 = plan.puts.find((e) => e.sourceUid === gtaskSourceUid("@default", "t2"));
    assert.ok(t1);
    assert.ok(t2);
    assert.equal(t1.allDay, true);
    assert.equal(t1.status, "planned");
    assert.equal(t1.description, "Chiedere ricevuta");
    assert.ok(t1.tags.includes(GTASK_TAG));
    assert.equal(isGtaskEvent(t1), true);
    assert.equal(isGoogleImportedEvent(t1), true);
    assert.equal(t2.status, "done");

    // Re-sync dove t2 è stato rimosso da Google Tasks: elimina t2 ma NON calendarEvent né t1
    const second = planGoogleTasksSync({
      existingEvents: [calendarEvent, t1, t2],
      listId: "@default",
      defaultCategory: "personal",
      timeZone: "Europe/Rome",
      now: "2026-12-15T11:00:00.000Z",
      newId: seqId(),
      items: [
        {
          id: "t1",
          title: "Chiamare segreteria",
          notes: "Chiedere ricevuta",
          status: "completed",
          due: "2026-12-17T00:00:00.000Z",
          webViewLink: "https://tasks.google.com/task/t1"
        }
      ]
    });
    assert.equal(second.updated, 1);
    assert.equal(second.puts[0].status, "done");
    assert.deepEqual(second.deletes, [t2.id]);
  });
});

describe("worker /gcal/* OAuth proxy", () => {
  const env = {
    GOOGLE_CLIENT_ID: "test-client-id.apps.googleusercontent.com",
    GOOGLE_CLIENT_SECRET: "super-secret"
  };

  it("rejects disallowed origins and allows GitHub Pages CORS preflight", async () => {
    const denied = await handleGcal(
      new Request("https://hub.workers.dev/gcal/exchange", {
        method: "POST",
        headers: { origin: "https://evil.example" }
      }),
      env
    );
    assert.equal(denied.status, 403);

    const preflight = await handleGcal(
      new Request("https://hub.workers.dev/gcal/exchange", {
        method: "OPTIONS",
        headers: { origin: "https://massimilianociconte.github.io" }
      }),
      env
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://massimilianociconte.github.io");
  });

  it("rejects disallowed redirect_uri and exchanges valid PKCE code without leaking secret", async () => {
    const badRedirect = await handleGcal(
      new Request("https://hub.workers.dev/gcal/exchange", {
        method: "POST",
        headers: {
          origin: "https://massimilianociconte.github.io",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          code: "abc",
          code_verifier: "verifier-123",
          redirect_uri: "https://evil.example/cb"
        })
      }),
      env
    );
    assert.equal(badRedirect.status, 400);

    let capturedBody = "";
    const fakeFetch = async (_url, init) => {
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({ access_token: "at-1", refresh_token: "rt-1", expires_in: 3600 }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    };

    const ok = await handleGcal(
      new Request("https://hub.workers.dev/gcal/exchange", {
        method: "POST",
        headers: {
          origin: "https://massimilianociconte.github.io",
          "content-type": "application/json"
        },
        body: JSON.stringify({
          code: "auth-code-1",
          code_verifier: "verifier-123",
          redirect_uri: "https://massimilianociconte.github.io/StudyOS/gcal-callback.html"
        })
      }),
      env,
      fakeFetch
    );
    assert.equal(ok.status, 200);
    const data = await ok.json();
    assert.equal(data.access_token, "at-1");
    assert.equal(data.refresh_token, "rt-1");
    assert.equal("client_secret" in data, false);
    assert.ok(capturedBody.includes("client_secret=super-secret"));
    assert.ok(capturedBody.includes("code_verifier=verifier-123"));
  });

  it("returns 401 on invalid_grant during refresh", async () => {
    const fakeFetch = async () =>
      new Response(JSON.stringify({ error: "invalid_grant" }), {
        status: 400,
        headers: { "content-type": "application/json" }
      });

    const res = await handleGcal(
      new Request("https://hub.workers.dev/gcal/refresh", {
        method: "POST",
        headers: {
          origin: "http://localhost:5173",
          "content-type": "application/json"
        },
        body: JSON.stringify({ refresh_token: "expired-rt" })
      }),
      env,
      fakeFetch
    );
    assert.equal(res.status, 401);
    const body = await res.json();
    assert.equal(body.error, "invalid_grant");
  });
});
