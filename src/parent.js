"use strict";
/* global ExtensionAPI, ChromeUtils, Services, Cc, Ci, Cu, WebExtensionPolicy */

// Every Zen node (as a selector), attribute and pref the add-on relies on outside toolbar.css.
const ZEN = {
  navBar: "#nav-bar",
  navBarContainer: "#zen-appcontent-navbar-container",
  urlbar: "#urlbar",
  identityBox: "#identity-box",
  backdrop: "#zen-browser-background",
  identityIcon: "#identity-icon", // its computed list-style-image is the page's identity icon
  inputBox: "#urlbar .urlbar-input-box", // the field's text box: the strip's free space between the items around it
  zoomButton: "#urlbar-zoom-button",
  // Created by Zen's site-data panel after startup, so attach cannot check it; popup and Little Zen windows lack it.
  copyButton: "#zen-copy-url-button",
  copyL10nId: "zen-urlbar-copy-url-button",
  spaceColor: "--zen-main-browser-background",
  schemePref: "zen.view.window.scheme", // 0 dark, 1 light, 2 system (Zen's default)
  hideToolbarPref: "zen.view.compact.hide-toolbar", // Compact Mode hides the toolbar too, not only the sidebar
  // Set by Zen's window sync on the tab whose window shows its contents: at a swap's EndSwapDocShells, on the receiving
  // tab and not on the giving one.
  contentsVisible: "_zenContentsVisible",
  urlbarBehavior: "zenUrlbarBehavior", // gURLBar getter: "float" opens the field as Zen's palette, also on a click
  // Set on #urlbar by Zen's palette while it is open, which marks the field invalid: "true" when it was valid before.
  hadProxyState: "had-proxystate",
  // Firefox's tab panels, async: a selected tab's panel is marked deck-selected, and the panels' selectedIndex set,
  // once its page is on screen. Zen also shows the panes of a split.
  panels: "#tabbrowser-tabpanels",
  shownPanel: ".deck-selected, [zen-split='true']",
};
// What the stylesheet and the label cannot work without: a window missing one is left untouched.
const REQUIRED = [ZEN.navBar, ZEN.navBarContainer, ZEN.urlbar, ZEN.identityBox, ZEN.backdrop, ZEN.identityIcon,
  ZEN.inputBox, ZEN.zoomButton, ZEN.panels];

const LOG = "zen-tinted-toolbar:";
const HOST = "ztt-host";
const HTML = "http://www.w3.org/1999/xhtml";
const STARTUP = "browser-delayed-startup-finished";
const FALLBACK = { color: null, dark: null };
const TIMEOUT_MS = 1000;
const { STATE_STOP, STATE_IS_NETWORK, STATE_IS_WINDOW, LOCATION_CHANGE_SAME_DOCUMENT } = Ci.nsIWebProgressListener;
const TOP_STOP = STATE_STOP | STATE_IS_NETWORK | STATE_IS_WINDOW;

const { ExtensionDocumentId } = ChromeUtils.importESModule("resource://gre/modules/ExtensionDocumentId.sys.mjs");
const { PrivateBrowsingUtils } = ChromeUtils.importESModule("resource://gre/modules/PrivateBrowsingUtils.sys.mjs");
const { setTimeout, clearTimeout } = ChromeUtils.importESModule("resource://gre/modules/Timer.sys.mjs");
// The experiment's sandbox has no WindowGlobalParent; the system global behind Services has.
const { WindowGlobalParent } = Cu.getGlobalForObject(Services);

let extension = null;
let sheetURI = null;
let sheet = null; // the preloaded toolbar.css; windows are attached only once it is ready
let observer = null;
let stopped = false;
const attached = new Map(); // window -> undo steps of what attach changed, last first
const store = new Map(); // inner window id -> { color: [r, g, b] | null, dark: boolean | null }
const shown = new WeakMap(); // browser -> what its window last showed for it
const timers = new WeakMap(); // browser -> { id, timer }, the fallback timer of its current document
// Browsers that gave their document to another window in a Zen window sync swap, until their next top-level page other
// than about:blank: what their window showed for them before the swap, { state, label }. Their window keeps showing it
// (Zen shows a snapshot of the page there) while the browser holds the receiving copy's own page and then Zen's
// about:blank placeholder; reports from that page are stored, not shown.
const swaps = new WeakMap();
const labels = new WeakMap(); // browser -> what its window's label last showed for it
const ended = new WeakMap(); // browser -> the history entry ID of its first load, once it ended before a page came

// Listeners, timers and API calls log their errors with the prefix, so a failure shows in the console.
function logged(fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (e) {
      console.error(LOG, e);
    }
  };
}

const scriptable = uri =>
  ["http", "https", "file"].includes(uri.scheme) && !WebExtensionPolicy.isRestrictedURI(uri);

// Zen's window scheme (ZenGradientGenerator isDarkMode): dark in private windows, by the pref, or by the system.
function scheme(win) {
  const pref = Services.prefs.getIntPref(ZEN.schemePref, 2);
  const dark =
    PrivateBrowsingUtils.isWindowPrivate(win) ||
    pref === 0 ||
    (pref === 2 && win.matchMedia("(prefers-color-scheme: dark)").matches);
  return dark ? "dark" : "light";
}

function updateScheme(win) {
  const root = win.document.documentElement;
  root.setAttribute("ztt-scheme", scheme(win));
  if (root.hasAttribute("ztt-fallback")) {
    root.setAttribute("ztt-tone", root.getAttribute("ztt-scheme"));
  }
}

function show(win, state) {
  const root = win.document.documentElement;
  if (state.color) {
    root.style.setProperty("--ztt-bg", `rgb(${state.color.join(" ")})`);
    root.setAttribute("ztt-tone", state.dark ? "dark" : "light");
    root.removeAttribute("ztt-fallback");
  } else {
    root.style.removeProperty("--ztt-bg");
    root.setAttribute("ztt-fallback", "");
    root.setAttribute("ztt-tone", root.getAttribute("ztt-scheme"));
  }
  shown.set(win.gBrowser.selectedBrowser, state);
}

// Firefox shows a selected tab's page frames after TabSelect, once it is ready: until then the strip stays with the
// page on screen.
function onScreen(win) {
  return win.gBrowser.selectedBrowser.closest(".browserSidebarContainer")?.matches(ZEN.shownPanel) ?? true;
}

function selectedIn(browser) {
  const win = browser.ownerDocument.defaultView; // ownerGlobal is undefined in the experiment sandbox
  return attached.has(win) && win.gBrowser.selectedBrowser === browser && onScreen(win) ? win : null;
}

// A browser that gave its document away keeps what its window showed for it.
function setState(browser, state) {
  if (swaps.has(browser)) {
    return;
  }
  shown.set(browser, state);
  const win = selectedIn(browser);
  if (win) {
    show(win, state);
  }
}

// A browser still on its initial about:blank that is loading a page content scripts run on: a restored lazy tab (its
// session history names the page) or a new tab's first load, in flight from its start in the parent (before the tab's
// first progress event) until it commits or ends.
function waitingForPage(browser) {
  const context = browser.browsingContext;
  if (!context?.currentWindowGlobal?.isInitialDocument) {
    return false;
  }
  const history = context.sessionHistory;
  if (history?.count) {
    return scriptable(history.getEntryAtIndex(history.index).URI);
  }
  const loading = firstLoad(browser);
  return !!loading && scriptable(loading.URI);
}

// The load in flight in a browser still on its initial about:blank, until it commits or ends.
function firstLoad(browser) {
  const context = browser.browsingContext;
  const loading = context?.currentWindowGlobal?.isInitialDocument && context.mostRecentLoadingSessionHistoryEntry;
  return loading && loading.ID !== ended.get(browser) ? loading : null;
}

// With nothing known the window keeps its colour, also while a new or restored tab waits for its first page.
function paint(win) {
  const browser = win.gBrowser.selectedBrowser;
  if (!onScreen(win)) {
    return;
  }
  if (swaps.has(browser)) {
    const { state } = swaps.get(browser);
    if (state) {
      show(win, state);
    }
    return;
  }
  const waiting = scriptable(browser.currentURI) || waitingForPage(browser);
  const state = store.get(browser.innerWindowID) ?? (waiting ? shown.get(browser) : FALLBACK);
  if (state) {
    show(win, state);
  }
}

function startTimer(browser) {
  const id = browser.innerWindowID;
  if (!id || swaps.has(browser) || !scriptable(browser.currentURI) || store.has(id) || timers.get(browser)?.id === id) {
    return;
  }
  cancelTimer(browser);
  const timer = setTimeout(
    logged(() => {
      timers.delete(browser);
      if (browser.innerWindowID === id && !store.has(id)) {
        setState(browser, FALLBACK);
      }
    }),
    TIMEOUT_MS
  );
  timers.set(browser, { id, timer });
}

function receive(documentId, color, dark) {
  const id = ExtensionDocumentId.getInnerWindowIdForDocumentId(documentId);
  if (!id) {
    return;
  }
  for (const known of store.keys()) {
    if (!WindowGlobalParent.getByInnerWindowId(known)) {
      store.delete(known);
    }
  }
  const state = { color, dark };
  store.set(id, state);
  const browser = WindowGlobalParent.getByInnerWindowId(id)?.browsingContext.top.embedderElement;
  if (browser?.innerWindowID === id) {
    setState(browser, state);
  }
}

// The stylesheet decides when the label shows: while the field is idle or floats as Zen's palette, with a host or with
// the field empty.
function createHost(doc) {
  // An icon takes the stylesheet's fill only through -moz-context-properties, which Firefox ignores in an add-on's
  // stylesheet: Firefox's own .urlbar-icon rule gives it.
  const image = name => {
    const el = doc.createXULElement("image");
    el.className = `urlbar-icon ${name}`;
    return el;
  };
  const text = doc.createElementNS(HTML, "span");
  text.className = "ztt-text";
  text.append(doc.createElementNS(HTML, "span")); // the host, isolated left to right in the right-to-left box
  const copy = image("ztt-copy");
  copy.setAttribute("role", "button");
  copy.setAttribute("data-l10n-id", ZEN.copyL10nId);
  let reported = false;
  copy.addEventListener(
    "click",
    logged(() => {
      const button = doc.querySelector(ZEN.copyButton);
      if (button) {
        button.click();
      } else if (!reported) {
        reported = true;
        console.error(LOG, "missing", [ZEN.copyButton]);
      }
    })
  );
  const host = doc.createElementNS(HTML, "div");
  host.id = HOST;
  host.append(image("ztt-identity"), text, copy);
  return host;
}

// The selected browser's host as the browser displays it (Gecko picks Unicode or punycode), without "www.", on http(s)
// pages. The identity icon follows the page's, read while the field shows the page's own address (Zen's icon is the
// edit state's otherwise). A browser that gave its document away keeps the label of the page whose snapshot its window
// shows, as Zen's field keeps its address.
function updateHost(win) {
  const doc = win.document;
  const browser = win.gBrowser.selectedBrowser;
  if (!onScreen(win)) {
    return;
  }
  const host = doc.getElementById(HOST);
  if (swaps.has(browser)) {
    const { label } = swaps.get(browser);
    if (label) {
      setLabel(host, label);
    }
    return;
  }
  const hostOf = uri => (["http", "https"].includes(uri.scheme) ? uri.displayHost.replace(/^www\./, "") : "");
  // A login prompt for another site puts that site's address in the field, also while a page loads: the label hides.
  const prompt = !!browser.currentAuthPromptURI;
  // While a page loads, Zen's field may show its address unconfirmed, without the identity, or still nothing: an
  // address entered in the field (as typed, until the next typing), a page opened in a new tab, a tab restored from the
  // session. The label shows its host at once. Firefox marks an entered address's load as started since the last
  // typing only once its document starts loading, a moment after the submit closed the palette.
  const typed = browser.userTypedValue;
  const context = browser.browsingContext;
  const submitted = browser.didStartLoadSinceLastUserTyping() || !browser.webProgress?.isLoadingDocument;
  // The page Zen's field shows empty: a blank page, unless a page that opened it may control it.
  const blank = win.isBlankPageURL(browser.currentURI.spec) && win.BrowserUIUtils.checkEmptyPageOrigin(browser);
  // Untyped: a new tab's by Firefox's own test, else the first load into a page Zen shows empty (a restored tab's).
  const loading = typed
    ? submitted && context?.mostRecentLoadingSessionHistoryEntry?.URI
    : (context?.sessionHistory?.count === 0 && context.nonWebControlledLoadingURI) ||
      (blank && firstLoad(browser)?.URI);
  const going = loading && !loading.equals(browser.currentURI) ? loading : null;
  // Zen's field unconfirmed with no typed text (a restored tab), but not merely marked so by Zen's palette, open over
  // the page's own address.
  const urlbar = doc.querySelector(ZEN.urlbar);
  const unconfirmed =
    !typed && urlbar.getAttribute("pageproxystate") === "invalid" && urlbar.getAttribute(ZEN.hadProxyState) !== "true";
  const label = {
    text: prompt ? "" : hostOf(going ?? browser.currentURI),
    pending: !prompt && (!!going || unconfirmed),
    empty: !prompt && !going && blank,
    icon:
      urlbar.getAttribute("pageproxystate") === "valid"
        ? win.getComputedStyle(doc.querySelector(ZEN.identityIcon)).listStyleImage
        : host.querySelector(".ztt-identity").style.listStyleImage,
  };
  setLabel(host, label);
  labels.set(browser, label);
}

function setLabel(host, { text, pending, empty, icon }) {
  host.toggleAttribute("data-pending", pending);
  host.setAttribute("data-host", text);
  host.toggleAttribute("data-empty", empty);
  host.querySelector(".ztt-text > span").textContent = text;
  host.querySelector(".ztt-identity").style.listStyleImage = icon;
}

// The label's grid keeps clear of the items around the field's text box (CSS spaces that box 8px from them) and of
// the zoom button, which the stylesheet puts after the label: zoomWidth is its layout width, as the observer gives
// it (its rect goes through Firefox's pulse on each zoom change, which starts at scale(0)).
function measure(win, zoomWidth) {
  const doc = win.document;
  if (doc.querySelector(ZEN.urlbar).getAttribute("zen-floating-urlbar") === "true") {
    return; // the text box is in Zen's palette; the label keeps its place in the strip
  }
  const strip = doc.querySelector(ZEN.navBar).getBoundingClientRect();
  const box = doc.querySelector(ZEN.inputBox).getBoundingClientRect();
  const host = doc.getElementById(HOST);
  const sides = [box.left - strip.left, strip.right - box.right];
  const [start, end] = host.matches(":dir(rtl)") ? sides.reverse() : sides;
  host.style.setProperty("--ztt-start", `${start}px`);
  host.style.setProperty("--ztt-end", `${end + zoomWidth}px`);
}

// Zen's own listeners run first, so the identity icon is Zen's by then.
function hostChanged(browser) {
  const win = selectedIn(browser);
  if (win) {
    updateHost(win);
  }
}

function cancelTimer(browser) {
  clearTimeout(timers.get(browser)?.timer);
  timers.delete(browser);
}

// Zen's window sync swapped this browser's document with one in another window (swapDocShells); the event comes for
// both browsers. The receiving one's document is as any other from now on: one that has not reported falls back 1 s
// from the swap. The giving one keeps what its window showed. Nothing is painted here: the receiving window is
// repainted by the TabSelect that swapBrowsersAndCloseOther's updateCurrentBrowser(true) fires.
function swapped(browser) {
  cancelTimer(browser);
  if (browser.ownerDocument.defaultView.gBrowser.getTabForBrowser(browser)?.[ZEN.contentsVisible]) {
    swaps.delete(browser);
    startTimer(browser);
  } else {
    swaps.set(browser, { state: shown.get(browser), label: labels.get(browser) });
  }
}

const progress = {
  onLocationChange: logged((browser, webProgress, request, location, flags) => {
    if (webProgress.isTopLevel && !(flags & LOCATION_CHANGE_SAME_DOCUMENT)) {
      // about:blank in a browser that gave its document away is Zen's placeholder, also when Zen loads it again; any
      // other page ends the swap.
      if (location.spec !== "about:blank") {
        swaps.delete(browser);
      }
      if (!scriptable(location)) {
        setState(browser, FALLBACK);
      }
    }
    hostChanged(browser);
  }),
  onSecurityChange: logged(hostChanged),
  onStateChange: logged((browser, webProgress, request, flags) => {
    if (webProgress.isTopLevel && (flags & TOP_STOP) === TOP_STOP) {
      const context = browser.browsingContext;
      if (context?.currentWindowGlobal?.isInitialDocument) {
        // The first load ended before a page came (stopped, or nothing to show): the tab no longer waits for it.
        ended.set(browser, context.mostRecentLoadingSessionHistoryEntry?.ID);
        const win = selectedIn(browser);
        if (win) {
          paint(win);
        }
      }
      startTimer(browser);
    }
  }),
};

function attach(win) {
  if (attached.has(win) || (PrivateBrowsingUtils.isWindowPrivate(win) && !extension.privateBrowsingAllowed)) {
    return;
  }
  const doc = win.document;
  const missing = REQUIRED.filter(selector => !doc.querySelector(selector));
  const backdrop = doc.querySelector(ZEN.backdrop);
  if (backdrop && !win.getComputedStyle(backdrop).getPropertyValue(ZEN.spaceColor).trim()) {
    missing.push(ZEN.spaceColor);
  }
  if (missing.length) {
    console.error(LOG, "missing", missing);
    return;
  }
  const { windowUtils, gBrowser } = win;
  const root = doc.documentElement;
  // Registered before the first change: a detach at any point, a throw below included, undoes what was done.
  const undo = [];
  attached.set(win, undo);
  const change = (apply, revert) => {
    apply();
    undo.push(revert);
  };
  try {
    change(
      () => windowUtils.addSheet(sheet, windowUtils.AUTHOR_SHEET),
      () => windowUtils.removeSheet(sheetURI, windowUtils.AUTHOR_SHEET)
    );
    change(
      () => root.setAttribute("ztt", ""),
      () => {
        for (const name of ["ztt", "ztt-scheme", "ztt-tone", "ztt-fallback", "ztt-instant", "ztt-hides-toolbar"]) {
          root.removeAttribute(name);
        }
        root.style.removeProperty("--ztt-bg");
      }
    );
    const navBar = doc.querySelector(ZEN.navBar);
    const host = createHost(doc);
    change(
      () => navBar.append(host),
      () => host.remove()
    );
    let zoomWidth = 0;
    const zoomButton = doc.querySelector(ZEN.zoomButton);
    const resize = new win.ResizeObserver(
      logged(entries => {
        const zoom = entries.find(entry => entry.target === zoomButton);
        if (zoom) {
          zoomWidth = zoom.borderBoxSize[0].inlineSize;
        }
        measure(win, zoomWidth);
      })
    );
    change(
      () => {
        resize.observe(doc.querySelector(ZEN.inputBox));
        resize.observe(zoomButton);
      },
      () => resize.disconnect()
    );
    const onScheme = logged(() => updateScheme(win));
    const media = win.matchMedia("(prefers-color-scheme: dark)");
    change(
      () => media.addEventListener("change", onScheme),
      () => media.removeEventListener("change", onScheme)
    );
    change(
      () => Services.prefs.addObserver(ZEN.schemePref, onScheme),
      () => Services.prefs.removeObserver(ZEN.schemePref, onScheme)
    );
    const onHideToolbar = logged(() =>
      root.toggleAttribute("ztt-hides-toolbar", Services.prefs.getBoolPref(ZEN.hideToolbarPref, false))
    );
    onHideToolbar();
    change(
      () => Services.prefs.addObserver(ZEN.hideToolbarPref, onHideToolbar),
      () => Services.prefs.removeObserver(ZEN.hideToolbarPref, onHideToolbar)
    );
    change(
      () => gBrowser.addTabsProgressListener(progress),
      () => {
        gBrowser.removeTabsProgressListener(progress);
        gBrowser.browsers.forEach(cancelTimer);
      }
    );
    // Capturing on the window: the event goes to the browser, and covers tabs opened later.
    const onSwap = logged(event => swapped(event.target));
    change(
      () => win.addEventListener("EndSwapDocShells", onSwap, true),
      () => win.removeEventListener("EndSwapDocShells", onSwap, true)
    );
    // Synchronous, in the switch's own frame; the background's resample request refines it later. A document that
    // loaded before attach, its STOP unseen, gets its timer now.
    const refresh = () => {
      paint(win);
      updateHost(win);
      if (!gBrowser.selectedBrowser.webProgress?.isLoadingDocument) {
        startTimer(gBrowser.selectedBrowser);
      }
    };
    // A switch shows the tab's colour at once, with its page (at TabSelect when the page is on screen then, else when
    // its panel shows); a new colour within the tab fades. ztt-instant holds the stylesheet's fade off while the
    // switch's style is flushed.
    const switched = logged(() => {
      root.setAttribute("ztt-instant", "");
      try {
        refresh();
        void win.getComputedStyle(navBar).backgroundColor;
      } finally {
        root.removeAttribute("ztt-instant");
      }
    });
    change(
      () => win.addEventListener("TabSelect", switched),
      () => win.removeEventListener("TabSelect", switched)
    );
    const panelShown = new win.MutationObserver(switched);
    change(
      () => panelShown.observe(doc.querySelector(ZEN.panels), { attributeFilter: ["selectedIndex"] }),
      () => panelShown.disconnect()
    );
    // The field shows another address than the page's (a login prompt for another site) or its own again, and returns
    // to the page's own address after an edit: the label and its identity icon follow.
    const onField = logged(() => updateHost(win));
    change(
      () => win.gURLBar.inputField.addEventListener("SetURI", onField),
      () => win.gURLBar.inputField.removeEventListener("SetURI", onField)
    );
    const proxyState = new win.MutationObserver(onField);
    change(
      () => proxyState.observe(doc.querySelector(ZEN.urlbar), { attributeFilter: ["pageproxystate", "open"] }),
      () => proxyState.disconnect()
    );
    // While the strip shows, a click on its field opens Zen's palette, as Arc's address opens its command bar: Zen
    // floats the field on a click only for "float", and opens it in place over the strip otherwise.
    const urlbar = win.gURLBar;
    const zenBehaviour = urlbar.__lookupGetter__(ZEN.urlbarBehavior);
    if (zenBehaviour) {
      change(
        () =>
          Object.defineProperty(urlbar, ZEN.urlbarBehavior, {
            configurable: true,
            get() {
              return win.getComputedStyle(navBar).getPropertyValue("--ztt-ink") ? "float" : zenBehaviour.call(this);
            },
          }),
        () => delete urlbar[ZEN.urlbarBehavior]
      );
    } else {
      console.error(LOG, "missing", [ZEN.urlbarBehavior]);
    }
    const onUnload = () => detach(win);
    change(
      () => win.addEventListener("unload", onUnload),
      () => win.removeEventListener("unload", onUnload)
    );
    updateScheme(win);
    refresh();
  } catch (e) {
    detach(win);
    throw e;
  }
}

function detach(win) {
  const undo = attached.get(win) ?? [];
  attached.delete(win);
  while (undo.length) {
    logged(undo.pop())();
  }
}

this.zenTintedToolbar = class extends ExtensionAPI {
  // The sheet is preloaded asynchronously: a synchronous load spins a nested event loop, which inside Zen's
  // delayed startup runs pending work out of order. Windows that finish delayed startup before the sheet is ready
  // are attached when it is.
  onStartup() {
    extension = this.extension;
    sheetURI = Services.io.newURI(extension.getURL("toolbar.css"));
    observer = logged(win => sheet && attach(win));
    Services.obs.addObserver(observer, STARTUP);
    const sss = Cc["@mozilla.org/content/style-sheet-service;1"].getService(Ci.nsIStyleSheetService);
    sss.preloadSheetAsync(sheetURI, sss.AUTHOR_SHEET).then(
      logged(preloaded => {
        if (stopped) {
          return;
        }
        sheet = preloaded;
        for (const win of Services.wm.getEnumerator("navigator:browser")) {
          if (win.gBrowserInit?.delayedStartupFinished) {
            logged(attach)(win);
          }
        }
      }),
      e => console.error(LOG, e)
    );
  }

  onShutdown(isAppShutdown) {
    if (isAppShutdown) {
      return;
    }
    stopped = true;
    Services.obs.removeObserver(observer, STARTUP);
    for (const win of [...attached.keys()]) {
      detach(win);
    }
  }

  getAPI() {
    return {
      zenTintedToolbar: {
        // Rejects when the report could not be taken, so the page sends it again.
        async report(documentId, color, dark) {
          try {
            receive(documentId, color, dark);
          } catch (e) {
            console.error(LOG, e);
            throw e;
          }
        },
      },
    };
  }
};
