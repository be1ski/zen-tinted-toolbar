// Chrome-context actions and scenarios of the end-to-end check. tests/e2e.py sends this file whole through
// Marionette on every call, with the action or scenario name and its argument.
const { AddonManager } = ChromeUtils.importESModule("resource://gre/modules/AddonManager.sys.mjs");
const { ExtensionPermissions } = ChromeUtils.importESModule("resource://gre/modules/ExtensionPermissions.sys.mjs");
const { ExtensionActivityLog } = ChromeUtils.importESModule("resource://gre/modules/ExtensionActivityLog.sys.mjs");

const ADDON_ID = "zen-tinted-toolbar@be1ski";
const LOG_PREFIX = "zen-tinted-toolbar:";
const mainWindow = window;

let C; // { port, headful }, from setup

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const animationFrame = () => new Promise(resolve => mainWindow.requestAnimationFrame(resolve));

async function waitFor(fn, what, ms = 10000) {
  const end = Date.now() + ms;
  let lastError = null;
  while (Date.now() < end) {
    try {
      const value = await fn();
      if (value) {
        return value;
      }
    } catch (e) {
      lastError = e;
    }
    await sleep(50);
  }
  throw new Error(`timeout: ${what}` + (lastError ? `; last error: ${lastError}\n${lastError.stack}` : ""));
}

function within(promise, what, ms = 10000) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout: ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

const getAddon = () => within(AddonManager.getAddonByID(ADDON_ID), "add-on looked up");

const { gBrowser } = mainWindow;
const MAC = mainWindow.AppConstants.platform === "macosx";
const GTK = mainWindow.AppConstants.platform === "linux";
const gtkGui = () => GTK && C?.headful;
const SCHEME_PREF = "zen.view.window.scheme";
const HIDE_EXTENSIONS_PREF = "zen.theme.hide-unified-extensions-button";
const BLUE = [51, 102, 204];
const RED = [204, 51, 51];
const LIGHT = [246, 248, 250];
const WHITE = [255, 255, 255];
const DARK_CANVAS = [28, 27, 34];
const CONTENT_SCHEME_PREF = "layout.css.prefers-color-scheme.content-override"; // 0 dark, 1 light
// After a page's first report, its load's other samples (DOMContentLoaded and pageshow, at most 100 ms apart, each in an
// idle callback with a 200 ms timeout) are over within this time; a change after it needs a trigger of its own.
const QUIET_MS = 400;
const page = path => `http://ztt.test:${C.port}${path}`;
const root = () => mainWindow.document.documentElement;
const near = (a, b) => a.length === b.length && a.every((v, i) => Math.abs(v - b[i]) <= 2);
const coloured = c => s => !s.fallback && near(s.bg, c);
const msSince = (t, t0) => (t === undefined ? null : Math.round(t - t0));
const radii = style => ["TopLeft", "TopRight", "BottomRight", "BottomLeft"].map(c => style[`border${c}Radius`]);

function parseCss(css) {
  const srgb = /^color\(srgb ([^)/]*)(?:\/([^)]*))?\)$/.exec(css);
  if (srgb) {
    const rgb = srgb[1].trim().split(/\s+/).map(v => Math.round(Number(v) * 255));
    return srgb[2] === undefined ? rgb : [...rgb, Number(srgb[2])];
  }
  const m = /^rgba?\(([^)]*)\)$/.exec(css);
  return m ? m[1].split(/[\s,/]+/).filter(Boolean).map(Number) : css;
}

const round = v => Math.round(v * 10) / 10;

const isLoaded = (browser, url) => browser.currentURI.spec === url && !browser.webProgress.isLoadingDocument;
const loadedIn = (browser, url, what = `${url} loaded`) => waitFor(() => isLoaded(browser, url), what);
const loadIn = (browser, url, loadFlags = 0) =>
  browser.loadURI(Services.io.newURI(url), { triggeringPrincipal: Services.scriptSecurityManager.getSystemPrincipal(), loadFlags });

// Zen's empty tab (selected at startup) would load url in another tab, so a new blank tab is selected first.
async function open(url) {
  const fromEmptyTab = gBrowser.selectedTab.hasAttribute("zen-empty-tab");
  if (fromEmptyTab) {
    gBrowser.selectedTab = gBrowser.addTrustedTab("about:blank");
  }
  const browser = gBrowser.selectedBrowser;
  // A second about:blank load can replace the address just submitted by GTK's synchronous input.
  const reuseBlank = gtkGui() && url === "about:blank" && (fromEmptyTab || browser.currentURI.spec === url);
  if (!reuseBlank) {
    mainWindow.openTrustedLinkIn(url, "current");
  }
  await loadedIn(browser, url);
}

function stripOf(win) {
  const r = win.document.documentElement;
  return {
    bg: parseCss(win.getComputedStyle(win.document.getElementById("nav-bar")).backgroundColor),
    tone: r.getAttribute("ztt-tone"),
    fallback: r.hasAttribute("ztt-fallback"),
  };
}

// Waits for a strip state that done accepts and returns it once the strip's fade to a new colour has ended; at is when
// done first accepted it.
async function pollStrip(done, ms = 3000, win = mainWindow) {
  const end = performance.now() + ms;
  const fading = () => win.document.getElementById("nav-bar").getAnimations().length > 0;
  let since = null;
  for (;;) {
    const value = stripOf(win);
    const now = performance.now();
    since = done(value) ? (since ?? now) : null;
    if (since !== null && !fading()) {
      return { value, at: since };
    }
    if (now > end) {
      return null;
    }
    await sleep(16);
  }
}

async function expectStrip(done, what, ms, win = mainWindow) {
  if (!(await pollStrip(done, ms, win))) {
    throw new Error(`timeout: ${what}; strip ${JSON.stringify(stripOf(win))}`);
  }
}

async function tint(path) {
  await open("about:blank");
  await expectStrip(s => s.fallback, "fallback on about:blank", 2000);
  await open(page(path));
  return stripWhen(s => !s.fallback);
}

async function blueFirst() {
  await open(page("/solid?c=3366cc"));
  await expectStrip(coloured(BLUE), "the blue page's colour");
}

const stripWhen = async (done, ms) => (await pollStrip(done, ms))?.value ?? actions.strip();

async function shows(path, colour = BLUE) {
  const strip = await tint(path);
  if (!coloured(colour)(strip)) {
    throw new Error(`${path} shows ${JSON.stringify(strip)}, not ${colour}`);
  }
  await sleep(QUIET_MS);
  return strip;
}

// body runs as a frame script in browser's page, where `content` is the page's window.
function inContent(body, browser = gBrowser.selectedBrowser) {
  const mm = browser.messageManager;
  const reply = `ztt-test:${Math.random()}`;
  let listener;
  const result = new Promise((resolve, reject) => {
    listener = ({ data }) => {
      if (data.error) {
        reject(new Error(`in the page: ${data.error.message}\n${data.error.stack}`));
      } else {
        resolve(data.value);
      }
    };
    mm.addMessageListener(reply, listener);
  });
  const send = JSON.stringify(reply);
  const script = `(async () => { ${body} })().then(value => sendAsyncMessage(${send}, { value }),
    e => sendAsyncMessage(${send}, { error: { message: String(e), stack: String(e?.stack ?? "") } }))`;
  mm.loadFrameScript(`data:,${encodeURIComponent(script)}`, false);
  return within(result, `in the page: ${body}`).finally(() => mm.removeMessageListener(reply, listener));
}

// Runs body, then every cleanup step, each even when an earlier one threw. The body's error is the one thrown; a
// cleanup step's only when the body succeeded.
async function withCleanup(body, ...steps) {
  let result;
  let error = null;
  try {
    result = await body();
  } catch (e) {
    error = e;
  }
  for (const step of steps) {
    try {
      await step();
    } catch (e) {
      error ??= e;
    }
  }
  if (error) {
    throw error;
  }
  return result;
}

function closeOtherTabs() {
  for (const tab of gBrowser.visibleTabs) {
    if (tab !== gBrowser.selectedTab) {
      gBrowser.removeTab(tab, { animate: false });
    }
  }
}

function watchLoad() {
  const browser = gBrowser.selectedBrowser;
  const marks = {};
  const { LOCATION_CHANGE_SAME_DOCUMENT, STATE_STOP, STATE_IS_NETWORK, STATE_IS_WINDOW } = Ci.nsIWebProgressListener;
  const stop = STATE_STOP | STATE_IS_NETWORK | STATE_IS_WINDOW;
  const listener = {
    onLocationChange(b, webProgress, request, location, flags) {
      if (b === browser && webProgress.isTopLevel && !(flags & LOCATION_CHANGE_SAME_DOCUMENT)) {
        marks.location ??= performance.now();
      }
    },
    onStateChange(b, webProgress, request, flags) {
      if (b === browser && webProgress.isTopLevel && (flags & stop) === stop) {
        marks.stop ??= performance.now();
      }
    },
  };
  gBrowser.addTabsProgressListener(listener);
  return { marks, end: () => gBrowser.removeTabsProgressListener(listener) };
}

async function pixel(x, y) {
  const bitmap = await mainWindow.browsingContext.currentWindowGlobal.drawSnapshot(
    new mainWindow.DOMRect(x, y, 1, 1),
    1,
    "white"
  );
  const context = new mainWindow.OffscreenCanvas(1, 1).getContext("2d");
  context.drawImage(bitmap, 0, 0);
  return [...context.getImageData(0, 0, 1, 1).data.slice(0, 3)];
}

function setPref(name, value) {
  if (typeof value == "boolean") {
    Services.prefs.setBoolPref(name, value);
  } else {
    Services.prefs.setIntPref(name, value);
  }
}

// n equal reads in a row: the transitions are over.
async function steady(fn, what, n = 5) {
  const reads = [];
  const value = await waitFor(async () => {
    reads.push(JSON.stringify(await fn()));
    return reads.length >= n && reads.slice(-n).every(r => r === reads.at(-1)) && reads.at(-1);
  }, `${what} steady`);
  return JSON.parse(value);
}

const steadyPixel = (x, y) => steady(() => pixel(x, y), `pixel ${x},${y}`, 3);

async function setAddon(enabled, wins = [mainWindow, modeWindow].filter(Boolean)) {
  const addon = await getAddon();
  await within(enabled ? addon.enable() : addon.disable(), `add-on ${enabled ? "enabled" : "disabled"}`);
  await waitFor(() => wins.every(w => has(w, "ztt") === enabled), `add-on ${enabled ? "attached" : "detached"}`);
}

const whileDisabled = read => withCleanup(async () => {
  await setAddon(false);
  return read();
}, () => setAddon(true));

async function attachedTo(win) {
  try {
    await waitFor(() => has(win, "ztt"), "the add-on attached");
  } catch (e) {
    try {
      const addon = await getAddon();
      const state = {
        addon: addon && { active: addon.isActive, userDisabled: addon.userDisabled },
        delayedStartupFinished: !!win.gBrowserInit?.delayedStartupFinished,
        attrs: zttAttrs(win),
      };
      e.message += `; last state ${JSON.stringify(state)}`;
    } catch (diagnostics) {
      e.message += `; last state not read: ${diagnostics}`;
    }
    throw e;
  }
}

function iconColour(icon) {
  const style = el => mainWindow.getComputedStyle(el);
  const [r, g, b, a = 1] = parseCss(style(icon).fill);
  let alpha = a * Number(style(icon).fillOpacity);
  for (let el = icon; el?.nodeType === 1; el = el.parentNode) {
    alpha *= Number(style(el).opacity);
  }
  return [r, g, b, Math.round(alpha * 1000) / 1000];
}

// How an element is painted, against the strip behind it: "lighter" or "darker" by the pixel that differs from the
// rect's corner (the strip) the most, or "none" when nothing differs. Reads pixels, not computed styles.
async function painted(el) {
  const r = el.getBoundingClientRect();
  const bitmap = await mainWindow.browsingContext.currentWindowGlobal.drawSnapshot(
    new mainWindow.DOMRect(r.x, r.y, r.width, r.height), 1, "white");
  const canvas = mainWindow.document.createElementNS("http://www.w3.org/1999/xhtml", "canvas");
  [canvas.width, canvas.height] = [bitmap.width, bitmap.height];
  const ctx = canvas.getContext("2d");
  ctx.drawImage(bitmap, 0, 0);
  const d = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const lum = i => 0.3 * d[i] + 0.59 * d[i + 1] + 0.11 * d[i + 2];
  const bg = lum(0);
  let most = 0;
  for (let i = 0; i < d.length; i += 4) {
    if (Math.abs(lum(i) - bg) > Math.abs(most)) {
      most = lum(i) - bg;
    }
  }
  return Math.abs(most) < 40 ? "none" : most > 0 ? "lighter" : "darker";
}

let modeWindow = null; // a window a mode opened (popup, Little Zen); look() reads it while it is open

const has = (win, name) => win.document.documentElement.hasAttribute(name);
const zttAttrs = win => [...win.document.documentElement.attributes].map(a => a.name).filter(n => n.startsWith("ztt"));
const is = (win, name) => win.document.documentElement.getAttribute(name) === "true";
const boolPref = (name, value) => on => Services.prefs.setBoolPref(name, on ? value : !value);

// Compact Mode, null while Zen animates into or out of it: it ignores a switch then.
const compactHolds = w => (has(w, "zen-compact-animating") ? null : is(w, "zen-compact-mode"));

// The states that keep Zen's own look: set(on) switches a mode of the main window, open() opens a window in it;
// holds(win) is the mode's own state.
const MODES = {
  "single-toolbar": { set: boolPref("zen.view.use-single-toolbar", true), holds: w => is(w, "zen-single-toolbar") },
  compact: {
    set: on => {
      mainWindow.gZenCompactModeManager.preference = on;
    },
    holds: compactHolds,
  },
  "compact-hidden-toolbar": {
    set: on => {
      setPref("zen.view.compact.hide-toolbar", on);
      mainWindow.gZenCompactModeManager.preference = on;
    },
    holds: compactHolds,
  },
  bookmarks: {
    set: on => mainWindow.CustomizableUI.setToolbarVisibility("PersonalToolbar", on),
    holds: w => has(w, "zen-has-bookmarks"),
  },
  "collapsed-sidebar": { set: boolPref("zen.view.sidebar-expanded", false), holds: w => !has(w, "zen-sidebar-expanded") },
  "right-side": { set: boolPref("zen.tabs.vertical.right-side", true), holds: w => is(w, "zen-right-side") },
  customize: {
    async set(on) {
      const event = on ? "customizationready" : "aftercustomization";
      const finished = new Promise(resolve => mainWindow.gNavToolbox.addEventListener(event, resolve, { once: true }));
      if (on) {
        mainWindow.gCustomizeMode.enter();
      } else {
        mainWindow.gCustomizeMode.exit();
      }
      await within(finished, event);
    },
    holds: w => has(w, "customizing"),
  },
  "dom-fullscreen": {
    async set(on) {
      if (on) {
        setPref("full-screen-api.allow-trusted-requests-only", false);
        gBrowser.selectedBrowser.focus(); // denied unless the page's tab has focus, as after a click in it
        const error = await inContent(
          "try { await content.document.documentElement.requestFullscreen(); } catch (e) { return String(e); }"
        );
        if (error) {
          throw new Error(`requestFullscreen: ${error}`);
        }
      } else {
        await inContent("if (content.document.fullscreenElement) await content.document.exitFullscreen();");
        Services.prefs.clearUserPref("full-screen-api.allow-trusted-requests-only");
      }
    },
    holds: w => has(w, "inDOMFullscreen"),
  },
  "window-fullscreen": {
    set: on => {
      mainWindow.fullScreen = on;
    },
    holds: w => has(w, "inFullscreen") && !has(w, "inDOMFullscreen"),
  },
  "sidebar-panel": {
    set: on => (on ? mainWindow.SidebarController.show("viewBookmarksSidebar") : mainWindow.SidebarController.hide()),
    holds: w => !w.document.getElementById("sidebar-box").hidden,
  },
  popup: {
    async open() {
      const before = new Set(windows());
      setPref("dom.disable_open_during_load", false);
      try {
        await inContent(`content.open(${JSON.stringify(page("/solid?c=3366cc"))}, "", "popup,width=600,height=400");`);
        return await waitFor(
          () => windows().find(w => !before.has(w) && w.gBrowserInit?.delayedStartupFinished),
          "the popup window"
        );
      } finally {
        Services.prefs.clearUserPref("dom.disable_open_during_load");
      }
    },
    holds: w => has(w, "popup-window"),
  },
  "little-zen": {
    async open() {
      const { ZenLittleWindow } = ChromeUtils.importESModule(
        "resource:///modules/zen/littlewindow/ZenLittleWindow.sys.mjs"
      );
      const win = ZenLittleWindow.open({ openerWindow: mainWindow, url: page("/solid?c=3366cc") });
      await waitFor(() => win?.gBrowserInit?.delayedStartupFinished, "the Little Zen window");
      return win;
    },
    holds: w => has(w, "zen-little-window"),
  },
};

let splitTabs = []; // the tabs split() put side by side, in pane order

const panesOf = tabs => tabs.map(t => t.linkedBrowser.closest(".browserSidebarContainer"));

const LONG_HOST = "l".repeat(64 - ".ztt.test".length) + ".ztt.test";
const DIGIT_HOST = "1" + LONG_HOST.slice(1);

function hostChars() {
  const doc = mainWindow.document;
  const node = doc.createTreeWalker(doc.querySelector("#ztt-host .ztt-text"), mainWindow.NodeFilter.SHOW_TEXT).nextNode();
  const range = doc.createRange();
  return [...node.data].map((c, i) => {
    range.setStart(node, i);
    range.setEnd(node, i + 1);
    return range.getBoundingClientRect();
  });
}
const hostInOrder = () => hostChars().every((r, i, all) => i === 0 || r.left >= all[i - 1].right - 0.5);
const hostPage = (host = "www.ztt.test", path = "/path?q=1") => `http://${host}:${C.port}${path}`;
const centreOf = r => [r.left + r.width / 2, r.top + r.height / 2];
const shownEl = el => {
  const r = el?.getBoundingClientRect();
  const style = el && mainWindow.getComputedStyle(el);
  return !!el && r.width > 0 && r.height > 0 && style.visibility === "visible" && Number(style.opacity) > 0;
};
const hitEl = el => shownEl(el) && el.contains(mainWindow.document.elementFromPoint(...centreOf(el.getBoundingClientRect())));
// Zen's placement flag is true even with a system titlebar or in headless GTK. Fullscreen brings the buttons back
// with a system titlebar if GTK has client-side decorations. Check this independently of the visible box.
const captionInStrip = () => mainWindow.gZenVerticalTabsManager.isWindowsStyledButtons &&
  (!GTK || has(mainWindow, "customtitlebar") ||
    (has(mainWindow, "inFullscreen") && mainWindow.matchMedia("(-moz-gtk-csd-available)").matches));
const gtkHasButton = name => mainWindow.matchMedia(`(-moz-gtk-csd-${name}-button)`).matches;
const captionBox = () => {
  const box = mainWindow.document.querySelector("#nav-bar .titlebar-buttonbox-container");
  return shownEl(box) ? box : null;
};
const shownWithLabel = el => {
  const hit = mainWindow.document.elementFromPoint(...centreOf(el.getBoundingClientRect()));
  const label = actions.host().shown;
  return (label && hitEl(el)) || { label, shown: shownEl(el), hit: hit?.id || hit?.className || hit?.localName || null };
};
const settledHost = () => steady(actions.host, "host label");
// A results row on screen: visible, under no transparent element, its non-empty box partly inside the results list and
// the window.
const resultRowShown = () => {
  const doc = mainWindow.document;
  const list = doc.querySelector("#urlbar .urlbarView")?.getBoundingClientRect();
  const overlap = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const screen = { left: 0, top: 0, right: mainWindow.innerWidth, bottom: mainWindow.innerHeight };
  return [...doc.querySelectorAll("#urlbar .urlbarView-row")].some(row => {
    const r = row.getBoundingClientRect();
    let alpha = r.width > 0 && r.height > 0 && !!list && overlap(r, list) && overlap(r, screen) &&
      mainWindow.getComputedStyle(row).visibility === "visible";
    for (let el = row; alpha && el?.nodeType === 1; el = el.parentNode) {
      alpha = Number(mainWindow.getComputedStyle(el).opacity) > 0;
    }
    return alpha;
  });
};
const paletteOpen = () => mainWindow.gURLBar.view.isOpen && mainWindow.gURLBar.getAttribute("zen-floating-urlbar") === "true";
// With GTK event synthesis the field can already have focus while Zen is still opening the palette.
const readyToType = () => mainWindow.gURLBar.focused && (!gtkGui() || paletteOpen());

async function holds(fn, ms = 2000) {
  try {
    return !!(await waitFor(fn, "", ms));
  } catch {
    return false;
  }
}

// GTK can't reliably warp the pointer on Wayland or XWayland, so use Gecko's trusted events and hit testing.
// Headless Zen never calls the sendNativeMouseEvent observer, so wait for the DOM event
// (a move to where the pointer already is sends none).
async function nativeMouse(kind, x, y) {
  const wu = mainWindow.windowUtils;
  const [message, type] = {
    move: [wu.NATIVE_MOUSE_MESSAGE_MOVE, "mousemove"],
    down: [wu.NATIVE_MOUSE_MESSAGE_BUTTON_DOWN, "mousedown"],
    up: [wu.NATIVE_MOUSE_MESSAGE_BUTTON_UP, "mouseup"],
  }[kind];
  if (gtkGui()) {
    mainWindow.synthesizeMouseEvent(type, x, y, { button: 0, clickCount: 1 });
    return;
  }
  let listener;
  const seen = new Promise(resolve => mainWindow.addEventListener(type, (listener = resolve), { capture: true }));
  const scale = mainWindow.devicePixelRatio; // the event takes device pixels (2 per CSS pixel on a Retina display)
  wu.sendNativeMouseEvent((mainWindow.mozInnerScreenX + x) * scale, (mainWindow.mozInnerScreenY + y) * scale, message, 0, 0, root(), null);
  await Promise.race([seen, sleep(1000)]);
  mainWindow.removeEventListener(type, listener, { capture: true });
}

// Trusted key presses, as from the keyboard. The scenarios' Cmd+L stands for the accel key: Ctrl+L off macOS.
const ACCEL_L = MAC ? "Cmd+L" : "Ctrl+L";
function press(presses, accel = false) {
  const tip = Cc["@mozilla.org/text-input-processor;1"].createInstance(Ci.nsITextInputProcessor);
  tip.beginInputTransactionForTests(mainWindow);
  const accelKey = new mainWindow.KeyboardEvent("", MAC
    ? { key: "Meta", code: "MetaLeft", keyCode: 224 }
    : { key: "Control", code: "ControlLeft", keyCode: 17 });
  if (accel) {
    tip.keydown(accelKey);
  }
  for (const [key, code, keyCode] of presses) {
    const event = new mainWindow.KeyboardEvent("", { key, code, keyCode });
    tip.keydown(event);
    tip.keyup(event);
  }
  if (accel) {
    tip.keyup(accelKey);
  }
}

const typed = text => [...text].map(c => [c, c === " " ? "Space" : `Key${c.toUpperCase()}`, c.toUpperCase().charCodeAt(0)]);
const ESCAPE = ["Escape", "Escape", 27];

// Puts text into the focused field as typing does (the field's input handler sets the tab's typed value), unsubmitted.
function typeIntoField(text) {
  const u = mainWindow.gURLBar;
  u.value = text;
  u.inputField.dispatchEvent(new mainWindow.InputEvent("input", { bubbles: true, inputType: "insertText", data: text.at(-1) }));
}

// An address entered on a blank tab with Cmd+L, whose page the server holds 3 s: returns once the palette has closed
// and the label shows the host it loads.
async function enterSlow() {
  const u = mainWindow.gURLBar;
  const url = hostPage("www.ztt.test", "/slow?c=3366cc&s=3");
  await open("about:blank");
  await parkMouse();
  mainWindow.focus();
  press([["l", "KeyL", 76]], true);
  await waitFor(readyToType, `the field ready after ${ACCEL_L}`);
  typeIntoField(url);
  press([["Enter", "Enter", 13]]);
  await waitFor(() => !u.view.isOpen && actions.host().text === "ztt.test", "the loading page's host");
  return url;
}

// The pointer over the page, away from the strip.
const parkMouse = () => nativeMouse("move", ...centreOf(gBrowser.selectedBrowser.getBoundingClientRect()));

async function selectEmptyTab() {
  mainWindow.gZenWorkspaces.selectEmptyTab();
  await waitFor(() => gBrowser.selectedBrowser.getAttribute("transparent") === "true", "Zen's empty tab");
  if (mainWindow.gURLBar.view.isOpen) {
    press([ESCAPE]);
  }
  await parkMouse();
}

// Escape on the open field. Zen records the field's state (had-proxystate) and marks it invalid a tick after the
// results open, and restores the state when they close; Escape before that tick, which no user can press, leaves it
// invalid.
async function escapeOpenField() {
  await waitFor(() => mainWindow.gURLBar.hasAttribute("had-proxystate"), "Zen's tick after the results opened");
  press([ESCAPE]);
}

async function focusField() {
  mainWindow.gURLBar.focus();
  await waitFor(() => mainWindow.gURLBar.focused, "the field focused");
}

async function leaveField() {
  const u = mainWindow.gURLBar;
  if (u.view.isOpen) {
    await escapeOpenField();
  }
  u.handleRevert();
  gBrowser.selectedBrowser.focus();
  await waitFor(() => !u.focused && !u.view.isOpen && !u.hasAttribute("usertyping"), "the field left");
}

// The shown items around the field's text box: the nav bar's items and buttons, the field's own items (the
// remote-control icon, the identity box with the permission anchors, the page actions) and the site-data button; left
// or right by where they are, not by their place in the tree (Zen orders the identity box last).
function sideItems() {
  const doc = mainWindow.document;
  const box = doc.querySelector("#urlbar .urlbar-input-box");
  const middle = centreOf(box.getBoundingClientRect())[0];
  const items = [
    ...doc.getElementById("nav-bar-customization-target").children,
    ...box.parentNode.children,
    ...doc.querySelectorAll("#nav-bar > :is(toolbarbutton, toolbaritem):not(#PanelUI-button), #PanelUI-menu-button, #zen-site-data-icon-button"),
  ].filter(el => el.id !== "urlbar-container" && el !== box && shownEl(el));
  const x = el => centreOf(el.getBoundingClientRect())[0];
  return { left: items.filter(el => x(el) < middle), right: items.filter(el => x(el) >= middle) };
}

function corners(browser) {
  const card = mainWindow.getComputedStyle(browser.closest(".browserSidebarContainer"));
  const strip = mainWindow.document.getElementById("nav-bar");
  return {
    strip: radii(mainWindow.getComputedStyle(strip)),
    card: radii(card),
    stripShadow: mainWindow.getComputedStyle(strip, "::before").boxShadow,
    cardShadow: card.boxShadow,
  };
}

// For a failing reading.
function sidesNow() {
  const doc = mainWindow.document;
  const strip = doc.getElementById("nav-bar").getBoundingClientRect();
  const item = el => `${el.id || el.className} ${round(el.getBoundingClientRect().left - strip.left)}+${round(el.getBoundingClientRect().width)}`;
  const { left, right } = sideItems();
  const hovered = [...doc.querySelectorAll(":hover")].pop();
  const u = doc.getElementById("urlbar");
  return {
    stripW: round(strip.width),
    left: left.map(item),
    right: right.map(item),
    hover: hovered ? hovered.id || hovered.className || hovered.localName : null,
    urlbar: ["breakout-extend", "focused", "open", "usertyping", "pageproxystate"].filter(a => u.hasAttribute(a)).join(" "),
    vars: doc.getElementById("ztt-host").getAttribute("style"),
  };
}

// Where a user clicks the field: on the host label's text when it shows (clicks go through it), else mid-field.
function fieldPoint() {
  const doc = mainWindow.document;
  const label = doc.querySelector("#ztt-host .ztt-text");
  return centreOf((shownEl(label) ? label : doc.getElementById("urlbar-input")).getBoundingClientRect());
}

async function fieldAfter(how) {
  if (how === "click") {
    await actions.clickAt(...fieldPoint());
  } else {
    await actions.cmdL("ztt");
  }
  try {
    const resultsVisible = await holds(resultRowShown, 5000);
    const field = await steady(actions.field, "the open field");
    return { ...field, resultsVisible: resultsVisible && resultRowShown() };
  } finally {
    await leaveField();
  }
}

// The field's background, with the pointer away from it and over it.
async function fieldTransparent() {
  await parkMouse();
  const away = (await steady(actions.field, "the field")).bgTransparent;
  await nativeMouse("move", ...fieldPoint());
  await waitFor(() => mainWindow.gURLBar.matches(":hover"), "the field hovered");
  const over = (await steady(actions.field, "the hovered field")).bgTransparent;
  await parkMouse();
  return (away && over) || { away, over };
}

function clipboard() {
  const transferable = Cc["@mozilla.org/widget/transferable;1"].createInstance(Ci.nsITransferable);
  transferable.init(null);
  transferable.addDataFlavor("text/plain");
  Services.clipboard.getData(transferable, Services.clipboard.kGlobalClipboard, mainWindow.browsingContext.currentWindowContext);
  const data = {};
  try {
    transferable.getTransferData("text/plain", data);
  } catch {
    return null;
  }
  return data.value.QueryInterface(Ci.nsISupportsString).data;
}

async function restoreWidth(width) {
  if (mainWindow.outerWidth !== width) {
    mainWindow.resizeTo(width, mainWindow.outerHeight);
    await waitFor(() => mainWindow.outerWidth === width, "the window width restored");
  }
}

// A card that gives the label the room of a px-wide card on macOS: where the strip holds the caption buttons, wider by
// their room, which the label's fixed slots would lose.
async function narrowCard(px) {
  const box = captionBox();
  const room = box ? box.getBoundingClientRect().width + parseFloat(mainWindow.getComputedStyle(box).marginInlineStart) : 0;
  // GTK's caption spacing can end in half a pixel. Account for the whole pixels actually added by resizeBy.
  await actions.setCardWidth(Math.round(px + room));
  return GTK ? Math.round(room) : room;
}

// From the full card width down: once where the label fits only off centre, then at px wide as narrowCard gives it,
// zoomed there when zoom is given; the card and the zoom are restored.
async function narrowHost(px, zoom) {
  const width = mainWindow.outerWidth;
  await parkMouse(); // copy_on_hover leaves the pointer over the field, and the window narrows under it
  await open(hostPage(LONG_HOST, "/path"));
  return withCleanup(
    async () => {
      const full = await settledHost();
      const fullSides = sidesNow();
      // Off centre but uncut: the label's own width plus both clearances (each 8px past the buttons), plus 2px.
      const left = full.rect.x - full.clearLeft + 8;
      const right = actions.measureGeometry().strip.w - (full.rect.x + full.rect.w) - full.clearRight + 8;
      await actions.setCardWidth(Math.ceil(full.rect.w + left + right + 2));
      const offCentre = await settledHost();
      const text = mainWindow.document.querySelector("#ztt-host .ztt-text");
      const uncut = text.scrollWidth <= text.clientWidth;
      const shiftedBeforeCut = (offCentre.centreOffset !== 0 && uncut && offCentre.clearLeft >= 8 && offCentre.clearRight >= 8) ||
        { full, fullSides, offCentre, offSides: sidesNow(), uncut };
      const room = await narrowCard(px);
      // Zoomed on the narrow card: Zen's zoom button appears right of the label, and the label makes room for it.
      if (zoom) {
        await actions.setZoom(zoom);
      }
      const { card } = actions.measureGeometry();
      const zoomVisible = shownEl(mainWindow.document.getElementById("urlbar-zoom-button"));
      return { ...(await settledHost()), cardW: round(card.right - card.left - room), shiftedBeforeCut, zoomVisible };
    },
    async () => zoom && actions.setZoom(1),
    () => restoreWidth(width)
  );
}

// As with a user's click, the element hit at el's centre gets the events.
function clickCentre(el) {
  const [clientX, clientY] = centreOf(el.getBoundingClientRect());
  const target = mainWindow.document.elementFromPoint(clientX, clientY);
  if (!el.contains(target)) {
    return false;
  }
  for (const type of ["mousedown", "mouseup", "click"]) {
    const init = { bubbles: true, cancelable: true, button: 0, detail: 1, clientX, clientY, view: mainWindow };
    target.dispatchEvent(new mainWindow.MouseEvent(type, init));
  }
  return true;
}

async function anchoredTo(id, panelId) {
  const doc = mainWindow.document;
  const button = doc.getElementById(id);
  const panel = doc.getElementById(panelId);
  const shown = new Promise(resolve => panel.addEventListener("popupshown", resolve, { once: true }));
  if (!clickCentre(button)) {
    return { hit: false };
  }
  await within(shown, `${panelId} shown`);
  // On GTK the popup's outer rectangle includes its shadow. panelContent draws the visible border.
  const surface = GTK ? panel.panelContent : panel;
  const [b, p] = [button.getBoundingClientRect(), surface.getBoundingClientRect()];
  const anchor = panel.anchorNode;
  const hidden = new Promise(resolve => panel.addEventListener("popuphidden", resolve, { once: true }));
  panel.hidePopup();
  await within(hidden, `${panelId} hidden`);
  const below = p.top - b.bottom >= -8 && p.top - b.bottom <= 16 && p.left < b.right && p.right > b.left;
  return (
    (button.contains(anchor) && below) || {
      anchor: anchor?.id || anchor?.localName || null,
      button: [b.left, b.top, b.right, b.bottom].map(round),
      panel: [p.left, p.top, p.right, p.bottom].map(round),
    }
  );
}

// Split view of a blue and a red tab: the panes side by side ("vertical") or stacked, with a gap between them; the strip
// spans them as a card of its own; Zen's panes are unchanged (compared with the add-on disabled); the strip follows the
// focused pane.
async function splitView(orientation) {
  const doc = mainWindow.document;
  const panels = doc.getElementById("tabbrowser-tabpanels");
  return withCleanup(
    async () => {
      await actions.split(orientation);
      const panes = panesOf(splitTabs);
      const colours = [];
      for (const [i, colour] of [[0, BLUE], [1, RED]]) {
        await actions.focusPane(i);
        colours.push((await stripWhen(coloured(colour))).bg);
      }
      await actions.focusPane(0);
      const panesStyle = () =>
        steady(
          () =>
            panes.map(p => {
              const style = mainWindow.getComputedStyle(p);
              const after = mainWindow.getComputedStyle(p, "::after");
              return {
                radius: radii(style),
                shadow: [style.boxShadow, style.clipPath],
                outline: [after.content, after.borderTopWidth, after.borderTopStyle, after.borderTopColor],
              };
            }),
          "panes"
        );
      const enabled = await panesStyle();
      const rects = await steady(() => panes.map(p => p.getBoundingClientRect().toJSON()), "pane rects");
      const navBar = doc.getElementById("nav-bar");
      const strip = navBar.getBoundingClientRect();
      const stripRadius = radii(mainWindow.getComputedStyle(navBar));
      const disabled = await whileDisabled(panesStyle);

      const edges = [Math.min(...rects.map(r => r.left)), Math.max(...rects.map(r => r.right))].map(round);
      const separation = parseFloat(mainWindow.getComputedStyle(root()).getPropertyValue("--zen-element-separation"));
      const gap = round(Math.min(...rects.map(r => r.top)) - strip.bottom);
      const paneRadius = enabled[0].radius[0];
      const same = key => {
        const [a, b] = [enabled, disabled].map(s => JSON.stringify(s.map(p => p[key])));
        return a === b || { enabled: enabled.map(p => p[key]), disabled: disabled.map(p => p[key]) };
      };
      const outline = same("outline");
      const [a, b] = rects;
      const sideBySide = b.left >= a.right && Math.abs(a.top - b.top) < 1;
      const stacked = b.top >= a.bottom && Math.abs(a.left - b.left) < 1;
      const paneGap = round(sideBySide ? b.left - a.right : b.top - a.bottom);
      return {
        arrangement: sideBySide ? "side by side" : stacked ? "stacked" : rects.map(r => [r.left, r.top, r.right, r.bottom].map(round)),
        paneGap: paneGap > 0 ? "> 0" : paneGap,
        stripSpansSplit: (round(strip.left) === edges[0] && round(strip.right) === edges[1]) || {
          strip: [strip.left, strip.right].map(round),
          panes: edges,
        },
        gapBelow: gap === separation ? "--zen-element-separation" : gap,
        stripRadiusAll: (paneRadius !== "0px" && stripRadius.every(r => r === paneRadius)) || { stripRadius, paneRadius },
        panesKeepRadius: same("radius"),
        panesKeepShadow: same("shadow"),
        focusOutline: outline === true && enabled[0].outline[0] !== "none" ? true : { outline, focused: enabled[0].outline },
        colourFollowsFocus: colours,
      };
    },
    () => {
      if (panels.getAttribute("zen-split-view") === "true") {
        gBrowser.selectedTab = splitTabs[0];
        mainWindow.gZenViewSplitter.unsplitCurrentView();
      }
    },
    () => {
      for (const tab of splitTabs.splice(0)) {
        gBrowser.removeTab(tab, { animate: false });
      }
    }
  );
}

// Browser windows, oldest first: a window's index here is how the actions below name it.
const windows = () => [...Services.wm.getEnumerator("navigator:browser")];

async function tabIn(win, url, colour) {
  const tab = (win.gBrowser.selectedTab = win.gBrowser.addTrustedTab(url));
  await loadedIn(tab.linkedBrowser, url);
  await expectStrip(coloured(colour), `${url} shown`, 5000, win);
  return tab;
}

// Each entry's strip is read in a microtask: once the swap's synchronous work (both events, and Zen's own code after
// them) is over, before any other task runs.
function swapLog() {
  const wins = windows();
  const events = [];
  const listener = e => {
    const win = e.target.ownerDocument.defaultView;
    const entry = {
      win: windows().indexOf(win),
      at: performance.now(),
      selected: e.target === win.gBrowser.selectedBrowser,
      uri: e.target.currentURI.spec,
      inner: e.target.innerWindowID,
      strip: null,
      label: null,
      stripAt: null,
    };
    events.push(entry);
    Promise.resolve().then(() => {
      entry.strip = stripOf(win);
      entry.label = win.document.querySelector("#ztt-host .ztt-text")?.textContent ?? null;
      entry.stripAt = performance.now();
    });
  };
  for (const w of wins) {
    w.addEventListener("EndSwapDocShells", listener, true);
  }
  return {
    events,
    into: (i, n) => events.slice(n).find(e => e.win === i && e.selected && e.strip),
    end: () => wins.forEach(w => w.removeEventListener("EndSwapDocShells", listener, true)),
  };
}

// Selecting the tab in the focused window makes Zen's window sync move the tab's document there.
async function swapTo(i, tab, log) {
  const n = log.events.length;
  await actions.focusWindow(i);
  windows()[i].gBrowser.selectedTab = tab;
  return waitFor(() => log.into(i, n), `the swap into window ${i}`);
}

// A synced window next to the main one: tab A, a blue page opened in the main window, and in the new window a red page
// of its own, so the windows show distinct colours. a1 is A's tab in the new window (Zen's lazy copy).
async function syncedPair() {
  const i = await actions.newSyncedWindow(); // windows() only after the await: the new window is in it then
  const w1 = windows()[i];
  await actions.focusWindow(0);
  const a = await tabIn(mainWindow, page("/solid?c=3366cc"), BLUE);
  await tabIn(w1, page("/solid?c=cc3333"), RED);
  const a1 = w1.gBrowser.tabs.find(t => t.id === a.id);
  if (!a1) {
    throw new Error("tab A has no copy in the synced window");
  }
  return { w1, a, a1 };
}

async function afterSwap(entry, done) {
  if (done(entry.strip)) {
    return Math.round(entry.stripAt - entry.at);
  }
  const seen = await pollStrip(done, 3000, windows()[entry.win]);
  return seen ? Math.round(seen.at - entry.at) : null;
}

async function keptUntilFallback(kept, end, first = null) {
  const seen = {};
  for (let read = first; ; await sleep(16), (read = null)) {
    read ??= { strip: stripOf(mainWindow), at: performance.now() };
    if (read.strip.fallback) {
      seen.fallbackAt = read.at;
      return seen;
    }
    if (JSON.stringify(read.strip) !== JSON.stringify(kept)) {
      seen.other = read;
      return seen;
    }
    seen.lastKept = read.at;
    if (read.at > end()) {
      return seen;
    }
  }
}

const keptSince = (seen, t0) =>
  seen.other ? { otherAfterMs: Math.round(seen.other.at - t0), strip: seen.other.strip } : msSince(seen.lastKept, t0);

const mainTabs = () => ({ tabs: new Set(gBrowser.tabs), selected: gBrowser.selectedTab });

// Zen copies a tab opened in a synced window into every synced window: those copies in the main window go too.
async function closeOthers(keep) {
  for (const w of windows().slice(1)) {
    w.close();
    await waitFor(() => w.closed, "a window closed");
  }
  await actions.focusWindow(0);
  gBrowser.selectedTab = keep.selected;
  for (const tab of gBrowser.tabs.filter(t => !keep.tabs.has(t))) {
    gBrowser.removeTab(tab, { animate: false });
  }
}

const PRIVATE = { permissions: ["internal:privateBrowsingAllowed"], origins: [] };
const setPrivateAllowed = allowed => {
  const { extension } = WebExtensionPolicy.getByID(ADDON_ID);
  return allowed ? ExtensionPermissions.add(ADDON_ID, PRIVATE, extension) : ExtensionPermissions.remove(ADDON_ID, PRIVATE, extension);
};

// change runs before the add-on attaches: an observer of the same notification that is added later runs first.
async function brokenWindow(change) {
  const mark = consoleMark();
  const observer = { observe: subject => change(subject) };
  Services.obs.addObserver(observer, "browser-delayed-startup-finished");
  let win;
  try {
    win = mainWindow.OpenBrowserWindow();
    await waitFor(() => win.gBrowserInit?.delayedStartupFinished, "the window");
    await sleep(500); // a second line would show by now
    const state = actions.cleanState(windows().indexOf(win));
    return { lines: consoleSince(mark), clean: clean(state) || state };
  } finally {
    Services.obs.removeObserver(observer, "browser-delayed-startup-finished");
    win?.close();
    await waitFor(() => !win || win.closed, "the window closed");
  }
}

const missingLine = (lines, name) =>
  lines.length === 1 && lines[0].startsWith(`${LOG_PREFIX} missing `) && lines[0].includes(name) ? 1 : lines;

// From the pref, which keeps the add-on's uuid while it is disabled and has no policy.
const addonBase = () => {
  const uuid = JSON.parse(Services.prefs.getStringPref("extensions.webextensions.uuids", "{}"))[ADDON_ID];
  return uuid && `moz-extension://${uuid}/`;
};

// The event listeners on target whose function comes from the add-on.
function addonListeners(target) {
  const base = addonBase();
  return Services.els.getListenerInfoFor(target).filter(info => {
    try {
      return Cu.getFunctionSourceLocation(info.listenerObject).filename.startsWith(base);
    } catch {
      return false; // an object with handleEvent, which the add-on does not use
    }
  }).length;
}

function consoleEntries() {
  const base = addonBase();
  const names = text => !!base && !!text?.includes(base);
  const frames = frame => {
    let text = "";
    for (; frame; frame = frame.parent || frame.asyncParent) {
      text += `${frame.source}\n`;
    }
    return text;
  };
  const notError = Ci.nsIScriptError.warningFlag | Ci.nsIScriptError.infoFlag;
  // Firefox's extension framework (ExtensionCommon wrapPromise) reports these itself when a page or the add-on goes
  // away, or the page into the back-forward cache, while a message from its content script is in flight, whatever
  // the script does with the promise. A rejection carries its reason: only the ones seen in runs are expected, a
  // message whose receiving end went away before it answered or was gone when it was sent.
  const framework = [
    /^Promise resolved (after context unloaded|while context is inactive)\s*$/,
    /^Promise rejected after context unloaded: Actor 'Conduits' destroyed before query 'RuntimeMessage' was resolved\s*$/,
    /^Promise rejected after context unloaded: Could not establish connection\. Receiving end does not exist\.\s*$/,
  ];
  const unloaded = e => framework.some(re => re.test(e.errorMessage));
  const addonError = e =>
    e instanceof Ci.nsIScriptError &&
    !(e.flags & notError) &&
    !unloaded(e) &&
    (names(e.message) || names(e.sourceName) || names(frames(e.stack)));
  const storage = Cc["@mozilla.org/consoleAPI-storage;1"].getService(Ci.nsIConsoleAPIStorage);
  const api = storage
    .getEvents()
    .filter(e => typeof e.arguments?.[0] == "string" && e.arguments[0].startsWith(LOG_PREFIX))
    .map(e => ({
      time: e.timeStamp,
      text: e.arguments
        .map(a => {
          if (typeof a == "string") {
            return a;
          }
          return a?.stack ? `${a}\n${a.stack}` : (JSON.stringify(a) ?? String(a));
        })
        .join(" "),
    }));
  const errors = Services.console
    .getMessageArray()
    .filter(e => e.message.includes(LOG_PREFIX) || addonError(e))
    .map(e => ({ time: e.timeStamp, text: e.message }));
  return [...api, ...errors].sort((a, b) => a.time - b.time);
}

// The console drops its oldest messages, so a count is no mark: a mark is the newest time and the lines logged at it.
const markOf = entries => {
  const time = entries.at(-1)?.time ?? 0;
  return { time, texts: entries.filter(e => e.time === time).map(e => e.text) };
};
function since(entries, mark) {
  const atMark = [...mark.texts];
  return entries
    .filter(e => {
      if (e.time !== mark.time) {
        return e.time > mark.time;
      }
      const i = atMark.indexOf(e.text);
      if (i < 0) {
        return true;
      }
      atMark.splice(i, 1);
      return false;
    })
    .map(e => e.text);
}
const consoleMark = () => markOf(consoleEntries());
const consoleSince = mark => since(consoleEntries(), mark);

const clean = s => !s.sheet && !s.attrs.length && !s.props.length && !s.label && !s.observers && !s.urlbarBehaviour;
const oneOrAll = list => (list.every(v => JSON.stringify(v) === JSON.stringify(list[0])) ? list[0] : list);

const actions = {
  async install(xpi) {
    const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
    file.initWithPath(xpi);
    const install = await within(AddonManager.getInstallForFile(file), "install of the file prepared");
    const addon = await within(install.install(), "add-on installed");
    await attachedTo(mainWindow); // so the first run's console holds what attaching logged
    return addon.id;
  },

  async setup({ port, headful }) {
    C = { port, headful };
    await waitFor(() => mainWindow.gBrowserInit?.delayedStartupFinished, "delayed startup of the main window");
    await within(mainWindow.gZenWorkspaces.promiseInitialized, "spaces of the main window");
    await attachedTo(mainWindow); // the stylesheet is preloaded asynchronously, independent of the spaces
    return C;
  },

  strip: () => stripOf(mainWindow),

  scrollTo: y =>
    inContent(`
      const scrolled = new Promise(resolve => content.addEventListener("scroll", resolve, { once: true }));
      content.scrollTo(0, ${y});
      await scrolled;`),

  scrollInner: y =>
    inContent(`
      const box = content.document.getElementById("inner");
      const scrolled = new Promise(resolve => box.addEventListener("scroll", resolve, { once: true }));
      box.scrollTop = ${y};
      await scrolled;
      return content.scrollY;`),

  // The page's own history.pushState, as its script would call it.
  pushState: path => inContent(`content.wrappedJSObject.history.pushState(null, "", ${JSON.stringify(path)});`),

  setHash: h => inContent(`content.location.hash = ${JSON.stringify(h)};`),

  async back() {
    const browser = gBrowser.selectedBrowser;
    const from = browser.currentURI.spec;
    gBrowser.goBack();
    await waitFor(() => browser.currentURI.spec !== from && !browser.webProgress.isLoadingDocument, "back");
  },

  // Selects tab i and reads the strip in the first frame that shows its page (Firefox shows it once it is ready, its
  // panel then deck-selected) and in the frame after.
  async selectTab(i) {
    gBrowser.selectedTab = gBrowser.visibleTabs[i];
    const panel = gBrowser.selectedBrowser.closest(".browserSidebarContainer");
    for (let n = 0; !panel.classList.contains("deck-selected"); n++) {
      if (n > 120) {
        throw new Error(`tab ${i}'s page not shown`);
      }
      await animationFrame();
    }
    const sync = actions.strip();
    await animationFrame();
    return { sync, nextFrame: actions.strip(), selected: gBrowser.visibleTabs.indexOf(gBrowser.selectedTab) };
  },

  async focusWindow(i) {
    const win = windows()[i];
    win.focus();
    await waitFor(() => Services.focus.activeWindow === win, `window ${i} active`);
  },

  // A tab as session restore leaves it: lazy and pending, its page loaded only when the tab is selected.
  restoreLazyTab(url) {
    const { SessionStore, E10SUtils } = mainWindow;
    const tab = gBrowser.addTrustedTab("about:blank", { createLazyBrowser: true, skipAnimation: true });
    SessionStore.setTabState(
      tab,
      JSON.stringify({ entries: [{ url, triggeringPrincipal_base64: E10SUtils.SERIALIZED_SYSTEMPRINCIPAL }] })
    );
    return tab;
  },

  // Layout of the strip (#nav-bar) and its buttons, relative to the strip; elementFromPoint at a button's centre
  // tells whether a click there reaches it. stripTop is from the top of Zen's layout: a normal window on Windows has a
  // 1px frame row above it.
  measureGeometry() {
    const doc = mainWindow.document;
    const strip = doc.getElementById("nav-bar").getBoundingClientRect();
    const box = captionBox();
    const caption = box?.getBoundingClientRect();
    const contentEnd = caption?.left ?? strip.right;
    const browser = gBrowser.selectedBrowser;
    const card = browser.closest(".browserSidebarContainer").getBoundingClientRect();
    const items = [...doc.querySelectorAll("#nav-bar-customization-target > *, #nav-bar > :is(toolbaritem, toolbarbutton):not(#PanelUI-button), #PanelUI-menu-button")]
      .map(el => el.getBoundingClientRect())
      .filter(r => r.width > 0);
    const buttons = {};
    const ids = ["back-button", "forward-button", "stop-reload-button", "unified-extensions-button", "PanelUI-menu-button",
      "zen-site-data-icon-button"];
    for (const id of ids) {
      const el = doc.getElementById(id);
      const r = el.getBoundingClientRect();
      const next = Math.min(...items.filter(o => o.left >= r.right - 0.5).map(o => o.left));
      buttons[id] = {
        x: round(r.left - strip.left),
        y: round(r.top - strip.top),
        w: round(r.width),
        h: round(r.height),
        rightInset: round(contentEnd - r.right),
        gapToNext: Number.isFinite(next) ? round(next - r.right) : null,
        hit: el.contains(doc.elementFromPoint(...centreOf(r))),
      };
    }
    const captionButtons = [...(box?.querySelectorAll(".titlebar-button") ?? [])].filter(shownEl);
    return {
      strip: { x: round(strip.left), y: round(strip.top), w: round(strip.width), h: round(strip.height) },
      stripTop: round(strip.top - doc.getElementById("zen-appcontent-navbar-wrapper").getBoundingClientRect().top),
      caption: caption && {
        rightInset: round(strip.right - caption.right),
        y: round(caption.top - strip.top),
        h: round(caption.height),
        hit: captionButtons.length > 0 && captionButtons.every(hitEl),
      },
      cardRightGap: round(mainWindow.innerWidth - card.right),
      card: { left: round(card.left), right: round(card.right) },
      pageTop: round(browser.getBoundingClientRect().top - strip.top),
      buttons,
      corners: corners(browser),
    };
  },

  pixels: points => Promise.all(points.map(([x, y]) => pixel(Math.floor(x), Math.floor(y)))),

  // What tells Zen's own look from the strip, in the main window or the window a mode opened.
  look() {
    const win = modeWindow ?? mainWindow;
    const doc = win.document;
    const navBar = doc.getElementById("nav-bar");
    const host = doc.getElementById("ztt-host");
    return {
      navH: round(navBar.getBoundingClientRect().height),
      navBg: win.getComputedStyle(navBar).backgroundColor,
      wrapperBg: win.getComputedStyle(doc.getElementById("zen-appcontent-navbar-wrapper")).backgroundColor,
      hostShown: !!host && host.getBoundingClientRect().width > 0 && win.getComputedStyle(host).visibility === "visible",
    };
  },

  async setMode({ name, on }) {
    const mode = MODES[name];
    if (mode.open && on) {
      modeWindow = await mode.open();
    } else if (mode.open) {
      const win = modeWindow;
      modeWindow = null;
      win?.close();
      await waitFor(() => !win || win.closed, `${name} window closed`);
      return false;
    } else {
      await mode.set(on);
    }
    const win = modeWindow ?? mainWindow;
    await waitFor(() => mode.holds(win) === on, `${name} ${on ? "on" : "off"}`, 5000);
    if (name === "customize" && !on) {
      // Leaving customize mode starts an asynchronous overflow check of the nav bar. Run into the next mode's
      // fullscreen, which collapses the nav bar, it moved the reload button into the overflow menu until a resize.
      const { overflowable } = mainWindow.document.getElementById("nav-bar");
      await waitFor(() => !overflowable.isHandlingOverflow(), "the nav bar's overflow check after customize mode");
    }
    return mode.holds(win);
  },

  // Zen's "vertical" split (vsep) is side by side, "horizontal" (hsep) stacked.
  async split(orientation) {
    splitTabs = [];
    for (const [hex, colour] of [["3366cc", BLUE], ["cc3333", RED]]) {
      const url = page(`/solid?c=${hex}`);
      gBrowser.selectedTab = gBrowser.addTrustedTab(url);
      splitTabs.push(gBrowser.selectedTab);
      await loadedIn(gBrowser.selectedBrowser, url);
      await expectStrip(coloured(colour), `#${hex} shown`);
    }
    mainWindow.gZenViewSplitter.splitTabs(splitTabs, orientation === "vertical" ? "vsep" : "hsep");
    const panels = mainWindow.document.getElementById("tabbrowser-tabpanels");
    await waitFor(() => panels.getAttribute("zen-split-view") === "true", "split view");
  },

  // Zen selects a pane's tab on mousedown.
  async focusPane(i) {
    const tab = splitTabs[i];
    panesOf([tab])[0].dispatchEvent(new mainWindow.MouseEvent("mousedown", { bubbles: true, button: 0 }));
    await waitFor(() => gBrowser.selectedTab === tab, `pane ${i} focused`);
  },

  // The host label, relative to the strip: the group runs from the identity slot to the copy slot; the clearances are
  // to the left buttons and to the right items (from the zoom button when it shows); endVisible: the host's last
  // character is inside the text's box.
  host() {
    const doc = mainWindow.document;
    const host = doc.getElementById("ztt-host");
    const text = host?.querySelector(".ztt-text");
    const shown = shownEl(host);
    if (!shown) {
      return { shown, text: text?.textContent ?? null, rect: null, textRect: null, centreOffset: null, clearLeft: null, clearRight: null, endVisible: null, zoomBesideCopy: null };
    }
    const strip = doc.getElementById("nav-bar").getBoundingClientRect();
    const [first, last, t] = [".ztt-identity", ".ztt-copy", ".ztt-text"].map(s => host.querySelector(s).getBoundingClientRect());
    const { left, right } = sideItems();
    const lefts = left.map(el => el.getBoundingClientRect().right);
    const rights = right.map(el => el.getBoundingClientRect().left);
    // Zen's zoom button, when it shows, ends the group: beside the copy slot, clear of the group.
    const zoom = doc.getElementById("urlbar-zoom-button");
    const z = shownEl(zoom) ? zoom.getBoundingClientRect() : null;
    const end = z ? z.right : last.right;
    const c = text.textContent ? hostChars().at(-1) : null;
    const endVisible = c && c.width > 0 && c.left >= t.left - 0.5 && c.right <= t.right + 0.5;
    return {
      shown,
      text: text.textContent,
      rect: { x: round(first.left - strip.left), y: round(first.top - strip.top), w: round(last.right - first.left), h: round(last.bottom - first.top) },
      textRect: { top: round(t.top - strip.top), h: round(t.height) },
      centreOffset: Math.round((first.left + last.right) / 2 - (strip.left + strip.right) / 2) || 0,
      clearLeft: round(first.left - Math.max(...lefts)),
      clearRight: round(Math.min(...rights) - end),
      endVisible,
      zoomBesideCopy: z && (z.left >= last.right - 0.5 && Math.abs(centreOf(z)[1] - centreOf(last)[1]) <= 1),
    };
  },

  // The address field: its background, its own text, its results' top (window coordinates), Zen's floating state and
  // the ids of the page actions (and Zen's copy button) it shows.
  field() {
    const doc = mainWindow.document;
    const urlbar = doc.getElementById("urlbar");
    const style = el => mainWindow.getComputedStyle(el);
    const bg = style(urlbar.querySelector(".urlbar-background"));
    const input = doc.getElementById("urlbar-input");
    let opacity = 1;
    for (let el = input; el !== urlbar.parentNode; el = el.parentNode) {
      opacity *= Number(style(el).opacity);
    }
    const [, , , alpha = 1] = parseCss(style(input).color);
    return {
      bgTransparent: bg.display === "none" || (parseCss(bg.backgroundColor)[3] === 0 && bg.boxShadow === "none"),
      valueVisible: opacity > 0 && alpha > 0 && style(input).visibility === "visible" && input.getBoundingClientRect().width > 0,
      value: mainWindow.gURLBar.value,
      resultsTop: mainWindow.gURLBar.view.isOpen ? round(urlbar.querySelector(".urlbarView").getBoundingClientRect().top) : null,
      floating: urlbar.getAttribute("zen-floating-urlbar") === "true",
      pageActionsVisible: [...doc.querySelectorAll("#page-action-buttons > *, #zen-copy-url-button")].filter(shownEl).map(el => el.id),
    };
  },

  // A click on the field (it selects the address), text typed, the focus moved to the page; Zen keeps the typed text
  // in the field, and puts pageproxystate back to valid. (Headful, a native click over the page never reaches chrome.)
  async typeAndBlur(text) {
    const u = mainWindow.gURLBar;
    await actions.clickAt(...fieldPoint());
    await waitFor(() => readyToType() && u.selectionStart === 0 && u.selectionEnd === u.value.length, "the address selected");
    press(typed(text));
    await waitFor(() => u.value === text, `${text} typed`);
    gBrowser.selectedBrowser.focus();
    await waitFor(() => !u.focused && !u.view.isOpen, "the field blurred");
  },

  async clickAt(x, y) {
    await nativeMouse("move", x, y);
    await nativeMouse("down", x, y);
    await nativeMouse("up", x, y);
  },

  async cmdL(text) {
    mainWindow.focus();
    press([["l", "KeyL", 76]], true);
    await waitFor(() => mainWindow.gURLBar.focused, `the field focused by ${ACCEL_L}`);
    press(typed(text));
  },

  async hoverMove(from, to) {
    await nativeMouse("move", ...centreOf(from));
    await nativeMouse("move", ...centreOf(to));
  },

  // Page zoom of the selected tab (Zen's zoom button shows while it is not 1); 1 resets the site's zoom.
  async setZoom(z) {
    const { FullZoom, ZoomManager } = mainWindow;
    if (z === 1) {
      FullZoom.reset();
    } else {
      FullZoom.setZoom(z);
    }
    await waitFor(() => Math.abs(ZoomManager.zoom - z) < 0.01, `zoom ${z}`);
    const zoom = mainWindow.document.getElementById("urlbar-zoom-button");
    await steady(() => zoom.getBoundingClientRect().toJSON(), "the zoom button");
  },

  async setCardWidth(px) {
    const card = () => gBrowser.selectedBrowser.closest(".browserSidebarContainer").getBoundingClientRect().width;
    mainWindow.resizeBy(px - card(), 0);
    await waitFor(() => Math.round(card()) === px, `card ${px}px wide`);
  },

  // Zen's window sync (zen.window-sync.enabled) keeps the new window in step with the others.
  async newSyncedWindow() {
    const win = mainWindow.OpenBrowserWindow();
    await waitFor(() => win.gBrowserInit?.delayedStartupFinished && win.gZenWindowSync, "the synced window");
    await within(win.gZenWorkspaces.promiseInitialized, "spaces of the synced window");
    // On Wayland, a maximized window can cover the others completely and freeze their strip transitions.
    if (gtkGui()) {
      win.restore();
      await waitFor(() => win.document.documentElement.getAttribute("sizemode") === "normal", "the synced window restored");
    }
    return windows().indexOf(win);
  },

  // The private browsing permission is set as about:addons sets it.
  async privateWindow(allowed) {
    await setPrivateAllowed(allowed);
    const win = mainWindow.OpenBrowserWindow({ private: true });
    await waitFor(() => win.gBrowserInit?.delayedStartupFinished, "the private window");
    return windows().indexOf(win);
  },

  disable: () => setAddon(false, windows()),
  enable: () => setAddon(true, windows()),

  // What the add-on leaves in window i: whether its stylesheet applies (its rule hiding #ztt-host, tried on a probe
  // element), the root's ztt attributes and --ztt properties, the host label, and the add-on's event listeners on the
  // window, its document and root, and Zen's field.
  cleanState(i) {
    const win = windows()[i];
    const doc = win.document;
    const r = doc.documentElement;
    const label = !!doc.getElementById("ztt-host");
    const probe = doc.createElementNS("http://www.w3.org/1999/xhtml", "div");
    probe.id = "ztt-host";
    r.append(probe);
    const sheet = win.getComputedStyle(probe).display === "none";
    probe.remove();
    return {
      sheet,
      attrs: zttAttrs(win),
      props: [...r.style].filter(p => p.startsWith("--ztt")),
      label,
      observers: [win, doc, r, win.gURLBar.inputField].map(addonListeners).reduce((a, b) => a + b),
      urlbarBehaviour: Object.hasOwn(win.gURLBar, "zenUrlbarBehavior"),
    };
  },

  // A window whose node with this id lost the id before the add-on attached, as after a Zen update that renamed it.
  breakNode: id =>
    brokenWindow(win => {
      win.document.getElementById(id).id = `ztt-broken-${id}`;
    }),

  emptySpaceVar: () =>
    brokenWindow(win => {
      win.document.getElementById("zen-browser-background").style.setProperty("--zen-main-browser-background", "initial");
    }),

  async apiState() {
    return {
      active: (await getAddon()).isActive,
      attached: has(mainWindow, "ztt"),
    };
  },

  consoleLog(mark) {
    const entries = consoleEntries();
    return { lines: mark ? since(entries, mark) : entries.map(e => e.text), mark: markOf(entries) };
  },
};

const scenarios = {
  solid_blue: () => tint("/solid?c=3366cc"),
  solid_light: () => tint("/solid?c=f6f8fa"),
  translucent_header: () => tint("/translucent"),
  async oklch_top() {
    const { bg, fallback } = await tint("/oklch");
    return { bg, fallback };
  },
  async gradient_on_color() {
    const { bg, fallback } = await tint("/gradient");
    return { bg, fallback };
  },
  // From a coloured page: the fallback shows within 800 ms of the STOP, so the report, not the 1 s timer, gave it.
  async image_no_color() {
    await blueFirst();
    const load = watchLoad();
    let seen;
    try {
      await open(page("/image"));
      if (load.marks.stop === undefined) {
        throw new Error("no top-level STOP recorded for /image");
      }
      seen = await pollStrip(s => s.fallback);
    } finally {
      load.end();
    }
    const ms = seen && Math.round(seen.at - load.marks.stop);
    return { fallback: (seen && ms <= 800) || { fallbackAfterStopMs: ms, strip: actions.strip() } };
  },
  no_root_bg: () => tint("/noroot"),

  async restricted_now() {
    await blueFirst();
    const load = watchLoad();
    let seen;
    try {
      mainWindow.openTrustedLinkIn("about:preferences", "current");
      seen = await pollStrip(s => s.fallback);
    } finally {
      load.end();
    }
    if (!seen || load.marks.location === undefined) {
      return { fallbackAfterLocationMs: { location: load.marks.location ?? null, strip: actions.strip() } };
    }
    return { fallbackAfterLocationMs: Math.round(seen.at - load.marks.location) };
  },

  async attach_restricted() {
    await whileDisabled(() => open("about:preferences"));
    return { fallback: actions.strip().fallback };
  },

  // No report from the PDF viewer: the colour stays, at every read from the navigation on, until the timer, 1 s after
  // the STOP, gives the fallback.
  async pdf_timer() {
    await blueFirst();
    const kept = actions.strip();
    const load = watchLoad();
    const start = performance.now();
    let seen;
    try {
      mainWindow.openTrustedLinkIn(page("/doc.pdf"), "current");
      seen = await keptUntilFallback(kept, () => (load.marks.stop ?? start + 7000) + 3000);
    } finally {
      load.end();
    }
    if (load.marks.stop === undefined && !seen.other) {
      throw new Error(`no top-level STOP recorded for /doc.pdf; strip ${JSON.stringify(actions.strip())}`);
    }
    const stop = load.marks.stop ?? start; // another strip before the STOP: its time from the navigation
    return { keptMs: keptSince(seen, stop), fallbackMs: msSince(seen.fallbackAt, stop) };
  },

  async reload_new_colour() {
    const first = await tint(`/seq?k=${Date.now()}`);
    if (!near(first.bg, BLUE)) {
      throw new Error(`first load of /seq: ${JSON.stringify(first)}`);
    }
    gBrowser.reload();
    return { bg: (await stripWhen(s => !near(s.bg, BLUE))).bg };
  },

  async fallback_light_dark() {
    await open("about:preferences");
    try {
      setPref(SCHEME_PREF, 1);
      const light = await stripWhen(s => s.fallback && s.tone === "light");
      setPref(SCHEME_PREF, 0);
      const dark = await stripWhen(s => s.fallback && s.tone === "dark");
      return { light: light.bg, dark: dark.bg, toneLight: light.tone, toneDark: dark.tone };
    } finally {
      setPref(SCHEME_PREF, 1);
    }
  },

  // In two spaces of distinct colours, a strip pixel in the fallback is 2/3 white over the backdrop pixel under it.
  async fallback_follows_space() {
    setPref(SCHEME_PREF, 1);
    const { gZenWorkspaces } = mainWindow;
    const space = async (name, c) => {
      const created = await within(gZenWorkspaces.createAndSaveWorkspace(name, undefined, true), `space ${name}`);
      created.theme = {
        type: "gradient",
        gradientColors: [{ c, isCustom: true, isPrimary: true, algorithm: "", lightness: 50 }],
        opacity: 1,
        texture: 0,
        textureType: "grain",
      };
      gZenWorkspaces.saveWorkspace(created);
      return created.uuid;
    };
    const spaces = { S1: await space("S1", "rgb(65, 99, 156)"), S2: await space("S2", "rgb(156, 65, 99)") };
    const navBar = mainWindow.document.getElementById("nav-bar");
    const seen = {};
    for (const [name, uuid] of Object.entries(spaces)) {
      await within(gZenWorkspaces.changeWorkspaceWithID(uuid), `space ${name} shown`);
      gBrowser.selectedTab = gBrowser.addTrustedTab("about:preferences");
      await waitFor(() => isLoaded(gBrowser.selectedBrowser, "about:preferences"), `about:preferences in ${name}`);
      const fallback = !!(await pollStrip(s => s.fallback, 1000));
      const rect = navBar.getBoundingClientRect();
      const [x, y] = [rect.x + rect.width / 2, rect.y + 2];
      const strip = await steadyPixel(x, y);
      navBar.style.backgroundColor = "transparent";
      let backdrop;
      try {
        backdrop = await steadyPixel(x, y);
      } finally {
        navBar.style.removeProperty("background-color");
      }
      const mixed = backdrop.map(v => Math.round(255 * (2 / 3) + v / 3));
      seen[name] = { fallback, strip, backdrop, mixed, holds: fallback && near(strip, mixed) };
    }
    const differ = !near(seen.S1.strip, seen.S2.strip);
    const all = seen.S1.holds && seen.S2.holds && differ;
    return {
      before: seen.S1.holds ? "fallback in space S1" : seen.S1,
      after: seen.S2.holds && differ ? "fallback in space S2" : { ...seen.S2, differ },
      pixelMix: all ? 0.667 : null,
    };
  },

  // A burst of small scrolls above the red block, then one into it: the time from that last scroll to the red strip.
  async scroll_settles() {
    await shows("/scroll");
    for (let y = 20; y < 200; y += 20) {
      await actions.scrollTo(y);
    }
    await actions.scrollTo(400);
    const last = performance.now();
    const seen = await pollStrip(s => near(s.bg, RED));
    return {
      bg: (seen?.value ?? actions.strip()).bg,
      afterLastScrollMs: seen ? Math.round(seen.at - last) : null,
    };
  },

  async inner_scroll() {
    await shows("/inner");
    const windowScrollY = await actions.scrollInner(400);
    return { bg: (await stripWhen(s => near(s.bg, RED))).bg, windowScrollY };
  },

  async push_state() {
    await shows("/spa");
    await actions.pushState("/spa/red");
    return { bg: (await stripWhen(s => near(s.bg, RED))).bg };
  },

  async fragment() {
    await shows("/frag");
    await actions.setHash("red");
    return { bg: (await stripWhen(s => near(s.bg, RED))).bg };
  },

  // Back to a cached page that changes its colour by 1, below the report filter: only an unfiltered report shows it.
  async bfcache_forced() {
    await shows("/solid?c=3366cc&bump=1");
    await open(page("/solid?c=f6f8fa"));
    await expectStrip(s => near(s.bg, LIGHT), "the light page");
    await actions.back();
    const { bg } = await stripWhen(s => JSON.stringify(s.bg) === "[52,102,204]");
    return { bg, persisted: await inContent("return content.wrappedJSObject.persisted;") };
  },

  // Each of two visible tabs shows its colour while selected; then the switch to the light one.
  async switch_first_frame() {
    gBrowser.selectedTab = gBrowser.addTrustedTab("about:blank"); // a visible tab, also when Zen's empty tab was selected
    closeOtherTabs();
    gBrowser.addTrustedTab("about:blank");
    const tabs = gBrowser.visibleTabs;
    for (const [i, hex, colour] of [[1, "f6f8fa", LIGHT], [0, "3366cc", BLUE]]) {
      gBrowser.selectedTab = tabs[i];
      await open(page(`/solid?c=${hex}`));
      await expectStrip(coloured(colour), `tab ${i} shows #${hex}`);
    }
    const { sync, nextFrame, selected } = await actions.selectTab(1);
    return { selected, sync: sync.bg, nextFrame: nextFrame.bg, fallback: sync.fallback || nextFrame.fallback };
  },

  async scheme_change() {
    try {
      setPref(CONTENT_SCHEME_PREF, 1);
      const before = await shows("/scheme", WHITE);
      setPref(CONTENT_SCHEME_PREF, 0);
      return { before: before.bg, after: (await stripWhen(s => near(s.bg, DARK_CANVAS))).bg };
    } finally {
      Services.prefs.clearUserPref(CONTENT_SCHEME_PREF);
    }
  },

  // From a blue tab to a lazy restored one whose page arrives after 1.5 s: no fallback at any 16 ms read meanwhile.
  async lazy_tab() {
    await shows("/solid?c=3366cc");
    gBrowser.selectedTab = actions.restoreLazyTab(page("/slow?c=cc3333"));
    const before = actions.strip();
    let fallbackSeen = before.fallback;
    const after = await stripWhen(s => {
      fallbackSeen ||= s.fallback;
      return near(s.bg, RED);
    }, 5000);
    return { fallbackSeen, before: before.bg, after: after.bg };
  },

  // A new tab whose page never comes: a URL typed into its field and not submitted (the add-on enabled meanwhile, so it
  // paints the tab from scratch), and a load stopped before it commits.
  async no_page_falls_back() {
    await shows("/solid?c=3366cc");
    const keep = gBrowser.selectedTab;
    const added = [];
    return withCleanup(
      async () => {
        await setAddon(false);
        const typedTab = gBrowser.addTrustedTab("about:blank");
        added.push(typedTab);
        gBrowser.selectedTab = typedTab;
        await focusField();
        typeIntoField(hostPage());
        await waitFor(() => typedTab.linkedBrowser.userTypedValue === hostPage(), "the typed value");
        typedTab.linkedBrowser.focus(); // Zen keeps the typed text in the field
        await setAddon(true);
        const typed = { fallback: (await stripWhen(s => s.fallback, 1500)).fallback };
        await leaveField();

        gBrowser.selectedTab = keep;
        await expectStrip(coloured(BLUE), "blue again");
        const tab = gBrowser.addTrustedTab(page("/slow?c=3366cc&stopped"));
        added.push(tab);
        gBrowser.selectedTab = tab;
        const browser = tab.linkedBrowser;
        await waitFor(() => browser.webProgress.isLoadingDocument, "the load started");
        const load = watchLoad();
        let seen;
        try {
          browser.stop();
          await waitFor(() => load.marks.stop !== undefined, "the stopped load's STOP");
          seen = await pollStrip(s => s.fallback, 1500);
        } finally {
          load.end();
        }
        return { typed, stoppedFallbackAfterStopMs: seen ? Math.round(seen.at - load.marks.stop) : null };
      },
      () => leaveField(),
      () => setAddon(true),
      () => {
        gBrowser.selectedTab = keep;
        added.forEach(t => gBrowser.removeTab(t, { animate: false }));
      }
    );
  },

  // A PDF loaded in a background tab while the add-on was disabled, so its STOP passed unseen, then selected: the strip
  // keeps the colour at every read until 1 s from the selection, then falls back.
  async select_loaded_unreported() {
    await shows("/solid?c=3366cc");
    const keep = gBrowser.selectedTab;
    const url = page("/doc.pdf");
    let tab;
    return withCleanup(
      async () => {
        await setAddon(false);
        tab = gBrowser.addTrustedTab(url);
        await loadedIn(tab.linkedBrowser, url);
        await setAddon(true);
        await expectStrip(coloured(BLUE), "blue after enabling");
        const kept = actions.strip();
        gBrowser.selectedTab = tab;
        const at = performance.now();
        const seen = await keptUntilFallback(kept, () => at + 3000);
        return { keptMs: keptSince(seen, at), fallbackMs: msSince(seen.fallbackAt, at) };
      },
      () => setAddon(true),
      () => {
        gBrowser.selectedTab = keep;
        if (tab) {
          gBrowser.removeTab(tab, { animate: false });
        }
      }
    );
  },

  canvas_alpha: () => tint("/canvas"),

  // From a blue tab to a new foreground tab, as a target=_blank link opens, whose same-colour page arrives after 1.5 s:
  // no fallback at any 16 ms read until 1.2 s after its load, past the 1 s timer, so its report has arrived too.
  async foreground_tab() {
    await shows("/solid?c=3366cc");
    const url = page("/slow?c=3366cc");
    gBrowser.selectedTab = gBrowser.addTrustedTab(url);
    const browser = gBrowser.selectedBrowser;
    const before = actions.strip();
    let fallbackSeen = before.fallback;
    let loadedAt;
    const seen = await pollStrip(s => {
      fallbackSeen ||= s.fallback;
      if (loadedAt === undefined && isLoaded(browser, url)) {
        loadedAt = performance.now();
      }
      return loadedAt !== undefined && performance.now() - loadedAt > 1200;
    }, 6000);
    if (!seen) {
      throw new Error(`timeout: ${url} loaded; strip ${JSON.stringify(actions.strip())}`);
    }
    return { fallbackSeen, before: before.bg, after: seen.value.bg };
  },

  // The page turns red on a focus after a blur; focus goes to a private window (not synced, so no swap) and back.
  async focus_resample() {
    await shows("/focus");
    gBrowser.selectedBrowser.focus();
    const other = mainWindow.OpenBrowserWindow({ private: true });
    try {
      await waitFor(() => other.gBrowserInit?.delayedStartupFinished, "the private window");
      await actions.focusWindow(1);
      await actions.focusWindow(0);
      return { bg: (await stripWhen(s => near(s.bg, RED))).bg };
    } finally {
      other.close();
      await waitFor(() => other.closed, "the private window closed");
    }
  },

  async unknown_then_back() {
    const width = mainWindow.outerWidth;
    return withCleanup(
      async () => {
        const first = await shows("/header");
        const header = background =>
          inContent(`content.document.querySelector("header").style.background = ${JSON.stringify(background)};`);
        await header("linear-gradient(90deg, #f00, #0f0)");
        mainWindow.resizeBy(-40, 0);
        const unknown = await stripWhen(s => s.fallback);
        await header("#3366cc");
        mainWindow.resizeBy(40, 0);
        const again = await stripWhen(coloured(BLUE));
        return { first: first.bg, unknown: { fallback: unknown.fallback }, again: again.bg };
      },
      () => restoreWidth(width)
    );
  },

  async geometry() {
    await shows("/solid?c=3366cc");
    const g = actions.measureGeometry();
    const pick = (id, ...keys) => Object.fromEntries(keys.map(k => [k, g.buttons[id][k]]));
    const edges = g.card.left === g.strip.x && g.card.right === round(g.strip.x + g.strip.w);
    const c = g.corners;
    // The strip takes the card's top corners and the top of its shadow: its top radii are the card's own (the bottom
    // ones, which the stylesheet leaves), the card's top radii are 0, and the shadow is Zen's card shadow.
    const cardRadius = c.card[2];
    return {
      stripTopRadius: (cardRadius !== "0px" && c.strip[0] === cardRadius && c.strip[1] === cardRadius) || c,
      cardTopRadius: (c.card[0] === "0px" && c.card[1] === "0px") || c,
      stripShadow: (c.stripShadow !== "none" && c.stripShadow === c.cardShadow) || c,
      strip: { h: g.strip.h },
      topGapEqualsRightGap: g.stripTop === g.cardRightGap || { stripTop: g.stripTop, cardRightGap: g.cardRightGap },
      // 5: the nav bar's end padding, after the caption buttons.
      captionButtons: g.caption
        ? (g.caption.rightInset === 5 && g.caption.y === 0 && g.caption.h === g.strip.h && g.caption.hit) || g.caption
        : !captionInStrip() || "not shown",
      edgesAligned: edges || { card: g.card, strip: g.strip },
      pageTop: g.pageTop,
      buttons: {
        "back-button": pick("back-button", "x", "y", "w", "h", "hit"),
        "forward-button": pick("forward-button", "x", "y", "w", "h", "hit"),
        "stop-reload-button": pick("stop-reload-button", "x", "y", "w", "h", "hit"),
        "PanelUI-menu-button": pick("PanelUI-menu-button", "rightInset", "y", "w", "h", "hit"),
        "zen-site-data-icon-button": pick("zen-site-data-icon-button", "gapToNext", "y", "w", "h", "hit"),
      },
    };
  },

  // On a white page, 2 px above and below the separator: no shadow of the strip on the page or of the card on the strip.
  async joint_no_shadow() {
    await shows("/solid?c=ffffff", WHITE);
    const { strip } = actions.measureGeometry();
    const [x, separator] = [strip.x + strip.w / 2, strip.y + strip.h];
    const [above, below] = await actions.pixels([[x, separator - 2], [x, separator + 2]]);
    const stripColour = actions.strip().bg;
    return {
      belowSeparator: near(below, WHITE) ? "page colour" : below,
      aboveSeparator: near(above, stripColour) ? "strip colour" : above,
    };
  },

  async separator_light() {
    await shows("/solid?c=f6f8fa", LIGHT);
    return { sep: await separatorPixel() };
  },

  async separator_dark() {
    await shows("/solid?c=3366cc");
    return { sep: await separatorPixel() };
  },

  // Enabled icons (reload, app menu, site data) and a disabled one (forward, no forward history) on a light and a dark
  // strip; then the reload icon's alpha while another window is active.
  async icon_tone() {
    const doc = mainWindow.document;
    const tone = () => {
      const icons = ["#reload-button > .toolbarbutton-icon", "#PanelUI-menu-button .toolbarbutton-icon", "#zen-site-data-icon-button > image"]
        .map(selector => [selector, iconColour(doc.querySelector(selector))]);
      const same = icons.every(([, c]) => JSON.stringify(c) === JSON.stringify(icons[0][1]));
      const forward = doc.getElementById("forward-button");
      return {
        icon: same ? icons[0][1] : Object.fromEntries(icons),
        disabled: forward.hasAttribute("disabled") ? iconColour(forward.querySelector(".toolbarbutton-icon")) : "forward-button enabled",
      };
    };
    await shows("/solid?c=f6f8fa", LIGHT);
    const light = tone();
    await shows("/solid?c=3366cc");
    const dark = tone();
    await shows("/solid?c=f6f8fa", LIGHT);
    const other = mainWindow.OpenBrowserWindow({ private: true });
    try {
      await waitFor(() => other.gBrowserInit?.delayedStartupFinished, "the private window");
      await actions.focusWindow(1);
      return { light, dark, inactiveIconAlpha: iconColour(doc.querySelector("#reload-button > .toolbarbutton-icon"))[3] };
    } finally {
      other.close();
      await waitFor(() => other.closed, "the private window closed");
      await actions.focusWindow(0);
    }
  },

  // In each mode, look() with the add-on enabled equals look() in the same mode with the add-on disabled.
  async modes_keep_zen() {
    await shows("/solid?c=3366cc");
    const seen = {};
    // The window fullscreen keeps the strip (window_fullscreen); only DOM fullscreen hands the screen to the page.
    // Compact Mode keeps it too while the toolbar stays shown (compact_mode).
    for (const name of Object.keys(MODES).filter(n => !["window-fullscreen", "compact"].includes(n))) {
      let modeActive, enabled, disabled;
      await withCleanup(
        async () => {
          modeActive = await actions.setMode({ name, on: true });
          enabled = await steady(actions.look, `look in ${name}`);
          await setAddon(false);
          disabled = await steady(actions.look, `look in ${name}, add-on disabled`);
        },
        () => setAddon(true),
        () => actions.setMode({ name, on: false })
      );
      seen[name] = { modeActive, sameAsDisabled: JSON.stringify(enabled) === JSON.stringify(disabled) || { enabled, disabled } };
    }
    return seen;
  },

  window_fullscreen: () =>
    withCleanup(
      async () => ({
        modeActive: await actions.setMode({ name: "window-fullscreen", on: true }),
        geometry: await scenarios.geometry(),
        strip: actions.strip(),
      }),
      () => actions.setMode({ name: "window-fullscreen", on: false })
    ),

  // Compact Mode hiding only the sidebar, Zen's default, in a window and in the window fullscreen: the strip spans the
  // card, in fullscreen square and without a shadow, as Zen's card there. Zen puts the sidebar's top buttons (on macOS
  // the window buttons too) in front of back, so no x is checked.
  async compact_mode() {
    const navBar = mainWindow.document.getElementById("nav-bar");
    const seen = async () => {
      const { stripTopRadius, stripShadow, cardTopRadius, strip, topGapEqualsRightGap, edgesAligned, pageTop, buttons } =
        await scenarios.geometry();
      const topRadii = radii(mainWindow.getComputedStyle(navBar)).slice(0, 2);
      const shadowShown = mainWindow.getComputedStyle(navBar, "::before").display !== "none";
      const { x: back, ...backButton } = buttons["back-button"];
      return {
        cardTopRadius, strip, topGapEqualsRightGap, edgesAligned, pageTop, backButton,
        forwardAfterBack: buttons["forward-button"].x - back,
        corners: stripTopRadius === true ? "the card's" : topRadii.every(r => r === "0px") ? "square" : topRadii,
        shadow: shadowShown ? stripShadow === true && "the card's" : "none",
        colour: actions.strip(),
      };
    };
    // Right to left: the site-data button 4px right of the app menu, Zen's zoom button at the copy slot's left. On a
    // narrow card a long host is cut, and the whole group keeps 8px to the buttons on both sides.
    const rtlButtons = async () => {
      const width = mainWindow.outerWidth;
      const rect = selector => mainWindow.document.querySelector(selector).getBoundingClientRect();
      await open(hostPage(LONG_HOST, "/path"));
      return withCleanup(
        async () => {
          await settledHost();
          await narrowCard(540); // Firefox hides the zoom button in a window up to 550px wide
          await actions.setZoom(1.5);
          const gaps = await steady(() => {
            const { left, right } = sideItems();
            return {
              siteData: round(rect("#zen-site-data-icon-button").left - rect("#PanelUI-menu-button").right),
              zoom: round(rect("#ztt-host .ztt-copy").left - rect("#urlbar-zoom-button").right),
              clearLeft: round(rect("#urlbar-zoom-button").left - Math.max(...left.map(el => el.getBoundingClientRect().right))),
              clearRight: round(Math.min(...right.map(el => el.getBoundingClientRect().left)) - rect("#ztt-host .ztt-identity").right),
            };
          }, "the right-to-left buttons");
          return (gaps.siteData === 4 && gaps.zoom === 0 && gaps.clearLeft >= 8 && gaps.clearRight >= 8) || gaps;
        },
        () => actions.setZoom(1),
        () => restoreWidth(width)
      );
    };
    return withCleanup(
      async () => {
        const modeActive = await actions.setMode({ name: "compact", on: true });
        const inWindow = await seen();
        // macOS: until hovered, Zen draws the window buttons as three dots, here in the strip's ink.
        const box = navBar.querySelector(".titlebar-buttonbox-container");
        const dots = box && mainWindow.getComputedStyle(box).backgroundImage;
        const dotsInInk = !MAC || !!dots?.includes("rgba(255, 255, 255, 0.15)") || { dots };
        const { stripSpansSplit } = await splitView("vertical");
        root().setAttribute("dir", "rtl");
        const { edgesAligned: rtlEdgesAligned } = await scenarios.geometry();
        const { stripSpansSplit: rtlStripSpansSplit } = await splitView("vertical");
        const rtlButtonsApart = await rtlButtons();
        root().removeAttribute("dir");
        // With the window buttons on the left, Close has a neighbour at its right: no hit area past its box.
        // Only the attribute the stylesheet reads changes, not the window.
        const sizemode = root().getAttribute("sizemode");
        root().setAttribute("sizemode", "maximized");
        const close = mainWindow.document.querySelector("#nav-bar .titlebar-close");
        const closeKeepsToBox = !is(mainWindow, "zen-window-buttons-reversed") ||
          (!!close && mainWindow.getComputedStyle(close, "::after").content === "none");
        root().setAttribute("sizemode", sizemode);
        await actions.setMode({ name: "window-fullscreen", on: true });
        return { modeActive, window: inWindow, dotsInInk, stripSpansSplit, rtlEdgesAligned, rtlStripSpansSplit, rtlButtonsApart, closeKeepsToBox, fullscreen: await seen() };
      },
      () => root().removeAttribute("dir"),
      () => actions.setMode({ name: "window-fullscreen", on: false }),
      () => actions.setMode({ name: "compact", on: false })
    );
  },

  // A click opens Zen's palette over a loaded page; Zen marks its field invalid while it is open. The strip keeps the
  // label of the page with its identity icon, as it was before the click.
  async palette_identity() {
    await open(hostPage());
    await parkMouse();
    await settledHost();
    const doc = mainWindow.document;
    const identity = () => shownEl(doc.querySelector("#ztt-host .ztt-identity"));
    const before = identity();
    await actions.clickAt(...fieldPoint());
    try {
      await waitFor(() => mainWindow.gURLBar.hasAttribute("had-proxystate"), "Zen's tick after the palette opened");
      await settledHost();
      return { before, during: identity(), pending: doc.getElementById("ztt-host").hasAttribute("data-pending") };
    } finally {
      await leaveField();
    }
  },

  // While the field floats as a palette (Cmd+L), Zen keeps a placeholder where the field was; the strip shows none, and
  // the label stays in its place.
  async floating_placeholder() {
    await open(hostPage());
    await parkMouse();
    const before = await settledHost();
    const doc = mainWindow.document;
    const container = doc.getElementById("urlbar-container");
    const rect = () => JSON.stringify(doc.querySelector("#ztt-host .ztt-text").getBoundingClientRect());
    const idleRect = rect();
    await actions.cmdL("ztt");
    try {
      await waitFor(() => mainWindow.gURLBar.getAttribute("zen-floating-urlbar") === "true", "the field floating");
      const placeholder = await steady(() => mainWindow.getComputedStyle(container).backgroundColor, "the field's place");
      const during = await settledHost();
      return { placeholder, label: { shown: during.shown, text: during.text, sameText: during.text === before.text, samePlace: rect() === idleRect } };
    } finally {
      await leaveField();
    }
  },

  // Zen's hover background is 7% of the colour opposite to the window's scheme, which vanishes on a strip of the
  // window's own tone; on the strip it takes the strip's ink. So does Zen's zoom button, idle too: its background is
  // the scheme's (white in a light one), under a text in the strip's tone.
  async button_hover() {
    const doc = mainWindow.document;
    const background = el =>
      [el, ...el.querySelectorAll("*")]
        .map(e => parseCss(mainWindow.getComputedStyle(e).backgroundColor))
        .find(c => Array.isArray(c) && c[3] > 0) ?? "none";
    const hovered = async (from, el) => {
      await actions.hoverMove(from, el.getBoundingClientRect());
      await waitFor(() => el.matches(":hover"), `${el.id || el.className} hovered`);
      return steady(() => background(el), `${el.id || el.className} hover background`);
    };
    const seen = {};
    for (const [tone, url] of [["light", hostPage()], ["dark", hostPage("www.ztt.test", "/solid?c=3366cc")]]) {
      await open(url);
      await settledHost();
      await parkMouse();
      const page = gBrowser.selectedBrowser.getBoundingClientRect();
      const reload = doc.getElementById("reload-button");
      const site = doc.getElementById("zen-site-data-icon-button");
      const text = doc.querySelector("#ztt-host .ztt-text");
      const copy = doc.querySelector("#ztt-host .ztt-copy");
      const reloadBg = await hovered(page, reload);
      const siteDataBg = await hovered(reload.getBoundingClientRect(), site);
      await actions.hoverMove(page, text.getBoundingClientRect());
      const copyBg = await hovered(text.getBoundingClientRect(), copy);
      await parkMouse();
      const zoom = doc.getElementById("urlbar-zoom-button");
      const [zoomBg, zoomHoverBg] = await withCleanup(
        async () => {
          await actions.setZoom(1.5);
          const idle = await steady(() => background(zoom), "the zoom button's background");
          return [idle, await hovered(page, zoom)];
        },
        parkMouse,
        () => actions.setZoom(1)
      );
      seen[tone] = { reload: reloadBg, siteData: siteDataBg, copy: copyBg, zoom: zoomBg, zoomHover: zoomHoverBg };
    }
    // A page without a host has no label: the zoom button stays in Zen's place, on the same strip. On an about: page
    // the strip is always the fallback (Firefox lets an add-on into local files only when the user allows it).
    seen.hostless = await withCleanup(
      async () => {
        await open("about:license");
        await expectStrip(s => s.fallback, "fallback on about:license");
        const { tone } = stripOf(mainWindow);
        await actions.setZoom(1.5);
        const zoom = doc.getElementById("urlbar-zoom-button");
        const bg = await steady(() => background(zoom), "the zoom button's background without a label");
        const inInk = JSON.stringify(bg) === JSON.stringify([...(tone === "dark" ? [255, 255, 255] : [0, 0, 0]), 0.07]);
        return { labelShown: shownEl(doc.getElementById("ztt-host")), zoomInInk: (shownEl(zoom) && inInk) || { bg, tone } };
      },
      () => actions.setZoom(1)
    );
    return seen;
  },

  // The caption buttons on a light and a dark strip: their glyphs in the strip's icon colour. On Windows minimize
  // shows the strip's ink at Zen's 7%, and Close keeps Firefox's red and white as with the add-on disabled.
  async caption_buttons() {
    const doc = mainWindow.document;
    const style = el => mainWindow.getComputedStyle(el);
    const hovered = async (el, surface = el) => {
      await actions.hoverMove(gBrowser.selectedBrowser.getBoundingClientRect(), el.getBoundingClientRect());
      await waitFor(() => el.matches(":hover"), `${el.className} hovered`);
      const read = await steady(() => ({ bg: parseCss(style(surface).backgroundColor), colour: parseCss(style(surface).color) }),
        `${el.className} under the pointer`);
      await parkMouse();
      return read;
    };
    const seen = {};
    for (const [tone, path, colour] of [["light", "/solid?c=f6f8fa", LIGHT], ["dark", "/solid?c=3366cc", BLUE]]) {
      await shows(path, colour);
      const box = captionBox();
      if (!box) {
        seen[tone] = captionInStrip() ? "not shown" : { glyph: true, hover: true, close: true };
        continue;
      }
      const plain = [...box.querySelectorAll(".titlebar-button:not(.titlebar-close)")].filter(shownEl);
      const icon = style(doc.querySelector("#reload-button > .toolbarbutton-icon")).fill;
      if (GTK) {
        // GTK paints the nested icon, including Close. Yaru and Adwaita use 15% of currentColor on hover.
        await parkMouse();
        const image = el => el.querySelector(".toolbarbutton-icon");
        const close = box.querySelector(".titlebar-close");
        const glyphs = [...plain, close].filter(shownEl).map(image).map(el => shownEl(el) && style(el).stroke);
        const checkHover = async el => {
          const surface = image(el);
          const before = await steady(() => parseCss(style(surface).backgroundColor), `${el.className} at rest`);
          const over = await hovered(el, surface);
          const { bg } = over;
          if (JSON.stringify(bg) === JSON.stringify(before)) {
            return { before, bg };
          }
          if (mainWindow.matchMedia("(-moz-gtk-theme-family: breeze)").matches) {
            // Breeze inverts the toolbox colours on hover and gives Close its own background.
            const native = await whileDisabled(() => hovered(el, surface));
            return JSON.stringify(over) === JSON.stringify(native) || { over, native };
          }
          const [r, g, b, alpha] = parseCss(icon);
          // Gecko serializes the mixed alpha to three decimal places.
          const tinted = bg[0] === r && bg[1] === g && bg[2] === b && Math.abs(bg[3] - alpha * 0.15) <= 0.001;
          return tinted || { before, bg, icon };
        };
        const count = ["minimize", "maximize", "close"].filter(gtkHasButton).length;
        seen[tone] = {
          glyph: (glyphs.length === count && glyphs.every(c => c === icon)) || { count, glyphs, icon },
          hover: plain.length ? await checkHover(plain[0]) : !gtkHasButton("minimize") && !gtkHasButton("maximize"),
          close: shownEl(close) ? await checkHover(close) : !gtkHasButton("close"),
        };
        continue;
      }
      const glyphs = plain.map(el => style(el).color);
      const ink = style(doc.getElementById("nav-bar")).getPropertyValue("--ztt-ink").trim().split(/\s+/).map(Number);
      const { bg } = await hovered(plain[0]);
      const close = () => hovered(captionBox().querySelector(".titlebar-close"));
      const enabled = await close();
      const disabled = await whileDisabled(close);
      seen[tone] = {
        glyph: glyphs.every(c => c === icon) || { glyphs, icon },
        hover: JSON.stringify(bg) === JSON.stringify([...ink, 0.07]) || { hover: bg, ink },
        close: JSON.stringify(enabled) === JSON.stringify(disabled) || { enabled, disabled },
      };
    }
    return seen;
  },

  // In a maximized window the screen's top-right pixel hits Close, as in Zen without the add-on, while Close's visible
  // (padding) box stays where it is in a normal window at the same scale: at the strip's top, 5px before its end. Read at
  // the system's scale and at 1.25 device pixels per CSS pixel, where Gecko snaps border widths to whole device pixels.
  // The normal reads are taken in the normal mode (Zen opens a new profile maximized on a small screen).
  async maximized_corner() {
    if (!captionInStrip() || (GTK && !gtkHasButton("close"))) {
      return { cornerHitsClose: true, closeBox: true };
    }
    await shows("/solid?c=3366cc");
    const doc = mainWindow.document;
    const read = what => steady(() => {
      const close = captionBox().querySelector(".titlebar-close");
      const strip = doc.getElementById("nav-bar").getBoundingClientRect();
      const box = close.getBoxQuads({ box: "padding" })[0].getBounds();
      const hit = doc.elementFromPoint(mainWindow.innerWidth - 1, 0);
      return {
        corner: close.contains(hit) || hit?.id || hit?.className || hit?.localName || null,
        box: { top: round(box.top - strip.top), rightInset: round(strip.right - box.right), w: round(box.width), h: round(box.height) },
      };
    }, `Close, ${what}`);
    const mode = () => root().getAttribute("sizemode");
    const setMode = async want => {
      if (mode() !== want) {
        want === "maximized" ? mainWindow.maximize() : mainWindow.restore();
      }
      await waitFor(() => mode() === want, `the window ${want}`);
    };
    const bounds = () => [mainWindow.screenX, mainWindow.screenY, mainWindow.outerWidth, mainWindow.outerHeight];
    const start = { mode: mode(), bounds: bounds(), scale: mainWindow.devicePixelRatio };
    const SCALE_PREF = "layout.css.devPixelsPerPx";
    const scale = async value => {
      if (value) {
        Services.prefs.setCharPref(SCALE_PREF, String(value));
      } else {
        Services.prefs.clearUserPref(SCALE_PREF);
      }
      await waitFor(() => mainWindow.devicePixelRatio === (value || start.scale), `scale ${value || start.scale}`);
    };
    return withCleanup(
      async () => {
        await setMode("normal");
        const normal = { system: await read("normal") };
        await scale(1.25);
        normal[1.25] = await read("normal at 1.25");
        await setMode("maximized");
        const maximized = { 1.25: await read("maximized at 1.25") };
        await scale(null);
        maximized.system = await read("maximized");
        const same = key => JSON.stringify(maximized[key].box) === JSON.stringify(normal[key].box) &&
          maximized[key].box.top === 0 && maximized[key].box.rightInset === 5;
        return {
          cornerHitsClose: (maximized.system.corner === true && maximized[1.25].corner === true) ||
            { system: maximized.system.corner, 1.25: maximized[1.25].corner },
          closeBox: (same("system") && same(1.25)) || {
            system: { normal: normal.system.box, maximized: maximized.system.box },
            1.25: { normal: normal[1.25].box, maximized: maximized[1.25].box },
          },
        };
      },
      () => scale(null),
      async () => {
        await setMode(start.mode);
        if (start.mode === "normal") {
          // Headless, restore() gives the window a default size of its own.
          mainWindow.moveTo(start.bounds[0], start.bounds[1]);
          mainWindow.resizeTo(start.bounds[2], start.bounds[3]);
        }
        await waitFor(() => JSON.stringify(bounds()) === JSON.stringify(start.bounds), "the window's bounds restored");
      }
    );
  },

  split_vertical: () => splitView("vertical"),
  split_horizontal: () => splitView("horizontal"),

  async panel_anchor() {
    await shows("/solid?c=3366cc");
    return {
      "PanelUI-menu-button": await anchoredTo("PanelUI-menu-button", "appMenu-popup"),
      "zen-site-data-icon-button": await anchoredTo("zen-site-data-icon-button", "zen-unified-site-data-panel"),
    };
  },

  // A temporary extension's button in the nav bar, its icon its own (no context fill): Firefox's fading when the button
  // is disabled (the extension disables it for the tab selected at its start) and in an inactive window stays, the
  // same as with the add-on disabled.
  async action_fade() {
    await shows("/solid?c=3366cc");
    const doc = mainWindow.document;
    const dir = PathUtils.join(PathUtils.profileDir, "ztt-action");
    const write = (name, text) => IOUtils.writeUTF8(PathUtils.join(dir, name), text);
    const button = () => doc.getElementById("ztt-action_test-BAP"); // the action button in the extension's item
    const alpha = () => {
      let a = 1;
      for (let el = button().querySelector(".toolbarbutton-icon"); el?.nodeType === 1; el = el.parentNode) {
        a *= Number(mainWindow.getComputedStyle(el).opacity);
      }
      return Math.round(a * 1000) / 1000;
    };
    const compare = async () => {
      const enabled = alpha();
      const disabled = await whileDisabled(alpha);
      return [disabled, enabled === disabled || { enabled, disabled }];
    };
    const keep = gBrowser.selectedTab;
    let addon, other, tab;
    return withCleanup(
      async () => {
        await write("manifest.json", JSON.stringify({
          manifest_version: 2,
          name: "ztt action",
          version: "1",
          browser_specific_settings: { gecko: { id: "ztt-action@test" } },
          browser_action: { default_icon: "icon.svg", default_area: "navbar" },
          background: { scripts: ["background.js"] },
        }));
        await write("icon.svg", '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="#cc3333"/></svg>');
        await write("background.js",
          "browser.tabs.query({ active: true, currentWindow: true }).then(([t]) => browser.browserAction.disable(t.id));");
        const file = Cc["@mozilla.org/file/local;1"].createInstance(Ci.nsIFile);
        file.initWithPath(dir);
        addon = await within(AddonManager.installTemporaryAddon(file), "the extension installed");
        await waitFor(() => button()?.hasAttribute("disabled") && shownEl(button()), "the extension's button, disabled");
        await parkMouse();
        const [disabledAlpha, disabled] = await compare();
        tab = gBrowser.selectedTab = gBrowser.addTrustedTab(page("/solid?c=3366cc"));
        await waitFor(() => !button().hasAttribute("disabled"), "the extension's button enabled in another tab");
        other = mainWindow.OpenBrowserWindow({ private: true });
        await waitFor(() => other.gBrowserInit?.delayedStartupFinished, "the private window");
        await actions.focusWindow(1);
        const [inactiveAlpha, inactive] = await compare();
        // Stock Zen on Windows does not fade an inactive window's toolbar buttons (measured): there inactive, the
        // comparison with the add-on disabled, is the whole check.
        return { inactive, inactiveFaded: !MAC || inactiveAlpha < 1 || inactiveAlpha, disabled, disabledFaded: disabledAlpha < 1 || disabledAlpha };
      },
      async () => {
        if (other && !other.closed) {
          other.close();
          await waitFor(() => other.closed, "the private window closed");
        }
      },
      () => actions.focusWindow(0),
      () => {
        gBrowser.selectedTab = keep;
        if (tab) {
          gBrowser.removeTab(tab, { animate: false });
        }
      },
      () => addon?.uninstall(),
      () => IOUtils.remove(dir, { recursive: true })
    );
  },

  // With Zen's extensions button shown (hidden by default), it takes a 32x24 slot left of the site-data button, which
  // keeps its place 4px left of the app menu.
  async right_items() {
    // Windows takes clicks on the window's drag area for the title bar; Firefox keeps a toolbaritem's box out of it.
    const offDragArea = () => {
      const [slot, site] = ["PanelUI-button", "zen-site-data-icon-button"].map(id => mainWindow.document.getElementById(id));
      const [a, b] = [slot, site].map(el => el.getBoundingClientRect());
      return (slot.localName === "toolbaritem" && a.left <= b.left && a.right >= b.right && a.top <= b.top && a.bottom >= b.bottom) ||
        { slot: a.toJSON(), site: b.toJSON() };
    };
    await shows("/solid?c=3366cc");
    const extensions = mainWindow.document.getElementById("unified-extensions-button");
    setPref(HIDE_EXTENSIONS_PREF, false);
    try {
      await waitFor(() => extensions.getBoundingClientRect().width > 0, "the extensions button shown");
      const { buttons } = await steady(actions.measureGeometry, "geometry");
      const [ext, site] = [buttons["unified-extensions-button"], buttons["zen-site-data-icon-button"]];
      return {
        "unified-extensions-button": {
          w: ext.w,
          h: ext.h,
          y: ext.y,
          hit: ext.hit,
          leftOfSiteData: round(ext.x + ext.w) <= site.x || { extensions: [ext.x, ext.w], siteData: site.x },
        },
        "zen-site-data-icon-button": { gapToNext: site.gapToNext, offDragArea: offDragArea() },
      };
    } finally {
      Services.prefs.clearUserPref(HIDE_EXTENSIONS_PREF);
    }
  },

  // The page's top rows under the address field take clicks: the field's box ends inside the strip.
  async page_top_clickable() {
    await shows("/solid?c=3366cc");
    const doc = mainWindow.document;
    const browser = gBrowser.selectedBrowser;
    const field = doc.getElementById("urlbar-container").getBoundingClientRect();
    const strip = doc.getElementById("nav-bar").getBoundingClientRect();
    const [x] = centreOf(field);
    const top = browser.getBoundingClientRect().top;
    const hits = dy => {
      const el = doc.elementFromPoint(x, top + dy);
      return el === browser || el?.id || el?.localName || null;
    };
    return {
      "pageTop+1": hits(1),
      "pageTop+3": hits(3),
      fieldInStrip: field.bottom <= strip.bottom || { fieldBottom: round(field.bottom), stripBottom: round(strip.bottom) },
    };
  },

  async host_idle() {
    await open(hostPage());
    await parkMouse();
    const { shown, text, centreOffset, textRect } = await settledHost();
    const { bgTransparent, valueVisible } = actions.field();
    return { shown, text, centreOffset, textRect, bgTransparent, valueVisible };
  },

  async host_idn() {
    const url = hostPage("xn--80akhbyknj4f.ztt.test", "/path");
    await open(url);
    const { shown, text } = await settledHost();
    const displayHost = Services.io.newURI(url).displayHost;
    return { textEqualsDisplayHost: (shown && text === displayHost) || { shown, text, displayHost } };
  },

  // A host led by a digit and one ending in a dot read left to right in their own order, though the text box runs right
  // to left to cut at the host's start; a long digit-led host on a 400px card is cut at its start.
  async host_bidi() {
    const read = async host => {
      await open(hostPage(host, "/path"));
      const { text } = await settledHost();
      return { text, leftToRight: hostInOrder() };
    };
    const digitLed = await read("1.ztt.test");
    const trailingDot = await read("ztt.test.");
    const width = mainWindow.outerWidth;
    await parkMouse();
    await open(hostPage(DIGIT_HOST, "/path"));
    return withCleanup(
      async () => {
        await narrowCard(400);
        const { endVisible } = await settledHost();
        const box = mainWindow.document.querySelector("#ztt-host .ztt-text").getBoundingClientRect();
        return { digitLed, trailingDot, cut: { startHidden: hostChars()[0].right <= box.left + 0.5, endVisible, leftToRight: hostInOrder() } };
      },
      () => restoreWidth(width)
    );
  },

  // Tab A, then tab B selected; then tab A navigates in the background.
  async host_switch() {
    await open(hostPage("ztt.test"));
    const a = gBrowser.selectedTab;
    const urlB = hostPage("a.ztt.test");
    const b = gBrowser.addTrustedTab(urlB);
    try {
      await loadedIn(b.linkedBrowser, urlB);
      const tabA = (await settledHost()).text;
      gBrowser.selectedTab = b;
      const tabB = (await settledHost()).text;
      const urlA = hostPage("xn--80akhbyknj4f.ztt.test");
      loadIn(a.linkedBrowser, urlA);
      await loadedIn(a.linkedBrowser, urlA);
      return { tabA, tabB, backgroundNav: (await settledHost()).text };
    } finally {
      gBrowser.selectedTab = a;
      gBrowser.removeTab(b, { animate: false });
    }
  },

  // Where the field shows Zen's own content idle, it is transparent on the strip all the same.
  async host_hidden() {
    const shown = async () => (await settledHost()).shown;
    const idle = async () => ({ shown: await shown(), bgTransparent: await fieldTransparent() });
    const seen = {};
    await open("about:preferences");
    seen["about:preferences"] = await idle();
    await open(hostPage());
    await actions.typeAndBlur("draft text");
    seen["typed-then-blur"] = await idle();
    await leaveField();
    await focusField();
    seen.focused = await shown();
    await leaveField();
    await actions.clickAt(...fieldPoint());
    await waitFor(() => mainWindow.gURLBar.view.isOpen, "results open");
    seen["results-open"] = await shown();
    await leaveField();
    await open(Services.io.newFileURI(Services.dirsvc.get("ProfD", Ci.nsIFile)).spec);
    seen.file = await idle();
    return seen;
  },

  // The idle field, the field focused, a click on the field and Cmd+L with typing, each compared with the same page and
  // state with the add-on disabled. Idle, Zen shows its copy button on this page.
  async field_like_zen() {
    const measure = async () => {
      await open(hostPage());
      await parkMouse();
      await settledHost();
      const idle = await steady(actions.field, "the idle field");
      await focusField();
      const focused = await steady(actions.field, "the focused field");
      await leaveField();
      return { idle, focused, click: await fieldAfter("click"), cmdL: await fieldAfter("cmdL") };
    };
    const on = await measure();
    const off = await whileDisabled(measure);
    const same = (key, how) =>
      JSON.stringify(on[how][key]) === JSON.stringify(off[how][key]) || { enabled: on[how][key], disabled: off[how][key] };
    const visible = how => (on[how].resultsVisible && off[how].resultsVisible) || { enabled: on[how].resultsVisible, disabled: off[how].resultsVisible };
    const idleActions = on.idle.pageActionsVisible;
    return {
      idle: {
        valueVisible: on.idle.valueVisible,
        noPageActions: (idleActions.length === 0 && off.idle.pageActionsVisible.length > 0) || { enabled: idleActions, disabled: off.idle.pageActionsVisible },
      },
      // Focused but not open the strip keeps the label: Zen opens its palette at the release or the first key.
      focused: { valueVisible: on.focused.valueVisible, pageActions: on.focused.pageActionsVisible },
      // A click on the strip's field opens Zen's palette, where Cmd+L opens it with the add-on disabled; without the
      // add-on a click opens the field in place.
      click: {
        resultsVisible: visible("click"),
        floating: on.click.floating,
        floatingWithoutAddon: off.click.floating,
        resultsTopAsPalette: JSON.stringify(on.click.resultsTop) === JSON.stringify(off.cmdL.resultsTop) || { click: on.click.resultsTop, palette: off.cmdL.resultsTop },
        valueSameAsDisabled: same("value", "click"),
        valueVisible: on.click.valueVisible,
        pageActions: on.click.pageActionsVisible,
      },
      cmdL: {
        resultsVisible: visible("cmdL"),
        floating: on.cmdL.floating,
        resultsTopSameAsDisabled: same("resultsTop", "cmdL"),
        value: on.cmdL.value,
        valueSameAsDisabled: same("value", "cmdL"),
        valueVisible: on.cmdL.valueVisible,
      },
    };
  },

  // Typed text kept in the field after a blur, on a light and a dark page: in the label's text colour.
  async typed_kept() {
    const seen = {};
    for (const [tone, path] of [["light", "/path"], ["dark", "/solid?c=3366cc"]]) {
      await open(hostPage("www.ztt.test", path));
      await withCleanup(async () => {
        await actions.typeAndBlur("draft text");
        const { value, valueVisible } = await steady(actions.field, "the field");
        const textColour = parseCss(mainWindow.getComputedStyle(mainWindow.document.getElementById("urlbar-input")).color);
        seen[tone] = { value, valueVisible, hostShown: (await settledHost()).shown, textColour, bgTransparent: await fieldTransparent() };
      }, leaveField);
    }
    return seen;
  },

  // Zen's search mode confirmed with an empty query (bookmarks), then the focus moved to the page: Zen keeps the search
  // mode and its placeholder in the field; the strip shows Zen's field, on a page and on a blank one.
  async search_mode_idle() {
    const { UrlbarShared } = ChromeUtils.importESModule("chrome://browser/content/urlbar/UrlbarShared.mjs");
    const u = mainWindow.gURLBar;
    const seen = {};
    for (const [key, url] of [["page", hostPage()], ["blank", "about:blank"]]) {
      await open(url);
      await parkMouse();
      await settledHost();
      await withCleanup(
        async () => {
          await focusField();
          u.searchMode = { source: UrlbarShared.RESULT_SOURCE.BOOKMARKS, entry: "oneoff" };
          await waitFor(() => u.hasAttribute("searchmode"), "the search mode");
          gBrowser.selectedBrowser.focus();
          await waitFor(() => !u.focused && !u.view.isOpen, "the field left");
          const { valueVisible } = await steady(actions.field, "the field");
          seen[key] = { searchMode: u.hasAttribute("searchmode"), labelShown: (await settledHost()).shown, valueVisible };
        },
        () => {
          u.searchMode = null;
        },
        leaveField
      );
    }
    return seen;
  },

  // A click into the field (the label gives way to Zen's full address and results), Escape, the focus back on the
  // page: the label is back.
  async back_from_edit() {
    await open(hostPage());
    const u = mainWindow.gURLBar;
    await actions.clickAt(...fieldPoint());
    // Zen marks the open field invalid a tick after it opens (and valid again when it closes); Escape before that
    // tick, which no user can press, leaves it invalid.
    await waitFor(() => u.focused && u.view.isOpen && u.getAttribute("pageproxystate") === "invalid", "the field open");
    press([ESCAPE]);
    gBrowser.selectedBrowser.focus();
    await waitFor(() => !u.focused && !u.view.isOpen, "the field blurred");
    const { shown, text } = await settledHost();
    return { hostShown: shown, text };
  },

  // The label's identity icon is Zen's for the page: the add-on is enabled while the field is being edited (Zen's icon
  // is then the edit state's), and the field is left without navigating.
  async identity_after_edit() {
    await open(hostPage());
    const doc = mainWindow.document;
    const icon = () => mainWindow.getComputedStyle(doc.getElementById("identity-icon")).listStyleImage;
    return withCleanup(
      async () => {
        const page = icon();
        await setAddon(false);
        await focusField();
        typeIntoField("zttedit");
        await waitFor(() => doc.getElementById("urlbar").getAttribute("pageproxystate") === "invalid", "the field edited");
        const editing = icon();
        await setAddon(true);
        await leaveField();
        await settledHost();
        const [zen, label] = [icon(), mainWindow.getComputedStyle(doc.querySelector("#ztt-host .ztt-identity")).listStyleImage];
        return { iconChangedWhileEditing: editing !== page, labelIconIsZens: label === zen || { label, zen } };
      },
      () => setAddon(true),
      () => leaveField()
    );
  },

  // From ztt.test, a top-level load of another site that asks for a login: while the prompt is open Zen's field shows
  // that site's address (auth prompt spoofing protection), so the label gives way to the field. The load stopped and the
  // prompt cancelled, no navigation follows and the field shows the page's address again: the label is back.
  async auth_prompt() {
    await open(hostPage());
    await parkMouse();
    const before = (await settledHost()).text;
    const browser = gBrowser.selectedBrowser;
    const site = hostPage("zta.test", "/auth");
    mainWindow.openTrustedLinkIn(site, "current");
    const during = await withCleanup(
      async () => {
        await waitFor(() => browser.currentAuthPromptURI, "the login prompt");
        const field = await steady(actions.field, "the field during the prompt");
        return {
          hostShown: (await settledHost()).shown,
          valueVisible: field.valueVisible,
          fieldShowsPromptSite: field.value.includes("zta.test") || field.value,
        };
      },
      async () => {
        browser.stop();
        gBrowser.getTabDialogBox(browser).abortAllDialogs();
        await waitFor(() => !browser.currentAuthPromptURI, "the prompt closed");
      }
    );
    const after = await settledHost();
    // A new tab whose first load (ztt.test) redirects to that site: the prompt's address wins over the loading host.
    const keep = gBrowser.selectedTab;
    const tab = (gBrowser.selectedTab = gBrowser.addTrustedTab(`${hostPage("ztt.test", "/redirect")}?to=${encodeURIComponent(site)}`));
    const tabBrowser = tab.linkedBrowser;
    const newTab = await withCleanup(
      async () => {
        await waitFor(() => tabBrowser.currentAuthPromptURI, "the new tab's login prompt");
        const field = await steady(actions.field, "the new tab's field during the prompt");
        return {
          hostShown: (await settledHost()).shown,
          valueVisible: field.valueVisible,
          fieldShowsPromptSite: field.value.includes("zta.test") || field.value,
        };
      },
      async () => {
        tabBrowser.stop();
        gBrowser.getTabDialogBox(tabBrowser).abortAllDialogs();
        await waitFor(() => !tabBrowser.currentAuthPromptURI, "the new tab's prompt closed");
      },
      () => {
        gBrowser.selectedTab = keep;
        gBrowser.removeTab(tab, { animate: false });
      }
    );
    return { before, during, after: { hostShown: after.shown, text: after.text }, newTab };
  },

  // The empty field (a blank page, the new tab), idle: as Arc's new page, Arc's placeholder centred on the strip in the
  // label's text colour, on a pill of the strip's ink under the pointer; a click on it opens Zen's palette, under which
  // the label stays.
  async new_tab_pill() {
    await open("about:blank");
    await parkMouse();
    const doc = mainWindow.document;
    const text = doc.querySelector("#ztt-host .ztt-text");
    const look = () => {
      const strip = doc.getElementById("nav-bar").getBoundingClientRect();
      const pill = text.getBoundingClientRect();
      const style = mainWindow.getComputedStyle(text);
      const { bgTransparent, valueVisible } = actions.field();
      return {
        shown: shownEl(text),
        text: mainWindow.getComputedStyle(text, "::before").content,
        font: [style.fontSize, style.fontWeight],
        h: round(pill.height),
        offCentre: round(Math.abs(centreOf(pill)[0] - centreOf(strip)[0])),
        bg: parseCss(style.backgroundColor),
        colour: parseCss(style.color),
        slots: [...doc.querySelectorAll("#ztt-host :is(.ztt-identity, .ztt-copy)")].filter(shownEl).length,
        // Zen's own items in the field, besides its text box, the site-data button, which keeps its slot, and the
        // remote-control icon Marionette brings.
        fieldItems: [...doc.querySelector("#urlbar .urlbar-input-container").children]
          .filter(el => shownEl(el) && !el.matches(".urlbar-input-box, #zen-site-data-icon-button, #remote-control-box"))
          .map(el => el.id || el.className),
        bgTransparent,
        valueVisible,
      };
    };
    const idle = await steady(look, "the empty field");
    await actions.hoverMove(gBrowser.selectedBrowser.getBoundingClientRect(), text.getBoundingClientRect());
    const hovered = parseCss(await steady(() => mainWindow.getComputedStyle(text).backgroundColor, "the hovered pill"));
    const [x, y] = centreOf(text.getBoundingClientRect());
    await actions.clickAt(x, y);
    const palette = await holds(paletteOpen, 5000);
    const duringPalette = { shown: shownEl(text), text: mainWindow.getComputedStyle(text, "::before").content };
    await leaveField();
    return { idle, hovered, palette, duringPalette };
  },

  // A blank tab a page opened (window.open: the page is its opener and may control it): Zen's field shows
  // "about:blank", not empty, and the strip shows Zen's field, not the placeholder. The same while such a tab's first
  // page still loads (the server answers after 3 s), selected again before it loads.
  async blank_with_opener() {
    await open(hostPage());
    await parkMouse();
    const keep = gBrowser.selectedTab;
    const opened = [];
    const openTab = async url => {
      const before = new Set(gBrowser.tabs);
      gBrowser.selectedTab = keep;
      await inContent(`content.open(${JSON.stringify(url)}, "_blank");`);
      const tab = await waitFor(() => gBrowser.tabs.find(t => !before.has(t)), "the opened tab");
      opened.push(tab);
      await waitFor(() => gBrowser.selectedTab === tab, "the opened tab selected");
      return tab;
    };
    const read = async tab => {
      const { value, valueVisible } = await steady(actions.field, "the field");
      const host = await settledHost();
      return {
        opener: tab.linkedBrowser.hasContentOpener,
        labelShown: host.shown,
        pending: mainWindow.document.getElementById("ztt-host").hasAttribute("data-pending"),
        value,
        valueVisible,
      };
    };
    setPref("dom.disable_open_during_load", false);
    return withCleanup(
      async () => {
        const blank = await openTab("about:blank");
        await loadedIn(blank.linkedBrowser, "about:blank");
        const seen = { blank: await read(blank) };
        const url = hostPage("a.ztt.test", "/slow?c=cc3333&s=3&a=opener");
        const slow = await openTab(url);
        gBrowser.selectedTab = keep;
        gBrowser.selectedTab = slow;
        seen.loading = { ...(await read(slow)), stillLoading: slow.linkedBrowser.currentURI.spec !== url };
        await loadedIn(slow.linkedBrowser, url);
        return seen;
      },
      () => Services.prefs.clearUserPref("dom.disable_open_during_load"),
      () => {
        gBrowser.selectedTab = keep;
        opened.forEach(tab => gBrowser.removeTab(tab, { animate: false }));
      }
    );
  },

  // The label's own icons (the page's identity icon and the copy button) are painted in the strip's ink: lighter than
  // a dark strip, darker than a light one.
  async label_icons_painted() {
    const doc = mainWindow.document;
    const part = name => doc.querySelector(`#ztt-host .${name}`);
    const seen = {};
    for (const [tone, path] of [["light", "/path"], ["dark", "/solid?c=3366cc"]]) {
      await open(hostPage("www.ztt.test", path));
      await parkMouse();
      await settledHost();
      const identity = await painted(part("ztt-identity"));
      await actions.hoverMove(gBrowser.selectedBrowser.getBoundingClientRect(), part("ztt-text").getBoundingClientRect());
      await waitFor(() => shownEl(part("ztt-copy")), "the copy button");
      seen[tone] = { identity, copy: await painted(part("ztt-copy")) };
      await parkMouse();
    }
    return seen;
  },

  // An address entered on the new tab, while its page loads (the server holds it 1.5 s): from the Enter to the page,
  // polled every 16 ms, Zen's field never shows the typed address in place and the strip shows the host it goes to,
  // where the loaded page's label then stays.
  async pending_host() {
    const doc = mainWindow.document;
    const u = mainWindow.gURLBar;
    const text = doc.querySelector("#ztt-host .ztt-text");
    await open("about:blank");
    await parkMouse();
    mainWindow.focus();
    press([["l", "KeyL", 76]], true);
    await waitFor(readyToType, `the field ready after ${ACCEL_L}`);
    typeIntoField(hostPage("www.ztt.test", "/slow?c=3366cc"));
    press([["Enter", "Enter", 13]]);
    const seen = new Set();
    let rect = null;
    for (const end = Date.now() + 5000; !gBrowser.selectedBrowser.currentURI.spec.includes("/slow"); await sleep(16)) {
      if (Date.now() > end) {
        throw new Error("timeout: the page loaded");
      }
      if (!u.view.isOpen) {
        const identity = shownEl(doc.querySelector("#ztt-host .ztt-identity"));
        seen.add(JSON.stringify({ shown: shownEl(text), text: text.textContent, identity, valueVisible: actions.field().valueVisible }));
        rect = JSON.stringify(text.getBoundingClientRect());
      }
    }
    const loaded = await settledHost();
    return { during: [...seen].map(JSON.parse), after: { text: loaded.text, samePlace: JSON.stringify(text.getBoundingClientRect()) === rect } };
  },

  // While an address entered on the blank tab loads (the server holds it 3 s), a draft is typed into the field and the
  // focus moved to the page: Zen keeps the draft in its field, also once the page has loaded, and the strip shows it,
  // not the loading host.
  async typed_while_loading() {
    const url = await enterSlow();
    const browser = gBrowser.selectedBrowser;
    return withCleanup(async () => {
      // With synchronous GTK clicks we can otherwise finish typing before Gecko starts the submitted load.
      if (gtkGui()) {
        await waitFor(() => browser.webProgress.isLoadingDocument, "the slow navigation started");
      }
      await actions.typeAndBlur("draft text");
      const read = async () => {
        const { value, valueVisible } = await steady(actions.field, "the field");
        return { value, valueVisible, hostShown: (await settledHost()).shown };
      };
      const during = { ...(await read()), loading: !isLoaded(browser, url) };
      await loadedIn(browser, url);
      return { during, loaded: await read() };
    }, leaveField);
  },

  // While an address entered on the blank tab loads, Zen's copy button is disabled (it copies nothing): the label's
  // copy button stays hidden under the pointer, keeping its slot; once the page has loaded it shows.
  async copy_while_loading() {
    const url = await enterSlow();
    const doc = mainWindow.document;
    const copy = doc.querySelector("#ztt-host .ztt-copy");
    const hovered = async () => {
      await actions.hoverMove(gBrowser.selectedBrowser.getBoundingClientRect(), doc.querySelector("#ztt-host .ztt-text").getBoundingClientRect());
      const read = {
        zenDisabled: doc.getElementById("zen-copy-url-button").hasAttribute("disabled"),
        copyShown: await holds(() => shownEl(copy), 500),
        centreOffset: actions.host().centreOffset,
      };
      await parkMouse();
      return read;
    };
    const loading = { ...(await hovered()), loading: !isLoaded(gBrowser.selectedBrowser, url) };
    await loadedIn(gBrowser.selectedBrowser, url);
    await settledHost();
    return { loading, loaded: await hovered() };
  },

  // Zen's empty tab shows the space through Zen's translucent page background; the strip over it shows the same, as
  // Arc's strip and empty page are one colour.
  async empty_tab_strip() {
    await selectEmptyTab();
    // GTK's synchronous mouse move can return while the previous tab is still on screen.
    if (gtkGui()) {
      const panel = gBrowser.selectedBrowser.closest(".browserSidebarContainer");
      await waitFor(() => panel.classList.contains("deck-selected"), "the empty tab on screen");
    }
    await waitFor(() => !mainWindow.document.getElementById("nav-bar").getAnimations().length, "the strip settled");
    const browser = gBrowser.selectedBrowser;
    return { transparent: browser.getAttribute("transparent"), strip: actions.strip().bg, page: parseCss(mainWindow.getComputedStyle(browser).backgroundColor) };
  },

  // The card's side shadows run on past the strip's bottom: just outside the card's left and right edges, from 12px
  // above the separator to 24px below it, the colour changes by at most maxStep (luminance) from one row to the next:
  // no light gap where the strip's and the card's clipped shadows meet.
  async side_shadow_seam() {
    await shows("/solid?c=f6f8fa", LIGHT);
    await parkMouse();
    const nav = mainWindow.document.getElementById("nav-bar").getBoundingClientRect();
    const card = gBrowser.selectedBrowser.closest(".browserSidebarContainer").getBoundingClientRect();
    const maxStep = async x => {
      const lum = [];
      for (let y = Math.round(nav.bottom) - 12; y < Math.round(nav.bottom) + 24; y++) {
        const [r, g, b] = await pixel(x, y);
        lum.push(0.3 * r + 0.59 * g + 0.11 * b);
      }
      return round(Math.max(...lum.slice(1).map((v, i) => Math.abs(v - lum[i]))));
    };
    return { left: await maxStep(Math.floor(card.left) - 3), right: await maxStep(Math.ceil(card.right) + 2) };
  },

  // A new colour in the same tab fades in, as Arc's (about 130 ms): the strip's colour read every frame passes through
  // intermediate colours. A tab switch stays immediate (switch_first_frame).
  async navigation_fades() {
    await shows("/solid?c=3366cc");
    await parkMouse();
    const nav = mainWindow.document.getElementById("nav-bar");
    const read = () => mainWindow.getComputedStyle(nav).backgroundColor;
    const start = read();
    const changes = [];
    mainWindow.openTrustedLinkIn(page("/solid?c=cc3333"), "current");
    for (const end = Date.now() + 5000; Date.now() < end; ) {
      await animationFrame();
      const value = read();
      if (value !== (changes.at(-1)?.value ?? start)) {
        changes.push({ at: performance.now(), value });
      }
      if (changes.length && near(parseCss(value), RED) && performance.now() - changes.at(-1).at > 300) {
        break;
      }
    }
    return {
      end: parseCss(changes.at(-1)?.value ?? start),
      intermediates: changes.length - 1,
      fadeMs: changes.length ? Math.round(changes.at(-1).at - changes[0].at) : 0,
    };
  },

  // The host's text is centred on the card by itself, as Arc's.
  async host_text_centred() {
    await open(hostPage());
    await parkMouse();
    await settledHost();
    const text = mainWindow.document.querySelector("#ztt-host .ztt-text > span").getBoundingClientRect();
    const card = gBrowser.selectedBrowser.closest(".browserSidebarContainer").getBoundingClientRect();
    return { offCentre: Math.round(Math.abs(centreOf(text)[0] - centreOf(card)[0]) * 100) / 100 };
  },

  // Selecting a tab loaded in the background: Firefox shows its page once its layers are ready, frames after the
  // selection; read every frame until then, the strip shows the colour of the page on screen, never the selected one
  // over the old page. Three background tabs, each selected once.
  async switch_with_page() {
    await shows("/solid?c=3366cc");
    await parkMouse();
    const panels = mainWindow.document.getElementById("tabbrowser-tabpanels");
    let mismatchFrames = 0;
    let last = null;
    for (const hex of ["cc3333", "f6f8fa", "cc3333"]) {
      const before = actions.strip().bg;
      const tab = gBrowser.addTrustedTab(page(`/solid?c=${hex}`));
      await loadedIn(tab.linkedBrowser, page(`/solid?c=${hex}`));
      await sleep(1000); // its report arrives while it is in the background
      gBrowser.selectedTab = tab;
      const colour = hex === "cc3333" ? RED : LIGHT;
      for (let frames = 0; frames < 60; frames++) {
        await animationFrame();
        const onScreen = panels.querySelector(".deck-selected browser") === tab.linkedBrowser ? colour : before;
        last = actions.strip().bg;
        mismatchFrames += near(last, onScreen) ? 0 : 1;
      }
    }
    return { mismatchFrames, end: last };
  },

  // A tab switch whose repaint throws (Zen's identity icon gone, as after a Zen update that renamed it) leaves the
  // strip's fade on; a disable while a switch holds it off leaves nothing behind.
  async instant_cleared() {
    await shows("/solid?c=3366cc");
    const doc = mainWindow.document;
    const keep = gBrowser.selectedTab;
    const icon = doc.getElementById("identity-icon");
    const url = page("/solid?c=cc3333");
    const tab = gBrowser.addTrustedTab(url);
    return withCleanup(
      async () => {
        await loadedIn(tab.linkedBrowser, url);
        await sleep(QUIET_MS);
        const mark = consoleMark();
        icon.id = "ztt-broken-identity-icon";
        try {
          gBrowser.selectedTab = tab;
          await waitFor(() => tab.linkedBrowser.closest(".browserSidebarContainer").classList.contains("deck-selected"), "the tab's page shown");
          await sleep(100);
        } finally {
          icon.id = "identity-icon";
        }
        // The injected failure only: updateHost reading the style of the missing icon.
        const injected = consoleSince(mark).filter(
          l => l.startsWith(`${LOG_PREFIX} TypeError: Window.getComputedStyle: Argument 1 is not an object.`) &&
            /^updateHost@/m.test(l)
        );
        const afterThrow = has(mainWindow, "ztt-instant");
        root().setAttribute("ztt-instant", ""); // as during a switch
        const afterDisable = await whileDisabled(() => zttAttrs(mainWindow));
        return { afterThrow, afterDisable, logged: injected.length > 0, consoleExpected: injected };
      },
      () => {
        root().removeAttribute("ztt-instant");
        gBrowser.selectedTab = keep;
        gBrowser.removeTab(tab, { animate: false });
      }
    );
  },

  // Pages that load while Zen's field is empty or shows their address unconfirmed: a tab unloaded and chosen again from
  // the empty tab (restored from the session), and a link to another host opened in a new tab, each from a server that
  // answers after 2 s. In every frame from the first one that shows the tab's panel until its page commits, the label
  // shows the page's host without the identity, never Zen's field; only before Firefox has the address at all, the
  // label's placeholder for Zen's empty field. Then the page loads.
  async loading_page_host() {
    const doc = mainWindow.document;
    const text = doc.querySelector("#ztt-host .ztt-text");
    const identity = doc.querySelector("#ztt-host .ztt-identity");
    const watch = async (tab, url) => {
      const states = [];
      const end = performance.now() + 10000;
      while (tab.linkedBrowser.currentURI.spec !== url && performance.now() < end) {
        const context = tab.linkedBrowser.browsingContext;
        const known = context?.mostRecentLoadingSessionHistoryEntry || context?.nonWebControlledLoadingURI;
        if (gBrowser.selectedTab === tab && tab.linkedBrowser.closest(".browserSidebarContainer")?.matches(".deck-selected")) {
          const placeholder = mainWindow.getComputedStyle(text, "::before").content !== "none";
          const state = !shownEl(text) ? "field" : placeholder ? `placeholder${text.textContent}`
            : `${text.textContent}${shownEl(identity) ? " with identity" : ""}`;
          if (!(state === "placeholder" && !known && !mainWindow.gURLBar.value) && state !== states.at(-1)) {
            states.push(state);
          }
        }
        await animationFrame();
      }
      await loadedIn(tab.linkedBrowser, url);
      return states;
    };
    const restored = page("/slow?c=cc3333&s=2&a=unloaded");
    const unloaded = gBrowser.addTrustedTab(restored);
    await loadedIn(unloaded.linkedBrowser, restored);
    gBrowser.pinTab(unloaded);
    await selectEmptyTab();
    gBrowser.discardBrowser(unloaded, true);
    await waitFor(() => unloaded.hasAttribute("pending"), "the tab unloaded");
    await sleep(300);
    gBrowser.selectedTab = unloaded;
    const seen = { unloaded: await watch(unloaded, restored) };

    const from = (gBrowser.selectedTab = gBrowser.addTrustedTab(page("/solid?c=3366cc"))); // Zen opens a pinned tab's links aside
    await loadedIn(from.linkedBrowser, page("/solid?c=3366cc"));
    await expectStrip(coloured(BLUE), "the page's blue");
    const target = hostPage("a.ztt.test", "/slow?c=cc3333&s=2&a=link");
    const opened = new Promise(resolve => mainWindow.addEventListener("TabOpen", e => resolve(e.target), { once: true }));
    await inContent(`const d = content.document; const a = d.createElement("a"); a.href = ${JSON.stringify(target)};
      a.target = "_blank"; d.body.append(a); a.click();`);
    seen.link = await watch(await within(opened, "the link's tab"), target);
    return seen;
  },

  // From Zen's empty tab to a tab with a page (a restored lazy one, as a pinned tab, and a loaded one): read every frame
  // until the page shows, the label never shows the empty field's placeholder together with a host.
  async placeholder_never_with_host() {
    const doc = mainWindow.document;
    const text = doc.querySelector("#ztt-host .ztt-text");
    const loaded = gBrowser.addTrustedTab(page("/solid?c=3366cc"));
    await loadedIn(loaded.linkedBrowser, page("/solid?c=3366cc"));
    let mixedFrames = 0;
    let fieldFrames = 0; // Zen's own field shown in place of the label
    const ends = [];
    for (const tab of [() => actions.restoreLazyTab(page("/slow?c=cc3333")), () => loaded]) {
      await selectEmptyTab();
      await waitFor(() => mainWindow.getComputedStyle(text, "::before").content !== "none", "the placeholder");
      gBrowser.selectedTab = tab();
      for (let frame = 0; frame < 120; frame++) {
        await animationFrame();
        const placeholder = mainWindow.getComputedStyle(text, "::before").content !== "none";
        mixedFrames += shownEl(text) && placeholder && text.textContent !== "" ? 1 : 0;
        fieldFrames += shownEl(text) ? 0 : 1;
      }
      ends.push((await settledHost()).text);
    }
    return { mixedFrames, fieldFrames, ends };
  },

  // The mouse pressed on the address and held: the strip keeps the label until the release opens Zen's palette.
  async press_hold() {
    await open(hostPage());
    await parkMouse();
    await settledHost();
    const [x, y] = centreOf(mainWindow.document.querySelector("#ztt-host .ztt-text").getBoundingClientRect());
    await nativeMouse("move", x, y);
    await nativeMouse("down", x, y);
    let held;
    try {
      await waitFor(() => mainWindow.gURLBar.focused, "the field focused by the press");
      await sleep(300);
      const { bgTransparent, valueVisible } = actions.field();
      held = { focused: mainWindow.gURLBar.focused, hostShown: (await settledHost()).shown, bgTransparent, valueVisible };
    } finally {
      await nativeMouse("up", x, y);
    }
    const palette = await holds(paletteOpen, 5000);
    await leaveField();
    return { held, palette };
  },

  async copy_on_hover() {
    await open(hostPage());
    await parkMouse();
    const doc = mainWindow.document;
    const part = name => doc.querySelector(`#ztt-host .${name}`);
    const copyShown = () => shownEl(part("ztt-copy"));
    const hiddenIdle = !(await steady(copyShown, "the copy button"));
    const page = gBrowser.selectedBrowser.getBoundingClientRect();
    await actions.hoverMove(page, part("ztt-text").getBoundingClientRect());
    const shownOverText = await holds(copyShown);
    await actions.hoverMove(part("ztt-text").getBoundingClientRect(), part("ztt-copy").getBoundingClientRect());
    const shownOverButton = await holds(() => copyShown() && part("ztt-copy").matches(":hover"));
    // Headless Zen has a clipboard of its own; a headful one writes the system's.
    let copied = "skipped: headful";
    if (!C.headful) {
      Cc["@mozilla.org/widget/clipboardhelper;1"].getService(Ci.nsIClipboardHelper).copyString("before");
      await actions.clickAt(...centreOf(part("ztt-copy").getBoundingClientRect()));
      await holds(() => clipboard() !== "before");
      copied = clipboard();
    }
    // Zen floats the field a moment after the click focuses it; leaving before that would race its opening.
    await actions.clickAt(...centreOf(part("ztt-text").getBoundingClientRect()));
    const clickOnTextOpensPalette = await holds(paletteOpen, 5000);
    await leaveField();
    // Zen confirms the copy with a toast over the strip's right end for 3 s.
    await waitFor(() => !doc.getElementById("zen-toast-container")?.childElementCount, "Zen's toast gone", 6000);
    return { hiddenIdle, shownOverText, shownOverButton, clipboard: copied, clickOnTextOpensPalette };
  },

  // Zen's copy button gone (it creates it after startup, so attach cannot check it): the label's copy button logs one
  // console error naming it, however often it is clicked.
  async copy_missing() {
    await open(hostPage());
    const doc = mainWindow.document;
    const button = doc.getElementById("zen-copy-url-button");
    const mark = consoleMark();
    button.id = "ztt-broken-zen-copy-url-button";
    try {
      for (let i = 0; i < 2; i++) {
        doc.querySelector("#ztt-host .ztt-copy").click();
      }
      await sleep(300);
    } finally {
      button.id = "zen-copy-url-button";
    }
    const lines = consoleSince(mark);
    const errors = missingLine(lines, "#zen-copy-url-button");
    return { errors, consoleExpected: errors === 1 ? lines : [] };
  },

  // In the idle field with the label shown: the site-data button and a permission prompt's anchor (dismissed, as a
  // prompt is after a click elsewhere).
  async idle_buttons() {
    await open(hostPage());
    await settledHost();
    const doc = mainWindow.document;
    const site = doc.getElementById("zen-site-data-icon-button");
    const siteData = {
      visible: shownWithLabel(site),
      panelAnchored: await anchoredTo("zen-site-data-icon-button", "zen-unified-site-data-panel"),
    };
    const withAnchor = async read => {
      const notification = mainWindow.PopupNotifications.show(gBrowser.selectedBrowser, "geolocation", "ztt", "geo-notification-icon",
        null, null, { dismissed: true });
      try {
        const icon = doc.getElementById("geo-notification-icon");
        await holds(() => shownEl(icon));
        return await read(icon);
      } finally {
        notification.remove();
      }
    };
    const anchorTone = {};
    const permissionAnchor = await withAnchor(async icon => {
      const r = await steady(() => icon.getBoundingClientRect().toJSON(), "the anchor");
      anchorTone.light = iconColour(icon);
      return { visible: shownWithLabel(icon), w: round(r.width), h: round(r.height) };
    });
    await open(hostPage("www.ztt.test", "/solid?c=3366cc"));
    await settledHost();
    anchorTone.dark = await withAnchor(async icon => iconColour(icon));
    return { "zen-site-data-icon-button": siteData, permissionAnchor, anchorTone };
  },

  // Zen's zoom button shows only off the default zoom, right of the copy slot, and the label stays centred.
  async zoom_visible() {
    await open(hostPage());
    await parkMouse(); // seen without the pointer over the strip, while the copy button beside it is hidden
    const doc = mainWindow.document;
    const zoom = doc.getElementById("urlbar-zoom-button");
    try {
      await actions.setZoom(1);
      const zoom100 = shownEl(zoom);
      await actions.setZoom(1.5);
      const { centreOffset } = await settledHost();
      const [z, copy] = [zoom, doc.querySelector("#ztt-host .ztt-copy")].map(el => el?.getBoundingClientRect());
      const besideCopy = !!copy && z.left >= copy.right - 0.5 && Math.abs(centreOf(z)[1] - centreOf(copy)[1]) <= 1;
      return { zoom100, zoom150: (shownEl(zoom) && hitEl(zoom) && besideCopy) || { shown: shownEl(zoom), hit: hitEl(zoom), zoom: z?.toJSON(), copy: copy?.toJSON() ?? null }, centreOffset };
    } finally {
      await actions.setZoom(1);
    }
  },

  // A 64-character host on a 400px card.
  async narrow_card() {
    const h = await narrowHost(400);
    return { cardW: h.cardW, clearLeft: h.clearLeft, clearRight: h.clearRight, shiftedBeforeCut: h.shiftedBeforeCut, endVisible: h.endVisible };
  },

  async narrow_zoom() {
    const h = await narrowHost(400, 1.5);
    return { cardW: h.cardW, clearRight: h.clearRight, zoomVisible: h.zoomVisible, zoomBesideCopy: h.zoomBesideCopy };
  },

  // On a card that fits exactly the placeholder's pill and the clearances around the field, the pill keeps its full
  // width: the empty field's label has no icon slots.
  async narrow_placeholder() {
    const width = mainWindow.outerWidth;
    await parkMouse();
    await open("about:blank");
    const host = mainWindow.document.getElementById("ztt-host");
    const text = host.querySelector(".ztt-text");
    const pill = () => steady(() => text.getBoundingClientRect().toJSON(), "the pill");
    return withCleanup(
      async () => {
        const full = await pill();
        const style = mainWindow.getComputedStyle(text);
        const [left, right] = ["--ztt-start", "--ztt-end"].map(name => parseFloat(host.style.getPropertyValue(name)));
        await actions.setCardWidth(Math.ceil(left + right + full.width + parseFloat(style.marginLeft) + parseFloat(style.marginRight)));
        const narrow = await pill();
        const { left: lefts, right: rights } = sideItems();
        return {
          fullWidth: Math.abs(narrow.width - full.width) <= 0.5 || { full: round(full.width), narrow: round(narrow.width) },
          clearLeft: round(narrow.left - Math.max(...lefts.map(el => el.getBoundingClientRect().right))),
          clearRight: round(Math.min(...rights.map(el => el.getBoundingClientRect().left)) - narrow.right),
        };
      },
      () => restoreWidth(width)
    );
  },

  // Tab A selected in the focused synced window moves A's document there; the main window, left with Zen's snapshot,
  // keeps the colour and the host label; focus back moves the document back.
  async sync_swap() {
    const keep = mainTabs();
    let log;
    return withCleanup(async () => {
      const { a, a1 } = await syncedPair();
      log = swapLog();
      const inner = a.linkedBrowser.innerWindowID;
      const into1 = await swapTo(1, a1, log);
      const from0 = log.events.find(e => e.win === 0 && e.strip);
      await sleep(1500);
      const later = stripOf(mainWindow);
      const label = actions.host();
      const n = log.events.length;
      const into0 = await swapTo(0, a, log);
      const from1 = log.events.slice(n).find(e => e.win === 1 && e.strip);
      // Zen's sync id: a tab and its copies in the other windows share it.
      const selectedId = w => windows()[w].gBrowser.selectedTab.id;
      return {
        sameTabId: selectedId(0) === selectedId(1),
        swapSeen: !!from0,
        sameInnerWindowId: into1.inner === inner,
        focusedWin: into1.strip.bg,
        snapshotWin: from0?.strip.bg ?? null,
        snapshotAfter1500ms: later.bg,
        snapshotLabel: label.shown ? label.text : null,
        afterFocusBack: { win0: into0.strip.bg, win1: from1?.strip.bg ?? null },
      };
    }, () => log?.end(), () => closeOthers(keep));
  },

  // Window 1 receives A's document and then selects B, a page of another host opened from A there; the main window
  // takes A's document back and closes B, which Zen's sync closes in window 1 too: window 1, inactive, returns to A
  // without a swap, showing Zen's snapshot of A. Its strip shows A's colour and its label A's host.
  async swap_close_background() {
    const keep = mainTabs();
    let log;
    return withCleanup(async () => {
      const { w1, a, a1 } = await syncedPair();
      log = swapLog();
      await swapTo(1, a1, log);
      const url = hostPage("a.ztt.test", "/solid?c=f6f8fa");
      const b1 = (w1.gBrowser.selectedTab = w1.gBrowser.addTrustedTab(url, { ownerTab: a1 }));
      await loadedIn(b1.linkedBrowser, url);
      await expectStrip(coloured(LIGHT), "B shown in window 1", 5000, w1);
      await actions.focusWindow(0);
      gBrowser.selectedTab = a;
      await waitFor(() => a1.linkedBrowser.currentURI.spec === "about:blank" && isLoaded(a.linkedBrowser, page("/solid?c=3366cc")),
        "A's document back in the main window");
      const b = await waitFor(() => gBrowser.tabs.find(t => t.id === b1.id), "B's copy in the main window");
      gBrowser.removeTab(b, { animate: false });
      await waitFor(() => !b1.isConnected && w1.gBrowser.selectedTab === a1, "window 1 back on A");
      const panel = a1.linkedBrowser.closest(".browserSidebarContainer");
      const shown = await holds(() => panel.matches(".deck-selected"), 3000);
      await sleep(QUIET_MS);
      return {
        snapshot: a1.linkedBrowser.currentURI.spec === "about:blank" && shown,
        strip: stripOf(w1).bg,
        label: w1.document.querySelector("#ztt-host .ztt-text").textContent,
      };
    }, () => log?.end(), () => closeOthers(keep));
  },

  // Window 1's copy of A holds a green page of its own (another host) when A's document moves into it; the swap leaves
  // that page in the main window's browser until Zen loads about:blank there, delayed here by 600 ms, and meanwhile the
  // page turns purple and its report reaches the experiment. The main window shows blue and A's label at every read
  // from the swap (the first in the swap event's microtask) until 600 ms after the about:blank.
  async swap_into_loaded_copy() {
    const keep = mainTabs();
    let log, a, loadURI;
    let blankAt = Infinity;
    let purpleAt = Infinity;
    // The experiment's calls, as Firefox's extension activity log sees them: logged in the parent right before the
    // experiment runs the call.
    const calls = ({ type, name, data }) => {
      if (type === "api_call" && name === "zenTintedToolbar.report" && JSON.stringify(data.args[1]) === "[170,51,170]") {
        purpleAt = Math.min(purpleAt, performance.now());
      }
    };
    const blank = {
      onLocationChange(browser, webProgress, request, location) {
        if (browser === a?.linkedBrowser && webProgress.isTopLevel && location.spec === "about:blank") {
          blankAt = Math.min(blankAt, performance.now());
        }
      },
    };
    return withCleanup(
      async () => {
        let a1;
        ({ a, a1 } = await syncedPair());
        const own = hostPage("a.ztt.test", "/solid?c=33aa55");
        loadIn(a1.linkedBrowser, own);
        await loadedIn(a1.linkedBrowser, own);
        const label = mainWindow.document.querySelector("#ztt-host .ztt-text");
        const labelBefore = label.textContent;
        // Zen loads about:blank into the giving browser right after the swap: hold that load back.
        const giving = a.linkedBrowser;
        loadURI = giving.loadURI;
        giving.loadURI = function (uri, params) {
          if (uri.spec === "about:blank") {
            mainWindow.setTimeout(() => loadURI.call(this, uri, params), 600);
          } else {
            loadURI.call(this, uri, params);
          }
        };
        log = swapLog();
        gBrowser.addTabsProgressListener(blank);
        ExtensionActivityLog.addListener(ADDON_ID, calls);
        await swapTo(1, a1, log);
        const from0 = log.events.find(e => e.win === 0 && e.strip);
        // The copy's page, in the giving browser until Zen's placeholder, turns purple and reports.
        await inContent(
          `content.document.documentElement.style.background = "#aa33aa";
           content.dispatchEvent(new content.Event("resize"));`,
          giving
        );
        const reads = [{ strip: from0.strip, label: from0.label }];
        while (performance.now() < Math.min(blankAt, from0.at + 3000) + 600) {
          reads.push({ strip: stripOf(mainWindow), label: label.textContent });
          await sleep(16);
        }
        const distinct = key => [...new Set(reads.map(r => JSON.stringify(r[key])))].map(v => JSON.parse(v));
        return {
          ownPageAtSwap: from0.uri === own,
          copyReported: purpleAt < blankAt,
          blankLoaded: blankAt < Infinity && giving.currentURI.spec === "about:blank",
          strips: distinct("strip"),
          labels: [...new Set([labelBefore, ...reads.map(r => r.label)])],
        };
      },
      () => {
        if (loadURI) {
          delete a.linkedBrowser.loadURI;
        }
      },
      () => gBrowser.removeTabsProgressListener(blank),
      () => ExtensionActivityLog.removeListener(ADDON_ID, calls),
      () => log?.end(),
      () => closeOthers(keep)
    );
  },

  // Window 1 receives A's document, gives it back (showing A's blue for the placeholder) and receives it again; then
  // A's browser there navigates to about:blank, a real navigation, not Zen's placeholder: window 1 falls back at once.
  async swap_receiver_blank() {
    const keep = mainTabs();
    let log, listener, w1;
    return withCleanup(
      async () => {
        let a, a1;
        ({ w1, a, a1 } = await syncedPair());
        log = swapLog();
        for (const [i, tab] of [[1, a1], [0, a], [1, a1]]) {
          await swapTo(i, tab, log);
          await expectStrip(coloured(BLUE), `the received page's blue in window ${i}`, 3000, windows()[i]);
        }
        const browser = a1.linkedBrowser;
        let at;
        listener = {
          onLocationChange(b, webProgress, request, location) {
            if (b === browser && webProgress.isTopLevel && location.spec === "about:blank") {
              at ??= performance.now();
            }
          },
        };
        w1.gBrowser.addTabsProgressListener(listener);
        loadIn(browser, "about:blank");
        await waitFor(() => at !== undefined, "about:blank in window 1");
        const seen = await pollStrip(s => s.fallback, 2000, w1);
        return { fallbackAfterLocationMs: seen ? Math.round(seen.at - at) : { strip: stripOf(w1) } };
      },
      () => listener && w1.gBrowser.removeTabsProgressListener(listener),
      () => log?.end(),
      () => closeOthers(keep)
    );
  },

  // A's browser in the main window holds Zen's placeholder after A's document moved away; about:blank is loaded into
  // it again (as Zen does), then a normal page, then about:blank for real.
  async swap_then_blank() {
    const keep = mainTabs();
    let log;
    let blue;
    // Every read of the main window's strip, fades included, from now until ms after the returned function is called:
    // true when all show blue, else the first other one.
    const watchKept = () => {
      let end = performance.now() + 20000;
      const seen = keptUntilFallback(blue, () => end);
      return async ms => {
        end = performance.now() + ms;
        const { other, fallbackAt } = await seen;
        return other ? other.strip : fallbackAt ? "fallback" : true;
      };
    };
    return withCleanup(async () => {
      const { a, a1 } = await syncedPair();
      blue = stripOf(mainWindow);
      log = swapLog();
      const browser = a.linkedBrowser;
      const onPlaceholder = watchKept();
      await swapTo(1, a1, log);
      if (browser.currentURI.spec !== "about:blank") {
        throw new Error(`no placeholder: ${browser.currentURI.spec}`);
      }
      const keptOnPlaceholder = await onPlaceholder(1200);
      const inner = browser.innerWindowID;
      const onReload = watchKept();
      loadIn(browser, "about:blank", Ci.nsIWebNavigation.LOAD_FLAGS_REPLACE_HISTORY);
      await waitFor(() => browser.innerWindowID !== inner && !browser.webProgress.isLoadingDocument, "about:blank loaded again");
      const keptAfterBlankReload = await onReload(1200);
      const red = page("/solid?c=cc3333");
      loadIn(browser, red);
      await loadedIn(browser, red);
      const afterNormalPage = (await stripWhen(coloured(RED))).bg;
      const real = watchLoad();
      let seen;
      try {
        loadIn(browser, "about:blank");
        seen = await pollStrip(s => s.fallback);
      } finally {
        real.end();
      }
      return {
        keptOnPlaceholder,
        keptAfterBlankReload,
        afterNormalPage,
        realBlankFallbackMs: seen && real.marks.location !== undefined
          ? Math.round(seen.at - real.marks.location)
          : { location: real.marks.location ?? null, strip: actions.strip() },
      };
    }, () => log?.end(), () => closeOthers(keep));
  },

  // In the synced window A navigates to a restricted domain (a remote page all the same, so Zen swaps it); the main
  // window, focused again, receives that document.
  async swap_restricted() {
    const keep = mainTabs();
    let log;
    return withCleanup(async () => {
      const { w1, a, a1 } = await syncedPair();
      log = swapLog();
      await swapTo(1, a1, log);
      const url = hostPage("r.ztt.test", "/solid?c=3366cc");
      loadIn(a1.linkedBrowser, url);
      await loadedIn(a1.linkedBrowser, url);
      await expectStrip(s => s.fallback, "the restricted page's fallback in the synced window", 2000, w1);
      const before = stripOf(mainWindow);
      if (!coloured(BLUE)(before)) {
        throw new Error(`the main window before the swap: ${JSON.stringify(before)}`);
      }
      const inner = a1.linkedBrowser.innerWindowID;
      const into0 = await swapTo(0, a, log);
      return { sameInnerWindowId: into0.inner === inner, fallbackAfterSwapMs: await afterSwap(into0, s => s.fallback) };
    }, () => log?.end(), () => closeOthers(keep));
  },

  // In the synced window A navigates to a PDF (no report); the main window, focused again, receives that document, gives
  // it back and receives it again at once. It keeps its colour at every read until 1 s after the last receipt: each
  // swap cancels the browser's timer, so the first receipt's timer does not survive the round trip.
  async swap_no_report() {
    const keep = mainTabs();
    let log;
    let watched;
    let stopped = false;
    return withCleanup(async () => {
      const { a, a1 } = await syncedPair();
      log = swapLog();
      await swapTo(1, a1, log);
      const url = page("/doc.pdf");
      loadIn(a1.linkedBrowser, url);
      await loadedIn(a1.linkedBrowser, url);
      const kept = stripOf(mainWindow);
      if (!coloured(BLUE)(kept)) {
        throw new Error(`the main window before the swap: ${JSON.stringify(kept)}`);
      }
      const first = await swapTo(0, a, log);
      let last = null;
      watched = keptUntilFallback(kept, () => (stopped ? -Infinity : (last ?? first).at + 3000), { strip: first.strip, at: first.stripAt });
      // A timer left from the first receipt would fall back 1 s after it: with a round trip of 200 ms or more, at most
      // 800 ms after the last receipt.
      await sleep(first.at + 200 - performance.now());
      await swapTo(1, a1, log);
      last = await swapTo(0, a, log);
      const seen = await watched;
      return {
        roundTripMs: Math.round(last.at - first.at),
        keptMs: keptSince(seen, last.at),
        fallbackAfterSwapMs: msSince(seen.fallbackAt, last.at),
      };
    }, () => {
      stopped = true;
      return watched;
    }, () => log?.end(), () => closeOthers(keep));
  },

  async private_window() {
    const seen = {};
    try {
      for (const [key, allowed] of [["denied", false], ["allowed", true]]) {
        const i = await actions.privateWindow(allowed);
        const win = windows()[i];
        try {
          const s = stripOf(win);
          const state = actions.cleanState(i);
          seen[key] = allowed ? { ztt: has(win, "ztt"), fallbackTone: s.fallback ? s.tone : s } : { clean: clean(state) || state };
        } finally {
          win.close();
          await waitFor(() => win.closed, "the private window closed");
        }
      }
      return seen;
    } finally {
      await setPrivateAllowed(false);
      await actions.focusWindow(0);
    }
  },

  // The add-on disabled with a synced window open: nothing of it is left in either window, nor in a window opened
  // after; then every window is resized and the scheme pref changed, which a resize observer or pref observer left
  // behind would answer.
  async disable_clean() {
    const keep = mainTabs();
    await shows("/solid?c=3366cc");
    return withCleanup(async () => {
      await actions.newSyncedWindow();
      const fieldListener = oneOrAll(windows().map(w => addonListeners(w.gURLBar.inputField)));
      await actions.disable();
      await actions.newSyncedWindow();
      const states = () => windows().map((w, i) => actions.cleanState(i));
      const before = states();
      for (const w of windows()) {
        w.resizeBy(-40, 0);
      }
      await sleep(300);
      for (const w of windows()) {
        w.resizeBy(40, 0);
      }
      setPref(SCHEME_PREF, 0);
      await sleep(300);
      setPref(SCHEME_PREF, 1);
      await sleep(300);
      const after = states();
      return {
        fieldListener,
        perWindow: oneOrAll(before),
        afterResize: JSON.stringify(after) === JSON.stringify(before) ? "unchanged" : { before, after },
      };
    }, () => closeOthers(keep), () => setAddon(true));
  },

  // Three synced windows, each showing a page of its own; the add-on disabled, then enabled again.
  async reenable_many() {
    const keep = mainTabs();
    const colours = [["3366cc", BLUE], ["cc3333", RED], ["f6f8fa", LIGHT]];
    return withCleanup(async () => {
      await actions.newSyncedWindow();
      await actions.newSyncedWindow();
      const wins = windows();
      for (const [i, [hex, colour]] of colours.entries()) {
        await tabIn(wins[i], page(`/solid?c=${hex}`), colour);
      }
      await actions.disable();
      const between = wins.map((w, i) => actions.cleanState(i));
      await actions.enable();
      const shown = [];
      for (const [i, [, colour]] of colours.entries()) {
        shown.push((await pollStrip(coloured(colour), 3000, wins[i]))?.value.bg ?? stripOf(wins[i]));
      }
      return {
        windows: wins.filter(w => has(w, "ztt")).length,
        cleanBetween: between.every(clean) || between,
        colours: shown,
        labels: oneOrAll(wins.map(w => w.document.querySelectorAll("#ztt-host").length)),
      };
    }, () => closeOthers(keep), () => setAddon(true));
  },

  // A window missing a node the label relies on, and one whose space colour variable is empty: one console error each,
  // and the window left alone; a restricted page logs nothing.
  async diagnostics() {
    const node = await actions.breakNode("identity-icon");
    const empty = await actions.emptySpaceVar();
    await actions.focusWindow(0);
    const mark = consoleMark();
    await open(hostPage("r.ztt.test", "/solid?c=3366cc"));
    await expectStrip(s => s.fallback, "the restricted page's fallback");
    await open("about:preferences");
    await sleep(500);
    const [nodeErrors, emptyErrors] = [missingLine(node.lines, "#identity-icon"), missingLine(empty.lines, "--zen-main-browser-background")];
    return {
      missingNode: { errors: nodeErrors, clean: node.clean },
      emptyVar: { errors: emptyErrors, clean: empty.clean },
      restrictedPageErrors: consoleSince(mark).length,
      consoleExpected: [...(nodeErrors === 1 ? node.lines : []), ...(emptyErrors === 1 ? empty.lines : [])],
    };
  },
};

async function separatorPixel() {
  const { strip } = actions.measureGeometry();
  return (await actions.pixels([[strip.x + strip.w / 2, strip.y + strip.h]]))[0];
}

async function run(name, arg) {
  if (Object.hasOwn(scenarios, name)) {
    C = arg;
    return scenarios[name]();
  }
  if (!Object.hasOwn(actions, name)) {
    throw new Error(`unknown scenario ${name}`);
  }
  return actions[name](arg);
}

const [name, arg, done] = arguments;
run(name, arg).then(done, e => done({ error: e + "\n" + e.stack }));
