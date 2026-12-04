// 止まり番犬（改善1）の判断のテスト：正常・止まり・片方だけ古い・両方取れない・起動の間隔・知らせる条件。
const test = require("node:test");
const assert = require("node:assert/strict");
const W = require("../watchdog.js");

const MIN = 60000;
const now = Date.parse("2026-12-04T06:00:00Z");
const fresh = { restarts: 0, lastRestartAt: null, alerted: false };

test("更新時刻の読み取り：updated が無い・壊れていれば null", () => {
  assert.equal(W.parseUpdated({ updated: "2026-12-04T05:58:00Z" }), Date.parse("2026-12-04T05:58:00Z"));
  assert.equal(W.parseUpdated({}), null);
  assert.equal(W.parseUpdated({ updated: "きのう" }), null);
  assert.equal(W.parseUpdated(null), null);
});

test("正常：新しければ何もしない", () => {
  const d = W.decide(now, { backup: now - 3 * MIN, site: now - 4 * MIN }, fresh);
  assert.equal(d.stale, false);
  assert.equal(d.restart, false);
  assert.equal(d.alert, false);
  assert.equal(d.ageMin, 3);
});

test("片方だけ古くても、新しい方が新しければ止まりではない（アプリは新しい方を使う）", () => {
  const d = W.decide(now, { backup: now - 2 * MIN, site: now - 90 * MIN }, fresh);
  assert.equal(d.stale, false);
});

test("止まり：両方とも15分より古ければ起こす", () => {
  const d = W.decide(now, { backup: now - 20 * MIN, site: now - 30 * MIN }, fresh);
  assert.equal(d.stale, true);
  assert.equal(d.restart, true);
  assert.equal(d.ageMin, 20);
});

test("ちょうど15分はまだ止まりではない", () => {
  assert.equal(W.decide(now, { backup: now - 15 * MIN, site: null }, fresh).stale, false);
});

test("両方とも取れないときも止まり扱い", () => {
  const d = W.decide(now, { backup: null, site: null }, fresh);
  assert.equal(d.stale, true);
  assert.equal(d.ageMin, null);
  assert.equal(d.restart, true);
});

test("起動は15分に1回まで", () => {
  const st = { restarts: 1, lastRestartAt: now - 10 * MIN, alerted: false };
  assert.equal(W.decide(now, { backup: now - 40 * MIN, site: null }, st).restart, false);
  st.lastRestartAt = now - 15 * MIN;
  assert.equal(W.decide(now, { backup: now - 40 * MIN, site: null }, st).restart, true);
});

test("3回起こしても戻らなければ1回だけ知らせる", () => {
  const times = { backup: now - 60 * MIN, site: null };
  assert.equal(W.decide(now, times, { restarts: 2, lastRestartAt: now - 20 * MIN, alerted: false }).alert, false);
  assert.equal(W.decide(now, times, { restarts: 3, lastRestartAt: now - 20 * MIN, alerted: false }).alert, true);
  assert.equal(W.decide(now, times, { restarts: 4, lastRestartAt: now - 20 * MIN, alerted: true }).alert, false);
});

test("起こした後に新しくなれば「戻った」と分かる", () => {
  const d = W.decide(now, { backup: now - 1 * MIN, site: null }, { restarts: 2, lastRestartAt: now - 5 * MIN, alerted: false });
  assert.equal(d.stale, false);
  assert.equal(d.recovered, true);
});

test("見張る先はアプリが読む2つの market.json", () => {
  assert.match(W.SOURCES.backup, /raw\.githubusercontent\.com\/Ira0ma\/Ira0Ma058\/data-live\/market\.json$/);
  assert.match(W.SOURCES.site, /ira0ma\.github\.io\/Ira0Ma058\/market\.json$/);
});
