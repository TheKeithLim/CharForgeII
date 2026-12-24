// Party invites: finding heroes by name, inviting them, accepting or declining,
// switching parties, "Invites off", alerts from the database, and limits.
// Runs against the local Supabase stand-in, like cloud.spec.mjs.
import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { CHARS, PHONE, storage, view, contrastFailures } from "./helpers.mjs";
import { PGRST, DB, CLOUD, device, rpc, sql, uniq, cleanup, useProfile, profileId, heroesOf, rtPump, rtListening, join } from "./cloud/helpers.mjs";

test.skip(!PGRST || !DB, "needs the local Supabase stand-in (CF_PGRST, CF_DB_URL, CF_JWT_SECRET)");
test.describe.configure({ timeout: 120_000 });
const parties = [];
test.afterEach(() => {
  parties.length && sql(`delete from cf_parties where name in (${parties.splice(0).map((n) => `'${n}'`).join(",")})`);
  cleanup();
});
const poll = (f, timeout = 20_000) => expect.poll(f, { timeout, intervals: [200, 400, 800] });
const wake = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const tag = () => Math.random().toString(36).replace(/[^a-z]/g, "").slice(0, 7).padEnd(7, "q");
const PC = { viewport: { width: 1280, height: 900 } };

// Without a browser: a profile with heroes, and a party started by one of them.
async function prof(base, ...names) {
  const name = uniq(base),
    id = (await rpc("cf_add_profile", { p_name: name })).body.id,
    heroes = [];
  for (const n of names) {
    const h = `t-inv-${tag()}${tag()}`;
    await rpc("cf_save", { p_profile: id, p_id: h, p_base_rev: 0, p_data: { name: n, level: 3, classId: "fighter", play: { hp: 5 }, details: { backstory: "secret" } } });
    heroes.push(h);
  }
  return { name, id, heroes, h: heroes[0] };
}
async function start(p, hero = p.h) {
  const name = `T-Inv-${tag()}`;
  parties.push(name);
  return { ...(await rpc("cf_party_create", { p_profile: p.id, p_hero: hero, p_name: name })).body, name };
}
const invite = (p, party, hero) => rpc("cf_party_invite", { p_profile: p.id, p_party: party.id, p_hero: hero });
const invites = async (p) => (await rpc("cf_inbox", { p_profile: p.id })).body.invites;
const answer = (p, id, yes, sw) => rpc("cf_party_answer", { p_profile: p.id, p_invite: id, p_accept: yes, ...(sw ? { p_switch: true } : {}) });
const partyOf = (h) => sql(`select party_id from cf_party_members where hero_id = '${h}'`);
const find = async (p, q) => (await rpc("cf_party_search", { p_profile: p.id, p_query: q })).body;

// With a browser: a device with a named, synced hero, on its Story view.
async function heroOn(browser, base, heroName, opts = PC) {
  const pr = uniq(base);
  const page = await device(browser, opts);
  await useProfile(page, pr);
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Champion Fighter" }).click();
  await page.waitForURL(/#\/build\//);
  const id = (await storage(page, CHARS)).find((c) => !c.name).id;
  await page.goto(`./#/build/${id}/details`);
  await page.getByLabel(/Character name/).fill(heroName);
  await poll(() => heroesOf(pr).map((h) => h.name)).toEqual([heroName]);
  await page.goto(`./#/sheet/${id}`);
  await view(page, opts.isMobile ? "Features" : "Story"); // the phone's name for it
  return { page, id: profileId(pr), name: pr, h: id, panel: page.locator("#sec-party"), msgs: page.getByRole("region", { name: "Party messages" }) };
}

test("search needs 3 letters, takes % and _ as plain text, and gives only names, class and level", async () => {
  const t = tag();
  const a = await prof("sa", "Seeker");
  const b = await prof("sb", `Bors ${t}`, `50%_off ${t}`);
  expect(await find(a, "%%%")).toEqual([]);
  expect(await find(a, "___")).toEqual([]);
  expect(await find(a, " bo ")).toEqual([]);
  expect(await find(a, "b%o")).toEqual([]);
  expect(await find(a, "")).toEqual([]);
  expect(await find(a, `  ORS ${t} `)).toEqual([{ id: b.h, name: `Bors ${t}`, class: "fighter", level: 3, player: b.name }]);
  expect((await find(a, `%_off ${t}`)).map((x) => x.name)).toEqual([`50%_off ${t}`]);
  // The player's name finds their heroes. Deleted ones are never found.
  expect((await find(a, b.name)).length).toBe(2);
  await rpc("cf_save", { p_profile: b.id, p_id: b.h, p_base_rev: 1, p_deleted: true });
  expect(await find(a, `Bors ${t}`)).toEqual([]);
  // At most 20.
  sql(`insert into cf_heroes (id, profile_id, data) select 't-many-${t}-' || i, '${b.id}', jsonb_build_object('name', 'Many ${t}') from generate_series(1, 25) i`);
  expect((await find(a, `Many ${t}`)).length).toBe(20);
  // The same search inside the database finds parties, for later use: id, name and size.
  const p = await start(a);
  expect(JSON.parse(sql(`select cf_search('${p.name}', 'party')`))).toEqual([{ id: p.id, name: p.name, size: 1 }]);
  expect(JSON.parse(sql(`select cf_search('%%%', 'party')`))).toEqual([]);
  expect((await rpc("cf_search", { p_query: "abc", p_kind: "party" })).status).toBe(401);
});

test("search is limited per profile, and needs a profile", async () => {
  const a = await prof("rl", "Seeker"),
    b = await prof("rl2", "Other");
  const res = [];
  for (let i = 0; i < 31; i++) res.push(await rpc("cf_party_search", { p_profile: a.id, p_query: "zzz" }));
  // The minute may turn over once on the way.
  if (res.every((r) => r.status === 200)) for (let i = 0; i < 31; i++) res.push(await rpc("cf_party_search", { p_profile: a.id, p_query: "zzz" }));
  expect(res.find((r) => r.status !== 200).body.message).toBe("cf:rate");
  expect((await rpc("cf_party_search", { p_profile: b.id, p_query: "zzz" })).status).toBe(200);
  expect((await rpc("cf_party_search", { p_profile: "00000000-0000-0000-0000-000000000000", p_query: "zzz" })).body.message).toBe("cf:no-profile");
});

test("an invite: only the creator sends it, only the hero's player answers; declining changes nothing", async () => {
  const a = await prof("ia", "Aria"),
    b = await prof("ib", "Bors"),
    p = await start(a);
  expect((await invite(b, p, b.h)).body.message).toBe("cf:not-creator");
  expect((await invite(a, p, "no-such-hero")).body.message).toBe("cf:no-hero");
  expect((await invite(a, p, b.h)).body.invites).toEqual([{ hero: b.h, name: "Bors", profile: b.name }]);
  expect((await invite(a, p, b.h)).body.invites.length).toBe(1); // again: still one
  const [inv] = await invites(b);
  expect(inv).toMatchObject({ hero: b.h, hero_name: "Bors", party_id: p.id, party: p.name, by: "Aria", player: a.name });
  expect(await invites(a)).toEqual([]);
  expect((await answer(a, inv.id, true)).body.message).toBe("cf:no-invite");
  const before = sql(`select row_to_json(h) from cf_heroes h where id = '${b.h}'`),
    log = sql(`select count(*) from cf_events where party_id = '${p.id}'`);
  expect((await answer(b, inv.id, false)).body).toEqual({ ok: true });
  expect(partyOf(b.h)).toBe("");
  expect(sql(`select row_to_json(h) from cf_heroes h where id = '${b.h}'`)).toBe(before);
  expect(sql(`select count(*) from cf_events where party_id = '${p.id}'`)).toBe(log);
  expect(await invites(b)).toEqual([]);
  expect((await answer(b, inv.id, true)).body.message).toBe("cf:no-invite");
  // Invited again, accepted.
  expect((await join(a.id, p.id, b.id, b.h)).ok).toBe(true);
  expect(partyOf(b.h)).toBe(p.id);
  expect((await rpc("cf_party_log", { p_profile: b.id, p_hero: b.h })).body.map((e) => e.kind)).toEqual(["created", "joined"]);
  // Taken back before it's answered.
  const c = await prof("ic", "Cade");
  await invite(a, p, c.h);
  const [ci] = await invites(c);
  expect((await rpc("cf_party_uninvite", { p_profile: b.id, p_party: p.id, p_hero: c.h })).body.message).toBe("cf:not-creator");
  expect((await rpc("cf_party_uninvite", { p_profile: a.id, p_party: p.id, p_hero: c.h })).body.invites).toEqual([]);
  expect((await answer(c, ci.id, true)).body.message).toBe("cf:no-invite");
});

test("a hero in another party is asked before switching, and only leaves if the new party has room", async () => {
  const a = await prof("wa", "Aria", "Ash"),
    b = await prof("wb", "Bors"),
    p = await start(a),
    q = await start(a, a.heroes[1]);
  await join(a.id, p.id, b.id, b.h);
  await invite(a, q, b.h);
  const [inv] = await invites(b);
  expect((await answer(b, inv.id, true)).body).toEqual({ ok: false, switch: p.name });
  expect(partyOf(b.h)).toBe(p.id);
  sql(`insert into cf_heroes (id, profile_id, data) select 't-fill-${q.name}-' || i, '${a.id}', '{}' from generate_series(1, 7) i;
       insert into cf_party_members (hero_id, party_id, profile_id) select 't-fill-${q.name}-' || i, '${q.id}', '${a.id}' from generate_series(1, 7) i`);
  expect((await answer(b, inv.id, true, true)).body.message).toBe("cf:party-full");
  expect(partyOf(b.h)).toBe(p.id);
  sql(`delete from cf_party_members where hero_id = 't-fill-${q.name}-1'`);
  expect((await answer(b, inv.id, true, true)).body.ok).toBe(true);
  expect(partyOf(b.h)).toBe(q.id);
});

test("two accepts at the same moment can't make 9 members", async () => {
  const a = await prof("ra", "Aria"),
    p = await start(a);
  sql(`insert into cf_heroes (id, profile_id, data) select 't-race-${p.name}-' || i, '${a.id}', '{}' from generate_series(1, 6) i;
       insert into cf_party_members (hero_id, party_id, profile_id) select 't-race-${p.name}-' || i, '${p.id}', '${a.id}' from generate_series(1, 6) i`);
  const b = await prof("rb", "Bors"),
    c = await prof("rc", "Cade");
  for (const x of [b, c]) await invite(a, p, x.h);
  const ids = [(await invites(b))[0].id, (await invites(c))[0].id];
  // The first holds its transaction open for a second after accepting; the second answers meanwhile.
  const psql = (q) => new Promise((res) => execFile("psql", [DB, "-tAq", "-c", q], (e, o, er) => res(o + er)));
  const first = psql(`begin; select cf_party_answer('${b.id}', ${ids[0]}, true); select pg_sleep(1.2); commit`);
  await new Promise((r) => setTimeout(r, 400));
  const second = await answer(c, ids[1], true);
  expect(await first).toContain('"ok" : true');
  expect(second.body.message).toBe("cf:party-full");
  expect(sql(`select count(*) from cf_party_members where party_id = '${p.id}'`)).toBe("8");
});

test("a hero has at most 5 waiting invites; Invites off refuses new ones; they expire after 12 hours", async () => {
  const b = await prof("fb", "Bors");
  for (let i = 0; i < 6; i++) {
    const a = await prof("fa" + i, "Aria"),
      r = await invite(a, await start(a), b.h);
    i < 5 ? expect(r.status).toBe(200) : expect(r.body.message).toBe("cf:invites-full");
  }
  expect((await invites(b)).length).toBe(5);
  sql(`update cf_invites set created_at = now() - interval '13 hours' where hero_id = '${b.h}'`);
  const old = sql(`select min(id) from cf_invites where hero_id = '${b.h}'`);
  expect((await answer(b, Number(old), true)).body.message).toBe("cf:no-invite");
  expect(await invites(b)).toEqual([]);
  const a = await prof("fz", "Aria"),
    p = await start(a);
  expect((await rpc("cf_set_invites", { p_profile: b.id, p_off: true })).body).toBe(true);
  expect((await rpc("cf_inbox", { p_profile: b.id })).body.invites_off).toBe(true);
  expect((await invite(a, p, b.h)).body.message).toBe("cf:invites-off");
  await rpc("cf_set_invites", { p_profile: b.id, p_off: false });
  expect((await invite(a, p, b.h)).status).toBe(200);
});

test("deleting a hero or its profile cancels its invites, and restoring doesn't bring them back", async () => {
  const a = await prof("da", "Aria"),
    b = await prof("db", "Bors", "Bea"),
    p = await start(a);
  for (const h of b.heroes) await invite(a, p, h);
  expect((await invites(b)).length).toBe(2);
  await rpc("cf_save", { p_profile: b.id, p_id: b.heroes[0], p_base_rev: 1, p_deleted: true });
  await rpc("cf_save", { p_profile: b.id, p_id: b.heroes[0], p_base_rev: 2, p_deleted: false });
  expect((await invites(b)).map((i) => i.hero)).toEqual([b.heroes[1]]);
  await rpc("cf_delete_profile", { p_profile: b.id });
  await rpc("cf_restore_profile", { p_profile: b.id });
  expect(await invites(b)).toEqual([]);
});

test("limits are per profile and per party, under a higher site-wide ceiling", async () => {
  expect(JSON.parse(sql("select cf_limits()"))).toMatchObject({
    profiles: 1000, parties: 200, parties_per_profile: 3, events_per_party_day: 600, events_per_day: 10000,
    writes_per_profile_minute: 60, versions_per_profile_day: 40, versions_per_day: 500, portraits: 300, invites_per_hero: 5,
  });
  const a = await prof("la", "A1", "A2", "A3", "A4"),
    b = await prof("lb", "Bors");
  for (const h of a.heroes.slice(0, 3)) await start(a, h);
  expect((await rpc("cf_party_create", { p_profile: a.id, p_hero: a.heroes[3], p_name: "T-Inv-four" })).body.message).toBe("cf:parties-full");
  // One profile's busy minute doesn't stop another's saves.
  const save = (p, h) => rpc("cf_save", { p_profile: p.id, p_id: h, p_base_rev: 0, p_data: {} });
  sql(`insert into cf_rate (key, minute, n) select 'write:${a.id}', date_trunc('minute', now()) + i * interval '1 minute', 60 from generate_series(0, 2) i
       on conflict (key, minute) do update set n = 60`);
  expect((await save(a, a.h)).body.message).toBe("cf:rate");
  expect((await save(b, b.h)).status).toBe(200);
});

test("the creator finds a hero and invites it; an open sheet with no party hears at once; accepting joins", async ({ browser }) => {
  const t = tag();
  const a = await heroOn(browser, "ua", "Aria"),
    b = await heroOn(browser, "ub", `Bors ${t}`);
  await expect(b.panel).toContainText("isn't in a party");
  const topic = "cf-user-" + sql(`select topic from cf_profiles where id = '${b.id}'`);
  await poll(() => rtListening(topic)).toBe(true);

  const pname = `T-Inv-${tag()}`;
  parties.push(pname);
  await a.panel.getByLabel("Start a party").fill(pname);
  await a.panel.getByRole("button", { name: "Start party" }).click();
  await expect(a.panel.getByRole("combobox")).toHaveCount(0);
  await a.panel.getByLabel("Invite a hero").fill("bo");
  await a.panel.getByRole("button", { name: "Search" }).click();
  await expect(a.panel.getByRole("status")).toContainText("at least 3 letters");
  await a.panel.getByLabel("Invite a hero").fill(`bors ${t}`);
  await a.panel.getByLabel("Invite a hero").press("Enter");
  const row = a.panel.getByRole("list", { name: "Heroes found" }).getByRole("listitem");
  await expect(row).toContainText([`Bors ${t}`]);
  await expect(row).toContainText([b.name]);
  await row.getByRole("button", { name: `Invite Bors ${t}` }).click();
  await expect(a.panel.getByRole("list", { name: "Waiting for an answer" })).toContainText(`Bors ${t}`);

  // Only the database's nudge can bring it this fast: no wake, and the sync loop is 30 seconds.
  await poll(() => rtPump(topic)).toBeGreaterThan(0);
  await expect(b.msgs).toContainText(`Aria (${a.name}) invites Bors ${t} to the party “${pname}”`, { timeout: 4000 });
  await b.msgs.getByRole("button", { name: "Accept" }).click();
  await expect(b.panel.getByRole("heading", { name: `Party: ${pname}` })).toBeVisible();
  await expect(b.msgs).toHaveCount(0);
  const atopic = "cf-user-" + sql(`select topic from cf_profiles where id = '${a.id}'`);
  await poll(() => rtPump(atopic)).toBeGreaterThan(0);
  await expect(a.panel.getByRole("list", { name: "Party members" })).toContainText(`Bors ${t}`, { timeout: 5000 });
  await expect(a.panel.getByRole("list", { name: "Waiting for an answer" })).toHaveCount(0);
  // The topic is only ever handed to its own profile.
  const uuid = topic.slice(8);
  for (const r of [await rpc("cf_profiles", {}), await rpc("cf_party_members", { p_profile: a.id, p_hero: a.h }), await rpc("cf_party_search", { p_profile: a.id, p_query: t }), await rpc("cf_inbox", { p_profile: a.id })])
    expect(JSON.stringify(r.body)).not.toContain(uuid);
});

test("accepting while in another party asks first; Cancel keeps the old party", async ({ browser }) => {
  const b = await heroOn(browser, "xb", "Bors"),
    a = await prof("xa", "Aria", "Ash"),
    p = await start(a),
    q = await start(a, a.heroes[1]);
  await join(a.id, p.id, b.id, b.h);
  await invite(a, q, b.h);
  await wake(b.page);
  let asked = "";
  b.page.once("dialog", (d) => ((asked = d.message()), d.dismiss()));
  await b.msgs.getByRole("button", { name: "Accept" }).click();
  await poll(() => asked).toContain(`leave ${p.name}`);
  expect(partyOf(b.h)).toBe(p.id);
  b.page.once("dialog", (d) => d.accept());
  await b.msgs.getByRole("button", { name: "Accept" }).click();
  await poll(() => partyOf(b.h)).toBe(q.id);
  await expect(b.panel.getByRole("heading", { name: `Party: ${q.name}` })).toBeVisible();
});

test("before the database is updated the app still adds heroes the old way", async ({ browser }) => {
  const a = await heroOn(browser, "oa", "Aria");
  const p = await start(a, a.h);
  const calls = [];
  await a.page.route(`${CLOUD}/rest/v1/rpc/*`, async (r) => {
    const fn = r.request().url().split("/").pop();
    calls.push(fn);
    if (fn === "cf_inbox") {
      const res = await r.fetch({ url: `${PGRST}/rpc/cf_inbox` });
      const { invites, invites_off, topic, ...old } = await res.json();
      return r.fulfill({ json: old });
    }
    if (fn === "cf_party_add") return r.fulfill({ json: {} });
    if (/cf_(party_search|party_invite|party_uninvite|party_answer|set_invites)$/.test(fn))
      return r.fulfill({ status: 404, json: { code: "PGRST202", message: "Could not find the function" } });
    return r.fallback();
  });
  const b = await prof("ob", "Bors");
  await a.page.reload();
  await view(a.page, "Story");
  await expect(a.panel.getByRole("heading", { name: `Party: ${p.name}` })).toBeVisible();
  await a.panel.getByLabel("Add a hero").selectOption(b.h);
  await a.panel.getByRole("button", { name: "Add", exact: true }).click();
  await poll(() => calls.includes("cf_party_add")).toBe(true);
  await expect(a.panel.getByLabel("Invite a hero")).toHaveCount(0);
  await a.page.goto("./#/profiles");
  await expect(a.page.getByRole("heading", { name: "All profiles" })).toBeVisible();
  await expect(a.page.getByLabel("Invites off")).toHaveCount(0);
});

test("an app from before invites is told to reload when it adds a hero, and nothing is added", async () => {
  const a = await prof("va", "Aria"),
    b = await prof("vb", "Bors"),
    p = await start(a);
  const r = await rpc("cf_party_add", { p_profile: a.id, p_party: p.id, p_hero: b.h });
  expect(r.status).toBe(400);
  expect(r.body.message).toContain("Reload");
  expect(partyOf(b.h)).toBe("");
  expect((await rpc("cf_party_heroes", {})).status).toBe(200);
});

for (const [name, opts] of [
  ["1440 mouse", { viewport: { width: 1440, height: 900 } }],
  ["1024 touch", { viewport: { width: 1024, height: 768 }, hasTouch: true }],
  ["390 touch", PHONE],
])
  test(`invite screens fit and work at ${name}`, async ({ browser }) => {
    const t = tag();
    const touch = !!opts.hasTouch;
    const press = (l) => (touch ? l.tap() : l.click());
    const a = await heroOn(browser, "za", "Aria", opts),
      long = `Bartholomew of the Very Long Name ${t}`,
      b = await prof("zb", long),
      c = await prof("zc", "Cassia"),
      p = await start(a, a.h),
      q = await start(c);
    const fits = async (what) => {
      expect(await a.page.evaluate(() => document.documentElement.scrollWidth - innerWidth), what).toBeLessThanOrEqual(0);
      expect(await contrastFailures(a.page), what).toEqual([]);
    };
    const big = async (l) => {
      const r = await l.boundingBox();
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.width).toBeLessThanOrEqual(opts.viewport.width);
      touch && expect(r.height).toBeGreaterThanOrEqual(40);
    };
    await wake(a.page);
    await expect(a.panel.getByLabel("Invite a hero")).toBeVisible();
    await a.panel.getByLabel("Invite a hero").fill(t);
    const go = a.panel.getByRole("button", { name: "Search" });
    await big(go);
    await press(go);
    const inv = a.panel.getByRole("button", { name: `Invite ${long}` });
    await big(inv);
    await fits("results");
    await press(inv);
    const take = a.panel.getByRole("button", { name: `Take back the invite to ${long}` });
    await big(take);
    await fits("waiting");
    process.env.CF_SHOTS && (await a.panel.scrollIntoViewIfNeeded(), await a.page.screenshot({ path: `${process.env.CF_SHOTS}/wait-${opts.viewport.width}.png` }));
    await press(take);
    await expect(take).toHaveCount(0);
    // An invite arrives.
    await invite(c, q, a.h);
    await wake(a.page);
    const no = a.msgs.getByRole("button", { name: "Decline" });
    await big(no);
    await big(a.msgs.getByRole("button", { name: "Accept" }));
    await fits("invite");
    process.env.CF_SHOTS && (await a.page.screenshot({ path: `${process.env.CF_SHOTS}/inv-${opts.viewport.width}.png` }));
    await press(no);
    await expect(a.msgs).toHaveCount(0);
    expect(partyOf(a.h)).toBe(p.id);
    // The switch, and the note about being found by name.
    await a.page.goto("./#/profiles");
    await expect(a.page.locator(".cf-sync")).toContainText("can be found by name");
    const off = a.page.getByLabel("Invites off");
    await press(off);
    await poll(() => sql(`select invites_off from cf_profiles where id = '${a.id}'`)).toBe("t");
    await expect(off).toBeChecked();
    await fits("profiles");
    process.env.CF_SHOTS && (await a.page.screenshot({ path: `${process.env.CF_SHOTS}/prof-${opts.viewport.width}.png`, fullPage: false }));
    await press(off);
    await poll(() => sql(`select invites_off from cf_profiles where id = '${a.id}'`)).toBe("f");
  });
