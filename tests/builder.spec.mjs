// Starter heroes, the name prompt, Quick start cards and navigation.
import { test, expect } from "@playwright/test";
import { CHARS, storage, startHero, go } from "./helpers.mjs";

test("picking the same untouched starter twice reuses it", async ({ page }) => {
  await startHero(page);
  await page.goBack();
  await page.locator(".cf-starter", { hasText: "Life Cleric" }).click();
  await page.waitForURL(/#\/build\//);
  expect(await storage(page, CHARS)).toHaveLength(1);
});

test("once a starter is named, picking it again makes a new hero", async ({ page }) => {
  await startHero(page);
  await page.getByLabel(/Character name/).fill("Bramble");
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Life Cleric" }).click();
  await page.waitForURL(/#\/build\//);
  expect(await storage(page, CHARS)).toHaveLength(2);
});

test("a starter opens without the name error, which appears after leaving the step", async ({ page }) => {
  await startHero(page);
  await expect(page.locator(".step-issues")).toHaveCount(0);
  await page.getByRole("button", { name: /Next: Review/ }).click();
  await page.getByRole("button", { name: /Back/ }).last().click();
  await expect(page.locator(".step-issues")).toContainText("Give your character a name");
});

test("the builder summary lists the missing name as the thing left to do", async ({ page }) => {
  await startHero(page);
  await expect(page.locator(".live-summary")).toContainText("Give your character a name");
  await expect(page.locator(".live-summary")).not.toContainText("Work through the steps");
});

test("the sheet treats a missing name as ready to play and links to the name field", async ({ page }) => {
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await expect(page.locator(".todo-banner")).toHaveText(/Ready to play\. This hero has no name yet\./);
  await page.getByRole("button", { name: "Give them a name" }).click();
  await expect(page).toHaveURL(new RegExp(`#/build/${id}/details$`));
});

test("Quick start cards show icons and difficulty badges", async ({ page }) => {
  await page.goto("./");
  await page.getByRole("button", { name: /Build a new hero/ }).click();
  const cards = page.locator(".preset-card");
  await expect(cards).toHaveCount(4);
  await expect(cards.locator(".cf-diff")).toHaveText(["Easiest", "Easy", "Medium", "Tricky"]);
  const loaded = await cards.locator("img.opt-ic").evaluateAll((imgs) => imgs.map((i) => i.complete && i.naturalWidth > 0));
  expect(loaded).toEqual([true, true, true, true]);
});

test("Back on Rules goes home when the page was opened directly", async ({ page }) => {
  await page.goto("about:blank");
  await page.goto("./#/rules");
  await page.getByRole("button", { name: /Back/ }).first().click();
  await expect(page).toHaveURL(/\/(#\/?)?$/);
});

test("Back on Homebrew returns to the previous app screen", async ({ page }) => {
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await go(page, "#/homebrew");
  await page.getByRole("button", { name: /Back/ }).first().click();
  await expect(page).toHaveURL(new RegExp(`#/sheet/${id}$`));
});

test("class cards are at least 250px wide on desktop", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const id = await startHero(page);
  await go(page, `#/build/${id}/class`);
  const widths = await page.locator(".card-grid > *").evaluateAll((els) => els.map((e) => e.getBoundingClientRect().width));
  expect(widths.length).toBeGreaterThan(0);
  expect(Math.min(...widths)).toBeGreaterThanOrEqual(250);
});

test("the review step shows the character once, in one card, and Play! opens the sheet", async ({ page }) => {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Life Cleric" }).click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS))[0].id;
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`./#/build/${id}/review`);
    const card = page.locator(".rv-card");
    await expect(card).toBeVisible();
    // The side summary isn't repeated next to it, and there are no other stat boxes.
    await expect(page.locator(".rail-right")).toBeHidden();
    await expect(page.locator(".mini-ab")).toHaveCount(0);
    await expect(card.locator(".rv-ab")).toHaveCount(6);
    await expect(card.locator(".rv-tile")).toHaveCount(6);
    // Each ability shows its saving throw; proficient ones are marked.
    await expect(card.locator(".rv-ab.save")).toHaveCount(2);
    await expect(card.locator(".rv-ab").first()).toContainText("Save");
    // Rows are even: no box left alone on a row.
    const rows = async (sel) =>
      card.locator(sel).evaluateAll((els) => {
        const tops = new Map();
        for (const e of els) tops.set(Math.round(e.getBoundingClientRect().top), (tops.get(Math.round(e.getBoundingClientRect().top)) || 0) + 1);
        return [...tops.values()];
      });
    for (const n of await rows(".rv-ab")) expect(n, `${width}px abilities`).toBeGreaterThan(2);
    for (const n of await rows(".rv-tile")) expect(n, `${width}px combat`).toBeGreaterThan(2);
  }
  await expect(page.getByRole("button", { name: /Open character sheet|Print a paper sheet|Open play sheet/ })).toHaveCount(0);
  await page.locator(".step-nav").getByRole("button", { name: "▶ Play" }).click();
  await page.waitForURL(/#\/sheet\//);
});

test("paper sheet page 2: features grouped in one column, Notes under them, and it fits one page", async ({ page }) => {
  for (const [who, level, cols] of [["Wizard", 1, "none"], ["Rogue", 20, "2"]]) {
    await page.goto("./");
    await page.evaluate(() => localStorage.clear());
    await page.reload();
    await page.locator(".cf-starter", { hasText: who }).first().click();
    await page.waitForURL(/#\/build\//);
    const id = (await storage(page, CHARS))[0].id;
    await page.evaluate(([k, level]) => {
      const cs = JSON.parse(localStorage.getItem(k));
      cs[0].level = level;
      localStorage.setItem(k, JSON.stringify(cs));
    }, [CHARS, level]);
    await page.goto(`./#/print/${id}`);
    await page.reload();
    const p2 = page.locator('section.pp[aria-label="Page 2"]');
    const feats = p2.locator(".pp-features");
    await expect(feats.locator("h3")).toHaveText("Features and traits");
    await expect(feats.locator(".pp-feat-group h4")).toContainText(["Class features", "Racial traits", "Background feature"]);
    expect(await feats.locator(".pp-feat-groups").evaluate((e) => getComputedStyle(e).columnCount)).toBe(cols === "none" ? "auto" : cols);
    // Notes sits right under the features, in the same column.
    const [f, n] = await Promise.all([feats.boundingBox(), p2.locator(".pp-notes").boundingBox()]);
    expect(Math.abs(f.x - n.x)).toBeLessThan(1);
    expect(n.y).toBeGreaterThan(f.y + f.height - 1);
    expect(n.height).toBeGreaterThan(80);
    // Page 2 stays the height of the other pages.
    const h = await page.locator('section.pp:not(.pp-st)').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
    expect(new Set(h).size, `${who} ${level}: ${h}`).toBe(1);
  }
});

test("paper sheet: Full text replaces the spell summaries on the spell page; Short keeps the one-line list", async ({ page }) => {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Wizard" }).first().click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS))[0].id;
  // An old saved choice of "no spell page" no longer hides it.
  await page.evaluate(() => localStorage.setItem("cfpublic.print.v1", JSON.stringify({ spells: false, spellText: true })));
  await page.goto(`./#/print/${id}`);
  await page.reload();
  await expect(page.locator("section.pp")).toHaveCount(3);
  const p3 = page.locator('section.pp[aria-label="Page 3"]');
  await expect(p3.locator(".pp-name-text")).toHaveText("Spells");
  await expect(p3.locator(".pp-slots")).toBeVisible();
  // Full text in place of the summary table.
  await expect(p3.locator("table.pp-spells")).toHaveCount(0);
  // Cantrips first (alphabetical), then by level; Fire Bolt comes from High Elf.
  const names = await p3.locator(".pp-spell h4 em").evaluateAll((els) => els.map((e) => e.firstChild.textContent));
  expect(names.slice(0, 4)).toEqual(["Fire Bolt", "Light", "Mage Hand", "Minor Illusion"]);
  expect(names).toContain("Find Familiar");
  expect(new Set(names).size).toBe(names.length);
  const card = (n) => p3.locator(".pp-spell").filter({ has: page.locator("h4 em", { hasText: n }) });
  await expect(card("Magic Missile")).toContainText("1st-level evocation");
  await expect(card("Magic Missile")).toContainText("Range 120 feet");
  await expect(card("Magic Missile")).toContainText("You create three glowing darts of magical force");
  await expect(card("Fire Bolt")).toContainText("You hurl a mote of fire");
  // Spellbook: prepared spells have a filled box, the rest an empty one; cantrips none.
  await expect(card("Magic Missile").locator(".pp-box.on")).toHaveCount(1);
  await expect(card("Find Familiar").locator(".pp-box")).toHaveCount(1);
  await expect(card("Find Familiar").locator(".pp-box.on")).toHaveCount(0);
  await expect(card("Light").locator(".pp-box")).toHaveCount(0);
  await expect(p3.locator(".pp-counts")).toHaveText(/Cantrips known: 3 of 3 \(\+1 from High Elf\)\s*Spells in spellbook: 6\s*Prepared: 4 of 4/);
  await expect(card("Fire Bolt").locator(".pp-spell-src")).toHaveText("High Elf");
  await expect(p3).toContainText("Filled boxes are prepared today");
  await expect(p3).toContainText("CC-BY-4.0");
  await expect(p3.locator(".pp-st-level")).toHaveText(["Cantrips", "1st level"]);
  expect(await p3.evaluate((e) => getComputedStyle(e).backgroundImage)).toBe("none");
  // Only Short and Full text; the choice is remembered.
  const mode = page.getByRole("group", { name: "Spells" });
  await expect(mode.getByRole("radio")).toHaveCount(2);
  await expect(mode.getByRole("radio", { name: "Full text" })).toBeChecked();
  await mode.getByRole("radio", { name: "Short" }).check();
  await expect(p3.locator("table.pp-spells")).toBeVisible();
  await expect(p3.locator(".pp-spell")).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("group", { name: "Spells" }).getByRole("radio", { name: "Short" })).toBeChecked();
  await expect(page.locator("section.pp")).toHaveCount(3);
});

test("review: Your choices lists spells by level, picks with their source, and Change jumps to the step", async ({ page }) => {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Wizard" }).first().click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS))[0].id;
  await page.goto(`./#/build/${id}/review`);
  const ch = page.getByRole("region", { name: "Your choices" });
  await expect(ch.getByRole("list", { name: "Cantrips" }).getByRole("listitem")).toHaveText([/Fire Bolt\s*High Elf/, "Mage Hand", "Minor Illusion", "Light"]);
  await expect(ch.getByRole("list", { name: "1st level" }).getByRole("listitem")).toHaveCount(4);
  await expect(ch).toContainText("Also in your spellbook: Detect Magic, Find Familiar");
  await expect(ch).toContainText("Languages: Celestial, Dwarvish (Sage)");
  // Skills and expertise stay in Trained skills only.
  await expect(ch).not.toContainText("Wizard skills");
  await expect(ch.locator(".rv-also")).toContainText("background feature");
  await ch.getByRole("button", { name: "Change cantrips" }).click();
  await expect(page).toHaveURL(/\/spells$/);
});

test("paper sheet: the portrait is on page 1, in the header, and page 1 still fits one sheet", async ({ page }) => {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Wizard" }).first().click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS))[0].id;
  await page.evaluate((k) => {
    const c = document.createElement("canvas");
    c.width = c.height = 50;
    const cs = JSON.parse(localStorage.getItem(k));
    cs[0].details.portrait = c.toDataURL("image/png");
    localStorage.setItem(k, JSON.stringify(cs));
  }, CHARS);
  await page.goto(`./#/print/${id}`);
  await page.reload();
  await expect(page.locator('section.pp[aria-label="Page 1"] .pp-head .pp-portrait')).toHaveCount(1);
  await expect(page.locator('section.pp[aria-label="Page 2"] .pp-portrait')).toHaveCount(0);
  const h = await page.locator('section.pp[aria-label="Page 1"], section.pp[aria-label="Page 2"]').evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().height)));
  expect(h[0]).toBe(h[1]);
});

test("paper sheet: a Cleric's spell page counts prepared spells, has no prep boxes, and marks always-prepared domain spells", async ({ page }) => {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Life Cleric" }).first().click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS))[0].id;
  await page.evaluate(() => localStorage.setItem("cfpublic.print.v1", JSON.stringify({ spellText: false })));
  await page.goto(`./#/print/${id}`);
  await page.reload();
  const p3 = page.locator('section.pp[aria-label="Page 3"]');
  const counts = p3.locator(".pp-counts");
  await expect(counts).toContainText("Cantrips known: 3 of 3");
  await expect(counts).toContainText("Prepared: 4 of 4 (+2 always prepared from Life Domain)");
  await expect(counts).toContainText("prepare any Cleric spell");
  // Short: no Prep column, and the spell names get the room (the old 22px column rule no longer hits them).
  await expect(p3.locator("table.pp-spells .pp-box")).toHaveCount(0);
  const w = await p3.locator("table.pp-spells tbody tr:not(.pp-sub) td").first().evaluate((e) => e.getBoundingClientRect().width);
  expect(w).toBeGreaterThan(300);
  await expect(p3.locator("table.pp-spells")).toContainText("Bless · Life Domain");
  // Full text: still no boxes, and the domain spells say so.
  await page.getByRole("group", { name: "Spells" }).getByRole("radio", { name: "Full text" }).check();
  await expect(p3.locator(".pp-spell .pp-box")).toHaveCount(0);
  await expect(p3.locator(".pp-spell").filter({ has: page.locator("h4 em", { hasText: "Bless" }) }).locator(".pp-spell-src")).toHaveText("Life Domain, always prepared");
});

test("paper sheet page 1 matches the play sheet: skills by ability, save and skill notes, bonus actions and reactions", async ({ page }) => {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Life Cleric" }).first().click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS))[0].id;
  await page.evaluate(() => localStorage.setItem("cfpublic.print.v1", JSON.stringify({ spellText: true })));
  await page.goto(`./#/print/${id}`);
  await page.reload();
  const p1 = page.locator('section.pp[aria-label="Page 1"]');
  await expect(p1.locator(".pp-skills .pp-skgrp")).toHaveText(["Strength", "Dexterity", "Intelligence", "Wisdom", "Charisma"]);
  await expect(p1.locator(".pp-skills li", { hasText: "Stealth" })).toContainText("Disadvantage: chain mail");
  await expect(p1).toContainText("Dwarven Resilience: Advantage on saves against poison");
  await expect(p1.locator("h3", { hasText: "Limited uses" })).toHaveCount(0);
  const acts = p1.locator(".pp-turnacts");
  await expect(acts.locator("h3")).toHaveText("Bonus actions & reactions");
  await expect(acts).toContainText("Healing Word");
  await expect(acts).toContainText("Opportunity attack");
  // Full-text spell level bars: white text on the ink bar.
  const bar = page.locator(".pp-st-level").first();
  await expect(bar).toHaveText("Cantrips");
  expect(await bar.evaluate((e) => getComputedStyle(e).color)).toBe("rgb(255, 255, 255)");
});

test("paper sheet: white pages, A4 by default, no Save ink, Notes under Equipment", async ({ page }) => {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Life Cleric" }).click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS))[0].id;
  // An old saved setting with Letter (saved before A4 was the default) gives way to A4.
  await page.evaluate(() => localStorage.setItem("cfpublic.print.v1", JSON.stringify({ paper: "letter", inkSave: true })));
  await page.goto(`./#/print/${id}`);
  await page.reload();
  await expect(page.locator(".print-toolbar select").last()).toHaveValue("a4");
  await expect(page.getByLabel(/Save ink/)).toHaveCount(0);
  await expect(page.locator(".print-view")).not.toHaveClass(/ink-save/);
  for (const pg of await page.locator("section.pp").all()) {
    expect(await pg.evaluate((e) => [getComputedStyle(e).backgroundColor, getComputedStyle(e).backgroundImage])).toEqual(["rgb(255, 255, 255)", "none"]);
  }
  const cols = page.locator('section.pp[aria-label="Page 1"] .pp-grid3 > .pp-col');
  await expect(cols.nth(2).locator("h3")).toContainText(["Equipment", "Notes"]);
  await expect(cols.nth(1).locator("h3", { hasText: "Notes" })).toHaveCount(0);
  await expect(cols.nth(2).locator(".pp-inv .pp-line")).toHaveCount(10);
  // A picked paper size is kept.
  await page.locator(".print-toolbar select").last().selectOption("letter");
  await page.reload();
  await expect(page.locator(".print-toolbar select").last()).toHaveValue("letter");
});

// QA phase 2 (builder) regressions.
const patchHero = (page, patch) =>
  page.evaluate(
    ([K, patch]) => {
      const cs = JSON.parse(localStorage.getItem(K));
      Object.assign(cs[0], patch);
      localStorage.setItem(K, JSON.stringify(cs));
      return cs[0].id;
    },
    [CHARS, patch],
  );

test("a pick that's no longer allowed is named, not shown as its internal id", async ({ page }) => {
  await startHero(page, "Thief Rogue");
  const id = await patchHero(page, {
    backgroundId: "criminal",
    choices: { "rogue-skills": ["stealth", "deception", "acrobatics", "perception"] },
  });
  await page.reload();
  await go(page, `#/build/${id}/review`);
  await expect(page.locator("main .issues")).toContainText("Rogue skills: Stealth, Deception are no longer available");
  await expect(page.locator("main .issues")).not.toContainText("stealth, deception");
});

test("review Fix for a second class's spells opens that class's spell list", async ({ page }) => {
  await startHero(page, "Evocation Wizard");
  const id = await patchHero(page, { multiclass: [{ classId: "cleric", subclassId: "life", level: 1, hpRolls: [] }] });
  await page.reload();
  await go(page, `#/build/${id}/review`);
  await page.locator("main .issues li", { hasText: "Cleric: Cantrips" }).getByRole("button", { name: "Fix" }).click();
  await expect(page.getByRole("tablist", { name: "Caster class" }).getByRole("tab", { selected: true })).toHaveText("Cleric spells");
});

test("Magical Secrets: spells from other lists lock once the allowance is used", async ({ page }) => {
  await startHero(page, "Evocation Wizard");
  const id = await patchHero(page, {
    classId: "bard", subclassId: "valor", level: 11, choices: {},
    spells: { cantrips: [], known: ["fireball", "counterspell"], prepared: [] },
  });
  await page.reload();
  await go(page, `#/build/${id}/spells`);
  await page.getByRole("tablist", { name: "Spell level" }).getByRole("tab", { name: "3rd level" }).click();
  await expect(page.locator(".cf-pick-rule")).toHaveText(/2 of 2 used \(the rest are locked\)/);
  await expect(page.locator("li:has(.tag.other) input[aria-label^='Choose ']:not([disabled])")).toHaveCount(0);
  await expect(page.locator("li:not(:has(.tag.other)) input[aria-label^='Choose ']:not([disabled])").first()).toBeVisible();
  // Removing one frees a pick again.
  await page.getByLabel("Remove Fireball").uncheck();
  await expect(page.locator("li:has(.tag.other) input[aria-label^='Choose ']:not([disabled])").first()).toBeVisible();
});

test("Arcane Trickster: other schools lock after the free pick", async ({ page }) => {
  await startHero(page, "Thief Rogue");
  const id = await patchHero(page, { subclassId: "arcane-trickster", level: 3, spells: { cantrips: [], known: ["magic-missile"], prepared: [] } });
  await page.reload();
  await go(page, `#/build/${id}/spells`);
  await page.getByRole("tablist", { name: "Spell level" }).getByRole("tab", { name: "1st level" }).click();
  await expect(page.locator(".cf-pick-rule")).toHaveText(/Enchantment or Illusion spells only, except 1 from any school: 1 of 1 used/);
  await expect(page.getByLabel("Choose Shield")).toBeDisabled();
  await expect(page.getByLabel("Choose Charm Person")).toBeEnabled();
});

test("phone: a high-level caster's spell level tabs wrap instead of widening the page", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 390, height: 800 }, isMobile: true, hasTouch: true });
  await startHero(page, "Evocation Wizard");
  const id = await patchHero(page, { level: 17, choices: {} });
  await page.reload();
  await go(page, `#/build/${id}/spells`);
  await expect(page.getByRole("tablist", { name: "Spell level" }).getByRole("tab")).toHaveCount(10);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
