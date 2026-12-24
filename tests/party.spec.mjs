// Party panel, phase 1: start a party, add heroes to it, see them on another device,
// see the same members and log on both, leave. Runs against the same local
// Supabase stand-in as cloud.spec.mjs (skipped without it).
import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { CHARS, storage, view } from "./helpers.mjs";
import { PGRST, DB, device, rpc, sql, offline, uniq, cleanup, useProfile, profileId, heroesOf, join } from "./cloud/helpers.mjs";

test.skip(!PGRST || !DB, "needs the local Supabase stand-in (CF_PGRST, CF_DB_URL, CF_JWT_SECRET)");
test.describe.configure({ timeout: 90_000 });
const parties = [];
test.afterEach(() => {
  parties.length && sql(`delete from cf_parties where name in (${parties.splice(0).map((n) => `'${n}'`).join(",")})`);
  cleanup();
});

const poll = (f) => expect.poll(f, { timeout: 20_000, intervals: [250, 500, 1000] });
const wake = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

// A device using a new profile, with one hero of that name synced online, on its Story view.
async function heroOn(browser, base, heroName) {
  const prof = uniq(base);
  const page = await device(browser, { viewport: { width: 1280, height: 900 } });
  await useProfile(page, prof);
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Champion Fighter" }).click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS)).find((c) => !c.name).id;
  await page.goto(`./#/build/${id}/details`);
  await page.getByLabel(/Character name/).fill(heroName);
  await poll(() => heroesOf(prof).map((h) => h.name)).toEqual([heroName]);
  await page.goto(`./#/sheet/${id}`);
  await view(page, "Story");
  return { page, prof, id, panel: page.locator("#sec-party") };
}

test("the creator invites heroes; both devices see the same members and log; a member leaves; the creator removes one", async ({ browser }) => {
  const a = await heroOn(browser, "pa", "Aria");
  await expect(a.panel.getByText("Aria isn't in a party.")).toBeVisible();
  // There's no way to join a party yourself: only Start a party.
  await expect(a.panel.getByRole("combobox")).toHaveCount(0);
  // The Party quick link leads to the panel.
  await expect(a.page.locator(".cf-jump").getByRole("button", { name: "Party" })).toBeVisible();

  // Bors's player, on another device and profile, has a second hero, Cade.
  const b = await heroOn(browser, "pb", "Bors");
  await rpc("cf_save", { p_profile: profileId(b.prof), p_id: `t-cade-${b.id}`, p_base_rev: 0, p_data: { name: "Cade", level: 2 } });

  const pname = `T-Lanterns-${Math.random().toString(36).slice(2, 6)}`;
  parties.push(pname);
  await a.panel.getByLabel("Start a party").fill(pname);
  await a.panel.getByRole("button", { name: "Start party" }).click();
  await expect(a.panel.getByRole("heading", { name: `Party: ${pname}` })).toBeVisible();
  await expect(a.panel).toContainText("1 of 8 heroes");
  const pid = sql(`select id from cf_parties where name = '${pname}'`);
  expect(sql(`select created_by_profile = '${profileId(a.prof)}' and created_by_hero = '${a.id}' from cf_parties where id = '${pid}'`)).toBe("t");
  const memb = (x) => x.panel.getByRole("list", { name: "Party members" }).getByRole("listitem");
  await expect(memb(a)).toHaveText([/Aria.*\(you\)/]);

  // The creator finds the player's heroes and invites both; the player accepts both.
  await a.panel.getByLabel("Invite a hero").fill(b.prof);
  await a.panel.getByRole("button", { name: "Search" }).click();
  for (const n of ["Bors", "Cade"]) await a.panel.getByRole("button", { name: `Invite ${n}` }).click();
  const msgs = b.page.getByRole("region", { name: "Party messages" });
  await poll(async () => (await wake(b.page), await msgs.getByRole("button", { name: "Accept" }).count())).toBe(2);
  for (const n of ["Bors", "Cade"]) {
    const m = msgs.locator(".cf-ptoast", { hasText: `invites ${n} ` });
    await m.getByRole("button", { name: "Accept" }).click();
    await expect(m).toHaveCount(0);
  }
  await poll(async () => (await wake(a.page), await memb(a).count())).toBe(3);
  await expect(memb(a)).toHaveText([/Aria/, /Bors/, /Cade/]);

  // Bors's device picks up the party on its sync loop: same members, same log, no creator controls.
  await poll(async () => (await wake(b.page), await memb(b).count())).toBe(3);
  await expect(b.panel.getByRole("heading", { name: `Party: ${pname}` })).toBeVisible();
  await expect(b.panel.getByLabel("Invite a hero")).toHaveCount(0);
  await expect(b.panel.getByRole("button", { name: /^Remove / })).toHaveCount(0);
  const logOf = (p) => p.panel.getByRole("list", { name: "Party log" }).getByRole("listitem").allTextContents();
  const lines = (xs) => xs.map((x) => x.replace(/^\S+( [AP]M)?\s/, ""));
  expect(lines(await logOf(b))).toEqual(["Cade joined the party.", "Bors joined the party.", `Aria started the party “${pname}”.`]);
  expect(lines(await logOf(a))).toEqual(lines(await logOf(b)));

  // The creator removes a wrong add.
  a.page.once("dialog", (d) => d.accept());
  await a.panel.getByRole("button", { name: "Remove Cade from the party" }).click();
  await expect(memb(a)).toHaveText([/Aria/, /Bors/]);
  await expect(a.panel.getByRole("list", { name: "Party log" }).getByRole("listitem").first()).toContainText("Aria removed Cade.");

  // Bors's player takes Bors out; the creator sees it in the log.
  b.page.once("dialog", (d) => d.accept());
  await b.panel.getByRole("button", { name: "Leave party" }).click();
  await expect(b.panel.getByText("Bors isn't in a party.")).toBeVisible();
  await a.panel.getByRole("button", { name: "Refresh" }).click();
  await expect(memb(a)).toHaveText([/Aria/]);
  await expect(a.panel.getByRole("list", { name: "Party log" }).getByRole("listitem").first()).toContainText("Bors left the party.");

  // The last one out closes the party: nothing can be added to it any more.
  a.page.once("dialog", (d) => d.accept());
  await a.panel.getByRole("button", { name: "Leave party" }).click();
  await expect(a.panel.getByText("Aria isn't in a party.")).toBeVisible();
  expect(sql(`select deleted_at is not null from cf_parties where id = '${pid}'`)).toBe("t");
  const r = await rpc("cf_party_invite", { p_profile: profileId(a.prof), p_party: pid, p_hero: b.id });
  expect(r.body.message).toBe("cf:no-party");
});

test("the party stays on screen offline, from the copy saved on this device", async ({ browser }) => {
  const a = await heroOn(browser, "po", "Odo");
  const pname = `T-Off-${Math.random().toString(36).slice(2, 6)}`;
  parties.push(pname);
  await a.panel.getByLabel("Start a party").fill(pname);
  await a.panel.getByRole("button", { name: "Start party" }).click();
  await expect(a.panel.getByRole("heading", { name: `Party: ${pname}` })).toBeVisible();
  // The party is saved with the sync state, so a reload offline still has it.
  expect(await a.page.evaluate((id) => JSON.parse(localStorage.getItem("cfp.cloud.v2")).party[id].p.name, a.id)).toBe(pname);
  await offline(a.page, true);
  await view(a.page, "Turn");
  await view(a.page, "Story");
  await expect(a.panel.getByRole("heading", { name: `Party: ${pname}` })).toBeVisible();
  await expect(a.panel.getByRole("list", { name: "Party log" })).toContainText("Odo started the party");
  await a.panel.getByRole("button", { name: "Refresh" }).click();
  await expect(a.panel.getByRole("alert")).toHaveText(/Offline/);
  await offline(a.page, false);
});

test("without a profile the panel says how to start; only the creator invites or removes, only a hero's own profile leaves", async ({ browser }) => {
  const page = await device(browser, { viewport: { width: 1280, height: 900 } });
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Champion Fighter" }).click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS))[0].id;
  await page.goto(`./#/sheet/${id}`);
  await view(page, "Story");
  await expect(page.locator("#sec-party")).toContainText("Pick a profile");

  const ana = uniq("pq"),
    bo = uniq("pr");
  const A = (await rpc("cf_add_profile", { p_name: ana })).body.id,
    B = (await rpc("cf_add_profile", { p_name: bo })).body.id;
  for (const [P, h] of [[A, "t-party-a"], [B, "t-party-b"], [B, "t-party-b2"], [B, "t-party-c"]])
    await rpc("cf_save", { p_profile: P, p_id: h, p_base_rev: 0, p_data: { name: h } });
  const pname = `T-Own-${Math.random().toString(36).slice(2, 6)}`,
    other = `T-Other-${Math.random().toString(36).slice(2, 6)}`;
  parties.push(pname, other);
  const msg = async (fn, args) => (await rpc(fn, args)).body.message;
  // Create: only with your own hero, and only one party per hero.
  expect(await msg("cf_party_create", { p_profile: B, p_hero: "t-party-a", p_name: pname })).toBe("cf:no-hero");
  const p = (await rpc("cf_party_create", { p_profile: A, p_hero: "t-party-a", p_name: pname })).body;
  expect(p.creator_profile).toBe(A);
  expect(await msg("cf_party_create", { p_profile: A, p_hero: "t-party-a", p_name: "Two" })).toBe("cf:in-party");
  // Invite: only the creator's profile. Inviting a member again changes nothing.
  expect(await msg("cf_party_invite", { p_profile: B, p_party: p.id, p_hero: "t-party-b" })).toBe("cf:not-creator");
  expect((await join(A, p.id, B, "t-party-b")).ok).toBe(true);
  expect((await rpc("cf_party_invite", { p_profile: A, p_party: p.id, p_hero: "t-party-b" })).body.invites).toEqual([]);
  const q = (await rpc("cf_party_create", { p_profile: B, p_hero: "t-party-c", p_name: other })).body;
  expect(await msg("cf_party_invite", { p_profile: A, p_party: p.id, p_hero: "no-such-hero" })).toBe("cf:no-hero");
  // The hero list (for older versions of the app) says which party each hero is in.
  const list = (await rpc("cf_party_heroes", {})).body;
  expect(list.find((h) => h.hero === "t-party-c")).toMatchObject({ party: q.id, party_name: other, profile: bo });
  expect(list.find((h) => h.hero === "t-party-b2")).toMatchObject({ party: null, profile: bo });
  // Remove: only the creator's profile. Leave: only the hero's own profile.
  expect((await join(A, p.id, B, "t-party-b2")).ok).toBe(true);
  expect(await msg("cf_party_remove", { p_profile: B, p_party: p.id, p_hero: "t-party-b2" })).toBe("cf:not-creator");
  expect(await msg("cf_party_leave", { p_profile: A, p_hero: "t-party-b" })).toBe("cf:no-hero");
  expect((await rpc("cf_party_remove", { p_profile: A, p_party: p.id, p_hero: "t-party-b2" })).status).toBe(200);
  expect(await msg("cf_party_remove", { p_profile: A, p_party: p.id, p_hero: "t-party-b2" })).toBe("cf:not-member");
  expect((await rpc("cf_party_leave", { p_profile: B, p_hero: "t-party-b" })).body).toBe(true);
  // Each party's log is its own.
  expect((await rpc("cf_party_log", { p_profile: A, p_hero: "t-party-a", p_after: 0 })).body.map((e) => e.kind)).toEqual(["created", "joined", "joined", "removed", "left"]);
  expect((await rpc("cf_party_log", { p_profile: B, p_hero: "t-party-c", p_after: 0 })).body.map((e) => e.kind)).toEqual(["created"]);
});

test("party tables are closed to the website's key; parties, members and log lines are capped", async () => {
  for (const t of ["cf_parties", "cf_party_members", "cf_events", "cf_invites"]) expect((await fetch(`${PGRST}/${t}`)).status, t).toBe(401);
  for (const f of ["cf_event", "cf_party_json", "cf_own_hero", "cf_search", "cf_nudge", "cf_nudge_profile"]) expect((await rpc(f, {})).status, f).not.toBe(200);
  // In a transaction that's rolled back, so other tests don't see it.
  const out = execFileSync("psql", [DB, "-v", "ON_ERROR_STOP=1", "-tAq"], {
    input: `begin;
      delete from cf_events; delete from cf_parties;
      create temp table refused (n int, msg text);
      insert into cf_profiles (id, name) values ('00000000-0000-0000-0000-0000000000c1', 'T-cap-party');
      insert into cf_heroes (id, profile_id, data) select 't-cap-h' || i, '00000000-0000-0000-0000-0000000000c1', '{}' from generate_series(1, 10) i;
      select cf_party_create('00000000-0000-0000-0000-0000000000c1', 't-cap-h1', 'Cap')->>'id' as pid \\gset
      insert into cf_party_members (hero_id, party_id, profile_id) select 't-cap-h' || i, :'pid', '00000000-0000-0000-0000-0000000000c1' from generate_series(2, 8) i;
      do $$ begin perform cf_party_invite('00000000-0000-0000-0000-0000000000c1', (select id from cf_parties where name = 'Cap'), 't-cap-h9');
        exception when others then insert into refused values (1, sqlerrm); end $$;
      -- Fill the party's log to its daily cap: leaving still works, without a line.
      insert into cf_events (party_id, kind) select id, 'note' from cf_parties, generate_series(1, 599);
      select cf_party_leave('00000000-0000-0000-0000-0000000000c1', 't-cap-h8'), (select count(*) from cf_events);
      do $$ begin insert into cf_events (party_id, kind, payload) select id, 'note', jsonb_build_object('x', repeat('a', 9000)) from cf_parties;
        exception when others then insert into refused values (2, split_part(sqlerrm, '"', 4)); end $$;
      insert into cf_profiles (id, name) values ('00000000-0000-0000-0000-0000000000c2', 'T-cap-party-2');
      insert into cf_parties (name, created_by_profile, created_by_hero) select 'f' || i, '00000000-0000-0000-0000-0000000000c2', 'x' from generate_series(2, 200) i;
      do $$ begin perform cf_party_create('00000000-0000-0000-0000-0000000000c1', 't-cap-h10', 'One too many');
        exception when others then insert into refused values (3, sqlerrm); end $$;
      -- Old log lines and long-closed parties go in the nightly prune.
      update cf_events set created_at = now() - interval '31 days';
      update cf_parties set deleted_at = now() - interval '31 days' where name like 'f%';
      select string_agg(msg, ',' order by n) from refused;
      select cf_prune();
      select (select count(*) from cf_events), (select count(*) from cf_parties);
      rollback;`,
    encoding: "utf8",
  });
  expect(out.trim().split("\n").filter(Boolean)).toEqual(["t|600", "cf:party-full,cf_events_payload_check,cf:full", "0|1"]);
});

test("the party log shows a steal only to the thief, and to the target only when caught", async () => {
  const out = execFileSync("psql", [DB, "-v", "ON_ERROR_STOP=1", "-tAq"], {
    input: `begin;
      insert into cf_profiles (id, name) values ('00000000-0000-0000-0000-0000000000d1', 'T-steal');
      insert into cf_heroes (id, profile_id, data) select 't-st-' || x, '00000000-0000-0000-0000-0000000000d1', '{}' from unnest(array['thief','mark','other']) x;
      select cf_party_create('00000000-0000-0000-0000-0000000000d1', 't-st-thief', 'Steal')->>'id' as pid \\gset
      insert into cf_party_members (hero_id, party_id, profile_id) select 't-st-' || x, :'pid', '00000000-0000-0000-0000-0000000000d1' from unnest(array['mark','other']) x;
      insert into cf_events (party_id, from_hero, to_hero, kind, payload)
        select id, 't-st-thief', 't-st-mark', 'steal', '{"caught":false}'::jsonb from cf_parties where name = 'Steal'
        union all select id, 't-st-thief', 't-st-mark', 'steal', '{"caught":true}'::jsonb from cf_parties where name = 'Steal';
      select h, (select count(*) from json_array_elements(cf_party_log('00000000-0000-0000-0000-0000000000d1', h, 0)) e where e->>'kind' = 'steal')
        from unnest(array['t-st-thief','t-st-mark','t-st-other']) h;
      rollback;`,
    encoding: "utf8",
  });
  expect(out.trim().split("\n").filter(Boolean)).toEqual(["t-st-thief|2", "t-st-mark|1", "t-st-other|0"]);
});
