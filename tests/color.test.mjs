import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const c = {};
vm.runInNewContext(readFileSync(new URL("../src/color.js", import.meta.url), "utf8"), c);
// Arrays made in the vm context have its Array.prototype: copy them before a strict comparison.
const same = (actual, expected) => assert.deepEqual(actual === null ? null : Array.from(actual), expected);

test("parseColor", () => {
  same(c.parseColor("rgb(51, 102, 204)"), [51, 102, 204, 1]);
  same(c.parseColor("rgba(0, 0, 0, 0.5)"), [0, 0, 0, 0.5]);
  same(c.parseColor("rgb(1 2 3 / 0.25)"), [1, 2, 3, 0.25]);
  assert.equal(c.parseColor("oklch(0.6 0.15 250)"), null); // no OffscreenCanvas in node
});
test("composite", () => {
  same(c.composite([[255, 255, 255, 0.8], [51, 102, 204, 1]], [0, 0, 0]), [214, 224, 245]);
  same(c.composite([], [255, 255, 255]), [255, 255, 255]);
  same(c.composite([[0, 0, 0, 0.5]], [255, 255, 255]), [128, 128, 128]);
});
test("vote", () => {
  same(c.vote([[1, 1, 1], [2, 2, 2], [2, 2, 2], [2, 2, 2], [1, 1, 1]]), [2, 2, 2]); // first is the minority, distinct arrays
  same(c.vote([[1, 1, 1], [2, 2, 2], null, [2, 2, 2], [1, 1, 1]]), [1, 1, 1]); // tie goes left
  same(c.vote([null, null, [3, 3, 3], null, null]), [3, 3, 3]);
  assert.equal(c.vote([null, null, null, null, null]), null);
});
test("isDark at the measured threshold", () => {
  assert.equal(c.isDark([160, 160, 160]), true);
  assert.equal(c.isDark([168, 168, 168]), false);
  assert.equal(c.isDark([251, 140, 0]), false);
  assert.equal(c.isDark([255, 102, 0]), true);
});
test("changed", () => {
  assert.equal(c.changed([10, 10, 10], [12, 12, 12]), false);
  assert.equal(c.changed([10, 10, 10], [13, 10, 10]), true);
  assert.equal(c.changed(null, null), false);
  assert.equal(c.changed(null, [0, 0, 0]), true);
});
