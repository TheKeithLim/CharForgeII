// Party panel, phase 3: buffs and debuffs cast on party members, shown on each
// hero's sheet and party card; ended by either side, by concentration moving
// on, or by rests. Runs against the local Supabase stand-in.
import { test, expect } from "@playwright/test";
import { CHARS, storage, view } from "./helpers.mjs";
import { PGRST, DB, device, rpc, sql, offline, uniq, cleanup, useProfile, profileId, heroesOf, join } from "./cloud/helpers.mjs";

test.skip(!PGRST || !DB, "needs the local Supabase stand-in (CF_PGRST, CF_DB_URL, CF_JWT_SECRET)");
test.describe.configure({ timeout: 150_000 });
const parties = [];
test.afterEach(() => {
  parties.length && sql(`delete from cf_parties where name in (${parties.splice(0).map((n) => `'${n}'`).join(",")})`);
  cleanup();
});

const poll = (f, timeout = 20_000) => expect.poll(f, { timeout, intervals: [200, 400, 800] });
const wake = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const PC = { viewport: { width: 1280, height: 900 } };
const hero = async (page, id) => (await storage(page, CHARS)).find((c) => c.id === id);
const dbHero = (id) => JSON.parse(sql(`select data from cf_heroes where id = '${id}'`) || "null");
const toasts = (page) => page.getByRole("region", { name: "Party messages" });

async function heroOn(browser, base, starter, name, opts = PC) {
  const prof = uniq(base);
  const page = await device(browser, opts);
  await useProfile(page, prof);
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: starter }).click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS)).find((c) => !c.name).id;
  await page.goto(`./#/build/${id}/details`);
  await page.getByLabel(/Character name/).fill(name);
  await poll(() => heroesOf(prof).map((h) => h.name)).toEqual([name]);
  await page.goto(`./#/sheet/${id}`);
  return { page, prof, id };
}
async function sameProfile(browser, x, opts = PC) {
  const page = await device(browser, opts);
  await useProfile(page, x.prof);
  await page.goto(`./#/sheet/${x.id}`);
  return { ...x, page };
}
async function party(a, ...others) {
  const name = `T-P3-${Math.random().toString(36).slice(2, 7)}`;
  parties.push(name);
  const p = (await rpc("cf_party_create", { p_profile: profileId(a.prof), p_hero: a.id, p_name: name })).body;
  for (const o of others) await join(profileId(a.prof), p.id, profileId(o.prof), o.id);
  for (const x of [a, ...others]) await wake(x.page);
  await a.page.waitForTimeout(1000);
  return p;
}
const cmd = async (page, text) => {
  await expect(page.getByRole("list", { name: "Allies (most hurt first)" })).toBeVisible({ timeout: 15_000 });
  const open = page.getByRole("dialog", { name: "Command" });
  (await open.count()) ? await open.getByRole("textbox").focus() : await page.locator("body").press("/");
  const box = page.getByRole("dialog", { name: "Command" }).getByRole("textbox", { name: "Command" });
  await expect(box).toBeFocused();
  await box.fill(text);
  await box.press("Enter");
  return page.getByRole("dialog", { name: "Command" });
};
// The effects on a hero, and the buffs it keeps up, as a device has them.
const fx = async (x, id = x.id) => ((await hero(x.page, id))?.play.effects || []).map((f) => f.name).sort();
const keeps = async (x) =>
  Object.values((await hero(x.page, x.id))?.play.cfKeep || {})
    .map((k) => `${k.name}>${k.toName}`)
    .sort();
const buffs = (to) =>
  JSON.parse(sql(`select coalesce(json_agg(json_build_object('kind', kind, 'status', status) order by id), '[]') from cf_events where to_hero = '${to}' and kind in ('buff','buff_end')`));
const settle = async (...xs) => {
  for (let i = 0; i < 3; i++) for (const x of xs) (await wake(x.page), await x.page.waitForTimeout(300));
};

test("Bless on one ally, then on three heroes: each gets it once (two devices for one), the caster sees what they keep up", async ({ browser }) => {
  const a = await heroOn(browser, "b-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "b-b", "Champion Fighter", "Bors");
  const d = await heroOn(browser, "b-d", "Champion Fighter", "Ash");
  await party(a, b, d);
  const b2 = await sameProfile(browser, b);
  await b2.page.waitForTimeout(1200);
  await a.page.reload();
  // /buff with autocomplete for the spell.
  await expect(a.page.getByRole("list", { name: "Allies (most hurt first)" })).toBeVisible({ timeout: 15_000 });
  await a.page.locator("body").press("/");
  const box = a.page.getByRole("dialog", { name: "Command" }).getByRole("textbox", { name: "Command" });
  await box.fill("/buff bors bl");
  await expect(a.page.getByRole("dialog", { name: "Command" }).getByRole("option").first()).toContainText("Bless");
  await box.press("Tab");
  await expect(box).toHaveValue("/buff bors bless ");
  await box.press("Enter");
  await expect(a.page.getByRole("dialog", { name: "Command" }).getByRole("status")).toContainText("Cast Bless with a 1st-level slot on Bors.");
  await poll(async () => (await hero(a.page, a.id)).play.concentration).toBe("Bless");
  expect((await hero(a.page, a.id)).play.slotsUsed[0]).toBe(1);
  // One of Bors's devices claims it; both end up with Bless once.
  const shown = async () => (await toasts(b.page).getByText(/Mira put Bless on Bors: \+1d4 to attack rolls and saving throws\./).count()) + (await toasts(b2.page).getByText(/Mira put Bless/).count());
  await poll(shown).toBe(1);
  for (const x of [b, b2]) await poll(async () => (await wake(x.page), fx(x))).toEqual(["Bless"]);
  expect(buffs(b.id)).toEqual([{ kind: "buff", status: "applied" }]);
  // Bors's sheet shows it by Conditions; Mira's shows what she keeps up.
  await expect(b.page.getByRole("list", { name: "Buffs and debuffs on you" })).toContainText("Bless: +1d4 to attack rolls and saving throws");
  await expect(b.page.getByRole("list", { name: "Buffs and debuffs on you" })).toContainText("Mira");
  await expect(a.page.getByRole("list", { name: "Buffs you keep up" })).toContainText("Bless on Bors");

  // Now Bless on three: Bors again, Ash and herself. The first casting ends.
  await cmd(a.page, "/buff bors bless ash me");
  await expect(a.page.getByRole("dialog", { name: "Command" }).getByRole("status")).toContainText("on Bors, Ash, you.");
  await poll(async () => (await wake(d.page), fx(d))).toEqual(["Bless"]);
  await poll(() => fx(a)).toEqual(["Bless"]);
  await poll(async () => (await wake(b.page), buffs(b.id).map((e) => `${e.kind}:${e.status}`).sort())).toEqual(["buff:applied", "buff:applied", "buff_end:applied"]);
  await settle(a, b, b2, d);
  for (const x of [b, b2]) await poll(async () => (await wake(x.page), fx(x))).toEqual(["Bless"]);
  expect(await keeps(a)).toEqual(["Bless>Ash", "Bless>Bors"]);
  expect(buffs(d.id)).toEqual([{ kind: "buff", status: "applied" }]);
  expect(Number(sql(`select count(*) from cf_events where from_hero = '${a.id}' and kind = 'buff'`))).toBe(3);
  expect((await hero(a.page, a.id)).play.slotsUsed[0]).toBe(2);
  // Ash's party card (on Bors's device) shows the chip, and Mira concentrating.
  await b.page.reload();
  const ash = b.page.getByRole("button", { name: /^Ash, / });
  await expect(ash).toContainText("Bless");
  await expect(b.page.getByRole("button", { name: /^Mira, / })).toContainText("✦ Bless");
  // The party log reads well.
  await view(b.page, "Story");
  await expect(b.page.getByRole("list", { name: "Party log" })).toContainText("Mira put Bless on Ash.");
});

test("Undo takes a 3-hero cast off everyone; ending it from either side reaches the other", async ({ browser }) => {
  const a = await heroOn(browser, "bu-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "bu-b", "Champion Fighter", "Bors");
  const d = await heroOn(browser, "bu-d", "Champion Fighter", "Ash");
  await party(a, b, d);
  await a.page.reload();
  await cmd(a.page, "/buff bors bless ash me");
  for (const x of [b, d]) await poll(async () => (await wake(x.page), fx(x))).toEqual(["Bless"]);
  await toasts(a.page).getByText("Bless on Bors, Ash, you.").locator("..").getByRole("button", { name: "Undo" }).click();
  for (const x of [b, d]) await poll(async () => (await wake(x.page), fx(x))).toEqual([]);
  expect(await fx(a)).toEqual([]);
  expect(await keeps(a)).toEqual([]);
  await expect(toasts(b.page)).toContainText("Mira's Bless on Bors was undone.");
  await settle(a, b, d);
  expect(await fx(b)).toEqual([]);
  expect(buffs(b.id)).toEqual([{ kind: "buff", status: "undone" }]);

  // Cast again (with the ally card's Buff… form), then Bors taps it off: Mira's list loses him.
  await view(a.page, "Turn");
  await a.page.getByRole("button", { name: /^Bors, / }).click();
  await a.page.getByRole("button", { name: "Buff…" }).click();
  await a.page.getByLabel("Buff for Bors").selectOption({ label: "Bless (1st)" });
  await a.page.getByRole("group", { name: /Also on/ }).getByLabel("Ash").check();
  await a.page.getByRole("button", { name: "Put on 2 heroes" }).click();
  for (const x of [b, d]) await poll(async () => (await wake(x.page), fx(x))).toEqual(["Bless"]);
  await b.page.getByRole("button", { name: "End Bless" }).click();
  expect(await fx(b)).toEqual([]);
  await poll(async () => (await wake(b.page), await wake(a.page), keeps(a))).toEqual(["Bless>Ash"]);
  await expect(toasts(a.page)).toContainText("Bless on Bors ended (ended).");
  // Mira ends it on Ash from her list.
  await a.page.getByRole("button", { name: "End Bless on Ash" }).click();
  await poll(async () => (await wake(a.page), await wake(d.page), fx(d))).toEqual([]);
  await expect(toasts(d.page)).toContainText("Mira's Bless on Ash ended (ended by the caster).");
});

test("dropping concentration ends the buff on every target, including one that was offline", async ({ browser }) => {
  const a = await heroOn(browser, "bc-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "bc-b", "Champion Fighter", "Bors");
  const d = await heroOn(browser, "bc-d", "Champion Fighter", "Ash");
  await party(a, b, d);
  await a.page.reload();
  await cmd(a.page, "/buff bors bless ash");
  for (const x of [b, d]) await poll(async () => (await wake(x.page), fx(x))).toEqual(["Bless"]);
  await offline(d.page, true);
  // Mira ends her concentration (Spellcasting's "End it").
  await view(a.page, "Turn");
  await a.page.keyboard.press("Escape");
  await a.page.getByRole("button", { name: "End it" }).first().click();
  await poll(async () => (await wake(b.page), fx(b))).toEqual([]);
  await expect(toasts(b.page)).toContainText("Mira's Bless on Bors ended (concentration ended).");
  expect(await keeps(a)).toEqual([]);
  // Ash's device was offline: still shows it, and gets the ending once it's back.
  await a.page.waitForTimeout(1500);
  expect(await fx(d)).toEqual(["Bless"]);
  await poll(() => buffs(d.id).map((e) => `${e.kind}:${e.status}`)).toEqual(["buff:applied", "buff_end:pending"]);
  await offline(d.page, false);
  await poll(async () => (await wake(d.page), fx(d))).toEqual([]);
  await poll(() => dbHero(d.id).play.effects).toEqual([]);
  expect(buffs(d.id).map((e) => `${e.kind}:${e.status}`)).toEqual(["buff:applied", "buff_end:applied"]);
});

test("rests: a short rest ends effects of an hour or less, a long rest ends the rest; a debuff on yourself; Aid raises max HP", async ({ browser }) => {
  const a = await heroOn(browser, "br-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "br-b", "Champion Fighter", "Bors");
  await party(a, b);
  const max0 = dbHero(b.id).cfSum.max;
  // Bors adds Bane to himself (from a monster): a debuff chip.
  await b.page.getByRole("button", { name: "+ Buff or debuff" }).click();
  await b.page.getByLabel("Effect to add").selectOption("Bane");
  await b.page.getByRole("button", { name: "Add to me" }).click();
  const mine = b.page.getByRole("list", { name: "Buffs and debuffs on you" });
  await expect(mine.locator(".cf-fx-chip.debuff")).toContainText("▼ Bane: −1d4 to attack rolls and saving throws");
  // And a custom 8-hour buff.
  await b.page.getByRole("button", { name: "+ Buff or debuff" }).click();
  await b.page.getByLabel("Effect name").fill("Potion of Giant Strength");
  await b.page.getByLabel("What it does").fill("Strength 21");
  await b.page.getByLabel("Buff or debuff").selectOption("buff");
  await b.page.getByLabel("Duration").fill("8 hours");
  await b.page.getByRole("button", { name: "Add to me" }).click();
  // Mira's Bless (1 minute) and an Aid at +5 sent straight to the server (she's 1st level).
  await a.page.reload();
  await cmd(a.page, "/buff bors bless");
  await rpc("cf_send", {
    p_profile: profileId(a.prof), p_from: a.id, p_to: b.id, p_kind: "buff",
    p_payload: { name: "Aid", type: "buff", note: "+5", dur: "8 hours", hp: 5, spell: "Aid" }, p_key: "aid" + Math.random().toString(36).slice(2, 10),
  });
  await poll(async () => (await wake(b.page), fx(b))).toEqual(["Aid", "Bane", "Bless", "Potion of Giant Strength"]);
  await poll(() => dbHero(b.id).cfSum.max).toBe(max0 + 5);
  // Short rest: Bane and Bless (a minute) go; the 8-hour ones stay. Mira hears Bless ended.
  await b.page.getByRole("button", { name: "Take a short or long rest" }).click();
  await b.page.getByRole("menuitem", { name: /Short rest/ }).click();
  await b.page.getByRole("dialog").getByRole("button", { name: /Finish short rest/ }).click();
  await poll(() => fx(b)).toEqual(["Aid", "Potion of Giant Strength"]);
  // (Aid was sent without her device, yet it lists it too, from the server.)
  await poll(async () => (await wake(b.page), await wake(a.page), keeps(a))).toEqual(["Aid>Bors"]);
  await expect(toasts(a.page)).toContainText("Bless on Bors ended (short rest).");
  // Long rest: everything; max HP back.
  await b.page.getByRole("button", { name: "Take a short or long rest" }).click();
  await b.page.getByRole("menuitem", { name: /Long rest/ }).click();
  await b.page.getByRole("dialog").getByRole("button", { name: /Finish long rest/ }).click();
  await poll(() => fx(b)).toEqual([]);
  await poll(() => dbHero(b.id).cfSum.max).toBe(max0);
  await poll(async () => (await wake(b.page), await wake(a.page), keeps(a))).toEqual([]);
  await expect(b.page.getByRole("list", { name: "Buffs and debuffs on you" }).locator(".cf-fx-chip")).toHaveCount(0);
});

test("the server checks buff payloads and allows at most 3 heroes per cast", async ({ browser }) => {
  const a = await heroOn(browser, "bs-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "bs-b", "Champion Fighter", "Bors");
  await party(a, b);
  const send = (kind, payload, key = "k" + Math.random().toString(36).slice(2, 12)) =>
    rpc("cf_send", { p_profile: profileId(a.prof), p_from: a.id, p_to: b.id, p_kind: kind, p_payload: payload, p_key: key });
  for (const bad of [
    {},
    { name: "", type: "buff" },
    { name: "x".repeat(41), type: "buff" },
    { name: "Bless", type: "charm" },
    { name: "Bless", type: "buff", note: "x".repeat(161) },
    { name: "Bless", type: "buff", dur: 5 },
    { name: "Bless", type: "buff", conc: "yes" },
    { name: "Aid", type: "buff", hp: 51 },
    { name: "Aid", type: "buff", hp: 2.5 },
    { name: "Shield of Faith", type: "buff", ac: 6 },
  ])
    expect((await send("buff", bad)).body?.message, JSON.stringify(bad)).toBe("cf:bad-payload");
  for (const bad of [{}, { ref: "short" }, { ref: "k".repeat(65) }, { ref: "okokokokok", why: "x".repeat(61) }])
    expect((await send("buff_end", bad)).body?.message, JSON.stringify(bad)).toBe("cf:bad-payload");
  // One cast (one group) reaches at most 3 heroes.
  for (let i = 0; i < 3; i++) expect((await send("buff", { name: "Bless", type: "buff", group: "g12345678" })).body?.status).toBe("pending");
  expect((await send("buff", { name: "Bless", type: "buff", group: "g12345678" })).body?.message).toBe("cf:too-many");
  expect((await send("buff_end", { ref: "abcdefgh12", name: "Bless" })).body?.status).toBe("pending");
  // A buff_end never expires; a buff does.
  sql(`update cf_events set created_at = now() - interval '25 hours' where to_hero = '${b.id}'`);
  sql(`select cf_expire()`);
  expect(buffs(b.id).map((e) => `${e.kind}:${e.status}`)).toEqual(["buff:expired", "buff:expired", "buff:expired", "buff_end:pending"]);
});
