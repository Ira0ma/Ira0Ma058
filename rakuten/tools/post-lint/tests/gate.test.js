"use strict";
// 投稿前ゲートのテスト。合成の材料（tests/fixtures/gate）だけを使い、外部サイトへは接続しない。
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const G = require("../gate.js");
const { loadNgRules } = require("../lib.js");

const FIX = path.join(__dirname, "fixtures", "gate");
const read = (f) => fs.readFileSync(path.join(FIX, f), "utf-8");
const json = (f) => JSON.parse(read(f));
const NOW = Date.parse("2026-12-08T03:00:00.000Z"); // JST 12/8 12:00
const rules = loadNgRules();

// 正常な1件の材料。overrides で1か所ずつ崩して異常系を作る
function base(overrides = {}) {
  return {
    text: read("post-ok.txt"),
    channel: "room",
    meta: json("meta-ok.json"),
    ngRules: rules,
    priceJson: json("price-ok.json"),
    history: G.readJsonOrJsonl(path.join(FIX, "history.jsonl")),
    watchdog: json("watchdog-ok.json"),
    config: G.loadConfig(path.join(FIX, "config-test.json")),
    nowMs: NOW,
    ...overrides,
  };
}
function priceWith(patch) {
  const p = json("price-ok.json");
  Object.assign(p.results[0].result, patch);
  return p;
}
const checks = (r, level) => r.reasons.filter((x) => x.level === level).map((x) => x.check);

test("正常な商品情報 → PASS", () => {
  const r = G.evaluate(base());
  assert.deepEqual(r.reasons, []);
  assert.equal(r.verdict, G.PASS);
});

test("古い価格情報（確認から72時間超）→ BLOCK", () => {
  const r = G.evaluate(base({ priceJson: priceWith({ checkedAt: "2026-12-05T02:00:00.000Z" }) }));
  assert.equal(r.verdict, G.BLOCK);
  assert.ok(checks(r, G.BLOCK).includes(5));
});

test("価格確認から24〜72時間 → REVIEW", () => {
  const r = G.evaluate(base({ priceJson: priceWith({ checkedAt: "2026-12-07T01:00:00.000Z" }) }));
  assert.equal(r.verdict, G.REVIEW);
  assert.deepEqual(checks(r, G.REVIEW), [5]);
});

test("ASIN と URL の不一致 → BLOCK", () => {
  const text = "#PR 毎日使うマグ https://www.amazon.co.jp/dp/B0SAMPLE01 （ASIN：B0OTHER999）\nAmazonのアソシエイトとして、当サイトは適格販売により収入を得ています。";
  const r = G.evaluate(base({ text, channel: "x", meta: { ...json("meta-ok.json"), item_url: "https://www.amazon.co.jp/dp/B0SAMPLE01", stated_price_yen: null }, priceJson: null }));
  assert.equal(r.verdict, G.BLOCK);
  assert.ok(checks(r, G.BLOCK).includes(1));
});

test("価格と割引率の不一致 → BLOCK", () => {
  const text = read("post-ok.txt").replace("今の価格は 1,980円。", "通常 3,000円が 1,980円、50%OFF。");
  const meta = { ...json("meta-ok.json"), stated_list_price_yen: 3000, stated_discount_pct: 50 };
  const r = G.evaluate(base({ text, meta }));
  assert.equal(r.verdict, G.BLOCK);
  assert.ok(r.reasons.some((x) => x.check === 4 && x.level === G.BLOCK && /割引率が合いません/.test(x.message)));
});

test("投稿の価格と実測価格の不一致 → BLOCK", () => {
  const r = G.evaluate(base({ priceJson: priceWith({ current_price_yen: 2480 }) }));
  assert.equal(r.verdict, G.BLOCK);
  assert.ok(checks(r, G.BLOCK).includes(4));
});

test("在庫切れ（価格チェッカーの差異あり）→ BLOCK", () => {
  const r = G.evaluate(base({ priceJson: priceWith({ verdict: "差異あり", stock_status: "在庫なし", reasons: ["在庫：在庫なし"] }) }));
  assert.equal(r.verdict, G.BLOCK);
  assert.ok(checks(r, G.BLOCK).includes(6));
});

test("#PR・広告開示文なし → BLOCK", () => {
  const r1 = G.evaluate(base({ text: read("post-ok.txt").replace("#PR", "") }));
  assert.equal(r1.verdict, G.BLOCK);
  const text = "#PR マグ https://www.amazon.co.jp/dp/B0SAMPLE01";
  const r2 = G.evaluate(base({ text, channel: "x", meta: { ...json("meta-ok.json"), item_url: "https://www.amazon.co.jp/dp/B0SAMPLE01", stated_price_yen: null }, priceJson: null }));
  assert.equal(r2.verdict, G.BLOCK);
  assert.ok(r2.reasons.some((x) => x.level === G.BLOCK && /開示文/.test(x.message)));
});

test("許可されていないリンク先 → BLOCK（http・許可外ドメイン・未登録URL）", () => {
  const t = read("post-ok.txt");
  const http = G.evaluate(base({ text: t.replace("https://item.rakuten.co.jp/sample-shop/towel-01/", "http://item.rakuten.co.jp/sample-shop/towel-01/") }));
  assert.equal(http.verdict, G.BLOCK);
  const other = G.evaluate(base({ channel: "note", text: t + "\nhttps://example.com/towel" }));
  assert.equal(other.verdict, G.BLOCK);
  assert.ok(other.reasons.some((x) => x.check === 2 && /許可済みドメイン/.test(x.message)));
  const unreg = G.evaluate(base({ text: t + "\nhttps://item.rakuten.co.jp/other-shop/item/" }));
  assert.equal(unreg.verdict, G.BLOCK);
  assert.ok(unreg.reasons.some((x) => x.check === 2 && /登録済みURLの一覧にない/.test(x.message)));
});

test("campaignId・trackingId・postId なし → BLOCK", () => {
  for (const f of ["campaignId", "trackingId", "postId"]) {
    const meta = json("meta-ok.json");
    delete meta[f];
    const r = G.evaluate(base({ meta }));
    assert.equal(r.verdict, G.BLOCK, f);
    assert.ok(r.reasons.some((x) => x.check === 11 && x.message.startsWith(f)), f);
  }
  const bad = G.evaluate(base({ meta: { ...json("meta-ok.json"), postId: "R 01 01" } }));
  assert.equal(bad.verdict, G.BLOCK);
});

test("重複素材 → BLOCK（素材の識別子、または商品URL＋媒体）", () => {
  const r1 = G.evaluate(base({ meta: { ...json("meta-ok.json"), asset_id: "IMG-MUG-02" } }));
  assert.equal(r1.verdict, G.BLOCK);
  assert.ok(checks(r1, G.BLOCK).includes(12));
  // 同じ商品URLでも媒体が違えば重複ではない（履歴の R0091 は x）。x で出すと重複
  const r2 = G.evaluate(base({ channel: "x" }));
  assert.ok(r2.reasons.some((x) => x.check === 12 && x.level === G.BLOCK && /同じ商品URL/.test(x.message)));
});

test("媒体別の1日の上限に達していれば BLOCK、上限が未設定なら REVIEW", () => {
  const h = G.readJsonOrJsonl(path.join(FIX, "history.jsonl"));
  const today = [1, 2, 3].map((i) => ({ postId: `R09${i}`, channel: "room", item_url: `https://item.rakuten.co.jp/sample-shop/x${i}/`, asset_id: `A${i}`, date: "2026-12-08" }));
  const full = G.evaluate(base({ history: [...h, ...today] }));
  assert.ok(checks(full, G.BLOCK).includes(13));
  const cfg = G.loadConfig(path.join(FIX, "config-test.json"));
  const noLimit = G.evaluate(base({ config: { ...cfg, daily_limits: {} } }));
  assert.equal(noLimit.verdict, G.REVIEW);
  assert.deepEqual(checks(noLimit, G.REVIEW), [13]);
});

test("確かめられないものは PASS にしない（価格チェッカー・履歴・番犬・承認がない）→ REVIEW", () => {
  const r = G.evaluate(base({ priceJson: null, history: null, watchdog: null, meta: { ...json("meta-ok.json"), approval: "承認待ち" } }));
  assert.equal(r.verdict, G.REVIEW);
  for (const c of [3, 4, 12, 13, 14, 15]) assert.ok(checks(r, G.REVIEW).includes(c), `検査${c}`);
});

test("価格チェッカーの「要確認」「取得不可」は REVIEW", () => {
  const rv = G.evaluate(base({ priceJson: priceWith({ verdict: "要確認（在庫のみ取得不可）", reasons: ["在庫のみ取得不可"] }) }));
  assert.equal(rv.verdict, G.REVIEW);
  const fail = G.evaluate(base({ priceJson: priceWith({ verdict: "取得不可", current_price_yen: null, fail: { label: "ボットチェック" } }) }));
  assert.equal(fail.verdict, G.REVIEW);
});

test("番犬が止まりを判断していれば REVIEW", () => {
  const r = G.evaluate(base({ watchdog: { stale: true, ageMin: 42 } }));
  assert.equal(r.verdict, G.REVIEW);
  assert.deepEqual(checks(r, G.REVIEW), [15]);
});

test("セール・クーポンの期限：過ぎていれば BLOCK、期限内でも条件は REVIEW", () => {
  const t = read("post-ok.txt");
  const past = G.evaluate(base({ text: t + "\nクーポンは12/7 23:59まで" }));
  assert.ok(checks(past, G.BLOCK).includes(7));
  const future = G.evaluate(base({ text: t + "\nセールは12月11日まで" }));
  assert.equal(future.verdict, G.REVIEW);
  assert.deepEqual(checks(future, G.REVIEW), [7]);
});

test("期限の読み取り：年なしは判定時の年、半年以上前なら翌年", () => {
  const d = G.deadlinesInText("1/5まで", NOW);
  assert.equal(new Date(d[0].endMs).toISOString(), "2027-01-05T14:59:59.000Z");
  const d2 = G.deadlinesInText("〜12/10 20:00", NOW);
  assert.equal(new Date(d2[0].endMs).toISOString(), "2026-12-10T11:00:00.000Z");
});

test("楽天：商品名がページと合わなければ REVIEW", () => {
  const r = G.evaluate(base({ meta: { ...json("meta-ok.json"), item_name: "電気毛布" } }));
  assert.equal(r.verdict, G.REVIEW);
  assert.deepEqual(checks(r, G.REVIEW), [1]);
});

test("ASIN の取り出し", () => {
  assert.equal(G.asinFromUrl("https://www.amazon.co.jp/dp/B0SAMPLE01?tag=x-22"), "B0SAMPLE01");
  assert.equal(G.asinFromUrl("https://www.amazon.co.jp/gp/product/B0SAMPLE01/"), "B0SAMPLE01");
  assert.equal(G.asinFromUrl("https://amzn.to/3abc"), null);
  assert.deepEqual(G.asinsInText("ASIN：Ｂ０ＳＡＭＰＬＥ０１"), ["B0SAMPLE01"]);
});

test("コマンド：終了コード 0/1/2/3 と observe の記録（売上の数字を書かない）", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-"));
  const log = path.join(dir, "gate-results.jsonl");
  const run = (args) => spawnSync(process.execPath, [path.join(__dirname, "..", "gate.js"), ...args], { encoding: "utf-8" });
  const common = ["--channel", "room", "--meta", path.join(FIX, "meta-ok.json"), "--price", path.join(FIX, "price-ok.json"),
    "--history", path.join(FIX, "history.jsonl"), "--watchdog", path.join(FIX, "watchdog-ok.json"),
    "--config", path.join(FIX, "config-test.json"), "--log", log, "--now", "2026-12-08T03:00:00Z"];
  assert.equal(run([...common, path.join(FIX, "post-ok.txt")]).status, 0);

  const noPr = path.join(dir, "no-pr.txt");
  fs.writeFileSync(noPr, read("post-ok.txt").replace("#PR", ""));
  assert.equal(run([...common, noPr]).status, 2);

  const reviewArgs = common.filter((a, i) => a !== "--watchdog" && common[i - 1] !== "--watchdog");
  assert.equal(run([...reviewArgs, path.join(FIX, "post-ok.txt")]).status, 1);

  assert.equal(run(["--channel", "room"]).status, 3);
  assert.equal(run([...common, "--bogus", path.join(FIX, "post-ok.txt")]).status, 3);

  const lines = fs.readFileSync(log, "utf-8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.verdict), ["PASS", "BLOCK", "REVIEW"]);
  const rec = lines[0];
  for (const k of ["verdict", "reasons", "channel", "campaignId", "trackingId", "postId", "judged_at", "mode", "input"]) assert.ok(k in rec, k);
  assert.equal(rec.mode, "observe");
  assert.equal(rec.postId, "R0101");
  assert.equal(rec.judged_at, "2026-12-08T03:00:00.000Z");
  assert.doesNotMatch(JSON.stringify(lines), /売上|報酬|revenue|reward|sales/i);
});

test("既定の設定ファイル：鮮度は24/72時間、ROOM の上限は1日2件、他の媒体の上限と登録URLは未設定（REVIEW）", () => {
  const cfg = G.loadConfig();
  assert.deepEqual(cfg.freshness_hours, { review: 24, block: 72 });
  assert.equal(cfg.daily_limits.room, 2);
  for (const ch of ["x", "threads", "instagram", "pinterest", "note"]) assert.equal(cfg.daily_limits[ch], null, ch);
  assert.deepEqual(cfg.registered_url_prefixes, []);
  const r = G.evaluate(base({ config: cfg }));
  assert.equal(r.verdict, G.REVIEW);
  assert.deepEqual([...new Set(checks(r, G.REVIEW))], [2]);
  // ROOM：当日1件なら通る、2件で上限到達（BLOCK）
  const h = G.readJsonOrJsonl(path.join(FIX, "history.jsonl"));
  const room = (n) => Array.from({ length: n }, (_, i) => ({ postId: `R08${i}`, channel: "room", item_url: `https://item.rakuten.co.jp/sample-shop/y${i}/`, asset_id: `B${i}`, date: "2026-12-08" }));
  assert.ok(!checks(G.evaluate(base({ config: cfg, history: [...h, ...room(1)] })), G.BLOCK).includes(13));
  assert.ok(checks(G.evaluate(base({ config: cfg, history: [...h, ...room(2)] })), G.BLOCK).includes(13));
});
