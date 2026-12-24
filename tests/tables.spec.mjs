// DM tables: a DM's map (another site) makes a table, invites heroes, and sends
// damage and healing to the ones whose players joined. The DM's side is played
// here with plain calls to the cf_table_* functions.
// Runs against the local Supabase stand-in, like cloud.spec.mjs.
import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { CHARS, PHONE, storage, view, contrastFailures } from "./helpers.mjs";
import { PGRST, DB, CLOUD, device, rpc, sql, uniq, cleanup, useProfile, profileId, heroesOf, rtPump, rtListening, join as joinParty } from "./cloud/helpers.mjs";

test.skip(!PGRST || !DB, "needs the local Supabase stand-in (CF_PGRST, CF_DB_URL, CF_JWT_SECRET)");
test.describe.configure({ timeout: 120_000 });
const made = { tables: [], parties: [] };
test.afterEach(() => {
  const list = (x) => x.splice(0).map((n) => `'${n}'`).join(",");
  made.tables.length && sql(`delete from cf_tables where name in (${list(made.tables)})`);
  made.parties.length && sql(`delete from cf_parties where name in (${list(made.parties)})`);
  cleanup();
});
const poll = (f, timeout = 20_000) => expect.poll(f, { timeout, intervals: [200, 400, 800] });
const wake = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const tag = () => Math.random().toString(36).replace(/[^a-z]/g, "").slice(0, 7).padEnd(7, "q");
const psql = (q) => new Promise((res) => execFile("psql", [DB, "-tAq", "-c", q], (e, o, er) => res(o + er)));
const PC = { viewport: { width: 1280, height: 900 } };

// Players, without a browser. Each hero has 20 of 30 HP.
const play0 = { hp: 20, temp: 0 };
async function prof(base, ...names) {
  const name = uniq(base),
    id = (await rpc("cf_add_profile", { p_name: name })).body.id,
    heroes = [];
  for (const n of names) {
    const h = `t-tab-${tag()}${tag()}`;
    await rpc("cf_save", { p_profile: id, p_id: h, p_base_rev: 0, p_data: { name: n, level: 3, classId: "fighter", play: play0, cfSum: { max: 30, ac: 16, speed: 30, darkvision: 60 }, details: { backstory: "secret" } } });
    heroes.push(h);
  }
  return { name, id, heroes, h: heroes[0] };
}
async function start(p, hero = p.h) {
  const name = `T-Tab-${tag()}`;
  made.parties.push(name);
  return { ...(await rpc("cf_party_create", { p_profile: p.id, p_hero: hero, p_name: name })).body, name };
}
// The DM.
async function dm() {
  const name = `T-Table-${tag()}`;
  made.tables.push(name);
  const r = (await rpc("cf_table_create", { p_name: name })).body;
  const t = {
    name, key: r?.key, id: r?.table?.id,
    call: async (fn, args = {}) => {
      const x = await rpc("cf_table_" + fn, { p_key: t.key, ...args });
      expect(x.status, JSON.stringify(x.body)).toBe(200); // errors are returned, never raised
      return x.body;
    },
    invite: (heroes, parties = [], room = "DRAGON-1234", ch = "live") => t.call("invite", { p_room: room, p_channel: ch, p_heroes: heroes, p_parties: parties }),
    hp: (hero, kind, amount, key = `ev_${tag()}${tag()}`) => t.call("hp", { p_hero: hero, p_kind: kind, p_amount: amount, p_event_key: key }),
    // on: true or false; end(): the DM ends concentration on a spell.
    cond: (hero, condition, on, key = `ev_${tag()}${tag()}`, more = {}) => t.call("condition", { p_hero: hero, p_condition: condition, p_on: on, p_event_key: key, ...more }),
    end: (hero, spell, key) => t.cond(hero, "concentrating", false, key, { p_spell: spell }),
    read: () => t.call("read"),
  };
  return t;
}
const inbox = async (p) => (await rpc("cf_inbox", { p_profile: p.id })).body;
const tinv = async (p) => (await inbox(p)).table_invites;
const answer = (p, id, yes = true, more = {}) => rpc("cf_table_answer", { p_profile: p.id, p_invite: id, p_accept: yes, ...more });
const atTable = (h) => sql(`select table_id from cf_table_members where hero_id = '${h}'`);
const partyOf = (h) => sql(`select party_id from cf_party_members where hero_id = '${h}'`);
async function sit(t, p, h = p.h, more = {}) {
  await t.invite([h]);
  const inv = (await tinv(p)).find((i) => i.hero === h && i.table_id === t.id);
  const r = await answer(p, inv.id, true, more);
  expect(r.body, JSON.stringify(r.body)).toMatchObject({ ok: true });
}
// What a sheet does with a change: claim it, then save the hero with the result.
const claim = async (p, id, action = "apply") => (await rpc("cf_resolve", { p_profile: p.id, p_event: id, p_action: action })).body;
async function save(p, h, play) {
  const cur = JSON.parse(sql(`select json_build_object('rev', rev, 'data', data) from cf_heroes where id = '${h}'`));
  const r = await rpc("cf_save", { p_profile: p.id, p_id: h, p_base_rev: cur.rev, p_data: { ...cur.data, play: { ...cur.data.play, ...play } } });
  expect(r.body.ok, JSON.stringify(r.body)).toBe(true);
}
const seat = (r, h) => r.heroes.find((x) => x.id === h);
const now = (r, h) => {
  const { hp, temp, ward } = seat(r, h).now;
  return { hp, temp, ward };
};

// ---- The DM's key and calls ----

test("a table's key works, is stored only as a hash, and stops working when replaced", async () => {
  const t = await dm();
  expect(t.id).toBeTruthy();
  expect(t.key.length).toBeGreaterThanOrEqual(40);
  expect(sql(`select row_to_json(x) from cf_tables x where id = '${t.id}'`)).not.toContain(t.key);
  expect(await t.read()).toEqual({ v: 1, table: { id: t.id, name: t.name, room: null, channel: null }, party: null, invites: [], heroes: [], waiting: [], waiting_conditions: [] });
  for (const k of [undefined, null, "", "wrong", t.key + "x", t.id])
    expect((await rpc("cf_table_read", { p_key: k })).body).toEqual({ error: "cf:bad-table" });
  const old = t.key,
    r = await t.call("new_key");
  expect(r.key).not.toBe(old);
  expect(await t.read()).toEqual({ error: "cf:bad-table" });
  t.key = r.key;
  expect((await t.read()).table.id).toBe(t.id);
  for (const n of ["", "   ", "x".repeat(61), null]) expect((await rpc("cf_table_create", { p_name: n })).body).toEqual({ error: "cf:bad-payload" });
  // Every other function takes the key too.
  t.key = "nope";
  for (const [fn, a] of [["search", { p_query: "abc" }], ["invite", { p_room: "ABCD", p_channel: "live", p_heroes: [], p_parties: [] }], ["room", { p_room: "ABCD", p_channel: "live" }],
    ["close_room"], ["new_key"], ["party", { p_name: "x" }], ["remove", { p_hero: "x" }], ["portraits", { p_hashes: [] }], ["hp", { p_hero: "x", p_kind: "damage", p_amount: 1, p_event_key: "12345678" }],
    ["condition", { p_hero: "x", p_condition: "prone", p_on: true, p_event_key: "12345678" }]])
    expect(await t.call(fn, a), fn).toEqual({ error: "cf:bad-table" });
});

test("a table finds heroes and parties by name, and sees only names, class and level", async () => {
  const w = tag(),
    t = await dm(),
    a = await prof("se", `Bors ${w}`),
    p = await start(a);
  expect(await t.call("search", { p_query: `ors ${w}` })).toEqual({ heroes: [{ id: a.h, name: `Bors ${w}`, class: "Fighter", level: 3, player: a.name }], parties: [] });
  expect((await t.call("search", { p_query: p.name })).parties).toEqual([{ id: p.id, name: p.name, size: 1 }]);
  expect(await t.call("search", { p_query: "%%%" })).toEqual({ error: "cf:bad-payload" });
  let last;
  for (let i = 0; i < 64 && !last?.error; i++) last = await t.call("search", { p_query: "zzz" });
  expect(last.error).toBe("cf:rate");
  expect(last.retry_after).toBeGreaterThan(0);
  expect(last.retry_after).toBeLessThanOrEqual(60);
  expect((await t.read()).v).toBe(1); // reads go on
});

// ---- Inviting and joining ----

test("a table can't see or change a hero until its player joins, or after it leaves", async () => {
  const t = await dm(),
    a = await prof("ja", "Bors"),
    b = await prof("jb", "Other");
  sql(`insert into cf_portraits (hash, data) values (encode(sha256('${a.h}'), 'hex'), 'data:image/png;base64,AAAA')`);
  const hash = sql(`select encode(sha256('${a.h}'), 'hex')`);
  sql(`update cf_heroes set data = jsonb_set(data, '{details,portrait}', to_jsonb('cfimg:${hash}'::text)) where id = '${a.h}'`);
  const blind = async (left) => {
    expect((await t.read()).heroes).toEqual([]);
    expect(JSON.stringify(await t.read())).not.toContain(hash);
    expect(await t.call("portraits", { p_hashes: [hash] })).toEqual({});
    expect(await t.hp(a.h, "damage", 5)).toEqual({ error: "cf:not-joined" });
    left || expect(sql(`select count(*) from cf_events where to_hero = '${a.h}'`)).toBe("0");
  };
  await blind();
  expect(await t.invite([a.h, "no-such-hero"])).toEqual({ invited: 1, skipped: [{ id: "no-such-hero", why: "not-found" }] });
  await blind();
  const [inv] = await tinv(a);
  expect(inv).toMatchObject({ hero: a.h, hero_name: "Bors", table_id: t.id, table: t.name, room: "DRAGON-1234", channel: "live" });
  expect(await tinv(b)).toEqual([]);
  expect((await answer(b, inv.id)).body.message).toBe("cf:no-invite"); // only its own player
  expect((await t.read()).invites).toEqual([{ id: inv.id, hero: a.h, party: null, name: "Bors", status: "waiting", expires_at: expect.any(String) }]);
  expect((await answer(a, inv.id)).body.ok).toBe(true);
  const r = await t.read();
  expect(r.invites[0].status).toBe("joined");
  expect(r.heroes).toEqual([{ id: a.h, name: "Bors", portrait: hash, joined_at: expect.any(String), updated_at: expect.any(String), hp: 20, temp: 0, ward: 0, max: 30, ac: 16, speed: 30, darkvision: 60, conditions: [], exhaustion: 0, concentration: null, now: { hp: 20, temp: 0, ward: 0, conditions: [], concentration: null } }]);
  expect(JSON.stringify(r)).not.toContain("secret");
  expect(await t.call("portraits", { p_hashes: [hash, "f".repeat(64)] })).toEqual({ [hash]: "data:image/png;base64,AAAA" });
  expect(await t.invite([a.h])).toEqual({ invited: 0, skipped: [{ id: a.h, why: "joined" }] });
  expect((await inbox(a)).tables).toEqual([{ hero: a.h, id: t.id, name: t.name, room: "DRAGON-1234", channel: "live", joined_at: expect.any(String), party: null, party_name: null }]);
  // Leaving is the player's own: another profile can't do it.
  expect((await rpc("cf_table_leave", { p_profile: b.id, p_hero: a.h })).body.message).toBe("cf:no-hero");
  expect((await rpc("cf_table_leave", { p_profile: a.id, p_hero: a.h })).body).toBe(true);
  await blind(true);
  expect((await inbox(a)).tables).toEqual([]);
  sql(`delete from cf_portraits where hash = '${hash}'`);
});

test("declining, blocking and Invites off: the table can't tell a block from Invites off", async () => {
  const t = await dm(),
    a = await prof("da", "Bors", "Bea");
  await t.invite([a.h]);
  expect((await answer(a, (await tinv(a))[0].id, false)).body).toEqual({ ok: true });
  expect((await t.read()).invites[0].status).toBe("declined");
  expect(atTable(a.h)).toBe("");
  // Declined, so it can be asked again. One line per hero: the new one replaces the old.
  await t.invite([a.h]);
  await t.invite([a.h, a.heroes[1]], [], "GOBLIN-1");
  expect((await t.read()).invites.map((i) => i.status)).toEqual(["waiting", "waiting"]);
  expect((await tinv(a)).map((i) => i.room)).toEqual(["GOBLIN-1", "GOBLIN-1"]); // always the current room
  expect((await rpc("cf_table_block", { p_profile: a.id, p_table: t.id, p_on: true })).body).toBe(true);
  expect(await tinv(a)).toEqual([]);
  expect((await inbox(a)).blocked).toEqual([{ id: t.id, name: t.name }]);
  const no = { invited: 0, skipped: [{ id: a.h, why: "invites-off" }] };
  expect(await t.invite([a.h])).toEqual(no);
  await rpc("cf_table_block", { p_profile: a.id, p_table: t.id, p_on: false });
  expect((await t.invite([a.h])).invited).toBe(1);
  await rpc("cf_set_invites", { p_profile: a.id, p_off: true });
  expect(await t.invite([a.h])).toEqual(no);
});

test("invites end after 12 hours, when the room closes, or after 5 minutes without a read", async () => {
  const t = await dm(),
    a = await prof("ea", "Bors");
  const ended = async () => {
    expect(await tinv(a)).toEqual([]);
    expect((await t.read()).invites[0].status).toBe("expired");
    const id = sql(`select id from cf_table_invites where hero_id = '${a.h}'`);
    expect((await answer(a, Number(id))).body.message).toBe("cf:no-invite");
  };
  await t.invite([a.h]);
  await t.call("close_room");
  await ended();
  expect((await t.read()).table.room).toBe(null);
  await t.invite([a.h]);
  sql(`update cf_table_invites set created_at = now() - interval '13 hours' where hero_id = '${a.h}'`);
  await ended();
  await t.invite([a.h]);
  sql(`update cf_table_invites set created_at = now() - interval '7 minutes' where hero_id = '${a.h}'`);
  expect((await tinv(a)).length).toBe(1); // the DM is still reading
  sql(`update cf_tables set read_at = now() - interval '6 minutes' where id = '${t.id}'`);
  // The DM coming back doesn't bring it back.
  expect((await t.read()).invites[0].status).toBe("expired");
  await ended();
});

test("a hero has at most 5 waiting invites, from tables and parties together", async () => {
  const a = await prof("ca", "Bors"),
    ts = [];
  for (let i = 0; i < 4; i++) (ts.push(await dm()), expect((await ts[i].invite([a.h])).invited).toBe(1));
  const b = await prof("cb", "Aria"),
    p = await start(b),
    inv = (x, y) => rpc("cf_party_invite", { p_profile: x.id, p_party: y.id, p_hero: a.h });
  expect((await inv(b, p)).status).toBe(200);
  const t = await dm();
  expect(await t.invite([a.h])).toEqual({ invited: 0, skipped: [{ id: a.h, why: "invites-full" }] });
  const c = await prof("cc", "Cade");
  expect((await inv(c, await start(c))).body.message).toBe("cf:invites-full");
  expect((await ts[0].invite([a.h])).invited).toBe(1); // replacing its own is fine
});

test("a hero is at one table at a time, and joining another asks first", async () => {
  const t = await dm(),
    u = await dm(),
    a = await prof("oa", "Bors");
  await sit(t, a);
  await t.hp(a.h, "damage", 3);
  await u.invite([a.h]);
  const [inv] = await tinv(a);
  expect(inv.at).toBe(t.name);
  expect((await answer(a, inv.id)).body).toEqual({ ok: false, table: t.name });
  expect(atTable(a.h)).toBe(t.id);
  expect((await answer(a, inv.id, true, { p_move: true })).body.ok).toBe(true);
  expect(atTable(a.h)).toBe(u.id);
  // Leaving a table drops what no device had picked up.
  expect((await t.read()).heroes).toEqual([]);
  expect((await u.read()).waiting).toEqual([]);
  expect((await inbox(a)).table_events).toEqual([]);
});

test("a deleted hero or profile leaves its table, and restoring doesn't bring it back", async () => {
  const t = await dm(),
    a = await prof("xa", "Bors", "Bea");
  await sit(t, a);
  await sit(t, a, a.heroes[1]);
  await rpc("cf_save", { p_profile: a.id, p_id: a.h, p_base_rev: 1, p_deleted: true });
  await rpc("cf_save", { p_profile: a.id, p_id: a.h, p_base_rev: 2, p_deleted: false });
  expect((await t.read()).heroes.map((h) => h.id)).toEqual([a.heroes[1]]);
  await rpc("cf_delete_profile", { p_profile: a.id });
  await rpc("cf_restore_profile", { p_profile: a.id });
  expect((await t.read()).heroes).toEqual([]);
});

test("a table unused for 30 days lets its heroes go", async () => {
  const t = await dm(),
    u = await dm(),
    a = await prof("ua", "Bors", "Bea");
  await sit(t, a);
  await sit(u, a, a.heroes[1]);
  sql(`update cf_tables set read_at = now() - interval '31 days' where id = '${t.id}'; update cf_tables set read_at = now() - interval '29 days' where id = '${u.id}'; select cf_prune()`);
  expect(await t.read()).toEqual({ error: "cf:bad-table" });
  expect(atTable(a.h)).toBe("");
  expect(atTable(a.heroes[1])).toBe(u.id);
});

// ---- Damage and healing ----

test("an HP change is checked, and sending it again returns the first one", async () => {
  const t = await dm(),
    a = await prof("ha", "Bors", "Bea");
  await sit(t, a);
  await sit(t, a, a.heroes[1]);
  for (const k of ["short", "has space 123", "x".repeat(65), null]) expect(await t.hp(a.h, "damage", 5, k), k).toEqual({ error: "cf:bad-key" });
  for (const n of [0, -1, 1000, 1.5, "5", "x", null, [5]]) expect(await t.hp(a.h, "damage", n), String(n)).toEqual({ error: "cf:bad-payload" });
  for (const k of ["temp_hp", "", null]) expect(await t.hp(a.h, k, 5)).toEqual({ error: "cf:bad-payload" });
  expect(await t.hp("nobody", "damage", 5)).toEqual({ error: "cf:not-joined" });
  const key = "ev_" + tag(),
    r = await t.hp(a.h, "damage", 5, key);
  expect(r).toEqual({ id: expect.any(Number), status: "waiting" });
  expect(await t.hp(a.h, "damage", 5, key)).toEqual(r);
  for (const x of [[a.h, "damage", 6], [a.h, "heal", 5], [a.heroes[1], "damage", 5]]) expect(await t.hp(...x, key)).toEqual({ error: "cf:bad-payload" });
  expect((await t.read()).waiting).toEqual([{ id: r.id, hero: a.h, kind: "damage", amount: 5, from: "dm", key, created_at: expect.any(String) }]);
  // Two copies of one request at the same moment: one event.
  const k2 = "ev_" + tag(),
    [x, y] = await Promise.all([t.hp(a.h, "heal", 2, k2), t.hp(a.h, "heal", 2, k2)]);
  expect(x).toEqual(y);
  // The same key at another table is another event.
  const u = await dm(),
    b = await prof("hb", "Cade");
  await sit(u, b);
  expect((await u.hp(b.h, "damage", 1, key)).id).not.toBe(r.id);
  // After leaving, the first answer still comes back for a resend.
  await rpc("cf_table_leave", { p_profile: a.id, p_hero: a.h });
  expect((await t.hp(a.h, "damage", 5, key)).id).toBe(r.id);
});

test("HP changes are limited to 60 a minute (cf:rate) and 600 a day (cf:full) for a table; reads aren't counted", async () => {
  const t = await dm(),
    a = await prof("la", "Bors");
  await sit(t, a);
  sql(`insert into cf_rate (key, minute, n) select 'hp:${t.id}', date_trunc('minute', now()) + i * interval '1 minute', 60 from generate_series(0, 2) i`);
  const r = await t.hp(a.h, "damage", 1);
  expect(r.error).toBe("cf:rate");
  expect(r.retry_after).toBeGreaterThan(0);
  sql(`delete from cf_rate where key = 'hp:${t.id}'`);
  sql(`insert into cf_events (table_id, to_hero, kind, payload, status, client_key) select '${t.id}', '${a.h}', 'damage', '{"amount":1}', 'declined', 'fill_' || lpad(i::text, 6, '0') from generate_series(1, 600) i`);
  expect(await t.hp(a.h, "damage", 1)).toEqual({ error: "cf:full" });
  const before = sql(`select coalesce(sum(n), 0) from cf_rate where key like '%${t.id}'`);
  for (let i = 0; i < 90; i++) expect((await t.read()).v).toBe(1);
  expect(sql(`select coalesce(sum(n), 0) from cf_rate where key like '%${t.id}'`)).toBe(before);
});

test("'now' takes ward, then temporary HP, then HP, in order, with heals from the party too", async () => {
  const t = await dm(),
    a = await prof("na", "Bors"),
    b = await prof("nb", "Aria"),
    p = await start(b);
  await joinParty(b.id, p.id, a.id, a.h);
  await sit(t, a);
  await save(a, a.h, { hp: 20, temp: 5, ward: 4 });
  await t.hp(a.h, "damage", 3);
  expect(now(await t.read(), a.h)).toEqual({ hp: 20, temp: 5, ward: 1 });
  await t.hp(a.h, "damage", 8);
  expect(now(await t.read(), a.h)).toEqual({ hp: 18, temp: 0, ward: 0 });
  const send = (kind, amount) => rpc("cf_send", { p_profile: b.id, p_from: b.h, p_to: a.h, p_kind: kind, p_payload: { amount }, p_key: `pl_${tag()}${tag()}` });
  await send("heal", 50);
  await t.hp(a.h, "damage", 1);
  const r = await t.read();
  expect(now(r, a.h)).toEqual({ hp: 29, temp: 0, ward: 0 }); // capped at 30, then 1 off
  expect(r.waiting.map((w) => [w.kind, w.amount, w.from])).toEqual([["damage", 3, "dm"], ["damage", 8, "dm"], ["heal", 50, "player"], ["damage", 1, "dm"]]);
  await t.hp(a.h, "damage", 999);
  await t.hp(a.h, "heal", 4);
  await send("temp_hp", 6);
  expect(now(await t.read(), a.h)).toEqual({ hp: 4, temp: 6, ward: 0 });
  // Full HP is saved as null. Without a saved maximum, what isn't known is null.
  const c = await prof("nc", "Cade");
  await sit(t, c);
  await save(c, c.h, { hp: null });
  expect((await t.read()).heroes.find((h) => h.id === c.h)).toMatchObject({ hp: 30, now: { hp: 30 } });
  sql(`update cf_heroes set data = data - 'cfSum' where id = '${c.h}'`);
  expect((await t.read()).heroes.find((h) => h.id === c.h)).toMatchObject({ hp: null, max: null, ac: null, speed: null, darkvision: null, now: { hp: null } });
});

test("no jump while saving: a change leaves 'waiting' in the same read as the saved HP includes it", async () => {
  const t = await dm(),
    a = await prof("wa", "Bors");
  await sit(t, a);
  const seen = [];
  let on = true;
  const reader = Promise.all([0, 1, 2].map(async () => {
    while (on) seen.push(now(await t.read(), a.h).hp);
  }));
  const id = (await t.hp(a.h, "damage", 7)).id;
  await poll(() => seen.at(-1)).toBe(13);
  const from = seen.length;
  await claim(a, id);
  expect((await t.read()).waiting.length).toBe(1); // picked up, not saved yet
  let hp = 20 - 7, ids = { [id]: {} };
  await save(a, a.h, { hp, cfApplied: ids });
  expect((await t.read()).waiting).toEqual([]);
  // Again and again, with a save and a claim in flight.
  for (let i = 0; i < 8; i++) {
    const e = (await t.hp(a.h, i % 2 ? "damage" : "heal", 1)).id;
    hp += i % 2 ? -1 : 1;
    await claim(a, e);
    ids = { ...ids, [e]: {} };
    await save(a, a.h, { hp, cfApplied: ids });
  }
  ((on = false), await reader);
  expect([...new Set(seen.slice(from))].sort()).toEqual([13, 14]);
});

test("leaving drops changes nobody picked up; the DM removing the hero keeps them", async () => {
  const t = await dm(),
    a = await prof("ra", "Bors", "Bea");
  await sit(t, a);
  await sit(t, a, a.heroes[1]);
  const e1 = (await t.hp(a.h, "damage", 5)).id,
    e2 = (await t.hp(a.heroes[1], "damage", 5)).id;
  await rpc("cf_table_leave", { p_profile: a.id, p_hero: a.h });
  expect(await t.call("remove", { p_hero: a.heroes[1] })).toEqual({ ok: true });
  expect((await t.read()).heroes).toEqual([]);
  expect((await inbox(a)).table_events.map((e) => e.id)).toEqual([e2]);
  expect(await claim(a, e1)).toMatchObject({ ok: false });
  expect(await claim(a, e2)).toMatchObject({ ok: true });
  expect(await claim(a, e2)).toMatchObject({ ok: false }); // once
});

test("table changes wait 14 days, are marked late after 24 hours, and never appear where an older app looks", async () => {
  const t = await dm(),
    a = await prof("ta", "Bors"),
    b = await prof("tb", "Other");
  await sit(t, a);
  const d = (await t.hp(a.h, "damage", 5)).id,
    h = (await t.hp(a.h, "heal", 2)).id;
  sql(`update cf_events set created_at = now() - interval '25 hours' where id = ${d}`);
  let box = await inbox(a);
  expect(box.table_events).toEqual([
    { id: d, kind: "damage", status: "pending", to_hero: a.h, to_name: "Bors", payload: { amount: 5 }, table: t.name, late: true, created_at: expect.any(String) },
    { id: h, kind: "heal", status: "pending", to_hero: a.h, to_name: "Bors", payload: { amount: 2 }, table: t.name, late: false, created_at: expect.any(String) },
  ]);
  expect((await claim(b, d)).message).toBe("cf:not-yours");
  // Claimed but never saved: offered again after 20 seconds. Still not in the older lists.
  await claim(a, d);
  await claim(a, h);
  expect((await inbox(a)).table_events).toEqual([]);
  sql(`update cf_events set applied_at = now() - interval '1 minute' where to_hero = '${a.h}'`);
  box = await inbox(a);
  expect(box.table_events.map((e) => [e.id, e.status])).toEqual([[d, "applied"], [h, "applied"]]);
  expect([box.events, box.hp, box.fx]).toEqual([[], [], []]);
  await save(a, a.h, { hp: 17, cfApplied: { [d]: {}, [h]: {} } });
  expect((await inbox(a)).table_events).toEqual([]);
  expect((await claim(a, h, "undo")).message).toBe("cf:not-yours");
  // Ignored by the player.
  const i = (await t.hp(a.h, "damage", 1)).id;
  expect((await claim(a, i, "decline")).ok).toBe(true);
  expect((await t.read()).waiting).toEqual([]);
  // Dropped after 14 days.
  const o = (await t.hp(a.h, "damage", 1)).id;
  sql(`update cf_events set created_at = now() - interval '13 days' where id = ${o}`);
  expect((await inbox(a)).table_events.map((e) => e.id)).toEqual([o]);
  sql(`update cf_events set created_at = now() - interval '15 days' where id = ${o}`);
  expect((await inbox(a)).table_events).toEqual([]);
  expect((await t.read()).waiting).toEqual([]);
});

// ---- Conditions ----

const CONDS = ["prone", "poisoned", "grappled", "frightened", "restrained", "blinded", "charmed", "deafened", "invisible", "incapacitated", "stunned", "paralyzed", "petrified", "unconscious"];

test("a condition change is checked, and sending it again returns the first one", async () => {
  const t = await dm(),
    a = await prof("ca", "Bors", "Bea");
  await t.invite([a.h]);
  expect(await t.cond(a.h, "prone", true)).toEqual({ error: "cf:not-joined" });
  await sit(t, a);
  await sit(t, a, a.heroes[1]);
  for (const k of ["short", "has space 123", "x".repeat(65), null]) expect(await t.cond(a.h, "prone", true, k), k).toEqual({ error: "cf:bad-key" });
  const bad = { error: "cf:bad-payload" };
  for (const c of ["Prone", "exhaustion", "dead", "", null]) expect(await t.cond(a.h, c, true), c).toEqual(bad);
  for (const on of [null, "true", 1, [true]]) expect(await t.cond(a.h, "prone", on), String(on)).toEqual(bad);
  expect(await t.cond(a.h, "prone", true, undefined, { p_spell: "Bless" })).toEqual(bad);
  // Concentration can only be ended, and only by naming the spell.
  expect(await t.cond(a.h, "concentrating", true, undefined, { p_spell: "Bless" })).toEqual(bad);
  for (const s of [null, "", "  ", "x".repeat(121)]) expect(await t.end(a.h, s)).toEqual(bad);
  expect(await t.end(a.h, "x".repeat(120))).toEqual({ id: expect.any(Number), status: "waiting" });
  // Every parameter may be left out.
  expect(await t.call("condition")).toEqual({ error: "cf:bad-key" });
  expect((await rpc("cf_table_condition", {})).body).toEqual({ error: "cf:bad-table" });
  expect(await t.cond("nobody", "prone", true)).toEqual({ error: "cf:not-joined" });
  for (const c of CONDS) expect((await t.cond(a.heroes[1], c, true)).status, c).toBe("waiting");
  const key = "ev_" + tag(),
    r = await t.cond(a.h, "prone", true, key);
  expect(r).toEqual({ id: expect.any(Number), status: "waiting" });
  expect(await t.cond(a.h, "prone", true, key)).toEqual(r);
  for (const x of [[a.h, "prone", false], [a.h, "poisoned", true], [a.heroes[1], "prone", true]]) expect(await t.cond(...x, key)).toEqual(bad);
  expect(await t.hp(a.h, "damage", 5, key)).toEqual(bad);
  const e = "ev_" + tag();
  await t.end(a.h, "Bless", e);
  expect(await t.end(a.h, "Hex", e)).toEqual(bad);
  const k2 = "ev_" + tag(),
    [x, y] = await Promise.all([t.cond(a.h, "stunned", true, k2), t.cond(a.h, "stunned", true, k2)]);
  expect(x).toEqual(y);
  await claim(a, r.id);
  expect(await t.cond(a.h, "prone", true, key)).toEqual({ id: r.id, status: "applied" });
});

test("condition changes share the table's limits with HP changes, and reach the profile's channel", async () => {
  const t = await dm(),
    a = await prof("cb", "Bors");
  await sit(t, a);
  const topic = "cf-user-" + sql(`select topic from cf_profiles where id = '${a.id}'`),
    sent = () => Number(sql(`select count(*) from realtime.messages where topic = '${topic}'`));
  const n = sent();
  await t.cond(a.h, "prone", true);
  expect(sent()).toBe(n + 1);
  sql(`insert into cf_rate (key, minute, n) select 'hp:${t.id}', date_trunc('minute', now()) + i * interval '1 minute', 60 from generate_series(0, 2) i on conflict (key, minute) do update set n = 60`);
  const r = await t.cond(a.h, "prone", true);
  expect(r).toEqual({ error: "cf:rate", retry_after: expect.any(Number) });
  sql(`delete from cf_rate where key = 'hp:${t.id}'`);
  sql(`insert into cf_events (table_id, to_hero, kind, payload, status, client_key) select '${t.id}', '${a.h}', 'damage', '{"amount":1}', 'declined', 'fill_' || lpad(i::text, 6, '0') from generate_series(1, 600) i`);
  expect(await t.cond(a.h, "prone", true)).toEqual({ error: "cf:full" });
});

test("the table reads saved conditions, exhaustion and concentration, and copes with odd ones", async () => {
  const t = await dm(),
    a = await prof("cc", "Bors");
  await sit(t, a);
  const got = async () => {
    const h = seat(await t.read(), a.h);
    return [h.conditions, h.exhaustion, h.concentration];
  };
  expect(await got()).toEqual([[], 0, null]);
  await save(a, a.h, { conditions: ["poisoned", "prone", "cursed", 7, null, "prone"], exhaustion: 2, concentration: "Bless" });
  expect(await got()).toEqual([["prone", "poisoned"], 2, "Bless"]);
  await save(a, a.h, { conditions: CONDS, exhaustion: 9, concentration: "é".repeat(200) });
  expect(await got()).toEqual([CONDS, 6, "é".repeat(120)]);
  for (const x of [{ conditions: "prone", exhaustion: "2", concentration: 5 }, { conditions: { prone: true }, exhaustion: -3, concentration: "  " }, { conditions: null, exhaustion: null, concentration: ["Bless"] }]) {
    await save(a, a.h, x);
    expect(await got(), JSON.stringify(x)).toEqual([[], 0, null]);
  }
  for (const play of ["[]", '"x"', "null", "7"]) {
    sql(`update cf_heroes set data = jsonb_set(data, '{play}', '${play}') where id = '${a.h}'`);
    expect(await got(), play).toEqual([[], 0, null]);
  }
});

test("'now' has the waiting conditions in order, apart from the waiting HP changes", async () => {
  const t = await dm(),
    a = await prof("cd", "Bors"),
    p = await start(a);
  await sit(t, a);
  await save(a, a.h, { conditions: ["poisoned"], concentration: "Bless" });
  const key = "ev_" + tag(),
    c1 = (await t.cond(a.h, "prone", true, key)).id,
    d = (await t.hp(a.h, "damage", 5)).id,
    c2 = (await t.cond(a.h, "poisoned", false)).id,
    c3 = (await t.end(a.h, "Hex")).id;
  let r = await t.read();
  expect(r.v).toBe(1);
  expect(seat(r, a.h)).toMatchObject({ hp: 20, conditions: ["poisoned"], concentration: "Bless", now: { hp: 15, temp: 0, ward: 0, conditions: ["prone"], concentration: "Bless" } });
  expect(r.waiting.map((w) => w.id)).toEqual([d]);
  expect(r.waiting_conditions[0]).toEqual({ id: c1, hero: a.h, condition: "prone", on: true, key, created_at: expect.any(String) });
  expect(r.waiting_conditions.map((w) => [w.id, w.condition, w.on])).toEqual([[c1, "prone", true], [c2, "poisoned", false], [c3, "concentrating", false]]);
  await t.cond(a.h, "prone", false);
  await t.cond(a.h, "stunned", true);
  await t.end(a.h, "Bless");
  r = await t.read();
  expect(seat(r, a.h)).toMatchObject({ concentration: "Bless", now: { conditions: ["stunned"], concentration: null } });
  // The inbox has them under their own name only; the party log never.
  const box = await inbox(a);
  expect(box.table_events.map((e) => e.id)).toEqual([d]);
  expect([box.events, box.hp, box.fx]).toEqual([[], [], []]);
  expect(box.table_conditions[0]).toEqual({ id: c1, kind: "condition", status: "pending", to_hero: a.h, to_name: "Bors", payload: { condition: "prone", on: true }, table: t.name, created_at: expect.any(String) });
  expect(box.table_conditions.length).toBe(6);
  expect(partyOf(a.h)).toBe(p.id);
  const log = (await rpc("cf_party_log", { p_profile: a.id, p_hero: a.h })).body;
  expect(log.map((e) => e.kind)).toContain("damage");
  expect(log.map((e) => e.kind)).not.toContain("condition");
});

test("no jump while saving a condition: it leaves the list in the same read as the saved ones include it", async () => {
  const t = await dm(),
    a = await prof("ce", "Bors");
  await sit(t, a);
  const seen = [];
  let on = true;
  const reader = Promise.all([0, 1, 2].map(async () => {
    while (on) {
      const r = await t.read(),
        h = seat(r, a.h);
      // Saved, or waiting: never both, never neither.
      for (const w of r.waiting_conditions) seen.push(h.conditions.includes(w.condition) === w.on ? "both" : "ok");
      seen.push(h.now.conditions.join());
    }
  }));
  let ids = {};
  const flip = async (v) => {
    const e = (await t.cond(a.h, "prone", v)).id;
    await claim(a, e);
    ids = { ...ids, [e]: {} };
    await save(a, a.h, { conditions: v ? ["prone"] : [], cfApplied: ids });
    expect((await t.read()).waiting_conditions).toEqual([]);
  };
  for (let i = 0; i < 8; i++) await flip(i % 2 === 0);
  ((on = false), await reader);
  expect([...new Set(seen)].sort()).toEqual(["", "ok", "prone"]);
});

test("a condition change ends after 24 hours, picked up or not; leaving drops waiting ones, being removed doesn't", async () => {
  const t = await dm(),
    a = await prof("cf", "Bors", "Bea");
  await sit(t, a);
  await sit(t, a, a.heroes[1]);
  const p = (await t.cond(a.h, "prone", true)).id,
    c = (await t.cond(a.h, "stunned", true)).id;
  await claim(a, c);
  expect((await inbox(a)).table_conditions.map((e) => e.id)).toEqual([p]); // just picked up: give that device time
  sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${c}`);
  expect((await inbox(a)).table_conditions.map((e) => [e.id, e.status])).toEqual([[p, "pending"], [c, "applied"]]);
  expect(seat(await t.read(), a.h).now.conditions).toEqual(["prone", "stunned"]);
  sql(`update cf_events set created_at = now() - interval '23 hours' where id in (${p}, ${c})`);
  expect((await inbox(a)).table_conditions.length).toBe(2);
  sql(`update cf_events set created_at = now() - interval '25 hours' where id in (${p}, ${c})`);
  const r = await t.read(); // before anything else has marked them
  expect(r.waiting_conditions).toEqual([]);
  expect(seat(r, a.h).now.conditions).toEqual([]);
  expect((await inbox(a)).table_conditions).toEqual([]);
  expect(await claim(a, p)).toMatchObject({ ok: false, status: "expired" });
  const e1 = (await t.cond(a.h, "prone", true)).id,
    e2 = (await t.cond(a.heroes[1], "prone", true)).id;
  await rpc("cf_table_leave", { p_profile: a.id, p_hero: a.h });
  await t.call("remove", { p_hero: a.heroes[1] });
  expect((await t.read()).waiting_conditions).toEqual([]);
  expect((await inbox(a)).table_conditions.map((e) => e.id)).toEqual([e2]);
  expect(await claim(a, e1)).toMatchObject({ ok: false });
  expect(await claim(a, e2)).toMatchObject({ ok: true });
  expect(await claim(a, e2)).toMatchObject({ ok: false });
});

test("a lost change to a condition doesn't come back once a later one is saved", async () => {
  const t = await dm(),
    a = await prof("cg", "Bors");
  await sit(t, a);
  const on = (await t.cond(a.h, "prone", true)).id,
    other = (await t.cond(a.h, "stunned", true)).id,
    off = (await t.cond(a.h, "prone", false)).id;
  for (const e of [on, other, off]) await claim(a, e);
  await save(a, a.h, { conditions: [], cfApplied: { [off]: {} } });
  const r = await t.read();
  expect(r.waiting_conditions.map((w) => w.id)).toEqual([other]);
  expect(seat(r, a.h).now.conditions).toEqual(["stunned"]);
});

// ---- Parties ----

test("inviting a party invites its members, and it becomes the table's party when one joins", async () => {
  const t = await dm(),
    a = await prof("pa", "Aria"),
    b = await prof("pb", "Bors"),
    p = await start(a);
  await joinParty(a.id, p.id, b.id, b.h);
  expect(await t.invite([], [p.id, "00000000-0000-0000-0000-000000000000", "junk"])).toEqual({
    invited: 2, skipped: [{ id: "00000000-0000-0000-0000-000000000000", why: "not-found" }, { id: "junk", why: "not-found" }] });
  let r = await t.read();
  expect(r.party).toBe(null);
  const by = (h) => r.invites.find((i) => i.hero === h);
  expect(r.invites.length).toBe(3);
  expect(by(null)).toMatchObject({ party: p.id, name: p.name, status: "waiting" });
  expect(by(a.h)).toMatchObject({ party: p.id, name: "Aria", status: "waiting" });
  await answer(a, (await tinv(a))[0].id, false);
  expect((await t.read()).party).toBe(null);
  await answer(b, (await tinv(b))[0].id);
  r = await t.read();
  expect(r.party).toEqual({ id: p.id, name: p.name });
  expect([null, a.h, b.h].map((h) => by(h).status)).toEqual(["joined", "declined", "joined"]);
  expect(r.heroes.map((h) => h.id)).toEqual([b.h]);
});

test("nobody joins a party that already existed without its creator's approval", async () => {
  const t = await dm(),
    a = await prof("qa", "Aria"),
    b = await prof("qb", "Bors", "Bea", "Bo"),
    p = await start(a);
  await sit(t, b); // here before the party is
  await t.invite([], [p.id]);
  await answer(a, (await tinv(a))[0].id);
  await sit(t, b, b.heroes[1]);
  await sit(t, b, b.heroes[2]);
  expect(b.heroes.map(partyOf)).toEqual(["", "", ""]);
  let asks = (await inbox(a)).asks;
  expect(asks.map((x) => x.hero)).toEqual(b.heroes);
  expect(asks[0]).toMatchObject({ hero_name: "Bors", player: b.name, party: p.name, table: t.name });
  expect((await inbox(b)).asks).toEqual([]);
  const say = (who, x, yes) => rpc("cf_party_approve", { p_profile: who.id, p_ask: x.id, p_yes: yes });
  expect((await say(b, asks[0], true)).body.message).toBe("cf:not-creator");
  expect((await say(a, asks[0], true)).body.ok).toBe(true);
  expect(partyOf(b.h)).toBe(p.id);
  expect((await say(a, asks[1], false)).body.ok).toBe(true);
  expect(partyOf(b.heroes[1])).toBe("");
  // Leaving the table takes the question back.
  await rpc("cf_table_leave", { p_profile: b.id, p_hero: b.heroes[2] });
  expect((await inbox(a)).asks).toEqual([]);
  expect((await say(a, asks[2], true)).body.message).toBe("cf:no-invite");
  expect((await t.read()).heroes.length).toBe(3);
});

test("a party the table made takes joining heroes by itself, but not one in another party, nor one that was removed", async () => {
  const t = await dm();
  expect(await t.call("party", { p_name: "x" })).toEqual({ error: "cf:not-joined" });
  const a = await prof("ma", "Aria"),
    b = await prof("mb", "Bors"),
    c = await prof("mc", "Cade"),
    d = await prof("md", "Dorn"),
    other = await start(c);
  await sit(t, c); // earliest, but in another party
  await sit(t, a);
  const pname = `T-Tab-${tag()}`;
  made.parties.push(pname);
  expect(await t.call("party", { p_name: "  " })).toEqual({ error: "cf:bad-payload" });
  const { party } = await t.call("party", { p_name: pname });
  expect(party).toEqual({ id: expect.any(String), name: pname });
  expect(await t.call("party", { p_name: pname })).toEqual({ party }); // a resend makes no second one
  expect(partyOf(a.h)).toBe(party.id);
  expect(partyOf(c.h)).toBe(other.id);
  expect(sql(`select created_by_hero from cf_parties where id = '${party.id}'`)).toBe(a.h);
  await sit(t, b);
  expect(partyOf(b.h)).toBe(party.id);
  // In another party: stays, unless the player agreed to switch.
  await start(d);
  await sit(t, d, d.h, { p_switch: true });
  expect(partyOf(d.h)).toBe(party.id);
  // Removed from the party: still at the table, and not added back by joining again.
  await rpc("cf_party_remove", { p_profile: a.id, p_party: party.id, p_hero: b.h });
  expect(atTable(b.h)).toBe(t.id);
  await rpc("cf_table_leave", { p_profile: b.id, p_hero: b.h });
  await sit(t, b);
  expect(partyOf(b.h)).toBe("");
  // Its creator can still invite it, as before.
  expect((await joinParty(a.id, party.id, b.id, b.h)).ok).toBe(true);
});

test("a full party doesn't stop a hero joining the table", async () => {
  const t = await dm(),
    a = await prof("fa", "Aria"),
    b = await prof("fb", "Bors");
  await sit(t, a);
  const pname = `T-Tab-${tag()}`;
  made.parties.push(pname);
  const { party } = await t.call("party", { p_name: pname });
  sql(`insert into cf_heroes (id, profile_id, data) select 't-fill-${pname}-' || i, '${a.id}', '{}' from generate_series(1, 7) i;
       insert into cf_party_members (hero_id, party_id, profile_id) select 't-fill-${pname}-' || i, '${party.id}', '${a.id}' from generate_series(1, 7) i`);
  await sit(t, b);
  expect(atTable(b.h)).toBe(t.id);
  expect(partyOf(b.h)).toBe("");
  // HP changes never need a party.
  expect((await t.hp(b.h, "damage", 2)).status).toBe("waiting");
});

test("any joined player can start the table's party", async () => {
  const t = await dm(),
    a = await prof("sa", "Aria"),
    b = await prof("sb", "Bors"),
    x = await prof("sx", "Xan");
  await sit(t, a);
  await sit(t, b);
  const pname = `T-Tab-${tag()}`;
  made.parties.push(pname);
  const go = (p) => rpc("cf_table_start_party", { p_profile: p.id, p_hero: p.h, p_name: pname });
  expect((await go(x)).body.message).toBe("cf:no-table");
  const r = await go(b);
  expect(r.body.creator_hero).toBe(b.h);
  expect(r.body.members.map((m) => m.hero).sort()).toEqual([a.h, b.h].sort());
  expect((await t.read()).party).toEqual({ id: r.body.id, name: pname });
  expect((await go(a)).status).toBe(400);
});

test("joining, hits and removals at the same moment don't lock each other up", async () => {
  const t = await dm(),
    ps = [];
  for (let i = 0; i < 6; i++) ps.push(await prof("k" + i, "Hero" + i));
  await t.invite(ps.map((p) => p.h));
  const pname = `T-Tab-${tag()}`;
  made.parties.push(pname);
  await sit(t, ps[0]);
  const ids = await Promise.all(ps.slice(1).map(async (p) => (await tinv(p))[0].id));
  const all = await Promise.all([
    ...ps.slice(1).map((p, i) => answer(p, ids[i])),
    t.call("party", { p_name: pname }),
    ...Array.from({ length: 10 }, () => t.hp(ps[0].h, "damage", 1)),
    t.read(), t.read(),
    t.call("remove", { p_hero: ps[0].h }),
  ]);
  for (const r of all) expect(JSON.stringify(r)).not.toContain("deadlock");
  expect((await t.read()).heroes.length).toBe(5);
  // Whoever is still at the table is in its party, whichever came first.
  expect(sql(`select count(*) from cf_party_members m join cf_parties p on p.id = m.party_id where p.name = '${pname}' and m.hero_id <> '${ps[0].h}'`)).toBe("5");
});

test("the website key can call the table functions, but not the tables or the inner steps", async () => {
  for (const x of ["cf_tables", "cf_table_members", "cf_table_invites", "cf_table_blocks", "cf_party_asks", "cf_party_out"])
    expect((await fetch(`${PGRST}/${x}`)).status, x).toBe(401);
  const open = sql(`select string_agg(p.proname, ',' order by p.proname) from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.proname like 'cf\\_table%' or p.proname like 'cf\\_hp%' or p.proname like 'cf\\_cond%') and has_function_privilege('anon', p.oid, 'execute')`);
  expect(open.split(",")).toEqual(["cf_table_answer", "cf_table_block", "cf_table_close_room", "cf_table_condition", "cf_table_create", "cf_table_hp", "cf_table_invite", "cf_table_leave", "cf_table_new_key",
    "cf_table_party", "cf_table_portraits", "cf_table_read", "cf_table_remove", "cf_table_room", "cf_table_search", "cf_table_start_party"]);
});

// ---- On the sheet ----

async function heroOn(browser, base, heroName, opts = PC) {
  const name = uniq(base),
    page = await device(browser, opts);
  await useProfile(page, name);
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: "Champion Fighter" }).click();
  await page.waitForURL(/#\/build\//);
  const h = (await storage(page, CHARS)).find((c) => !c.name).id;
  await page.goto(`./#/build/${h}/details`);
  await page.getByLabel(/Character name/).fill(heroName);
  await poll(() => heroesOf(name).map((x) => x.name)).toEqual([heroName]);
  await page.goto(`./#/sheet/${h}`);
  return { page, id: profileId(name), name, h, bar: page.getByRole("region", { name: "DM's table" }), msgs: page.getByRole("region", { name: "Party messages" }) };
}
const hpOf = (h) => JSON.parse(sql(`select json_build_object('hp', coalesce((data->'play'->>'hp')::int, (data->'cfSum'->>'max')::int), 'max', (data->'cfSum'->>'max')::int) from cf_heroes where id = '${h}'`));
// Catch the map's tab without loading it.
async function catchMap(page) {
  const urls = [];
  await page.context().route("https://thekeithlim.github.io/**", (r) => r.fulfill({ contentType: "text/html", body: "map" }));
  page.context().on("page", (p) => p.waitForURL(/thekeithlim/).then(() => (urls.push(p.url()), p.close()), () => {}));
  return urls;
}

test("the player sees who asks and what joining allows, joins, and the map opens; the sheet shows the table until Leave", async ({ browser }) => {
  const a = await heroOn(browser, "ba", "Bors"),
    t = await dm(),
    urls = await catchMap(a.page),
    topic = "cf-user-" + sql(`select topic from cf_profiles where id = '${a.id}'`);
  await expect(a.bar).toHaveCount(0);
  sql(`update cf_tables set name = '<b>Friday</b>' where id = '${t.id}'`);
  made.tables.push("<b>Friday</b>");
  await poll(() => rtListening(topic)).toBe(true);
  await t.invite([a.h]);
  await poll(() => rtPump(topic)).toBeGreaterThan(0);
  await expect(a.msgs).toContainText("“<b>Friday</b>”", { timeout: 4000 }); // text, not markup
  await expect(a.msgs).toContainText("isn't verified");
  await expect(a.msgs).toContainText("change Bors's HP and conditions");
  await a.msgs.getByRole("button", { name: "Join" }).click();
  await poll(() => atTable(a.h)).toBe(t.id);
  await poll(() => urls).toEqual(["https://thekeithlim.github.io/BMaps/#room=DRAGON-1234"]);
  await expect(a.bar).toContainText("At table “<b>Friday</b>”");
  await expect(a.msgs).toHaveCount(0);
  // On every view, and after a reload.
  await view(a.page, "Story");
  await a.page.reload();
  await expect(a.bar).toContainText("At table");
  // The map's preview copy, in a new room.
  await t.call("room", { p_room: "LICH-9", p_channel: "preview" });
  await wake(a.page);
  await expect(a.bar.getByRole("link", { name: "Open the map" })).toHaveAttribute("href", "https://thekeithlim.github.io/BMaps/preview/#room=LICH-9");
  a.page.once("dialog", (d) => d.accept());
  await a.bar.getByRole("button", { name: "Leave" }).click();
  await expect(a.bar).toHaveCount(0);
  expect(atTable(a.h)).toBe("");
  // Blocked from the message, and allowed again on the Profiles page.
  await t.invite([a.h]);
  await wake(a.page);
  a.page.once("dialog", (d) => d.accept());
  await a.msgs.getByRole("button", { name: "Block" }).click();
  await expect(a.msgs).toHaveCount(0);
  expect((await t.invite([a.h])).invited).toBe(0);
  await a.page.goto("./#/profiles");
  await a.page.getByRole("button", { name: "Unblock <b>Friday</b>" }).click();
  await poll(async () => (await t.invite([a.h])).invited).toBe(1);
});

test("one hit applies once with two devices open, as if the player typed it", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "bb", "Bors"),
    p = await start(a);
  const two = await device(browser, PC);
  await useProfile(two, a.name);
  await two.goto(`./#/sheet/${a.h}`);
  await expect(two.locator(".sheet-title")).toContainText("Bors");
  await sit(t, a);
  const { max } = hpOf(a.h);
  await t.hp(a.h, "damage", 8);
  await Promise.all([wake(a.page), wake(two)]);
  await poll(() => hpOf(a.h).hp).toBe(max - 8);
  await poll(async () => (await t.read()).waiting.length).toBe(0);
  const said = async () => (await Promise.all([a.page, two].map((x) => x.locator(".cf-ptoast", { hasText: "DM: 8 damage" }).count()))).reduce((x, y) => x + y);
  await poll(said).toBe(1);
  for (let i = 0; i < 3; i++) (await Promise.all([wake(a.page), wake(two)]), await a.page.waitForTimeout(700));
  expect(hpOf(a.h).hp).toBe(max - 8);
  for (const x of [a.page, two]) await poll(async () => (await storage(x, CHARS)).find((c) => c.id === a.h).play.hp).toBe(max - 8);
  // In the party's log too.
  await view(a.page, "Story");
  await expect(a.page.getByRole("list", { name: "Party log" })).toContainText("DM: 8 damage to Bors");
  expect(partyOf(a.h)).toBe(p.id);
  // To 0 HP and beyond: the same rules as the Damage button (a failed death save).
  await t.hp(a.h, "damage", max - 8);
  await t.hp(a.h, "damage", 1);
  await wake(a.page);
  await poll(() => sql(`select data->'play'->'deathSaves'->>'fail' from cf_heroes where id = '${a.h}'`)).toBe("1");
});

test("a DM's hit and a player's heal at the same moment both count, on different devices", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "bc", "Bors"),
    two = await device(browser, PC);
  await useProfile(two, a.name);
  await two.goto(`./#/sheet/${a.h}`);
  await sit(t, a);
  const { max } = hpOf(a.h);
  await t.hp(a.h, "damage", 4);
  await wake(a.page);
  await poll(() => hpOf(a.h).hp).toBe(max - 4);
  await poll(async () => (await storage(two, CHARS)).find((c) => c.id === a.h)?.play.hp, 45_000).toBe(max - 4);
  const b = await prof("bd", "Aria"),
    p = await start(b);
  await joinParty(b.id, p.id, a.id, a.h);
  await Promise.all([
    t.hp(a.h, "damage", 5),
    rpc("cf_send", { p_profile: b.id, p_from: b.h, p_to: a.h, p_kind: "heal", p_payload: { amount: 3 }, p_key: `pl_${tag()}${tag()}` }),
  ]);
  await Promise.all([wake(a.page), wake(two)]);
  await poll(async () => (await t.read()).waiting.length, 60_000).toBe(0);
  await poll(() => hpOf(a.h).hp).toBe(max - 6);
});

test("a hit picked up by a device that closed before saving is applied by the next one, once", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "be", "Bors");
  await sit(t, a);
  const { max } = hpOf(a.h),
    e = (await t.hp(a.h, "damage", 6)).id;
  await claim(a, e);
  sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${e}`);
  await wake(a.page);
  await poll(() => hpOf(a.h).hp).toBe(max - 6);
  await poll(async () => (await t.read()).waiting.length).toBe(0);
  await wake(a.page);
  await a.page.waitForTimeout(1000);
  expect(hpOf(a.h).hp).toBe(max - 6);
});

test("up to 24 hours late it applies by itself and says so; after that the player applies or ignores it", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "bf", "Bors");
  await sit(t, a);
  const { max } = hpOf(a.h);
  const late = async (n, ago) => {
    const { id } = await t.hp(a.h, "damage", n);
    sql(`update cf_events set created_at = now() - interval '${ago}' where id = ${id}`);
    await wake(a.page);
  };
  await late(3, "3 hours");
  await expect(a.msgs).toContainText("DM: 3 damage to Bors, sent 3 hours ago");
  await poll(() => hpOf(a.h).hp).toBe(max - 3);
  await late(4, "30 hours");
  const q = a.msgs.locator(".cf-ptoast", { hasText: "4 damage" });
  await expect(q).toContainText("sent 30 hours ago");
  expect(hpOf(a.h).hp).toBe(max - 3);
  await q.getByRole("button", { name: "Apply" }).click();
  await poll(() => hpOf(a.h).hp).toBe(max - 7);
  await late(5, "3 days");
  const r = a.msgs.locator(".cf-ptoast", { hasText: "5 damage" });
  await expect(r).toContainText("sent 3 days ago");
  await r.getByRole("button", { name: "Ignore" }).click();
  await expect(r).toHaveCount(0);
  await poll(async () => (await t.read()).waiting.length).toBe(0);
  expect(hpOf(a.h).hp).toBe(max - 7);
});

test("the sheet saves speed and darkvision for the table", async ({ browser }) => {
  const a = await heroOn(browser, "bg", "Bors");
  const s = JSON.parse(sql(`select data->'cfSum' from cf_heroes where id = '${a.h}'`));
  expect(s).toEqual({ max: expect.any(Number), ac: expect.any(Number), speed: expect.any(Number), darkvision: expect.any(Number) });
  expect(s.speed).toBeGreaterThan(0);
});

test("before the database is updated, the sheet shows nothing about tables and healing still works", async ({ browser }) => {
  const a = await heroOn(browser, "bh", "Bors"),
    b = await prof("bi", "Aria"),
    p = await start(b);
  await a.page.route(`${CLOUD}/rest/v1/rpc/cf_inbox`, async (r) => {
    const { tables, table_invites, table_events, table_conditions, asks, blocked, ...old } = await (await r.fetch({ url: `${PGRST}/rpc/cf_inbox` })).json();
    return r.fulfill({ json: old });
  });
  await joinParty(b.id, p.id, a.id, a.h);
  await save(a, a.h, { hp: 1 });
  await rpc("cf_send", { p_profile: b.id, p_from: b.h, p_to: a.h, p_kind: "heal", p_payload: { amount: 3 }, p_key: `pl_${tag()}${tag()}` });
  await wake(a.page);
  await poll(() => hpOf(a.h).hp).toBe(4);
  await expect(a.bar).toHaveCount(0);
});

for (const [name, opts] of [
  ["1440 mouse", { viewport: { width: 1440, height: 900 } }],
  ["1024 touch", { viewport: { width: 1024, height: 768 }, hasTouch: true }],
  ["390 touch", PHONE],
])
  test(`table screens fit and work at ${name}`, async ({ browser }) => {
    const touch = !!opts.hasTouch,
      press = (l) => (touch ? l.tap() : l.click()),
      a = await heroOn(browser, "za", "Bartholomew of the Very Long Name", opts),
      t = await dm(),
      u = await dm(),
      long = `Thequiteunbreakablylongtablenamethatgoesonandon ${tag()}`,
      urls = await catchMap(a.page);
    sql(`update cf_tables set name = '${long}' where id = '${t.id}'`);
    made.tables.push(long);
    const fits = async (what) => {
      expect(await a.page.evaluate(() => document.documentElement.scrollWidth - innerWidth), what).toBeLessThanOrEqual(0);
      expect(await contrastFailures(a.page), what).toEqual([]);
      process.env.CF_SHOTS && (await a.page.screenshot({ path: `${process.env.CF_SHOTS}/${what}-${opts.viewport.width}.png` }));
    };
    const big = async (l) => {
      const r = await l.boundingBox();
      expect(r.x).toBeGreaterThanOrEqual(0);
      expect(r.x + r.width).toBeLessThanOrEqual(opts.viewport.width);
      touch && expect(r.height).toBeGreaterThanOrEqual(40);
    };
    // At one table, in a party; asked to another table with its own party.
    const mine = await start(a);
    await sit(u, a);
    const b = await prof("zb", "Aria");
    await sit(t, b);
    const pname = `T-Tab-${tag()}`;
    made.parties.push(pname);
    await t.call("party", { p_name: pname });
    await t.invite([a.h]);
    await wake(a.page);
    await expect(a.msgs).toContainText(`leaves table “${u.name}”`);
    const sw = a.msgs.getByRole("checkbox", { name: `Leave ${mine.name} and join the party ${pname}` });
    for (const n of ["Leave and join", "Decline", "Block"]) await big(a.msgs.getByRole("button", { name: n }));
    await fits("invite");
    await press(sw);
    await expect(sw).toBeChecked();
    await press(a.msgs.getByRole("button", { name: "Leave and join" }));
    await poll(() => atTable(a.h)).toBe(t.id);
    await poll(() => urls.length).toBe(1);
    expect(sql(`select name from cf_parties where id = '${partyOf(a.h)}'`)).toBe(pname);
    await expect(a.bar).toContainText(long);
    await big(a.bar.getByRole("link", { name: "Open the map" }));
    await big(a.bar.getByRole("button", { name: "Leave" }));
    await fits("bar");
    await t.hp(a.h, "damage", 2);
    await wake(a.page);
    await expect(a.msgs).toContainText("DM: 2 damage");
    await fits("hit");
    await press(a.msgs.getByRole("button", { name: "Dismiss" }));
    // Blocked tables, on the Profiles page.
    await rpc("cf_table_block", { p_profile: a.id, p_table: u.id, p_on: true });
    await a.page.goto("./#/profiles");
    const un = a.page.getByRole("button", { name: `Unblock ${u.name}` });
    await big(un);
    await fits("profiles");
    await press(un);
    await expect(un).toHaveCount(0);
  });

test("the creator approves an outside hero on the sheet; a joined player starts the table's party there", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "ga", "Aria"),
    b = await prof("gb", "Bors"),
    p = await start(a);
  await t.invite([], [p.id]);
  await answer(a, (await tinv(a))[0].id);
  await sit(t, b);
  await wake(a.page);
  await expect(a.msgs).toContainText(`Bors (${b.name}) joined table “${t.name}” and would like to join the party “${p.name}”.`);
  await a.msgs.getByRole("button", { name: "Add to party" }).click();
  await poll(() => partyOf(b.h)).toBe(p.id);
  await expect(a.msgs).toHaveCount(0);

  const u = await dm(),
    c = await heroOn(browser, "gc", "Cade"),
    d = await prof("gd", "Dorn"),
    pname = `T-Tab-${tag()}`;
  made.parties.push(pname);
  await sit(u, c);
  await sit(u, d);
  await wake(c.page);
  await view(c.page, "Story");
  await c.page.getByLabel("Start a party for this table").fill(pname);
  await c.page.getByRole("button", { name: "Start party" }).click();
  await expect(c.page.getByRole("list", { name: "Party members" })).toContainText("Dorn");
  expect(partyOf(c.h)).toBe(partyOf(d.h));
});

const playOf = (h) => JSON.parse(sql(`select data->'play' from cf_heroes where id = '${h}'`));
const condsOf = (h) => playOf(h).conditions || [];
const chip = (page, n) => page.locator(".cf-conds").getByRole("button", { name: n + " ×" });
const idle = async (t) => poll(async () => (await t.read()).waiting_conditions.length, 45_000).toBe(0);
async function second(browser, a) {
  const two = await device(browser, PC);
  await useProfile(two, a.name);
  await two.goto(`./#/sheet/${a.h}`);
  await expect(two.locator(".sheet-title")).toContainText("Bors");
  return two;
}

test("one condition change applies once with two devices open; what the player clears stays cleared", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "ia", "Bors"),
    two = await second(browser, a),
    both = [a.page, two];
  await sit(t, a);
  await t.cond(a.h, "poisoned", true);
  await Promise.all(both.map(wake));
  await poll(() => condsOf(a.h)).toEqual(["poisoned"]);
  await idle(t);
  const said = async (m) => (await Promise.all(both.map((x) => x.locator(".cf-ptoast", { hasText: m }).count()))).reduce((x, y) => x + y);
  await poll(() => said("DM: Poisoned.")).toBe(1);
  for (const x of both) await expect(chip(x, "Poisoned")).toBeVisible({ timeout: 45_000 });
  // The DM ends it.
  await t.cond(a.h, "poisoned", false);
  await Promise.all(both.map(wake));
  await poll(() => said("DM: Poisoned ended.")).toBe(1);
  await poll(() => said("DM: Poisoned")).toBeLessThanOrEqual(2); // one a device, the latest
  await poll(() => condsOf(a.h)).toEqual([]);
  await idle(t);
  // The DM sets Prone, the player clears it.
  await t.cond(a.h, "prone", true);
  await wake(a.page);
  await chip(a.page, "Prone").click();
  await expect(chip(a.page, "Prone")).toHaveCount(0);
  await idle(t);
  for (let i = 0; i < 4; i++) (await Promise.all(both.map(wake)), await a.page.waitForTimeout(700));
  expect(condsOf(a.h)).toEqual([]);
  for (const x of both) await expect(chip(x, "Prone")).toHaveCount(0);
  // Already on, or already off: nothing changes, nothing is said, and it counts as applied.
  await a.page.locator(".cf-conds").getByRole("button", { name: "+ Prone" }).click();
  await poll(() => condsOf(a.h)).toEqual(["prone"]);
  const dup = [(await t.cond(a.h, "prone", true)).id, (await t.cond(a.h, "stunned", false)).id];
  await wake(a.page);
  await idle(t);
  expect(condsOf(a.h)).toEqual(["prone"]);
  expect(sql(`select string_agg(status || (saved_at is not null), ',') from cf_events where id in (${dup})`)).toBe("appliedtrue,appliedtrue");
  expect(await said("Stunned")).toBe(0);
});

test("a condition picked up by a device that closed before saving is applied by the next one, once, within 24 hours", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "ib", "Bors");
  await sit(t, a);
  const lost = async (c, on, ago = "1 minute") => {
    const e = (await t.cond(a.h, c, on)).id;
    await claim(a, e);
    sql(`update cf_events set applied_at = now() - interval '1 minute', created_at = now() - interval '${ago}' where id = ${e}`);
    return e;
  };
  await lost("prone", true);
  await wake(a.page);
  await poll(() => condsOf(a.h)).toEqual(["prone"]);
  await idle(t);
  await chip(a.page, "Prone").click();
  await poll(() => condsOf(a.h)).toEqual([]);
  for (let i = 0; i < 3; i++) (await wake(a.page), await a.page.waitForTimeout(600));
  expect(condsOf(a.h)).toEqual([]); // once
  // Over a day old, picked up or not: never.
  await lost("stunned", true, "25 hours");
  const p = (await t.cond(a.h, "blinded", true)).id;
  sql(`update cf_events set created_at = now() - interval '25 hours' where id = ${p}`);
  expect((await t.read()).waiting_conditions).toEqual([]);
  // A lost one from before a newer change to the same condition doesn't undo it.
  const old = (await t.cond(a.h, "charmed", true)).id;
  await claim(a, old);
  await t.cond(a.h, "charmed", false);
  await wake(a.page);
  await idle(t);
  sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${old}`);
  for (let i = 0; i < 3; i++) (await wake(a.page), await a.page.waitForTimeout(600));
  expect(condsOf(a.h)).toEqual([]);
  await expect(a.msgs).toHaveCount(0);
  // Under a day: by itself, and it says how old it is.
  const w = (await t.cond(a.h, "deafened", true)).id;
  sql(`update cf_events set created_at = now() - interval '3 hours' where id = ${w}`);
  await wake(a.page);
  await expect(a.msgs).toContainText("DM: Deafened, sent 3 hours ago.");
  await poll(() => condsOf(a.h)).toEqual(["deafened"]);
});

test("damage and a condition sent together both apply", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "ic", "Bors"),
    two = await second(browser, a);
  await sit(t, a);
  const { max } = hpOf(a.h);
  await Promise.all([t.hp(a.h, "damage", 5), t.cond(a.h, "prone", true), t.hp(a.h, "heal", 2), t.cond(a.h, "poisoned", true)]);
  const r = await t.read(),
    { hp, conditions } = seat(r, a.h).now;
  expect(conditions).toEqual(["prone", "poisoned"]);
  await Promise.all([wake(a.page), wake(two)]);
  await poll(async () => (await t.read()).waiting.length, 60_000).toBe(0);
  await idle(t);
  expect(hpOf(a.h).hp).toBe(hp); // the heal may come first, at full HP
  expect([max - 3, max - 5]).toContain(hp);
  expect(condsOf(a.h).sort()).toEqual(["poisoned", "prone"]);
});

test("the DM ending concentration does what End it does, on other heroes too, but not to a newer spell", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "id", "Aria"),
    b = await heroOn(browser, "ie", "Bors"),
    p = await start(a);
  await joinParty(a.id, p.id, b.id, b.h);
  await sit(t, a);
  // Aria holds Bless on Bors: as the sheet saves it after casting.
  const bless = async () => {
    const ref = `bl_${tag()}${tag()}`;
    await rpc("cf_send", { p_profile: a.id, p_from: a.h, p_to: b.h, p_kind: "buff", p_payload: { name: "Bless", type: "buff", conc: true, spell: "Bless" }, p_key: ref });
    await save(a, a.h, { concentration: "Bless", cfKeep: { [ref]: { to: b.h, toName: "Bors", name: "Bless", spell: "Bless", conc: true } } });
    await wake(b.page);
    await poll(() => (playOf(b.h).effects || []).map((x) => x.id)).toEqual([ref]);
    await wake(a.page);
    await poll(async () => (await storage(a.page, CHARS)).find((c) => c.id === a.h).play.concentration).toBe("Bless");
    return ref;
  };
  const gone = async (ref) => {
    await poll(() => sql(`select count(*) from cf_events where kind = 'buff_end' and payload->>'ref' = '${ref}'`)).toBe("1");
    await wake(b.page);
    await poll(() => playOf(b.h).effects || []).toEqual([]);
    expect(Object.keys(playOf(a.h).cfKeep || {})).toEqual([]);
  };
  const r1 = await bless();
  await t.end(a.h, "Bless");
  await wake(a.page);
  await expect(a.msgs).toContainText("DM: Concentration on Bless ended.");
  await poll(() => playOf(a.h).concentration).toBe(null);
  await gone(r1);
  await idle(t);
  // The player has moved on to Hex: Hex stays, and nothing is said.
  await expect(a.msgs).toHaveCount(0, { timeout: 25_000 }); // goes by itself
  await save(a, a.h, { concentration: "Hex" });
  const e = (await t.end(a.h, "Bless")).id;
  await wake(a.page);
  await idle(t);
  expect(playOf(a.h).concentration).toBe("Hex");
  expect(sql(`select status from cf_events where id = ${e}`)).toBe("applied");
  await expect(a.msgs).toHaveCount(0);
  // A name longer than the DM is shown still matches.
  const long = "Zz".repeat(70);
  await save(a, a.h, { concentration: long });
  await t.end(a.h, seat(await t.read(), a.h).concentration);
  await wake(a.page);
  await poll(() => playOf(a.h).concentration).toBe(null);
});

for (const [name, opts] of [
  ["1440 mouse", { viewport: { width: 1440, height: 900 } }],
  ["1024 touch", { viewport: { width: 1024, height: 768 }, hasTouch: true }],
  ["390 touch", PHONE],
])
  test(`condition messages and chips fit and work at ${name}`, async ({ browser }) => {
    const touch = !!opts.hasTouch,
      press = (l) => (touch ? l.tap() : l.click()),
      a = await heroOn(browser, "zc", "Bors", opts),
      t = await dm();
    await sit(t, a);
    await save(a, a.h, { concentration: "Protection from Evil and Good" });
    for (const c of ["prone", "poisoned", "incapacitated"]) await t.cond(a.h, c, true);
    await wake(a.page);
    await expect(a.msgs).toContainText("DM: Incapacitated.");
    for (const n of ["Prone", "Poisoned", "Incapacitated"]) await expect(chip(a.page, n)).toBeVisible();
    await expect(a.page.locator(".cf-cond-conc")).toContainText("Protection from Evil and Good");
    const check = async (what) => {
      expect(await a.page.evaluate(() => document.documentElement.scrollWidth - innerWidth), what).toBeLessThanOrEqual(0);
      expect(await contrastFailures(a.page), what).toEqual([]);
      for (const l of [...(await a.msgs.locator(".cf-ptoast").all()), ...(await a.page.locator(".cf-conds .cf-cond").all())]) {
        const r = await l.boundingBox();
        expect(r.x, what).toBeGreaterThanOrEqual(0);
        expect(r.x + r.width, what).toBeLessThanOrEqual(opts.viewport.width);
      }
      process.env.CF_SHOTS && (await a.page.screenshot({ path: `${process.env.CF_SHOTS}/${what}-${opts.viewport.width}.png` }));
    };
    await check("cond");
    // A newer message about the same condition takes the older one's place.
    await t.cond(a.h, "poisoned", false);
    await wake(a.page);
    await expect(a.msgs).toContainText("DM: Poisoned ended.");
    await expect(a.msgs.getByText("DM: Poisoned", { exact: false })).toHaveCount(1);
    await t.cond(a.h, "poisoned", true);
    await wake(a.page);
    await expect(chip(a.page, "Poisoned")).toBeVisible();
    await t.end(a.h, "Protection from Evil and Good");
    await wake(a.page);
    await expect(a.msgs).toContainText("DM: Concentration on Protection from Evil and Good ended.");
    await expect(a.page.locator(".cf-cond-conc")).toHaveCount(0);
    await check("cond-end");
    await press(a.msgs.locator(".cf-ptoast", { hasText: "Concentration" }).getByRole("button", { name: "Dismiss" }));
    await expect(a.msgs.locator(".cf-ptoast", { hasText: "Concentration" })).toHaveCount(0);
    await expect(a.msgs).toHaveCount(0, { timeout: 25_000 });
    await press(chip(a.page, "Prone"));
    await expect(chip(a.page, "Prone")).toHaveCount(0);
    await poll(() => condsOf(a.h).sort()).toEqual(["incapacitated", "poisoned"]);
    await check("cond-chips");
  });
