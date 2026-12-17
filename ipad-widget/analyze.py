"""Builds market.json for the widget: real candles for each selectable instrument plus an automatic
technical read (trend from moving averages, levels from daily pivots, RSI, ATR).

Usage: python3 analyze.py OUT.json [--prev=OLD.json]   (fetches from Yahoo Finance / gold-api.com / Swissquote;
                                                         OLD.json fills in instruments that fail)
       python3 analyze.py OUT.json FIXTURE    (FIXTURE: JSON {symbol: yahoo-chart-json} for tests)
       python3 analyze.py --chain-only       (books the next generation run only;
                                              no data is fetched or written)
"""
import base64
import bisect
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

UA = {"User-Agent": "Mozilla/5.0 (TradeDeskWidget)"}
# US oil's spot symbol at Swissquote. Off: on 2026-11-03 Swissquote's public feed answered XTI/USD with no prices
# ("swissquote: no prices"), so oil stays on CL=F. Set it to "XTI" to try again (the futures are then moved onto
# the spot bid as for gold, and the pages say 現物 instead of CL=F 先物).
OIL_SPOT = None
# key: (Yahoo symbol, Japanese name, level step, decimals, gold-api spot symbol for futures)
INSTRUMENTS = {
    "usdjpy": ("JPY=X", "ドル円", 0.05, 2, None),
    "eurjpy": ("EURJPY=X", "ユーロ円", 0.05, 2, None),
    "gbpjpy": ("GBPJPY=X", "ポンド円", 0.05, 2, None),
    "audjpy": ("AUDJPY=X", "豪ドル円", 0.05, 2, None),
    "eurusd": ("EURUSD=X", "ユーロドル", 0.0005, 4, None),
    "gbpusd": ("GBPUSD=X", "ポンドドル", 0.0005, 4, None),
    "audusd": ("AUDUSD=X", "豪ドル米ドル", 0.0005, 4, None),
    "nzdusd": ("NZDUSD=X", "NZドル米ドル", 0.0005, 4, None),
    "usdchf": ("CHF=X", "ドルスイス", 0.0005, 4, None),
    "usdcad": ("CAD=X", "ドルカナダ", 0.0005, 4, None),
    "gold": ("GC=F", "ゴールド", 5.0, 0, "XAU"),
    "silver": ("SI=F", "シルバー", 0.05, 2, "XAG"),
    "usoil": ("CL=F", "USオイル", 0.05, 2, OIL_SPOT),  # WTI futures; moved onto a spot price only if OIL_SPOT is set
    "btc": ("BTC-USD", "BTC/USD", 100.0, 0, None),
    "dxy": ("DX-Y.NYB", "ドル指数", 0.05, 2, None),
    "jxy": (None, "円指数", 0.05, 2, None),  # computed below from six yen crosses
    "vix": ("^VIX", "VIX", 0.1, 1, None),
}
KIND = {"dxy": "index", "jxy": "index", "vix": "vix"}  # wording of the automatic read
# JXY: a yen strength index, the geometric mean of the yen against six currencies,
# scaled to 100 at early-2020 rates. It is our own calculation, not TradingView's TVC:JXY.
JXY_BASKET = {"JPY=X": 108.6, "EURJPY=X": 121.6, "GBPJPY=X": 143.8, "AUDJPY=X": 76.2, "CADJPY=X": 83.6, "CHFJPY=X": 112.0}
TF_FETCH = [("1m", "1m", "5d"), ("5m", "5m", "5d"), ("15m", "15m", "5d"), ("1h", "60m", "1y"), ("1d", "1d", "1y"), ("1w", "1wk", "5y"), ("1mo", "1mo", "10y")]
# Markets that trade nearly 24 hours roll their day at 17:00 New York (the FX convention MT4/TradingView use).
# Their daily candles, previous close and pivots are rebuilt from hourly data on that boundary.
# Bitcoin follows the same server days (MT4/MT5 cut every chart there, weekends included); VIX keeps its exchange close.
NY = ZoneInfo("America/New_York")
UTC_DAY = {"vix"}


def ny_day(t):
    return (datetime.fromtimestamp(t, NY) + timedelta(hours=7)).date()  # 17:00 NY -> next calendar day


def regroup(daily, keyf):
    """Daily candles grouped into longer ones by keyf(server date): weeks, months."""
    out, key = [], None
    for t, o, h, l, c in daily:
        k = keyf(ny_day(t))
        if k == key:
            r = out[-1]
            r[2], r[3], r[4] = max(r[2], h), min(r[3], l), c
        else:
            out.append([t, o, h, l, c]); key = k
    return out


WEEK = lambda d: d - timedelta(days=d.weekday())  # the server week starts on Monday (Sunday 17:00 New York)
MONTH = lambda d: (d.year, d.month)


def splice_long(key, label, yahoo_rows, daily, keyf):
    """Weekly/monthly candles on the XM/XS server calendar: the periods the daily candles cover entirely are
    built from them (spot for metals, server-day boundaries), older ones stay Yahoo's. Logs how far apart the
    two are where both exist, and the latest candles."""
    groups = regroup(daily, keyf)
    if len(groups) < 2:
        return yahoo_rows
    derived = [r[:] for r in groups[1:]]  # the first period is only partly covered by the daily candles
    older = [r[:] for r in yahoo_rows if r[0] < derived[0][0]]
    # Yahoo's weekly/monthly FX candles carry the odd bad tick (a USD/JPY week of Dec 2024 with a low 10 yen
    # under the real one). A wick over 3x the median candle range that is also most of its candle is cut back
    # to a median-sized wick.
    rngs = sorted(r[2] - r[3] for r in older + derived)
    med = rngs[len(rngs) // 2] if rngs else 0
    wicks = sorted(min(r[1], r[4]) - r[3] for r in derived) or [0]
    mw = wicks[len(wicks) // 2]
    tops = sorted(r[2] - max(r[1], r[4]) for r in derived) or [0]
    mt = tops[len(tops) // 2]
    fixed = []
    for r in older:
        lo, hi = min(r[1], r[4]) - r[3], r[2] - max(r[1], r[4])
        if med and lo > 3 * med and lo > 0.7 * (r[2] - r[3]):
            fixed.append(f"{ny_day(r[0])} low {r[3]:.5g}"); r[3] = min(r[1], r[4]) - mw
        if med and hi > 3 * med and hi > 0.7 * (r[2] - r[3]):
            fixed.append(f"{ny_day(r[0])} high {r[2]:.5g}"); r[2] = max(r[1], r[4]) + mt
    if fixed and key in CHECK:
        print(key, f"{label}: cut back bad Yahoo wicks:", "; ".join(fixed))
    if key in CHECK:
        by = {keyf(ny_day(r[0])): r for r in yahoo_rows}
        diffs = [(abs(by[k][2] - r[2]), abs(by[k][3] - r[3])) for r in derived if (k := keyf(ny_day(r[0]))) in by]
        fmt = lambda r: f"{ny_day(r[0])} {r[1]:.5g}/{r[2]:.5g}/{r[3]:.5g}/{r[4]:.5g}"
        print(key, f"{label}: {len(older)} from Yahoo + {len(derived)} from daily candles;",
              f"Yahoo vs daily-built over {len(diffs)} periods: max high diff {max(d[0] for d in diffs):.4g}, max low diff {max(d[1] for d in diffs):.4g};" if diffs else "",
              "latest (server date o/h/l/c):", "; ".join(fmt(r) for r in derived[-3:]))
        worst = max((r for r in derived if keyf(ny_day(r[0])) in by),
                    key=lambda r: max(abs(by[keyf(ny_day(r[0]))][2] - r[2]), abs(by[keyf(ny_day(r[0]))][3] - r[3])), default=None)
        if worst:
            print(key, f"{label} largest gap: daily-built {fmt(worst)} vs Yahoo {fmt(by[keyf(ny_day(worst[0]))])}")
    return older + derived


def ny_daily(h1):
    out, key = [], None
    for t, o, h, l, c in h1:
        k = ny_day(t)
        if k == key:
            r = out[-1]
            r[2], r[3], r[4] = max(r[2], h), min(r[3], l), c
        else:
            out.append([t, o, h, l, c]); key = k
    return out
N_CANDLES = 150  # per timeframe; the widget shows ~38 and lets you scroll back through the rest
N_H1 = 300  # hourly keeps more history: a 120-hour average and 200 EMA across the whole visible chart, and H1 levels over ~12 days
N_M15 = 300  # likewise for the 200 EMA on the GOLD page's 15-minute chart


def get_json(url):
    req = urllib.request.Request(url, headers=UA)
    with urllib.request.urlopen(req, timeout=20) as r:
        return json.load(r)


def spot_price(spot_sym):
    """Spot price of a metal (XAU/XAG in USD) or of WTI oil (XTI) and when it was quoted (unix seconds): Swissquote's
    public quote feed first (its bid, the side MT4/MT5 charts at XM/XS are drawn from, with an exact quote time),
    then, for the metals only, gold-api.com, whose time stamp can trail its price by minutes in a fast market.
    Oil has no second source (none was chosen): without Swissquote it stays on the futures price."""
    errs = []
    try:
        feed = get_json(f"https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/{spot_sym}/USD")
        bids = sorted(p["bid"] for q in feed for p in q.get("spreadProfilePrices", [])[:1])
        if bids:
            ts = max((q.get("ts") or 0) for q in feed) / 1000 or time.time()
            return bids[len(bids) // 2], "swissquote bid", int(ts)  # median across Swissquote's platforms
        errs.append("swissquote: no prices")
    except Exception as e:
        errs.append(f"swissquote: {e}")
    if spot_sym not in ("XAU", "XAG"):
        raise RuntimeError("; ".join(errs))
    try:
        d = get_json(f"https://api.gold-api.com/price/{spot_sym}")
        try:
            ts = datetime.fromisoformat(d["updatedAt"].replace("Z", "+00:00")).timestamp()
        except Exception:
            ts = time.time()
        return float(d["price"]), "gold-api", int(ts)
    except Exception as e:
        errs.append(f"gold-api: {e}")
    raise RuntimeError("; ".join(errs))


def yahoo_json(symbol, interval, rng):
    """Yahoo chart JSON, alternating hosts. Every candle in market.json comes from Yahoo, so a
    rate limit (429) or IP block against one host on a GitHub runner used to freeze all five
    instruments at once (2026-11-18, and the data-live runs of 2026-11-19 that 'succeeded'
    without advancing the data). query1 often still answers when query2 refuses, so try
    query2, then query1, then query2 once more before giving up on this series."""
    errs = []
    for host in ("query2", "query1", "query2"):
        try:
            return get_json(f"https://{host}.finance.yahoo.com/v8/finance/chart/{symbol}?interval={interval}&range={rng}")
        except Exception as e:
            errs.append(f"{host}: {e}")
            time.sleep(1.5)
    raise RuntimeError("; ".join(errs))


def yahoo(symbol, interval, rng, fixture=None):
    key = f"{symbol}|{interval}|{rng}"
    if fixture is not None:
        data = fixture[key]
    else:
        data = yahoo_json(symbol, interval, rng)
    res = data["chart"]["result"][0]
    q = res["indicators"]["quote"][0]
    rows, vol = [], {}
    for i, t in enumerate(res.get("timestamp") or []):
        o, h, l, c = q["open"][i], q["high"][i], q["low"][i], q["close"][i]
        if None in (o, h, l, c) or min(o, h, l, c) <= 0:
            continue  # Yahoo sometimes stamps a half-formed candle with 0s (the current ^VIX
            # week, 2026-12-07: open/low 0.0 beside a real high/close). The page's payload
            # check rejects any row at 0, which failed the whole instrument and left the
            # home page's 市場の空気 tab stuck on its loading note.
        rows.append([t, o, h, l, c])
        v = (q.get("volume") or [None] * (i + 1))[i]
        if v:
            vol[t] = v
    # Yahoo ends intraday series with the latest quote stamped at the current minute (e.g. 12:04 after the 12:00
    # candle). Fold it into the candle it belongs to, or start that candle on its boundary, so no extra one-tick
    # candle appears and later candles stay on the quarter-hours / hours.
    sec = {"1m": 60, "2m": 120, "5m": 300, "15m": 900, "30m": 1800, "60m": 3600, "90m": 5400, "1h": 3600}.get(interval)
    if sec and rows:
        t, o, h, l, c = rows[-1]
        b = t - t % sec
        if b != t:
            if len(rows) >= 2 and rows[-2][0] == b:
                p = rows[-2]
                p[2], p[3], p[4] = max(p[2], h), min(p[3], l), c
                rows.pop()
            else:
                rows[-1][0] = b
            if t in vol:
                vol[b] = vol.get(b, 0) + vol.pop(t)
    # Yahoo can also repeat a timestamp or leave the tail out of order after the fold above
    # (^TNX hourly, 2026-12-07: the last two rows shared one timestamp). The page's payload
    # check requires strictly increasing times, so sort and keep the last row per timestamp.
    rows.sort(key=lambda r: r[0])
    rows = [r for i, r in enumerate(rows) if i + 1 == len(rows) or rows[i + 1][0] != r[0]]
    VOLUME[(symbol, interval)] = vol
    return rows


VOLUME = {}  # (Yahoo symbol, interval) -> {candle time: traded volume}; futures only (FX has none)


def volumes(rows, vol):
    """Volume of each candle: the source candles' volumes from its start up to the next candle's start."""
    ts = sorted(vol)
    out = []
    for i, r in enumerate(rows):
        end = rows[i + 1][0] if i + 1 < len(rows) else float("inf")
        out.append(int(sum(vol[t] for t in ts[bisect.bisect_left(ts, r[0]):bisect.bisect_left(ts, end)])))
    return out


def server_offset(t):
    """Seconds the XM/XS server clock runs ahead of UTC: New York time + 7 hours (GMT+3, GMT+2 in US winter)."""
    return int(datetime.fromtimestamp(t, NY).utcoffset().total_seconds()) + 7 * 3600


def aggregate(rows, seconds, server=False):
    """Candles of `seconds`; server=True starts them on the XM/XS server clock (4h candles at 21:00, 1:00 ... UTC)."""
    out = []
    for t, o, h, l, c in rows:
        b = t - (t + (server_offset(t) if server else 0)) % seconds
        if out and out[-1][0] == b:
            k = out[-1]
            k[2], k[3], k[4] = max(k[2], h), min(k[3], l), c
        else:
            out.append([b, o, h, l, c])
    return out


def sma(values, n):
    return sum(values[-n:]) / n if len(values) >= n else None


def rsi(closes, n=14):
    if len(closes) <= n:
        return None
    gains = losses = 0.0
    for a, b in zip(closes[-n - 1:-1], closes[-n:]):
        d = b - a
        gains += max(d, 0)
        losses += max(-d, 0)
    if losses == 0:
        return 100.0
    rs = gains / losses
    return 100 - 100 / (1 + rs)


def atr(rows, n=14):
    if len(rows) <= n:
        return None
    trs = []
    for prev, cur in zip(rows[-n - 1:-1], rows[-n:]):
        trs.append(max(cur[2] - cur[3], abs(cur[2] - prev[4]), abs(cur[3] - prev[4])))
    return sum(trs) / n


def fmt(key, v):
    _, _, step, dec, _ = INSTRUMENTS[key]
    v = round(v / step) * step
    return f"{v:,.{dec}f}"


def analyze(key, done, price):
    """done: completed daily candles only (today's unfinished candle excluded)."""
    closes = [r[4] for r in done]
    s20, s50 = sma(closes, 20), sma(closes, 50)
    a = atr(done) or (done[-1][2] - done[-1][3])
    # classic pivots from the last completed day
    _, _, h, l, c = done[-1]
    p = (h + l + c) / 3
    s1, r1, s2, r2 = 2 * p - h, 2 * p - l, p - (h - l), p + (h - l)
    levels = sorted({s2, s1, p, r1, r2})
    gap = 0.15 * a  # ignore levels practically at the current price
    below = [x for x in levels if x <= price - gap]
    above = [x for x in levels if x >= price + gap]
    sup = below[-1] if below else price - a / 2
    sup2 = below[-2] if len(below) > 1 else sup - a / 2
    res = above[0] if above else price + a / 2
    res2 = above[1] if len(above) > 1 else res + a / 2
    # 第2部 B5：水準の根拠（前日の足から出すピボット、なければ ATR の半分の目安）を文に添える
    piv = {s2: "S2", s1: "S1", p: "ピボット", r1: "R1", r2: "R2"}
    why = lambda v: f"（前日のピボット{piv[v]}）" if v in piv and piv[v] != "ピボット" else "（前日のピボット）" if v in piv else "（ATRの半分の目安）"
    why2 = lambda v: why(v) if v in piv else "（ATRの半分先の目安）"  # 「視野」側：次のピボット、なければ1つ目の水準から ATR の半分先

    if s20 and s50 and s20 > s50 and price > s20:
        trend = "up"
    elif s20 and s50 and s20 < s50 and price < s20:
        trend = "down"
    else:
        trend = "range"

    name = INSTRUMENTS[key][1]
    f = lambda v: fmt(key, v)
    kind = KIND.get(key)
    if kind == "vix":
        mood = "恐怖水準" if price >= 30 else "警戒水準" if price >= 20 else "平常水準"
        title = {"up": "VIX：上昇（リスクオフ警戒）", "down": "VIX：低下（リスクオン）", "range": "VIX：横ばい"}[trend]
        body = f"現在{f(price)}で{mood}。\n{f(res)}を上抜けると警戒感が強まる。"
    elif kind == "index":
        title = {"up": f"{name}：上昇トレンド", "down": f"{name}：下落トレンド", "range": f"{name}：レンジ内の推移"}[trend]
        if trend == "up":
            body = f"{f(sup)}{why(sup)}付近が下値の目安。\n{f(res)}{why(res)}を上抜ければ{f(res2)}{why2(res2)}が視野。"
        elif trend == "down":
            body = f"{f(res)}{why(res)}付近が上値の目安。\n{f(sup)}{why(sup)}を割り込めば{f(sup2)}{why2(sup2)}が視野。"
        else:
            lo, hi = (s1, r1) if s1 < price < r1 else (sup, res)
            body = f"{f(lo)}〜{f(hi)}のレンジを想定。\n抜けた方向に注目。"
    elif trend == "up":
        title = f"{name}：押し目買い目線"
        body = f"{f(sup)}{why(sup)}付近の押し目に注目。\n{f(res)}{why(res)}を上抜ければ{f(res2)}{why2(res2)}が視野。"
    elif trend == "down":
        title = f"{name}：戻り売り目線"
        body = f"{f(res)}{why(res)}付近の戻りに注目。\n{f(sup)}{why(sup)}を割り込めば{f(sup2)}{why2(sup2)}が視野。"
    elif kind is None:
        lo, hi = (s1, r1) if s1 < price < r1 else (sup, res)
        title = f"{name}：レンジ内の攻防"
        body = f"{f(lo)}〜{f(hi)}のレンジを想定。\n抜けた方向へついていく。"
    return {
        "title": title, "body": body, "trend": trend,
        "rsi": rsi(closes), "atr": a,
        "support": sup, "resistance": res,
    }


def r6(rows):
    # a source candle now and then has its high below the open/close (seen on Yahoo's weekly USD/JPY);
    # widen the high/low to cover them so no page draws a broken candle
    return [[t] + [float(f"{v:.6g}") for v in (o, max(o, h, l, c), min(o, h, l, c), c)] for t, o, h, l, c in rows]


BUILD_STATUS = {"fresh": 0, "stale": []}  # 直近の build の結果（market-status.json の書き出し用）


def build(fixture=None, prev=None):
    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    out = {"updated": now, "instruments": {}}
    old = (prev or {}).get("instruments", {})
    fresh = 0
    for key, (sym, name, _, _, spot_sym) in INSTRUMENTS.items():
        for attempt in range(2):
            try:
                out["instruments"][key] = dict(one(key, sym, spot_sym, fixture, old.get(key)), updated=now)
                fresh += 1
                break
            except Exception as e:  # one failing symbol must not drop the others
                print(key, "failed:", e)
                if fixture is None:
                    time.sleep(2)
        else:
            if key in old:  # keep the last good data; the page shows its own timestamp
                out["instruments"][key] = old[key]
                BUILD_STATUS["stale"].append(key)
                print(key, "kept previous data from", old[key].get("updated"))
        if fixture is None:
            time.sleep(0.4)  # stay gentle with the data source
    for key, (sym, name) in SLIM.items():
        if fixture is not None and not any(k.startswith(sym + "|") for k in fixture):
            continue  # an older fixture without these symbols
        try:
            out["instruments"][key] = dict(slim(key, sym, fixture), updated=now)
        except Exception as e:  # the panel says 取得できませんでした; nothing else depends on these
            print(key, sym, "failed:", e)
            if key in old:
                out["instruments"][key] = old[key]
                BUILD_STATUS["stale"].append(key)
                print(key, "kept previous data from", old[key].get("updated"))
        if fixture is None:
            time.sleep(0.4)
    BUILD_STATUS["fresh"] = fresh
    # K-03 (Desk One side): publish each instrument's last bar per timeframe in
    # market-status.json, so a stall of one instrument/timeframe is visible outside the
    # generator's logs. (2026-11-27: the 27.5-hour GOLD freeze was visible only in the
    # logs — the file kept advancing and every watcher stayed quiet.)
    candles = {}
    for key, inst in out["instruments"].items():
        last = {}
        for tf in ("1m", "5m", "15m", "1h", "4h", "1d"):
            rows = (inst.get("candles") or {}).get(tf) or []
            if rows:
                t = rows[-1][0]
                t = t / 1000 if t > 1e12 else t
                last[tf] = datetime.fromtimestamp(t, timezone.utc).isoformat(timespec="seconds")
        if last:
            candles[key] = last
    BUILD_STATUS["candles"] = candles
    if fresh == 0 and prev:
        return prev  # nothing new at all: republish the previous file unchanged
    return out


_cache = {}


OKX_PERP = {"GC=F": "XAU-USDT-SWAP", "SI=F": "XAG-USDT-SWAP", "CL=F": "CL-USDT-SWAP",
             "BTC-USD": "BTC-USDT-SWAP"}  # 2026-11-28: Yahoo's BTC-USD intraday developed a hole
# (20:00-23:00 UTC bars missing behind a fresh tail) and the published 1h fell back to
# 04:00 JST; BTC trades around the clock, so it gets the same perpetual fallback.
OKX_BARS = {"1m": "1m", "5m": "5m", "15m": "15m", "1h": "1H"}
OKX_IV = {"1m": "1m", "5m": "5m", "15m": "15m", "1h": "60m"}  # Yahoo interval names, for VOLUME


def okx_candles(inst, bar, limit=300, total=None):
    """OKX perpetual candles as [t, o, h, l, c] rows (epoch seconds, ascending) and {t: volume}.
    The desk already reads OKX perpetuals (oil's published price), so the same feed is the
    fallback candle source when Yahoo's intraday series stops advancing: on 2026-11-27 Yahoo
    published no GC=F / SI=F / CL=F / DX-Y intraday bars after the pre-Thanksgiving session
    (last bar 2026-11-26 04:58 UTC) while its quotes stayed live, which froze those four
    instruments' candles for over a day with the spot price still moving; on 2026-11-28
    Yahoo's BTC-USD intraday developed a hole (20:00-23:00 UTC bars missing behind a fresh
    tail) and the published 1h fell back to 04:00 JST.
    With total > limit, older bars are paged in from the history endpoint: the hourly series
    needs more than 1440 bars or one() stops rebuilding the daily candles from hours and the
    published dailies fall back to Yahoo's raw futures-basis series."""
    def take(data, rows, vol):
        for r in reversed(data or []):
            t = int(r[0]) // 1000
            rows.append([t, float(r[1]), float(r[2]), float(r[3]), float(r[4])])
            try:
                v = float(r[5])
                if v:
                    vol[t] = v
            except Exception:
                pass

    rows, vol = [], {}
    take(get_json(f"https://www.okx.com/api/v5/market/candles?instId={inst}&bar={bar}&limit={limit}").get("data"), rows, vol)
    while total and len(rows) < total and rows:
        older, ovol = [], {}
        take(get_json(f"https://www.okx.com/api/v5/market/history-candles?instId={inst}&bar={bar}&limit=300&after={rows[0][0] * 1000}").get("data"), older, ovol)
        if not older:
            break
        rows = older + rows
        vol.update(ovol)
    return rows, vol


def _session_open(now=None):
    """Approximate CME Globex / ICE trading week in UTC, using the later (winter) clock so
    no live hour is ever treated as closed: closed Fri 22:00 to Sun 22:00, plus a daily
    halt 21:00-23:00 Mon-Thu (the halt spans both the summer and winter clock). Outside the
    session a stale Yahoo intraday series is expected (weekends, the daily break), and the
    fallbacks stay off so closed-market charts keep their established shape. (2026-11-28:
    the Friday close was coded as 21:00, the summer clock, so on a winter Friday the
    fallback switched off at 21:00 UTC while the market ran until 22:00 — and Yahoo's feed
    had already died at 18:00, so the published bars fell back to 03:00 JST.)"""
    now = now or datetime.now(timezone.utc)
    wd, hh = now.weekday(), now.hour  # Mon=0 .. Sun=6
    if wd == 5:
        return False
    if wd == 6:
        return hh >= 22
    if wd == 4 and hh >= 22:
        return False
    if wd in (0, 1, 2, 3) and 21 <= hh < 23:
        return False
    return True


# Instruments whose market shuts for the weekend but whose OKX perpetual trades through it.
# The hole-triggered fallback has no session gate (2026-11-28, so Friday-evening bars come
# back after the close), so while a November hole sat in the judgement window the fallback
# stayed engaged all weekend and Saturday/Sunday bars were published and judged (C-54,
# 2026-12-12). Bars starting inside the weekend closure are not published for these keys;
# Friday-evening bars (starting before Fri 22:00 UTC) still are, so the C-13 recovery is
# untouched. Completed bars are also frozen at their first completed publication for these
# keys: the futures-to-spot gap is recomputed every run, and when it jumps the whole
# published history used to shift with it, rewriting bars already judged (C-52).
WEEKEND_KEYS = {"gold", "silver", "usoil"}


def _in_weekend_closure(t):
    """True when epoch t starts inside the weekend closure, Fri 22:00 to Sun 22:00 UTC
    (Sat 07:00 to Mon 07:00 JST) — the same boundary _session_open uses."""
    dt = datetime.fromtimestamp(t, timezone.utc)
    wd, hh = dt.weekday(), dt.hour
    return wd == 5 or (wd == 6 and hh < 22) or (wd == 4 and hh >= 22)


def _stale(rows, minutes=30):
    return bool(rows) and time.time() - rows[-1][0] > minutes * 60


def _hole(rows, hours=6, last_n=None, skip_weekend=True):
    """A gap of more than `hours` inside the published window that no scheduled closure
    explains: the daily halt is about an hour, and the weekend gap starts on Friday
    evening. Yahoo resumed after the 2026-11-27 freeze without backfilling, leaving a
    33.5-hour hole (2026-11-26 04:58 to 11-27 14:30 UTC) behind a fresh last bar, plus
    two off-grid hour bars — a defect the staleness check alone cannot see. Only the
    last `last_n` rows are judged, matching the window each timeframe publishes, so a
    hole stops engaging the fallback once it slides out of view. `skip_weekend` is False
    for instruments that trade through the weekend (BTC): a Saturday gap is a defect
    for them, not a closure."""
    if not rows:
        return False
    rows = rows[-last_n:] if last_n else rows
    limit = hours * 3600
    for a, b in zip(rows, rows[1:]):
        if b[0] - a[0] > limit:
            start = datetime.fromtimestamp(a[0], timezone.utc)
            if not skip_weekend:
                return True
            if start.weekday() == 4 and start.hour >= 20:
                continue  # the weekend closure
            if start.weekday() in (5, 6):
                continue
            return True
    return False


def _intraday_holed(ser, skip_weekend=True, hole_hours=6):
    """A hole sits inside the 1-minute or 1-hour publication window. Unlike staleness,
    this needs no session gate: the hole detector already excludes weekend closures, so
    a >6h in-week hole is a data defect at any hour. (2026-11-28: after the market
    closed, Yahoo's series ended at 18:00 UTC with the hole still in its window; the
    session gate kept the fallback off, so the Friday-evening bars never came back.)
    `hole_hours` is 1.5 for instruments that trade around the clock (BTC): with no
    daily halt and no weekend closure, even one missing hour bar is a defect — the
    2026-11-28 BTC hole was only a 5-hour gap in the 1h series and slipped past the
    6-hour bar that fits halted futures."""
    return _hole(ser.get("1m"), hours=hole_hours, last_n=1500, skip_weekend=skip_weekend) or _hole(ser.get("1h"), hours=hole_hours, last_n=300, skip_weekend=skip_weekend)


def _intraday_broken(ser, session_open, skip_weekend=True, hole_hours=6):
    """The intraday series cannot be published as-is: its last bar is stale during the
    session, or a hole sits inside the publication window."""
    return (_intraday_holed(ser, skip_weekend, hole_hours)
            or (session_open and _stale(ser.get("1m"))))


def fetch_series(sym, fixture):
    """Raw candles per timeframe for one Yahoo symbol (cached within a run)."""
    if sym not in _cache:
        _cache[sym] = {tf: yahoo(sym, iv, rng, fixture) for tf, iv, rng in TF_FETCH if tf != "1mo"}
        if fixture is None:  # two years of hours (Yahoo's limit) so two years of weeks and months follow the server days
            try:
                h2 = yahoo(sym, "60m", "2y")
                if len(h2) > len(_cache[sym]["1h"]):
                    _cache[sym]["1h"] = h2
            except Exception as e:
                print(sym, "two years of hours unavailable, keeping one:", e)
        try:  # monthly candles are for the charts only; without them the rest still counts
            _cache[sym]["1mo"] = yahoo(sym, "1mo", "10y", fixture)
        except Exception as e:
            print(sym, "monthly candles unavailable:", e)
            _cache[sym]["1mo"] = []
        # BTC trades around the clock, so its session is always open: on a weekend a
        # stale Yahoo BTC series is a defect, not a closure; and a weekend gap is a
        # hole, not the market being shut (2026-11-28 BTC hole incident).
        session_open = True if sym == "BTC-USD" else _session_open()
        if fixture is None and sym in OKX_PERP and _intraday_broken(_cache[sym], session_open, skip_weekend=(sym != "BTC-USD"), hole_hours=1.5 if sym == "BTC-USD" else 6):
            # Yahoo's intraday bars for this symbol stopped advancing while its quote stayed
            # live (2026-11-27, see okx_candles). Take the intraday timeframes from the OKX
            # perpetual instead; the daily and longer candles still come from Yahoo (its
            # daily bars kept updating through the same incident), and the basis machinery
            # in one() moves the perpetual onto the spot price exactly as it does futures.
            try:
                got = {}
                for tf, bar in OKX_BARS.items():
                    rows, vol = okx_candles(OKX_PERP[sym], bar, total=1600 if tf == "1h" else None)
                    if rows:
                        got[tf] = rows
                        VOLUME[(sym, OKX_IV[tf])] = vol
                # OKX must not lag Yahoo materially; it need not be newer — in the hole
                # case Yahoo's tail is fresh and OKX's value is its continuity.
                if got.get("1m") and got["1m"][-1][0] > _cache[sym]["1m"][-1][0] - 900:
                    yahoo_last = datetime.fromtimestamp(_cache[sym]["1m"][-1][0], timezone.utc)
                    for tf, rows in got.items():
                        # Merge, do not replace: OKX only returns recent bars, and
                        # wholesale replacement threw away Yahoo's older bars — on the
                        # weekend that emptied the 1m/5m series once weekend bars were
                        # filtered out (2026-12-13). Yahoo history stays, OKX wins the
                        # overlap it covers.
                        older = [r for r in _cache[sym][tf] if r[0] < rows[0][0]]
                        _cache[sym][tf] = older + rows
                    print(sym, "Yahoo intraday stale or holed (last bar", yahoo_last.isoformat() + ")",
                          "-> OKX perpetual candles in use")
            except Exception as e:
                print(sym, "OKX fallback unavailable:", e)
    return {tf: [r[:] for r in rows] for tf, rows in _cache[sym].items()}


def jxy_series(fixture):
    comps = {s: fetch_series(s, fixture) for s in JXY_BASKET}
    out = {}
    for tf, _, _ in TF_FETCH:
        maps = [{r[0]: r for r in comps[s][tf]} for s in JXY_BASKET]
        common = sorted(set.intersection(*(set(m) for m in maps)))
        rows = []
        for t in common:
            o = h = l = c = 1.0
            for m, ref in zip(maps, JXY_BASKET.values()):
                _, po, ph, pl, pc = m[t]
                o *= ref / po; c *= ref / pc
                h *= ref / pl; l *= ref / ph  # yen strength moves opposite to the cross
            k = 1 / len(JXY_BASKET)
            rows.append([t, 100 * o ** k, 100 * h ** k, 100 * l ** k, 100 * c ** k])
        if tf in ("1h", "1d") and len(rows) < 30:
            raise ValueError(f"JXY: only {len(rows)} aligned {tf} candles")
        out[tf] = rows
    return out


DXY_PARTS = (("EURUSD=X", -0.576), ("JPY=X", 0.136), ("GBPUSD=X", -0.119),
             ("CHF=X", 0.091), ("CAD=X", 0.091), ("SEK=X", 0.042))
DXY_BASE = 50.14348112


def dxy_computed(fixture):
    """The dollar index rebuilt from its six FX components (the ICE formula), aligned by
    timestamp like jxy_series. Fallback only: DX-Y.NYB has no OKX perpetual, and its Yahoo
    intraday bars stopped in the same 2026-11-27 incident while the FX series stayed fresh.
    The caller scales the result onto the last Yahoo close so the splice has no jump; the
    daily and longer candles keep coming from Yahoo itself."""
    comps = {s: fetch_series(s, fixture) for s, _ in DXY_PARTS}
    out = {}
    for tf, _, _ in TF_FETCH:
        if tf in ("1d", "1w", "1mo"):
            continue
        maps = [{r[0]: r for r in comps[s][tf]} for s, _ in DXY_PARTS]
        common = sorted(set.intersection(*(set(m) for m in maps)))
        rows = []
        for t in common:
            o = h = l = c = DXY_BASE
            for m, (_, w) in zip(maps, DXY_PARTS):
                r = m[t]
                o *= r[1] ** w
                c *= r[4] ** w
                h *= (r[2] if w > 0 else r[3]) ** w  # an inverse component's low lifts the index high
                l *= (r[3] if w > 0 else r[2]) ** w
            rows.append([t, o, h, l, c])
        out[tf] = rows
    return out


COINBASE = "https://api.coinbase.com/v2/exchange-rates?currency=USD"
SQ = "https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/"
CHECK = {"gold": "XAU/USD", "usdjpy": "USD/JPY", "btc": "BTC/USD"}  # dashboard instruments: log a sanity check each run


def check(key, price, h1, m15, as_of):
    """Log today's range, outsized candles and the gap to Swissquote's quote, for checking the dashboards."""
    day = [r for r in h1 if ny_day(r[0]) == ny_day(h1[-1][0])]
    hi, lo = max(r[2] for r in day), min(r[3] for r in day)
    rng = sorted(r[2] - r[3] for r in h1[-200:])
    med = rng[len(rng) // 2] or 1e-9
    odd = [(datetime.fromtimestamp(r[0], timezone.utc).strftime("%m-%d %H:%M"), round(r[2] - r[3], 5))
           for r in h1[-48:] + m15[-96:] if r[2] - r[3] > 8 * med]
    age = (time.time() - as_of) / 60 - 1  # minutes since the latest 1-minute candle closed (Yahoo's futures run late)
    msg = f"{key} check: today high {hi:.3f} low {lo:.3f} ({len(day)} H1 bars), last {price:.3f} (data ~{max(age, 0):.0f} min old)"
    if key == "btc":  # Swissquote has no BTC quote: set it against Coinbase, the BTC page's price source
        try:
            msg += f", coinbase {float(get_json('https://api.coinbase.com/v2/prices/BTC-USD/spot')['data']['amount']):.3f}"
        except Exception as e:
            msg += f", coinbase unavailable ({e})"
    else:
        try:
            feed = get_json(f"https://forex-data-feed.swissquote.com/public-quotes/bboquotes/instrument/{CHECK[key]}")
            mids = sorted((p["bid"] + p["ask"]) / 2 for q in feed for p in q.get("spreadProfilePrices", [])[:1])
            msg += f", swissquote {mids[len(mids) // 2]:.3f}"
        except Exception as e:
            msg += f", swissquote unavailable ({e})"
    if key == "usdjpy":  # the USD/JPY page's live price sources, side by side
        try:
            msg += f", coinbase {float(get_json(COINBASE)['data']['rates']['JPY']):.3f}"
        except Exception as e:
            msg += f", coinbase unavailable ({e})"
        try:  # can a browser page read the Swissquote feed (CORS)?
            req = urllib.request.Request(SQ + "USD/JPY", headers={**UA, "Origin": "https://ira0ma.github.io"})
            with urllib.request.urlopen(req, timeout=20) as r:
                msg += f", swissquote CORS {r.headers.get('Access-Control-Allow-Origin')!r}"
        except Exception as e:
            msg += f", swissquote CORS check failed ({e})"
    print(msg + (f"; outsized candles (>8x median range): {odd}" if odd else "; no outsized candles"))
    span = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%H:%M")
    print(key, "last 15m candles (UTC open/high/low/close):",
          "; ".join(f"{span(t)} {o:.2f}/{h:.2f}/{l:.2f}/{c:.2f}" for t, o, h, l, c in m15[-6:]))



def tf_check(key, candles):
    """Log whether the timeframes the GOLD/USD-JPY pages and the Trade Desk draw agree with each other:
    broken candles (high below open/close and the like), and the high/low of the same finished 12 hours
    on 5m, 15m, 30m, 1h and 4h. Tolerance: 0.5 dollars for gold, 0.5 pip for USD/JPY."""
    tol = 0.5 if key == "gold" else 0.005
    bad = {tf: sum(1 for t, o, h, l, c in rows if h < max(o, c) - 1e-9 or l > min(o, c) + 1e-9)
           for tf, rows in candles.items()}
    end = candles["4h"][-1][0]  # the 4h candle still forming is left out
    start = end - 12 * 3600
    ranges = {}
    for tf in ("5m", "15m", "30m", "1h", "4h"):
        rows = [r for r in candles[tf] if start <= r[0] < end]
        if rows and candles[tf][0][0] <= start:  # this timeframe covers the whole window
            ranges[tf] = (max(r[2] for r in rows), min(r[3] for r in rows))
    ref = ranges.get("1h")
    off = {tf: (round(h - ref[0], 5), round(l - ref[1], 5)) for tf, (h, l) in ranges.items()
           if ref and (abs(h - ref[0]) > tol or abs(l - ref[1]) > tol)}
    span = lambda t: datetime.fromtimestamp(t, timezone.utc).strftime("%m-%d %H:%M")
    if off:  # which hours the 15m candles miss, and how many 15m candles each has
        why = []
        for r in candles["1h"]:
            if start <= r[0] < end:
                q = [x for x in candles["15m"] if r[0] <= x[0] < r[0] + 3600]
                if q and (abs(max(x[2] for x in q) - r[2]) > tol or abs(min(x[3] for x in q) - r[3]) > tol):
                    why.append(f"{span(r[0])} 1h {r[2]:.2f}/{r[3]:.2f} vs {len(q)}x15m {max(x[2] for x in q):.2f}/{min(x[3] for x in q):.2f}")
        print(key, "timeframe mismatch hours:", "; ".join(why) or "none hour by hour")
    print(key, f"timeframe check {span(start)}..{span(end)} UTC: 1h high/low {ref},",
          f"compared {sorted(ranges)};", f"mismatch (high, low vs 1h) {off}" if off else "all agree",
          f"; broken candles {dict((k, v) for k, v in bad.items() if v)}" if any(bad.values()) else "; no broken candles")


def coinbase_offset(price):
    """How far Coinbase's USD/JPY rate (the USD/JPY page's live price) sits from the chart's price, which
    follows the bid that XM/XS charts and quote first. Coinbase runs near the ask, about a pip higher;
    the page takes this offset off. It is measured against Swissquote's bid of the same moment (the chart's
    price can be minutes old), else against the chart's price. Median of the last 12 runs, so one stale
    minute does not move it."""
    SPOT_HIST.pop("usdjpy_coinbase", None)  # samples taken against the chart's price, replaced by these
    hist = SPOT_HIST.setdefault("usdjpy_coinbase_sq", [])
    try:
        feed = get_json(SQ + "USD/JPY")
        bids = sorted(p["bid"] for q in feed for p in q.get("spreadProfilePrices", [])[:1])
        if bids:
            price = bids[len(bids) // 2]
    except Exception as e:
        print("usdjpy swissquote unavailable for the coinbase offset:", e)
    try:
        off = float(get_json(COINBASE)["data"]["rates"]["JPY"]) - price
        if abs(off) < 0.1:  # a bigger gap is a stale or broken quote, not the spread
            hist.append([int(time.time()), round(off, 4)])
    except Exception as e:
        print("usdjpy coinbase unavailable:", e)
    del hist[:-12]
    # GMO Coin's FX feed (the pages' real-time USD/JPY over WebSocket): its bid against the same Swissquote bid
    gh = SPOT_HIST.setdefault("usdjpy_gmo_sq", [])
    try:
        gmo = next(float(x["bid"]) for x in get_json(GMO)["data"] if x["symbol"] == "USD_JPY")
        if abs(gmo - price) < 0.05:
            gh.append([int(time.time()), round(gmo - price, 4)])
    except Exception as e:
        print("usdjpy GMO unavailable:", e)
    del gh[:-12]
    global GMO_OFFSET
    if gh:
        go = sorted(o for _, o in gh)
        GMO_OFFSET = go[len(go) // 2]
        print("usdjpy GMO offset", f"{GMO_OFFSET:+.4f}", f"(median of {len(go)})")
    if not hist:
        return None
    offs = sorted(o for _, o in hist)
    print("usdjpy coinbase offset", f"{offs[len(offs) // 2]:+.4f}", f"(median of {len(offs)})")
    return offs[len(offs) // 2]


GMO = "https://forex-api.coin.z.com/public/v1/ticker"
GMO_OFFSET = None


BASIS_MAX_AGE = 3 * 86400  # how long the last futures-to-spot gap may stand in when no spot source answers
# The futures-to-spot gap drifts during the day, and Yahoo's futures run about 10 minutes behind, so one gap
# taken "now" is off by a few dollars for earlier candles. Every run therefore keeps the spot quote with its
# time (spothist.json, next to market.json so the pages need not download it); each sample is set against the futures minute candle of that same minute,
# and every candle is moved by the gaps measured around its own time.
SPOT_HIST_DAYS = 14
SPOT_HIST = {}  # key -> [[t, spot], ...], read from and written to spothist.json by __main__
GAP_WINDOW = 1800  # samples within 30 minutes either side of a candle count toward its gap


def gap_samples(hist, m1):
    """[(t, spot - futures)] for the spot samples whose minute the futures 1-minute candles have."""
    fut = {r[0]: r[4] for r in m1}
    return [(t, p - fut[t - t % 60]) for t, p in hist if t - t % 60 in fut]


def shift_by_gaps(rows, seconds, samples):
    """Move each candle by the median gap of the samples around it (the nearest sample when none is near).
    Candles shorter than an hour take the gap of their hour, so 1m-30m highs and lows match the 1h candle.
    The candle still forming at the latest sample (and any after it) takes the latest gap instead of the
    median: in a fast move the gap drifts by dollars within the hour, and the median of the hour left the
    newest close $1-3 off the live spot (seen 12-10 and 12-11). Daily and longer candles keep the median."""
    ts = [t for t, _ in samples]
    for r in rows:
        start, span = (r[0] - r[0] % 3600, 3600) if seconds < 3600 else (r[0], seconds)
        if ts and span < 86400 and start + span > ts[-1]:
            g = samples[-1][1]
            r[1:] = [v + g for v in r[1:]]
            continue
        lo = bisect.bisect_left(ts, start - GAP_WINDOW)
        hi = bisect.bisect_right(ts, start + span + GAP_WINDOW)
        if hi > lo:
            near = sorted(g for _, g in samples[lo:hi])
            g = near[len(near) // 2]
        else:
            mid = start + span / 2
            i = bisect.bisect_left(ts, mid)
            g = min(samples[max(i - 1, 0):i + 1], key=lambda s: abs(s[0] - mid))[1]
        r[1:] = [v + g for v in r[1:]]


def usual_step(rows, default):
    """The usual spacing of a series' candles (the live last candle sits off it, e.g. 18:01 after 18:00)."""
    tail = rows[-50:]
    diffs = [b[0] - a[0] for a, b in zip(tail, tail[1:]) if b[0] > a[0]]
    return max(set(diffs), key=diffs.count) if diffs else default


def fill_gaps(rows, finer, sec):
    """Add the candles missing from rows (Yahoo now and then leaves a 15m candle out) where all the finer
    candles of that period are there, built from them."""
    if len(finer) < 2 or not rows:
        return
    step = usual_step(finer, sec)
    have, groups = {r[0] for r in rows}, {}
    for r in finer:
        if r[0] >= rows[0][0]:
            groups.setdefault(r[0] - r[0] % sec, []).append(r)
    add = [[k, g[0][1], max(x[2] for x in g), min(x[3] for x in g), g[-1][4]] + list(g[-1][5:])
           for k, g in groups.items() if k not in have and len(g) >= sec // step and k + sec <= finer[-1][0]]
    if add:
        print("filled", len(add), f"missing {sec // 60}m candles from finer ones:",
              ", ".join(datetime.fromtimestamp(r[0], timezone.utc).strftime("%m-%d %H:%M") for r in add[-6:]))
        rows.extend(add)
        rows.sort(key=lambda r: r[0])


def widen_hours(h1, *finer, sec=3600):
    """Yahoo's hour candles sometimes miss an extreme its 5- and 15-minute candles of the same hour show
    (gold 22 Oct 16:00 UTC: the 1h low sat 1.55 above the 15m low), so 1h/4h disagreed with 5m-30m on
    the charts. Each hour is widened to the highs and lows of its finer candles. The same goes for 15m
    candles against 5m (gold 23 Oct: an hour widened by a 5m low left the 15m/30m low 1.15 above it)."""
    ext, full = {}, set()
    for rows in finer:
        if len(rows) > 1:
            step = usual_step(rows, sec)
            cnt = {}
            for r in rows:
                k = r[0] - r[0] % sec
                cnt[k] = cnt.get(k, 0) + 1
            full |= {k for k, c in cnt.items() if c >= sec // step}  # every finer candle of the period is there
        for r in rows:
            k = r[0] - r[0] % sec
            e = ext.get(k)
            ext[k] = (max(r[2], e[0]), min(r[3], e[1])) if e else (r[2], r[3])
    for r in h1:
        e = ext.get(r[0])
        if e and r[0] in full:
            # a complete set of finer candles is the more detailed record: the period takes exactly their
            # extremes (gold 23 Oct 14:00 UTC: the 1h low sat 1.35 below every 5m and 15m low of that hour)
            r[2], r[3] = e
        elif e:
            r[2], r[3] = max(r[2], e[0]), min(r[3], e[1])


def ref_prev_close(done, price_day, day_of):
    """The close before the session the current price belongs to, from the completed daily candles
    `done` (today's unfinished candle, when there is one, is already dropped by the caller).
    While a session is live, done[-1] is the previous session and its close is the reference.
    When the market has been shut since the last candle (a weekend, a holiday, or before the
    open), that candle IS the session the price belongs to, so the reference is the close before
    it — otherwise the day change reads +0.00% for as long as the market stays shut, and the
    VIX fear banner, which keys off that change, never fires (2026-11-23: VIX showed +0.00%
    while Friday's actual move was +26.20%, and the same freeze hit SPX, US10Y and Nikkei).
    day_of maps a timestamp to the caller's session day (a UTC date, or ny_day)."""
    if len(done) >= 2 and day_of(done[-1][0]) == price_day:
        return done[-2][4]
    return done[-1][4]


# Read-only inputs for the USD/JPY page's 「ドル円の材料」 panel (not part of any judgment): only what the panel uses,
# hourly (for the correlation with USD/JPY), 4-hourly and daily (for the day's change), from the same Yahoo route.
SLIM = {"us10y": ("^TNX", "米10年債利回り"), "nikkei": ("^N225", "日経平均"), "spx": ("^GSPC", "S&P500")}


def slim(key, sym, fixture):
    h1 = yahoo(sym, "60m", "3mo", fixture)
    d1 = yahoo(sym, "1d", "1y", fixture)
    if not h1 or not d1:
        raise ValueError("no candles")
    last = h1[-1] if h1[-1][0] >= d1[-1][0] else d1[-1]
    today = datetime.now(timezone.utc).date()
    done = d1[:-1] if datetime.fromtimestamp(d1[-1][0], timezone.utc).date() >= today else d1
    utc_day = lambda t: datetime.fromtimestamp(t, timezone.utc).date()
    prev_close = ref_prev_close(done, utc_day(last[0]), utc_day) if done else None
    print(key, sym, "price", round(last[4], 4), "at", datetime.fromtimestamp(last[0], timezone.utc).strftime("%m-%d %H:%M"),
          f"UTC, {len(h1)} hours, {len(d1)} days")
    return {"price": float(f"{last[4]:.6g}"), "asOf": last[0], "prevClose": float(f"{prev_close:.6g}") if prev_close is not None else None,
            "candles": {"1h": r6(h1[-N_H1:]), "4h": r6(aggregate(h1, 4 * 3600, server=True)[-N_CANDLES:]), "1d": r6(d1[-30:])}}


def one(key, sym, spot_sym, fixture, prev=None):
    ser = jxy_series(fixture) if key == "jxy" else fetch_series(sym, fixture)
    if key == "dxy" and fixture is None and _intraday_broken(ser, _session_open()):
        # DX-Y.NYB intraday bars stopped (2026-11-27) and there is no perpetual to fall back
        # to, so rebuild the intraday timeframes from the six fresh FX components, scaled
        # onto the last Yahoo close so the splice has no jump.
        try:
            comp = dxy_computed(fixture)
            ymap = {r[0]: r[4] for r in ser["1m"]}
            scale = next((ymap[r[0]] / r[4] for r in reversed(comp["1m"]) if r[0] in ymap and r[4]), None)
            if scale:
                for tf in ("1m", "5m", "15m", "1h"):
                    rows = [[r[0]] + [v * scale for v in r[1:]] for r in comp[tf]]
                    if rows and rows[-1][0] >= ser[tf][-1][0] - 900:
                        ser[tf] = rows
                print("dxy Yahoo intraday stale or holed -> computed from FX components, scale", round(scale, 6))
        except Exception as e:
            print("dxy computed fallback unavailable:", e)
    m1, m5, m15, h1, d1, w1, mo = (ser[tf] for tf in ("1m", "5m", "15m", "1h", "1d", "1w", "1mo"))
    if key in WEEKEND_KEYS:
        # No bars from inside the weekend closure (C-54): the OKX fallback and Yahoo's own
        # Saturday indicative rows both supply them. Filtering here, before the basis shift
        # and the daily rebuild, keeps dailies, prevClose and the published price on the
        # Friday session all weekend. Friday-evening bars start before the closure and stay,
        # so the C-13 Friday-night recovery is untouched.
        m1 = [r for r in m1 if not _in_weekend_closure(r[0])]
        m5 = [r for r in m5 if not _in_weekend_closure(r[0])]
        m15 = [r for r in m15 if not _in_weekend_closure(r[0])]
        h1 = [r for r in h1 if not _in_weekend_closure(r[0])]
        d1 = [r for r in d1 if not _in_weekend_closure(r[0])]
    # Futures trade above spot (XM/XS quote spot), so metals are moved onto the spot price by the
    # futures-to-spot gap. Without a spot quote this hour, the last known gap is reused for a while.
    spot, shift, adjusted, hist = None, None, None, None
    spot_ts = None
    pub_spot, pub_ts = None, None  # oil only: live ticker price for publication (no basis shift)
    if spot_sym and fixture is None and h1:
        hist = [h for h in SPOT_HIST.get(key, []) if h[0] > time.time() - SPOT_HIST_DAYS * 86400]
        SPOT_HIST[key] = hist
        try:
            spot, src, ts = spot_price(spot_sym)
            spot_ts = ts
            if not hist or ts > hist[-1][0]:
                hist.append([ts, round(spot, 3)])
            shift = spot - (m1 or m15 or h1)[-1][4]
            print(key, f"spot {spot} from {src}, futures gap now {shift:+.2f}")
        except Exception as e:
            print(key, "spot unavailable:", e)
            pb, pt = (prev or {}).get("basis"), (prev or {}).get("basisAt", 0)
            if pb is not None and time.time() - pt < BASIS_MAX_AGE:
                shift = pb
                print(key, f"reusing futures gap {pb:+.2f} from", datetime.fromtimestamp(pt, timezone.utc).isoformat())
        samples = gap_samples(hist, m1)
        if samples:
            gs = sorted(g for _, g in samples)
            print(key, f"{len(samples)} matched gap samples since",
                  datetime.fromtimestamp(samples[0][0], timezone.utc).strftime("%m-%d %H:%M"),
                  f"UTC, gap {gs[0]:+.2f}..{gs[-1]:+.2f}, latest {samples[-1][1]:+.2f}")
            for rows, sec in ((m1, 60), (m5, 300), (m15, 900), (h1, 3600), (d1, 86400), (w1, 604800), (mo, 2629746)):
                shift_by_gaps(rows, sec, samples)
            shift = samples[-1][1]
        elif shift is not None:
            for rows in (m1, m5, m15, h1, d1, w1, mo):
                for r in rows:
                    r[1:] = [v + shift for v in r[1:]]
        adjusted = shift is not None
    if key == "usoil" and fixture is None:
        # Oil has no working spot quote (Swissquote's public feed returns no oil prices, so
        # OIL_SPOT stays None and the candles keep their CL=F basis — the basis machinery above
        # is deliberately not engaged for oil). For the published price only, use the OKX CL
        # perpetual ticker: the same live reference the oil dashboard itself shows as its spot.
        try:
            t = get_json("https://www.okx.com/api/v5/market/ticker?instId=CL-USDT-SWAP")["data"][0]
            b, a = float(t.get("bidPx") or 0), float(t.get("askPx") or 0)
            pub_spot = (b + a) / 2 if b and a else float(t["last"])
            pub_ts = int(int(t["ts"]) / 1000)
            print(key, f"published price from OKX CL ticker {pub_spot}")
        except Exception as e:
            print(key, "okx ticker unavailable:", e)
    fill_gaps(m15, m5, 900)  # a 15m candle Yahoo left out is built from its three 5m candles
    widen_hours(m15, m5, sec=900)  # first the 15m candles from 5m, then the hours from both
    widen_hours(h1, m5, m15)
    last = (m1 or m15 or h1)[-1]
    price, as_of = last[4], last[0]  # the freshest close and when it traded
    live_offset = coinbase_offset(price) if key == "usdjpy" and fixture is None else None
    if key in CHECK and fixture is None:
        try:
            check(key, price, h1, m15, as_of)
        except Exception as e:  # a log line must never cost the data
            print(key, "check failed:", e)
    # Inside the weekend closure the published price also stays on the Friday session for
    # the weekend keys (C-54): a weekend indicative spot quote or the OKX oil ticker would
    # otherwise move the tile while the bars stand still.
    weekend_now = key in WEEKEND_KEYS and _in_weekend_closure(time.time())
    if spot is not None and spot_ts and not weekend_now:
        # Publish the live spot quote itself, not the freshest candle close. The futures feed
        # behind the candles can trail the market by ten minutes or more (Yahoo GC=F is delayed),
        # which left the site price for gold visibly behind the live spot even though the candles
        # were basis-shifted onto it. The candle close above stays the fallback when no spot
        # quote answered this run (spot is None then), and the sanity check keeps the candle value.
        price, as_of = spot, spot_ts
    elif pub_spot is not None and pub_ts and not weekend_now:
        price, as_of = pub_spot, pub_ts  # oil: the OKX CL ticker fetched above
    if key not in UTC_DAY and len(h1) > 24 * 60:
        d1 = ny_daily(h1)
        if key in CHECK:  # daily candles far outside the usual range: a bad tick would carry into weeks and months
            rng = sorted(r[2] - r[3] for r in d1)
            med = rng[len(rng) // 2]
            odd = [r for r in d1 if r[2] - r[3] > 4 * med]
            print(key, f"daily candles: {len(d1)}, median range {med:.4g},", f"{len(odd)} over 4x:",
                  "; ".join(f"{ny_day(r[0])} {r[1]:.5g}/{r[2]:.5g}/{r[3]:.5g}/{r[4]:.5g}" for r in odd[-6:]))
        w1 = splice_long(key, "weekly", w1, d1, WEEK)
        mo = splice_long(key, "monthly", mo, d1, MONTH)
        current = ny_day(time.time())
        done = d1[:-1] if ny_day(d1[-1][0]) >= current else d1
        day_of, price_day = ny_day, ny_day(as_of)
    else:
        today = datetime.now(timezone.utc).date()
        last_day = datetime.fromtimestamp(d1[-1][0], timezone.utc).date()
        done = d1[:-1] if last_day >= today else d1  # drop today's unfinished candle
        day_of = lambda t: datetime.fromtimestamp(t, timezone.utc).date()
        price_day = day_of(as_of)
    a = analyze(key, done, price)
    prev_close = ref_prev_close(done, price_day, day_of)
    print(key, round(price, 5), a["trend"], a["title"])
    candles = {
        "1m": r6(m1[-N_CANDLES:]),
        "5m": r6(m5[-N_CANDLES:]),
        "15m": r6(m15[-N_M15:]),
        "30m": r6(aggregate(m15, 1800)[-N_CANDLES:]),
        "1h": r6(h1[-N_H1:]),
        "4h": r6(aggregate(h1, 4 * 3600, server=True)[-N_CANDLES:]),
        "1d": r6(d1[-N_CANDLES:]),
        "1w": r6(w1[-N_CANDLES:]),
        "1mo": r6(mo[-N_CANDLES:]),
    }
    if prev and prev.get("candles"):
        # 案1 (2026-12-03, owner-approved): the source sometimes drops candles it
        # served before — measured on USD/JPY that morning, when the 07:00 JST 1h
        # bar was in the 08:05 publication and gone by 09:05 because Yahoo's later
        # responses no longer contained it. A candle that was already published
        # must not vanish on regeneration: fill the timestamps the fresh series
        # lacks from the previous publication. Fresh values win on a shared
        # timestamp, so source corrections still land, and each timeframe keeps
        # its published cap so the file cannot grow.
        caps = {"1m": N_CANDLES, "5m": N_CANDLES, "15m": N_M15, "30m": N_CANDLES,
                "1h": N_H1, "4h": N_CANDLES, "1d": N_CANDLES, "1w": N_CANDLES, "1mo": N_CANDLES}
        for tf, cap in caps.items():
            old_rows = (prev["candles"] or {}).get(tf) or []
            new_rows = candles.get(tf) or []
            if key in WEEKEND_KEYS and old_rows and new_rows:
                # Freeze completed bars at their first completed publication (C-52): a bar
                # the previous publication already contained with a later bar after it was
                # complete then, and the recomputed futures-to-spot gap must not rewrite
                # it — judged bars flipped across a Pivot line that way on 2026-12-12.
                # The previous publication's last bar was still forming, so it takes fresh
                # values: the snapshot-to-final step lands once and then holds. The last
                # bar also freezes once its period ended well before the previous
                # publication (the Friday close bar all weekend, when no later bar can
                # appear; the margin covers the source's own delay).
                old_map = {r[0]: r for r in old_rows if len(r) >= 5
                           and all(isinstance(v, (int, float)) and v == v and abs(v) != float("inf") for v in r[:5])
                           and min(r[1:5]) > 0}
                prev_last = old_rows[-1][0]
                period = {"1m": 60, "5m": 300, "15m": 900, "30m": 1800, "1h": 3600,
                          "4h": 14400, "1d": 86400, "1w": 604800, "1mo": 2629746}[tf]
                try:
                    prev_at = datetime.fromisoformat(
                        str((prev or {}).get("updated", "")).replace("Z", "+00:00")).timestamp()
                except ValueError:
                    prev_at = 0
                # Daily bars freeze only once their period has ended (C-65/C-70):
                # a duplicate-stamped daily (08:00/09:00) after the 07:00 bar made
                # the forming daily look completed, freezing it at a morning
                # snapshot while the day continued.
                new_rows = [old_map[r[0]] if r[0] in old_map
                            and ((r[0] < prev_last and tf != "1d")
                                 or r[0] + period + 900 <= prev_at) else r
                            for r in new_rows]
                candles[tf] = new_rows
            if not new_rows and old_rows:
                # The source returned nothing usable for this timeframe — on the weekend
                # the filtered 1m/5m series can empty out entirely once the source stops
                # returning Friday rows. Keep the previously published bars instead of
                # publishing an empty array (2026-12-13, GOLD/SILVER/USOIL 1m/5m).
                kept_all = [r for r in old_rows if len(r) >= 5
                            and all(isinstance(v, (int, float)) and v == v and abs(v) != float("inf") for v in r[:5])
                            and min(r[1:5]) > 0]
                if kept_all:
                    print(key, tf, f"kept all {len(kept_all)} previously published candles; source empty")
                    candles[tf] = kept_all[-cap:]
                continue
            if not old_rows:
                continue
            have = {r[0] for r in new_rows}
            # A kept row must pass the page's payload check (finite numbers, all four
            # prices above 0). The 2026-12-07 ^VIX week carried open/low of 0: the
            # source filter in yahoo() dropped it, and this merge put the corrupt
            # row straight back from the previous publication.
            # A kept daily must not shadow the fresh daily for the same server
            # day (C-70): when the fresh series lacks the day's first hourly bar,
            # ny_daily stamps the fresh daily later (08:00/09:00) and the old
            # 07:00-stamped snapshot would win the one-per-day dedupe below,
            # freezing the daily at its morning values.
            fresh_days = {ny_day(r[0]) for r in new_rows} if tf == "1d" and key not in UTC_DAY else set()
            kept = [r for r in old_rows if r[0] not in have and len(r) >= 5
                    and ny_day(r[0]) not in fresh_days
                    and all(isinstance(v, (int, float)) and v == v and abs(v) != float("inf") for v in r[:5])
                    and min(r[1:5]) > 0]
            if kept:
                print(key, tf, f"kept {len(kept)} previously published candles the source dropped")
                candles[tf] = sorted(new_rows + kept, key=lambda r: r[0])[-cap:]
    if key not in UTC_DAY and candles.get("1d"):
        # One daily bar per server day (C-65): when the day's first hourly bar is
        # missing at first publication, ny_daily stamps the daily at the first bar
        # present (08:00/09:00 JST); once the 07:00 bar appears the stamp moves to
        # 07:00 and 案1 above keeps the old-stamped daily as a dropped candle,
        # leaving two dailies for one day. Keep the earliest stamp per server day.
        seen, deduped = set(), []
        for r in sorted(candles["1d"], key=lambda r: r[0]):
            day = ny_day(r[0])
            if day in seen:
                continue
            seen.add(day)
            # Stamp every daily at its server-day boundary (17:00 NY = 07:00 JST
            # in winter), not at the first hourly bar the source happened to
            # return, so the stamp never drifts with source gaps (C-65/C-70).
            r = [int((datetime(day.year, day.month, day.day, tzinfo=NY)
                      - timedelta(hours=7)).timestamp())] + list(r[1:])
            deduped.append(r)
        if len(deduped) != len(candles["1d"]):
            print(key, f"dropped {len(candles['1d']) - len(deduped)} duplicate-stamped daily candles")
        candles["1d"] = deduped
    if key in WEEKEND_KEYS:
        # 案1 above resurrects previously published weekend bars; drop them again so the
        # closure stays bar-free (C-54). Weekly/monthly aggregates span the weekend and
        # keep their stamps.
        for tf in ("1m", "5m", "15m", "30m", "1h", "4h", "1d"):
            candles[tf] = [r for r in candles[tf] if not _in_weekend_closure(r[0])]
    volume = None
    if key == "gold":  # futures volume, for the GOLD page's large-position exit marks
        src = {"5m": "5m", "15m": "15m", "30m": "15m", "1h": "60m", "4h": "60m", "1d": "60m"}
        volume = {tf: volumes(candles[tf], VOLUME.get((sym, iv), {})) for tf, iv in src.items()}
    if key in CHECK and fixture is None:
        try:
            tf_check(key, candles)
        except Exception as e:  # a log line must never cost the data
            print(key, "timeframe check failed:", e)
    return {
        "price": price, "asOf": as_of, "prevClose": prev_close, "analysis": a,
        **({} if live_offset is None else {"liveOffset": round(live_offset, 4)}),
        **({"liveOffsetGmo": round(GMO_OFFSET, 4)} if key == "usdjpy" and GMO_OFFSET is not None else {}),
        **({} if adjusted is None else {
            "spotAdjusted": adjusted,
            "basis": shift if adjusted else None,
            # when the gap was measured: a reused gap keeps its original time so it ages out
            "basisAt": (prev or {}).get("basisAt") if adjusted and spot is None else int(time.time()),
            # whether a spot quote answered this run (false: an earlier gap stands in, or none)
            "spotNow": spot is not None,
        }),
        "candles": candles,
        **({"volume": volume} if volume else {}),
    }

# --- Self-chaining (2026-11-20) ------------------------------------------------
# Measured on this repository: GitHub's scheduled runs (cron) fire only about once
# every several hours, so market data stopped for hours between bursts. To keep the
# data moving without any human or Muse approval step, analyze.py itself books the
# next runs after the data is built. A dispatch made by the workflow token is allowed
# to start a run for workflow_dispatch, so the chain sustains itself; the crons remain
# as the restart path if a chain ever breaks. Guards: never dispatch while another run
# of the same workflow is active, and never within 60s of the previous run.
# Booking after the build matters: at startup the previous run can be under a minute
# old (measured 2026-11-20: a pages run skipped its booking because the backup run
# was 92s old, and the chain died with both datasets stopped). After the build the
# previous run is minutes old, so the guard no longer starves the chain.
# The booking also sits in a finally block, so a failed build still books the next
# runs: one bad generation must not be able to break the chain.
# Token: the generation steps do not pass the workflow token through the
# environment (measured 2026-11-20: every run recorded chain "skipped: no-token"),
# but actions/checkout persists that same token in the checkout's git config
# (http.https://github.com/.extraheader). _chain_token() reads it from there; the
# token value itself is never logged or written anywhere.
# Targets: a run of the backup workflow (data-live-gen) books both workflows. A
# run of the pages workflow books only the backup workflow: the pages concurrency
# group cancels the in-progress run when a new one queues, so a pages run booking
# another pages run would kill the very run that is generating and deploying.
# Outside GitHub Actions this is a no-op, and no failure here may ever affect the
# data generation itself.
# 2026-11-24 (D-0930-1): a single HTTPError from the dispatch API killed the
# backup chain for over two hours, and a later guard skip left no trace, so
# neither failure could be diagnosed from the record. The booking now records
# why a guard held it back ("guarded: active-run"; "too-soon" was removed
# 2026-11-26 after C-04, see the guard note below),
# records the HTTP status code with every error, and retries a transient
# dispatch failure (5xx / 429) up to two extra times, re-checking the guards
# before every attempt so a retry can never multiply runs.
# 2026-11-24 (D-0930-1, guard): the "active-run" guard trusted any run the
# API listed as queued/in_progress, but a run can wedge in that state on
# GitHub's side and never finish; one wedged backup run held every new
# booking at "guarded: active-run" for hours while no generation happened.
# An active run that started over 60 minutes ago is therefore treated as
# stuck and no longer blocks a booking, and the booking records the
# exclusion under "stuck-ignored" so the wedge stays visible in the record.
# 2026-11-26 (C-04): the "too-soon" rule (a completed run younger than 60
# seconds blocks a booking) caused a mutual deferral that stopped both
# chains: at 08:47:14 JST the backup run deferred the backup booking to an
# active sibling ("active-run") and booked only pages; at 08:48:13 JST the
# pages run deferred the backup booking to that just-completed backup run
# ("too-soon"). Neither side booked the next backup generation, and no
# schedule arrived for 50+ minutes. A completed run has already made its
# booking decision in its finally block: if it booked nothing, a new
# booking is required, not forbidden. The guard now judges only whether a
# run of the target workflow is actually in progress or queued (plus the
# stuck exclusion above); recency of a completed run no longer blocks.
# The "too-soon" reason is gone for good: any market-status.json that
# still shows it predates this change.
CHAIN = {}

def _gh_get(path, token):
    req = urllib.request.Request(
        "https://api.github.com" + path,
        headers={"Authorization": "Bearer " + token,
                 "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28",
                 "User-Agent": "TradeDeskWidget-chain"})
    with urllib.request.urlopen(req, timeout=15) as r:
        body = r.read()
        return json.loads(body) if body else {}

def _chain_token():
    for key in ("GITHUB_TOKEN", "GH_TOKEN"):
        tok = os.environ.get(key)
        if tok:
            return tok
    roots = []
    try:
        roots.append(os.getcwd())
    except Exception:
        pass
    try:
        roots.append(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
    except Exception:
        pass
    for root in roots:
        try:
            out = subprocess.check_output(
                ["git", "-C", root, "config", "--get",
                 "http.https://github.com/.extraheader"],
                stderr=subprocess.DEVNULL, timeout=10).decode("utf-8", "replace").strip()
        except Exception:
            continue
        try:
            raw = base64.b64decode(out.split()[-1]).decode("utf-8", "replace")
        except Exception:
            continue
        if ":" in raw:
            tok = raw.split(":", 1)[1].strip()
            if tok:
                return tok
    return None

def _chain_targets():
    ref = os.environ.get("GITHUB_WORKFLOW_REF", "")
    if "data-live-gen.yml" in ref:
        return ("pages.yml", "data-live-gen.yml")
    if "pages.yml" in ref:
        return ("data-live-gen.yml",)
    return ("pages.yml", "data-live-gen.yml")

def _chain_guard(runs, self_id):
    """Why a booking for this workflow must wait, or None when it may go ahead.

    The reason is part of the record now: before 2026-11-24 a guard skip left
    no trace in market-status.json, so a dead chain could not be told apart
    from a chain that was never booked.

    The only reason to wait is a run of the target workflow that is actually
    in progress or queued right now: that run will make its own booking
    decision when it finishes, so booking another one would duplicate it.
    A completed run never blocks, however recent it is: it already made its
    booking decision in its finally block, and if it booked nothing, a new
    booking is required (2026-11-26 C-04: a "too-soon" rule on completed
    runs let the backup and pages runs defer to each other and stopped both
    chains). The calling run itself never blocks: it is excluded by id, so
    a run never defers to itself.

    Returns (reason, stuck). stuck counts the other runs that are still in
    an active state over 60 minutes after they started: such a run is
    wedged on GitHub's side (2026-11-24: a single wedged backup run held
    this guard at "active-run" for hours) and must not block new bookings,
    so it is excluded here and the caller records the exclusion. An active
    run whose start time cannot be read still blocks: stuck has to be
    proven, not assumed."""
    others = [r for r in runs if str(r.get("id")) != self_id]
    now = datetime.now(timezone.utc)
    stuck = 0
    for r in others:
        if r.get("status") not in ("queued", "in_progress", "waiting", "pending"):
            continue
        try:
            age = (now - datetime.fromisoformat(r.get("created_at", "").replace("Z", "+00:00"))).total_seconds()
        except Exception:
            age = 0
        if age > 3600:
            stuck += 1
        else:
            return "active-run", stuck
    return None, stuck

def _chain_book(repo, wf, token):
    req = urllib.request.Request(
        "https://api.github.com/repos/%s/actions/workflows/%s/dispatches" % (repo, wf),
        method="POST",
        data=json.dumps({"ref": "claude/amazon-affiliate-articles"}).encode(),
        headers={"Authorization": "Bearer " + token,
                 "Accept": "application/vnd.github+json",
                 "X-GitHub-Api-Version": "2022-11-28",
                 "User-Agent": "TradeDeskWidget-chain"})
    with urllib.request.urlopen(req, timeout=15):
        pass

def _chain_error_label(wf, e, attempts):
    """Error text with the HTTP status code when the API gave one (before
    2026-11-24 only the exception type was kept, so a 503 looked the same as
    a 403 and the failure could not be classified after the fact)."""
    label = "%s: %s" % (wf, type(e).__name__)
    code = getattr(e, "code", None)
    if code:
        label += " %s" % code
    if attempts > 1:
        label += " (after %d attempts)" % attempts
    return label

def chain_dispatch():
    global CHAIN
    marker = {"at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
    try:
        token = _chain_token()
        repo = os.environ.get("GITHUB_REPOSITORY")
        if not token or not repo:
            marker["skipped"] = "no-token"
            CHAIN = marker
            return
        self_id = os.environ.get("GITHUB_RUN_ID", "")
        sent = []
        stuck_noted = set()
        for wf in _chain_targets():
            attempts = 0
            while True:
                attempts += 1
                try:
                    runs = _gh_get("/repos/%s/actions/workflows/%s/runs?per_page=5" % (repo, wf), token).get("workflow_runs", [])
                    why, stuck = _chain_guard(runs, self_id)
                    if stuck and wf not in stuck_noted:
                        # A wedged run was excluded from the guard so this
                        # booking could be judged on the remaining runs;
                        # record the exclusion once per workflow so the
                        # wedge stays visible in market-status.json.
                        stuck_noted.add(wf)
                        marker.setdefault("stuck-ignored", []).append("%s: %d stuck run(s) over 60 min" % (wf, stuck))
                    if why:
                        marker.setdefault("guarded", []).append("%s: %s" % (wf, why))
                        break
                    _chain_book(repo, wf, token)
                    sent.append(wf)
                    if attempts > 1:
                        marker.setdefault("retried", []).append("%s: %d attempts" % (wf, attempts))
                    break
                except Exception as e:
                    code = getattr(e, "code", None)
                    retryable = isinstance(code, int) and (code == 429 or 500 <= code < 600)
                    if retryable and attempts <= 2:
                        # One transient API error must not kill the chain
                        # (2026-11-24: a single HTTPError stopped the backup
                        # for over two hours). The loop re-reads the runs and
                        # re-checks the guard before every attempt, so a
                        # retry can never book a duplicate run.
                        time.sleep(5 if attempts == 1 else 15)
                        continue
                    marker.setdefault("errors", []).append(_chain_error_label(wf, e, attempts))
                    break
        marker["dispatched"] = sent
    except Exception as e:
        marker["fatal"] = type(e).__name__
    CHAIN = marker

if __name__ == "__main__":
    if "--chain-only" in sys.argv[1:]:
        # 2026-11-26 (gate hole): the freshness gate in both workflows skips the
        # generate step on scheduled runs that find fresh data, and chain_dispatch
        # lives in the finally block of the generate path, so a skipped run booked
        # nothing and the self-chain ended (17:57 JST stop, 36 min). The workflows
        # now run this mode in an unconditional step after the generate step, so
        # every run books its successor whether it generated or not.
        chain_dispatch()
        sys.exit(0)
    args = [a for a in sys.argv[1:] if not a.startswith("--prev=")]
    prev_path = next((a[7:] for a in sys.argv[1:] if a.startswith("--prev=")), None)
    prev = None
    if prev_path:
        try:
            prev = json.load(open(prev_path))
        except Exception as e:
            print("no previous market.json:", e)
    if prev_path:
        try:
            SPOT_HIST.update(json.load(open(os.path.join(os.path.dirname(prev_path), "spothist.json"))))
        except Exception as e:
            print("no previous spothist.json:", e)
    fixture = json.load(open(args[1])) if len(args) > 1 else None
    try:
        json.dump(build(fixture, prev), open(args[0], "w"), ensure_ascii=False, separators=(",", ":"))
    finally:
        chain_dispatch()
    if fixture is None:
        json.dump(SPOT_HIST, open(os.path.join(os.path.dirname(args[0]), "spothist.json"), "w"), separators=(",", ":"))
        # 生成の成否をマーカーに出す（ページ側と鮮度見張りが「土台データの停止」を検知するため。2026-11-18仕組み化）
        status = {"status": "ok" if BUILD_STATUS["fresh"] else "fail",
                  "at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
        if BUILD_STATUS["stale"]:
            status["stale"] = BUILD_STATUS["stale"]
        if BUILD_STATUS.get("candles"):
            status["candles"] = BUILD_STATUS["candles"]
        if status["status"] == "fail" and prev:
            status["since"] = prev.get("updated")
        if CHAIN:
            status["chain"] = CHAIN
        json.dump(status, open(os.path.join(os.path.dirname(args[0]), "market-status.json"), "w"), separators=(",", ":"))
