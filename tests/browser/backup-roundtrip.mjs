/** Two isolated local profiles. No account or existing data required. */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { chromium, webkit, expect } from "@playwright/test";

const url = new URL(process.env.STUDYOS_LOCAL_URL || "http://127.0.0.1:4173");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname));
const engine = process.env.STUDYOS_ENGINE === "webkit" ? webkit : chromium;
const browser = await engine.launch();
const title = "Attività di prova per il ripristino";
const password = "password di prova";
const go = (page, name) => page.getByRole("navigation", { name: "Sezioni principali" }).getByRole("button", { name, exact: true }).click();
const backups = async page => {
  await go(page, "Impostazioni");
  await page.getByRole("navigation", { name: "Categorie di impostazioni" }).getByRole("button", { name: /Copia di sicurezza/ }).click();
};
const device = async () => {
  const page = await browser.newPage({ reducedMotion: "reduce", serviceWorkers: "block" });
  page.setDefaultTimeout(7000);
  await page.goto(url.href);
  return page;
};
try {
  const source = await device();
  await go(source, "Attività");
  await source.getByRole("button", { name: "Nuova attività" }).first().click();
  const dialog = source.getByRole("dialog", { name: "Nuova attività" });
  await dialog.getByLabel("Titolo").fill(title);
  await dialog.getByRole("button", { name: "Crea attività" }).click();
  await expect(dialog).toBeHidden();
  await backups(source);
  await source.getByLabel("Proteggi la copia con una password").check();
  await source.locator('input[autocomplete="new-password"]').fill(password);
  const download = source.waitForEvent("download");
  await source.getByRole("button", { name: "Scarica una copia di sicurezza" }).click();
  const buffer = await readFile(await (await download).path());
  assert.equal(buffer.includes(title), false);
  assert.equal(JSON.parse(buffer).settings, undefined);

  const target = await device();
  await backups(target);
  await target.locator('input[type="password"][autocomplete="off"]').fill(password);
  await target.locator("[data-restore-file]").setInputFiles({ name: "copia.json", mimeType: "application/json", buffer });
  await target.getByRole("button", { name: "Sostituisci tutti i dati" }).click();
  await expect(target.getByText(/Copia ripristinata:/)).toBeVisible();
  await target.reload();
  await go(target, "Attività");
  await expect(target.locator("[data-task-row]").filter({ hasText: title })).toHaveCount(1);
  console.log("OK encrypted backup restored on a second profile after reload");
} finally {
  await browser.close();
}
