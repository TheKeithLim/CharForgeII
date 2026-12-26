// The app's name, and that people keep everything they had under the old one.
// tests/fixtures/*-v1.21.json were made by v1.21: a browser's saved data (two
// heroes, homebrew, a profile and a DM's table) and a backup file.
import { test, expect } from "@playwright/test";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CHARS, HOMEBREW, seed, storage, trackErrors, view } from "./helpers.mjs";
import { serve } from "./serve.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (f) => readFile(path.join(ROOT, f), "utf8");
const old = async () => JSON.parse(await read("tests/fixtures/browser-v1.21.json"));
// The saved profile must never reach the real database: this address can't exist.
// (Blocking requests isn't enough: it doesn't apply once the offline cache runs.)
const NOWHERE = 'window.CF_CLOUD = { url: "https://cf-cloud.invalid", key: "none" };';
const OLD = /char(acter)?[ _-]?forge|b-?maps|arcane ?table/gi;

test("no file people see has an old name, or old address", async () => {
  const files = ["index.html", "app.js", "boot.js", "app.css", "srd.json", "sw.js", "cloud-config.js", "manifest.webmanifest", "README.md"];
  for (const f of files) {
    // The README also names the friends' build, a different app.
    const s = (await read(f)).replace("thekeithlim.github.io/CharForge/", "");
    expect([...s.matchAll(OLD)].map((m) => s.slice(Math.max(0, m.index - 40), m.index + 40)), f).toEqual([]);
  }
  // The changelog keeps the old name in its older entries.
  const log = await read("CHANGELOG.md");
  expect(log).toContain("Herobinder");
});

test("the installed app has the new name and is still the same app", async () => {
  const m = JSON.parse(await read("manifest.webmanifest"));
  expect([m.name, m.short_name]).toEqual(["Herobinder", "Herobinder"]);
  // Changing any of these would make installed copies a different app.
  expect(m).not.toHaveProperty("id");
  expect([m.start_url, m.scope]).toEqual(["./", "./"]);
});

test("the title, header, version line and credits say Herobinder", async ({ page }) => {
  await page.goto("./");
  await expect(page).toHaveTitle("Herobinder");
  await expect(page.getByRole("button", { name: "Herobinder home" })).toHaveText(/Herobinder/);
  await page.locator(".cf-starter").first().click();
  await page.waitForURL(/#\/build\//);
  await page.goto("./#/");
  await expect(page.locator(".cf-ver")).toHaveText("Herobinder v1.25 · part of Guildbinder");
  const link = page.locator(".cf-ver").getByRole("link", { name: "Guildbinder" });
  for (const [k, v] of [["href", "https://guildbinder.github.io/"], ["target", "_blank"], ["rel", "noopener"]]) await expect(link).toHaveAttribute(k, v);
  expect(await read("app.js")).toContain("Herobinder · summaries are the app’s own; full rules text comes from the SRD 5.1 (CC-BY-4.0)");
});

for (const width of [320, 390, 768, 1440])
  test(`the name fits the header at ${width} px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("./");
    const t = page.locator(".cf-brand-txt");
    await expect(t).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    const r = await page.evaluate(() => {
      const box = (e) => e.getBoundingClientRect(),
        t = document.querySelector(".cf-brand-txt"),
        b = box(t.closest("button")),
        w = box(t);
      return {
        lines: t.getClientRects().length,
        cut: t.closest("button").scrollWidth - t.closest("button").clientWidth,
        out: [w.left, innerWidth - w.right],
        over: [...document.querySelectorAll(".topbar button, .topbar a")]
          .filter((e) => e !== t.closest("button") && e.offsetParent)
          .map(box)
          .filter((x) => x.left < b.right && x.right > b.left && x.top < b.bottom && x.bottom > b.top).length,
      };
    });
    expect(r.lines).toBe(1);
    expect(r.cut).toBeLessThanOrEqual(0);
    expect(Math.min(...r.out)).toBeGreaterThanOrEqual(0);
    expect(r.over).toBe(0);
    process.env.CF_SHOTS && (await page.screenshot({ path: `${process.env.CF_SHOTS}/name-${width}.png` }));
  });

// The browser's saved data from v1.21, checked on screen and in storage.
async function kept(page, before) {
  await expect(page.locator("main")).toContainText("Bors");
  const now = await page.evaluate(() => ({ ...localStorage })),
    ids = (s) => JSON.parse(s[CHARS]).map((c) => [c.id, c.name, c.classId]);
  expect(ids(now)).toEqual(ids(before));
  expect(JSON.parse(now[HOMEBREW]).feats.map((f) => f.name)).toEqual(["Lucky Break"]);
  const cloud = (s) => (({ profile, tables, rev, sent }) => ({ profile, tables, rev, sent }))(JSON.parse(s["cfp.cloud.v2"]));
  expect(cloud(now)).toEqual(cloud(before));
  expect(Object.keys(now).sort()).toEqual(expect.arrayContaining(Object.keys(before).sort()));
  await page.goto(`${page.url().split("#")[0]}#/sheet/${JSON.parse(now[CHARS]).find((c) => c.name === "Bors").id}`);
  await expect(page.getByRole("region", { name: "DM's table" })).toContainText("At table “Friday Game”");
}

test("heroes, homebrew, the profile and its table from v1.21 are all still there", async ({ browser }) => {
  const page = await (await browser.newContext({ serviceWorkers: "block" })).newPage();
  await page.route("**/cloud-config.js", (r) => r.fulfill({ contentType: "text/javascript", body: NOWHERE }));
  const before = await old();
  await seed(page, before);
  await expect(page.locator(".cf-prof-btn")).toContainText("Old Player");
  await kept(page, before);
  await view(page, "Gear");
});

// The app as served from an address, without leaving this computer.
for (const [at, map] of [
  ["https://thekeithlim.github.io/herobinder/", "https://thekeithlim.github.io/dungeonbinder/"],
  ["https://guildbinder.github.io/herobinder/", "https://guildbinder.github.io/dungeonbinder/"],
  // Not GitHub Pages over https: the live map.
  ["https://example.github.io.evil.test/herobinder/", "https://thekeithlim.github.io/dungeonbinder/"],
  ["http://guildbinder.github.io/herobinder/", "https://thekeithlim.github.io/dungeonbinder/"],
  ["http://127.0.0.1:4173/", "https://thekeithlim.github.io/dungeonbinder/"],
])
  test(`at ${at} the map link goes to ${map}`, async ({ browser }) => {
    const ctx = await browser.newContext({ serviceWorkers: "block" }),
      page = await ctx.newPage(),
      before = await old(),
      base = new URL(at).pathname;
    await ctx.route(new URL(at).origin + "/**", (r) => {
      const f = new URL(r.request().url()).pathname.slice(base.length) || "index.html";
      return f === "cloud-config.js" ? r.fulfill({ contentType: "text/javascript", body: NOWHERE }) : r.fulfill({ path: path.join(ROOT, f) });
    });
    await page.goto(at);
    await page.evaluate((e) => Object.entries(e).forEach(([k, v]) => localStorage.setItem(k, v)), before);
    await page.goto(`${at}#/sheet/${JSON.parse(before[CHARS]).find((c) => c.name === "Bors").id}`);
    await page.reload();
    await expect(page.getByRole("region", { name: "DM's table" }).getByRole("link", { name: "Open the map" })).toHaveAttribute("href", map + "#room=DRAGON-1234");
    await ctx.close();
  });

test("a backup made by v1.21 restores, and a new one has the new name and the same format", async ({ page }) => {
  const errors = trackErrors(page),
    was = JSON.parse(await read("tests/fixtures/backup-v1.21.json"));
  await page.goto("./");
  await page.locator('input[type=file][accept*="json"]').first().setInputFiles(path.join(ROOT, "tests/fixtures/backup-v1.21.json"));
  await expect(page.locator(".notice")).toHaveText("Imported 2 characters and 1 homebrew entry.");
  expect((await storage(page, CHARS)).map((c) => c.name).sort()).toEqual(was.characters.map((c) => c.name).sort());
  expect((await storage(page, HOMEBREW)).feats.map((f) => f.name)).toEqual(["Lucky Break"]);
  await page.getByText("⋯ Backup").click();
  const [d] = await Promise.all([page.waitForEvent("download"), page.getByText("Download a backup of all").click()]);
  expect(d.suggestedFilename()).toMatch(/^herobinder-backup-\d{4}-\d\d-\d\d\.json$/);
  const now = JSON.parse(await readFile(await d.path(), "utf8"));
  expect(Object.keys(now)).toEqual(Object.keys(was));
  expect(Object.keys(now.characters[0]).sort()).toEqual(Object.keys(was.characters[0]).sort());
  expect(errors).toEqual([]);
});

// The app moved from /CharForgeII/ to /herobinder/ on the same site, so both
// addresses share one browser's storage and caches.
// CF_OLD_SITE: a folder with v1.21's own files. Without it, these files with the
// old name and the old cache.
async function site() {
  const root = await mkdtemp(path.join(tmpdir(), "cf-name-"));
  const put = async (from, folder) => {
    const dir = path.join(root, folder);
    await mkdir(dir, { recursive: true });
    for (const f of (await readdir(from)).filter((f) => /\.(html|js|css|json|webmanifest|png)$/.test(f) && !/^package/.test(f)).concat("fonts")) await cp(path.join(from, f), path.join(dir, f), { recursive: true });
    await writeFile(path.join(dir, "cloud-config.js"), NOWHERE);
    return dir;
  };
  const old = await put(process.env.CF_OLD_SITE || ROOT, "CharForgeII");
  if (!process.env.CF_OLD_SITE)
    for (const f of ["index.html", "app.js", "boot.js", "manifest.webmanifest", "sw.js"])
      await writeFile(path.join(old, f), (await readFile(path.join(old, f), "utf8")).replaceAll("Herobinder", "Character Forge").replace('"herobinder-v1"', '"cfp-v1"'));
  const server = await serve(root);
  return { put, url: `http://127.0.0.1:${server.address().port}`, end: () => (server.close(), rm(root, { recursive: true, force: true })) };
}
async function install(page, url) {
  await page.goto(url);
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.reload();
  await expect.poll(() => page.evaluate(() => !!navigator.serviceWorker.controller)).toBe(true);
}
// Every cache: its name, and a hash of each file in it.
const caches_ = (page) =>
  page.evaluate(async () => {
    const out = {};
    for (const k of await caches.keys()) {
      const c = await caches.open(k);
      out[k] = {};
      for (const r of await c.keys()) out[k][r.url] = [...new Uint8Array(await crypto.subtle.digest("SHA-256", await (await c.match(r)).arrayBuffer()))].join();
    }
    return out;
  });

test("a browser with the old address installed opens the new one: new files, offline, all data, separate caches", async ({ page, context }) => {
  const s = await site();
  try {
    const before = await old();
    await install(page, s.url + "/CharForgeII/");
    await page.evaluate((e) => Object.entries(e).forEach(([k, v]) => localStorage.setItem(k, v)), before);
    await page.reload();
    await expect(page).toHaveTitle("Character Forge");
    const was = await caches_(page);
    expect(Object.keys(was)).toEqual(["cfp-v1"]);
    await s.put(ROOT, "herobinder");
    await page.goto(s.url + "/herobinder/");
    await expect(page).toHaveTitle("Herobinder"); // the first time, not after a reload
    await install(page, s.url + "/herobinder/");
    expect(await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).map((r) => new URL(r.scope).pathname).sort())).toEqual(["/CharForgeII/", "/herobinder/"]);
    const now = await caches_(page);
    expect(Object.keys(now).sort()).toEqual(["cfp-v1", "herobinder-v1"]);
    expect(now["cfp-v1"]).toEqual(was["cfp-v1"]);
    expect(Object.keys(now["herobinder-v1"]).filter((u) => !u.startsWith(s.url + "/herobinder/"))).toEqual([]);
    await context.setOffline(true);
    await page.reload();
    await expect(page).toHaveTitle("Herobinder");
    await kept(page, before);
    // With the old worker and its cache gone, as the old address will do, it still works.
    await page.evaluate(async () => {
      for (const r of await navigator.serviceWorker.getRegistrations()) r.scope.includes("CharForgeII") && (await r.unregister());
      await caches.delete("cfp-v1");
    });
    await page.goto(s.url + "/herobinder/");
    await page.reload();
    await kept(page, before);
  } finally {
    await context.setOffline(false);
    await s.end();
  }
});

test("a copy at the old address also updates in place, keeps its data and works offline", async ({ page, context }) => {
  const s = await site();
  try {
    const before = await old();
    await install(page, s.url + "/CharForgeII/");
    await page.evaluate((e) => Object.entries(e).forEach(([k, v]) => localStorage.setItem(k, v)), before);
    await s.put(ROOT, "CharForgeII");
    await expect.poll(async () => (await page.reload(), page.title()), { intervals: [1000] }).toBe("Herobinder");
    await expect.poll(() => page.evaluate(() => caches.has("herobinder-v1"))).toBe(true);
    await context.setOffline(true);
    await page.reload();
    await expect(page).toHaveTitle("Herobinder");
    await kept(page, before);
  } finally {
    await context.setOffline(false);
    await s.end();
  }
});
