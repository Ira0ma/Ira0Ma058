const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

// 金チャートの最新足が実際の値段から$1〜3ずれる件（2026-12-10〜12-11）の確認。
// 最新の足は「直近のずれ（スポット−先物）」で動かし、確定した足は今までどおり中央値で動かす。
const PY = String.raw`
import sys, json
sys.path.insert(0, sys.argv[1])
import analyze as a
H = 1700000000 - 1700000000 % 3600
# 1つ前の1時間はずれ -1、今の1時間でずれが -5 まで広がった（速い動き）
samples = [(H - 3600 + 60 * i, -1.0) for i in range(60)] + [(H + 60 * i, -1.0 - 4.0 * i / 20) for i in range(21)]
m1 = [[H - 120, 100.0, 100.0, 100.0, 100.0], [H + 1140, 100.0, 100.0, 100.0, 100.0], [H + 1200, 100.0, 100.0, 100.0, 100.0]]
h1 = [[H - 7200, 100.0, 100.0, 100.0, 100.0], [H - 3600, 100.0, 100.0, 100.0, 100.0], [H, 100.0, 100.0, 100.0, 100.0]]
d1 = [[H - 86400 * 2, 100.0, 100.0, 100.0, 100.0], [H - H % 86400, 100.0, 100.0, 100.0, 100.0]]
a.shift_by_gaps(m1, 60, samples)
a.shift_by_gaps(h1, 3600, samples)
a.shift_by_gaps(d1, 86400, samples)
print(json.dumps({"m1": [r[4] for r in m1], "h1": [r[4] for r in h1], "d1": [r[4] for r in d1]}))
`;

function run() {
  const r = spawnSync("python3", ["-c", PY, path.join(__dirname, "..")], { encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").pop());
}

test("金チャート：今できている最新の足は、直近のずれで動かす（中央値で遅れない）", () => {
  const { m1, h1 } = run();
  assert.equal(h1[2], 95, "今の1時間足 = 先物100 + 直近のずれ -5");
  assert.equal(m1[2], 95, "最新の1分足も同じ");
});

test("金チャート：同じ1時間の中の短い足は、1時間足と同じずれ（高値・安値がそろう）", () => {
  const { m1, h1 } = run();
  assert.equal(m1[1], h1[2], "同じ時間の2本目以降の1分足も、その1時間のずれを使う");
});

test("金チャート：確定した足と日足は、今までどおり中央値で動かす", () => {
  const { m1, h1, d1 } = run();
  assert.equal(h1[1], 99, "1つ前の1時間足は中央値 -1 のまま");
  assert.equal(m1[0], 99, "1つ前の時間の1分足も -1 のまま");
  assert.ok(d1[1] !== 95, "日足は直近のずれにしない");
});
