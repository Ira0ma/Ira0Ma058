'use strict';
// 成約率改善30件の計測基盤：共通処理（外部通信なし）

const UNVERIFIED = '未確認';

// ---- CSV ----
function parseCsv(text) {
  const rows = [];
  let row = [], cell = '', q = false;
  text = String(text).replace(/^﻿/, '');
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ',') { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); cell = '';
      if (row.some((v) => v !== '')) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((v) => v !== '')) rows.push(row);
  if (!rows.length) return { header: [], records: [] };
  const header = rows[0].map((h) => h.trim());
  const records = rows.slice(1).map((r) => Object.fromEntries(header.map((h, i) => [h, (r[i] ?? '').trim()])));
  return { header, records };
}

function toCsv(header, rows) {
  const esc = (v) => {
    const s = v == null ? '' : String(v);
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };
  return [header.join(','), ...rows.map((r) => header.map((h) => esc(r[h])).join(','))].join('\n') + '\n';
}

// ---- 列名の読み替え ----
// 各社レポートの正確な列名は未確認のため、候補を並べて最初に見つかった列を使う。
// 見つからない時は推測せずエラーにし、実際の列名を表示する（ALIASES に足して対応）。
const ALIASES = {
  date: ['date', '日付', '日', '成果発生日', '注文日', '集計日'],
  channel: ['channel', '媒体'],
  clicks: ['clicks', 'クリック数', 'クリック', 'click'],
  orders: ['orders', '注文数', '注文', '成果件数', '売上件数', 'sales', '発送済み商品数', '購入数', '件数'],
  asin: ['asin', 'ASIN'],
  item_name: ['item_name', 'product_name', '商品名', 'タイトル', '商品'],
  post_id: ['post_id', 'placement', '投稿ID', '投稿', '掲載先'],
  url: ['url', 'item_url', 'リンク先', 'URL'],
};

// レポートの上に題名・空行がある形式（楽天の期間別レポートなど）に対応：
// key の列名を含む最初の行を見出しとみなし、そこから下を返す。見つからなければそのまま返す。
function sliceFromHeader(text, key) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const want = ALIASES[key].map((a) => a.toLowerCase());
  const i = lines.findIndex((ln) => ln.split(',').some((c) => want.includes(c.replace(/"/g, '').trim().toLowerCase())));
  return i > 0 ? lines.slice(i).join('\n') : text;
}

function findColumn(header, key) {
  const want = ALIASES[key].map((a) => a.toLowerCase());
  for (const w of want) {
    const hit = header.find((h) => h.toLowerCase() === w);
    if (hit) return hit;
  }
  return null;
}

function requireColumns(header, keys, file) {
  const map = {};
  const missing = [];
  for (const k of keys) {
    const col = findColumn(header, k);
    if (col) map[k] = col; else missing.push(k);
  }
  if (missing.length) {
    throw new Error(`${file}: 列が見つかりません（${missing.join(', ')}）。実際の列名: ${header.join(' / ')}`);
  }
  return map;
}

// "1,234" "－" "" → 数値 / null（null＝未確認）
function toCount(v) {
  if (v == null) return null;
  const s = String(v).replace(/[,，\s円]/g, '');
  if (s === '' || /^[-－—]$/.test(s) || s === UNVERIFIED) return null;
  if (!/^\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

// "2026/12/06" "2026-12-06" "20261206" → "2026-12-06"
function normDate(v) {
  const s = String(v || '').trim();
  let m = s.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})/);
  if (!m) m = s.match(/^(\d{4})(\d{2})(\d{2})$/);
  if (!m) return null;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCMonth() !== +m[2] - 1) return null;
  return d.toISOString().slice(0, 10);
}

// 週の始まり（月曜）
function weekStart(isoDate) {
  const d = new Date(isoDate + 'T00:00:00Z');
  const dow = (d.getUTCDay() + 6) % 7;
  d.setUTCDate(d.getUTCDate() - dow);
  return d.toISOString().slice(0, 10);
}

// ---- ① 媒体別の週次「クリック→注文」台帳 ----
// rows: {date, channel, clicks|null, orders|null, source}
function buildWeeklyLedger(rows, channels) {
  const key = (w, c) => w + '|' + c;
  const agg = new Map();
  const weeks = new Set();
  for (const r of rows) {
    const w = weekStart(r.date);
    weeks.add(w);
    const k = key(w, r.channel);
    const a = agg.get(k) || { clicks: 0, orders: 0, clicksMissing: false, ordersMissing: false, days: 0, sources: new Set() };
    if (r.clicks == null) a.clicksMissing = true; else a.clicks += r.clicks;
    if (r.orders == null) a.ordersMissing = true; else a.orders += r.orders;
    a.days++;
    a.sources.add(r.source);
    agg.set(k, a);
  }
  const allChannels = [...new Set([...(channels || []), ...rows.map((r) => r.channel)])];
  const out = [];
  for (const w of [...weeks].sort()) {
    for (const c of allChannels) {
      const a = agg.get(key(w, c));
      if (!a) {
        out.push({ week_start: w, channel: c, clicks: UNVERIFIED, orders: UNVERIFIED, conversion_rate: UNVERIFIED, days: 0, note: 'データなし', sources: '' });
        continue;
      }
      const clicks = a.clicksMissing ? UNVERIFIED : a.clicks;
      const orders = a.ordersMissing ? UNVERIFIED : a.orders;
      let rate = UNVERIFIED, note = '';
      if (a.clicksMissing || a.ordersMissing) note = '一部の日が未確認';
      else if (a.clicks === 0) { rate = '—'; note = 'クリック0'; }
      else rate = (Math.round((a.orders / a.clicks) * 10000) / 100).toFixed(2) + '%';
      if (!note && a.days < 7) note = `レポートに行のある日: ${a.days}日（行の無い日は0か未確認）`;
      out.push({ week_start: w, channel: c, clicks, orders, conversion_rate: rate, days: a.days, note, sources: [...a.sources].join(' ') });
    }
  }
  return out;
}

// 取り込み：1ファイル＝1媒体。date・clicks・orders の列を読む（clicks/orders の片方が無い媒体は 未確認）
function importChannelCsv(text, channel, file) {
  const { header, records } = parseCsv(sliceFromHeader(text, 'date'));
  const map = requireColumns(header, ['date'], file);
  const cCol = findColumn(header, 'clicks');
  const oCol = findColumn(header, 'orders');
  if (!cCol && !oCol) throw new Error(`${file}: クリック数・注文数の列がどちらもありません。実際の列名: ${header.join(' / ')}`);
  const rows = [];
  for (const rec of records) {
    const date = normDate(rec[map.date]);
    if (!date) continue; // 合計行などは飛ばす
    rows.push({
      date,
      channel,
      clicks: cCol ? toCount(rec[cCol]) : null,
      orders: oCol ? toCount(rec[oCol]) : null,
      source: file,
    });
  }
  return rows;
}

// ---- 期間まとめ（日別が無い媒体の実測値：Amazonの月累計・30日、noteのダッシュボードなど） ----
// 列: channel, period, clicks, orders, measured_at, source, note（数字が空欄＝未確認）
function buildPeriodSummary(records) {
  return records.map((r) => {
    const clicks = toCount(r.clicks);
    const orders = toCount(r.orders);
    let rate = UNVERIFIED;
    if (clicks != null && orders != null) rate = clicks === 0 ? '—' : (Math.round((orders / clicks) * 10000) / 100).toFixed(2) + '%';
    return {
      channel: r.channel, period: r.period,
      clicks: clicks == null ? UNVERIFIED : clicks,
      orders: orders == null ? UNVERIFIED : orders,
      conversion_rate: rate,
      measured_at: r.measured_at || UNVERIFIED, source: r.source || UNVERIFIED, note: r.note || '',
    };
  });
}

// ---- 注文と投稿の結びつき（確定／候補／追えない） ----
// 列: ordered_at, channel, item, amount_yen, status, candidates, source
const ATTR_STATUS = ['確定', '候補', '追えない'];
function buildAttribution(records) {
  const rows = records.map((r) => ({
    ordered_at: r.ordered_at, channel: r.channel, item: r.item,
    amount_yen: toCount(r.amount_yen) ?? UNVERIFIED,
    status: ATTR_STATUS.includes(r.status) ? r.status : UNVERIFIED,
    candidates: r.candidates || '', source: r.source || UNVERIFIED,
  }));
  const count = Object.fromEntries([...ATTR_STATUS, UNVERIFIED].map((k) => [k, rows.filter((r) => r.status === k).length]));
  return { rows, count };
}

// ---- ② Amazon クリック内訳 ----
// clickRows: ASIN別クリックの行、linkMap: ASIN → 投稿（post_id, item_name, url）
function amazonBreakdown(clickRecords, header, linkMapRecords, linkHeader, file) {
  const m = requireColumns(header, ['asin', 'clicks'], file);
  const nameCol = findColumn(header, 'item_name');
  const lm = new Map();
  if (linkMapRecords) {
    const lk = requireColumns(linkHeader, ['asin', 'post_id'], 'link_map');
    const lu = findColumn(linkHeader, 'url');
    for (const r of linkMapRecords) {
      if (!r[lk.post_id]) continue; // 掲載先が空欄＝未確認
      const a = r[lk.asin].toUpperCase();
      const list = lm.get(a) || [];
      list.push({ post_id: r[lk.post_id], url: lu ? r[lu] : '' });
      lm.set(a, list);
    }
  }
  const byAsin = new Map();
  for (const r of clickRecords) {
    let asin = String(r[m.asin] || '').toUpperCase();
    // 公式レポートが商品別に分けず「Other」1行にまとめることがある（2026-12-06の実物で確認）
    if (asin === 'OTHER') asin = 'Other（商品別なし）';
    else if (!/^[A-Z0-9]{10}$/.test(asin)) continue;
    const c = toCount(r[m.clicks]);
    const cur = byAsin.get(asin) || { asin, item_name: nameCol ? r[nameCol] : '', clicks: 0, missing: false };
    if (c == null) cur.missing = true; else cur.clicks += c;
    byAsin.set(asin, cur);
  }
  const rows = [...byAsin.values()].sort((a, b) => b.clicks - a.clicks).map((x) => {
    const posts = lm.get(x.asin) || [];
    return {
      asin: x.asin,
      item_name: x.item_name,
      clicks: x.missing ? UNVERIFIED : x.clicks,
      post_ids: posts.length ? posts.map((p) => p.post_id).join(' ') : UNVERIFIED,
      url: (posts.find((p) => p.url) || {}).url || (x.asin.startsWith('Other') ? '' : `https://www.amazon.co.jp/dp/${x.asin}`),
    };
  });
  const total = rows.reduce((s, r) => s + (typeof r.clicks === 'number' ? r.clicks : 0), 0);
  return { rows, total };
}

// ---- ② 価格・在庫の判定（ページHTMLから。取れない時は 未確認） ----
function judgeAmazonPage(html, status) {
  if (html == null || !status) return { price_yen: UNVERIFIED, stock: UNVERIFIED, verdict: UNVERIFIED, reason: '接続できない' };
  if (status === 404) return { price_yen: UNVERIFIED, stock: 'ページなし', verdict: '要対応', reason: '404（商品ページが消えている）' };
  if (status >= 400) return { price_yen: UNVERIFIED, stock: UNVERIFIED, verdict: UNVERIFIED, reason: `HTTP ${status}` };
  if (/captcha|ロボットではありません|Robot Check/i.test(html)) {
    return { price_yen: UNVERIFIED, stock: UNVERIFIED, verdict: UNVERIFIED, reason: 'ボット確認で止められた' };
  }
  let stock = UNVERIFIED;
  if (/現在在庫切れです|一時的に在庫切れ|Currently unavailable|この商品は現在お取り扱いできません/.test(html)) stock = '在庫なし';
  else if (/在庫あり|In Stock|カートに入れる|add-to-cart-button/.test(html)) stock = '在庫あり';
  let price = UNVERIFIED;
  const pm = html.match(/class="a-price-whole">\s*([\d,]+)/) || html.match(/"priceAmount"\s*:\s*([\d.]+)/);
  if (pm) price = Number(pm[1].replace(/,/g, ''));
  let verdict = 'OK', reason = '';
  if (stock === '在庫なし') { verdict = '要対応'; reason = '在庫なし'; }
  else if (stock === UNVERIFIED || price === UNVERIFIED) { verdict = UNVERIFIED; reason = '価格か在庫が読めない（人が確認）'; }
  return { price_yen: price, stock, verdict, reason };
}

module.exports = {
  UNVERIFIED, ALIASES, parseCsv, sliceFromHeader, toCsv, findColumn, requireColumns, toCount, normDate, weekStart,
  buildWeeklyLedger, importChannelCsv, buildPeriodSummary, buildAttribution, amazonBreakdown, judgeAmazonPage,
};
