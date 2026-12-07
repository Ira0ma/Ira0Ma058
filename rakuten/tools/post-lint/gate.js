#!/usr/bin/env node
// 投稿前ゲート（H-08、observe 用の入口）。投稿1件を受け取り、PASS／REVIEW／BLOCK と理由の一覧を返す。
//   node gate.js --channel x --meta meta.json [--price price_check.json] [--history history.jsonl]
//                [--watchdog watchdog.json] [--config gate-config.json] [--log gate-results.jsonl] 投稿文.txt
// 終了コード：0＝PASS、1＝REVIEW、2＝BLOCK、3＝使い方・入力の誤り。
// 土台は post-lint（lib.js）と価格チェッカーの結果JSON。どちらの既存の動きも変えず、読んで合算するだけ。
// 確かめられなかったものは PASS にしない（REVIEW に回す）。投稿は止めない（observe）：判定を記録するだけ。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { CHANNELS, loadNgRules, lintPost, extractUrls, linkKind } = require("./lib.js");

const PASS = "PASS";
const REVIEW = "REVIEW";
const BLOCK = "BLOCK";
const EXIT = { PASS: 0, REVIEW: 1, BLOCK: 2 };
const APPROVED = "承認済み";
const ID_FIELDS = ["campaignId", "trackingId", "postId"];
const ID_FORMAT = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const JST_OFFSET_MS = 9 * 3600 * 1000;

// 価格チェッカーの判定（rakuten/tools/price-check/lib.js の VERDICT と同じ言葉）
const PC = { MATCH: "一致", DIFF: "差異あり", FAIL: "取得不可" };

const DEFAULT_CONFIG = {
  freshness_hours: { review: 24, block: 72 },
  daily_limits: {},
  registered_url_prefixes: [],
};

function loadConfig(file) {
  const p = file || path.join(__dirname, "gate-config.json");
  const raw = JSON.parse(fs.readFileSync(p, "utf-8"));
  return {
    freshness_hours: { ...DEFAULT_CONFIG.freshness_hours, ...(raw.freshness_hours || {}) },
    daily_limits: raw.daily_limits || {},
    registered_url_prefixes: raw.registered_url_prefixes || [],
  };
}

// --- 小さな道具 ---

function jstDate(ms) {
  return new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);
}

function toNumber(v) {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(String(v).replace(/[,，円¥￥%％\s]/g, "").normalize("NFKC"));
  return Number.isFinite(n) ? n : null;
}

// 照合用に商品名をそろえる（全角半角・大文字小文字・空白と記号の違いを無視）
function normName(s) {
  return String(s || "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "");
}

// Amazon の URL から ASIN を取り出す（/dp/、/gp/product/、/exec/obidos/ASIN/）。短縮リンクは null
function asinFromUrl(url) {
  const m = String(url).match(/\/(?:dp|gp\/product|exec\/obidos\/ASIN|gp\/aw\/d)\/([A-Z0-9]{10})(?=[/?#]|$)/i);
  return m ? m[1].toUpperCase() : null;
}

// 本文に書いた ASIN（「ASIN：B0XXXXXXXX」の形）
function asinsInText(text) {
  return [...String(text).normalize("NFKC").matchAll(/ASIN\s*[:：]?\s*([A-Z0-9]{10})\b/gi)].map((m) => m[1].toUpperCase());
}

// 本文の割引率表記（「20%OFF」「20％オフ」「20%引き」）
function discountsInText(text) {
  return [...String(text).normalize("NFKC").matchAll(/(\d{1,2}(?:\.\d)?)\s*%\s*(?:off|オフ|引き|割引)/gi)].map((m) => Number(m[1]));
}

// 本文の金額表記（「1,980円」「¥1,980」）
function yenInText(text) {
  const t = String(text).normalize("NFKC");
  const out = [];
  for (const m of t.matchAll(/¥\s*([0-9][0-9,]*)|([0-9][0-9,]*)\s*円/g)) out.push(Number((m[1] || m[2]).replace(/,/g, "")));
  return out;
}

// 本文に書いた期限（セール終了日・クーポン期限）。「12/10まで」「12月10日 23:59まで」「〜12/10」の形を拾う。
// 年は書かれていなければ判定時の年とし、判定時より半年以上前になる場合は翌年と読む。
function deadlinesInText(text, nowMs) {
  const t = String(text).normalize("NFKC");
  const nowYear = Number(jstDate(nowMs).slice(0, 4));
  const out = [];
  const re = /(?:(\d{4})[/年.-])?(\d{1,2})[/月.](\d{1,2})日?(?:\s*\([^)]*\))?\s*(?:(\d{1,2}):(\d{2}))?\s*(?:まで|迄|終了)|[〜~]\s*(?:(\d{4})[/年.-])?(\d{1,2})[/月.](\d{1,2})日?(?:\s*\([^)]*\))?\s*(?:(\d{1,2}):(\d{2}))?/g;
  for (const m of t.matchAll(re)) {
    const y = m[1] || m[6];
    const mo = Number(m[2] || m[7]);
    const d = Number(m[3] || m[8]);
    const hh = m[4] ?? m[9];
    const mm = m[5] ?? m[10];
    if (mo < 1 || mo > 12 || d < 1 || d > 31) continue;
    let year = y ? Number(y) : nowYear;
    // 時刻がなければ、その日の終わり（JST 23:59:59）まで有効と読む
    const endMs = (yy) => Date.UTC(yy, mo - 1, d, hh != null ? Number(hh) : 23, hh != null ? Number(mm) : 59, hh != null ? 0 : 59) - JST_OFFSET_MS;
    if (!y && endMs(year) < nowMs - 183 * 86400000) year += 1;
    out.push({ text: m[0].trim(), endMs: endMs(year) });
  }
  return out;
}

const SALE_WORDS = /セール|クーポン|タイムセール|期間限定|スーパーSALE|お買い物マラソン|SALE/i;
const EXPERIENCE_WORDS = /使ってみ|使ってる|使っている|使った|愛用|リピ|買ってよかった|試してみ|試した/;

// --- 入力の読み込み ---

function readJsonOrJsonl(file) {
  const text = fs.readFileSync(file, "utf-8").trim();
  if (!text) return [];
  if (text.startsWith("[")) return JSON.parse(text);
  if (text.startsWith("{") && !text.includes("\n")) return [JSON.parse(text)];
  if (text.startsWith("{")) return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  // CSV（見出し行つき、カンマ区切り、引用符なしの簡単な形）
  const [head, ...rows] = text.split(/\r?\n/).filter((l) => l.trim());
  const cols = head.split(",").map((c) => c.trim());
  return rows.map((r) => Object.fromEntries(r.split(",").map((v, i) => [cols[i], v.trim()])));
}

// 価格チェッカーの出力JSON（{ results: [{ target, result }] }）から、この投稿の行を探す
function findPriceResult(priceJson, meta) {
  if (!priceJson) return null;
  const rows = Array.isArray(priceJson) ? priceJson : priceJson.results || [];
  const byPost = rows.filter((r) => r.target && meta.postId && r.target.post_id === meta.postId);
  const byUrl = rows.filter((r) => r.target && meta.item_url && r.target.item_url === meta.item_url);
  const pick = byPost.find((r) => byUrl.includes(r)) || byUrl[0] || byPost[0] || null;
  return pick;
}

// --- 判定の本体 ---

// input = { text, channel, meta, ngRules, priceJson, history, watchdog, config, nowMs }
function evaluate(input) {
  const { text, channel, ngRules, priceJson, history, watchdog, config } = input;
  const meta = input.meta || {};
  const nowMs = input.nowMs ?? Date.now();
  const cfg = config || DEFAULT_CONFIG;
  const reasons = [];
  const add = (check, level, message) => reasons.push({ check, level, message });

  // 検査8・9・10（表現）：post-lint をそのまま使う。errors は BLOCK、warnings は REVIEW
  const lint = lintPost(text, channel, ngRules);
  for (const e of lint.errors) add("post-lint", BLOCK, e);
  for (const w of lint.warnings) add("post-lint", REVIEW, w);
  if (EXPERIENCE_WORDS.test(text)) add(10, REVIEW, "体験談の表現があります。実際に使った商品かどうかは人が確認してください");

  const urls = extractUrls(text);
  const links = urls.map((u) => ({ url: u, kind: linkKind(u) }));

  // 検査2：HTTPS・許可済みドメイン・登録済みURL
  for (const { url, kind } of links) {
    if (/^http:\/\//i.test(url)) add(2, BLOCK, `https でないリンクです：${url}`);
    if (kind === "other" || kind === "unknown") add(2, BLOCK, `許可済みドメインでないリンク先です：${url}`);
  }
  const prefixes = cfg.registered_url_prefixes || [];
  if (links.length && !prefixes.length) {
    add(2, REVIEW, "登録済みURLの一覧が設定にないため、リンク先の登録を確かめられません");
  } else {
    for (const { url } of links) {
      if (!prefixes.some((p) => url.startsWith(p))) add(2, BLOCK, `登録済みURLの一覧にないリンク先です：${url}`);
    }
  }

  // 検査1：商品の一致（Amazon は ASIN、楽天は商品名とリンク先）
  const amazonLinks = links.filter((l) => l.kind === "amazon");
  const urlAsins = [...new Set(amazonLinks.map((l) => asinFromUrl(l.url)).filter(Boolean))];
  const textAsins = [...new Set([...asinsInText(text), ...(meta.asin ? [String(meta.asin).toUpperCase()] : [])])];
  const allAsins = [...new Set([...urlAsins, ...textAsins])];
  if (allAsins.length > 1) add(1, BLOCK, `ASIN が食い違っています（${allAsins.join("／")}）`);
  if (amazonLinks.some((l) => !asinFromUrl(l.url)) && !textAsins.length) {
    add(1, REVIEW, "Amazon の短縮リンクなどで ASIN を読み取れず、商品の一致を確かめられません");
  }
  if (meta.item_url && urls.length && !urls.includes(meta.item_url)) {
    add(1, REVIEW, `メタ情報の商品URLが本文のリンクにありません：${meta.item_url}`);
  }

  // 価格チェッカーの結果（検査1・3・4・5・6）。対象は楽天の商品ページだけ
  const isRakutenItem = meta.item_url && linkKind(meta.item_url) === "rakuten";
  const pc = findPriceResult(priceJson, meta);
  const r = pc && pc.result;
  if (isRakutenItem && !r) {
    add(3, REVIEW, "価格チェッカーの結果がないため、商品ページ・価格・在庫を確かめられません");
  }
  if (r) {
    if (r.verdict === PC.DIFF) add(6, BLOCK, `価格チェッカー：差異あり（${(r.reasons || []).join("、") || "理由なし"}）`);
    else if (r.verdict === PC.FAIL) add(3, REVIEW, `価格チェッカー：取得不可（${(r.fail && (r.fail.label || r.fail.detail)) || "理由なし"}）`);
    else if (r.verdict !== PC.MATCH) add(6, REVIEW, `価格チェッカー：${r.verdict}（${(r.reasons || []).join("、")}）`);

    // 検査1（楽天）：本文に書いた商品名と、ページの商品名
    if (meta.item_name && r.page_item_name) {
      if (!normName(r.page_item_name).includes(normName(meta.item_name))) {
        add(1, REVIEW, `商品名が商品ページと一致しません（投稿「${meta.item_name}」／ページ「${r.page_item_name}」）`);
      }
    } else if (isRakutenItem) {
      add(1, REVIEW, "商品名の照合ができません（メタ情報の item_name かページの商品名がありません）");
    }

    // 検査5：価格確認日時の鮮度
    const checkedMs = Date.parse(r.checkedAt || "");
    if (!Number.isFinite(checkedMs)) {
      add(5, REVIEW, "価格チェッカーの確認時刻が読めません");
    } else {
      const ageH = (nowMs - checkedMs) / 3600000;
      const h = cfg.freshness_hours;
      if (ageH > h.block) add(5, BLOCK, `価格の確認から ${ageH.toFixed(1)} 時間たっています（${h.block}時間超）`);
      else if (ageH > h.review) add(5, REVIEW, `価格の確認から ${ageH.toFixed(1)} 時間たっています（${h.review}時間超）`);
    }
  }

  // 検査4：価格・通常価格・割引率の整合性
  const statedPrice = toNumber(meta.stated_price_yen);
  const statedList = toNumber(meta.stated_list_price_yen);
  const statedDisc = toNumber(meta.stated_discount_pct);
  const bodyDiscs = discountsInText(text);
  const bodyYen = yenInText(text);
  if (statedPrice !== null && bodyYen.length && !bodyYen.includes(statedPrice)) {
    add(4, BLOCK, `メタ情報の価格 ${statedPrice}円が本文の金額表記（${bodyYen.join("／")}円）にありません`);
  }
  if (statedDisc !== null && bodyDiscs.length && !bodyDiscs.includes(statedDisc)) {
    add(4, BLOCK, `メタ情報の割引率 ${statedDisc}% と本文の割引率（${bodyDiscs.join("／")}%）が食い違っています`);
  }
  if (statedDisc === null && bodyDiscs.length) {
    add(4, REVIEW, `本文に割引率（${bodyDiscs.join("／")}%）がありますが、メタ情報に割引率がなく照合できません`);
  }
  if (statedPrice === null && bodyYen.length) {
    add(4, REVIEW, "本文に金額がありますが、メタ情報に価格がなく照合できません");
  }
  if (statedPrice !== null && statedList !== null && statedDisc !== null && statedList > 0) {
    const calc = ((statedList - statedPrice) / statedList) * 100;
    if (Math.abs(calc - statedDisc) >= 1) {
      add(4, BLOCK, `割引率が合いません（${statedList}円→${statedPrice}円は ${calc.toFixed(1)}%、表記は ${statedDisc}%）`);
    }
  }
  if (statedPrice !== null) {
    const actual = r ? toNumber(r.current_price_yen) : null;
    if (actual !== null && actual !== statedPrice) add(4, BLOCK, `投稿の価格 ${statedPrice}円と実測 ${actual}円が食い違っています`);
    if (actual === null) add(4, REVIEW, "実測価格がないため、投稿の価格を確かめられません");
  }
  if (statedList !== null) {
    const actualList = r ? toNumber(r.list_price_yen) : null;
    if (actualList === null) add(4, REVIEW, "通常価格をページから読めないため、通常価格の表記を確かめられません");
    else if (actualList !== statedList) add(4, BLOCK, `通常価格 ${statedList}円と実測 ${actualList}円が食い違っています`);
  }

  // 検査7：セール期間・クーポン期限
  for (const dl of deadlinesInText(text, nowMs)) {
    if (dl.endMs < nowMs) add(7, BLOCK, `本文の期限「${dl.text}」が過ぎています`);
  }
  if (SALE_WORDS.test(text)) add(7, REVIEW, "セール・クーポンの条件は人が確認してください");

  // 検査11：計測ID
  for (const f of ID_FIELDS) {
    const v = meta[f];
    if (v === undefined || v === null || String(v).trim() === "") add(11, BLOCK, `${f} がありません`);
    else if (!ID_FORMAT.test(String(v))) add(11, BLOCK, `${f} の形が正しくありません：${v}`);
  }

  // 検査12・13：履歴との照合（重複・媒体別の1日の上限）
  if (!history) {
    add(12, REVIEW, "投稿の履歴がないため、重複を確かめられません");
    add(13, REVIEW, "投稿の履歴がないため、媒体別の上限を確かめられません");
  } else {
    const others = history.filter((h) => !meta.postId || h.postId !== meta.postId);
    if (meta.asset_id && others.some((h) => h.asset_id && h.asset_id === meta.asset_id)) {
      add(12, BLOCK, `素材 ${meta.asset_id} は過去の投稿で使われています`);
    }
    if (meta.item_url && others.some((h) => h.item_url === meta.item_url && h.channel === channel)) {
      add(12, BLOCK, `同じ商品URLが同じ媒体（${channel}）で過去に投稿されています`);
    }
    if (!meta.asset_id) add(12, REVIEW, "素材の識別子（asset_id）がないため、素材の重複を確かめられません");
    const limit = cfg.daily_limits[channel];
    if (limit === undefined || limit === null) {
      add(13, REVIEW, `媒体 ${channel} の1日の上限が設定にありません`);
    } else {
      const today = jstDate(nowMs);
      const count = others.filter((h) => h.channel === channel && String(h.date || "").slice(0, 10) === today).length;
      if (count >= limit) add(13, BLOCK, `媒体 ${channel} の本日の投稿が上限（${limit}件）に達しています（${count}件）`);
    }
  }

  // 検査14：承認状態
  if (meta.approval !== APPROVED) add(14, REVIEW, `承認状態が「${APPROVED}」ではありません（${meta.approval || "なし"}）`);

  // 検査15：番犬の判断（ゲートでは鮮度を取りに行かない）
  if (!watchdog) add(15, REVIEW, "番犬の判断がないため、市場データの鮮度は未確認です");
  else if (watchdog.error) add(15, REVIEW, "番犬の判断がエラーです（未確認）");
  else if (watchdog.stale) add(15, REVIEW, `番犬が市場データの止まりを判断しています（古さ ${watchdog.ageMin ?? "不明"} 分）`);

  const verdict = reasons.some((x) => x.level === BLOCK) ? BLOCK : reasons.some((x) => x.level === REVIEW) ? REVIEW : PASS;
  return { verdict, reasons };
}

// observe の記録1行（売上・報酬の数字は入れない）
function logRecord(result, { channel, meta, text, postFile, nowMs, mode }) {
  return {
    verdict: result.verdict,
    reasons: result.reasons,
    channel,
    campaignId: meta.campaignId ?? null,
    trackingId: meta.trackingId ?? null,
    postId: meta.postId ?? null,
    judged_at: new Date(nowMs).toISOString(),
    mode,
    input: {
      post_file: postFile || null,
      text_sha256: crypto.createHash("sha256").update(text).digest("hex"),
      item_url: meta.item_url ?? null,
      asset_id: meta.asset_id ?? null,
    },
  };
}

// --- コマンド ---

const USAGE = `使い方：node gate.js --channel <${CHANNELS.join("|")}> --meta meta.json [オプション] 投稿文.txt
  --price <file>     価格チェッカーの出力JSON（任意）
  --history <file>   過去の投稿の履歴（JSONL・JSON配列・CSV、任意）
  --watchdog <file>  番犬の最新の判断JSON（任意）
  --config <file>    設定（既定：このフォルダの gate-config.json）
  --ng <file>        NG表（既定：rakuten/knowledge/ng-expressions.md）
  --log <file>       判定の記録先（既定：このフォルダの gate-results.jsonl）
  --no-log           記録しない
  --now <ISO時刻>    判定時刻を指定（テスト用）
終了コード：0＝PASS、1＝REVIEW、2＝BLOCK、3＝使い方・入力の誤り`;

function parseArgs(argv) {
  const o = { log: path.join(__dirname, "gate-results.jsonl"), mode: "observe" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`${a} の値がありません`);
      return argv[++i];
    };
    if (a === "--channel") o.channel = next();
    else if (a === "--meta") o.meta = next();
    else if (a === "--price") o.price = next();
    else if (a === "--history") o.history = next();
    else if (a === "--watchdog") o.watchdog = next();
    else if (a === "--config") o.config = next();
    else if (a === "--ng") o.ng = next();
    else if (a === "--log") o.log = next();
    else if (a === "--no-log") o.log = null;
    else if (a === "--now") o.now = next();
    else if (a === "-h" || a === "--help") o.help = true;
    else if (a.startsWith("--")) throw new Error(`知らないオプションです：${a}`);
    else if (o.post) throw new Error("投稿文のファイルは1件だけ指定してください");
    else o.post = a;
  }
  return o;
}

function main(argv) {
  const o = parseArgs(argv);
  if (o.help) { console.log(USAGE); return 0; }
  if (!o.channel || !o.meta || !o.post) throw new Error("--channel、--meta、投稿文のファイルが必要です");
  const nowMs = o.now ? Date.parse(o.now) : Date.now();
  if (!Number.isFinite(nowMs)) throw new Error(`--now の時刻が読めません：${o.now}`);

  const text = fs.readFileSync(o.post, "utf-8");
  const meta = JSON.parse(fs.readFileSync(o.meta, "utf-8"));
  const result = evaluate({
    text,
    channel: o.channel,
    meta,
    ngRules: loadNgRules(o.ng),
    priceJson: o.price ? JSON.parse(fs.readFileSync(o.price, "utf-8")) : null,
    history: o.history ? readJsonOrJsonl(o.history) : null,
    watchdog: o.watchdog ? JSON.parse(fs.readFileSync(o.watchdog, "utf-8").trim().split("\n").pop()) : null,
    config: loadConfig(o.config),
    nowMs,
  });

  console.log(`[${result.verdict}] ${o.post}（媒体：${o.channel}、postId：${meta.postId ?? "なし"}）`);
  for (const x of result.reasons) console.log(`  ${x.level === BLOCK ? "×" : "△"} [検査${x.check}] ${x.message}`);
  if (o.log) {
    fs.appendFileSync(o.log, JSON.stringify(logRecord(result, { channel: o.channel, meta, text, postFile: o.post, nowMs, mode: o.mode })) + "\n");
  }
  return EXIT[result.verdict];
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (e) {
    console.error(`${e.message}\n\n${USAGE}`);
    process.exitCode = 3;
  }
}

module.exports = {
  PASS, REVIEW, BLOCK, EXIT, DEFAULT_CONFIG, loadConfig, evaluate, logRecord, parseArgs, main,
  asinFromUrl, asinsInText, discountsInText, yenInText, deadlinesInText, readJsonOrJsonl, findPriceResult, jstDate,
};
