// Every main screen opens without errors and fits its width.
import { test, expect } from "@playwright/test";
import { PHONE, trackErrors, startHero, go, view } from "./helpers.mjs";

const screens = (id) => [
  ["Home", "#/"],
  ["Concept step", `#/build/${id}/concept`],
  ["Class step", `#/build/${id}/class`],
  ["Story step", `#/build/${id}/details`],
  ["Play sheet", `#/sheet/${id}`],
  ["Print view", `#/print/${id}`],
  ["Rules", "#/rules"],
  ["Homebrew", "#/homebrew"],
];

for (const [label, opts] of [["desktop", { viewport: { width: 1280, height: 850 } }], ["phone", PHONE]]) {
  test.describe(label, () => {
    test.use(opts);
    test("screens load without errors or sideways scrolling", async ({ page }) => {
      const errors = trackErrors(page);
      const id = await startHero(page);
      for (const [name, hash] of screens(id)) {
        await go(page, hash);
        await expect(page.locator("main"), name).toBeVisible();
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth);
        expect(overflow, `${name} scrolls sideways`).toBe(false);
      }
      expect(errors).toEqual([]);
    });
  });
}

test("desktop header stays on one row, even with a long name", async ({ page }) => {
  await startHero(page);
  await page.getByLabel(/Character name/).fill("Seraphina Wintermoor of the Silver Vale");
  const id = await page.evaluate(() => JSON.parse(localStorage.getItem("cfpublic.characters.v1"))[0].id);
  await go(page, `#/sheet/${id}`);
  for (let w = 1300; w >= 900; w -= 50) {
    await page.setViewportSize({ width: w, height: 800 });
    const h = await page.locator(".topbar").evaluate((t) => t.getBoundingClientRect().height);
    expect(h, `header height at ${w}px`).toBeLessThan(80);
  }
});

test("phone: pinned sheet controls leave most of the screen for content", async ({ browser }) => {
  const page = await (await browser.newContext(PHONE)).newPage();
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await page.mouse.wheel(0, 900);
  await page.waitForTimeout(300);
  const share = await page.evaluate(
    () =>
      [".cf-vitals", ".roll-tray", ".cf-dock"]
        .map((s) => document.querySelector(s).getBoundingClientRect().height)
        .reduce((a, b) => a + b, 0) / innerHeight,
  );
  expect(share).toBeLessThan(0.3);
});

test("phone: the pinned vitals strip opens for damage and healing, then folds away", async ({ browser }) => {
  const page = await (await browser.newContext(PHONE)).newPage();
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  const vitals = page.locator(".cf-vitals");
  await expect(vitals.getByRole("button", { name: "Damage", exact: true })).toBeVisible();
  await page.mouse.wheel(0, 900);
  await expect(vitals).toHaveClass(/stuck/);
  await expect(vitals.getByRole("button", { name: "Damage", exact: true })).toBeHidden();
  await vitals.getByRole("button", { name: "Damage or heal" }).click();
  await vitals.getByPlaceholder("Amount").fill("3");
  await vitals.getByRole("button", { name: "Damage", exact: true }).click();
  await expect(vitals).toContainText("Took 3 damage");
  await vitals.getByRole("button", { name: "Hide damage and healing" }).click();
  await expect(vitals.getByRole("button", { name: "Damage", exact: true })).toBeHidden();
});

test("phone: the closed dice bar stays on one row after taking damage", async ({ browser }) => {
  for (const width of [320, 390]) {
    const page = await (await browser.newContext({ ...PHONE, viewport: { width, height: 664 } })).newPage();
    const id = await startHero(page);
    await go(page, `#/sheet/${id}`);
    const vitals = page.locator(".cf-vitals");
    await vitals.getByPlaceholder("Amount").fill("3");
    await vitals.getByRole("button", { name: "Damage", exact: true }).click();
    // On one row, every item overlaps every other vertically.
    const oneRow = await page.locator(".roll-head > *").evaluateAll((els) => {
      const r = els.map((e) => e.getBoundingClientRect()).filter((b) => b.width > 1);
      return Math.max(...r.map((b) => b.top)) < Math.min(...r.map((b) => b.bottom));
    });
    expect(oneRow, `dice bar on one row at ${width}px after damage`).toBe(true);
    expect(await page.locator(".cf-advseg").evaluate((e) => e.getBoundingClientRect().height)).toBeLessThan(45);
  }
});

test("phone: tapping a term keeps its tooltip on screen", async ({ browser }) => {
  const page = await (await browser.newContext(PHONE)).newPage();
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await view(page, "Checks");
  for (const name of ["Strength", "Wisdom", "Charisma"]) {
    await page.locator(".cf-grp .nm2").getByText(name, { exact: true }).first().tap();
    // The open tooltip's left and right edges, once one is showing.
    const edges = () =>
      page.evaluate(() => {
        const r = [...document.querySelectorAll(".tip")]
          .map((t) => t.getBoundingClientRect())
          .find((b) => b.width > 0);
        return r ? [Math.round(r.left), Math.round(r.right)] : null;
      });
    await expect.poll(edges, { message: `${name} tooltip is shown` }).not.toBeNull();
    const [left, right] = await edges();
    expect(left, `${name} tooltip left edge`).toBeGreaterThanOrEqual(0);
    expect(right, `${name} tooltip right edge`).toBeLessThanOrEqual(390);
    await page.evaluate(() => document.activeElement.blur());
  }
});

test("desktop: a hero card shows its class icon and keeps its buttons on one row", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await startHero(page);
  await page.goto("./");
  const card = page.locator(".char-card").first();
  await expect(card.locator("img.char-classic")).toBeVisible();
  const mids = await card
    .locator(".char-actions > *")
    .evaluateAll((els) => els.map((e) => Math.round(e.getBoundingClientRect().top + e.getBoundingClientRect().height / 2)));
  expect(Math.max(...mids) - Math.min(...mids)).toBeLessThan(6);
});

test("the sheet's Rest menu offers a short and a long rest", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await page.getByRole("button", { name: "Take a short or long rest" }).click();
  await expect(page.getByRole("menuitem", { name: /Short rest/ })).toBeVisible();
  await page.getByRole("menuitem", { name: /Long rest/ }).click();
  await expect(page.getByRole("menuitem", { name: /Long rest/ })).toHaveCount(0);
});

test("conditions list opens and closes with a clearly named toggle", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  const more = page.getByRole("button", { name: /^Show \d+ more/ });
  await more.click();
  await expect(page.getByRole("button", { name: "+ Petrified" })).toBeVisible();
  await page.getByRole("button", { name: /^Show fewer/ }).click();
  await expect(page.getByRole("button", { name: "+ Petrified" })).toHaveCount(0);
  await expect(more).toBeVisible();
});

test("Actions are split into Attack, Bonus action and Reaction, and All actions expands the full list", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const id = await startHero(page, "Champion Fighter");
  await go(page, `#/sheet/${id}`);
  expect(await page.locator(".cf-colact .cf-sechd h3").allInnerTexts()).toEqual(["Attack", "Bonus action", "Reaction"]);
  await expect(page.locator(".act-bonus")).toContainText("Second Wind");
  await expect(page.locator(".act-reaction")).toContainText("Opportunity attack");
  const all = page.locator(".cf-other");
  await expect(all.locator("summary")).toContainText("Other actions: Dash, Dodge, Disengage, Help, Hide");
  await expect(all.getByText("Grapple", { exact: true })).toBeHidden();
  await all.getByText("All actions").click();
  for (const a of ["Attack", "Grapple", "Shove", "Dash", "Disengage", "Dodge", "Help", "Hide", "Ready", "Search", "Use an Object"])
    await expect(all.getByText(a, { exact: true })).toBeVisible();
});

test("tooltips are readable in dark mode", async ({ browser }) => {
  const page = await (await browser.newContext({ colorScheme: "dark", viewport: { width: 1280, height: 800 } })).newPage();
  const id = await startHero(page, "Champion Fighter");
  await go(page, `#/sheet/${id}`);
  await page.locator(".act-action .cf-sechd .term-btn").hover();
  const [bg, fg] = await page.locator(".act-action .cf-sechd .tip").evaluate((t) => {
    const cs = getComputedStyle(t);
    return [cs.backgroundColor, getComputedStyle(t.querySelector(".tip-what")).color];
  });
  // Luminance from an rgb() string.
  const lum = (c) => {
    const [r, g, b] = c.match(/\d+(\.\d+)?/g).slice(0, 3).map((v) => {
      v /= 255;
      return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const [hi, lo] = [lum(fg), lum(bg)].sort((a, b) => b - a);
  expect((hi + 0.05) / (lo + 0.05)).toBeGreaterThan(4.5);
});

test("the sheet lists all 18 skills grouped by ability, with a legend", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const id = await startHero(page);
  await page.evaluate(() => localStorage.setItem("cfp.skillFilter", "trained"));
  await go(page, `#/sheet/${id}`);
  await expect(page.getByRole("radiogroup", { name: "Which skills to show" })).toHaveCount(0);
  const visible = await page.locator(".cf-colchecks .cf-sk").evaluateAll((els) => els.filter((e) => e.offsetParent).length);
  expect(visible).toBe(18);
  expect(await page.locator(".cf-colchecks .cf-grp .nm2").allInnerTexts()).toEqual(["Strength", "Dexterity", "Constitution", "Intelligence", "Wisdom", "Charisma"]);
  await expect(page.locator(".cf-legend3")).toContainText("proficient");
  await expect(page.locator(".cf-legend3")).toContainText("expertise");
});

test("spell slots toggle by tapping, with no Use 1 / Undo buttons", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  const row = page.locator(".slot-level").first();
  await expect(row.getByRole("button", { name: /Use 1|Undo/ })).toHaveCount(0);
  await expect(row).toContainText("2 left");
  const box = row.locator(".slot-tile").first();
  await box.click();
  await expect(row).toContainText("1 left");
  // Available slots come first; the used one moves to the end, and tapping it undoes.
  await expect(row.locator(".slot-tile").first()).toHaveClass(/open/);
  await expect(row.locator(".slot-tile").last()).toHaveClass(/used/);
  await row.locator(".slot-tile").last().click();
  await expect(row).toContainText("2 left");
});

test("every spell has the same Cast button, on the spell's own line", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await view(page, "Spells");
  const rows = page.locator("#sec-spells .spell-row");
  const n = await rows.count();
  expect(n).toBeGreaterThan(5);
  const info = await rows.evaluateAll((els) =>
    els.map((r) => {
      const b = r.querySelector(".spell-actions button");
      const line = r.querySelector(".spell-line").getBoundingClientRect();
      const br = b?.getBoundingClientRect();
      return { name: r.querySelector(".spell-line").innerText.split("\n")[0], text: b?.innerText.trim(), icon: !!b?.querySelector("svg"), sameLine: !!br && br.top < line.bottom && br.bottom > line.top };
    }),
  );
  for (const r of info) {
    expect(r.text, `${r.name} Cast button`).toBe("Cast");
    expect(r.icon, `${r.name} Cast has no icon`).toBe(false);
    expect(r.sameLine, `${r.name} Cast on its line`).toBe(true);
  }
});

test("Notes comes before Personality, which groups traits, ideals, bonds and flaws", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await view(page, "Story");
  const heads = await page.locator(".sheet-story h3").allInnerTexts();
  // The party panel (online profiles are set up on this site) sits between them.
  expect(heads.slice(0, 3)).toEqual(["Notes", "Party", "Personality"]);
  await expect(page.locator(".cf-persona h4")).toHaveText(["Traits", "Ideals", "Bonds", "Flaws"]);
  await expect(page.locator(".cf-colact h2")).toHaveCount(0);
});

test("phone: the dock switches between the sheet's views", async ({ browser }) => {
  const page = await (await browser.newContext({ ...PHONE, viewport: { width: 390, height: 900 } })).newPage();
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  const dock = page.locator(".cf-dock");
  for (const [name, sel] of [
    ["Checks", ".cf-colchecks .cf-plates"],
    ["Spells", "#sec-spells"],
    ["Gear", "#sec-gear"],
    ["Features", "#sec-features"],
    ["Turn", ".cf-colact"],
  ]) {
    await dock.getByRole("tab", { name, exact: true }).click();
    await expect(dock.locator("button.on"), `after tapping ${name}`).toHaveText(new RegExp(name));
    await expect(page.locator(sel).first(), `${name} view`).toBeVisible();
  }
  // Checks on a phone: no ability check buttons in the skill headings, and no empty Constitution group.
  await dock.getByRole("tab", { name: "Checks", exact: true }).click();
  await expect(page.locator(".cf-grpchk:visible")).toHaveCount(0);
  await expect(page.locator(".cf-grp:visible")).toHaveCount(5);
});

test("ability plates roll a check, and Cast a Spell groups spells by what they do", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await startHero(page, "Evocation Wizard");
  await go(page, `#/sheet/${id}`);
  const plate = page.locator(".cf-head .cf-plate[data-ab=int]");
  await expect(plate).toContainText("Key");
  await expect(page.locator(".cf-head .cf-plate em")).toHaveCount(1);
  await plate.click();
  await expect(page.locator(".roll-tray")).toContainText("Intelligence check");
  const cast = page.locator(".cf-cs").first();
  await expect(cast.locator('.cf-sg[data-cat="dmg"]')).toContainText("Fire Bolt");
  await expect(cast.locator('.cf-sg[data-cat="ctl"] .sh')).toContainText("Sleep");
  await expect(cast.locator('.cf-sg[data-cat="ctl"] .rows')).toHaveCount(0);
  await expect(page.locator(".act-reaction")).toContainText("Shield");
  await cast.getByRole("button", { name: "Cast Magic Missile" }).click();
  await cast.locator(".cast-choose").getByRole("button", { name: /1st level/ }).click();
  await expect(page.locator(".cf-res .slot-level").first()).toContainText("1 left");
});

test("short window: the resources column keeps the HP strip and scrolls to Spellcasting", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 1400, height: 620 } });
  const errors = trackErrors(page);
  const id = await startHero(page, "Wizard");
  await go(page, `#/sheet/${id}`);
  await page.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  const hp = page.locator(".cf-colres .cf-hpmini");
  await expect(hp).toBeVisible();
  const trayTop = await page.locator(".roll-tray").evaluate((e) => e.getBoundingClientRect().top);
  const box = () => page.locator(".cf-colres").evaluate((e) => e.getBoundingClientRect().toJSON());
  await expect.poll(async () => (await box()).top).toBeGreaterThan(60);
  expect((await box()).bottom).toBeLessThanOrEqual(trayTop);
  await page.locator(".cf-resscroll").evaluate((e) => (e.scrollTop = e.scrollHeight));
  const sc = await page.locator(".cf-sc").evaluate((e) => e.getBoundingClientRect().toJSON());
  expect(sc.bottom).toBeLessThanOrEqual(trayTop);
  expect((await hp.boundingBox()).y).toBeGreaterThan(60);
  expect(errors).toEqual([]);
  await page.close();
});

test("Concentrating sits in Spellcasting; non-casters see it in Resources only while concentrating", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await expect(page.locator(".cf-sc .cf-conc")).toHaveText("Concentrating on: nothing");
  await expect(page.locator(".cf-res .cf-conc")).toHaveCount(0);
  const fid = await startHero(page, "Fighter");
  await go(page, `#/sheet/${fid}`);
  await expect(page.locator(".cf-conc")).toHaveCount(0);
  await page.evaluate((fid) => {
    const k = "cfpublic.characters.v1";
    const cs = JSON.parse(localStorage.getItem(k));
    const c = cs.find((x) => x.id === fid);
    c.play = { ...(c.play || {}), concentration: "Potion of Growth" };
    localStorage.setItem(k, JSON.stringify(cs));
  }, fid);
  await page.reload();
  await expect(page.locator(".cf-res .cf-conc")).toContainText("Potion of Growth");
});

test("phone: one place for damage and healing, with Temp HP in the pinned strip", async ({ browser }) => {
  const ctx = await browser.newContext(PHONE);
  const page = await ctx.newPage();
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  const visible = async (name) => {
    let n = 0;
    for (const b of await page.getByRole("button", { name, exact: true }).all()) if (await b.isVisible()) n++;
    return n;
  };
  expect(await visible("Damage")).toBe(1);
  expect(await visible("Heal")).toBe(1);
  expect(await visible("Temp HP")).toBe(1);
  await page.locator(".cf-vctl input").fill("4");
  await page.locator(".cf-vctl").getByRole("button", { name: "Temp HP" }).click();
  await expect(page.locator(".cf-vitals .cf-vtemp")).toHaveText(" +4");
  await ctx.close();
});

test("Features and Story are separate views on PC; the phone's Features view also holds the story", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await view(page, "Features");
  await expect(page.locator("#sec-features")).toBeVisible();
  await expect(page.locator(".sheet-story")).toBeHidden();
  await view(page, "Story");
  await expect(page.locator(".sheet-story")).toBeVisible();
  await expect(page.locator("#sec-features")).toHaveCount(0);
  // The Story link beside the name opens the story.
  await view(page, "Turn");
  await page.getByRole("button", { name: "Story ›" }).click();
  await expect(page.locator(".sheet-story")).toBeVisible();
  await page.close();
  const ph = await (await browser.newContext(PHONE)).newPage();
  const pid = await startHero(ph);
  await go(ph, `#/sheet/${pid}`);
  const dock = ph.locator(".cf-dock");
  await expect(dock.getByRole("tab")).toHaveText([/Turn/, /Checks/, /Spells/, /Gear/, /Features/]);
  await dock.getByRole("tab", { name: "Features", exact: true }).click();
  await expect(ph.locator("#sec-features")).toBeVisible();
  await expect(ph.locator(".sheet-story")).toBeVisible();
});

test("Play sheet: tap the portrait to upload one; no rest buttons or second HP strip duplicated", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  await expect(page.locator(".cf-restbar")).toHaveCount(0);
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==",
    "base64",
  );
  await page.locator(".cf-head input[type=file]").setInputFiles({ name: "me.png", mimeType: "image/png", buffer: png });
  await expect(page.locator(".cf-head img.sheet-portrait")).toBeVisible();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("cfpublic.characters.v1"))[0].details.portrait);
  expect(saved).toMatch(/^data:image\//);
  await page.close();
  const ph = await (await browser.newContext(PHONE)).newPage();
  const pid = await startHero(ph);
  await go(ph, `#/sheet/${pid}`);
  await ph.evaluate(() => scrollTo(0, document.documentElement.scrollHeight));
  await expect(ph.locator(".cf-colres .cf-hpmini")).toBeHidden();
});

test("Diviner: Portent keeps the rolled d20s until used or a long rest", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await startHero(page, "Wizard");
  const id = await page.evaluate(() => {
    const k = "cfpublic.characters.v1";
    const cs = JSON.parse(localStorage.getItem(k));
    cs[0].level = 3;
    cs[0].subclassId = "divination";
    localStorage.setItem(k, JSON.stringify(cs));
    return cs[0].id;
  });
  await page.reload();
  await go(page, `#/sheet/${id}`);
  const row = page.locator(".cf-portent");
  await expect(row.locator("input")).toHaveCount(2);
  await row.locator("input").first().fill("17");
  await row.locator("input").first().press("Enter");
  await expect(row.locator(".cf-pd.set b")).toHaveText("17");
  await row.getByRole("button", { name: "Use" }).click();
  await expect(row.locator("input")).toHaveCount(1);
  // Hover text on the resource name comes from the feature.
  await page.locator(".cf-res .cf-resname .term-btn", { hasText: "Portent" }).hover();
  await expect(page.locator(".cf-res .cf-resname .tip").last()).toContainText("roll two d20s");
});

test("quick links jump to sections; the portrait shows no Change label; Arcane Recovery says when it comes back", async ({ browser }) => {
  const ph = await (await browser.newContext(PHONE)).newPage();
  const id = await startHero(ph, "Wizard");
  await go(ph, `#/sheet/${id}`);
  await ph.locator(".cf-dock").getByRole("tab", { name: "Features", exact: true }).click();
  const jump = ph.getByRole("navigation", { name: "Jump to section" });
  await expect(jump.getByRole("button")).toHaveText(["Class features", "Racial traits", "Background", "Notes", "Party", "Personality", "Appearance", "Backstory"]);
  await expect(ph.locator("#sec-f-race h4")).toHaveText("Racial traits");
  await expect(ph.locator("#sec-f-race")).toContainText("Fey Ancestry");
  await expect(ph.locator("#sec-f-bg")).toContainText("Researcher");
  await expect(ph.locator(".cf-dock .ic svg")).toHaveCount(5);
  await jump.getByRole("button", { name: "Backstory" }).click();
  await expect(ph.locator("#sec-back")).toBeInViewport();
  // A portrait that's set shows no label; an empty one still says Add photo.
  await expect(ph.locator(".cf-head .cf-porthint")).toHaveText("Add photo");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==",
    "base64",
  );
  await ph.locator(".cf-head input[type=file]").setInputFiles({ name: "me.png", mimeType: "image/png", buffer: png });
  await expect(ph.locator(".cf-head img.sheet-portrait")).toBeVisible();
  await expect(ph.locator(".cf-porthint")).toHaveCount(0);
  // In Features the header portrait grows.
  await ph.locator(".cf-dock").getByRole("tab", { name: "Features", exact: true }).click();
  expect(await ph.locator(".cf-head img.sheet-portrait").evaluate((e) => e.getBoundingClientRect().width)).toBeGreaterThanOrEqual(120);
  await ph.locator(".cf-dock").getByRole("tab", { name: "Turn", exact: true }).click();
  await expect(ph.locator(".cf-res li", { hasText: "Arcane Recovery" })).toContainText("Once a day, after a short rest");
});

test("PC Features view: quick links only to the feature groups", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await startHero(page, "Wizard");
  await go(page, `#/sheet/${id}`);
  await view(page, "Features");
  const jump = page.getByRole("navigation", { name: "Jump to section" });
  await expect(jump.getByRole("button").filter({ visible: true })).toHaveText(["Class features", "Racial traits", "Background"]);
  await expect(page.locator(".cf-vbar .ic svg")).toHaveCount(5);
});

test("phone: the quick links pin under the HP strip and the section lands below them", async ({ browser }) => {
  const ph = await (await browser.newContext(PHONE)).newPage();
  const id = await startHero(ph, "Wizard");
  await go(ph, `#/sheet/${id}`);
  await ph.locator(".cf-dock").getByRole("tab", { name: "Features", exact: true }).click();
  await ph.getByRole("navigation", { name: "Jump to section" }).getByRole("button", { name: "Racial traits" }).click();
  await ph.waitForTimeout(800);
  const [vb, jt, jb, ht] = await ph.evaluate(() => {
    const r = (s) => document.querySelector(s).getBoundingClientRect();
    return [r(".cf-vitals").bottom, r(".cf-jump").top, r(".cf-jump").bottom, r("#sec-f-race h4").top];
  });
  expect(jt).toBeLessThanOrEqual(vb);
  expect(jb).toBeGreaterThan(vb);
  expect(ht).toBeGreaterThanOrEqual(jb);
});

test("PC Features view: a large portrait sits beside the features and can be changed there", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await startHero(page, "Wizard");
  await go(page, `#/sheet/${id}`);
  await view(page, "Features");
  const card = page.getByRole("complementary", { name: "Portrait" });
  await expect(card).toContainText("Add photo");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4nGP8z8DAwMDAxMDAwMDAAAANHQEDasKb6QAAAABJRU5ErkJggg==",
    "base64",
  );
  await card.locator("input[type=file]").setInputFiles({ name: "me.png", mimeType: "image/png", buffer: png });
  const img = card.locator("img.cf-bigport");
  await expect(img).toBeVisible();
  const [cb, fb] = await page.evaluate(() => [
    document.querySelector(".cf-herocard").getBoundingClientRect(),
    document.querySelector("#sec-features").getBoundingClientRect(),
  ].map((r) => ({ l: r.left, r: r.right, w: r.width })));
  expect(cb.l).toBeGreaterThan(fb.r);
  expect(cb.w).toBeGreaterThanOrEqual(240);
  await expect(page.locator(".cf-head img.sheet-portrait")).toBeVisible();
});

test("portraits are stored at most 600px on their longest side, small enough for the cloud", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await startHero(page);
  await go(page, `#/sheet/${id}`);
  // A noisy 1200×1600 photo-like JPEG, and a transparent noisy PNG (the worst case).
  const make = (type) =>
    page.evaluate((type) => {
      const c = document.createElement("canvas");
      (c.width = 1200), (c.height = 1600);
      const g = c.getContext("2d"), im = g.createImageData(1200, 1600);
      for (let i = 0; i < im.data.length; i += 4) {
        const y = i / 4 / 1200;
        im.data[i] = (y / 6 + Math.random() * 60) | 0;
        im.data[i + 1] = (120 + Math.random() * 60) | 0;
        im.data[i + 2] = (200 - y / 10 + Math.random() * 40) | 0;
        im.data[i + 3] = type === "image/png" ? (128 + Math.random() * 127) | 0 : 255;
      }
      g.putImageData(im, 0, 0);
      return c.toDataURL(type, 0.95).split(",")[1];
    }, type);
  for (const [type, name, noWebp] of [
    ["image/jpeg", "photo.jpg"],
    ["image/png", "cut-out.png"],
    ["image/png", "cut-out-2.png", true],
  ]) {
    // Safari can't write WebP: canvas hands back PNG instead.
    if (noWebp)
      await page.evaluate(() => {
        const orig = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.toDataURL = function (t, q) {
          return orig.call(this, t === "image/webp" ? "image/png" : t, q);
        };
      });
    const buffer = Buffer.from(await make(type), "base64");
    const stored = () =>
      page.evaluate(() => JSON.parse(localStorage.getItem("cfpublic.characters.v1"))[0].details.portrait ?? "");
    const before = await stored();
    await page.locator(".cf-head input[type=file]").setInputFiles({ name, mimeType: type, buffer });
    await expect.poll(stored).not.toBe(before);
    const info = await page.evaluate(async () => {
      const src = JSON.parse(localStorage.getItem("cfpublic.characters.v1"))[0].details.portrait;
      const im = new Image();
      await new Promise((r) => ((im.onload = r), (im.src = src)));
      return { w: im.naturalWidth, h: im.naturalHeight, len: src.length };
    });
    expect(Math.max(info.w, info.h)).toBeLessThanOrEqual(600);
    expect(info.len).toBeLessThanOrEqual(400000);
    if (type === "image/jpeg") expect(info.h).toBe(600);
  }
});

test("max HP can be changed on the Play sheet, and set back to the calculated value", async ({ browser }) => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const id = await startHero(page, "Wizard");
  await go(page, `#/sheet/${id}`);
  const saved = () => page.evaluate(() => JSON.parse(localStorage.getItem("cfpublic.characters.v1"))[0]);
  const edit = page.getByRole("button", { name: "Change maximum HP" }).filter({ visible: true });
  const box = page.getByRole("group", { name: "Change maximum HP" });
  // Nonsense is refused.
  await edit.click();
  await box.locator("input").fill("0");
  await box.getByRole("button", { name: "Save" }).click();
  await expect(box.getByRole("alert")).toContainText("1 to 999");
  // Raising it while at full keeps you at full.
  await box.locator("input").fill("15");
  await box.getByRole("button", { name: "Save" }).click();
  await expect(page.locator(".cf-band .hp-now")).toContainText("15 / 15");
  expect((await saved()).overrides.maxHp).toBe(15);
  expect((await saved()).play.hp).toBe(null);
  // Hurt to 10, then lower the maximum to 6: current HP can't sit above it.
  await page.locator(".cf-band .hp-controls input").fill("5");
  await page.locator(".cf-band .hp-controls").getByRole("button", { name: "Damage" }).click();
  await expect(page.locator(".cf-band .hp-now")).toContainText("10 / 15");
  await edit.click();
  await box.locator("input").fill("6");
  await box.locator("input").press("Enter");
  await expect(page.locator(".cf-band .hp-now")).toContainText("6 / 6");
  // Back to the calculated value: the override goes away.
  await edit.click();
  await box.getByRole("button", { name: /Use calculated \(8\)/ }).click();
  await expect(page.locator(".cf-band .hp-now")).toContainText("/ 8");
  expect((await saved()).overrides.maxHp).toBeUndefined();
  await page.close();
  // Phone: the button sits in the band below the pinned strip.
  const ph = await (await browser.newContext(PHONE)).newPage();
  const pid = await startHero(ph, "Wizard");
  await go(ph, `#/sheet/${pid}`);
  await ph.getByRole("button", { name: "Change maximum HP" }).filter({ visible: true }).click();
  await ph.getByRole("group", { name: "Change maximum HP" }).locator("input").fill("12");
  await ph.getByRole("group", { name: "Change maximum HP" }).getByRole("button", { name: "Save" }).click();
  await expect(ph.locator(".cf-vitals .cf-vhp")).toContainText("12/12");
});

test("level up with rolled HP: type a real die roll, or let the app roll once", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await startHero(page, "Wizard");
  await page.evaluate(() => {
    const k = "cfpublic.characters.v1";
    const cs = JSON.parse(localStorage.getItem(k));
    cs[0].hpMethod = "rolled";
    localStorage.setItem(k, JSON.stringify(cs));
  });
  await page.reload();
  await go(page, `#/sheet/${id}`);
  await page.getByRole("button", { name: /Level up/ }).first().click();
  const dlg = page.getByRole("dialog");
  const finish = dlg.getByRole("button", { name: /^Level up: Wizard/ });
  const box = dlg.getByLabel("Your d6 roll");
  await expect(finish).toBeDisabled();
  // Out of range doesn't count.
  await box.fill("9");
  await expect(finish).toBeDisabled();
  // A real die: 4 + 2 CON = +6.
  await box.fill("4");
  await expect(dlg).toContainText("+6 max HP.");
  await expect(dlg.getByRole("button", { name: /Roll d6 for me/ })).toHaveCount(0);
  await finish.click();
  const c = await page.evaluate(() => JSON.parse(localStorage.getItem("cfpublic.characters.v1"))[0]);
  expect(c.level).toBe(2);
  expect(c.hpRolls[0]).toBe(4);
  // The app's roll fills the box once; there's no reroll button.
  await dlg.getByRole("button", { name: "Later" }).click();
  await page.getByRole("button", { name: /Level up/ }).first().click();
  await dlg.getByRole("button", { name: /Roll d6 for me/ }).click();
  await expect(dlg.getByLabel("Your d6 roll")).toHaveValue(/^[1-6]$/);
  await expect(dlg.getByRole("button", { name: /Roll d6|Reroll/ })).toHaveCount(0);
});

test("rests and 0 HP follow the rules: exhaustion, stable then hit, long rest needs 1 HP", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const id = await startHero(page);
  const K = "cfpublic.characters.v1";
  const setPlay = (play) =>
    page.evaluate(
      ([K, play]) => {
        const cs = JSON.parse(localStorage.getItem(K));
        cs[0].play = { ...cs[0].play, ...play };
        localStorage.setItem(K, JSON.stringify(cs));
      },
      [K, play],
    );
  const play = () => page.evaluate((K) => JSON.parse(localStorage.getItem(K))[0].play, K);
  const longRest = async () => {
    await page.getByRole("button", { name: "Take a short or long rest" }).click();
    await page.getByRole("menuitem", { name: /Long rest/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: /Finish long rest/ }).click();
  };
  // A long rest takes off one level of exhaustion.
  await setPlay({ exhaustion: 2 });
  await page.reload();
  await go(page, `#/sheet/${id}`);
  await longRest();
  await expect.poll(async () => (await play()).exhaustion).toBe(1);
  // Stable at 0 HP, then hit: dying again.
  await setPlay({ hp: 0, deathSaves: { success: 3, fail: 0 } });
  await page.reload();
  await go(page, `#/sheet/${id}`);
  await page.locator(".cf-band .hp-controls input").fill("1");
  await page.locator(".cf-band .hp-controls").getByRole("button", { name: "Damage" }).click();
  await expect.poll(async () => (await play()).deathSaves).toEqual({ success: 0, fail: 1 });
  // At 0 HP a long rest does nothing.
  await longRest();
  const p = await play();
  expect(p.hp).toBe(0);
  expect(p.exhaustion).toBe(1);
});

test("level 20: Rage and Archdruid Wild Shape are unlimited; Sorcerous Restoration on a short rest", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await startHero(page);
  const K = "cfpublic.characters.v1";
  const ids = await page.evaluate((K) => {
    const cs = JSON.parse(localStorage.getItem(K));
    const mk = (cls, sub, extra = {}) => {
      const h = JSON.parse(JSON.stringify(cs[0]));
      Object.assign(h, { id: `t-${cls}`, name: `T ${cls}`, classId: cls, subclassId: sub, level: 20, choices: {}, equipment: {} }, extra);
      h.spells = { cantrips: [], known: [], prepared: [] };
      return h;
    };
    const s = mk("sorcerer", "draconic");
    s.play = { ...s.play, used: { "Sorcery Points": 6 } };
    cs.push(mk("barbarian", "berserker"), mk("druid", "moon"), s);
    localStorage.setItem(K, JSON.stringify(cs));
    return cs.slice(1).map((c) => c.id);
  }, K);
  await page.reload();
  for (const [id, name] of [["t-barbarian", "Rage"], ["t-druid", "Wild Shape"]]) {
    await go(page, `#/sheet/${id}`);
    await expect(page.locator(".cf-res li", { hasText: name })).toContainText("Unlimited");
    await go(page, `#/print/${id}`);
    await expect(page.locator(".pp-res", { hasText: name })).toContainText("Unlimited");
  }
  await go(page, `#/sheet/t-sorcerer`);
  await page.getByRole("button", { name: "Take a short or long rest" }).click();
  await page.getByRole("menuitem", { name: /Short rest/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Finish short rest/ }).click();
  await expect
    .poll(() => page.evaluate((K) => JSON.parse(localStorage.getItem(K)).find((c) => c.id === "t-sorcerer").play.used["Sorcery Points"], K))
    .toBe(2);
  expect(ids).toHaveLength(3);
});

test("Arcane Ward: create once, absorbs damage first, recharges, Projected Ward, gone after a long rest", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await startHero(page, "Wizard");
  const K = "cfpublic.characters.v1";
  await page.evaluate((K) => {
    const cs = JSON.parse(localStorage.getItem(K));
    Object.assign(cs[0], { id: "t-abj", subclassId: "abjuration", level: 6 });
    localStorage.setItem(K, JSON.stringify(cs));
  }, K);
  await page.reload();
  await go(page, "#/sheet/t-abj");
  const play = () => page.evaluate((K) => JSON.parse(localStorage.getItem(K))[0].play ?? {}, K);
  const ward = page.getByRole("group", { name: "Arcane Ward" });
  await expect(ward).toContainText("Not created yet");
  const max = Number((await ward.innerText()).match(/Max (\d+)/)[1]);
  await ward.getByRole("button", { name: "Create ward" }).click();
  await expect.poll(async () => (await play()).ward).toBe(max);
  const dmg = async (n) => {
    await page.locator(".cf-band .hp-controls input").fill(String(n));
    await page.locator(".cf-band .hp-controls").getByRole("button", { name: "Damage" }).click();
  };
  // The ward takes the whole hit; HP stays full.
  await dmg(5);
  await expect.poll(async () => (await play()).ward).toBe(max - 5);
  const full = (await play()).hp;
  await expect(page.locator(".cf-band")).toContainText(`${full}`);
  // More than the ward has: the rest goes to HP, and the ward stays up at 0.
  await dmg(max - 5 + 3);
  await expect.poll(async () => (await play()).ward).toBe(0);
  expect((await play()).hp).toBe(full - 3);
  await expect(ward).toContainText("still up");
  // A 2nd-level abjuration spell restores 4.
  await ward.getByRole("button", { name: /2nd-level abjuration spell/ }).click();
  await expect.poll(async () => (await play()).ward).toBe(4);
  // Projected Ward: damage to an ally comes off the ward, never your HP.
  const hpBefore = (await play()).hp;
  await ward.getByLabel(/Projected Ward/).fill("10");
  await ward.getByRole("button", { name: "Ward takes hit" }).click();
  await expect.poll(async () => (await play()).ward).toBe(0);
  await expect(ward).toContainText("6 left over goes to your ally");
  expect((await play()).hp).toBe(hpBefore);
  // A long rest clears it, ready to create again.
  await page.getByRole("button", { name: "Take a short or long rest" }).click();
  await page.getByRole("menuitem", { name: /Long rest/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: /Finish long rest/ }).click();
  await expect(ward).toContainText("Not created yet");
  await go(page, "#/print/t-abj");
  await expect(page.locator(".pp-res", { hasText: "Arcane Ward HP" })).toContainText(`/ ${max}`);
});

test("Drow Magic and Infernal Legacy: once-per-long-rest spells with no slot", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await startHero(page, "Wizard");
  const K = "cfpublic.characters.v1";
  await page.evaluate((K) => {
    const cs = JSON.parse(localStorage.getItem(K));
    const mk = (id, extra) => {
      const h = JSON.parse(JSON.stringify(cs[0]));
      Object.assign(h, { id, name: id, choices: {}, equipment: {} }, extra);
      h.spells = { cantrips: [], known: [], prepared: [] };
      return h;
    };
    cs.push(
      mk("t-drow", { raceId: "elf", subraceId: "drow", classId: "fighter", subclassId: "champion", level: 5 }),
      mk("t-tief", { raceId: "tiefling", subraceId: null, classId: "fighter", subclassId: "champion", level: 3 }),
    );
    localStorage.setItem(K, JSON.stringify(cs));
  }, K);
  await page.reload();
  const used = (id) =>
    page.evaluate(([K, id]) => JSON.parse(localStorage.getItem(K)).find((c) => c.id === id).play ?? {}, [K, id]);
  // Drow fighter 5: both spells, tracked in Resources, cast from the action cards.
  await go(page, "#/sheet/t-drow");
  await expect(page.locator(".cf-res li", { hasText: "Faerie Fire (Drow Magic)" })).toHaveCount(1);
  await expect(page.locator(".cf-res li", { hasText: "Darkness (Drow Magic)" })).toHaveCount(1);
  const ff = page.locator("#sec-combat .cf-card", { hasText: "Faerie Fire" });
  await expect(ff).toContainText("DEX DC");
  await ff.getByRole("button", { name: /Cast Faerie Fire/ }).click();
  await expect.poll(async () => (await used("t-drow")).used?.["Faerie Fire (Drow Magic)"]).toBe(1);
  expect((await used("t-drow")).concentration).toBe("Faerie Fire");
  await expect(ff).toContainText("Used");
  // Tiefling fighter 3: Hellish Rebuke as a 2nd-level spell (3d10), no Darkness yet.
  await go(page, "#/sheet/t-tief");
  const hr = page.locator("#sec-combat .act-reaction .cf-card", { hasText: "Hellish Rebuke" });
  await expect(hr).toContainText("3d10");
  await expect(page.locator(".cf-res li", { hasText: "Darkness (Infernal Legacy)" })).toHaveCount(0);
  await go(page, "#/print/t-tief");
  await expect(page.locator(".pp-res", { hasText: "Hellish Rebuke (Infernal Legacy)" })).toHaveCount(1);
});

test("printed sheet: Portent has a write-in box per die (2 at wizard 3, 3 at 14), not tick boxes", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await startHero(page, "Wizard");
  const K = "cfpublic.characters.v1";
  for (const [level, n] of [
    [3, 2],
    [14, 3],
  ]) {
    await page.evaluate(
      ([K, level]) => {
        const cs = JSON.parse(localStorage.getItem(K));
        Object.assign(cs[0], { id: "t-div", subclassId: "divination", level });
        localStorage.setItem(K, JSON.stringify(cs));
      },
      [K, level],
    );
    await page.reload();
    await go(page, "#/print/t-div");
    const row = page.locator(".pp-res", { hasText: "Portent dice" });
    await expect(row).toHaveCount(1);
    await expect(row.locator(".pp-writein")).toHaveCount(n);
    await expect(row.locator(".pp-box, .pp-circle")).toHaveCount(0);
    await expect(row).toContainText("long rest");
    await expect(row).toContainText("Write each d20 after a long rest; cross it out when you use it");
    // Big enough to hand-write a two-digit number.
    const box = await row.locator(".pp-writein").first().boundingBox();
    expect(box.width).toBeGreaterThanOrEqual(24);
    expect(box.height).toBeGreaterThanOrEqual(18);
  }
});
