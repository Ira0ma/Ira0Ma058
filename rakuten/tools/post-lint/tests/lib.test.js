"use strict";
const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { linkKind, extractUrls, parseNgTable, loadNgRules, lintPost, AMAZON_DISCLOSURE_TEXT } = require("../lib.js");

const rules = loadNgRules();
const ok = (text, ch) => lintPost(text, ch, rules);

test("リンク先の種類をホスト名で分ける", () => {
  assert.equal(linkKind("https://item.rakuten.co.jp/shop/item/"), "rakuten");
  assert.equal(linkKind("https://hb.afl.rakuten.co.jp/ichiba/abc"), "rakuten");
  assert.equal(linkKind("https://a.r10.to/hXyZ"), "rakuten");
  assert.equal(linkKind("https://www.amazon.co.jp/dp/B000"), "amazon");
  assert.equal(linkKind("https://amzn.to/3abc"), "amazon");
  assert.equal(linkKind("https://store.shopping.yahoo.co.jp/shop/x.html"), "yahoo");
  assert.equal(linkKind("https://af.moshimo.com/af/c/click?a_id=1"), "moshimo");
  assert.equal(linkKind("https://note.com/x/n/abc"), "other");
  assert.equal(linkKind("https://notrakuten.co.jp.example.com/"), "other");
  assert.equal(linkKind("https://evilrakuten.co.jp/"), "other");
});

test("URL の取り出し（句読点や括弧を含めない）", () => {
  assert.deepEqual(extractUrls("これ→https://a.r10.to/x。次（https://amzn.to/y）"), ["https://a.r10.to/x", "https://amzn.to/y"]);
});

test("NG表の読み取り：語に分け、〇を数字に読み替え、条件付きは注意に回す", () => {
  const r = parseNgTable("| 表現 | 理由 | 言い換え例 |\n|---|---|---|\n| 最安・日本一 | 根拠 | x |\n| ポイント〇倍（時点なし） | 変動 | y |\n| 広告表記なし | ステマ | z |");
  assert.deepEqual(r.map((x) => x.word), ["最安", "日本一", "ポイント〇倍"]);
  assert.ok(r[2].pattern.test("ポイント10倍"));
  assert.equal(r[2].note, "時点なし");
});

test("合格する投稿", () => {
  const r = ok("冬の加湿器、つけ心地がさらっとしています。#PR https://a.r10.to/abc", "room");
  assert.deepEqual(r.errors, []);
});

test("#PR がないと NG（全角の＃も可）", () => {
  assert.ok(ok("おすすめです https://a.r10.to/abc", "room").errors.some((e) => e.includes("#PR")));
  assert.deepEqual(ok("＃PR おすすめ https://a.r10.to/abc", "room").errors, []);
  assert.ok(ok("#PRODUCT https://a.r10.to/abc", "room").errors.some((e) => e.includes("#PR")));
});

test("NG表現は NG、条件付きの表現は要確認", () => {
  const r = ok("#PR 最安でした https://a.r10.to/abc", "room");
  assert.ok(r.errors.some((e) => e.includes("最安")));
  const w = ok("#PR ポイント10倍 https://a.r10.to/abc", "room");
  assert.deepEqual(w.errors, []);
  assert.ok(w.warnings.some((e) => e.includes("ポイント10倍")));
});

test("ROOM は楽天リンクのみ", () => {
  const r = ok("#PR https://amzn.to/x " + AMAZON_DISCLOSURE_TEXT, "room");
  assert.ok(r.errors.some((e) => e.includes("ROOM")));
  assert.ok(ok("#PR https://note.com/x", "room").errors.some((e) => e.includes("ROOM")));
});

test("Yahoo!リンクは SNS 不可、note は可", () => {
  const y = "#PR https://store.shopping.yahoo.co.jp/s/i.html";
  for (const ch of ["x", "threads", "instagram", "pinterest"]) {
    assert.ok(ok(y, ch).errors.some((e) => e.includes("Yahoo")), ch);
  }
  assert.deepEqual(ok(y, "note").errors, []);
});

test("もしもリンクは note と Instagram のみ", () => {
  const m = "#PR https://af.moshimo.com/af/c/click?a_id=1";
  assert.deepEqual(ok(m, "note").errors, []);
  assert.deepEqual(ok(m, "instagram").errors, []);
  assert.ok(ok(m, "x").errors.some((e) => e.includes("もしも")));
  assert.ok(ok(m, "room").errors.some((e) => e.includes("もしも")));
});

test("Amazon リンクには開示文の全文が必要（運営者名は自由）", () => {
  assert.ok(ok("#PR https://amzn.to/x", "x").errors.some((e) => e.includes("開示文")));
  assert.ok(ok("#PR https://amzn.to/x Amazonのアソシエイトとして収入を得ています", "x").errors.some((e) => e.includes("開示文")));
  assert.deepEqual(ok("#PR https://amzn.to/x\n" + AMAZON_DISCLOSURE_TEXT, "x").errors, []);
  assert.deepEqual(ok("#PR https://amzn.to/x\nAmazonのアソシエイトとして、ira0ma048は適格販売により収入を得ています。", "note").errors, []);
});

test("知らない媒体名はエラーで止める", () => {
  assert.throws(() => lintPost("#PR", "facebook", rules));
});

test("コマンド：NG があれば終了コード 1、なければ 0", () => {
  const cli = path.join(__dirname, "..", "post_lint.js");
  const good = execFileSync("node", [cli, "--channel", "room"], { input: "#PR https://a.r10.to/a" }).toString();
  assert.match(good, /\[OK\]/);
  let code = 0;
  try {
    execFileSync("node", [cli, "--channel", "room"], { input: "最安 https://amzn.to/a", stdio: "pipe" });
  } catch (e) {
    code = e.status;
    assert.match(e.stdout.toString(), /\[NG\]/);
  }
  assert.equal(code, 1);
});
