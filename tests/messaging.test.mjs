import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = name => readFileSync(new URL(`../src/${name}`, import.meta.url), "utf8");
const MISSING = "Could not establish connection. Receiving end does not exist.";
const flush = () => new Promise(resolve => setImmediate(resolve));

// content.js with color.js, its page stubbed: sample(color, force) makes the next sample read color and runs it; each
// send waits until the test settles it.
function content() {
  const sends = [];
  const errors = [];
  const on = {};
  let idle = null;
  let now = 0;
  let color = null;
  const c = {
    browser: {
      runtime: {
        onMessage: { addListener: fn => (on.message = fn) },
        sendMessage: message => new Promise((resolve, reject) => sends.push({ message, resolve, reject })),
      },
    },
    document: { readyState: "loading", addEventListener: (type, fn) => (on[type] = fn) },
    addEventListener: (type, fn) => (on[type] = fn),
    matchMedia: () => ({ addEventListener() {} }),
    requestIdleCallback: fn => ((idle = fn), 1),
    setTimeout: () => assert.fail("a sample waited: samples here are 1 s apart"),
    performance: { now: () => now },
    console: { error: (...args) => errors.push(args) },
  };
  vm.runInNewContext(source("color.js") + source("content.js"), c);
  c.sampleTopEdge = () => ({ color, dark: false });
  return {
    sends,
    errors,
    sample(next, force = false) {
      color = next;
      now += 1000;
      if (force) {
        on.message({ type: "ztt-sample" });
      } else {
        on.resize();
      }
      const run = idle;
      idle = null;
      run();
    },
  };
}

const A = [51, 102, 204];
const B = [204, 51, 51];

test("a send that failed does not count: the same colour goes again", async () => {
  const page = content();
  page.sample(A);
  page.sends[0].reject(new Error(MISSING));
  await flush();
  page.sample(A);
  assert.equal(page.sends.length, 2);
});

test("an older send failing after a newer one arrived leaves the newer one counted", async () => {
  const page = content();
  page.sample(A);
  page.sample(B);
  page.sends[1].resolve();
  await flush();
  page.sends[0].reject(new Error(MISSING));
  await flush();
  page.sample(B);
  assert.equal(page.sends.length, 2);
});

test("a colour measured again while a newer send is pending goes again", async () => {
  const page = content();
  page.sample(A);
  page.sends[0].resolve();
  await flush();
  page.sample(B);
  page.sample(A);
  assert.equal(page.sends.length, 3);
  assert.deepEqual(Array.from(page.sends[2].message.color), A);
});

test("a content send's failure is logged with the prefix, unless no background listens yet", async () => {
  const page = content();
  page.sample(A);
  page.sends[0].reject(new Error(MISSING));
  page.sample(B, true);
  page.sends[1].reject(new Error("boom"));
  await flush();
  assert.equal(page.errors.length, 1);
  assert.equal(page.errors[0][0], "zen-tinted-toolbar:");
  assert.equal(page.errors[0][1].message, "boom");
});

function background({ report, sendMessage }) {
  const on = {};
  const errors = [];
  const event = name => ({ addListener: fn => (on[name] = fn) });
  const c = {
    browser: {
      runtime: { onMessage: event("message") },
      zenTintedToolbar: { report },
      tabs: { sendMessage, onActivated: event("activated"), query: () => Promise.resolve([]) },
      windows: { onFocusChanged: event("focus"), WINDOW_ID_NONE: -1 },
      webNavigation: { onHistoryStateUpdated: event("history"), onReferenceFragmentUpdated: event("fragment") },
    },
    console: { error: (...args) => errors.push(args) },
  };
  vm.runInNewContext(source("background.js"), c);
  return { on, errors };
}

test("the background answers a report once the experiment has it", async () => {
  let arrived;
  const { on } = background({ report: () => new Promise(resolve => (arrived = resolve)), sendMessage: () => Promise.resolve() });
  const reply = on.message({ type: "ztt-color", color: A, dark: true }, { frameId: 0, documentId: "doc" });
  assert.equal(typeof reply?.then, "function");
  let answered = false;
  reply.then(() => (answered = true));
  await flush();
  assert.equal(answered, false);
  arrived();
  await flush();
  assert.equal(answered, true);
});

test("a sample request's failure is logged with the prefix, unless the tab has no content script", async () => {
  const failures = [new Error(MISSING), new Error("boom")];
  const { on, errors } = background({ report: () => Promise.resolve(), sendMessage: () => Promise.reject(failures.shift()) });
  on.activated({ tabId: 1 });
  on.activated({ tabId: 2 });
  await flush();
  assert.equal(errors.length, 1);
  assert.equal(errors[0][0], "zen-tinted-toolbar:");
  assert.equal(errors[0][1].message, "boom");
});

// lookup stands in for ExtensionDocumentId.getInnerWindowIdForDocumentId, the first platform call of a report.
function experiment(lookup) {
  const errors = [];
  const c = {
    ExtensionAPI: class {},
    ChromeUtils: { importESModule: () => ({ ExtensionDocumentId: { getInnerWindowIdForDocumentId: lookup } }) },
    Services: {},
    Cu: { getGlobalForObject: () => ({}) },
    Ci: { nsIWebProgressListener: {} },
    console: { error: (...args) => errors.push(args) },
  };
  vm.runInNewContext(source("parent.js"), c);
  return { api: new c.zenTintedToolbar().getAPI().zenTintedToolbar, errors };
}

test("a report the experiment fails to take is rejected, and logged with the prefix", async () => {
  const boom = new Error("boom");
  const { api, errors } = experiment(() => {
    throw boom;
  });
  await assert.rejects(api.report("doc", A, true), boom);
  assert.deepEqual(errors, [["zen-tinted-toolbar:", boom]]);
});
