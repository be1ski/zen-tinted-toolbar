// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// Adapted from ZenBrowserToolbarChild.sys.mjs (Zen Browser 1.27.1b): layered
// top-edge colour compositing and the five-point vote. Classic script: Firefox
// loads it as a content script, so only top-level function declarations.

function parseColor(css) {
  const re = /^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*(?:[,/]\s*(\d+(?:\.\d+)?)(%?)\s*)?\)$/i;
  const m = re.exec(css.trim());
  if (m) {
    const a = m[4] === undefined ? 1 : m[5] ? m[4] / 100 : +m[4];
    return [+m[1], +m[2], +m[3], a];
  }
  if (typeof OffscreenCanvas === "undefined") {
    return null;
  }
  const ctx = new OffscreenCanvas(1, 1).getContext("2d", { willReadFrequently: true });
  // A rejected value leaves fillStyle unchanged, so probe with two sentinels
  // to tell "rejected" from "equals the sentinel".
  for (const sentinel of ["#010203", "#040506"]) {
    ctx.fillStyle = sentinel;
    const before = ctx.fillStyle;
    ctx.fillStyle = css;
    if (ctx.fillStyle !== before) {
      ctx.clearRect(0, 0, 1, 1);
      ctx.fillRect(0, 0, 1, 1);
      const [r, g, b, a] = ctx.getImageData(0, 0, 1, 1).data;
      return [r, g, b, a / 255];
    }
  }
  return null;
}

function composite(layers, canvas) {
  const out = canvas.slice(0, 3);
  for (let i = layers.length - 1; i >= 0; i--) {
    const [r, g, b, a] = layers[i];
    [r, g, b].forEach((v, k) => (out[k] = v * a + out[k] * (1 - a)));
  }
  return out.map(Math.round);
}

function vote(points) {
  const counts = new Map();
  for (const p of points) {
    if (p) {
      counts.set(p.join(), (counts.get(p.join()) || 0) + 1);
    }
  }
  let best = null;
  for (const p of points) {
    // Strict > keeps the leftmost point among equal counts.
    if (p && (!best || counts.get(p.join()) > counts.get(best.join()))) {
      best = p;
    }
  }
  return best;
}

function isDark([r, g, b]) {
  const lin = v => ((v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
  return 0.2126 * lin(r) + 0.7152 * lin(g) + 0.0722 * lin(b) < 0.37;
}

function changed(a, b) {
  if (!a || !b) {
    return !!a !== !!b;
  }
  return a.some((v, i) => Math.abs(v - b[i]) > 2);
}
