# 成約率改善30件の計測基盤（4番・5番）

Desk One本体とは別の場所です。Desk Oneのコードには触れません。外部への送信・ログインはしません。

**このリポジトリは公開です。** 売上・クリックの実数（レポートCSV・出力）は `.gitignore` で除外し、コミットしません。

## ① 4番：媒体別「クリック→注文」週次台帳

```bash
cd metrics/conversion
node weekly_ledger.js            # data/raw/*.csv → out/weekly_ledger.csv / .md
```

- 入力：`data/raw/<媒体>__<任意>.csv`（媒体は `rakuten` / `amazon` / `note`）。1ファイル＝1媒体。
- 必要な列：日付と、クリック数・注文数のどちらか（列名の候補は `lib.js` の `ALIASES`）。
- 列名が合わない時は推測せず止まり、実際の列名を表示します → `ALIASES` に1語足して対応。
- 週は月曜始まり。データの無い媒体・日は「未確認」。クリック0の週は転換率「—」。

## ② 5番：Amazonクリックの内訳と、リンク先の価格・在庫点検

```bash
node amazon_clicks.js --clicks data/links/amazon_clicks.csv --map data/links/link_map.csv --expect 49 --check
```

- `--clicks`：アソシエイトの商品別クリックレポート（ASIN・クリック数の列）。
- `--map`：ASIN→投稿の対応表（列 `asin,post_id,url`）。対応の無い品は投稿「未確認」。
- `--expect 49`：合計が実測と違えば「不一致」と出し、終了コード3。
- `--check`：商品ページを2秒間隔で開き、価格・在庫を読む。開けない・ボット確認・読めない時は「未確認」（人が確認）。3件続けて開けなければ止まる。

## テスト

```bash
node --test tests/*.test.js
```

## 未確認

- 楽天・Amazon・noteのレポートの正確な列名（実物のCSVが届いたら合わせる）。
- この作業環境からは amazon.co.jp と note.com につながらない。`--check` はつながる環境で実行が必要。
