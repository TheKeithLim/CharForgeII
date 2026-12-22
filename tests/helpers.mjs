export const CHARS = "cfpublic.characters.v1";
export const HOMEBREW = "cfpublic.homebrew.v1";

export const PHONE = { viewport: { width: 390, height: 664 }, deviceScaleFactor: 3, isMobile: true, hasTouch: true };

/** Collect uncaught page errors so a test can assert there were none. */
export function trackErrors(page) {
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  return errors;
}

export async function storage(page, key) {
  return page.evaluate((k) => JSON.parse(localStorage.getItem(k) ?? "null"), key);
}

/** Pick a starter hero on Home; returns the new character's id. */
export async function startHero(page, name = "Life Cleric") {
  await page.goto("./");
  await page.locator(".cf-starter", { hasText: name }).click();
  await page.waitForURL(/#\/build\//);
  return (await storage(page, CHARS))[0].id;
}

export async function go(page, hash) {
  await page.evaluate((h) => (location.hash = h), hash);
  await page.waitForTimeout(150);
}

/** Seed localStorage before the app reads it. */
export async function seed(page, entries) {
  await page.goto("./");
  await page.evaluate((e) => {
    localStorage.clear();
    for (const [k, v] of Object.entries(e)) localStorage.setItem(k, v);
  }, entries);
  await page.reload();
}

/** Text with a solid background whose contrast is below WCAG AA. */
export function contrastFailures(page) {
  return page.evaluate(() => {
    const parse = (c) => c.match(/[\d.]+/g).map(Number);
    const lum = (m) => {
      const f = (v) => ((v /= 255) <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
      return 0.2126 * f(m[0]) + 0.7152 * f(m[1]) + 0.0722 * f(m[2]);
    };
    const bgOf = (el) => {
      for (; el; el = el.parentElement) {
        const c = parse(getComputedStyle(el).backgroundColor);
        if (c.length < 4 || c[3] >= 0.99) return c;
        if (c[3] > 0.05) return null; // translucent layer: skip, can't judge reliably
      }
      return [255, 255, 255];
    };
    const out = [];
    for (const el of document.querySelectorAll("body *")) {
      if (![...el.childNodes].some((n) => n.nodeType === 3 && n.textContent.trim())) continue;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) continue;
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden" || Number(cs.opacity) === 0) continue;
      const bg = bgOf(el);
      if (!bg) continue;
      const a = lum(parse(cs.color));
      const b = lum(bg);
      const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const size = parseFloat(cs.fontSize);
      const large = size >= 24 || (size >= 18.66 && Number(cs.fontWeight) >= 700);
      if (ratio < (large ? 3 : 4.5)) out.push(`${ratio.toFixed(2)} "${el.textContent.trim().slice(0, 30)}"`);
    }
    return [...new Set(out)];
  });
}

// Opens a view of the play sheet: the tab row on wide screens, the dock on phones.
export async function view(page, name) {
  const bar = page.locator(".cf-vbar:visible, .cf-dock:visible").first();
  await bar.getByRole("tab", { name: new RegExp(name) }).click();
}
