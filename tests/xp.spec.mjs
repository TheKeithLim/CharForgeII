// XP and milestone levelling: the builder's choice, the Play sheet's XP bar,
// the Level up button and dialog, /xp, the table rule and the printed sheet.
import { test, expect } from "@playwright/test";
import { readFileSync } from "node:fs";
import { CHARS, PHONE, storage, startHero, seed, go, trackErrors, contrastFailures } from "./helpers.mjs";

test.use({ viewport: { width: 1280, height: 900 } });

const hero = async (page) => (await storage(page, CHARS))[0];
/** Change the saved hero and reopen it. A null value removes the field. */
async function patch(page, fields, where = "sheet") {
  const id = await page.evaluate(
    ([k, f]) => {
      const cs = JSON.parse(localStorage.getItem(k));
      Object.assign(cs[0], f);
      for (const x of Object.keys(f)) f[x] === null && delete cs[0][x];
      localStorage.setItem(k, JSON.stringify(cs));
      return cs[0].id;
    },
    [CHARS, fields],
  );
  await page.goto(`./#/${where}/${id}${where === "build" ? "/class" : ""}`);
  await page.reload();
}
const bar = (page) => page.getByRole("region", { name: "Experience points" });
const lvl = (page) => page.locator(".cf-lvl:visible").first();
async function add(page, n, note = "") {
  const form = bar(page).locator("form");
  if (!(await form.count())) await bar(page).getByRole("button", { name: "+ XP" }).click();
  await form.getByLabel("XP to add").fill(String(n));
  await form.getByLabel(/What for/).fill(note);
  await form.getByRole("button", { name: "Add" }).click();
}

test("a new hero uses XP; the builder can switch to Milestone and back without losing any", async ({ page }) => {
  const errors = trackErrors(page);
  await startHero(page);
  expect((await hero(page)).levelling).toBe("xp");
  await patch(page, {}, "build");
  const group = page.getByRole("group", { name: "Levelling" });
  await expect(group.getByRole("radio", { name: "XP" })).toBeChecked();
  const cur = page.getByLabel("Current XP");
  await expect(cur).toHaveValue("0");
  await cur.fill("250");
  await group.getByRole("radio", { name: "Milestone" }).check();
  await expect(cur).toHaveCount(0);
  expect(await hero(page)).toMatchObject({ levelling: "milestone", xp: 250 });
  await group.getByRole("radio", { name: "XP" }).check();
  await expect(cur).toHaveValue("250");
  expect(errors).toEqual([]);
});

test("Quick mode has the same choice", async ({ page }) => {
  await page.goto("./");
  await page.evaluate(() => localStorage.setItem("cfpublic.mode", "quick"));
  await startHero(page);
  await page.reload();
  await page.getByRole("group", { name: "Levelling" }).getByRole("radio", { name: "Milestone" }).check();
  expect((await hero(page)).levelling).toBe("milestone");
});

test("in the builder XP follows the level until it's set by hand", async ({ page }) => {
  await startHero(page);
  await patch(page, {}, "build");
  const level = page.locator(".row-fields select").first();
  const cur = page.getByLabel("Current XP");
  await level.selectOption("5");
  await expect(cur).toHaveValue("6500");
  expect((await hero(page)).xp).toBeUndefined();
  await cur.fill("7000");
  await level.selectOption("3");
  await expect(cur).toHaveValue("7000");
  // Emptied: back to following the level.
  await cur.fill("");
  await cur.blur();
  await expect(cur).toHaveValue("900");
  expect((await hero(page)).xp).toBeUndefined();
});

test("a hero from before this feature is milestone, unchanged, until switched", async ({ page }) => {
  await startHero(page);
  await patch(page, { levelling: null, level: 5 });
  await expect(lvl(page)).toHaveText("⬆ Level up");
  await expect(bar(page)).toHaveCount(0);
  // Nothing is added to the saved hero, so it isn't uploaded again.
  const c = await hero(page);
  for (const k of ["levelling", "xp", "xpLog"]) expect(c).not.toHaveProperty(k);
  await patch(page, {}, "build");
  const group = page.getByRole("group", { name: "Levelling" });
  await expect(group.getByRole("radio", { name: "Milestone" })).toBeChecked();
  await group.getByRole("radio", { name: "XP" }).check();
  await expect(page.getByLabel("Current XP")).toHaveValue("6500");
});

test("add XP, correct it, undo it; the level is ready exactly at the threshold", async ({ page }) => {
  await startHero(page);
  await patch(page, {});
  await expect(bar(page)).toContainText("300 to level 2");
  await add(page, 299, "goblin ambush");
  await expect(bar(page)).toContainText("1 to level 2");
  await expect(lvl(page)).toHaveText("⬆ Level up");
  await add(page, 1);
  await expect(bar(page)).toContainText("Ready for level 2");
  await expect(lvl(page)).toHaveText("⬆ Ready for level 2");
  expect((await hero(page)).level).toBe(1); // never levels by itself
  await expect(bar(page).getByRole("listitem").nth(1)).toContainText("goblin ambush");
  await bar(page).getByRole("button", { name: /^Undo/ }).click();
  await expect(bar(page)).toContainText("1 to level 2");
  expect(await hero(page)).toMatchObject({ xp: 299, xpLog: [{ n: 299, note: "goblin ambush" }] });
  // A correction can't go below 0, and undoing it gives back what it took.
  await add(page, -500);
  expect((await hero(page)).xp).toBe(0);
  await bar(page).getByRole("button", { name: /^Undo/ }).click();
  expect((await hero(page)).xp).toBe(299);
  await add(page, "1,800");
  expect((await hero(page)).xp).toBe(2099);
  await add(page, "lots");
  await expect(bar(page).getByRole("alert")).toBeVisible();
  expect((await hero(page)).xp).toBe(2099);
});

test("only the last 20 entries are kept", async ({ page }) => {
  await startHero(page);
  await patch(page, { xp: 25, xpLog: Array.from({ length: 20 }, (_, i) => ({ at: i + 1, n: 1 })) });
  await add(page, 5);
  const c = await hero(page);
  expect(c.xpLog).toHaveLength(20);
  expect(c.xpLog[0].n).toBe(5);
  expect(c.xp).toBe(30);
});

test("an award worth several levels stays ready until caught up; undoing a level keeps XP", async ({ page }) => {
  await startHero(page, "Champion Fighter");
  await patch(page, { xp: 900 });
  const dlg = page.getByRole("dialog");
  await lvl(page).click();
  await expect(dlg).toContainText("enough for level 3");
  await dlg.getByRole("button", { name: /^Level up:/ }).click();
  await expect(dlg).toContainText("You have enough XP for level 3 too");
  await dlg.getByRole("button", { name: "Undo level up" }).click();
  expect(await hero(page)).toMatchObject({ level: 1, xp: 900 });
  await lvl(page).click();
  await dlg.getByRole("button", { name: /^Level up:/ }).click();
  await dlg.getByRole("button", { name: /^(Done|Later)$/ }).click();
  await expect(lvl(page)).toHaveText("⬆ Ready for level 3");
  await lvl(page).click();
  await dlg.getByRole("button", { name: /^Level up:/ }).click();
  await dlg.getByRole("button", { name: /^(Done|Later)$/ }).click();
  expect(await hero(page)).toMatchObject({ level: 3, xp: 900 });
  await expect(lvl(page)).toHaveText("⬆ Level up");
  await expect(bar(page)).toContainText("1,800 to level 4");
});

test("levelling early is allowed, says how much is missing, and adds no XP", async ({ page }) => {
  await startHero(page, "Champion Fighter");
  await patch(page, {});
  await lvl(page).click();
  const dlg = page.getByRole("dialog");
  await expect(dlg).toContainText("300 XP short of level 2");
  await dlg.getByRole("button", { name: /^Level up:/ }).click();
  await dlg.getByRole("button", { name: /^(Done|Later)$/ }).click();
  expect(await hero(page)).toMatchObject({ level: 2, xp: 0 });
  await expect(bar(page)).toContainText("900 to level 3");
});

test("multiclass uses the total level; level 20 has nothing left to reach", async ({ page }) => {
  await startHero(page, "Champion Fighter");
  await patch(page, { level: 5, xp: 13999, multiclass: [{ classId: "rogue", subclassId: null, level: 2, hpRolls: [] }] });
  await expect(bar(page)).toContainText("1 to level 6");
  await patch(page, { level: 20, xp: 355000, multiclass: [] });
  await expect(bar(page)).toContainText("Highest level");
  await expect(page.locator(".cf-lvl:visible")).toHaveCount(0);
  await add(page, 1000);
  expect((await hero(page)).xp).toBe(356000);
});

test("/xp works without a party, and only for XP heroes", async ({ page }) => {
  await startHero(page);
  await patch(page, {});
  await page.locator("body").press("/");
  const box = page.getByRole("textbox", { name: "Command" });
  await box.fill("/xp 450 wolves in the pass");
  await box.press("Enter");
  await expect(page.getByRole("dialog", { name: "Command" }).getByRole("status")).toContainText("450 XP");
  expect(await hero(page)).toMatchObject({ xp: 450, xpLog: [{ n: 450, note: "wolves in the pass" }] });
  await box.fill("/xp -50");
  await box.press("Enter");
  await expect.poll(async () => (await hero(page)).xp).toBe(400);
  await patch(page, { levelling: "milestone" });
  await page.locator("body").press("/");
  await expect(box).toHaveCount(0);
});

test("the table rule sets what new heroes start with, not existing ones", async ({ page }) => {
  await startHero(page);
  await go(page, "#/rules");
  await page.getByRole("radio", { name: /^Milestone/ }).check();
  await expect(page.getByText("New characters level by milestone").first()).toBeVisible();
  await startHero(page, "Wizard");
  const cs = await storage(page, CHARS);
  expect(cs.map((c) => c.levelling).sort()).toEqual(["milestone", "xp"]);
});

test("the printed sheet fills in the XP box", async ({ page }) => {
  await startHero(page);
  const box = page.locator("dt", { hasText: "Experience points" }).first().locator("xpath=preceding-sibling::dd[1]");
  await patch(page, { xp: 1250 }, "print");
  await expect(box).toHaveText("1,250");
  await patch(page, { levelling: "milestone" }, "print");
  await expect(box).toHaveText("Milestone");
  // Nothing earned yet, or a hero who never chose: blank, to write on.
  await patch(page, { levelling: "xp", xp: 0 }, "print");
  await expect(box).toHaveText(/^\s*$/);
  await patch(page, { levelling: null }, "print");
  await expect(box).toHaveText(/^\s*$/);
});

test("export and import keep XP; bad values in a file are dropped", async ({ page }) => {
  await startHero(page);
  await patch(page, { name: "Vex", xp: 1234, xpLog: [{ at: 5, n: 1234, note: "a dragon" }] });
  await page.getByRole("button", { name: "More sheet actions" }).first().click();
  const [dl] = await Promise.all([page.waitForEvent("download"), page.getByRole("menuitem", { name: /Export JSON/ }).click()]);
  const text = readFileSync(await dl.path(), "utf8");
  await seed(page, {});
  await page.locator('input[type="file"]').first().setInputFiles({ name: "vex.json", mimeType: "application/json", buffer: Buffer.from(text) });
  await expect.poll(async () => (await hero(page))?.name).toBe("Vex");
  expect(await hero(page)).toMatchObject({ levelling: "xp", xp: 1234, xpLog: [{ at: 5, n: 1234, note: "a dragon" }] });
  await patch(page, { levelling: "bogus", xp: "lots", xpLog: [{ n: "x" }, null, { at: 1, n: 5, note: 7 }] });
  await page.waitForTimeout(200);
  await patch(page, { levelling: "xp" });
  await expect(bar(page)).toContainText("300 to level 2");
  await patch(page, { xp: -40.5 });
  await expect(bar(page)).toContainText("300 to level 2");
});

for (const scheme of ["light", "dark"])
  test(`phone, ${scheme}: the XP bar fits and is readable`, async ({ browser }) => {
    const ctx = await browser.newContext({ ...PHONE, colorScheme: scheme });
    const page = await ctx.newPage();
    await startHero(page);
    await patch(page, { xp: 300, name: "Vex" });
    await add(page, 1234, "a fairly long note about the ambush at the bridge");
    await expect(bar(page)).toContainText("Ready for level");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    expect(await contrastFailures(page)).toEqual([]);
    await ctx.close();
  });
