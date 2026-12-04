// 投稿前のルール点検（読み取り専用）。投稿文を受け取り、問題点の一覧を返すだけで、何も書き換えない。
// 点検する決まり（2026-12-04 統括の割り振り 23番・24番）：
//   1. #PR が入っている
//   2. NG表現（rakuten/knowledge/ng-expressions.md の表）を使っていない
//   3. 楽天ROOM には楽天市場のリンクだけ
//   4. Yahoo!ショッピングのリンクは SNS（X・Threads・Instagram・Pinterest）に載せない（note は可）
//   5. もしもアフィリエイトのリンクは note と Instagram だけ
//   6. Amazon のリンクがあれば、Amazon アソシエイトの開示文を全文で入れる
"use strict";

const fs = require("node:fs");
const path = require("node:path");

const CHANNELS = ["room", "x", "threads", "instagram", "pinterest", "note"];
const SNS = new Set(["x", "threads", "instagram", "pinterest"]);
const MOSHIMO_OK = new Set(["note", "instagram"]);

// Amazon アソシエイトの開示文（運営者名の部分は「当サイト」「私」などを許す）
const AMAZON_DISCLOSURE = /Amazonのアソシエイトとして、\s*[^、。\s]{1,30}\s*は適格販売により収入を得ています。/;
const AMAZON_DISCLOSURE_TEXT = "Amazonのアソシエイトとして、当サイトは適格販売により収入を得ています。";

// リンク先の種類を、ホスト名で決める
function linkKind(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return "unknown";
  }
  const is = (d) => host === d || host.endsWith("." + d);
  if (is("rakuten.co.jp") || is("r10.to")) return "rakuten";
  if (is("amazon.co.jp") || is("amazon.com") || is("amzn.to") || is("amzn.asia")) return "amazon";
  if (is("yahoo.co.jp")) return "yahoo";
  if (is("moshimo.com")) return "moshimo";
  return "other";
}

// 文中の URL を取り出す（日本語の文字・空白・かっこで区切り、末尾の句読点は外す）
function extractUrls(text) {
  const found = text.match(/https?:\/\/[!#-'*-;=?-Z\\^-z|~]+/g) || [];
  return found.map((u) => u.replace(/[、。,.!?！？]+$/u, ""));
}

// ng-expressions.md の表から、検査に使う語を作る。
// 「最安・業界No.1・日本一」→ 3語。「〇」は数字に読み替える。（ ）の中は人が確かめる条件として残す。
function parseNgTable(markdown) {
  const rules = [];
  for (const line of markdown.split("\n")) {
    const cells = line.split("|").map((c) => c.trim());
    if (cells.length < 4) continue;
    const expr = cells[1];
    const reason = cells[2];
    if (!expr || expr === "表現" || /^-+$/.test(expr)) continue;
    const note = (expr.match(/（([^）]*)）/) || [])[1] || "";
    const body = expr.replace(/（[^）]*）/g, "");
    for (const word of body.split("・").map((w) => w.trim()).filter(Boolean)) {
      if (word === "広告表記なし") continue; // #PR の点検でまとめて見る
      const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/〇/g, "[0-9０-９.]+");
      rules.push({ word, pattern: new RegExp(escaped), reason, note });
    }
  }
  return rules;
}

function loadNgRules(file) {
  const p = file || path.join(__dirname, "..", "..", "knowledge", "ng-expressions.md");
  return parseNgTable(fs.readFileSync(p, "utf-8"));
}

// 1件の投稿文を点検する。返り値：{ errors: [...], warnings: [...] }
function lintPost(text, channel, ngRules) {
  if (!CHANNELS.includes(channel)) {
    throw new Error(`媒体の名前が違います：${channel}（使えるのは ${CHANNELS.join(" / ")}）`);
  }
  const errors = [];
  const warnings = [];

  if (!/[#＃]PR(?![A-Za-z])/.test(text)) {
    errors.push("#PR が入っていません");
  }

  for (const r of ngRules || []) {
    const m = text.match(r.pattern);
    if (!m) continue;
    if (r.note) {
      warnings.push(`「${m[0]}」：${r.note}でないか確認してください（${r.reason}）`);
    } else {
      errors.push(`「${m[0]}」は使わない表現です（${r.reason}）`);
    }
  }

  const urls = extractUrls(text);
  const kinds = urls.map((u) => ({ url: u, kind: linkKind(u) }));

  if (channel === "room") {
    for (const { url, kind } of kinds) {
      if (kind !== "rakuten") errors.push(`ROOM には楽天市場のリンクだけを載せます：${url}`);
    }
  }
  if (SNS.has(channel)) {
    for (const { url, kind } of kinds) {
      if (kind === "yahoo") errors.push(`Yahoo!ショッピングのリンクは SNS に載せられません：${url}`);
    }
  }
  if (!MOSHIMO_OK.has(channel)) {
    for (const { url, kind } of kinds) {
      if (kind === "moshimo") errors.push(`もしもアフィリエイトのリンクは note と Instagram だけです：${url}`);
    }
  }
  if (kinds.some((k) => k.kind === "amazon") && !AMAZON_DISCLOSURE.test(text)) {
    errors.push(`Amazon のリンクがあるのに開示文の全文がありません（例：「${AMAZON_DISCLOSURE_TEXT}」）`);
  }
  for (const { url, kind } of kinds) {
    if (kind === "unknown") warnings.push(`リンクの形が読めません：${url}`);
  }

  return { errors, warnings, links: kinds };
}

module.exports = { CHANNELS, AMAZON_DISCLOSURE_TEXT, linkKind, extractUrls, parseNgTable, loadNgRules, lintPost };
