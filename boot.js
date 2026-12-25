(function () {
  try {
    var R = function (a) {
        return function () {
          a |= 0;
          a = (a + 0x6d2b79f5) | 0;
          var t = Math.imul(a ^ (a >>> 15), 1 | a);
          t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
          return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
      },
      put = function (c, k) {
        c.toBlob(function (b) {
          b &&
            document.documentElement.style.setProperty(
              k,
              "url(" + URL.createObjectURL(b) + ")",
            );
        });
      },
      r = R(7),
      g = document.createElement("canvas");
    g.width = g.height = 512;
    var x = g.getContext("2d"),
      im = x.createImageData(512, 512),
      d = im.data;
    for (var i = 0; i < d.length; i += 4) {
      var v = r();
      d[i] = 107;
      d[i + 1] = 79;
      d[i + 2] = 36;
      d[i + 3] = v * v * 70;
    }
    x.putImageData(im, 0, 0);
    put(g, "--cf-grain");
    var b = document.createElement("canvas");
    b.width = b.height = 900;
    var y = b.getContext("2d");
    r = R(11);
    for (var n = 0; n < 34; n++) {
      var px = r() * 900,
        py = r() * 900,
        rad = 60 + r() * 260,
        al = 0.025 + r() * 0.09,
        dk = r() < 0.25;
      for (var ox = -900; ox <= 900; ox += 900)
        for (var oy = -900; oy <= 900; oy += 900) {
          var cx = px + ox,
            cy = py + oy;
          if (cx + rad < 0 || cx - rad > 900 || cy + rad < 0 || cy - rad > 900)
            continue;
          var gr = y.createRadialGradient(cx, cy, 0, cx, cy, rad);
          gr.addColorStop(
            0,
            dk
              ? "rgba(110,70,20," + al * 1.4 + ")"
              : "rgba(140,97,36," + al + ")",
          );
          gr.addColorStop(0.55, "rgba(140,97,36," + al * 0.45 + ")");
          gr.addColorStop(1, "rgba(140,97,36,0)");
          y.fillStyle = gr;
          y.fillRect(cx - rad, cy - rad, rad * 2, rad * 2);
        }
    }
    put(b, "--cf-blot");
  } catch (e) {}
  if ("serviceWorker" in navigator)
    navigator.serviceWorker.addEventListener("message", function (e) {
      if (
        !e.data ||
        e.data.type !== "cf-update" ||
        document.getElementById("cf-upd")
      )
        return;
      var t = document.createElement("div");
      t.id = "cf-upd";
      t.className = "cf-toast no-print";
      t.setAttribute("role", "status");
      t.style.cssText = "top:1rem;bottom:auto";
      t.innerHTML =
        '<span>A new version of Herobinder is ready.</span><button type="button" class="btn small">Reload</button><button type="button" class="cf-toast-x" aria-label="Dismiss">\u00d7</button>';
      var b = t.querySelectorAll("button");
      b[0].onclick = function () {
        location.reload();
      };
      b[1].onclick = function () {
        t.remove();
      };
      document.body.appendChild(t);
    });
  (function () {
    var m = document.querySelector('meta[name="theme-color"]'),
      q = 0;
    function f() {
      q = 0;
      var t = document.querySelector(".topbar");
      if (m && t) {
        var c = getComputedStyle(t).backgroundColor;
        if (c && c !== "rgba(0, 0, 0, 0)") m.setAttribute("content", c);
      }
    }
    function s() {
      q || (q = requestAnimationFrame(f));
    }
    addEventListener("hashchange", s);
    addEventListener("load", s);
    new MutationObserver(s).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "class"],
    });
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", s);
    addEventListener("DOMContentLoaded", function () {
      var r = document.getElementById("root");
      r && new MutationObserver(s).observe(r, { childList: true });
    });
  })();
  if ("serviceWorker" in navigator)
    addEventListener("load", function () {
      navigator.serviceWorker.controller &&
        navigator.serviceWorker.controller.postMessage({ type: "cf-check" });
    });
  if ("serviceWorker" in navigator && /^https?:$/.test(location.protocol))
    addEventListener("load", function () {
      navigator.serviceWorker.register("sw.js").catch(function () {});
    });
})();
