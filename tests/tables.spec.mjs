// DM tables: a DM's map (another site) makes a table, invites heroes, and sends
// damage and healing to the ones whose players joined. The DM's side is played
// here with plain calls to the cf_table_* functions.
// Runs against the local Supabase stand-in, like cloud.spec.mjs.
import { test, expect } from "@playwright/test";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { CHARS, PHONE, storage, view, contrastFailures } from "./helpers.mjs";
import { PGRST, DB, CLOUD, device, rpc, sql, uniq, cleanup, offline, useProfile, profileId, heroesOf, rtPump, rtListening, rtSent, join as joinParty } from "./cloud/helpers.mjs";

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
    undo: (hero, of, key = `un_${tag()}${tag()}`) => t.call("undo", { p_hero: hero, p_of: of, p_event_key: key }),
    // on: true or false; end(): the DM ends concentration on a spell.
    cond: (hero, condition, on, key = `ev_${tag()}${tag()}`, more = {}) => t.call("condition", { p_hero: hero, p_condition: condition, p_on: on, p_event_key: key, ...more }),
    end: (hero, spell, key) => t.cond(hero, "concentrating", false, key, { p_spell: spell }),
    // Initiative: one hero, or a list of entries.
    inits: (list) => t.call("initiative", { p_heroes: list }),
    init: async (hero, state, roll_id, more = {}) => {
      const x = await t.inits([{ hero, state, roll_id, ...more }]);
      return x.heroes ? x.heroes[0] : x;
    },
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
  expect(await t.read()).toEqual({ v: 1, undo: true, table: { id: t.id, name: t.name, room: null, channel: null }, party: null, invites: [], heroes: [], waiting: [], waiting_conditions: [] });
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
    ["condition", { p_hero: "x", p_condition: "prone", p_on: true, p_event_key: "12345678" }], ["initiative", { p_heroes: [] }]])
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
  expect(r.heroes).toEqual([{ id: a.h, name: "Bors", portrait: hash, joined_at: expect.any(String), updated_at: expect.any(String), hp: 20, temp: 0, ward: 0, max: 30, ac: 16, speed: 30, darkvision: 60, conditions: [], exhaustion: 0, concentration: null, tickets: [], initiative_bonus: null, initiative: null, undoing: [], now: { hp: 20, temp: 0, ward: 0, conditions: [], concentration: null } }]);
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

// ---- Initiative and the map's tickets ----

const roll = async (p, h, id, die, total, mode = "normal") => (await rpc("cf_table_roll", { p_profile: p.id, p_hero: h, p_roll_id: id, p_die: die, p_total: total, p_mode: mode })).body;
const ticket = async (p, h, hash) => (await rpc("cf_table_ticket", { p_profile: p.id, p_hero: h, p_hash: hash })).body;
const hashOf = (t) => createHash("sha256").update("cf-ticket:" + t).digest("hex");

test("the map asks for initiative; the first total for a roll stays, unless the DM forces another", async () => {
  const t = await dm(),
    a = await prof("ra", "Bors", "Bea");
  await sit(t, a);
  const obj = (state, roll_id, more = {}) => ({ hero: a.h, roll_id, state, total: null, die: null, mode: null, by: null, ...more });
  const stored = async () => seat(await t.read(), a.h).initiative;
  expect(await stored()).toBe(null);
  expect(await t.init(a.h, "ask", "r1")).toEqual(obj("ask", "r1"));
  expect(await stored()).toEqual(obj("ask", "r1"));
  // The sheet rolls; the DM's own total, and a second roll, come too late.
  const won = { total: 17, die: 14, mode: "adv", by: "sheet" };
  expect(await roll(a, a.h, "r1", 14, 17, "adv")).toEqual(obj("ask", "r1", won));
  expect(await roll(a, a.h, "r1", 2, 5)).toEqual(obj("ask", "r1", won));
  expect(await t.init(a.h, "set", "r1", { total: 9 })).toEqual(obj("set", "r1", won));
  // next, turn and asking again keep it.
  for (const s of ["next", "turn", "ask"]) expect(await t.init(a.h, s, "r1"), s).toEqual(obj(s, "r1", won));
  expect(await t.init(a.h, "set", "r1", { total: 9, force: true })).toEqual(obj("set", "r1", { total: 9, by: "dm" }));
  expect(await stored()).toEqual(obj("set", "r1", { total: 9, by: "dm" }));
  // A new roll clears it, and the old one is refused.
  expect(await t.init(a.h, "ask", "r2")).toEqual(obj("ask", "r2"));
  expect((await roll(a, a.h, "r1", 14, 17)).message).toBe("cf:no-roll");
  expect(await t.init(a.h, "set", "r2", { total: -3 })).toEqual(obj("set", "r2", { total: -3, by: "dm" }));
  expect(await roll(a, a.h, "r2", 14, 17)).toEqual(obj("set", "r2", { total: -3, by: "dm" }));
  expect(await t.init(a.h, "turn", "r3")).toEqual(obj("turn", "r3"));
  // "set" without a total ends the turn and keeps what's there, which may be nothing.
  expect(await t.init(a.h, "set", "r3")).toEqual(obj("set", "r3"));
  expect(await roll(a, a.h, "r3", 14, 17, "adv")).toEqual(obj("set", "r3", won));
  await t.init(a.h, "turn", "r3");
  expect(await t.init(a.h, "set", "r3")).toEqual(obj("set", "r3", won));
  // Off hides it and takes no roll, but the same roll comes back with its total.
  expect(await t.init(a.h, "off", "r3")).toEqual(obj("off", "r3", won));
  expect(await stored()).toBe(null);
  expect((await inbox(a)).table_initiative).toEqual([]);
  expect((await roll(a, a.h, "r3", 2, 5)).message).toBe("cf:no-roll");
  for (const s of ["ask", "set", "next", "turn"]) {
    expect(await t.init(a.h, s, "r3"), s).toEqual(obj(s, "r3", won));
    await t.init(a.h, "off", "r3");
  }
  expect(await t.init(a.h, "ask", "r4")).toEqual(obj("ask", "r4"));
  await t.init(a.h, "off", "r4");
  expect((await roll(a, a.h, "r4", 2, 5)).message).toBe("cf:no-roll");
  expect(await t.init(a.h, "ask", "r4")).toEqual(obj("ask", "r4"));
  expect(await roll(a, a.h, "r4", 14, 17, "adv")).toEqual(obj("ask", "r4", won));
  // Two for one hero count in order, and are answered once.
  expect(await t.inits([{ hero: a.h, state: "set", roll_id: "r5", total: 4 }, { hero: a.h, state: "next", roll_id: "r5", total: 6 }])).toEqual({ heroes: [obj("next", "r5", { total: 4, by: "dm" })] });
  // Only heroes at this table; several at once.
  await sit(t, a, a.heroes[1]);
  const r = await t.inits([{ hero: "nobody", state: "ask", roll_id: "g1" }, { hero: a.heroes[1], state: "next", roll_id: "g1" }, { hero: a.h, state: "turn", roll_id: "g2" }]);
  expect(r.heroes.map((x) => [x.hero, x.state, x.roll_id])).toEqual([[a.heroes[1], "next", "g1"], [a.h, "turn", "g2"]]);
  expect(await t.inits([])).toEqual({ heroes: [] });
});

test("initiative from the map and the sheet is checked", async () => {
  const t = await dm(),
    a = await prof("rb", "Bors"),
    b = await prof("rc", "Other"),
    u = await dm();
  await sit(t, a);
  await sit(u, b);
  const bad = { error: "cf:bad-payload" };
  for (const l of [null, {}, "x", [1], [null], [{}], Array.from({ length: 51 }, () => ({ hero: a.h, state: "ask", roll_id: "r" }))]) expect(await t.inits(l), JSON.stringify(l)?.slice(0, 60)).toEqual(bad);
  for (const [s, id, m] of [["roll", "r1"], [null, "r1"], ["ask", ""], ["ask", "has space"], ["ask", "x".repeat(41)], ["ask", 5], ["set", "r1", { force: true }], ["set", "r1", { total: 81 }], ["set", "r1", { total: -31 }],
    ["set", "r1", { total: 1.5 }], ["set", "r1", { total: "9" }], ["set", "r1", { total: 9, force: "yes" }]])
    expect(await t.init(a.h, s, id, m), JSON.stringify([s, id, m])).toEqual(bad);
  // One bad entry changes nothing.
  expect(await t.inits([{ hero: a.h, state: "ask", roll_id: "r1" }, { hero: a.h, state: "x", roll_id: "r1" }])).toEqual(bad);
  expect(seat(await t.read(), a.h).initiative).toBe(null);
  expect((await rpc("cf_table_initiative", {})).body).toEqual({ error: "cf:bad-table" });
  const id = "aZ09_-".padEnd(40, "x");
  await t.init(a.h, "ask", id);
  // Another table's key, and another profile.
  expect(await u.inits([{ hero: a.h, state: "set", roll_id: id, total: 3 }])).toEqual({ heroes: [] });
  expect((await roll(b, a.h, id, 10, 10)).message).toBe("cf:no-hero");
  for (const [d, n, m] of [[0, 5, "normal"], [21, 5, "normal"], [null, 5, "normal"], [5, 81, "normal"], [5, -31, "normal"], [5, null, "normal"], [5, 5, "advantage"], [5, 5, null]])
    expect((await roll(a, a.h, id, d, n, m)).message, `${d} ${n} ${m}`).toBe("cf:bad-payload");
  expect(seat(await t.read(), a.h).initiative).toMatchObject({ roll_id: id, total: null });
  expect(await roll(a, a.h, id, 20, 80, "dis")).toMatchObject({ total: 80, mode: "dis" });
  sql(`insert into cf_rate (key, minute, n) select 'write:' || x, date_trunc('minute', now()) + i * interval '1 minute', 60 from generate_series(0, 2) i, unnest(array['${t.id}', '${a.id}']) x on conflict (key, minute) do update set n = 60`);
  expect(await t.init(a.h, "next", id)).toEqual({ error: "cf:rate", retry_after: expect.any(Number) });
  expect((await roll(a, a.h, id, 1, 1)).message).toBe("cf:rate");
});

test("two totals at the same moment, from the sheet and the map: one wins and both are told", async () => {
  const t = await dm(),
    a = await prof("rd", "Bors");
  await sit(t, a);
  const by = {};
  for (let i = 0; i < 24; i++) {
    const id = "same-" + i;
    await t.init(a.h, "ask", id);
    const both = [() => roll(a, a.h, id, 10, 13), () => t.init(a.h, "set", id, { total: 5 })];
    i % 2 && both.reverse();
    const res = await Promise.all(both.map((f) => f())),
      kept = seat(await t.read(), a.h).initiative;
    for (const x of res) expect([x.total, x.by, x.die]).toEqual([kept.total, kept.by, kept.die]);
    expect([13, 5]).toContain(kept.total);
    by[kept.by] = 1;
    if (i % 10 === 9) sql(`delete from cf_rate where key in ('write:${t.id}', 'write:${a.id}')`);
  }
});

test("each profile hears about its own heroes' initiative only, at once", async () => {
  const t = await dm(),
    a = await prof("re", "Bors"),
    b = await prof("rf", "Aria");
  await sit(t, a);
  await sit(t, b);
  const topic = "cf-user-" + sql(`select topic from cf_profiles where id = '${a.id}'`),
    sent = () => Number(sql(`select count(*) from realtime.messages where topic = '${topic}'`));
  expect((await inbox(a)).table_initiative).toEqual([]);
  let n = sent();
  await t.inits([{ hero: a.h, state: "ask", roll_id: "r1" }, { hero: b.h, state: "ask", roll_id: "r1" }]);
  expect(sent()).toBe(++n);
  expect((await inbox(a)).table_initiative).toEqual([{ hero: a.h, roll_id: "r1", state: "ask", total: null }]);
  await t.init(b.h, "turn", "r1");
  await t.init(a.h, "ask", "r1"); // nothing new
  expect(sent()).toBe(n);
  await roll(a, a.h, "r1", 4, 6);
  expect(sent()).toBe(++n); // its other devices
  const box = await inbox(a);
  expect(box.table_initiative).toEqual([{ hero: a.h, roll_id: "r1", state: "ask", total: 6 }]);
  expect(JSON.stringify(box)).not.toContain(t.key);
  expect([box.table_events, box.table_conditions, box.events]).toEqual([[], [], []]);
});

test("the map's tickets: the newest 5 for 10 minutes, for the hero's own profile, at a table", async () => {
  const t = await dm(),
    a = await prof("rg", "Bors"),
    b = await prof("rh", "Other");
  const hs = Array.from({ length: 7 }, (_, i) => hashOf(String(i).repeat(32)));
  expect(await ticket(a, a.h, hs[0])).toBe(false); // at no table
  await sit(t, a);
  await sit(t, b);
  const live = async (h = a.h) => seat(await t.read(), h).tickets;
  for (const x of hs.slice(0, 5)) expect(await ticket(a, a.h, x)).toBe(true);
  expect((await live()).sort()).toEqual(hs.slice(0, 5).sort());
  expect(await ticket(a, a.h, hs[4])).toBe(true); // sent twice
  for (const x of hs.slice(5)) await ticket(a, a.h, x);
  expect((await live()).sort()).toEqual(hs.slice(2).sort());
  expect(await live(b.h)).toEqual([]);
  expect((await ticket(b, a.h, hs[0])).message).toBe("cf:no-hero");
  for (const x of [null, "", "x", hs[0].toUpperCase(), hs[0] + "0", "g".repeat(64)]) expect((await ticket(a, a.h, x)).message, x).toBe("cf:bad-payload");
  sql(`update cf_table_tickets set created_at = now() - interval '9 minutes' where hash = '${hs[5]}'`);
  sql(`update cf_table_tickets set created_at = now() - interval '11 minutes' where hash in ('${hs[2]}', '${hs[3]}', '${hs[4]}')`);
  expect((await live()).sort()).toEqual([hs[5], hs[6]].sort());
  await rpc("cf_table_leave", { p_profile: a.id, p_hero: a.h });
  expect(sql(`select count(*) from cf_table_tickets where hero_id = '${a.h}'`)).toBe("0");
});

test("initiative ends after 12 hours, on leaving, being removed or moving; HP and conditions aren't touched", async () => {
  const t = await dm(),
    u = await dm(),
    a = await prof("ri", "Bors");
  await sit(t, a);
  await save(a, a.h, { hp: 12, temp: 2, conditions: ["prone"] });
  await t.hp(a.h, "damage", 3);
  await t.cond(a.h, "stunned", true);
  const keep = async (x = t) => {
    const r = await x.read(),
      { initiative, tickets, ...rest } = seat(r, a.h);
    return JSON.stringify([rest.hp, rest.temp, rest.conditions, rest.now, r.waiting.length, r.waiting_conditions.length]);
  };
  const was = await keep(),
    rev = sql(`select rev from cf_heroes where id = '${a.h}'`);
  await t.init(a.h, "ask", "r1");
  await roll(a, a.h, "r1", 10, 12);
  await t.init(a.h, "turn", "r1");
  expect(await keep()).toBe(was);
  expect(sql(`select rev from cf_heroes where id = '${a.h}'`)).toBe(rev);
  sql(`update cf_table_members set init_at = now() - interval '11 hours' where hero_id = '${a.h}'`);
  expect(seat(await t.read(), a.h).initiative).toMatchObject({ total: 12 });
  sql(`update cf_table_members set init_at = now() - interval '13 hours' where hero_id = '${a.h}'`);
  expect(seat(await t.read(), a.h).initiative).toBe(null);
  expect((await inbox(a)).table_initiative).toEqual([]);
  expect((await roll(a, a.h, "r1", 1, 1)).message).toBe("cf:no-roll");
  expect(await t.init(a.h, "ask", "r1")).toMatchObject({ state: "ask", total: null }); // nothing left of the old one
  const gone = async () => {
    expect((await inbox(a)).table_initiative).toEqual([]);
    expect((await roll(a, a.h, "r1", 1, 1)).message).toBe("cf:no-roll");
  };
  await rpc("cf_table_leave", { p_profile: a.id, p_hero: a.h });
  await gone();
  expect(await t.init(a.h, "ask", "r1")).toBe(undefined);
  await sit(t, a);
  expect(seat(await t.read(), a.h).initiative).toBe(null);
  await t.init(a.h, "ask", "r1");
  await t.call("remove", { p_hero: a.h });
  await gone();
  await sit(t, a);
  await t.init(a.h, "ask", "r1");
  await ticket(a, a.h, hashOf("x"));
  await sit(u, a, a.h, { p_move: true });
  expect(seat(await u.read(), a.h)).toMatchObject({ initiative: null, tickets: [] });
  await gone();
});

test("the table reads the sheet's initiative bonus, null until the sheet has saved one", async () => {
  const t = await dm(),
    a = await prof("rj", "Bors");
  await sit(t, a);
  const got = async () => seat(await t.read(), a.h).initiative_bonus;
  expect(await got()).toBe(null);
  for (const [v, w] of [["3", 3], ["-1", -1], ["0", 0], ['"3"', null], ["null", null], ["[3]", null]]) {
    sql(`update cf_heroes set data = jsonb_set(data, '{cfSum,initiative}', '${v}') where id = '${a.h}'`);
    expect(await got(), v).toBe(w);
  }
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
  for (const x of ["cf_tables", "cf_table_members", "cf_table_invites", "cf_table_blocks", "cf_table_tickets", "cf_party_asks", "cf_party_out"])
    expect((await fetch(`${PGRST}/${x}`)).status, x).toBe(401);
  const open = sql(`select string_agg(p.proname, ',' order by p.proname) from pg_proc p where p.pronamespace = 'public'::regnamespace and (p.proname like 'cf\\_table%' or p.proname like 'cf\\_hp%' or p.proname like 'cf\\_cond%' or p.proname like 'cf\\_init%') and has_function_privilege('anon', p.oid, 'execute')`);
  expect(open.split(",")).toEqual(["cf_table_answer", "cf_table_block", "cf_table_close_room", "cf_table_condition", "cf_table_create", "cf_table_hp", "cf_table_initiative", "cf_table_invite", "cf_table_leave", "cf_table_new_key",
    "cf_table_party", "cf_table_portraits", "cf_table_read", "cf_table_remove", "cf_table_roll", "cf_table_room", "cf_table_search", "cf_table_start_party", "cf_table_ticket", "cf_table_undo"]);
});

// ---- Taking a hit or heal back ----
const undos = async (p) => (await inbox(p)).table_undos;
const evOf = (id) => JSON.parse(sql(`select row_to_json(e) from cf_events e where id = ${id}`));
const ek = () => `ev_${tag()}${tag()}`;

test("undo before a device has the change cancels it, at any age, and nothing can apply it", async () => {
  const t = await dm(),
    a = await prof("ua", "Bors");
  await sit(t, a);
  expect((await t.read()).undo).toBe(true);
  for (const age of ["0 hours", "30 hours"]) {
    const k = ek(),
      { id } = await t.hp(a.h, "damage", 5, k);
    sql(`update cf_events set created_at = now() - interval '${age}' where id = ${id}`);
    expect((await t.read()).waiting.map((x) => x.id)).toContain(id);
    expect(await t.undo(a.h, k)).toEqual({ id, status: "cancelled", touched: [] });
    const b = await inbox(a);
    expect([b.table_events, b.table_undos, b.events, b.hp]).toEqual([[], [], [], []]);
    expect((await claim(a, id)).ok).toBe(false);
    expect((await claim(a, id, "decline")).ok).toBe(false);
    expect((await claim(a, id, "settle")).ok).toBe(false);
    expect((await t.read()).waiting).toEqual([]);
    expect(await t.undo(a.h, k)).toEqual({ id, status: "cancelled", touched: [] });
    expect(seat(await t.read(), a.h).undoing).toEqual([]);
    // Sending the hit again with its key doesn't bring it back.
    expect(await t.hp(a.h, "damage", 5, k)).toEqual({ id, status: "undone" });
  }
  // One the player dropped never changed the hero.
  const k = ek(),
    { id } = await t.hp(a.h, "heal", 5, k);
  await claim(a, id, "decline");
  expect((await t.undo(a.h, k)).status).toBe("cancelled");
  expect(evOf(id).status).toBe("declined");
});

test("undo after it was applied goes to the hero's devices until a save has it reversed; repeats say where it stands", async () => {
  const t = await dm(),
    a = await prof("ub", "Bors");
  await sit(t, a);
  await save(a, a.h, { hp: 20 });
  const k = ek(),
    { id } = await t.hp(a.h, "damage", 5, k),
    rec = { k: "damage", at: 1, h: 5, x: ["death-saves", "concentration", "<b>"] };
  await claim(a, id);
  await save(a, a.h, { hp: 15, cfApplied: { [id]: rec } });
  const un = `un_${tag()}${tag()}`;
  expect(await t.undo(a.h, k, un)).toEqual({ id, status: "undoing", touched: ["concentration", "death-saves"] });
  for (const again of [un, `un_${tag()}${tag()}`]) expect(await t.undo(a.h, k, again)).toEqual({ id, status: "undoing", touched: ["concentration", "death-saves"] });
  expect(await undos(a)).toEqual([{ id, kind: "damage", to_hero: a.h, to_name: "Bors", payload: { amount: 5 }, settled: false }]);
  const b = await inbox(a);
  expect([b.table_events, b.events, b.hp]).toEqual([[], [], []]); // where an older app looks
  const rd = await t.read();
  expect(seat(rd, a.h)).toMatchObject({ hp: 15, now: { hp: 15 }, undoing: [k] });
  expect(rd.waiting).toEqual([]);
  // One device claims it. If it closes before saving, it's offered again after 20 seconds.
  expect((await Promise.all([claim(a, id, "settle"), claim(a, id, "settle")])).map((x) => x.ok).sort()).toEqual([false, true]);
  expect(await undos(a)).toEqual([]);
  sql(`update cf_events set settled_at = now() - interval '1 minute' where id = ${id}`);
  expect((await undos(a))[0].settled).toBe(true);
  // A save that still has the hit isn't the end of it; one with it reversed is.
  await save(a, a.h, { note: 1 });
  expect((await undos(a)).length).toBe(1);
  await save(a, a.h, { hp: 20, cfApplied: { [id]: { ...rec, u: 2 } } });
  expect(await undos(a)).toEqual([]);
  expect(seat(await t.read(), a.h)).toMatchObject({ hp: 20, now: { hp: 20 }, undoing: [] });
  expect((await t.undo(a.h, k)).status).toBe("undone");
  // An old copy with the hit comes back from the history: reversed again.
  await save(a, a.h, { hp: 15, cfApplied: { [id]: rec } });
  expect(await undos(a)).toMatchObject([{ id, settled: false }]);
  expect((await t.undo(a.h, k)).status).toBe("undoing");
  expect(seat(await t.read(), a.h).undoing).toEqual([k]);
  // A copy from before the hit has nothing to reverse.
  await save(a, a.h, { hp: 20, cfApplied: {} });
  expect(await undos(a)).toEqual([]);
});

test("undo checks the key, the hero and the hit, and has a day from when it was applied", async () => {
  const t = await dm(),
    u = await dm(),
    a = await prof("uc", "Bors", "Bren"),
    k = ek();
  await sit(t, a);
  await sit(t, a, a.hs?.[1] ?? sql(`select id from cf_heroes where profile_id = '${a.id}' and id <> '${a.h}'`));
  const other = sql(`select id from cf_heroes where profile_id = '${a.id}' and id <> '${a.h}'`),
    { id } = await t.hp(a.h, "damage", 5, k),
    ck = ek();
  await t.cond(a.h, "prone", true, ck);
  const err = async (x) => (await x).error;
  expect(await err(rpc("cf_table_undo", { p_key: "tk_nope", p_hero: a.h, p_of: k, p_event_key: ek() }).then((x) => x.body))).toBe("cf:bad-table");
  for (const bad of [null, "", "short", "has space 1", "x".repeat(65)]) expect(await err(t.undo(a.h, k, bad)), String(bad)).toBe("cf:bad-key");
  for (const of of [null, "", ek(), ck]) expect(await err(t.undo(a.h, of)), String(of)).toBe("cf:no-event");
  expect(await err(t.undo(other, k))).toBe("cf:no-event");
  expect(await err(t.undo(null, k))).toBe("cf:no-event");
  expect(await err(u.undo(a.h, k))).toBe("cf:no-event"); // another table's hit
  expect(evOf(id).status).toBe("pending");
  await claim(a, id);
  sql(`update cf_events set created_at = now() - interval '3 days', applied_at = now() - interval '25 hours' where id = ${id}`);
  expect(await err(t.undo(a.h, k))).toBe("cf:too-late");
  expect(evOf(id).status).toBe("applied");
  sql(`update cf_events set applied_at = now() - interval '23 hours' where id = ${id}`);
  expect((await t.undo(a.h, k)).status).toBe("undoing");
  sql(`update cf_events set applied_at = now() - interval '9 days' where id = ${id}`);
  // (No save ever had this one, so there's nothing left to reverse.)
  expect((await t.undo(a.h, k)).status).toBe("undone");
});

test("a hero that left: no undo, but one from before still reaches it", async () => {
  const t = await dm(),
    a = await prof("ud", "Bors");
  await sit(t, a);
  const [k1, k2] = [ek(), ek()],
    one = (await t.hp(a.h, "damage", 5, k1)).id,
    two = (await t.hp(a.h, "damage", 6, k2)).id;
  await claim(a, one);
  await claim(a, two);
  await save(a, a.h, { hp: 9, cfApplied: { [one]: { k: "damage", h: 5 }, [two]: { k: "damage", h: 6 } } });
  expect((await t.undo(a.h, k1)).status).toBe("undoing");
  await rpc("cf_table_leave", { p_profile: a.id, p_hero: a.h });
  expect((await t.undo(a.h, k2)).error).toBe("cf:not-joined");
  expect((await t.undo(a.h, k1)).status).toBe("undoing");
  expect((await undos(a)).map((x) => x.id)).toEqual([one]);
});

test("undo shares the minute's limit with HP changes; a repeat is free", async () => {
  const t = await dm(),
    a = await prof("ue", "Bors"),
    k = ek();
  await sit(t, a);
  await t.hp(a.h, "damage", 5, k);
  await t.undo(a.h, k);
  sql(`insert into cf_rate (key, minute, n) select 'hp:${t.id}', m, 60 from unnest(array[date_trunc('minute', now()), date_trunc('minute', now()) + interval '1 minute']) m on conflict (key, minute) do update set n = 60`);
  expect(await t.undo(a.h, ek())).toMatchObject({ error: "cf:rate", retry_after: expect.any(Number) });
  expect((await t.undo(a.h, k)).status).toBe("cancelled");
});

test("undo at the same moment as a claim, a save, another undo or leaving: one story, whichever is first", async () => {
  const t = await dm(),
    a = await prof("uf", "Bors");
  await sit(t, a);
  for (let i = 0; i < 12; i++) {
    sql("delete from cf_rate");
    const k = ek(),
      { id } = await t.hp(a.h, "damage", 1, k);
    // Against a device claiming it.
    const [u, u2, c] = await Promise.all([t.undo(a.h, k), t.undo(a.h, k), claim(a, id)]);
    expect([u.status, u2.status]).toEqual(Array(2).fill(c.ok ? "undoing" : "cancelled"));
    expect((await undos(a)).some((x) => x.id === id)).toBe(c.ok);
    await save(a, a.h, { cfApplied: {}, i });
    // Against the save that first has the hit: reversed afterwards, either way.
    const k2 = ek(),
      b = (await t.hp(a.h, "damage", 1, k2)).id;
    await claim(a, b);
    const [v] = await Promise.all([t.undo(a.h, k2), save(a, a.h, { cfApplied: { [b]: { k: "damage", h: 1 } }, i: -i - 1 })]);
    expect(v.status).toBe("undoing");
    expect((await undos(a)).map((x) => x.id)).toEqual([b]);
    // Against the save that has it reversed.
    await save(a, a.h, { cfApplied: { [b]: { k: "damage", h: 1, u: 1 } } });
    expect(await undos(a)).toEqual([]);
  }
  const k = ek(),
    { id } = await t.hp(a.h, "damage", 1, k),
    [u] = await Promise.all([t.undo(a.h, k), rpc("cf_table_leave", { p_profile: a.id, p_hero: a.h })]);
  expect(["cancelled", "cf:not-joined"]).toContain(u.status || u.error);
  expect(["undone", "declined"]).toContain(evOf(id).status);
});

test("a profile's devices see which changes another one has just taken, until a minute after the save", async () => {
  const t = await dm(),
    a = await prof("oa", "Bors"),
    b = await prof("ob", "Bren");
  await sit(t, a);
  const taken = async (p) => (await inbox(p)).taken,
    d = (await t.hp(a.h, "damage", 5)).id,
    c = (await t.cond(a.h, "prone", true)).id;
  expect(await taken(a)).toEqual([]);
  await claim(a, d);
  await claim(a, c);
  expect(await taken(a)).toEqual([{ id: d, hero: a.h, condition: null }, { id: c, hero: a.h, condition: "prone" }]);
  expect(await taken(b)).toEqual([]);
  // Not saved after 20 seconds: any device may apply it, as before.
  sql(`update cf_events set applied_at = now() - interval '30 seconds' where id = ${d}`);
  expect((await taken(a)).map((x) => x.id)).toEqual([c]);
  expect((await inbox(a)).table_events.map((x) => x.id)).toEqual([d]);
  await save(a, a.h, { cfApplied: { [d]: { k: "damage" }, [c]: { k: "condition" } } });
  expect((await taken(a)).map((x) => x.id)).toEqual([d, c]);
  sql(`update cf_events set saved_at = now() - interval '2 minutes' where id = ${d}`);
  expect((await taken(a)).map((x) => x.id)).toEqual([c]);
  // Replaced by a newer change to the same condition before a save had it: no copy
  // will ever have it, so nothing waits for it.
  const on = (await t.cond(a.h, "stunned", true)).id,
    off = (await t.cond(a.h, "stunned", false)).id;
  await claim(a, on);
  await claim(a, off);
  await save(a, a.h, { cfApplied: { [off]: { k: "condition" } } });
  expect(sql(`select saved_at is not null from cf_events where id = ${on}`)).toBe("t");
  expect((await taken(a)).map((x) => x.id)).toEqual([off]);
});

test("a profile's devices see which undos another one is busy with, until a while after the save", async () => {
  const t = await dm(),
    a = await prof("ob", "Bors"),
    b = await prof("oc", "Bren");
  await sit(t, a);
  const busy = async (p) => (await inbox(p)).undoing,
    k = ek(),
    d = (await t.hp(a.h, "damage", 5, k)).id;
  await claim(a, d);
  await save(a, a.h, { cfApplied: { [d]: { k: "damage" } } });
  await t.undo(a.h, k);
  expect(await busy(a)).toEqual([]); // nobody has it yet
  await claim(a, d, "settle");
  expect(await busy(a)).toEqual([{ id: d, hero: a.h }]);
  expect(await busy(b)).toEqual([]);
  const ago = (n) => sql(`update cf_events set settled_at = now() - interval '${n} seconds' where id = ${d}`);
  ago(21); // in no save: any device may do it now
  expect(await busy(a)).toEqual([]);
  expect((await inbox(a)).table_undos.map((x) => [x.id, x.settled])).toEqual([[d, true]]);
  await save(a, a.h, { cfApplied: { [d]: { k: "damage", u: 1 } } });
  expect(await busy(a)).toEqual([{ id: d, hero: a.h }]);
  ago(81);
  expect(await busy(a)).toEqual([]);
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
  // The address is what matters, not whether the page finished loading. A tab
  // that never gets one is listed with the reason, so a test can't miss it.
  page.context().on("page", (p) =>
    p.waitForURL(/thekeithlim/, { waitUntil: "commit", timeout: 10_000 }).then(
      () => (urls.push(p.url()), p.close().catch(() => {})),
      (e) => urls.push(`no map: ${p.url()} ${e.message}`),
    ),
  );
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
  await poll(() => urls.length).toBe(1);
  expect(urls[0]).toMatch(/^https:\/\/thekeithlim\.github\.io\/dungeonbinder\/#room=DRAGON-1234&t=[0-9a-f]{32}$/);
  await expect(a.bar).toContainText("At table “<b>Friday</b>”");
  await expect(a.msgs).toHaveCount(0);
  // On every view, and after a reload.
  await view(a.page, "Story");
  await a.page.reload();
  await expect(a.bar).toContainText("At table");
  // The map's preview copy, in a new room.
  await t.call("room", { p_room: "LICH-9", p_channel: "preview" });
  await wake(a.page);
  await expect(a.bar.getByRole("link", { name: "Open the map" })).toHaveAttribute("href", "https://thekeithlim.github.io/dungeonbinder/preview/#room=LICH-9");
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
    // Offline meanwhile, or the sheet could take it before it's made to look old.
    a.page.context().cfOffline = true;
    const { id } = await t.hp(a.h, "damage", n);
    sql(`update cf_events set created_at = now() - interval '${ago}' where id = ${id}`);
    a.page.context().cfOffline = false;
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

// A hero at a table, with hit(): send a change and wait until the sheet saved it.
const saved = (h) => JSON.parse(sql(`select data->'play' from cf_heroes where id = '${h}'`));
async function fight(browser, base, opts) {
  const t = await dm(),
    a = await heroOn(browser, base, "Bors", opts);
  await sit(t, a);
  const at = (id) => evOf(id).saved_at;
  return {
    t, a, max: hpOf(a.h).max,
    hit: async (n, kind = "damage", page = a.page) => {
      const k = ek(),
        { id } = await t.hp(a.h, kind, n, k);
      await wake(page);
      await poll(() => at(id)).not.toBeNull();
      return { k, id };
    },
    back: async (e, page = a.page) => {
      const r = await t.undo(a.h, e.k);
      if (page) {
        await wake(page);
        await poll(() => at(e.id)).not.toBeNull();
      }
      return r;
    },
    // Change the hero as another device would, and wait for this one to have it.
    // The mark is new each time: the values can be the ones it already had.
    set: async (play) => {
      play = { ...play, mark: tag() };
      await save(a, a.h, play);
      await wake(a.page);
      await poll(async () => {
        const p = (await storage(a.page, CHARS)).find((c) => c.id === a.h).play;
        return Object.keys(play).every((k) => JSON.stringify(p[k]) === JSON.stringify(play[k]));
      }).toBe(true);
    },
  };
}

for (const [name, opts] of [
  ["1440 mouse", { viewport: { width: 1440, height: 900 } }],
  ["1024 touch", { viewport: { width: 1024, height: 768 }, hasTouch: true }],
  ["390 touch", PHONE],
])
  test(`the DM takes back damage and healing, exactly, at ${name}`, async ({ browser }) => {
    const { t, a, max, hit, back, set } = await fight(browser, "ug", opts);
    const said = (x) => expect(a.msgs).toContainText(x);
    // From full HP, into temporary HP, and what's shown.
    await set({ temp: 3 });
    let e = await hit(5);
    expect(saved(a.h)).toMatchObject({ hp: max - 2, temp: 0 });
    expect(await back(e)).toMatchObject({ status: "undoing", touched: [] });
    expect(saved(a.h)).toMatchObject({ hp: null, temp: 3 });
    await said("The DM took back 5 damage to Bors. HP is now " + max);
    await expect(a.msgs).not.toContainText("DM: 5 damage"); // in its place
    expect(await a.page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    expect(await contrastFailures(a.page)).toEqual([]);
    process.env.CF_SHOTS && (await a.page.screenshot({ path: `${process.env.CF_SHOTS}/undo-${opts.viewport.width}.png` }));
    const no = a.msgs.getByRole("button", { name: "Dismiss" });
    opts.hasTouch ? await no.tap() : await no.click();
    await expect(a.msgs).toHaveCount(0);
    // To 0 HP by more than it had: back by what it really lost. Concentration stays ended.
    await set({ temp: 0, hp: 4, concentration: "Bless" });
    e = await hit(9);
    expect(saved(a.h)).toMatchObject({ hp: 0, concentration: null });
    const more = await hit(2); // already at 0: a failed death save, no HP
    expect(saved(a.h).deathSaves.fail).toBe(1);
    expect(await back(more)).toMatchObject({ touched: ["death-saves"] });
    expect(saved(a.h)).toMatchObject({ hp: 0, deathSaves: { fail: 1 } });
    expect(await back(e)).toMatchObject({ touched: ["concentration"] });
    expect(saved(a.h)).toMatchObject({ hp: 4, concentration: null, deathSaves: { fail: 1 } });
    await said("Concentration that ended with it stays ended. Death saves stay as they are");
    // Healing that stopped at the maximum.
    await set({ hp: max - 2, deathSaves: { success: 0, fail: 0 } });
    e = await hit(8, "heal");
    expect(saved(a.h).hp).toBeNull();
    await back(e);
    expect(saved(a.h).hp).toBe(max - 2);
    await said("took back 8 healing");
    // Again changes nothing.
    expect((await t.undo(a.h, e.k)).status).toBe("undone");
    await wake(a.page);
    await a.page.waitForTimeout(800);
    expect(saved(a.h).hp).toBe(max - 2);
  });

test("taking back a hit leaves later ones, and a hit and a heal both taken back leave nothing", async ({ browser }) => {
  const { a, max, hit, back } = await fight(browser, "uh"),
    play = () => saved(a.h),
    x = await hit(3),
    y = await hit(2);
  await back(x);
  expect(play().hp).toBe(max - 2);
  await back(y);
  expect(play().hp).toBeNull();
  for (const first of [0, 1]) {
    const both = [await hit(4), await hit(7, "heal")];
    expect(play().hp).toBeNull();
    await back(both[first]);
    expect(play().hp).toBe(first ? max - 4 : null);
    await back(both[1 - first]);
    expect(play().hp).toBeNull();
  }
});

test("a heal and then a hit to 0 HP, both taken back in either order", async ({ browser }) => {
  const { a, hit, back, set } = await fight(browser, "uq");
  for (const first of [0, 1]) {
    await set({ hp: 2 });
    const both = [await hit(4, "heal"), await hit(9)];
    expect(saved(a.h).hp).toBe(0);
    await back(both[first]);
    await back(both[1 - first]);
    expect(saved(a.h).hp).toBe(2);
  }
});

for (const [first, name] of [[0, "first"], [1, "second"]])
  test(`temporary HP come back when the ${name} of two hits is taken back first`, async ({ browser }) => {
    const { a, hit, back, set } = await fight(browser, "ur");
    await set({ hp: null, temp: 6 });
    const both = [await hit(2), await hit(3)];
    expect(saved(a.h).temp).toBe(1);
    await back(both[first]);
    await back(both[1 - first]);
    expect(saved(a.h).temp).toBe(6);
  });

test("temporary HP taken back never go on top of newer ones", async ({ browser }) => {
  const { a, hit, back, set } = await fight(browser, "uv");
  await set({ hp: null, temp: 5 });
  const x = await hit(5);
  await set({ temp: 8 });
  await back(x);
  expect(saved(a.h).temp).toBe(8);
});

test("after a long rest there's nothing left to give back", async ({ browser }) => {
  const { a, hit, back, set } = await fight(browser, "us");
  await set({ temp: 5 });
  const x = await hit(8),
    y = await hit(2, "heal");
  expect(saved(a.h).hp).not.toBeNull();
  await a.page.getByRole("button", { name: "Take a short or long rest" }).click();
  await a.page.getByRole("menuitem", { name: /Long rest/ }).click();
  await a.page.getByRole("dialog").getByRole("button", { name: /Finish long rest/ }).click();
  await poll(() => saved(a.h).hp).toBeNull();
  await back(x);
  await back(y);
  expect(saved(a.h)).toMatchObject({ hp: null, temp: 0 });
});

test("the Arcane Ward gets back what it took, up to its maximum", async ({ browser }) => {
  const { a, hit, back, set } = await fight(browser, "ui");
  // An Abjuration wizard of level 6, as another device would save it.
  sql(`update cf_heroes set data = data || '{"classId": "wizard", "subclassId": "abjuration", "level": 6}', rev = rev + 1, updated_at = now() where id = '${a.h}'`);
  await wake(a.page);
  const ward = a.page.getByRole("group", { name: "Arcane Ward" });
  await expect(ward).toBeVisible();
  const max = Number((await ward.innerText()).match(/Max (\d+)/)[1]);
  await set({ ward: max - 1, hp: 9 });
  const e = await hit(max + 1);
  expect(saved(a.h)).toMatchObject({ ward: 0, hp: 7 });
  await set({ ward: 3 }); // recharged since
  await back(e);
  expect(saved(a.h)).toMatchObject({ ward: max, hp: 9 });
});

test("a hit taken back while the sheet is closed is reversed when it opens, and in the party log", async ({ browser }) => {
  const { t, a, max, hit, back } = await fight(browser, "uj");
  await start(a);
  const e = await hit(5);
  await a.page.goto("about:blank");
  expect((await back(e, null)).status).toBe("undoing");
  expect(seat(await t.read(), a.h).hp).toBe(max - 5);
  await a.page.goto(`./#/sheet/${a.h}`);
  await poll(() => seat0(a.h)).toBe(max);
  await poll(async () => seat(await t.read(), a.h).hp).toBe(max);
  await view(a.page, "Story");
  await expect(a.page.getByRole("list", { name: "Party log" })).toContainText("DM: 5 damage to Bors (undone)");
  // One that was still waiting: the sheet never applies it, nor says anything.
  await a.page.goto("about:blank");
  const k = ek();
  await t.hp(a.h, "damage", 7, k);
  expect((await t.undo(a.h, k)).status).toBe("cancelled");
  await a.page.goto(`./#/sheet/${a.h}`);
  await wake(a.page);
  await a.page.waitForTimeout(1500);
  expect(hpOf(a.h).hp).toBe(max);
  await expect(a.msgs).toHaveCount(0);
});
const seat0 = (h) => hpOf(h).hp;

test("with two devices open a hit is taken back once, also when the first closes before saving", async ({ browser }) => {
  const { t, a, max, hit } = await fight(browser, "uk"),
    two = await second(browser, a);
  const has = async (page, id, u) => poll(async () => { await wake(page); return !!(await storage(page, CHARS)).find((c) => c.id === a.h).play.cfApplied?.[id]?.[u ? "u" : "at"]; }).toBe(true);
  const e = await hit(6);
  await has(two, e.id);
  await t.undo(a.h, e.k);
  await Promise.all([wake(a.page), wake(two)]);
  await poll(() => hpOf(a.h).hp).toBe(max);
  for (const x of [a.page, two]) await has(x, e.id, true);
  for (let i = 0; i < 2; i++) (await Promise.all([wake(a.page), wake(two)]), await two.waitForTimeout(600));
  expect(hpOf(a.h).hp).toBe(max);
  await expect(two.locator(".cf-ptoast", { hasText: "another device at the same time" })).toHaveCount(0);
  // Claimed by a device that never saved it.
  const f = await hit(4);
  await has(two, f.id);
  await offline(a.page, true);
  await offline(two, true);
  await t.undo(a.h, f.k);
  await claim(a, f.id, "settle");
  sql(`update cf_events set settled_at = now() - interval '1 minute' where id = ${f.id}`);
  await offline(two, false);
  await wake(two);
  await poll(() => hpOf(a.h).hp).toBe(max);
  await offline(a.page, false);
  await wake(a.page);
  await has(a.page, f.id, true);
  expect(hpOf(a.h).hp).toBe(max);
});

test("a hit that was claimed but never saved, then taken back, isn't applied or reversed", async ({ browser }) => {
  const { t, a, max } = await fight(browser, "ul"),
    k = ek();
  a.page.context().cfOffline = true;
  const { id } = await t.hp(a.h, "damage", 6, k);
  await claim(a, id);
  sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${id}`);
  // No save had it and the device is long gone: the saved HP is right as it is.
  expect((await t.undo(a.h, k)).status).toBe("undoing");
  expect(seat(await t.read(), a.h)).toMatchObject({ hp: max, undoing: [] });
  expect((await t.undo(a.h, k)).status).toBe("undone");
  a.page.context().cfOffline = false;
  for (let i = 0; i < 3; i++) (await wake(a.page), await a.page.waitForTimeout(500));
  expect(hpOf(a.h).hp).toBe(max);
});

test("a hit in the more-than-a-day-late prompt leaves it when the DM takes it back", async ({ browser }) => {
  const { t, a, max } = await fight(browser, "um"),
    k = ek();
  a.page.context().cfOffline = true;
  const { id } = await t.hp(a.h, "damage", 4, k);
  sql(`update cf_events set created_at = now() - interval '30 hours' where id = ${id}`);
  a.page.context().cfOffline = false;
  await wake(a.page);
  const q = a.msgs.locator(".cf-ptoast", { hasText: "4 damage" });
  await expect(q).toContainText("30 hours ago");
  expect((await t.undo(a.h, k)).status).toBe("cancelled");
  // Tapped before the sheet heard of it: not applied.
  await q.getByRole("button", { name: "Apply" }).click();
  await expect(q).toHaveCount(0);
  await wake(a.page);
  await a.page.waitForTimeout(700);
  expect(hpOf(a.h).hp).toBe(max);
});

test("a hit applied by the app from before this is taken back by its amount, up to the maximum", async ({ browser }) => {
  const { a, max, hit, back, set } = await fight(browser, "un");
  for (const [n, from, to] of [[5, max, null], [6, 4, Math.min(max, 6)]]) {
    await set({ hp: from === max ? null : from });
    const e = await hit(n),
      ap = { ...saved(a.h).cfApplied, [e.id]: { k: "damage", at: Date.now() } }; // as it noted it
    await set({ cfApplied: ap });
    await back(e);
    expect(saved(a.h).hp).toBe(to);
  }
});

test("records are kept while the DM can take a change back", async ({ browser }) => {
  const { a, max, hit, back, set } = await fight(browser, "uo"),
    e = await hit(3),
    now = Date.now(),
    many = (from, n, at) => Object.fromEntries(Array.from({ length: n }, (_, i) => [from + i, { k: "temp_hp", at }]));
  // 150 newer ones from today, and 150 older ones from last week.
  await set({ cfApplied: { ...many(1, 150, now - 7 * 864e5), ...saved(a.h).cfApplied, ...many(9e8, 150, now) } });
  await hit(1);
  const ks = Object.keys(saved(a.h).cfApplied);
  expect(ks.length).toBe(152);
  await back(e);
  expect(saved(a.h).hp).toBe(max - 1);
});

test("the sheet saves speed and darkvision for the table", async ({ browser }) => {
  const a = await heroOn(browser, "bg", "Bors");
  const s = JSON.parse(sql(`select data->'cfSum' from cf_heroes where id = '${a.h}'`));
  expect(s).toEqual({ max: expect.any(Number), ac: expect.any(Number), speed: expect.any(Number), darkvision: expect.any(Number), initiative: expect.any(Number) });
  expect(s.speed).toBeGreaterThan(0);
});

test("before the database is updated, the sheet shows nothing about tables and healing still works", async ({ browser }) => {
  const a = await heroOn(browser, "bh", "Bors"),
    b = await prof("bi", "Aria"),
    p = await start(b);
  await a.page.route(`${CLOUD}/rest/v1/rpc/cf_inbox`, async (r) => {
    const { tables, table_invites, table_events, table_conditions, table_initiative, table_undos, taken, undoing, asks, blocked, ...old } = await (await r.fetch({ url: `${PGRST}/rpc/cf_inbox` })).json();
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

for (const inParty of [false, true])
  test(`a hit one device applies shows on the other in seconds, ${inParty ? "through the party's channel" : "with no party"}`, async ({ browser }) => {
    const { t, a, max } = await fight(browser, "iv"),
      topic = "realtime:cf-user-" + sql(`select topic from cf_profiles where id = '${a.id}'`);
    if (inParty) {
      const b = await prof("iw", "Bren");
      await joinParty(b.id, (await start(b)).id, a.id, a.h);
      await wake(a.page);
    }
    const two = await second(browser, a);
    await poll(() => rtListening(inParty ? "cf-party-" + partyOf(a.h) : topic.slice(9))).toBe(true);
    await two.waitForTimeout(1500);
    const n = rtSent.length,
      own = () => rtSent.slice(n).filter((m) => m.topic === topic).length;
    // Only the first device hears of the hit itself; the other has to hear of the save.
    const e = await t.hp(a.h, "damage", 5);
    await wake(a.page);
    await poll(async () => (await storage(two, CHARS)).find((c) => c.id === a.h).play.hp, 8000).toBe(max - 5);
    expect(evOf(e.id).saved_at).not.toBeNull();
    await two.waitForTimeout(3000);
    expect(own()).toBe(inParty ? 0 : 1);
    // Deleting a hero tells no party, so it always goes through the profile's channel.
    await a.page.evaluate(([k, id]) => localStorage.setItem(k, JSON.stringify(JSON.parse(localStorage.getItem(k)).filter((x) => x.id !== id))), [CHARS, a.h]);
    await a.page.goto("./");
    await a.page.reload();
    await poll(async () => (await storage(two, CHARS)).some((c) => c.id === a.h), 8000).toBe(false);
  });

// One device takes the hit and is then slow, or gone; the other hears of the heal
// that follows. At full HP the order matters: the heal has to come second.
for (const how of ["slow", "gone"])
  test(`a hit and then a heal apply in that order when the device that took the hit is ${how}`, async ({ browser }) => {
    const { t, a, max } = await fight(browser, "io"),
      two = await second(browser, a);
    let d;
    await a.page.route("**/rpc/cf_*", async (r) => {
      const { p_event } = r.request().postDataJSON() || {};
      if (!d || p_event === d) return r.fallback();
      if (how === "gone" && sql(`select status from cf_events where id = ${d}`) === "applied") return r.abort();
      if (p_event) await new Promise((ok) => setTimeout(ok, 3000));
      return r.fallback();
    });
    // Not both at once: the first device has to be the one with the hit.
    two.context().cfOffline = true;
    d = (await t.hp(a.h, "damage", 5)).id;
    const h = (await t.hp(a.h, "heal", 2)).id;
    await wake(a.page);
    await poll(() => evOf(d).status).toBe("applied");
    two.context().cfOffline = false;
    await wake(two);
    if (how === "gone") {
      await two.waitForTimeout(1500);
      expect(evOf(h).status).toBe("pending"); // waits for the hit
      sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${d}`);
    }
    await poll(async () => (await wake(two), (await t.read()).waiting.length)).toBe(0);
    expect(hpOf(a.h).hp).toBe(max - 3);
    await poll(async () => (await storage(two, CHARS)).find((c) => c.id === a.h).play.hp).toBe(max - 3);
    await expect(two.getByText("changed on another device at the same time")).toHaveCount(0);
  });

test("a hit and a heal apply in order when two devices hear of both at the same moment", async ({ browser }) => {
  const { t, a, max } = await fight(browser, "iq"),
    two = await second(browser, a);
  // Both hold the same list before either takes anything.
  let n = 0;
  const both = async (r) => {
    if (!sent) return r.fallback();
    const res = await r.fetch({ url: `${PGRST}/rpc/cf_inbox` }),
      body = await res.json();
    if (body.table_events?.length === 2) {
      n++;
      await poll(() => n, 10_000).toBeGreaterThan(1);
    }
    return r.fulfill({ response: res, json: body });
  };
  let sent = false;
  for (const p of [a.page, two]) await p.route("**/rpc/cf_inbox", both);
  // The one that gets the hit is slow to go on.
  let d;
  await a.page.route("**/rpc/cf_resolve", async (r) => {
    if (r.request().postDataJSON().p_event !== d) await new Promise((ok) => setTimeout(ok, 3000));
    return r.fallback();
  });
  await two.route("**/rpc/cf_resolve", async (r) => {
    if (r.request().postDataJSON().p_event === d) await poll(() => evOf(d).status).toBe("applied");
    return r.fallback();
  });
  for (const p of [a.page, two]) p.context().cfOffline = true;
  d = (await t.hp(a.h, "damage", 5)).id;
  await t.hp(a.h, "heal", 2);
  sent = true;
  for (const p of [a.page, two]) p.context().cfOffline = false;
  await Promise.all([wake(a.page), wake(two)]);
  await poll(async () => (await wake(two), (await t.read()).waiting.length)).toBe(0);
  expect(n).toBeGreaterThan(1);
  expect(hpOf(a.h).hp).toBe(max - 3);
});

test("a party heal waits for a hit another device has just taken, and an older database changes nothing", async ({ browser }) => {
  const { t, a, max } = await fight(browser, "ir"),
    b = await prof("is", "Bren"),
    p = await start(b);
  await joinParty(b.id, p.id, a.id, a.h);
  const heal = (amount) => rpc("cf_send", { p_profile: b.id, p_from: b.h, p_to: a.h, p_kind: "heal", p_payload: { amount }, p_key: `pl_${tag()}${tag()}` });
  a.page.context().cfOffline = true;
  const d = (await t.hp(a.h, "damage", 5)).id;
  const h = (await heal(2)).body.id;
  // Another device takes the hit and closes before saving.
  await claim(a, d);
  a.page.context().cfOffline = false;
  await wake(a.page);
  await a.page.waitForTimeout(1500);
  expect(evOf(h).status).toBe("pending");
  sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${d}`);
  await poll(async () => (await wake(a.page), evOf(h).saved_at)).not.toBeNull();
  expect(hpOf(a.h).hp).toBe(max - 3);
  // Without the list, changes apply at once, as before.
  await a.page.route("**/rpc/cf_inbox", async (r) => {
    const { taken, ...old } = await (await r.fetch({ url: `${PGRST}/rpc/cf_inbox` })).json();
    return r.fulfill({ json: old });
  });
  await t.hp(a.h, "damage", 4);
  await heal(1);
  await poll(async () => (await wake(a.page), hpOf(a.h).hp)).toBe(max - 6);
});

// Undos with two devices open. The first device's saves are slow, so the other one
// looks while the first is still busy.
const evAt = (id) => JSON.parse(sql(`select json_build_object('settled', settled_at, 'saved', saved_at) from cf_events where id = ${id}`));
const localHp = async (page, h) => (await storage(page, CHARS)).find((c) => c.id === h).play.hp;
async function pair(browser, base, hp) {
  const f = await fight(browser, base),
    two = await second(browser, f.a);
  await f.set({ hp: hp(f.max) });
  const both = (want, ms = 10_000) => poll(async () => [hpOf(f.a.h).hp, await localHp(f.a.page, f.a.h), await localHp(two, f.a.h)], ms).toEqual([want, want, want]);
  return {
    ...f, two, both,
    // Both have what happened so far; from here the first device saves slowly.
    slow: async (want) => {
      await wake(two);
      await both(want);
      await two.waitForTimeout(1000);
      await f.a.page.route("**/rpc/cf_save", async (r) => (await new Promise((ok) => setTimeout(ok, 1500)), r.fallback()));
    },
  };
}
for (const [what, want] of [["a second undo", 2], ["a new hit", 8]])
  test(`${what} waits for an undo another device is busy with`, async ({ browser }) => {
    const { t, a, max, hit, two, both, slow } = await pair(browser, "xa", (m) => m - 2);
    const h = await hit(5, "heal"),
      d = await hit(5);
    await slow(max - 5);
    await t.undo(a.h, h.k);
    await wake(a.page);
    await poll(() => evAt(h.id).settled).not.toBeNull();
    want === 2 ? await t.undo(a.h, d.k) : await t.hp(a.h, "damage", 1);
    await wake(two);
    await both(max - want);
  });

test("an undo waits for a hit another device is busy with", async ({ browser }) => {
  const { t, a, max, hit, two, both, slow } = await pair(browser, "xb", () => null);
  const d = await hit(5);
  await slow(max - 5);
  const e = await t.hp(a.h, "damage", 2);
  await wake(a.page);
  await poll(() => evOf(e.id).status).toBe("applied");
  await t.undo(a.h, d.k);
  await wake(two);
  await both(max - 2);
});

test("a hit is saved within a second or so, and typing still waits for a pause", async ({ browser }) => {
  const { t, a, max } = await fight(browser, "xg");
  await a.page.waitForTimeout(5000); // its own save after opening
  const e = await t.hp(a.h, "damage", 5);
  await wake(a.page);
  await poll(() => evOf(e.id).saved_at, 2500).not.toBeNull();
  expect(hpOf(a.h).hp).toBe(max - 5);
  await a.page.goto(`./#/build/${a.h}/details`);
  const rev = () => Number(sql(`select rev from cf_heroes where id = '${a.h}'`)),
    was = rev(),
    name = a.page.getByLabel(/Character name/);
  for (const x of ["Bo", "Bor", "Borso"]) (await name.fill(x), await a.page.waitForTimeout(1500));
  expect(rev()).toBe(was);
  await poll(rev).toBe(was + 1);
});

test("a clash says the player's edits are in the History only when there were any", async ({ browser }) => {
  const { t, a, max } = await fight(browser, "xh"),
    said = a.page.getByText("changed on another device at the same time"),
    clashes = () => Number(sql(`select count(*) from cf_versions where hero_id = '${a.h}' and kind = 'conflict'`));
  await a.page.waitForTimeout(5000); // its own save after opening
  let slow = 0;
  await a.page.route("**/rpc/cf_save", async (r) => (await new Promise((ok) => setTimeout(ok, slow)), r.fallback()));
  // The device applies a hit; before it has saved, another device saves the hero.
  const clash = async (edit) => {
    slow = 3000;
    const n = clashes(),
      { id } = await t.hp(a.h, "damage", 2);
    await wake(a.page);
    await poll(() => evOf(id).status).toBe("applied");
    await edit?.();
    await save(a, a.h, { mark: tag() });
    await poll(clashes).toBe(n + 1);
    slow = 0;
    await a.page.waitForTimeout(500);
    return id;
  };
  const id = await clash();
  await expect(said).toHaveCount(0);
  // The hit is lost with that copy, and then repaired.
  sql(`update cf_events set applied_at = now() - interval '1 minute' where id = ${id}`);
  await poll(async () => (await wake(a.page), hpOf(a.h).hp)).toBe(max - 2);
  await a.page.waitForTimeout(1500);
  await a.page.goto(`./#/build/${a.h}/details`);
  await expect(said).toHaveCount(0);
  // With an edit by the player as well, it's said.
  await clash(() => a.page.getByLabel(/Character name/).fill("Borso"));
  await expect(said).toHaveCount(1);
});

test("three undos sent together at 0 HP end where it started, on both devices", async ({ browser }) => {
  const { t, a, hit, two, both, slow } = await pair(browser, "xc", () => 3);
  const all = [await hit(5, "heal"), await hit(5), await hit(5)];
  await slow(0);
  await Promise.all([...all.map((e) => t.undo(a.h, e.k)), wake(a.page), wake(two)]);
  await Promise.all([wake(a.page), wake(two)]);
  await both(3);
});

test("a device that claimed an undo and never comes back holds nothing up for long; nor does an older database", async ({ browser }) => {
  const { t, a, max, hit } = await fight(browser, "xd");
  const d = await hit(5);
  a.page.context().cfOffline = true;
  await t.undo(a.h, d.k);
  await claim(a, d.id, "settle");
  const e = (await t.hp(a.h, "damage", 1)).id;
  a.page.context().cfOffline = false;
  await wake(a.page);
  await a.page.waitForTimeout(1500);
  expect(evOf(e).status).toBe("pending");
  sql(`update cf_events set settled_at = now() - interval '21 seconds' where id = ${d.id}`);
  // Nobody wakes it: it looks again by itself.
  await poll(() => hpOf(a.h).hp, 6000).toBe(max - 1);
  // Without the list, undos and hits go on as before.
  await a.page.route("**/rpc/cf_inbox", async (r) => {
    const { undoing, ...old } = await (await r.fetch({ url: `${PGRST}/rpc/cf_inbox` })).json();
    return r.fulfill({ json: old });
  });
  const x = await hit(3);
  await t.undo(a.h, x.k);
  await t.hp(a.h, "damage", 1);
  await poll(async () => (await wake(a.page), hpOf(a.h).hp)).toBe(max - 2);
});

test("an undone party heal that was claimed and never saved holds up a hit, and is then reversed", async ({ browser }) => {
  const { t, a, max, set } = await fight(browser, "xe"),
    b = await prof("xf", "Bren");
  await joinParty(b.id, (await start(b)).id, a.id, a.h);
  await set({ hp: max - 6 });
  const h = (await rpc("cf_send", { p_profile: b.id, p_from: b.h, p_to: a.h, p_kind: "heal", p_payload: { amount: 4 }, p_key: `pl_${tag()}${tag()}` })).body.id;
  await wake(a.page);
  await poll(() => hpOf(a.h).hp).toBe(max - 2);
  a.page.context().cfOffline = true;
  expect((await claim(b, h, "undo")).ok).toBe(true);
  expect((await claim(a, h, "settle")).ok).toBe(true);
  const e = (await t.hp(a.h, "damage", 1)).id;
  a.page.context().cfOffline = false;
  await wake(a.page);
  await a.page.waitForTimeout(1500);
  expect(evOf(e).status).toBe("pending");
  sql(`update cf_events set settled_at = now() - interval '21 seconds' where id = ${h}`);
  await poll(() => hpOf(a.h).hp, 6000).toBe(max - 7);
  await wake(a.page);
  await a.page.waitForTimeout(1500);
  expect(hpOf(a.h).hp).toBe(max - 7); // once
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
    // The sheet has that save before the DM changes anything: a change it applies
    // to an older copy is overwritten, and comes back only after 20 seconds.
    await wake(a.page);
    await expect(a.page.locator(".cf-cond-conc")).toContainText("Protection from Evil and Good");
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

const said = (page) => page.locator(".cf-init-said");
const strip = (page) => page.getByRole("region", { name: "Initiative" });
const initOf = (h) => JSON.parse(sql(`select json_build_object('id', init_roll, 'state', init_state, 'total', init_total, 'die', init_die, 'mode', init_mode, 'by', init_by) from cf_table_members where hero_id = '${h}'`));
const bonusOf = (h) => Number(sql(`select data->'cfSum'->>'initiative' from cf_heroes where id = '${h}'`));

test("asked for initiative, the player rolls once, and both devices show it, then whose turn it is", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "ja", "Bors"),
    two = await second(browser, a),
    both = [a.page, two];
  await sit(t, a);
  await Promise.all(both.map(wake));
  await expect(a.bar).toBeVisible();
  await expect(strip(a.page)).toHaveCount(0);
  // The line screen readers listen to is there before it has anything to say.
  await expect(said(a.page)).toHaveAttribute("role", "status");
  await expect(said(a.page)).toHaveText("");
  await said(a.page).evaluate((e) => (e.mine = 1));
  const say = async (state, id, more) => (await t.init(a.h, state, id, more), await Promise.all(both.map(wake)));
  const b = bonusOf(a.h),
    btn = (page, n = "Roll initiative (+2)") => strip(page).getByRole("button", { name: n, exact: true });
  expect(b).toBe(2);
  await say("ask", "r1");
  for (const x of both) await expect(btn(x)).toBeVisible();
  await btn(a.page, "Advantage").click();
  await poll(() => initOf(a.h).total).not.toBe(null);
  const one = initOf(a.h);
  expect(one).toMatchObject({ id: "r1", state: "ask", mode: "adv", by: "sheet", total: one.die + b });
  await wake(two);
  for (const x of both) {
    await expect(strip(x)).toContainText(`Initiative ${one.total}`);
    await expect(strip(x).getByRole("button")).toHaveCount(0);
  }
  await expect(a.page.locator(".roll-tray .cf-peek")).toContainText(String(one.total)); // the usual dice roller
  await say("next", "r1");
  for (const x of both) await expect(strip(x)).toContainText("You're next");
  await expect(said(a.page)).toHaveText(`You're next · Initiative ${one.total}`);
  await say("turn", "r1");
  for (const x of both) await expect(strip(x)).toContainText("Your turn");
  await expect(said(a.page)).toHaveText(`Your turn · Initiative ${one.total}`);
  expect(await said(a.page).evaluate((e) => e.mine)).toBe(1);
  await say("set", "r1", { total: 1 });
  for (const x of both) {
    await expect(strip(x)).not.toContainText("Your turn");
    await expect(strip(x)).toContainText(`Initiative ${one.total}`);
  }
  // The initiative number answers when a roll is asked for, and otherwise just rolls.
  const num = a.page.getByRole("button", { name: /Initiative \+2\. Roll initiative/ });
  await num.click();
  await a.page.waitForTimeout(500);
  expect(initOf(a.h).total).toBe(one.total);
  await say("ask", "r2");
  await expect(btn(a.page)).toBeVisible();
  await num.click();
  await poll(() => initOf(a.h)).toMatchObject({ id: "r2", mode: "normal", by: "sheet", total: expect.any(Number) });
  await wake(two);
  await expect(strip(two)).toContainText(/Initiative \d+/); // r2 is done here too
  await say("ask", "r3");
  await expect(btn(two)).toBeVisible();
  await btn(two, "Disadvantage").click();
  await poll(() => initOf(a.h)).toMatchObject({ id: "r3", mode: "dis", total: expect.any(Number) });
  const three = initOf(a.h).total;
  await say("off", "r3");
  for (const x of both) await expect(strip(x)).toHaveCount(0);
  await say("ask", "r3"); // brought back: nobody rolls again
  for (const x of both) {
    await expect(strip(x)).toContainText(`Initiative ${three}`);
    await expect(strip(x).getByRole("button")).toHaveCount(0);
  }
  await say("turn", "r0");
  for (const x of both) await expect(strip(x)).toContainText("Your turn");
  await say("set", "r0"); // over, and there's no total to show
  for (const x of both) await expect(strip(x)).toHaveCount(0);
  // Leaving takes it away too.
  await say("ask", "r4");
  await expect(btn(a.page)).toBeVisible();
  a.page.once("dialog", (d) => d.accept());
  await a.bar.getByRole("button", { name: "Leave" }).click();
  await expect(strip(a.page)).toHaveCount(0);
});

test("when the map rolled first, the player sees that total and not their own", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "jb", "Bors");
  await sit(t, a);
  await t.init(a.h, "ask", "r1");
  await wake(a.page);
  const go = strip(a.page).getByRole("button", { name: "Roll initiative (+2)" });
  await expect(go).toBeVisible();
  await t.init(a.h, "set", "r1", { total: 40 }); // the sheet hasn't heard yet
  await go.click();
  await expect(strip(a.page)).toContainText("Initiative 40");
  await expect(strip(a.page).getByRole("button")).toHaveCount(0);
  await expect(a.page.locator(".roll-tray .cf-peek")).toHaveCount(0);
  expect(initOf(a.h)).toMatchObject({ total: 40, by: "dm", die: null });
  await t.init(a.h, "set", "r1", { total: 41, force: true });
  await wake(a.page);
  await expect(strip(a.page)).toContainText("Initiative 41");
});

test("a roll made offline is kept, through a reload, and sent as it was; if the request changed it's dropped", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "jc", "Bors"),
    sent = [],
    cut = (on) => (a.page.context().cfOffline = on); // the database only, so the page can reload
  a.page.on("request", (r) => r.url().endsWith("cf_table_roll") && sent.push(r.postData()));
  await sit(t, a);
  await t.init(a.h, "ask", "r1");
  await wake(a.page);
  const go = strip(a.page).getByRole("button", { name: "Roll initiative (+2)" });
  await expect(go).toBeVisible();
  cut(true);
  await go.click();
  await expect(strip(a.page)).toContainText(/You rolled \d+/);
  const mine = Number((await strip(a.page).textContent()).match(/You rolled (-?\d+)/)[1]);
  await expect(strip(a.page).getByRole("button")).toHaveCount(0);
  await a.page.reload();
  await expect(strip(a.page)).toContainText(`You rolled ${mine}`);
  cut(false);
  await wake(a.page);
  await expect(strip(a.page)).toContainText(`Initiative ${mine}`);
  expect(initOf(a.h)).toMatchObject({ total: mine, die: mine - 2, by: "sheet" });
  expect(new Set(sent).size).toBe(1);
  // The DM starts another roll while this one waits.
  await t.init(a.h, "ask", "r2");
  await wake(a.page);
  await expect(go).toBeVisible();
  cut(true);
  await go.click();
  await expect(strip(a.page)).toContainText(/You rolled \d+/);
  await t.init(a.h, "ask", "r3");
  cut(false);
  await wake(a.page);
  await expect(a.msgs).toContainText(/Your roll of \d+ for initiative wasn't used/);
  await expect(go).toBeVisible();
  expect(initOf(a.h)).toMatchObject({ id: "r3", total: null });
});

test("opening the map gives it a new ticket each time, which never goes to the database itself", async ({ browser }) => {
  const t = await dm(),
    a = await heroOn(browser, "jd", "Bors"),
    urls = await catchMap(a.page),
    sent = [];
  a.page.on("request", (r) => sent.push(r.url() + " " + (r.postData() || "")));
  const hashes = async () => seat(await t.read(), a.h)?.tickets || [];
  await t.invite([a.h]);
  await wake(a.page);
  await a.msgs.getByRole("button", { name: "Join" }).click();
  await poll(() => urls.length).toBe(1);
  await poll(hashes).toHaveLength(1);
  const link = a.bar.getByRole("link", { name: "Open the map" }),
    plain = "https://thekeithlim.github.io/dungeonbinder/#room=DRAGON-1234";
  // Each way of opening it: the address the link has when the browser follows it,
  // and a hash. The tab is checked for a click and for Enter. For a middle click
  // it isn't: in CI the browser can leave a tab in the background blank, also for
  // a link with no code on it.
  await a.page.evaluate(() => {
    window.went = [];
    for (const k of ["click", "auxclick"]) addEventListener(k, (e) => e.target.href && !e.defaultPrevented && went.push(e.target.href));
  });
  const went = () => a.page.evaluate(() => window.went);
  await link.click();
  await poll(() => urls).toHaveLength(2);
  await link.press("Enter");
  await poll(() => urls).toHaveLength(3);
  expect(await went()).toEqual(urls.slice(1));
  await link.click({ button: "middle" });
  await poll(went).toHaveLength(3);
  await poll(hashes).toHaveLength(4);
  const all = [urls[0], ...(await went())],
    ts = all.map((u) => u.match(/^https:\/\/thekeithlim\.github\.io\/dungeonbinder\/#room=DRAGON-1234&t=([0-9a-f]{32})$/)?.[1]);
  expect(ts, all.join()).not.toContain(undefined);
  expect(new Set(ts).size).toBe(4);
  expect((await hashes()).sort()).toEqual(ts.map(hashOf).sort());
  await expect(link).toHaveAttribute("href", plain); // a copied link carries no ticket
  const kept = sql(`select coalesce(string_agg(x::text, ''), '') from cf_table_tickets x`) + sql(`select coalesce(string_agg(x::text, ''), '') from cf_table_members x`) + JSON.stringify(playOf(a.h)) + (await a.page.evaluate(() => JSON.stringify(localStorage)));
  for (const x of ts) {
    expect(sent.filter((q) => q.includes(x))).toEqual([]);
    expect(kept).not.toContain(x);
  }
});

test("with the database from before this, there's no roll to answer, and Join and the map link work as before", async ({ browser }) => {
  const errors = [],
    t = await dm(),
    a = await heroOn(browser, "je", "Bors"),
    urls = await catchMap(a.page),
    called = [];
  a.page.on("pageerror", (e) => errors.push(e.message));
  await a.page.route(`${CLOUD}/rest/v1/rpc/cf_inbox`, async (r) => {
    const { table_initiative, ...old } = await (await r.fetch({ url: `${PGRST}/rpc/cf_inbox` })).json();
    return r.fulfill({ json: old });
  });
  await a.page.route(/cf_table_(ticket|roll)$/, (r) => (called.push(r.request().url()), r.fulfill({ status: 404, json: { code: "PGRST202", message: "no function" } })));
  await wake(a.page);
  await a.page.waitForTimeout(800);
  await t.invite([a.h]);
  await wake(a.page);
  await a.msgs.getByRole("button", { name: "Join" }).click();
  await poll(() => atTable(a.h)).toBe(t.id);
  await t.init(a.h, "ask", "r1");
  await wake(a.page);
  await a.bar.getByRole("link", { name: "Open the map" }).click();
  await poll(() => urls).toEqual(Array(2).fill("https://thekeithlim.github.io/dungeonbinder/#room=DRAGON-1234"));
  await expect(strip(a.page)).toHaveCount(0);
  await a.page.getByRole("button", { name: /Roll initiative/ }).click();
  await expect(a.page.locator(".roll-tray .cf-peek")).toContainText("Initiative");
  expect([errors, called]).toEqual([[], []]);
});

for (const [name, opts] of [
  ["1440 mouse", { viewport: { width: 1440, height: 900 } }],
  ["1024 touch", { viewport: { width: 1024, height: 768 }, hasTouch: true }],
  ["390 touch", PHONE],
])
  test(`initiative fits and works at ${name}`, async ({ browser }) => {
    const touch = !!opts.hasTouch,
      phone = opts === PHONE,
      a = await heroOn(browser, "ze", "Bors", opts),
      t = await dm(),
      s = strip(a.page);
    await sit(t, a);
    const check = async (what) => {
      expect(await a.page.evaluate(() => document.documentElement.scrollWidth - innerWidth), what).toBeLessThanOrEqual(0);
      // The last roll flashes in the dice bar for a moment: judge it once that's over.
      await a.page.evaluate(() => Promise.all(document.getAnimations().filter((x) => x.animationName === "cfPeek").map((x) => x.finished)));
      expect(await contrastFailures(a.page), what).toEqual([]);
      for (const l of [s, ...(await s.getByRole("button").all())]) {
        const r = await l.boundingBox();
        expect(r.x, what).toBeGreaterThanOrEqual(0);
        expect(r.x + r.width, what).toBeLessThanOrEqual(opts.viewport.width);
      }
      for (const l of touch ? await s.getByRole("button").all() : []) expect((await l.boundingBox()).height, what).toBeGreaterThanOrEqual(44);
      process.env.CF_SHOTS && (await a.page.screenshot({ path: `${process.env.CF_SHOTS}/${what}-${opts.viewport.width}.png` }));
    };
    // Whether a control can be pressed with the strip on screen: nothing lies over its middle.
    const clear = async (l) => {
      await l.evaluate((e) => e.scrollIntoView({ block: "center" }));
      expect(await l.evaluate((e) => {
        const r = e.getBoundingClientRect(),
          x = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
        return e.contains(x);
      }), await l.textContent()).toBe(true);
    };
    const controls = async (what) => {
      const conds = a.page.locator(".cf-conds");
      for (const l of [conds.getByRole("button", { name: "+ Prone" }), conds.getByRole("button", { name: "Add a level of exhaustion" })]) await clear(l);
      // Scrolled down: the strip stays in view, below the pinned HP on a phone.
      await expect(s).toBeInViewport({ ratio: 0.99 });
      if (phone) {
        const v = await a.page.locator(".cf-vitals").boundingBox(),
          i = await s.boundingBox();
        expect(i.y).toBeGreaterThanOrEqual(0);
        expect(i.y + i.height).toBeLessThanOrEqual(v.y + 1);
        expect(i.height).toBeLessThanOrEqual(130);
      }
      process.env.CF_SHOTS && (await a.page.screenshot({ path: `${process.env.CF_SHOTS}/${what}-${opts.viewport.width}.png` }));
      await a.page.evaluate(() => scrollTo(0, 0));
      for (const n of ["Damage", "Heal"]) await clear(a.page.getByRole("button", { name: n, exact: true }).locator("visible=true").first());
      await a.page.evaluate(() => scrollTo(0, 0));
    };
    await t.init(a.h, "ask", "r1");
    await wake(a.page);
    await expect(s.getByRole("button")).toHaveCount(3);
    // Seen at once, without scrolling: not behind the dice bar.
    const box = await s.boundingBox();
    expect(box.y + box.height).toBeLessThanOrEqual((await a.page.locator(".roll-tray").boundingBox()).y);
    await check("init-ask");
    await controls("init-ask-down");
    const go = s.getByRole("button", { name: "Roll initiative (+2)" });
    await (touch ? go.tap() : go.click());
    await expect(s).toContainText(/Initiative \d+/);
    await check("init-done");
    await t.init(a.h, "next", "r1");
    await wake(a.page);
    await expect(s).toContainText("You're next");
    await check("init-next");
    await t.init(a.h, "turn", "r1");
    await wake(a.page);
    await expect(s).toContainText("Your turn");
    await check("init-turn");
    await controls("init-turn-down");
    // On every view.
    await view(a.page, "Gear");
    await expect(s).toContainText("Your turn");
  });
