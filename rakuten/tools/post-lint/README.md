# 投稿前のルール点検（post-lint）

投稿文を貼る前に、決まりに合っているかを1回で調べる道具です。投稿文は書き換えません。追加のインストールは要りません（Node.js だけ）。

## 調べること

| # | 決まり | 結果 |
|---|---|---|
| 1 | `#PR`（全角の `＃PR` も可）が入っている | ないと NG |
| 2 | `rakuten/knowledge/ng-expressions.md` の表の言葉を使っていない | 使うと NG。（ ）付きの条件がある言葉（例：ポイント〇倍）は「要確認」 |
| 3 | 楽天ROOM には楽天市場のリンクだけ | ほかのリンクは NG |
| 4 | Yahoo!ショッピングのリンクは X・Threads・Instagram・Pinterest に載せない（note は可） | NG |
| 5 | もしもアフィリエイトのリンクは note と Instagram だけ | NG |
| 6 | Amazon のリンクがあれば、開示文の全文「Amazonのアソシエイトとして、〇〇は適格販売により収入を得ています。」が入っている | ないと NG |

NG表の言葉を増やしたいときは、`ng-expressions.md` の表に行を足すだけで、この道具にも反映されます。

## 使い方

```bash
cd rakuten/tools/post-lint
# ファイルで（複数可）
node post_lint.js --channel x 下書き1.txt 下書き2.txt
# 貼り付けで
pbpaste | node post_lint.js --channel room
```

媒体名：`room` / `x` / `threads` / `instagram` / `pinterest` / `note`

表示の例：

```
[NG] 下書き1.txt（媒体：x）
  × Amazon のリンクがあるのに開示文の全文がありません（例：「Amazonのアソシエイトとして、当サイトは適格販売により収入を得ています。」）
[OK] 下書き2.txt（媒体：x）
```

NG が1件でもあれば終了コードは 1 です。

## 分かっている限界

- リンクの種類はアドレスの形だけで見ます。短縮リンクの行き先が途中で変わっていても分かりません
- 「使ってみた（未使用品）」のように、事実かどうかは道具では判断できません。「要確認」として出すので、人が確かめてください
- 価格が正しいかは見ません（価格チェッカー `../price-check` を使ってください）

## テスト

```bash
node --test tests/*.test.js
```

## 投稿前ゲート（gate.js、H-08・observe 用）

投稿1件を入れると、post-lint と価格チェッカーの結果・投稿の履歴・番犬の判断をまとめて、**PASS（投稿可）／REVIEW（人手確認）／BLOCK（投稿禁止）** と理由の一覧を返します。observe の間は投稿を止めず、判定を記録するだけです。post-lint（`lib.js`・`post_lint.js`）と価格チェッカーの動きは変えていません。

```bash
node gate.js --channel room --meta meta.json \
  --price ../price-check/out/price_check_<日時>.json \
  --history history.jsonl --watchdog watchdog.json 投稿文.txt
```

終了コード：0＝PASS、1＝REVIEW、2＝BLOCK、3＝使い方・入力の誤り。判定は `gate-results.jsonl`（`--log` で変更、`--no-log` で記録しない）に1件1行で追記します。記録には売上・報酬の数字を入れません。

| 入力 | 中身 |
|---|---|
| 投稿文（ファイル） | 投稿の本文そのもの |
| `--meta`（JSON） | `item_url`、`item_name`、`stated_price_yen`・`stated_list_price_yen`・`stated_discount_pct`（本文に書いた価格・通常価格・割引率）、`asin`（任意）、`campaignId`・`trackingId`・`postId`、`approval`（`承認済み` で通過）、`asset_id`（素材の識別子） |
| `--price`（任意） | 価格チェッカーの出力 JSON。`post_id` か `item_url` が同じ行を使う |
| `--history`（任意） | 過去の投稿（JSONL・JSON配列・CSV）。列は `postId`・`channel`・`item_url`・`asset_id`・`date`（JST の日付） |
| `--watchdog`（任意） | 番犬（`ipad-widget/watchdog.js`）の最新の出力1行 |
| `gate-config.json` | 鮮度の基準（24時間超 REVIEW・72時間超 BLOCK）、媒体ごとの1日の上限（ROOM は2件、他は確定待ちで空）、登録済みURLの一覧（前方一致、確定待ちで空）。空の間はその検査を REVIEW にする |

判定の寄せ方：post-lint の NG は BLOCK、要確認は REVIEW。価格チェッカーの「差異あり」は BLOCK、「要確認」「取得不可」は REVIEW。**確かめられなかったもの（材料がない・読めない）は PASS にしない**。

| 検査 | BLOCK | REVIEW |
|---|---|---|
| 1 商品の一致 | URL・本文・メタの ASIN が食い違う | 短縮リンクで ASIN が読めない／楽天の商品名がページと合わない／メタの商品URLが本文にない |
| 2 リンク先 | http のリンク、許可済みドメイン外、登録済みURLにない | 登録済みURLの一覧が未設定 |
| 3・6 到達性・在庫 | 価格チェッカー「差異あり」（在庫なし・販売終了・リンク先不一致など） | 価格チェッカーの結果がない／要確認／取得不可 |
| 4 価格・割引率 | 本文・メタ・実測の価格が食い違う、割引率の計算が合わない | 実測価格がない、通常価格をページから読めない、メタに価格や割引率がなく照合できない |
| 5 鮮度 | 価格確認から72時間超 | 24時間超 |
| 7 セール・クーポン | 本文の期限が過ぎている | セール・クーポンの記載がある（条件は人が確認） |
| 8・9・10 表現・開示・リンク制限 | post-lint の NG | post-lint の要確認、体験談の表現（事実は人が確認） |
| 11 計測ID | `campaignId`・`trackingId`・`postId` の欠落・形の誤り | — |
| 12 重複 | 素材の識別子、または商品URL＋媒体が過去の投稿と重なる | 履歴がない、`asset_id` がない |
| 13 媒体別上限 | 当日の件数が上限に達している | 履歴がない、上限が未設定 |
| 14 承認 | — | `approval` が `承認済み` でない（observe の間） |
| 15 データ鮮度 | — | 番犬の判断がない・エラー・止まり（鮮度はゲートで取りに行かず、番犬に一本化） |

テストは `tests/gate.test.js`（合成の材料 `tests/fixtures/gate/`、外部サイトへは接続しない）。
