/** Real Day view; fresh disposable context, synthetic IndexedDB, no remote account or writes. */
import assert from "node:assert/strict";
import { chromium, webkit, expect } from "@playwright/test";
const url = new URL(process.env.STUDYOS_LOCAL_URL || "http://127.0.0.1:5173");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
const engine = process.env.STUDYOS_ENGINE === "webkit" ? webkit : chromium;
const browser = await engine.launch({executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH || undefined});
const title = n => String(n).padStart(2, "0")+" · FISIOLOGIA · prova";
try {
  for (const mobile of [false,true]) {
    const context = await browser.newContext({viewport: mobile ? {width:390,height:844} : {width:1280,height:900},
      isMobile: mobile, hasTouch: mobile, locale:"it-IT", timezoneId:"Europe/Rome", serviceWorkers:"block"});
    await context.route("**/*",route => new URL(route.request().url()).origin === url.origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.clock.setFixedTime(new Date("2030-07-14T12:00:00Z"));
    await page.goto(url.href);
    const nav = page.locator("button:visible").filter({hasText:/^Calendario$/}).first();
    await expect(nav).toBeVisible();
    // Otherwise identical tasks arrive in 02,04,01,03 order; date and numeric representation match the report.
    await page.evaluate(async () => {
      const now = new Date().toISOString();
      const db = await new Promise((ok,bad) => {const r=indexedDB.open("studyos-local-db");r.onsuccess=()=>ok(r.result);r.onerror=()=>bad(r.error);});
      const tx = db.transaction("tasks","readwrite");
      [2,4,1,3].forEach((n,idx) => tx.objectStore("tasks").put({id:"test-order-"+idx,title:String(n).padStart(2,"0")+" · FISIOLOGIA · prova",dueDate:"2030-07-14",
        createdAt:now,updatedAt:now,archived:false,tags:[],description:"",notes:"",status:"todo",priority:"medium",estimatedMinutes:60,subtasks:[],attachmentIds:[],energy:"medium",difficulty:2,importance:3}));
      await new Promise((ok,bad) => {tx.oncomplete=ok;tx.onerror=()=>bad(tx.error);});db.close();
      sessionStorage.setItem("studyos-ui",JSON.stringify({...JSON.parse(sessionStorage.getItem("studyos-ui")||"{}"),"calendar.mode":"day","calendar.cursor":"2030-07-14T12:00:00Z"}));
    });
    const reopen = async () => {
      await page.waitForLoadState("networkidle");
      await page.reload(); await expect(nav).toBeVisible(); await nav.click();
      await page.getByText("Giorno", {exact:true}).filter({visible:true}).first().click();
      if(mobile) await page.getByRole("button",{name:/Mostra altri/}).first().click();
    };
    await reopen();
    const handles = page.locator("button[aria-label^='Riordina:']:visible");
    const names = async () => (await handles.evaluateAll(es=>es.map(e => Number(e.getAttribute("aria-label").match(/Riordina: (\d+)/)[1]))));
    const order = wanted => expect.poll(names).toEqual(wanted);
    const handle = n => page.getByRole("button",{name:"Riordina: "+title(n),exact:true});
    await order([1,2,3,4]);
    await handle(4).scrollIntoViewIfNeeded();
    const rect = async h => { const r = await h.boundingBox(); assert.ok(r);return {x:r.x+r.width/2,y:r.y+r.height/2}; };
    const from = await rect(handle(4)), to = await rect(handle(1));
    if(mobile && engine === chromium) {
      const cdp=await context.newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent",{type:"touchStart",touchPoints:[from]});
      await cdp.send("Input.dispatchTouchEvent",{type:"touchMove",touchPoints:[to]});
      await cdp.send("Input.dispatchTouchEvent",{type:"touchEnd",touchPoints:[]});
      await cdp.detach();
    } else {
      await page.mouse.move(from.x,from.y);await page.mouse.down();await page.mouse.move(to.x,to.y,{steps:10});await page.mouse.up();
    }
    await order([4,1,2,3]);
    // Wait for the on-disk write, not just the optimistic view. Old records must still exist.
    await expect.poll(() => page.evaluate(async () => {
      const db=await new Promise(ok=>{const r=indexedDB.open("studyos-local-db");r.onsuccess=()=>ok(r.result);});
      const r=db.transaction("tasks").objectStore("tasks").getAll();
      const all=await new Promise(ok=>{r.onsuccess=()=>ok(r.result);});db.close();
      const fixture=all.filter(t=>t.id.startsWith("test-order-"));
      return fixture.length === 4 && fixture.every(t=>t.dueDate==="2030-07-14"&&t.status==="todo"&&Number.isSafeInteger(t.calendarOrder?.position));
    })).toBe(true);
    await reopen();await order([4,1,2,3]);
    await handle(4).press("ArrowDown");await order([1,4,2,3]);
    if(mobile) await handle(4).tap(); else await handle(4).click();
    await page.getByRole("button",{name:"Sposta giù: "+title(4),exact:true}).click();await order([1,2,4,3]);
    await page.getByRole("button",{name:`Segna "${title(2)}" come fatta`,exact:true}).click();
    await expect(page.getByRole("button",{name:`Segna "${title(2)}" come da fare`,exact:true})).toBeVisible();
    await page.getByRole("button",{name:`Apri l'attività "${title(3)}"`,exact:true}).click();
    await expect(page.getByRole("dialog")).toBeVisible();
    assert.deepEqual(errors,[]);
    console.log("OK",engine.name(),mobile?"phone":"desktop","default, drag, persistence, keyboard, accessible controls, no errors");
    await context.close();
  }
} finally { await browser.close(); }
