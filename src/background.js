"use strict";

const LOG = "zen-tinted-toolbar:";

// The answer comes once the experiment has the report, so the page knows it arrived.
browser.runtime.onMessage.addListener((message, sender) => {
  if (message?.type === "ztt-color" && sender.frameId === 0) {
    return browser.zenTintedToolbar.report(sender.documentId, message.color, message.dark);
  }
});

// A tab without the content script (a page it does not run on, or not loaded yet) has no receiving end: it reports
// on its own once it loads.
const sample = tabId =>
  browser.tabs.sendMessage(tabId, { type: "ztt-sample" }, { frameId: 0 }).catch(e => {
    if (!String(e?.message).includes("Receiving end does not exist")) {
      console.error(LOG, e);
    }
  });

browser.tabs.onActivated.addListener(({ tabId }) => sample(tabId));
browser.windows.onFocusChanged.addListener(windowId => {
  if (windowId !== browser.windows.WINDOW_ID_NONE) {
    browser.tabs.query({ active: true, windowId }).then(tabs => tabs.forEach(tab => sample(tab.id)));
  }
});
for (const event of [browser.webNavigation.onHistoryStateUpdated, browser.webNavigation.onReferenceFragmentUpdated]) {
  event.addListener(({ tabId, frameId }) => frameId === 0 && sample(tabId));
}

browser.tabs.query({}).then(tabs => tabs.forEach(tab => sample(tab.id)));
