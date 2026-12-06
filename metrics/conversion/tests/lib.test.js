'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');
const L = require('../lib');

test('CSV: 引用符・カンマ・BOM・改行', () => {
  const { header, records } = L.parseCsv('﻿日付,商品名,クリック数\r\n2026/12/01,"A, ""B""",1,234\n');
  assert.deepStrictEqual(header, ['日付', '商品名', 'クリック数']);
  assert.strictEqual(records[0]['商品名'], 'A, "B"');
});

test('数値: カンマ・空・ハイフンは null（未確認）', () => {
  assert.strictEqual(L.toCount('1,234'), 1234);
  assert.strictEqual(L.toCount(''), null);
  assert.strictEqual(L.toCount('－'), null);
  assert.strictEqual(L.toCount('abc'), null);
});

test('日付と週の始まり（月曜）', () => {
  assert.strictEqual(L.normDate('2026/12/6'), '2026-12-06');
  assert.strictEqual(L.normDate('20261206'), '2026-12-06');
  assert.strictEqual(L.normDate('合計'), null);
  assert.strictEqual(L.normDate('2026/02/30'), null);
  assert.strictEqual(L.weekStart('2026-12-06'), '2026-11-30'); // 日曜→前の月曜
  assert.strictEqual(L.weekStart('2026-12-07'), '2026-12-07'); // 月曜
});

test('台帳: 転換率・データの無い媒体は未確認・推測しない', () => {
  const rows = [
    ...L.importChannelCsv('日付,クリック数,注文数\n2026/12/07,10,1\n2026/12/08,30,1\n合計,40,2\n', 'rakuten', 'r.csv'),
    ...L.importChannelCsv('date,clicks\n2026-12-07,5\n', 'note', 'n.csv'), // 注文の列なし
  ];
  const led = L.buildWeeklyLedger(rows, ['rakuten', 'amazon', 'note']);
  const by = Object.fromEntries(led.map((r) => [r.channel, r]));
  assert.strictEqual(by.rakuten.clicks, 40);
  assert.strictEqual(by.rakuten.orders, 2);
  assert.strictEqual(by.rakuten.conversion_rate, '5.00%');
  assert.strictEqual(by.amazon.conversion_rate, '未確認');
  assert.strictEqual(by.amazon.note, 'データなし');
  assert.strictEqual(by.note.orders, '未確認');
  assert.strictEqual(by.note.conversion_rate, '未確認');
});

test('台帳: クリック0は割り算しない', () => {
  const led = L.buildWeeklyLedger([{ date: '2026-12-07', channel: 'amazon', clicks: 0, orders: 0, source: 'x' }], ['amazon']);
  assert.strictEqual(led[0].conversion_rate, '—');
});

test('列が見つからない時は推測せず、実際の列名を出して止まる', () => {
  assert.throws(() => L.importChannelCsv('期間,金額\n2026/12/07,100\n', 'rakuten', 'r.csv'), /実際の列名: 期間 \/ 金額/);
});

test('Amazon内訳: ASIN別合計・投稿の対応・対応なしは未確認', () => {
  const c = L.parseCsv('ASIN,商品名,クリック数\nB000000001,品A,30\nB000000002,品B,19\nB000000001,品A,0\n合計,,49\n');
  const m = L.parseCsv('asin,post_id\nB000000001,N12\n');
  const { rows, total } = L.amazonBreakdown(c.records, c.header, m.records, m.header, 'c.csv');
  assert.strictEqual(total, 49);
  assert.strictEqual(rows[0].post_ids, 'N12');
  assert.strictEqual(rows[1].post_ids, '未確認');
  assert.match(rows[1].url, /amazon\.co\.jp\/dp\/B000000002/);
});

test('ページ判定: 在庫切れ・404・接続不可・ボット確認', () => {
  assert.strictEqual(L.judgeAmazonPage('<span class="a-price-whole">1,980</span> 在庫あり', 200).verdict, 'OK');
  assert.strictEqual(L.judgeAmazonPage('<span class="a-price-whole">1,980</span>', 200).price_yen, 1980);
  assert.strictEqual(L.judgeAmazonPage('現在在庫切れです', 200).verdict, '要対応');
  assert.strictEqual(L.judgeAmazonPage('', 404).verdict, '要対応');
  assert.strictEqual(L.judgeAmazonPage(null, 0).verdict, '未確認');
  assert.strictEqual(L.judgeAmazonPage('Robot Check', 200).verdict, '未確認');
});

test('実行: 台帳スクリプトがデータ無しでも全媒体を未確認で出す', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-'));
  fs.mkdirSync(path.join(tmp, 'raw'));
  fs.writeFileSync(path.join(tmp, 'raw', 'amazon__r.csv'), '日付,クリック数,注文数\n2026/12/07,49,0\n');
  execFileSync('node', [path.join(__dirname, '..', 'weekly_ledger.js'), '--raw', path.join(tmp, 'raw'), '--out', path.join(tmp, 'out')]);
  const csv = fs.readFileSync(path.join(tmp, 'out', 'weekly_ledger.csv'), 'utf8');
  assert.match(csv, /2026-12-07,amazon,49,0,0\.00%/);
  assert.match(csv, /2026-12-07,rakuten,未確認,未確認,未確認/);
  assert.match(csv, /2026-12-07,note,未確認,未確認,未確認/);
});

test('実行: Amazon内訳が実測49件と合わない時は終了コード3で知らせる', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'conv-'));
  const f = path.join(tmp, 'c.csv');
  fs.writeFileSync(f, 'ASIN,クリック数\nB000000001,40\n');
  const r = spawnSync('node', [path.join(__dirname, '..', 'amazon_clicks.js'), '--clicks', f, '--expect', '49', '--out', path.join(tmp, 'out')]);
  assert.strictEqual(r.status, 3);
  assert.match(r.stdout.toString(), /不一致：差 -9件/);
});

test('楽天の期間別レポート形式（題名行・空行・日英2段の見出し）を読める', () => {
  const text = '﻿"期間別成果: 2026.11"\n\n発生日,成果報酬,クリック数,売上件数,売上金額\ndate,rewards,clicks,sales,amount\n2026-11-05,74,2,1,2490\n2026-11-15,289,75,2,11980\n';
  const rows = L.importChannelCsv(text, 'rakuten', 'r.csv');
  assert.strictEqual(rows.length, 2); // 英語の見出し行は飛ばす
  assert.deepStrictEqual(rows.map((r) => [r.clicks, r.orders]), [[2, 1], [75, 2]]); // 注文＝売上件数（売上金額ではない）
});

test('対応表の掲載先が空欄の品は「未確認」のまま', () => {
  const c = L.parseCsv('ASIN,クリック数\nB000000001,3\n');
  const m = L.parseCsv('asin,product_name,placement\nB000000001,"品A",""\n');
  const { rows } = L.amazonBreakdown(c.records, c.header, m.records, m.header, 'c.csv');
  assert.strictEqual(rows[0].post_ids, '未確認');
});

test('期間まとめ: 両方ある時だけ転換率、空欄は未確認', () => {
  const { records } = L.parseCsv('channel,period,clicks,orders,measured_at,source,note\namazon,2026-12累計,2,0,2026-12-03 09:33,台帳,\namazon,過去30日,49,,2026-12-03 09:33,台帳,\n');
  const p = L.buildPeriodSummary(records);
  assert.strictEqual(p[0].conversion_rate, '0.00%');
  assert.strictEqual(p[1].orders, '未確認');
  assert.strictEqual(p[1].conversion_rate, '未確認');
});

test('注文の結びつき: 確定・候補・追えないを数え、知らない状態は未確認', () => {
  const { records } = L.parseCsv('ordered_at,channel,item,amount_yen,status,candidates,source\na,rakuten,x,"2,490",確定,,s\nb,rakuten,y,100,候補,,s\nc,rakuten,z,1,追えない,,s\nd,rakuten,w,1,たぶん,,s\n');
  const { rows, count } = L.buildAttribution(records);
  assert.strictEqual(rows[0].amount_yen, 2490);
  assert.deepStrictEqual(count, { '確定': 1, '候補': 1, '追えない': 1, '未確認': 1 });
});

test('Amazon公式レポートの「Other」1行（商品別なし）も合計に入れる', () => {
  const c = L.parseCsv('日付,カテゴリー,商品名,ASIN,クリック数,注文済み商品\n12-06-2026,-,-,Other,94.0,6.0\n');
  const { rows, total } = L.amazonBreakdown(c.records, c.header, null, null, 'c.csv');
  assert.strictEqual(total, 94);
  assert.strictEqual(rows[0].asin, 'Other（商品別なし）');
  assert.strictEqual(rows[0].url, ''); // 開くページは無い
});
