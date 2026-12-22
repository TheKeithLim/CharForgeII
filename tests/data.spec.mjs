// Saved characters and homebrew are never silently lost.
import { test, expect } from "@playwright/test";
import { CHARS, HOMEBREW, storage, startHero, seed, go } from "./helpers.mjs";

async function validCharacter(page) {
  await startHero(page);
  return (await storage(page, CHARS))[0];
}

const recoveredKeys = (page) =>
  page.evaluate(() => Object.keys(localStorage).filter((k) => k.includes(".recovered-")));

test("unreadable saved characters are kept, not overwritten", async ({ page }) => {
  await seed(page, { [CHARS]: '[{"broken' });
  await expect(page.locator(".save-error")).toContainText("couldn’t be read");
  const keys = await recoveredKeys(page);
  expect(keys).toHaveLength(1);
  expect(await page.evaluate((k) => localStorage.getItem(k), keys[0])).toBe('[{"broken');
});

test("one unreadable character is kept while the others load", async ({ page }) => {
  const good = await validCharacter(page);
  await seed(page, { [CHARS]: JSON.stringify([good, { schema: 99, name: "From the future" }]) });
  await expect(page.locator(".save-error")).toContainText("1 saved character");
  expect((await storage(page, CHARS)).map((c) => c.id)).toEqual([good.id]);
  const [key] = await recoveredKeys(page);
  expect(await page.evaluate((k) => localStorage.getItem(k), key)).toContain("From the future");
});

test("unreadable homebrew is kept", async ({ page }) => {
  await seed(page, { [HOMEBREW]: "{oops" });
  await expect(page.locator(".save-error")).toContainText("homebrew");
  expect(await recoveredKeys(page)).toHaveLength(1);
});

test("when there's no room for a backup, saving pauses instead of overwriting", async ({ page }) => {
  await page.addInitScript(() => {
    const set = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (k.includes(".recovered-")) throw new Error("QuotaExceededError");
      return set.call(this, k, v);
    };
  });
  await seed(page, { [CHARS]: '[{"broken' });
  await page.locator(".cf-starter", { hasText: "Champion Fighter" }).click();
  await expect(page.locator(".save-error")).toContainText("saving is paused");
  expect(await page.evaluate((k) => localStorage.getItem(k), CHARS)).toBe('[{"broken');
});

test("an item saved to Homebrew from the sheet survives a later Homebrew edit", async ({ page }) => {
  const id = await startHero(page, "Champion Fighter");
  await go(page, `#/sheet/${id}`);
  await page.getByRole("tab", { name: "Gear", exact: true }).click();
  await page.getByRole("button", { name: "+ Create a custom item" }).click();
  const form = page.locator(".cf-item-form");
  await form.getByLabel("Name").fill("Lucky Coin");
  await form.getByLabel(/Also save to Homebrew/).check();
  await form.getByRole("button", { name: "Add item" }).click();
  await go(page, "#/homebrew");
  await page.getByRole("button", { name: "+ New race" }).click();
  await page.locator("main input:not([type]), main input[type=text]").first().fill("Testfolk");
  await page.getByRole("button", { name: "Save race" }).click();
  const hb = await storage(page, HOMEBREW);
  expect(hb.items.map((i) => i.name)).toContain("Lucky Coin");
  expect(hb.races.map((r) => r.name)).toContain("Testfolk");
});

test.describe("import", () => {
  const file = (name, data) => ({ name, mimeType: "application/json", buffer: Buffer.from(JSON.stringify(data)) });
  const importFile = (page, f) => page.locator('input[type=file][accept*="json"]').first().setInputFiles(f);

  test("a file with a bad character imports nothing, homebrew included", async ({ page }) => {
    const good = await validCharacter(page);
    await page.goto("./");
    await importFile(page, file("bad.json", { characters: [good, { schema: 9 }], homebrew: { items: [{ name: "Smuggled" }] } }));
    await expect(page.locator(".notice")).toContainText("Import failed");
    expect(await storage(page, HOMEBREW)).toBeNull();
  });

  test("a homebrew-only file imports and says so", async ({ page }) => {
    await page.goto("./");
    await importFile(page, file("hb.json", { homebrew: { feats: [{ name: "Lucky Break" }] } }));
    await expect(page.locator(".notice")).toHaveText("Imported 0 characters and 1 homebrew entry.");
    expect((await storage(page, HOMEBREW)).feats.map((f) => f.name)).toEqual(["Lucky Break"]);
  });

  test("characters plus homebrew import and confirm", async ({ page }) => {
    const good = await validCharacter(page);
    await page.goto("./");
    await importFile(page, file("ok.json", { characters: [{ ...good, name: "Twin" }], homebrew: { items: [{ name: "Good Item" }] } }));
    await expect(page.locator(".notice")).toHaveText("Imported 1 character and 1 homebrew entry.");
    expect(await storage(page, CHARS)).toHaveLength(2);
  });
});

test("deleting a character also removes its builder progress", async ({ page }) => {
  const id = await startHero(page);
  await page.getByRole("button", { name: /Next: Review/ }).click();
  expect(await page.evaluate((k) => localStorage.getItem(k), `cfp.left.${id}`)).not.toBeNull();
  await page.goto("./");
  await page.locator(".char-card").first().getByRole("button", { name: "More for this hero" }).click();
  page.once("dialog", (d) => d.accept());
  await page.getByRole("menuitem", { name: /Delete/ }).or(page.getByRole("button", { name: /Delete/ })).click();
  await expect.poll(() => page.evaluate((k) => localStorage.getItem(k), `cfp.left.${id}`)).toBeNull();
});
