import { test } from "node:test";
import assert from "node:assert/strict";
import { watchFocusClockIdle } from "../src/lib/focusClockIdle.ts";

// Il tempo della pagina è monotono e indipendente dall'ora e dal cronometro di studio.
function setup() {
  let now = 0, calls = 0, scheduled = 0;
  const timers = new Map();
  const doc = Object.assign(new EventTarget(), {
    visibilityState: "visible", focused: true, blocked: false, activeElement: null,
    hasFocus: () => doc.focused,
    querySelector: () => doc.blocked ? {} : null
  });
  const win = Object.assign(new EventTarget(), {
    document: doc, performance: { now: () => now },
    setTimeout(fn, delay) {
      timers.set(++scheduled, { at: now + delay, fn });
      return scheduled;
    },
    clearTimeout(id) { timers.delete(id); }
  });
  const advance = (ms) => {
    now += ms;
    for (const [id, timer] of timers) {
      if (timer.at > now) continue;
      timers.delete(id);
      timer.fn();
    }
  };
  return {
    doc, win, advance, timers,
    start: (delay) => watchFocusClockIdle(() => { calls++; }, delay, win),
    get calls() { return calls; },
    get scheduled() { return scheduled; }
  };
}

test("apre dopo cinque minuti, una volta; nuovo periodo completo dopo chiusura", () => {
  const page = setup();
  const stop = page.start();
  page.advance(299_999);
  assert.equal(page.calls, 0);
  page.advance(1);
  assert.equal(page.calls, 1);
  page.advance(300_000);
  assert.equal(page.calls, 1);
  stop();
  const close = page.start();
  page.advance(299_999);
  assert.equal(page.calls, 1);
  page.advance(1);
  assert.equal(page.calls, 2);
  close();
});

test("tocco, mouse, tastiera e scorrimento rimandano la scadenza senza creare timer per ogni gesto", () => {
  for (const type of ["pointermove", "pointerdown", "touchstart", "keydown", "input", "wheel", "scroll"]) {
    const page = setup();
    const stop = page.start(100);
    page.advance(90);
    for (let i = 0; i < 250; i++) page.doc.dispatchEvent(new Event(type));
    assert.equal(page.scheduled, 1, type);
    page.advance(10);
    assert.equal(page.calls, 0, type);
    page.advance(89);
    assert.equal(page.calls, 0, type);
    page.advance(1);
    assert.equal(page.calls, 1, type);
    stop();
  }
});

test("scheda nascosta, altra finestra e ripristino della pagina: nessun recupero dell'inattività", () => {
  const page = setup();
  const stop = page.start(100);
  for (const [target, hide, show] of [
    [page.doc, "visibilitychange", "visibilitychange"], [page.win, "blur", "focus"], [page.win, "pagehide", "pageshow"]
  ]) {
    page.doc.dispatchEvent(new Event("pointerdown"));
    page.advance(95);
    page.doc.focused = false;
    page.doc.visibilityState = "hidden";
    target.dispatchEvent(new Event(hide));
    assert.equal(page.timers.size, 0, hide);
    page.advance(500);
    page.doc.focused = true;
    page.doc.visibilityState = "visible";
    target.dispatchEvent(new Event(show));
    page.advance(99);
    assert.equal(page.calls, 0, show);
  }
  page.advance(1);
  assert.equal(page.calls, 1);
  stop();
});

test("editor e finestre aperte non vengono coperti; il cambio di focus riattiva l'attesa", () => {
  const page = setup();
  const stop = page.start(10);
  page.doc.activeElement = { closest: () => ({}) };
  page.advance(10);
  assert.equal(page.calls, 0);
  page.doc.activeElement = null;
  page.doc.dispatchEvent(new Event("focusout"));
  page.doc.blocked = true;
  page.advance(10);
  assert.equal(page.calls, 0);
  page.doc.blocked = false;
  page.doc.dispatchEvent(new Event("focusin"));
  page.advance(10);
  assert.equal(page.calls, 1);
  stop();
});

test("niente risvegli in background o dopo lo smontaggio", () => {
  const page = setup();
  page.doc.focused = false;
  const stop = page.start(100);
  assert.equal(page.timers.size, 0);
  page.doc.focused = true;
  page.win.dispatchEvent(new Event("focus"));
  assert.equal(page.timers.size, 1);
  stop();
  page.win.dispatchEvent(new Event("focus"));
  page.doc.dispatchEvent(new Event("pointerdown"));
  assert.equal(page.timers.size, 0);
  page.advance(1000);
  assert.equal(page.calls, 0);
});
