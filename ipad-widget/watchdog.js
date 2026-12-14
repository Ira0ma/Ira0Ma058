#!/usr/bin/env node
// 止まり番犬（改善1、2026-12-04 統括の検収済み仕様）。
// アプリが読む2つの market.json（主経路 data-live と、サイト側）の更新時刻を調べ、
// 新しい方でも STALE_MIN 分より古ければ「止まり」と判断する。判断だけを JSON で出し、
// 生成の起動や Issue 作成は .github/workflows/watchdog.yml の側で行う。
// アプリは2つのうち新しい方を使う（index.html の market.json 読み込み）ので、判断も新しい方に合わせる。
// 追加（2026-12-14、C-57〜C-61）：予備が新鮮でもサイト側だけ SITE_STALE_MIN 分より古ければ
// 本番のみの停止として起動する。承認カード待ちで自動復旧が止まる経路への恒久対策で、
// 番犬は GitHub Actions 内で承認なしに pages.yml を起動できる。
"use strict";

const SOURCES = {
  backup: "https://raw.githubusercontent.com/Ira0ma/Ira0Ma058/data-live/market.json",
  site: "https://ira0ma.github.io/Ira0Ma058/market.json",
};
const STALE_MIN = 15;         // これより古ければ止まり（生成側の鮮度ゲートと同じ15分）
const SITE_STALE_MIN = 35;    // サイト側だけこれより古ければ本番のみの停止（自動復旧の本番判定と同じ35分）
const RESTART_GAP_MIN = 15;   // 起動は15分に1回まで
const ALERT_AFTER = 3;        // 3回起こしても戻らなければ Issue で知らせる

function parseUpdated(json) {
  if (!json || typeof json.updated !== "string") return null;
  const t = Date.parse(json.updated);
  return Number.isFinite(t) ? t : null;
}

// 判断の本体。now と各経路の更新時刻（ms、取れなければ null）、この実行中の状態から次の行動を決める。
// state = { restarts: 起こした回数, lastRestartAt: 最後に起こした時刻(ms) or null, alerted: 知らせ済みか }
function decide(now, times, state) {
  const known = Object.values(times).filter((t) => t != null);
  const newest = known.length ? Math.max(...known) : null;
  const ageMin = newest == null ? null : (now - newest) / 60000;
  const siteAgeMin = times.site == null ? null : (now - times.site) / 60000;
  const siteStale = siteAgeMin == null || siteAgeMin > SITE_STALE_MIN;
  const stale = ageMin == null || ageMin > STALE_MIN || siteStale;
  const out = { stale, ageMin: ageMin == null ? null : Math.round(ageMin * 10) / 10, siteAgeMin: siteAgeMin == null ? null : Math.round(siteAgeMin * 10) / 10, siteStale, restart: false, alert: false, recovered: false };
  if (!stale) {
    out.recovered = state.restarts > 0;
    return out;
  }
  const sinceLast = state.lastRestartAt == null ? Infinity : (now - state.lastRestartAt) / 60000;
  if (sinceLast >= RESTART_GAP_MIN) out.restart = true;
  if (state.restarts >= ALERT_AFTER && !state.alerted) out.alert = true;
  return out;
}

async function fetchUpdated(url) {
  try {
    const r = await fetch(url + "?t=" + Date.now(), { cache: "no-store", signal: AbortSignal.timeout(20000) });
    if (!r.ok) return { t: null, error: "HTTP " + r.status };
    return { t: parseUpdated(await r.json()), error: null };
  } catch (e) {
    return { t: null, error: String(e.message || e) };
  }
}

async function main() {
  const state = JSON.parse(process.env.WATCHDOG_STATE || '{"restarts":0,"lastRestartAt":null,"alerted":false}');
  const now = Date.now();
  const times = {};
  const detail = {};
  for (const [k, url] of Object.entries(SOURCES)) {
    const r = await fetchUpdated(url);
    times[k] = r.t;
    detail[k] = r.t == null ? "取得できず（" + r.error + "）" : new Date(r.t).toISOString();
  }
  const d = decide(now, times, state);
  process.stdout.write(JSON.stringify({ ...d, detail, checkedAt: new Date(now).toISOString() }) + "\n");
}

if (require.main === module) main();

module.exports = { SOURCES, STALE_MIN, SITE_STALE_MIN, RESTART_GAP_MIN, ALERT_AFTER, parseUpdated, decide };
