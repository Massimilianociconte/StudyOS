/** Run against npm run preview after npm run build, with a fresh browser profile. */
import assert from "node:assert/strict";
import { chromium, webkit, expect } from "@playwright/test";

const url = new URL(process.env.STUDYOS_LOCAL_URL || "http://127.0.0.1:4173");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
const engine = process.env.STUDYOS_ENGINE === "webkit" ? webkit : chromium;
const browser = await engine.launch();
try {
  const page = await browser.newPage({ locale: "it-IT", reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.goto(url.href);
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  await page.context().setOffline(true);
  await page.reload();
  const nav = page.getByRole("navigation", { name: "Sezioni principali" });
  await expect(nav).toBeVisible();
  for (const name of ["Home", "Calendario", "Attività", "Studio", "Ripasso", "Materie", "Esami",
    "Libretto e laurea", "Corso di laurea", "Materiali", "Obiettivi", "Statistiche", "Gruppi", "Condivisione", "Impostazioni"]) {
    const button = nav.getByRole("button", { name, exact: true });
    await button.click({ timeout: 5000 });
    await expect(button).toHaveAttribute("aria-current", "page");
    const view = page.locator('main section > div:has(+ footer)').first();
    await expect(view).toBeVisible();
    await expect(view).not.toContainText("Caricamento…");
    await expect(view).toContainText(/.{20}/);
    await expect(view.getByRole("alert")).toHaveCount(0);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0);
    assert.deepEqual(errors, []);
    console.log("OK offline", name);
  }
} finally {
  await browser.close();
}
