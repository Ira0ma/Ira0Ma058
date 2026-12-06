#!/usr/bin/env node
'use strict';
// ② Amazon クリックの内訳（どの投稿・どの品か）と、リンク先の価格・在庫の点検
// 使い方:
//   node amazon_clicks.js --clicks data/links/amazon_clicks.csv [--map data/links/link_map.csv] [--expect 49] [--check] [--out out]
//   --clicks : アソシエイトの「商品別クリック」レポート（ASIN と クリック数 の列が必要）
//   --map    : ASIN → 投稿ID の対応表（列: asin, post_id, url）。無い所は「未確認」
//   --check  : 各商品ページを開いて価格・在庫を見る（つながらない時は「未確認」）
const fs = require('fs');
const path = require('path');
const L = require('./lib');

function arg(name, def) {
  const i = process.argv.indexOf(name);
  return i > 0 ? process.argv[i + 1] : def;
}

async function fetchPage(url, timeoutMs = 15000) {
  try {
    const res = await fetch(url, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': 'Mozilla/5.0 (link-check)', 'accept-language': 'ja-JP' },
      redirect: 'follow',
    });
    return { status: res.status, html: await res.text() };
  } catch {
    return { status: 0, html: null };
  }
}

async function main() {
  const clicksFile = arg('--clicks');
  if (!clicksFile) throw new Error('--clicks にクリックレポートのCSVを指定してください');
  const mapFile = arg('--map');
  const expect = arg('--expect') ? Number(arg('--expect')) : null;
  const out = path.resolve(__dirname, arg('--out', 'out'));
  const c = L.parseCsv(L.sliceFromHeader(fs.readFileSync(clicksFile, 'utf8'), 'asin'));
  const m = mapFile && fs.existsSync(mapFile) ? L.parseCsv(fs.readFileSync(mapFile, 'utf8')) : null;
  const { rows, total } = L.amazonBreakdown(c.records, c.header, m && m.records, m && m.header, path.basename(clicksFile));

  if (process.argv.includes('--check')) {
    let fails = 0;
    for (const r of rows) {
      if (!r.url) continue; // 商品の無い集計行（Other）は開かない
      const page = await fetchPage(r.url);
      Object.assign(r, L.judgeAmazonPage(page.html, page.status), { checked_at: new Date().toISOString() });
      fails = page.status === 0 ? fails + 1 : 0;
      if (fails >= 3) { console.error('3件続けてつながらないので点検を止めました（残りは未確認）'); break; }
      await new Promise((ok) => setTimeout(ok, 2000)); // 間隔をあけて開く
    }
  }
  for (const r of rows) for (const k of ['price_yen', 'stock', 'verdict', 'reason', 'checked_at']) if (r[k] == null) r[k] = k === 'reason' || k === 'checked_at' ? '' : L.UNVERIFIED;

  fs.mkdirSync(out, { recursive: true });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
  const header = ['asin', 'item_name', 'clicks', 'post_ids', 'url', 'price_yen', 'stock', 'verdict', 'reason', 'checked_at'];
  const csvPath = path.join(out, `amazon_clicks_${stamp}.csv`);
  fs.writeFileSync(csvPath, L.toCsv(header, rows));
  const totalNote = expect == null ? '' : total === expect ? `（実測${expect}件と一致）` : `（実測${expect}件と不一致：差 ${total - expect}件・要確認）`;
  const md = ['# Amazon クリック内訳と価格・在庫点検', '', `合計クリック: ${total}件${totalNote}`, '',
    '| ASIN | 商品名 | クリック | 投稿 | 価格(円) | 在庫 | 判定 | 理由 |', '|---|---|---|---|---|---|---|---|',
    ...rows.map((r) => `| ${r.asin} | ${r.item_name} | ${r.clicks} | ${r.post_ids} | ${r.price_yen} | ${r.stock} | ${r.verdict} | ${r.reason} |`)];
  fs.writeFileSync(csvPath.replace(/\.csv$/, '.md'), md.join('\n') + '\n');
  console.log(`内訳を書きました: ${csvPath}（${rows.length}品・合計${total}クリック${totalNote}）`);
  if (expect != null && total !== expect) process.exitCode = 3;
}

if (require.main === module) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
