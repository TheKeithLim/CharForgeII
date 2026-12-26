import { test, expect } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { CHARS, storage } from "./helpers.mjs";
import { PGRST, DB, device, rpc, sql, offline, uniq, cleanup, useProfile, profileId, heroesOf, rtSent, rtListening } from "./cloud/helpers.mjs";

test.skip(!PGRST || !DB, "needs the local Supabase stand-in (CF_PGRST, CF_DB_URL, CF_JWT_SECRET)");
test.describe.configure({ timeout: 90_000 });
test.afterEach(() => cleanup());

const poll = (f) => expect.poll(f, { timeout: 20_000, intervals: [250, 500, 1000] });
const starter = async (page, name) => {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: name }).click();
  await page.waitForURL(/#\/build\//);
};
const rename = async (page, name) => {
  const id = (await storage(page, CHARS)).find((c) => !c.name)?.id;
  await page.goto(`./#/build/${id}/details`);
  await page.getByLabel(/Character name/).fill(name);
  return id;
};
const wake = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

test("a profile's heroes follow it to another device, both ways", async ({ browser }) => {
  const ana = uniq("ana");
  const a = await device(browser);
  await useProfile(a, ana);
  await starter(a, "Life Cleric");
  const id = await rename(a, "Mirela");
  await poll(() => heroesOf(ana).map((h) => h.name)).toEqual(["Mirela"]);

  const b = await device(browser);
  await useProfile(b, ana);
  await b.goto("./");
  await expect(b.locator(".char-card strong")).toHaveText("Mirela");
  await expect(b.locator(".cf-prof-big")).toHaveText(ana);
  // The profile in use is always in the header, on every page.
  await b.goto(`./#/sheet/${id}`);
  await expect(b.getByRole("banner").locator(".cf-prof-btn")).toContainText(ana);
  await b.getByRole("banner").getByRole("button", { name: new RegExp(`^Profile: ${ana}\\.`) }).click();
  await expect(b.getByRole("menuitemradio", { name: new RegExp(ana) })).toHaveAttribute("aria-checked", "true");
  await b.getByRole("menuitem", { name: "⚙ Manage profiles…" }).click();
  await expect(b).toHaveURL(/#\/profiles/);

  await b.goto(`./#/build/${id}/details`);
  await b.getByLabel(/Character name/).fill("Mirela the Bright");
  await poll(() => heroesOf(ana)[0].name).toBe("Mirela the Bright");
  await a.goto("./");
  await poll(async () => (await wake(a), (await storage(a, CHARS))[0]?.name)).toBe("Mirela the Bright");
});

test("heroes made without a profile are added to it, portraits stored once", async ({ browser }) => {
  const cas = uniq("cas");
  const a = await device(browser);
  await starter(a, "Thief Rogue");
  const pic = "data:image/png;base64," + "iVBORw0KGgo".padEnd(4000, "A");
  await a.evaluate(
    ([k, pic]) => {
      const cs = JSON.parse(localStorage.getItem(k));
      ((cs[0].name = "Pip"), (cs[0].details.portrait = pic));
      localStorage.setItem(k, JSON.stringify(cs));
    },
    [CHARS, pic],
  );
  await a.reload();
  await useProfile(a, cas);
  await poll(() => heroesOf(cas).map((h) => h.name)).toEqual(["Pip"]);
  expect(sql(`select data->'details'->>'portrait' like 'cfimg:%' from cf_heroes h join cf_profiles p on p.id = h.profile_id where p.name = '${cas}'`)).toBe("t");

  const b = await device(browser);
  await useProfile(b, cas);
  await b.goto("./");
  await poll(async () => (await storage(b, CHARS))[0]?.details.portrait).toBe(pic);
});

test("other profiles' heroes can be viewed but not changed", async ({ browser }) => {
  const ana = uniq("ana"),
    bo = uniq("bo");
  const a = await device(browser);
  await useProfile(a, ana);
  await starter(a, "Champion Fighter");
  const id = await rename(a, "Brann");
  await poll(() => heroesOf(ana).length).toBe(1);

  const b = await device(browser);
  await useProfile(b, bo);
  const row = b.locator(".cf-profiles > li", { hasText: ana });
  await expect(row).toContainText("1 hero");
  await row.getByRole("button", { name: "View heroes" }).click();
  await row.getByRole("link", { name: /Brann/ }).click();
  await expect(b.locator(".cf-view-note")).toContainText("can only be changed from that profile");
  await expect(b.getByText("Brann").first()).toBeVisible();
  // B's own list is untouched, and the database refuses a save from B's profile.
  expect(await storage(b, CHARS)).toEqual([]);
  const r = await rpc("cf_save", { p_profile: profileId(bo), p_id: id, p_base_rev: 1, p_data: { name: "hijacked" } });
  expect(r.body.message).toBe("cf:not-yours");
  expect(heroesOf(ana)[0].name).toBe("Brann");
});

// Without its 30-second sync, a device hears of changes only through a nudge.
const noTimer = (page) =>
  page.addInitScript(() => {
    const every = window.setInterval;
    window.setInterval = (f, ms, ...a) => (ms === 30000 ? 0 : every(f, ms, ...a));
  });
const channel = (name) => "cf-user-" + sql(`select topic from cf_profiles where name = '${name}'`);
const nudges = (name) => rtSent.filter((m) => m.topic === "realtime:" + channel(name)).length;

test("a save reaches the profile's other devices in seconds, with one nudge, and nobody else's", async ({ browser }) => {
  const ana = uniq("ana"),
    bo = uniq("bo");
  const [a, b, c] = [await device(browser), await device(browser), await device(browser)];
  for (const p of [a, b, c]) await noTimer(p);
  await useProfile(a, ana);
  await useProfile(c, bo);
  await useProfile(b, ana);
  for (const p of [b, c]) await p.goto("./");
  await poll(() => rtListening(channel(ana)) && rtListening(channel(bo))).toBe(true);
  await b.waitForTimeout(6000); // their own sync after opening the page
  let calls = 0;
  c.on("request", (r) => r.url().includes("/rpc/") && calls++);
  const names = async () => (await storage(b, CHARS) || []).map((x) => x.name);
  // A new hero, a change to it, and deleting it.
  await starter(a, "Life Cleric");
  const id = await rename(a, "Mirela");
  await poll(names).toEqual(["Mirela"]);
  const n = nudges(ana),
    rev = heroesOf(ana)[0].rev;
  await a.getByLabel(/Character name/).fill("Mirela the Bright");
  await poll(names).toEqual(["Mirela the Bright"]);
  // One save, one nudge: the device that hears it has nothing to answer.
  await a.waitForTimeout(5000);
  expect(heroesOf(ana)[0].rev).toBe(rev + 1);
  expect(nudges(ana)).toBe(n + 1);
  await a.evaluate(([k, id]) => localStorage.setItem(k, JSON.stringify(JSON.parse(localStorage.getItem(k)).filter((x) => x.id !== id))), [CHARS, id]);
  await a.goto("./");
  await a.reload();
  await poll(names).toEqual([]);
  expect(calls).toBe(0);
});

test("a device without live updates still has the change at its next 30-second sync", async ({ browser }) => {
  const ana = uniq("ana"),
    a = await device(browser),
    b = await device(browser);
  await b.addInitScript(() => delete window.WebSocket);
  await useProfile(a, ana);
  await useProfile(b, ana);
  await b.goto("./");
  await starter(a, "Life Cleric");
  await rename(a, "Mirela");
  await poll(() => heroesOf(ana).map((h) => h.name)).toEqual(["Mirela"]);
  await expect.poll(async () => (await storage(b, CHARS) || []).map((x) => x.name), { timeout: 40_000 }).toEqual(["Mirela"]);
});

test("switching profiles swaps this device's heroes", async ({ browser }) => {
  const ana = uniq("ana"),
    bo = uniq("bo");
  const a = await device(browser);
  await useProfile(a, ana);
  await starter(a, "Evocation Wizard");
  await rename(a, "Quill");
  await poll(() => heroesOf(ana).length).toBe(1);
  await useProfile(a, bo);
  await a.goto("./");
  await expect(a.locator(".char-card")).toHaveCount(0);
  await useProfile(a, ana);
  await a.goto("./");
  await expect(a.locator(".char-card strong")).toHaveText("Quill");
  expect(heroesOf(bo)).toEqual([]);
});

test("edits that clash are kept in the history, and old copies can be restored", async ({ browser }) => {
  const ana = uniq("ana");
  const a = await device(browser);
  await useProfile(a, ana);
  await starter(a, "Champion Fighter");
  const id = await rename(a, "Brann");
  await poll(() => heroesOf(ana)[0]?.rev).toBe(1);
  const b = await device(browser);
  await useProfile(b, ana);
  await b.goto("./");
  await expect(b.locator(".char-card strong")).toHaveText("Brann");

  await offline(a, true);
  await a.goto(`./#/build/${id}/details`);
  await a.getByLabel(/Character name/).fill("Brann (A's edit)");
  await b.goto(`./#/build/${id}/details`);
  await b.getByLabel(/Character name/).fill("Brann (B's edit)");
  await poll(() => heroesOf(ana)[0].name).toBe("Brann (B's edit)");
  await offline(a, false);
  await wake(a);
  await expect(a.locator(".cf-sync-notes")).toContainText("changed on another device at the same time");
  await poll(async () => (await storage(a, CHARS))[0].name).toBe("Brann (B's edit)");

  await a.goto("./");
  await a.getByRole("button", { name: /More for/ }).click();
  await a.getByRole("menuitem", { name: "History…" }).click();
  const dlg = a.getByRole("dialog", { name: /History/ });
  const row = dlg.locator("li", { hasText: "clashed with another device" });
  await expect(row).toContainText("Brann (A's edit)");
  a.once("dialog", (d) => d.accept());
  await row.getByRole("button", { name: "Restore" }).click();
  await expect(dlg).toBeHidden();
  await poll(() => heroesOf(ana)[0].name).toBe("Brann (A's edit)");
});

test("a deleted hero can be brought back from its profile", async ({ browser }) => {
  const ana = uniq("ana");
  const a = await device(browser);
  await useProfile(a, ana);
  await starter(a, "Evocation Wizard");
  await rename(a, "Quill");
  await poll(() => heroesOf(ana).length).toBe(1);
  await a.goto("./");
  a.once("dialog", (d) => (expect(d.message()).toContain(`from the profile ${ana}`), d.accept()));
  await a.getByRole("button", { name: /More for/ }).click();
  await a.getByRole("menuitem", { name: "Delete…" }).click();
  await poll(() => heroesOf(ana)[0].deleted).toBe(true);

  // A fresh device restores it.
  const b = await device(browser);
  await useProfile(b, ana);
  await b.locator(".cf-sync-dead li", { hasText: "Quill" }).getByRole("button", { name: "History & restore" }).click();
  b.once("dialog", (d) => d.accept());
  await b.getByRole("dialog", { name: /History/ }).locator("li", { hasText: "just before it was deleted" }).getByRole("button", { name: "Restore" }).click();
  await poll(() => heroesOf(ana)[0]).toMatchObject({ name: "Quill", deleted: false });
  await a.reload();
  await poll(async () => (await wake(a), (await storage(a, CHARS)).map((c) => c.name))).toEqual(["Quill"]);
});

test("a deleted profile can be restored, and its other devices are told", async ({ browser }) => {
  const ana = uniq("ana");
  const a = await device(browser);
  await useProfile(a, ana);
  await starter(a, "Life Cleric");
  await rename(a, "Mirela");
  await poll(() => heroesOf(ana).length).toBe(1);
  const b = await device(browser);
  await useProfile(b, ana);

  await a.goto("./#/profiles");
  a.once("dialog", (d) => d.accept());
  await a.getByRole("button", { name: `Delete ${ana}…` }).click();
  await expect(a.locator(".cf-me")).toHaveCount(0);
  await expect(a.locator(".cf-profiles > li", { hasText: ana })).toHaveCount(0);
  expect(await storage(a, CHARS)).toEqual([]);

  // The other device notices, and keeps its copies.
  await b.goto("./");
  await wake(b);
  await expect(b.locator(".cf-sync-notes")).toContainText(`profile ${ana} was deleted`);
  expect((await storage(b, CHARS)).map((c) => c.name)).toEqual(["Mirela"]);

  await a.locator(".cf-sync-dead li", { hasText: ana }).getByRole("button", { name: "Restore" }).click();
  await expect(a.locator(".cf-profiles")).toContainText(ana);
  expect(heroesOf(ana).map((h) => h.name)).toEqual(["Mirela"]);
});

test("the header profile menu switches profiles and asks before adding this browser's heroes", async ({ browser }) => {
  const ana = uniq("ana"),
    bo = uniq("bo");
  const a = await device(browser);
  await useProfile(a, ana);
  await starter(a, "Evocation Wizard");
  await rename(a, "Quill");
  await poll(() => heroesOf(ana).length).toBe(1);
  await useProfile(a, bo);
  await a.goto("./");
  const open = () => a.getByRole("banner").locator(".cf-prof-btn").click();

  // Switch back to ana from the menu, on any page.
  await open();
  await expect(a.getByRole("menuitemradio", { name: new RegExp(bo) })).toHaveAttribute("aria-checked", "true");
  a.once("dialog", (d) => (expect(d.message()).toContain(`Switch this device to ${ana}?`), d.accept()));
  await a.getByRole("menuitemradio", { name: new RegExp(ana) }).click();
  await expect(a.locator(".cf-prof-btn")).toContainText(ana);
  await expect(a.locator(".char-card strong")).toHaveText("Quill");
  await expect(a.getByRole("menu")).toHaveCount(0);

  // A fresh browser with a hero of its own is asked before it goes into a profile.
  const b = await device(browser);
  await starter(b, "Life Cleric");
  await b.goto("./");
  await b.getByRole("banner").locator(".cf-prof-btn").click();
  b.once("dialog", (d) => (expect(d.message()).toContain(`The 1 hero saved in this browser will be added to ${bo}'s profile`), d.dismiss()));
  await b.getByRole("menuitemradio", { name: new RegExp(bo) }).click();
  await expect(b.locator(".cf-prof-btn")).toContainText("Profiles");
  expect(heroesOf(bo)).toEqual([]);
});

test("phones: the profile button fits the header without squashing Build / Play / Print", async ({ browser }) => {
  for (const width of [320, 390]) {
    const p = await device(browser, { viewport: { width, height: 700 }, isMobile: true, hasTouch: true });
    const name = uniq("phone-with-a-long-name");
    await useProfile(p, name);
    await starter(p, "Life Cleric");
    const id = p.url().match(/build\/([^/]+)/)[1];
    for (const r of ["", `build/${id}/details`, `sheet/${id}`, `print/${id}`]) {
      await p.goto("./#/" + r);
      await expect(p.locator(".cf-prof-btn")).toBeVisible();
      const bad = await p.evaluate(() =>
        [...document.querySelectorAll(".topbar button, .topbar a")]
          .filter((b) => b.offsetParent && !b.classList.contains("cf-prof-btn"))
          .filter((b) => b.scrollWidth > b.clientWidth + 1 || b.getBoundingClientRect().right > innerWidth + 0.5)
          .map((b) => b.textContent),
      );
      expect(bad, `${width}px #/${r}`).toEqual([]);
    }
    await p.goto("./");
    await expect(p.locator(".cf-prof-big")).toHaveText(name);
  }
});

test("profiles are capped, deleted ones included, with a clear message", async ({ browser }) => {
  // In a transaction that's rolled back, so other tests don't see the full table.
  const out = execFileSync("psql", [DB, "-v", "ON_ERROR_STOP=0", "-tAq"], {
    input: `begin;
      insert into cf_profiles (name, deleted_at)
        select 'T-pad-' || g, case when g % 2 = 0 then now() end
        from generate_series(1, greatest(0, 1000 - (select count(*) from cf_profiles))) g;
      select cf_add_profile('T-over');
      rollback;`,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  }).toString();
  expect(out).not.toContain("T-over");
  expect(sql("select count(*) from cf_profiles where name = 'T-over'")).toBe("0");

  const a = await device(browser);
  await a.route("**/rpc/cf_add_profile", (r) =>
    r.fulfill({ status: 400, contentType: "application/json", body: '{"message":"cf:full"}' }),
  );
  await a.goto("./#/profiles");
  await a.getByLabel("New profile").fill(uniq("over"));
  await a.getByRole("button", { name: "Make profile" }).click();
  await expect(a.locator(".cf-sync")).toContainText("no room for more profiles");
});

test("the website's key can't read tables or run maintenance", async () => {
  for (const t of ["cf_profiles", "cf_heroes", "cf_versions", "cf_portraits", "cf_rate"]) {
    const r = await fetch(`${PGRST}/${t}`);
    expect(r.status, t).toBe(401);
  }
  for (const f of ["cf_prune", "cf_tick", "cf_limits"]) expect((await rpc(f, {})).status, f).toBe(401);
  const r = await rpc("cf_save", { p_profile: "00000000-0000-0000-0000-000000000000", p_id: "x", p_base_rev: 0, p_data: {} });
  expect(r.body.message).toBe("cf:no-profile");
});

test("history copies are capped per day: site-wide, and per profile so one can't use them all", async () => {
  // In a transaction that's rolled back, so other tests don't see the extra copies.
  const out = execFileSync("psql", [DB, "-v", "ON_ERROR_STOP=1", "-tAq"], {
    input: `begin;
      delete from cf_versions;
      insert into cf_profiles (id, name) values
        ('00000000-0000-0000-0000-0000000000a1', 'T-cap-a'), ('00000000-0000-0000-0000-0000000000a2', 'T-cap-b');
      select count(*) from (select cf_keep('h-a', '00000000-0000-0000-0000-0000000000a1', '{}'::jsonb, false, now(), 'conflict')
        from generate_series(1, 80)) x;
      select count(*) from cf_versions where profile_id = '00000000-0000-0000-0000-0000000000a1';
      select count(*) from (select cf_keep('h-b', '00000000-0000-0000-0000-0000000000a2', '{}'::jsonb, false, now(), 'auto')
        from generate_series(1, 10)) x;
      select count(*) from cf_versions where profile_id = '00000000-0000-0000-0000-0000000000a2';
      rollback;`,
    encoding: "utf8",
  })
    .trim()
    .split("\n");
  // The flooding profile stops at 40; another profile still gets its copies.
  expect(out).toEqual(["80", "40", "10", "10"]);
  const lim = JSON.parse(sql("select cf_limits()"));
  expect(lim).toMatchObject({ versions_per_day: 500, versions_per_profile_day: 40, portraits: 300 });
});

test("XP and the levelling choice follow a hero to another device", async ({ browser }) => {
  const ana = uniq("xp");
  const a = await device(browser);
  await useProfile(a, ana);
  await starter(a, "Life Cleric");
  const id = await rename(a, "Mirela");
  await a.goto(`./#/sheet/${id}`);
  const bar = (p) => p.getByRole("region", { name: "Experience points" });
  await bar(a).getByRole("button", { name: "+ XP" }).click();
  await bar(a).getByLabel("XP to add").fill("450");
  await bar(a).getByRole("button", { name: "Add" }).click();
  await poll(() => sql(`select data->>'xp' from cf_heroes where id = '${id}'`)).toBe("450");

  const b = await device(browser);
  await useProfile(b, ana);
  await b.goto(`./#/sheet/${id}`);
  await expect(bar(b)).toContainText("Ready for level 2");
  await bar(b).getByRole("button", { name: "+ XP" }).click();
  await bar(b).getByRole("button", { name: /^Undo/ }).click();
  await poll(async () => (await wake(a), (await storage(a, CHARS))[0]?.xp)).toBe(0);
});
