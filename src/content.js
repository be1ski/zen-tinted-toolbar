// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.

// Adapted from ZenBrowserToolbarChild.sys.mjs (Zen Browser 1.27.1b): canvasColor, layerOf and flatColorAtPoint,
// with the public document.elementsFromPoint in place of windowUtils.nodesFromRect. color.js runs first and provides
// the colour functions.
"use strict";

const POINTS = 5;
const OPAQUE = 0.99; // Zen's canvasColor: an alpha within its OPAQUE_THRESHOLD (0.01) of 1 counts as opaque
const LOG = "zen-tinted-toolbar:";
// Before the background script listens (at startup) there is no receiving end; the page samples again later.
const MISSING = "Receiving end does not exist";

function canvasColor() {
  for (const element of [document.documentElement, document.body]) {
    const color = element && parseColor(getComputedStyle(element).backgroundColor);
    if (color?.[3] >= OPAQUE) {
      return color.slice(0, 3);
    }
  }
  const scheme = getComputedStyle(document.documentElement).colorScheme;
  const dark =
    scheme.includes("dark") && (!scheme.includes("light") || matchMedia("(prefers-color-scheme: dark)").matches);
  return dark ? [28, 27, 34] : [255, 255, 255];
}

// null makes the point unknown: the colour cannot be read, or a background image lies over a colour that is not
// opaque.
function layerOf(element, layers) {
  let layer = layers.get(element);
  if (layer === undefined) {
    const style = getComputedStyle(element);
    const color = parseColor(style.backgroundColor);
    layer =
      color && (color[3] >= 1 || style.backgroundImage === "none")
        ? [color[0], color[1], color[2], color[3] * parseFloat(style.opacity)]
        : null;
    layers.set(element, layer);
  }
  return layer;
}

function colorAt(x, y, layers, canvas) {
  const stack = [];
  for (const element of document.elementsFromPoint(x, y)) {
    const layer = layerOf(element, layers);
    if (!layer) {
      return null;
    }
    stack.push(layer);
    if (layer[3] >= 1) {
      break;
    }
  }
  return composite(stack, canvas);
}

function sampleTopEdge() {
  if (!document.documentElement) {
    return { color: null, dark: null };
  }
  const layers = new Map();
  const canvas = canvasColor();
  const points = [];
  for (let i = 0; i < POINTS; i++) {
    points.push(colorAt((innerWidth * (i + 0.5)) / POINTS, 1, layers, canvas));
  }
  const color = vote(points);
  return { color, dark: color && isDark(color) };
}

// What the page last sent: the change filter compares with it. A failed send clears it while it is still the latest,
// so the same colour goes again.
let reported = false;
let lastColor = null;
let sampledAt = -Infinity;
let idle = 0;
let timer = 0;
let forced = false;

// At most one sample per 100 ms, in an idle callback; an event during a wait is covered by the pending sample.
// A forced sample reports without the change filter; a pending force holds until the next sample runs.
function schedule(force) {
  forced ||= force;
  if (idle || timer) {
    return;
  }
  const wait = 100 - (performance.now() - sampledAt);
  if (wait > 0) {
    timer = setTimeout(() => {
      timer = 0;
      schedule(false);
    }, wait);
    return;
  }
  idle = requestIdleCallback(
    () => {
      idle = 0;
      sampledAt = performance.now();
      const force = forced;
      forced = false;
      const { color, dark } = sampleTopEdge();
      if (reported && !force && !changed(color, lastColor)) {
        return;
      }
      reported = true;
      lastColor = color;
      browser.runtime.sendMessage({ type: "ztt-color", color, dark }).catch(e => {
        if (lastColor === color) {
          reported = false;
          lastColor = null;
        }
        if (!String(e?.message).includes(MISSING)) {
          console.error(LOG, e);
        }
      });
    },
    { timeout: 200 }
  );
}

browser.runtime.onMessage.addListener(message => {
  if (message?.type === "ztt-sample") {
    schedule(true);
  }
});
document.addEventListener("DOMContentLoaded", () => schedule(false));
addEventListener("pageshow", event => schedule(event.persisted));
addEventListener("resize", () => schedule(false));
// Capturing on the window also catches scrolls of inner boxes, whose scroll events do not bubble.
addEventListener("scroll", () => schedule(false), { capture: true, passive: true });
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && schedule(false));
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => schedule(false));
if (document.readyState !== "loading") {
  schedule(false);
}
