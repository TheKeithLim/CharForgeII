// Party panel, phase 2: healing, temporary HP and items sent between party
// members; Undo; slash commands; Realtime nudges. Runs against the local
// Supabase stand-in (and a Realtime stand-in in tests/cloud/helpers.mjs).
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { CHARS, storage, view } from "./helpers.mjs";
import { PGRST, DB, device, rpc, sql, offline, uniq, cleanup, useProfile, profileId, heroesOf, rtSent, join } from "./cloud/helpers.mjs";

test.skip(!PGRST || !DB, "needs the local Supabase stand-in (CF_PGRST, CF_DB_URL, CF_JWT_SECRET)");
test.describe.configure({ timeout: 120_000 });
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

// A device on a new profile with a starter hero (renamed, synced), on its Turn view.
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
// Another device on the same profile, showing the same hero.
async function sameProfile(browser, x, opts = PC) {
  const page = await device(browser, opts);
  await useProfile(page, x.prof);
  await page.goto(`./#/sheet/${x.id}`);
  return { ...x, page };
}
// A party made by a's hero, with b's hero added (through the RPCs the panel uses).
async function party(a, ...others) {
  const name = `T-P2-${Math.random().toString(36).slice(2, 7)}`;
  parties.push(name);
  const p = (await rpc("cf_party_create", { p_profile: profileId(a.prof), p_hero: a.id, p_name: name })).body;
  for (const o of others) await join(profileId(a.prof), p.id, profileId(o.prof), o.id);
  // Each device learns its hero's party (and joins its Realtime channel) at its
  // next sync, within 30 seconds; don't wait for that here.
  for (const x of [a, ...others]) await wake(x.page);
  await a.page.waitForTimeout(1000);
  return p;
}
// Set a hero's HP on its own device (as taking damage would), once that has the answer
// to its last save: the reload would cut it off, and the edit then loses to that save.
async function setHp(x, hp) {
  await poll(async () => {
    const st = JSON.parse(await x.page.evaluate(() => localStorage.getItem("cfp.cloud.v2")));
    const [rev, was] = JSON.parse(sql(`select json_build_array(rev, data->'play'->'hp') from cf_heroes where id = '${x.id}'`));
    return st.rev[x.id] === rev && ((await hpOf(x)) ?? null) === was;
  }).toBe(true);
  await x.page.evaluate(
    ([k, id, hp]) => {
      const cs = JSON.parse(localStorage.getItem(k));
      const c = cs.find((y) => y.id === id);
      ((c.play.hp = hp), (c.updatedAt = new Date().toISOString()));
      localStorage.setItem(k, JSON.stringify(cs));
    },
    [CHARS, x.id, hp],
  );
  await x.page.reload();
  await poll(() => dbHero(x.id)?.play?.hp).toBe(hp);
}

test("a heal cast at an ally reaches their device in about 2 seconds and applies once, with two of their devices open", async ({ browser }) => {
  const a = await heroOn(browser, "h-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "h-b", "Champion Fighter", "Bors");
  await party(a, b);
  await setHp(b, 2);
  const b2 = await sameProfile(browser, b);
  for (const x of [b, b2]) await poll(async () => (await hero(x.page, b.id))?.play.hp).toBe(2);

  // Mira's Turn view lists Bors; tapping him sends her healing to him.
  await a.page.reload();
  const card = a.page.getByRole("button", { name: /^Bors, 2 of \d+ HP/ });
  await expect(card).toBeVisible();
  await card.click();
  await expect(card).toHaveAttribute("aria-pressed", "true");
  const cast = a.page.getByRole("button", { name: "Cast Cure Wounds at Bors" });
  await expect(cast).toContainText("→ Bors");
  await expect(cast).toHaveAttribute("title", /Or type \/cw bors/);
  // Let both of Bors's devices finish a sync, so they're on the party channel.
  await b.page.waitForTimeout(1500);

  await cast.click();
  await a.page.getByRole("group", { name: "Cast Cure Wounds" }).getByRole("button", { name: /1st level/ }).click();
  const t0 = Date.now();
  await expect(a.page.getByRole("region", { name: "Party messages" })).toContainText(/Sent \d+ HP of healing to Bors \(Cure Wounds\)/);
  // A 1st-level slot is spent.
  await poll(async () => (await hero(a.page, a.id)).play.slotsUsed[0]).toBe(1);

  // One of Bors's devices claims it and shows it; the nudge gets it there without waiting for the 30-second sync.
  const toastOn = (x) => x.page.getByRole("region", { name: "Party messages" }).getByText(/Mira healed Bors for \d+ HP \(Cure Wounds\)/);
  await poll(async () => (await toastOn(b).count()) + (await toastOn(b2).count()), 4000).toBe(1);
  expect(Date.now() - t0).toBeLessThan(4000);
  const ev = JSON.parse(sql(`select json_build_object('status', status, 'amount', payload->'amount') from cf_events where kind = 'heal' and to_hero = '${b.id}'`));
  expect(ev.status).toBe("applied");
  // Healed once: 2 + the roll, on both devices once they've synced, and online.
  const max = Number(sql(`select data->'cfSum'->>'max' from cf_heroes where id = '${b.id}'`));
  const want = 2 + ev.amount >= max ? null : 2 + ev.amount; // null: full
  for (const x of [b, b2]) await poll(async () => (await wake(x.page), (await hero(x.page, b.id)).play.hp)).toBe(want);
  await poll(() => dbHero(b.id).play.hp).toBe(want);
  await b.page.waitForTimeout(1500);
  expect(sql(`select count(*) from cf_events where kind = 'heal' and to_hero = '${b.id}'`)).toBe("1");
  for (const x of [b, b2]) expect((await hero(x.page, b.id)).play.hp).toBe(want);
});

const toasts = (page) => page.getByRole("region", { name: "Party messages" });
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
const hpOf = async (x) => {
  const c = await hero(x.page, x.id);
  return c?.play.hp; // a device just opened may not have the hero yet
};
const events = (to) => JSON.parse(sql(`select coalesce(json_agg(json_build_object('kind', kind, 'status', status, 'settled', settled_at is not null) order by id), '[]') from cf_events where to_hero = '${to}' and kind in ('heal','temp_hp','give')`));

test("the sender's Undo reverses a heal once; it never takes the target below 0 HP", async ({ browser }) => {
  const a = await heroOn(browser, "u-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "u-b", "Champion Fighter", "Bors");
  await party(a, b);
  const max = (await rpc("cf_party_members", { p_profile: profileId(b.prof), p_hero: b.id })).body.members.find((m) => m.hero === b.id).max;
  await setHp(b, max - 3);
  await a.page.reload();
  await b.page.waitForTimeout(1200);
  // /heal with a plain number: 10 HP, but only 3 can be used.
  const out = await cmd(a.page, "/heal bors 10");
  await expect(out).toContainText("Sent 10 HP to Bors.");
  await poll(() => hpOf(b)).toBe(null); // full
  await expect(toasts(b.page)).toContainText("Mira healed Bors for 3 HP.");
  // Bors then drops to 1 HP; Mira undoes her heal: Bors goes to 0, not -2.
  await setHp(b, 1);
  await toasts(a.page).getByText("Sent 10 HP of healing to Bors.").locator("..").getByRole("button", { name: "Undo" }).click();
  await poll(async () => (await wake(b.page), hpOf(b))).toBe(0);
  await expect(toasts(b.page)).toContainText("Mira's healing on Bors was undone.");
  await poll(() => dbHero(b.id).play.hp).toBe(0);
  // Reversed once, however many syncs follow.
  for (let i = 0; i < 3; i++) (await wake(b.page), await b.page.waitForTimeout(400));
  expect(await hpOf(b)).toBe(0);
  expect(events(b.id)).toEqual([{ kind: "heal", status: "undone", settled: true }]);
  // A second Undo is refused.
  await expect(toasts(a.page).getByRole("button", { name: "Undo" })).toHaveCount(0);
});

test("Undo racing the target's apply: a heal undone before it lands never applies; one undone after applies and reverses exactly once", async ({ browser }) => {
  const a = await heroOn(browser, "r-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "r-b", "Champion Fighter", "Bors");
  await party(a, b);
  await setHp(b, 4);
  // Bors's phone is off the network: Mira's heal waits, and she undoes it.
  await offline(b.page, true);
  await a.page.reload();
  await cmd(a.page, "/heal bors 5");
  await poll(() => events(b.id).length).toBe(1);
  await toasts(a.page).getByRole("button", { name: "Undo" }).first().click();
  await poll(() => events(b.id)[0]?.status).toBe("undone");
  await offline(b.page, false);
  await wake(b.page);
  await b.page.waitForTimeout(2000);
  expect(await hpOf(b)).toBe(4);
  // Now one that lands first, on two of Bors's devices at once, then is undone at the same moment both sync.
  const b2 = await sameProfile(browser, b);
  await b2.page.waitForTimeout(1200);
  await cmd(a.page, "/heal bors 5");
  await poll(() => hpOf(b)).toBe(9);
  await Promise.all([
    toasts(a.page).getByText("Sent 5 HP of healing to Bors.").locator("..").getByRole("button", { name: "Undo" }).click(),
    wake(b.page),
    wake(b2.page),
  ]);
  for (const x of [b, b2]) await poll(async () => (await wake(x.page), hpOf(x))).toBe(4);
  await b.page.waitForTimeout(1500);
  for (const x of [b, b2]) expect(await hpOf(x)).toBe(4);
  await poll(() => dbHero(b.id).play.hp).toBe(4);
});

test("the target can undo healing from its toast; temporary HP keeps the higher of old and new", async ({ browser }) => {
  const a = await heroOn(browser, "t-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "t-b", "Champion Fighter", "Bors");
  await party(a, b);
  await setHp(b, 5);
  await a.page.reload();
  await b.page.waitForTimeout(1200);
  await cmd(a.page, "/heal bors 4");
  await poll(() => hpOf(b)).toBe(9);
  await toasts(b.page).getByText("Mira healed Bors for 4 HP.").locator("..").getByRole("button", { name: "Undo" }).click();
  await poll(() => hpOf(b)).toBe(5);
  await expect(toasts(b.page)).toContainText("was undone");
  // Temp HP: 6, then 3 (kept at 6), then 8.
  await cmd(a.page, "/temp bors 6");
  await poll(() => hero(b.page, b.id).then((c) => c.play.temp)).toBe(6);
  await cmd(a.page, "/temp bors 3");
  await expect(toasts(b.page)).toContainText("kept their 6");
  expect((await hero(b.page, b.id)).play.temp).toBe(6);
  await cmd(a.page, "/tmp bors 8"); // closest match for a mistyped command
  await poll(() => hero(b.page, b.id).then((c) => c.play.temp)).toBe(8);
});

// How many of an item a hero has, as its own device's inventory works it out.
// (read from the Give list, which lists the hero's inventory rows with counts).
async function qtyOf(x, name) {
  const p = x.page;
  await view(p, "Turn");
  const card = p.getByRole("list", { name: "Allies (most hurt first)" }).getByRole("button").first();
  (await card.getAttribute("aria-pressed")) === "true" || (await card.click());
  const btn = p.getByRole("button", { name: "Give…" });
  (await btn.getAttribute("aria-expanded")) === "true" || (await btn.click());
  await expect(p.getByLabel(/^Item to give /).locator("option").nth(1)).toBeAttached();
  const opts = await p.getByLabel(/^Item to give /).locator("option").allTextContents();
  await btn.click();
  const row = opts.find((t) => t === name || t.startsWith(name + " ×") || t.startsWith(name + " —"));
  return row ? Number(/ ×(\d+)/.exec(row)?.[1] || 1) : 0;
}
// Inventory row counts on a device, by name.
const gear = (x) =>
  x.page.evaluate(([k, id]) => {
    const c = JSON.parse(localStorage.getItem(k)).find((y) => y.id === id);
    return { custom: (c.play.customItems || []).map((i) => `${i.name}:${i.qty}`), extra: c.extraItems || {}, removed: c.play.removed || {}, out: Object.keys(c.play.cfOut || {}).length };
  }, [CHARS, x.id]);

test("Give: part of a stack goes on its way; Accept moves it once; Decline and the 24-hour expiry bring it back", async ({ browser }) => {
  const a = await heroOn(browser, "g-a", "Champion Fighter", "Bors");
  const b = await heroOn(browser, "g-b", "Life Cleric", "Mira");
  await party(a, b);
  // Bors carries a stack of torches (as the Gear list's + would give him).
  await a.page.evaluate(
    ([k, id]) => {
      const cs = JSON.parse(localStorage.getItem(k));
      const c = cs.find((y) => y.id === id);
      ((c.extraItems = { ...(c.extraItems || {}), torch: 4 }), (c.updatedAt = new Date().toISOString()));
      localStorage.setItem(k, JSON.stringify(cs));
    },
    [CHARS, a.id],
  );
  await a.page.reload();
  await b.page.waitForTimeout(1200);
  await a.page.getByRole("button", { name: /^Mira, / }).click();
  const pick = a.page.getByLabel("Item to give Mira");
  const name = "Torch",
    have = await qtyOf(a, name);
  expect(have).toBeGreaterThan(2);
  const miraHad = await qtyOf(b, name);
  await a.page.getByRole("button", { name: "Give…" }).click();
  const val = "torch";
  await pick.selectOption(val);
  await a.page.getByLabel("How many").fill("2");
  a.page.once("dialog", (d) => d.accept());
  await a.page.getByRole("button", { name: "Give to Mira" }).click();
  // It leaves Bors's gear at once and shows as on its way.
  await expect(pick).toHaveCount(0);
  expect(await qtyOf(a, name)).toBe(have - 2);
  await view(a.page, "Gear");
  await expect(a.page.getByRole("list", { name: "Items on their way" })).toContainText(`${name} ×2 → Mira`);
  // Mira accepts.
  const offer = toasts(b.page).getByText(`Bors wants to give Mira ${name} ×2.`).locator("..");
  await expect(offer).toBeVisible({ timeout: 5000 });
  await offer.getByRole("button", { name: "Accept" }).click();
  await expect(offer).toHaveCount(0);
  await poll(async () => (await wake(a.page), (await gear(a)).out)).toBe(0);
  await expect(a.page.getByRole("list", { name: "Items on their way" })).toHaveCount(0);
  await expect(toasts(a.page)).toContainText(`Mira accepted ${name} ×2 from Bors.`);
  // Exactly 2 more on Mira, 2 fewer on Bors, after any number of syncs.
  for (let i = 0; i < 2; i++) (await wake(a.page), await wake(b.page), await a.page.waitForTimeout(500));
  expect(await qtyOf(a, name)).toBe(have - 2);
  expect(await qtyOf(b, name)).toBe(miraHad + 2);
  expect(events(b.id).map((e) => e.status)).toEqual(["applied"]);

  // Decline: the rest of the stack comes back.
  a.page.once("dialog", (d) => d.accept());
  await cmd(a.page, `/give mira ${name.toLowerCase()} 1`);
  const before = await gear(a);
  expect(before.out).toBe(1);
  const offer2 = toasts(b.page).getByText(`Bors wants to give Mira ${name}.`).locator("..");
  await offer2.getByRole("button", { name: "Decline" }).click();
  await poll(async () => (await wake(a.page), (await gear(a)).out)).toBe(0);
  await expect(toasts(a.page)).toContainText(`${name} came back to Bors: Mira declined it.`);

  // Expiry: an offer left for 24 hours comes back too (and can't be accepted).
  a.page.once("dialog", (d) => d.accept());
  await cmd(a.page, `/give mira ${name.toLowerCase()} 1`);
  await poll(() => events(b.id).filter((e) => e.status === "pending").length).toBe(1);
  sql(`update cf_events set created_at = now() - interval '25 hours' where to_hero = '${b.id}' and status = 'pending'`);
  await wake(a.page);
  await poll(async () => (await wake(a.page), (await gear(a)).out)).toBe(0);
  await expect(toasts(a.page)).toContainText("didn't take it within 24 hours");
  await wake(b.page);
  await expect(toasts(b.page).getByText(`Bors wants to give Mira ${name}.`)).toHaveCount(0, { timeout: 5000 });
  expect(events(b.id).map((e) => e.status)).toEqual(["applied", "declined", "expired"]);
  expect(events(b.id).every((e) => e.settled)).toBe(true);
});

test("Give a custom item: it moves whole, arrives unequipped, and never duplicates", async ({ browser }) => {
  const a = await heroOn(browser, "c-a", "Champion Fighter", "Bors");
  const b = await heroOn(browser, "c-b", "Life Cleric", "Mira");
  await party(a, b);
  await a.page.evaluate(
    ([k, id]) => {
      const cs = JSON.parse(localStorage.getItem(k));
      const c = cs.find((y) => y.id === id);
      c.play.customItems = [{ id: "ring1", name: "Ring of Warmth", qty: 1, kind: "gear", weight: 0, notes: "Resist cold." }];
      c.updatedAt = new Date().toISOString();
      localStorage.setItem(k, JSON.stringify(cs));
    },
    [CHARS, a.id],
  );
  await a.page.reload();
  await b.page.waitForTimeout(1200);
  a.page.once("dialog", (d) => d.accept());
  await cmd(a.page, "/give mira ring");
  await poll(async () => (await gear(a)).custom).toEqual([]);
  const offer = toasts(b.page).getByText("Bors wants to give Mira Ring of Warmth.").locator("..");
  await offer.getByRole("button", { name: "Accept" }).click();
  await poll(async () => (await gear(b)).custom).toEqual(["Ring of Warmth:1"]);
  const ring = (await hero(b.page, b.id)).play.customItems[0];
  expect(ring.notes).toBe("Resist cold.");
  expect((await hero(b.page, b.id)).play.unequipped["cx-" + ring.id]).toBe(true);
  for (let i = 0; i < 3; i++) (await wake(a.page), await wake(b.page), await a.page.waitForTimeout(400));
  expect((await gear(b)).custom).toEqual(["Ring of Warmth:1"]);
  expect((await gear(a)).custom).toEqual([]);
  expect((await gear(a)).out).toBe(0);
  await poll(() => dbHero(b.id).play.customItems.length).toBe(1);
});

test("offline, a send waits in the queue and goes once, even if the server's answer is lost", async ({ browser }) => {
  const a = await heroOn(browser, "o-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "o-b", "Champion Fighter", "Bors");
  await party(a, b);
  await setHp(b, 3);
  await a.page.reload();
  await expect(a.page.getByRole("list", { name: "Allies (most hurt first)" })).toBeVisible({ timeout: 15_000 });
  await offline(a.page, true);
  await cmd(a.page, "/heal bors 4");
  await a.page.waitForTimeout(800);
  expect(events(b.id)).toEqual([]);
  expect((await storage(a.page, "cfp.cloud.v2")).outbox.length).toBe(1);
  // Survives a reload.
  await a.page.reload({ waitUntil: "commit" }).catch(() => {});
  await offline(a.page, false);
  // The first cf_send reaches the database but its answer is lost on the way back.
  let lost = 0;
  await a.page.route("**/rest/v1/rpc/cf_send", async (r) => {
    if (lost++ === 0) {
      await r.fetch().catch(() => {});
      return r.abort("connectionreset");
    }
    return r.fallback();
  });
  await a.page.goto(`./#/sheet/${a.id}`);
  await poll(() => events(b.id).length).toBe(1);
  await poll(async () => (await wake(a.page), (await storage(a.page, "cfp.cloud.v2")).outbox.length)).toBe(0);
  expect(lost).toBeGreaterThanOrEqual(2);
  await poll(async () => (await wake(b.page), hpOf(b))).toBe(7);
  await b.page.waitForTimeout(1000);
  expect(events(b.id).length).toBe(1);
  expect(await hpOf(b)).toBe(7);
});

test("slash commands: / opens them, /help lists this hero's commands, Tab completes names, buttons hint at them", async ({ browser }) => {
  const a = await heroOn(browser, "s-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "s-b", "Champion Fighter", "Bors");
  const f = await heroOn(browser, "s-c", "Champion Fighter", "Borin Ash");
  await party(a, b, f);
  await a.page.reload();
  const out = await cmd(a.page, "/help");
  await expect(out.getByRole("status")).toContainText("/hw NAME [slot level] — Cast Healing Word at an ally, e.g. /hw bors");
  await expect(out.getByRole("status")).toContainText("/cw NAME [slot level]");
  await expect(out.getByRole("status")).toContainText("/give NAME ITEM [how many]");
  // Bors's commands: no spells.
  await b.page.reload();
  const out2 = await cmd(b.page, "/help");
  await expect(out2.getByRole("status")).not.toContainText("/hw");
  await expect(out2.getByRole("status")).toContainText("/heal NAME AMOUNT");
  await b.page.keyboard.press("Escape");
  // Typing: / lists commands; Tab completes; names autocomplete.
  const box = out.getByRole("textbox", { name: "Command" });
  await box.fill("/h");
  await expect(out.getByRole("option")).toHaveText([/\/hw/, /\/heal/, /\/help/]);
  await box.press("Tab");
  await expect(box).toHaveValue("/hw ");
  await box.pressSequentially("bor");
  await expect(out.getByRole("option")).toHaveText([/Bors/, /Borin Ash/]);
  await box.fill("/hw ash");
  await expect(out.getByRole("option")).toHaveText([/Borin Ash/]);
  await box.press("Tab");
  await expect(box).toHaveValue("/hw borin ");
  // Enter casts it: spends a slot, sends the roll, remembers the target.
  await box.press("Enter");
  await expect(out.getByRole("status")).toContainText(/Cast Healing Word with a 1st-level slot: \d+ HP to Borin Ash/);
  await poll(async () => (await hero(a.page, a.id)).play.slotsUsed[0]).toBe(1);
  await expect(a.page.getByRole("button", { name: /^Borin Ash, / })).toHaveAttribute("aria-pressed", "true");
  await expect(a.page.getByRole("button", { name: "Cast Healing Word at Borin Ash" })).toHaveAttribute("title", /\/hw borin/);
  // An unknown name says who's in the party.
  await box.fill("/heal zed 3");
  await box.press("Enter");
  await expect(out.getByRole("status")).toContainText("No ally called “zed”. Party: ");
  // Allies sort by HP missing.
  await setHp(b, 1);
  await a.page.reload();
  await expect(a.page.getByRole("list", { name: "Allies (most hurt first)" }).getByRole("button").first()).toHaveAccessibleName(/^Bors, 1 of/);
});

test("phase 1 gaps: when the creator leaves the oldest member runs the party; a deleted hero leaves its party", async ({ browser }) => {
  const a = await heroOn(browser, "l-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "l-b", "Champion Fighter", "Bors");
  const c = await heroOn(browser, "l-c", "Champion Fighter", "Cato");
  const p = await party(a, b, c);
  await view(a.page, "Story");
  a.page.once("dialog", (d) => d.accept());
  await a.page.getByRole("button", { name: "Leave party" }).click();
  await poll(() => sql(`select h.data->>'name' from cf_parties p join cf_heroes h on h.id = p.created_by_hero where p.id = '${p.id}'`)).toBe("Bors");
  await b.page.reload();
  await view(b.page, "Story");
  await expect(b.page.getByLabel("Invite a hero")).toBeVisible();
  await expect(b.page.getByRole("list", { name: "Party log" })).toContainText("Bors now runs the party.");
  // Cato's player deletes Cato: he leaves the party.
  await c.page.goto("./");
  c.page.once("dialog", (d) => d.accept());
  await c.page.getByRole("button", { name: /More for Cato/ }).click();
  await c.page.getByRole("menuitem", { name: "Delete…" }).click();
  await poll(() => sql(`select count(*) from cf_party_members where party_id = '${p.id}'`)).toBe("1");
  await wake(b.page);
  await expect(b.page.getByRole("list", { name: "Party log" })).toContainText("Cato was deleted, so left the party.");
});

// ---- Coins ----
// What a hero has, in copper, as its own device shows it ("You have 12 gp 5 sp").
async function purse(x) {
  const p = x.page;
  await view(p, "Turn");
  const card = p.getByRole("list", { name: "Allies (most hurt first)" }).getByRole("button").first();
  (await card.getAttribute("aria-pressed")) === "true" || (await card.click());
  const btn = p.getByRole("button", { name: "Give coins…" });
  (await btn.getAttribute("aria-expanded")) === "true" || (await btn.click());
  const t = await p.locator(".cf-ally-form").getByText(/^You have /).textContent();
  await btn.click();
  const r = { pp: 1000, gp: 100, ep: 50, sp: 10, cp: 1 };
  return [...t.matchAll(/(\d+) (pp|gp|ep|sp|cp)/g)].reduce((s, [, n, u]) => s + Number(n) * r[u], 0);
}
// Select an ally's card (tapping a selected card deselects it).
async function pickAlly(page, name) {
  const card = page.getByRole("button", { name: new RegExp(`^${name}, `) });
  (await card.getAttribute("aria-pressed")) === "true" || (await card.click());
}
const setCoins = (x, cpAdj) =>
  x.page.evaluate(
    ([k, id, a]) => {
      const cs = JSON.parse(localStorage.getItem(k));
      const c = cs.find((y) => y.id === id);
      ((c.play.coinsAdj = a), (c.updatedAt = new Date().toISOString()));
      localStorage.setItem(k, JSON.stringify(cs));
    },
    [CHARS, x.id, cpAdj],
  );
const gifts = (to) => JSON.parse(sql(`select coalesce(json_agg(json_build_object('status', status, 'settled', settled_at is not null, 'coins', payload->'coins') order by id), '[]') from cf_events where to_hero = '${to}' and kind = 'give'`));

test("Give coins: they leave at once, show on their way, and arrive once even when two of the target's devices accept together", async ({ browser }) => {
  const a = await heroOn(browser, "k-a", "Champion Fighter", "Bors");
  const b = await heroOn(browser, "k-b", "Life Cleric", "Mira");
  await setCoins(a, 2000); // + 20 gp on top of his starting coins
  await a.page.reload();
  await party(a, b);
  const b2 = await sameProfile(browser, b);
  await b2.page.waitForTimeout(1200);
  const aHad = await purse(a),
    bHad = await purse(b);
  // The ally card's Give coins…: 5 gp, confirmed.
  await pickAlly(a.page, "Mira");
  await a.page.getByRole("button", { name: "Give coins…" }).click();
  await a.page.getByLabel("Coins to give Mira").fill("5");
  await a.page.getByLabel("Coin type").selectOption("gp");
  a.page.once("dialog", (d) => (expect(d.message()).toContain("Give 5 gp to Mira?"), d.accept()));
  await a.page.getByRole("button", { name: "Give to Mira" }).click();
  await expect(toasts(a.page)).toContainText("5 gp is on its way to Mira.");
  expect(await purse(a)).toBe(aHad - 500);
  await view(a.page, "Gear");
  await expect(a.page.getByRole("list", { name: "Items on their way" })).toContainText("5 gp → Mira");
  // Both of Mira's devices are offered it; both accept at once.
  const offer = (x) => toasts(x.page).getByText("Bors wants to give Mira 5 gp.").locator("..");
  for (const x of [b, b2]) await expect(offer(x)).toBeVisible({ timeout: 8000 });
  await Promise.all([b, b2].map((x) => offer(x).getByRole("button", { name: "Accept" }).click()));
  for (let i = 0; i < 3; i++) (await wake(a.page), await wake(b.page), await wake(b2.page), await a.page.waitForTimeout(500));
  // Exactly 5 gp more on Mira (on both devices), 5 gp less on Bors.
  await poll(async () => (await wake(b2.page), purse(b2))).toBe(bHad + 500);
  expect(await purse(b)).toBe(bHad + 500);
  await poll(async () => (await wake(a.page), (await gear(a)).out)).toBe(0);
  expect(await purse(a)).toBe(aHad - 500);
  await expect(toasts(a.page)).toContainText("Mira accepted 5 gp from Bors.");
  expect(gifts(b.id)).toEqual([{ status: "applied", settled: true, coins: 500 }]);
  await view(b.page, "Story");
  await expect(b.page.getByRole("list", { name: "Party log" })).toContainText("Bors gave Mira 5 gp.");
});

test("Give coins: Decline and the 24 hours bring them back; no more than you have; the server checks the amount", async ({ browser }) => {
  const a = await heroOn(browser, "kd-a", "Champion Fighter", "Bors");
  const b = await heroOn(browser, "kd-b", "Life Cleric", "Mira");
  await party(a, b);
  const aHad = await purse(a);
  expect(aHad).toBeGreaterThan(30);
  // /give with coins, autocompleting the unit.
  await expect(a.page.getByRole("list", { name: "Allies (most hurt first)" })).toBeVisible();
  await a.page.locator("body").press("/");
  const box = a.page.getByRole("dialog", { name: "Command" }).getByRole("textbox", { name: "Command" });
  await box.fill("/give mira 3 s");
  await expect(a.page.getByRole("dialog", { name: "Command" }).getByRole("option")).toHaveText([/3 sp/]);
  await box.press("Tab");
  await expect(box).toHaveValue("/give mira 3 sp");
  a.page.once("dialog", (d) => d.accept());
  await box.press("Enter");
  expect(await purse(a)).toBe(aHad - 30);
  const offer = toasts(b.page).getByText("Bors wants to give Mira 3 sp.").locator("..");
  await offer.getByRole("button", { name: "Decline" }).click();
  await poll(async () => (await wake(a.page), purse(a))).toBe(aHad);
  await expect(toasts(a.page)).toContainText("3 sp came back to Bors: Mira declined it.");
  // Not answered in 24 hours: back again.
  a.page.once("dialog", (d) => d.accept());
  await cmd(a.page, "/give mira 2cp");
  expect(await purse(a)).toBe(aHad - 2);
  await poll(() => gifts(b.id).filter((e) => e.status === "pending").length).toBe(1);
  sql(`update cf_events set created_at = now() - interval '25 hours' where to_hero = '${b.id}' and status = 'pending'`);
  await poll(async () => (await wake(a.page), purse(a))).toBe(aHad);
  await expect(toasts(a.page)).toContainText("didn't take it within 24 hours");
  expect(gifts(b.id).map((e) => e.status)).toEqual(["declined", "expired"]);
  // More than he has: refused on the device, nothing sent.
  const out = await cmd(a.page, "/give mira 9999 pp");
  await expect(out.getByRole("status")).toContainText("You have only");
  await pickAlly(a.page, "Mira");
  await a.page.getByRole("button", { name: "Give coins…" }).click();
  await a.page.getByLabel("Coins to give Mira").fill("1.5");
  await a.page.getByRole("button", { name: "Give to Mira" }).click();
  await expect(a.page.locator(".cf-ally-form").getByRole("alert")).toContainText("whole number");
  expect(gifts(b.id).length).toBe(2);
  expect(await purse(a)).toBe(aHad);
  // The server takes only whole copper, 1 to 10,000,000, matching the amount typed.
  const send = (payload) =>
    rpc("cf_send", { p_profile: profileId(a.prof), p_from: a.id, p_to: b.id, p_kind: "give", p_payload: payload, p_key: "k" + Math.random().toString(36).slice(2, 12) });
  for (const bad of [
    { coins: 0, n: 0, unit: "cp" },
    { coins: 12.5, n: 12.5, unit: "cp" },
    { coins: 500, n: 4, unit: "gp" },
    { coins: 20000000, n: 20000, unit: "pp" },
    { coins: 100, n: 1, unit: "xp" },
    { coins: "100", n: 1, unit: "gp" },
  ])
    expect((await send(bad)).body?.message, JSON.stringify(bad)).toBe("cf:bad-payload");
  expect((await send({ coins: 100, n: 1, unit: "gp" })).body?.status).toBe("pending");
});

test("Give coins offline: they leave the purse, wait in the queue, and go once", async ({ browser }) => {
  const a = await heroOn(browser, "ko-a", "Champion Fighter", "Bors");
  const b = await heroOn(browser, "ko-b", "Life Cleric", "Mira");
  await party(a, b);
  const aHad = await purse(a),
    bHad = await purse(b);
  await offline(a.page, true);
  a.page.once("dialog", (d) => d.accept());
  await cmd(a.page, "/give mira 1 gp");
  expect(await purse(a)).toBe(aHad - 100);
  await a.page.waitForTimeout(800);
  expect(gifts(b.id)).toEqual([]);
  expect((await storage(a.page, "cfp.cloud.v2")).outbox.length).toBe(1);
  await offline(a.page, false);
  await wake(a.page);
  await poll(() => gifts(b.id).length).toBe(1);
  await poll(async () => (await wake(a.page), (await storage(a.page, "cfp.cloud.v2")).outbox.length)).toBe(0);
  await wake(b.page);
  await toasts(b.page).getByText("Bors wants to give Mira 1 gp.").locator("..").getByRole("button", { name: "Accept" }).click();
  await poll(async () => (await wake(b.page), purse(b))).toBe(bHad + 100);
  await poll(async () => (await wake(a.page), (await gear(a)).out)).toBe(0);
  for (let i = 0; i < 2; i++) (await wake(a.page), await wake(b.page), await a.page.waitForTimeout(500));
  expect(gifts(b.id).length).toBe(1);
  expect(await purse(a)).toBe(aHad - 100);
  expect(await purse(b)).toBe(bHad + 100);
});

test("a heal lost to another device's save at the same moment is applied again, once", async ({ browser }) => {
  const a = await heroOn(browser, "hl-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "hl-b", "Champion Fighter", "Bors");
  await party(a, b);
  await setHp(b, 2);
  const b2 = await sameProfile(browser, b);
  await b2.page.waitForTimeout(1200);
  await a.page.reload();
  await cmd(a.page, "/heal bors 5");
  for (const x of [b, b2]) await poll(async () => (await wake(x.page), hpOf(x))).toBe(7);
  await poll(() => dbHero(b.id).play.hp).toBe(7);
  // Another device saves Bors at that moment from a copy without the heal, and
  // wins: the server's copy is back at 2 HP, with no record of the heal.
  sql(`update cf_heroes set data = jsonb_set(jsonb_set(data, '{play,hp}', '2'), '{play,cfApplied}', '{}'), rev = rev + 1, updated_at = now() where id = '${b.id}'`);
  sql(`update cf_events set saved_at = null where kind = 'heal' and to_hero = '${b.id}'`); // the heal never reached a save
  for (const x of [b, b2]) await poll(async () => (await wake(x.page), hpOf(x))).toBe(2);
  // Once the heal is 20 seconds old, a device puts it back: 7 everywhere, once.
  sql(`update cf_events set applied_at = now() - interval '1 minute' where kind = 'heal' and to_hero = '${b.id}'`);
  for (const x of [b, b2]) await poll(async () => (await wake(x.page), hpOf(x))).toBe(7);
  await poll(() => dbHero(b.id).play.hp).toBe(7);
  for (let i = 0; i < 3; i++) (await wake(b.page), await wake(b2.page), await b.page.waitForTimeout(500));
  for (const x of [b, b2]) expect(await hpOf(x)).toBe(7);
  expect(dbHero(b.id).play.hp).toBe(7);
  // Still one heal event, applied.
  expect(events(b.id)).toEqual([{ kind: "heal", status: "applied", settled: true }]);
});

test("a buff doesn't push a recent heal out of the hero's records, so it isn't applied again", async ({ browser }) => {
  const a = await heroOn(browser, "bt-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "bt-b", "Champion Fighter", "Bors");
  await party(a, b);
  await setHp(b, 2);
  await a.page.reload();
  await cmd(a.page, "/heal bors 5");
  await poll(async () => (await wake(b.page), hpOf(b))).toBe(7);
  await poll(() => dbHero(b.id).play.hp).toBe(7);
  // A busy ten minutes: 40 newer records besides the heal's.
  const heal = sql(`select id from cf_events where kind = 'heal' and to_hero = '${b.id}'`);
  sql(`update cf_heroes set data = jsonb_set(data, '{play,cfApplied}', data->'play'->'cfApplied' ||
        (select jsonb_object_agg((${heal} + 1000 + i)::text, '{"k":"heal","g":0,"at":1}'::jsonb) from generate_series(1, 40) i)),
        rev = rev + 1, updated_at = now() where id = '${b.id}'`);
  const records = async () => Object.keys((await storage(b.page, CHARS)).find((c) => c.id === b.id).play.cfApplied || {});
  await poll(async () => (await wake(b.page), (await records()).length)).toBe(41);
  await cmd(a.page, "/buff bors bless");
  await poll(async () => (await wake(b.page), (await storage(b.page, CHARS)).find((c) => c.id === b.id).play.effects?.length)).toBe(1);
  expect(await records()).toHaveLength(42);
  // Old enough for the lost-heal check to look at: still only healed once.
  sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${heal}`);
  for (let i = 0; i < 4; i++) (await wake(b.page), await b.page.waitForTimeout(600));
  expect(await hpOf(b)).toBe(7);
  expect(dbHero(b.id).play.hp).toBe(7);
});

const healId = (id) => sql(`select id from cf_events where kind = 'heal' and to_hero = '${id}'`);
const saved = (id) => sql(`select saved_at is not null from cf_events where id = ${id}`) === "t";

test("a heal claimed by a device that died is put back by another device, however long after", async ({ browser }) => {
  const a = await heroOn(browser, "sv-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "sv-b", "Champion Fighter", "Bors");
  await party(a, b);
  await setHp(b, 2);
  await poll(() => dbHero(b.id).play.hp).toBe(2);
  await b.page.context().close();
  await a.page.reload();
  await cmd(a.page, "/heal bors 5");
  await poll(() => healId(b.id)).not.toBe("");
  // The device claims the heal, then dies before saving the hero.
  const id = healId(b.id);
  expect((await rpc("cf_resolve", { p_profile: profileId(b.prof), p_event: Number(id), p_action: "apply" })).body.ok).toBe(true);
  sql(`update cf_events set applied_at = now() - interval '3 hours' where id = ${id}`);
  const b2 = await sameProfile(browser, b);
  await poll(async () => (await wake(b2.page), hpOf(b2))).toBe(7);
  await poll(() => dbHero(b.id).play.hp).toBe(7);
  await poll(() => saved(id)).toBe(true);
  for (let i = 0; i < 3; i++) (await wake(b2.page), await b2.page.waitForTimeout(500));
  expect(await hpOf(b2)).toBe(7);
});

test("a heal that was saved is never put back again, even once the hero's record of it is gone", async ({ browser }) => {
  const a = await heroOn(browser, "sr-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "sr-b", "Champion Fighter", "Bors");
  await party(a, b);
  await setHp(b, 2);
  await a.page.reload();
  await cmd(a.page, "/heal bors 5");
  await poll(async () => (await wake(b.page), hpOf(b))).toBe(7);
  await poll(() => dbHero(b.id).play.hp).toBe(7);
  const id = healId(b.id);
  // 120 later records have pushed the heal's out.
  sql(`update cf_heroes set data = jsonb_set(data, '{play,cfApplied}',
        (select jsonb_object_agg((${id} + 1000 + i)::text, '{"k":"heal","g":0,"at":1}'::jsonb) from generate_series(1, 120) i)),
        rev = rev + 1, updated_at = now() where id = '${b.id}'`);
  sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${id}`);
  const records = async () => Object.keys((await storage(b.page, CHARS)).find((c) => c.id === b.id).play.cfApplied);
  await poll(async () => (await wake(b.page), (await records()).length)).toBe(120);
  for (let i = 0; i < 4; i++) (await wake(b.page), await b.page.waitForTimeout(500));
  expect(await hpOf(b)).toBe(7);
  expect(dbHero(b.id).play.hp).toBe(7);
});

test("only a save that wins marks a heal as saved, and only for the hero it was sent to", async ({ browser }) => {
  const a = await heroOn(browser, "sc-a", "Life Cleric", "Mira");
  const b = await heroOn(browser, "sc-b", "Champion Fighter", "Bors");
  await party(a, b);
  await b.page.context().close();
  await a.page.context().close();
  const [pa, pb] = [profileId(a.prof), profileId(b.prof)];
  const id = (await rpc("cf_send", { p_profile: pa, p_from: a.id, p_to: b.id, p_kind: "heal", p_payload: { amount: 5 }, p_key: uniq("key").replace(/[^A-Za-z0-9]/g, "") })).body.id;
  await rpc("cf_resolve", { p_profile: pb, p_event: id, p_action: "apply" });
  const withRecord = (h) => ((h.play.cfApplied = { [id]: { k: "heal", g: 5, at: 1 } }), h);
  const rev = (h) => Number(sql(`select rev from cf_heroes where id = '${h}'`));
  const save = (p, h, base, data) => rpc("cf_save", { p_profile: p, p_id: h, p_base_rev: base, p_data: data });
  // Lost to a newer save: kept in the history, not marked.
  expect((await save(pb, b.id, rev(b.id) - 1, withRecord(dbHero(b.id)))).body.conflict).toBe(true);
  expect(saved(id)).toBe(false);
  // Won, but without the heal in it: not marked.
  expect((await save(pb, b.id, rev(b.id), dbHero(b.id))).body.ok).toBe(true);
  expect(saved(id)).toBe(false);
  // Another hero's save can't mark it.
  expect((await save(pa, a.id, rev(a.id), withRecord(dbHero(a.id)))).body.ok).toBe(true);
  expect(saved(id)).toBe(false);
  expect((await save(pb, b.id, rev(b.id), withRecord(dbHero(b.id)))).body.ok).toBe(true);
  expect(saved(id)).toBe(true);
});
