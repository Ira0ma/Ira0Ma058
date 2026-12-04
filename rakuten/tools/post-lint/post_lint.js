#!/usr/bin/env node
// 投稿前のルール点検（コマンド）。投稿文のファイルを読み、決まりに合っているかを表示する。ファイルは書き換えない。
//   node post_lint.js --channel x 下書き.txt [下書き2.txt ...]
//   echo "本文" | node post_lint.js --channel room
// 問題が1つでもあれば終了コード 1、なければ 0。
"use strict";

const fs = require("node:fs");
const { CHANNELS, loadNgRules, lintPost } = require("./lib.js");

function usage() {
  console.error(`使い方：node post_lint.js --channel <${CHANNELS.join("|")}> [--ng ng-expressions.md] [ファイル...]`);
  console.error("ファイルを省くと、標準入力の本文を1件として点検します。");
}

function main(argv) {
  let channel = null;
  let ngFile = null;
  const files = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--channel") channel = argv[++i];
    else if (a === "--ng") ngFile = argv[++i];
    else if (a === "-h" || a === "--help") { usage(); return 0; }
    else files.push(a);
  }
  if (!channel) { usage(); return 2; }

  const rules = loadNgRules(ngFile);
  const inputs = files.length
    ? files.map((f) => ({ name: f, text: fs.readFileSync(f, "utf-8") }))
    : [{ name: "（標準入力）", text: fs.readFileSync(0, "utf-8") }];

  let bad = 0;
  for (const { name, text } of inputs) {
    const { errors, warnings } = lintPost(text, channel, rules);
    const mark = errors.length ? "NG" : warnings.length ? "要確認" : "OK";
    console.log(`[${mark}] ${name}（媒体：${channel}）`);
    for (const e of errors) console.log(`  × ${e}`);
    for (const w of warnings) console.log(`  △ ${w}`);
    if (errors.length) bad++;
  }
  console.log(`\n${inputs.length}件中 NG ${bad}件`);
  return bad ? 1 : 0;
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (e) {
  console.error(e.message);
  process.exitCode = 2;
}
