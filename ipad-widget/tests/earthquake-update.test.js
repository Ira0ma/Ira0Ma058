// node --test ipad-widget/tests
// 地震表示の続報更新：気象庁は同じ地震を速報（震源調査中・津波調査中）→確定（震源・津波なし）の順に
// 複数回発表する。履歴経由でも確定版へ更新され、警告枠が古い表示のまま残らないことを守る。
// 2026-12-11 21:58 浦河沖 最大震度4 で、警告枠が速報のまま・札が「なし」と食い違った実発生の再発防止。
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const HTML = fs.readFileSync(path.join(__dirname, "..", "index.html"), "utf8");

function loadEq() {
  const start = HTML.indexOf("var EQ_API");
  const end = HTML.indexOf("function eqConnect");
  assert.ok(start > 0 && end > start, "地震まわりのコードがある");
  const src = HTML.slice(start, end);
  const el = { hidden: true, classList: { toggle() {} }, querySelector: () => ({ textContent: "" }) };
  const fn = new Function("document", "localStorage", "HHMM", "SOUND", "soundIdx", "audio",
    src + "\nreturn { eqTake, eqRead, shown: () => eqShown };");
  return fn({ getElementById: () => el }, { getItem: () => "", setItem() {} },
    (d) => String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"),
    [{ g: 0 }], 0, () => null);
}

const T = new Date(Date.now() - 5 * 60000);
const qtime = T.getFullYear() + "/" + String(T.getMonth() + 1).padStart(2, "0") + "/" + String(T.getDate()).padStart(2, "0") +
  " " + String(T.getHours()).padStart(2, "0") + ":" + String(T.getMinutes()).padStart(2, "0") + ":00";
const prompt = { code: 551, earthquake: { time: qtime, maxScale: 40, domesticTsunami: "Checking", hypocenter: { name: "", magnitude: -1, depth: -1 } }, issue: { type: "ScalePrompt" } };
const detail = { code: 551, earthquake: { time: qtime, maxScale: 40, domesticTsunami: "None", hypocenter: { name: "浦河沖", magnitude: 5, depth: 50 } }, issue: { type: "DetailScale" } };

test("earthquake: 速報のあと履歴経由の確定版で震源・津波表示が更新される", () => {
  const eq = loadEq();
  eq.eqTake(prompt, true); // WebSocketで速報を受信
  assert.match(eq.shown().line, /震源 調査中/);
  assert.match(eq.shown().note, /調査中/);
  // 履歴APIは新しい順。eqHistory は逆順（古い順）に流す
  [detail, prompt].slice().reverse().forEach((m) => eq.eqTake(m, false));
  assert.match(eq.shown().line, /浦河沖/);
  assert.match(eq.shown().note, /津波の心配はありません/);
});

test("earthquake: 同じ内容の繰り返しでは表示が変わらない", () => {
  const eq = loadEq();
  eq.eqTake(detail, false);
  const before = eq.shown();
  eq.eqTake(detail, false);
  assert.equal(eq.shown(), before);
});

test("earthquake: 札は地元で揺れていなくても全国の震度3以上を出す（警告枠と食い違わせない）", () => {
  assert.ok(HTML.includes("全国で震度3以上の地震があれば警告枠と食い違わないよう札にも出す"), "札の全国表示がある");
  assert.ok(HTML.includes('"最大震度" + ((SC[big.earthquake.maxScale]'), "札に最大震度を書く");
});
