#!/usr/bin/env node
'use strict';
// ① 媒体別「クリック→注文」週次台帳
// 使い方: node weekly_ledger.js [--raw data/raw] [--out out]
// data/raw/<媒体>__<何でも>.csv を読む（例: rakuten__2026-12.csv, amazon__report.csv, note__dashboard.csv）
const fs = require('fs');
const path = require('path');
const L = require('./lib');

const CHANNELS = ['rakuten', 'amazon', 'note']; // データが無い媒体も「未確認」で必ず出す

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
}

function main() {
  const raw = path.resolve(__dirname, arg('--raw', 'data/raw'));
  const out = path.resolve(__dirname, arg('--out', 'out'));
  const files = fs.existsSync(raw) ? fs.readdirSync(raw).filter((f) => f.endsWith('.csv')).sort() : [];
  let rows = [];
  for (const f of files) {
    if (f === 'period_summary.csv' || f === 'order_attribution.csv') continue;
    const m = f.match(/^([a-z]+)__/);
    if (!m) { console.error(`飛ばしました（名前が「媒体__…csv」でない）: ${f}`); continue; }
    rows = rows.concat(L.importChannelCsv(fs.readFileSync(path.join(raw, f), 'utf8'), m[1], f));
  }
  const ledger = L.buildWeeklyLedger(rows, CHANNELS);
  fs.mkdirSync(out, { recursive: true });
  const header = ['week_start', 'channel', 'clicks', 'orders', 'conversion_rate', 'days', 'note', 'sources'];
  fs.writeFileSync(path.join(out, 'weekly_ledger.csv'), L.toCsv(header, ledger));
  const md = ['# 媒体別 クリック→注文 週次台帳', '', `作成: ${new Date().toISOString()}　読み込んだファイル: ${files.length}件`, '',
    '数字が無い所は推測せず「未確認」と出しています。', '',
    '| 週（月曜始まり） | 媒体 | クリック | 注文 | 転換率 | 日数 | メモ |', '|---|---|---|---|---|---|---|',
    ...ledger.map((r) => `| ${r.week_start} | ${r.channel} | ${r.clicks} | ${r.orders} | ${r.conversion_rate} | ${r.days} | ${r.note} |`)];
  const ps = path.join(raw, 'period_summary.csv');
  const period = fs.existsSync(ps) ? L.buildPeriodSummary(L.parseCsv(fs.readFileSync(ps, 'utf8')).records) : [];
  if (!ledger.length) md.push('| — | （データ未投入） | 未確認 | 未確認 | 未確認 | 0 | data/raw にレポートCSVを置いてください |');
  if (period.length) {
    md.push('', '## 期間まとめ（日別が無い媒体の実測値）', '',
      '| 媒体 | 期間 | クリック | 注文 | 転換率 | 実測日時 | 出典 | メモ |', '|---|---|---|---|---|---|---|---|',
      ...period.map((r) => `| ${r.channel} | ${r.period} | ${r.clicks} | ${r.orders} | ${r.conversion_rate} | ${r.measured_at} | ${r.source} | ${r.note} |`));
  }
  const ap = path.join(raw, 'order_attribution.csv');
  if (fs.existsSync(ap)) {
    const { rows: ar, count } = L.buildAttribution(L.parseCsv(fs.readFileSync(ap, 'utf8')).records);
    md.push('', '## 注文と投稿の結びつき', '',
      `確定 ${count['確定']}件・候補 ${count['候補']}件・追えない ${count['追えない']}件（全${ar.length}件）。「追えない」は計測の穴です。`, '',
      '| 注文日時 | 媒体 | 商品 | 売上(円) | 結びつき | 候補・理由 | 出典 |', '|---|---|---|---|---|---|---|',
      ...ar.map((r) => `| ${r.ordered_at} | ${r.channel} | ${r.item} | ${r.amount_yen} | ${r.status} | ${r.candidates} | ${r.source} |`));
  }
  const unv = [...ledger.filter((r) => r.conversion_rate === L.UNVERIFIED).map((r) => `${r.week_start}週 ${r.channel}`),
    ...period.filter((r) => r.conversion_rate === L.UNVERIFIED).map((r) => `${r.channel} ${r.period}`)];
  md.push('', `## 未確認のまま残る項目（${unv.length}件）`, '', ...(unv.length ? unv.map((u) => `- ${u}`) : ['- なし']));
  fs.writeFileSync(path.join(out, 'weekly_ledger.md'), md.join('\n') + '\n');
  console.log(`台帳を書きました: ${path.join(out, 'weekly_ledger.csv')}（${ledger.length}行）`);
}

if (require.main === module) {
  try { main(); } catch (e) { console.error(e.message); process.exit(1); }
}
