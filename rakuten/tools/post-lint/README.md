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
