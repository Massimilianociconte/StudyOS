/** Browser smoke test without Supabase; run against a local Vite server. */
import assert from "node:assert/strict";
import { chromium, webkit, devices, expect } from "@playwright/test";

const url = new URL(process.env.STUDYOS_LOCAL_URL || "http://127.0.0.1:5173");
assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a local StudyOS server.");
const engine = process.env.STUDYOS_ENGINE === "webkit" ? webkit : chromium;
const browser = await engine.launch({ executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH });
const at = new Date("2026-12-12T14:17:06.000Z");
const screens = [
  ["desktop", devices["Desktop Chrome"]],
  ["iPad portrait", devices["iPad (gen 7)"]],
  ["iPad landscape", devices["iPad (gen 7) landscape"]],
  ["Android tablet", { ...devices["Pixel 7"], viewport: { width: 800, height: 1280 }, screen: { width: 800, height: 1280 } }],
  ["iPhone portrait", devices["iPhone 13"]],
  ["Android phone", devices["Pixel 7"]],
  ["small phone", { ...devices["Pixel 7"], viewport: { width: 320, height: 568 }, screen: { width: 320, height: 568 } }],
  ["short phone landscape", { ...devices["iPhone 13 landscape"], viewport: { width: 568, height: 320 }, screen: { width: 568, height: 320 } }]
];
try {
  for (const [name, descriptor] of screens) {
    const { defaultBrowserType: _browser, ...device } = descriptor;
    const context = await browser.newContext({ ...device, timezoneId: "Europe/Rome", locale: "it-IT", serviceWorkers: "block" });
    const page = await context.newPage();
    await page.clock.install({ time: at });
    await page.clock.pauseAt(new Date(at.getTime() + 100));
    await page.goto(url.href);
    const trigger = page.getByRole("button", { name: "Apri orologio" });
    const dialog = page.getByRole("dialog", { name: "Orologio" });
    const close = dialog.getByRole("button", { name: "Chiudi orologio" });
    const box = dialog.getByRole("checkbox", { name: "Apri dopo 5 min di inattività" });
    await expect(trigger).toBeVisible();
    await trigger.click();
    await expect(dialog).toBeVisible();
    await expect(close).toBeFocused();
    await expect(dialog.locator("time").first()).toHaveAttribute("datetime", "15:17:06");
    // La cerniera deve stare dietro alle cifre. Misura ogni coppia nel font del browser.
    for (const tile of await dialog.locator(".focus-clock__tile svg").all()) {
      const problem = await tile.evaluate((svg) => {
        if (svg.querySelector("text ~ rect")) return "linea sopra le cifre";
        const digits = svg.querySelector("text").cloneNode(true);
        digits.style.visibility = "hidden";
        svg.append(digits);
        const frame = svg.getBoundingClientRect();
        try {
          for (let i = 0; i < 100; i++) {
            digits.textContent = String(i).padStart(2, "0");
            const box = digits.getBoundingClientRect();
            if (box.left < frame.left || box.right > frame.right || box.top < frame.top || box.bottom > frame.bottom)
              return digits.textContent;
          }
          return null;
        } finally {
          digits.remove();
        }
      });
      assert.equal(problem, null, name);
    }
    assert.equal(await dialog.locator(".focus-clock__session").count(), 0);
    const bounds = await close.boundingBox();
    assert.ok(bounds && bounds.width >= 44 && bounds.height >= 44);
    const overflow = await dialog.evaluate((el) => el.scrollWidth - el.clientWidth);
    assert.ok(overflow <= 1, `${name}: horizontal overflow ${overflow}`);
    await expect(box).not.toBeChecked();
    if (name === "desktop") {
      await page.keyboard.press("Tab");
      await expect(box).toBeFocused();
      await page.keyboard.press("Tab");
      await expect(close).toBeFocused();
      await page.keyboard.press("Shift+Tab");
      await expect(box).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
      await expect(trigger).toBeFocused();
      await page.clock.fastForward(300_000);
      await expect(dialog).toHaveCount(0);
      await trigger.press("Enter");
      await expect(close).toBeFocused();
      await box.check();
      await close.click();
      await page.clock.fastForward(299_000);
      await expect(dialog).toHaveCount(0);
      await page.clock.fastForward(1_100);
      await expect(dialog).toBeVisible();
      await close.click();
      await page.reload();
      await trigger.click();
      await expect(box).toBeChecked();
      await page.evaluate(() => history.back());
      await expect(dialog).toHaveCount(0);
    } else {
      await close.click();
      await expect(dialog).toHaveCount(0);
    }
    await context.close();
    console.log("OK", engine.name(), name);
  }
  const context = await browser.newContext({ timezoneId: "Europe/Rome", serviceWorkers: "block" });
  await context.addInitScript((start) => localStorage.setItem("studyos-study-timer", JSON.stringify({
    mode: "classic", kind: "stopwatch", phase: "focus", running: true,
    remainingSeconds: 0, durationSeconds: 0, cycle: 0, accumulatedSeconds: 30,
    runningSince: start - 65_000, startedAt: start - 95_000, changedAt: start - 65_000
  })), at.getTime());
  const page = await context.newPage();
  await page.clock.install({ time: at });
  await page.clock.pauseAt(new Date(at.getTime() + 100));
  await page.goto(url.href);
  await page.getByRole("button", { name: "Apri orologio" }).click();
  const badge = page.locator(".focus-clock__session");
  await expect(badge).toContainText("Sessione di studio");
  await expect(badge).toContainText("01:35");
  await page.clock.fastForward(5_000);
  await expect(badge).toContainText("01:40");
  await page.getByRole("button", { name: "Chiudi orologio" }).click();
  await page.getByRole("button", { name: "Apri orologio" }).click();
  await expect(badge).toContainText("01:40");
  await context.close();
  console.log("OK existing stopwatch keeps running");
} finally {
  await browser.close();
}
