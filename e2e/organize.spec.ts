import fs from "node:fs";
import path from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { e2eRoot } from "../playwright.config";

const music = path.join(e2eRoot, "music");
const unsorted = path.join(music, "Downloads", "misc");
const albumFolder = path.join(music, "Test Artist", "Test Artist - First Album (2021)");
const organized = [1, 2].map((number) => path.join(albumFolder, `Test Artist - First Album (2021) - 0${number} - Song ${number}.flac`));
const newPassword = "e2e-Password-123";

test.describe.configure({ mode: "serial" });

let page: Page;

test.beforeAll(async ({ browser }) => {
  page = await browser.newPage();
  // Every confirmation in these flows is a window.confirm; accept them as a user would.
  page.on("dialog", (dialog) => void dialog.accept());
});

test.afterAll(async () => {
  await page?.close();
});

async function waitForScan(request: APIRequestContext) {
  await expect
    .poll(async () => ((await (await request.get("/api/scan/status")).json()) as { running: boolean; finishedAt: string | null }), {
      timeout: 30_000
    })
    .toMatchObject({ running: false, finishedAt: expect.any(String) });
}

test("first sign-in requires a new password", async () => {
  await page.goto("/");
  await page.getByLabel("Username").fill("admin");
  await page.getByLabel("Password", { exact: true }).fill("admin");
  await page.getByRole("button", { name: "Sign in" }).click();

  await page.getByLabel("Current password").fill("admin");
  await page.getByLabel("New password", { exact: true }).fill(newPassword);
  await page.getByLabel("Confirm new password").fill(newPassword);
  await page.getByRole("button", { name: /change password|save|continue/i }).click();

  await expect(page.getByRole("navigation").getByText("Organize")).toBeVisible();
});

test("a scan finds the library and Organize lists the ready moves", async () => {
  // The browser tests run offline: no MusicBrainz text search.
  const settings = await page.request.put("/api/settings", {
    data: { musicbrainz: { textSearchEnabled: false, maxTextLookupsPerScan: 0, catalogSource: "musicbrainz" } }
  });
  expect(settings.ok()).toBeTruthy();

  await page.goto("/#/dashboard");
  await page.getByRole("button", { name: "Run scan" }).click();
  await waitForScan(page.request);

  await page.goto("/#/organize");
  await expect(page.getByRole("button", { name: "Apply all 2" })).toBeEnabled({ timeout: 30_000 });
  await expect(page.getByText("Test Artist - First Album (2021) - 01 - Song 1.flac").first()).toBeVisible();
});

test("Apply moves the ready files into the standard layout", async () => {
  await page.getByRole("button", { name: "Apply all 2" }).click();

  await expect(page.getByRole("button", { name: "Undo this run" })).toBeVisible({ timeout: 30_000 });
  for (const file of organized) {
    expect(fs.existsSync(file), file).toBe(true);
  }
  expect(fs.existsSync(path.join(unsorted, "track1.flac"))).toBe(false);
  // The track still waiting for identity review was not touched.
  expect(fs.existsSync(path.join(unsorted, "mystery.mp3"))).toBe(true);
});

test("Undo puts the files back where they were", async () => {
  await page.getByRole("button", { name: "Undo this run" }).click();

  await expect(page.getByText(/Undo restored 2 files/)).toBeVisible({ timeout: 30_000 });
  expect(fs.existsSync(path.join(unsorted, "track1.flac"))).toBe(true);
  expect(fs.existsSync(path.join(unsorted, "track2.flac"))).toBe(true);
  for (const file of organized) {
    expect(fs.existsSync(file), file).toBe(false);
  }
});

test("a track in identity review can be skipped and found under Skipped", async () => {
  await page.goto("/#/organize");
  await page.getByRole("radio", { name: /^Identity review/ }).click();
  await page.getByRole("button", { name: "Skip track" }).first().click();

  await expect(page.getByText("Track skipped.")).toBeVisible({ timeout: 30_000 });
  expect(fs.existsSync(path.join(unsorted, "mystery.mp3"))).toBe(true);

  await page.getByLabel("More preview filters").selectOption("skipped");
  await expect(page.getByText("Mystery").first()).toBeVisible();
});

test("a skipped track can be sent back to identity review", async () => {
  await page.getByRole("button", { name: "Retry organization" }).first().click();

  await expect(page.getByRole("radio", { name: /^Identity review\s*1/ })).toBeVisible({ timeout: 30_000 });
  await page.getByRole("radio", { name: /^Identity review/ }).click();
  await expect(page.getByRole("button", { name: "Skip track" }).first()).toBeVisible();
});
