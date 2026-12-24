// Online sync tests run against a local Postgres + PostgREST set up like a
// Supabase project (tests/cloud/roles.sql, then supabase/schema.sql). They are
// skipped unless CF_PGRST (PostgREST address), CF_DB_URL (a superuser
// connection, to check what was stored) and CF_JWT_SECRET are set.
import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";

export const PGRST = process.env.CF_PGRST;
export const DB = process.env.CF_DB_URL;
export const CLOUD = "http://cf-cloud.test";
// An anon key like Supabase's: a JWT with role "anon", signed with the server's
// secret (CF_JWT_SECRET, which PostgREST is started with).
const b64 = (x) => Buffer.from(JSON.stringify(x)).toString("base64url");
const unsigned = b64({ alg: "HS256", typ: "JWT" }) + "." + b64({ role: "anon", iss: "cf-test" });
export const ANON = unsigned + "." +
  createHmac("sha256", process.env.CF_JWT_SECRET || "").update(unsigned).digest("base64url");

export const sql = (q) => execFileSync("psql", [DB, "-tAqc", q], { encoding: "utf8" }).trim();

export async function rpc(fn, args) {
  const r = await fetch(`${PGRST}/rpc/${fn}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  return { status: r.status, body: await r.json().catch(() => null) };
}

// A stand-in for Supabase Realtime (Broadcast only), shared by every device in
// a test run: it answers joins and heartbeats and passes each broadcast to the
// other sockets on the same channel, like the real thing with self: false.
const hub = new Map();
export const rtSent = [];
async function realtime(ctx) {
  await ctx.routeWebSocket(/\/realtime\/v1\/websocket/, (ws) => {
    const mine = new Set();
    ws.onMessage((raw) => {
      if (ctx.cfOffline) return;
      const m = JSON.parse(String(raw));
      const reply = () =>
        ws.send(JSON.stringify({ topic: m.topic, event: "phx_reply", payload: { status: "ok", response: {} }, ref: m.ref, join_ref: m.join_ref }));
      if (m.event === "phx_join") {
        (hub.get(m.topic) || hub.set(m.topic, new Set()).get(m.topic)).add(ws);
        (mine.add(m.topic), reply());
      } else if (m.event === "phx_leave") (hub.get(m.topic)?.delete(ws), mine.delete(m.topic), reply());
      else if (m.event === "heartbeat") reply();
      else if (m.event === "broadcast") {
        rtSent.push(m);
        for (const o of hub.get(m.topic) || [])
          o !== ws && o.send(JSON.stringify({ topic: m.topic, event: "broadcast", payload: m.payload, ref: null }));
      }
    });
    ws.onClose(() => mine.forEach((t) => hub.get(t)?.delete(ws)));
  });
}

/** Pass on what the database sent (realtime.send) on one topic to the pages
 *  listening to it, once each, as Supabase does. Returns how many got it. */
const pumped = new Set();
export function rtPump(topic) {
  let n = 0;
  for (const m of JSON.parse(sql(`select coalesce(json_agg(m order by id), '[]') from realtime.messages m where topic = '${topic}' and not private`))) {
    if (pumped.has(m.id)) continue;
    const to = [...(hub.get("realtime:" + topic) || [])];
    if (!to.length) continue;
    (pumped.add(m.id), (n += to.length));
    for (const o of to) o.send(JSON.stringify({ topic: "realtime:" + topic, event: "broadcast", payload: { type: "broadcast", event: m.event, payload: m.payload }, ref: null }));
  }
  return n;
}
/** Whether any page listens to a topic. */
export const rtListening = (topic) => (hub.get("realtime:" + topic)?.size || 0) > 0;

/** Put a hero in a party as its players would: the creator invites, the player accepts. */
export async function join(creator, party, profile, hero) {
  await rpc("cf_party_invite", { p_profile: creator, p_party: party, p_hero: hero });
  const inv = ((await rpc("cf_inbox", { p_profile: profile })).body.invites || []).find((x) => x.hero === hero && x.party_id === party);
  return (await rpc("cf_party_answer", { p_profile: profile, p_invite: inv?.id ?? 0, p_accept: true })).body;
}

/** A browser "device" whose copy of the site points at the local stand-in. */
export async function device(browser, opts = {}) {
  const ctx = await browser.newContext({ serviceWorkers: "block", ...opts });
  await realtime(ctx);
  await ctx.route("**/cloud-config.js", (r) =>
    r.fulfill({
      contentType: "text/javascript",
      body: `window.CF_CLOUD = { url: "${CLOUD}", key: "${ANON}" };`,
    }),
  );
  await ctx.route(`${CLOUD}/**`, async (r) => {
    // Requests answered here bypass setOffline, so honour it by hand.
    if (ctx.cfOffline) return r.abort("internetdisconnected");
    const u = new URL(r.request().url());
    // A request still in flight when its test ends (the context closing) is dropped quietly.
    try {
      const res = await r.fetch({ url: PGRST + u.pathname.replace(/^\/rest\/v1/, "") + u.search });
      await r.fulfill({ response: res });
    } catch (e) {
      await r.abort().catch(() => {});
      if (!/browser context|Target .*closed|Test ended|has been closed|(context|response has been) disposed/i.test(String(e?.message))) throw e;
    }
  });
  return ctx.newPage();
}

export async function offline(page, on) {
  const ctx = page.context();
  ((ctx.cfOffline = on), await ctx.setOffline(on));
}

/** A profile name unique to this test run. */
export function uniq(base) {
  const name = `T-${base}-${Math.random().toString(36).slice(2, 7)}`;
  made.push(name);
  return name;
}
const made = [];
/** Remove the profiles this test made (call after each test). */
export function cleanup() {
  made.length && sql(`delete from cf_profiles where name in (${made.splice(0).map((n) => `'${n}'`).join(",")})`);
}

/** On the Profiles page, use a profile (making it if it doesn't exist). */
export async function useProfile(page, name) {
  await page.goto("./#/profiles");
  const row = page.locator(".cf-profiles > li", { hasText: name });
  await page.getByRole("heading", { name: "All profiles" }).waitFor();
  await page.waitForFunction(() => !document.querySelector(".cf-sync")?.textContent.includes("Loading…"));
  const ok = (d) => d.accept();
  page.on("dialog", ok);
  if (await row.count()) await row.getByRole("button", { name: "Use this profile" }).click();
  else {
    await page.getByLabel("New profile").fill(name);
    await page.getByRole("button", { name: "Make profile" }).click();
  }
  await page.locator(".cf-me", { hasText: name }).waitFor();
  page.off("dialog", ok);
}

export const profileId = (name) => sql(`select id from cf_profiles where name = '${name}' and deleted_at is null`);
export const heroesOf = (name) =>
  JSON.parse(sql(`select coalesce(json_agg(json_build_object('id', h.id, 'rev', h.rev, 'name', h.data->>'name', 'deleted', h.deleted)), '[]') from cf_heroes h join cf_profiles p on p.id = h.profile_id where p.name = '${name}'`));
